import { createHash } from 'node:crypto';
import { createReader, pageSize, segment } from './graph-http.mjs';
import { canonicalField, discoverPlan } from './graph-plan.mjs';

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const lower = value => String(value ?? '').trim().toLowerCase();
const present = value => value != null && String(value).trim() !== '';
const cardsPath = name => '/classes/' + segment(name) + '/cards';
const cardPath = (name, id) => cardsPath(name) + '/' + segment(id);

function scalar(value) {
  if (value && typeof value === 'object') {
    value = value._id ?? value.id ?? value.name ?? value.value ?? value.code ?? value.description;
  }
  return present(value) && ['number', 'string', 'boolean'].includes(typeof value) ? String(value) : null;
}

function cardId(card) {
  const id = scalar(card._id ?? card.id ?? card.Id);
  if (!id) throw new Error('cmdb_missing_card_id');
  return id;
}

function read(card, name, strict=false) {
  if (!name) return null;
  if (lower(name) === 'id') return cardId(card);
  const key = Object.hasOwn(card, name) ? name : Object.keys(card).find(key => lower(key) === lower(name));
  if (strict && (!key || (card[key]!=null && typeof card[key]==='object' && !scalar(card[key]))))
    throw Error('manual_field_unreadable');
  return key ? scalar(card[key]) : null;
}

function endpoint(relation, sides) {
  let className, id;
  for (const side of sides) {
    for (const prefix of ['_' + side, side]) {
      const nested = relation[prefix];
      className ??= scalar(relation[prefix + 'Type'] ?? relation[prefix + 'Class'] ?? relation[prefix + 'ClassName']
        ?? nested?._type ?? nested?.type ?? nested?.className ?? nested?.class ?? nested?.name);
      id ??= scalar(relation[prefix + 'Id'] ?? nested?._id ?? nested?.id ?? nested?.cardId
        ?? (typeof nested === 'object' ? null : nested));
    }
  }
  return { className, id };
}

function relatedIds(rows, current, target, strict) {
  const ids = new Map();
  for (const row of rows) {
    const left = endpoint(row, ['source', 'src']);
    const right = endpoint(row, ['destination', 'target', 'dst']);
    for (const [from, to] of [[left, right], [right, left]]) {
      if (strict && lower(to.className)===lower(target) && !to.id && (!from.id || from.id===current.id))
        throw Error('manual_relation_incomplete');
      if (!to.id || lower(to.className) !== lower(target)) continue;
      if (from.id && from.id !== current.id) continue;
      if (from.className && lower(from.className) !== lower(current.className)) continue;
      if (!from.id && lower(target) === lower(current.className)) continue;
      if (!ids.has(lower(to.id))) ids.set(lower(to.id), to.id);
    }
  }
  return [...ids.values()];
}

function optionsFor({ excludedFields = [], concurrency = 4 } = {}, mainHostIdAttribute) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) throw new Error('cmdb_invalid_concurrency');
  const ignored = new Set([
    'idclass', 'idtenant', 'begindate', 'enddate', 'zabbixhostid',
    'zabbix_main_hostid', mainHostIdAttribute, ...excludedFields
  ].filter(Boolean).map(canonicalField));
  return { concurrency, ignore: name => lower(name).startsWith('_') || ignored.has(canonicalField(name)) };
}

// The cache lives for one page or one project() call, never between scans or dispatches.
function projectionReader(reader, concurrency) {
  const cache = new Map();
  const waiting = [];
  let active = 0;
  let failure;
  async function limited(load) {
    if (active < concurrency) active++;
    else await new Promise(resolve => waiting.push(resolve));
    try {
      if (failure) throw failure;
      return await load();
    } catch (error) {
      failure ??= error;
      throw error;
    } finally {
      if (waiting.length) waiting.shift()();
      else active--;
    }
  }
  function cached(path, load) {
    if (!cache.has(path)) cache.set(path, limited(load));
    return cache.get(path);
  }
  return {
    seed(className, id, card) {
      cache.set(cardPath(className, id), Promise.resolve(card));
    },
    card(className, id) {
      const path = cardPath(className, id);
      return cached(path, async () => {
        const card = await reader.item(path, true);
        if (card && cardId(card) !== id) throw new Error('cmdb_unexpected_card_id');
        return card;
      });
    },
    relations(className, id) {
      const path = cardPath(className, id) + '/relations';
      return cached(path, () => reader.list(path));
    },
    lookup(type) {
      const path = '/lookup_types/' + segment(type) + '/values';
      return cached(path, () => reader.list(path));
    }
  };
}

async function leafValue(node, leaf, loaded, input, related, strict) {
  const { card } = node;
  const value = input ?? read(card, leaf.name, strict);
  if (!leaf.lookup || leaf.valueMode === 'id') return value;
  const suffix = leaf.valueMode === 'translation' ? 'description_translation'
    : leaf.valueMode === 'description' ? 'description' : 'code';
  // Only related cards are available to ResolveLookupValueAsync as full cards.
  const companion = related && read(card, '_' + leaf.name + '_' + suffix);
  if (companion) return [value, companion];
  if (strict && value && !leaf.lookupType) throw Error('manual_lookup_unreadable');
  if (!value || !leaf.lookupType) return value;
  const entries = await loaded.lookup(leaf.lookupType);
  const byId = entries.find(item => String(item._id ?? item.id) === value);
  const candidates = byId ? [byId] : entries.filter(item =>
    [item.code, item.description, item._description_translation].some(v => lower(v) === lower(value)));
  if (strict && (candidates.length!==1 || (suffix==='code' && !scalar(candidates[0].code))))
    throw Error('manual_lookup_unreadable');
  const lookup = candidates[0];
  if (!lookup) return value;
  const description = scalar(lookup.description);
  const code = scalar(lookup.code);
  const label = leaf.valueMode === 'translation' ? scalar(lookup._description_translation) ?? description
    : leaf.valueMode === 'description' ? description : code;
  return [value, label ?? code ?? description ?? scalar(lookup._id)];
}

async function projectCard(mapping, card, loaded, { ignore, concurrency }, mainHostIdAttribute) {
  // Approval must track even fields excluded from automatic recalculation.
  if (mapping.manual?.approval) ignore = () => false;
  const className = mapping.className;
  const id = cardId(card);
  const root = { className, id, card };
  const payload = { id, className };
  const inputs = [];
  const edgeValues = new Map();
  const code = read(card, 'Code');
  if (code) {
    payload.code = code;
    if (!ignore('code')) inputs.push(['code', code]);
  }
  const hostId = read(card, mainHostIdAttribute, mapping.manual?.onlyEmptyMainHostId);
  const filterValues = Object.create(null);
  if (hostId) payload[mainHostIdAttribute] = hostId;
  const profileHostIds = [];
  const sourceValues = new Map([['entityid', id], ['classname', className]]);
  for (const field of mapping.fields) {
    const start = field.steps[0] ?? field.leaf;
    if (field.filter) continue;
    let value = start.domain ? id : read(card, start.name);
    for (const alias of field.aliases) {
      if (value != null) break;
      value = read(card, alias);
    }
    if (field.strict && !start.domain && value==null && !field.sourceField) read(card,start.name,true);
    if (field.mainId && value) profileHostIds.push(value);
    if (canonicalField(field.key) === 'zabbixhostid') value ??= hostId;
    sourceValues.set(lower(field.key), value);
    const knownEmpty = value == null && Object.keys(card).some(name => lower(name) === lower(start.name) &&
      (card[name] === null || card[name] === ''));
    if ((value != null || knownEmpty && !Object.hasOwn(payload, field.payloadKey)) && !['id', 'classname', 'eventtype', '__proto__', 'constructor', 'prototype'].includes(lower(field.payloadKey))) {
      payload[field.payloadKey] = value;
    }
  }

  function record(node, field, index, local, isRank = false) {
    if (node.className === className && node.id === id) {
      inputs.push([field.key, field.path, index, isRank ? ['rank', local] : local]);
    } else {
      const key = JSON.stringify([node.className, node.id, field.path]);
      if (!edgeValues.has(key)) {
        edgeValues.set(key, { className: node.className, id: node.id, path: field.path, values: new Set() });
      }
      edgeValues.get(key).values.add(JSON.stringify([index, isRank, local]));
    }
  }

  // The resolver guards reference targets per branch. A domain member is
  // already a target, whereas an ordinary root may itself be referenced once.
  async function walk(node, field, index, input) {
    const visited = new Set();
    const identity = (name, id) => JSON.stringify([lower(name), lower(id)]);
    if (index) visited.add(identity(node.className, node.id));
    for (; index < field.steps.length; index++) {
      const step = field.steps[index];
      const reference = input ?? read(node.card, step.name, field.strict);
      record(node, field, index, reference ? [reference] : []);
      const key = identity(step.className, reference);
      if (field.strict && reference && visited.has(key)) throw Error('manual_reference_cycle');
      if (!reference || visited.has(key)) return null;
      visited.add(key);
      const child = await loaded.card(step.className, reference);
      if (!child && field.strict) throw Error('manual_reference_unreadable');
      if (!child) return null;
      node = { className: step.className, id: reference, card: child };
      input = undefined;
    }
    // Exclusions affect hashes, not the value consumed by a later sourceField.
    if (!field.leaf) {
      const code = read(node.card, 'Code');
      const description = code == null ? read(node.card, 'Description') : null;
      const value = code ?? description ?? node.id;
      const excluded = ignore(field.key) || (code != null && ignore('Code')) || (description != null && ignore('Description'));
      return { node, local: excluded ? null : value, value };
    }
    const excluded = ignore(field.key) || ignore(field.leaf.name) || (!index && ignore(field.payloadKey));
    const local = excluded && !field.usedAsSource && !field.strict ? null
      : await leafValue(node, field.leaf, loaded, input, index > 0, field.strict);
    return { node, local: excluded ? null : local, value: Array.isArray(local) ? local[1] : local };
  }

  async function walkDomain(field, target) {
    const ids = relatedIds(await loaded.relations(className, id), root, target, field.strict);
    record(root, field, 0, [...ids].sort());
    // FormatCollectionValues uses distinct non-empty values in REST order,
    // not completion order or sorted IDs. Mark ranks on the initiating edges.
    const ranks = new Map();
    let first;
    for (let offset = 0; offset < ids.length; offset += concurrency) {
      const members = await Promise.all(ids.slice(offset, offset + concurrency).map(async childId => {
        const child = await loaded.card(target, childId);
        if (!child && field.strict) throw Error('manual_reference_unreadable');
        if (!child) return null;
        const member = { className: target, id: childId, card: child };
        const leaf = await walk(member, field, 1);
        return leaf && { member, ...leaf };
      }));
      for (const item of members) {
        if (!item) continue;
        if (field.collectionMode === 'first') {
          if (!first && item.value) first = item;
          // Keep every reverse link, including empty members. Multiple members
          // can reach the same winning leaf through intermediate references.
          const selected = item.local != null && first?.node.id === item.node.id;
          record(item.node, field, field.steps.length, selected ? item.value : null);
          if (selected) record(item.member, field, 1, 0, true);
          continue;
        }
        record(item.node, field, field.steps.length, item.local);
        if (!item.value) continue;
        const key = item.value.toLowerCase();
        if (!ranks.has(key)) {
          ranks.set(key, { value: item.value, rank: ranks.size });
        }
        const selected = ranks.get(key);
        if (item.local != null && selected.value === item.value) record(item.member, field, 1, selected.rank, true);
      }
    }
    if (field.collectionMode === 'first') return first?.value ?? null;
    const values = [...ranks.values()].map(item => item.value);
    if (values.length < 2) return values[0] ?? null;
    return field.collectionMode === 'json' ? JSON.stringify(values) : values.join(field.collectionSeparator);
  }

  async function resolveField(field, raw, source) {
    const start = field.steps[0] ?? field.leaf;
    if (field.technical) return raw;
    if (start.domain) return walkDomain(field, start.className);
    const input = (await source) ?? raw;
    const leaf = await walk(root, field, 0, input);
    if (leaf) record(leaf.node, field, field.steps.length, leaf.local);
    return leaf?.value ?? raw;
  }

  // Capture only earlier resolutions. Self/forward references use the raw
  // payload, so even mutual sourceFields cannot form a promise cycle.
  const resolved = new Map();
  for (const field of mapping.fields) {
    if (field.filter) continue;
    const key = lower(field.key);
    const source = lower(field.sourceField);
    resolved.set(key, resolveField(field, sourceValues.get(key), resolved.get(source) ?? sourceValues.get(source)));
  }
  await Promise.all(resolved.values());
  for (const field of mapping.fields.filter(field=>field.filter)) {
    filterValues[field.key] = await resolveField(field, null, null);
  }

  const edges = [...edgeValues.keys()].sort().map(key => {
    const { values, ...edge } = edgeValues.get(key);
    return { ...edge, hash: digest([...values].sort()) };
  });
  const hash = digest([className, id, inputs.map(input => JSON.stringify(input)).sort(), edges]);
  const preview = mapping.manual ? {code,description:read(card,'Description'),hostId:profileHostIds[0] ?? sourceValues.get('zabbixhostid') ?? hostId,values:filterValues} : undefined;
  return { className, id, payload, edges, hash, ...(preview ? {preview} : {}) };
}

export function createGraph({
  baseUrl, credentials, username, password, token, timeoutMs, maxDepth = 5,
  bindingClass = 'ZabbixHostBinding', mainHostIdAttribute = 'zabbix_main_hostid'
}) {
  const reader = createReader({ baseUrl, credentials, username, password, token, timeoutMs });

  async function loadProjection(mapping, id, loaded, settings) {
    if (!mapping) throw new Error('cmdb_unknown_root');
    const card = await loaded.card(mapping.className, String(id));
    return card && projectCard(mapping, card, loaded, settings, mainHostIdAttribute);
  }

  async function* projectPage(owners, loaded, settings) {
    for (let offset = 0; offset < owners.length; offset += settings.concurrency) {
      const chunk = owners.slice(offset, offset + settings.concurrency);
      const projections = await Promise.all(chunk.map(({ mapping, id }) => loadProjection(mapping, id, loaded, settings)));
      yield* projections.filter(Boolean);
    }
  }

  return {
    async discover(rules, manual) {
      if (!Number.isInteger(maxDepth) || maxDepth < 1) throw new Error('cmdb_invalid_depth');
      return discoverPlan(reader, rules, { bindingClass, maxDepth, mainHostIdAttribute, manual });
    },
    async project(plan, className, id, options) {
      const mapping = plan.mappings.find(item => lower(item.className) === lower(className));
      const settings = optionsFor(options, mainHostIdAttribute);
      return loadProjection(mapping, id, projectionReader(reader, settings.concurrency), settings);
    },
    async *projectMany(plan, owners, options) {
      const settings = optionsFor(options, mainHostIdAttribute);
      const mappings = new Map(plan.mappings.map(mapping => [lower(mapping.className), mapping]));
      for (let offset = 0; offset < owners.length; offset += pageSize) {
        const page = owners.slice(offset, offset + pageSize).map(({ c, id }) => ({ mapping: mappings.get(lower(c)), id }));
        yield* projectPage(page, projectionReader(reader, settings.concurrency), settings);
      }
    },
    async *ids(className) {
      for await (const page of reader.pages(cardsPath(className))) {
        for (const card of page) yield cardId(card);
      }
    },
    async *scan(plan, options) {
      const settings = optionsFor(options, mainHostIdAttribute);
      for (const mapping of plan.mappings) {
        for await (const page of reader.pages(cardsPath(mapping.className))) {
          const loaded = projectionReader(reader, settings.concurrency);
          for (const card of page) {
            // A missing key may be a partial list response. An explicit null is a known empty link.
            const keys = new Set(Object.keys(card).map(lower));
            if (!mapping.manual && mapping.listFields.length && mapping.listFields.every(name => keys.has(name))) {
              loaded.seed(mapping.className, cardId(card), card);
            }
          }
          yield* projectPage(page.map(row => ({ mapping, id: cardId(row) })), loaded, settings);
        }
      }
    }
  };
}
