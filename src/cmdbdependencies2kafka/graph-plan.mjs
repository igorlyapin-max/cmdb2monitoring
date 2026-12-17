import { segment } from './graph-http.mjs';
import { ruleMayApplyToClass } from '../monitoring-ui-api/public/lib/condition-expression.js';

const lower = value => String(value ?? '').trim().toLowerCase();
const nameOf = value => typeof value === 'object' && value !== null
  ? value.name ?? value.className ?? value._id ?? value.id ?? value.class ?? value._type : value;
const enabled = item => item && item.enabled !== false;
// Match CanonicalFieldName / CanonicalSourceFieldName without merging unrelated custom keys.
const fieldAliases = new Map([
  ['entityid', 'id'], ['classname', 'class'], ['ipaddress'], ['dnsname', 'fqdn', 'hostname', 'hostdns'],
  ['profileipaddress', 'profileip', 'profile'], ['profile2ipaddress', 'profile2ip', 'profile2'],
  ['interfaceipaddress', 'interfaceip', 'interface'], ['interface2ipaddress', 'interface2ip', 'interface2'],
  ['profilednsname', 'profiledns'], ['zabbixhostid'], ['os', 'operatingsystem'], ['zabbixtag']
].flatMap(group => group.map(name => [name, group[0]])));

export function canonicalField(name) {
  const key = lower(name);
  return fieldAliases.get(key.replaceAll('_', '')) ?? key;
}

const profileCollections = [
  'group', 'template', 'tag', 'interface', 'interfaceProfile', 'proxy', 'proxyGroup',
  'hostMacro', 'inventory', 'hostStatus', 'maintenance', 'tlsPsk', 'valueMap'
].map(key => key + 'SelectionRules');

// Unknown means card data is needed. Discovery must not drop a possible branch.
function applies(node, className, profile) {
  if (!node) return null;
  const op = lower(node.operator);
  if (op === 'always') return true;
  if (op === 'not') {
    const match = applies(node.items?.[0], className, profile);
    return match === null ? null : !match;
  }
  if (op === 'all' || op === 'any') {
    const decisive = op === 'any';
    const results = (node.items ?? []).map(item => applies(item, className, profile));
    return results.includes(decisive) ? decisive : results.includes(null) ? null : !decisive;
  }
  const field = lower(node.field).replaceAll('_', '');
  const value = ['classname', 'class'].includes(field) ? className : field === 'hostprofile' ? profile : null;
  if (value == null) return null;
  if (String(node.value ?? '').includes('${') || String(node.pattern ?? '').includes('${')) return null;
  if (op === 'equals' || op === 'notequals') return (lower(value) === lower(node.value)) === (op === 'equals');
  if (op === 'regex' || op === 'notregex') {
    const pattern = String(node.pattern ?? '');
    try {
      const regex = pattern.startsWith('(?i)') ? new RegExp(pattern.slice(4), 'i') : new RegExp(pattern);
      return regex.test(value) === (op === 'regex');
    } catch {
      throw new Error('cmdb_invalid_class_pattern');
    }
  }
  return null;
}

// Match CmdbSourceFieldResolver.ShouldResolve before following a sourceField dependency.
function resolutionSource(field) {
  if (!lower(field.cmdbPath) && !lower(field.resolve?.mode) && lower(field.type) !== 'lookup') return;
  return field.resolve?.sourceField;
}

function fieldUsage(rules, root, profiles) {
  const fields = new Map(Object.entries(rules.source?.fields ?? {}).map(([key, field]) => [lower(key), [key, field]]));
  const alternate = new Map();
  for (const key of fields.keys()) {
    if (!alternate.has(canonicalField(key))) alternate.set(canonicalField(key), key);
  }
  function configuredName(name) {
    const key = lower(name);
    if (fields.has(key)) return key;
    const canonical = canonicalField(key);
    return fields.has(canonical) ? canonical : alternate.get(canonical);
  }
  const names = new Set();
  const strict = new Set();
  const add = field => {
    const name = configuredName(field);
    if (name) names.add(name);
  };
  add('code');
  add('zabbixHostId');
  function substitutions(text) {
    for (const match of String(text ?? '').matchAll(/\$\{([\w|]+)\}/g)) match[1].split('|').forEach(add);
  }
  function condition(node, profileName) {
    if (!node) return;
    add(node.field);
    strict.add(configuredName(node.field));
    const op = lower(node.operator);
    if (op === 'regex' || op === 'notregex') substitutions(node.pattern);
    else if (op === 'equals' || op === 'notequals' || op.startsWith('ipv4')) substitutions(node.value);
    for (const child of node.items ?? []) {
      if (op !== 'any' || applies(child, root, profileName) !== false) condition(child, profileName);
    }
  }
  function templates(value) {
    if (Array.isArray(value) && value.every(line => typeof line === 'string')) value = value.join('\n');
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\bModel\.(?:Source|Field)\(\s*["']([^"']+)["']\s*\)/g)) add(match[1]);
      for (const match of value.matchAll(/\bModel\.Regex(?:Replace)?\(\s*(["'])([^"']+)\1\s*,/g)) add(match[2]);
      for (const match of value.matchAll(/\bModel\.(Code|IpAddress|DnsName|OperatingSystem|ZabbixTag|Description|ZabbixHostId)\b/g)) {
        add(match[1] === 'OperatingSystem' ? 'os' : match[1]);
      }
    } else if (value && typeof value === 'object' && value.enabled !== false) {
      Object.values(value).forEach(templates);
    }
  }
  function use(rule, profileName) {
    condition(rule.when?.expression, profileName);
    add(rule.valueField);
    strict.add(configuredName(rule.valueField));
    strict.add(configuredName(rule.sourceField));
    add(rule.sourceField);
    add(rule.zabbixHostIdField);
    if (rule.hostNaming) {
      substitutions(rule.hostNaming.host);
      substitutions(rule.hostNaming.name);
    }
    for (const [key, value] of Object.entries(rule)) {
      if (key === 'when' || key === 'hostNaming') continue;
      if (rule.hostNaming && ['hostNameTemplate', 'visibleNameTemplate'].includes(key)) continue;
      templates(value);
    }
  }

  for (const profile of profiles) {
    const { interfaces, ...settings } = profile;
    use(settings, profile.name);
    for (const iface of (interfaces ?? []).filter(enabled)) {
      if (applies(iface.when?.expression, root, profile.name) !== false) use(iface, profile.name);
    }
  }
  for (const key of [...profileCollections, 'monitoringSuppressionRules', 'interfaceAddressRules']) {
    for (const rule of (rules[key] ?? []).filter(enabled)) {
      for (const profile of profiles.length ? profiles : [null]) {
        if (applies(rule.when?.expression, root, profile?.name) !== false) use(rule, profile?.name);
      }
    }
  }
  for (const route of rules.eventRoutingRules ?? []) {
    if (route.publish === false || !enabled(route)) continue;
    route.requiredFields?.forEach(add);
    for (const key of [route.templateName, route.fallbackTemplateName]) {
      if (key) templates(rules.t4Templates?.[key]);
    }
  }
  if (!rules.eventRoutingRules?.length) templates(rules.t4Templates);
  templates(rules.defaults);
  if (!profiles.length || profiles.some(profile => !profile.hostNaming)) {
    templates(rules.normalization);
    rules.normalization?.hostName?.inputPriority?.forEach(add);
  }
  if (!profiles.length || profiles.some(profile => !profile.interfaces?.some(enabled) && !profile.valueField)) {
    add('ipAddress');
    add('dnsName');
  }

  for (const [key, field] of fields.values()) if (field.required) add(key);
  // Set iteration includes newly reached sourceField dependencies; a cycle terminates naturally.
  for (const name of names) {
    const field = fields.get(name)?.[1];
    if (enabled(field)) add(resolutionSource(field));
  }
  const hostIds = new Set(profiles.map(p => configuredName(p.zabbixHostIdField)).filter(Boolean));
  const mainIds = new Set(profiles.filter(p=>p.isMainProfile ??
    (!p.name || /^(default|main)$/i.test(p.name) || Boolean(p.hostNameTemplate?.trim() && !/HostProfileName/i.test(p.hostNameTemplate))))
    .map(p=>configuredName(p.zabbixHostIdField)).filter(Boolean));
  // ResolveAsync iterates source.fields in declaration order, not in order of first use.
  return [...fields.values()].filter(([key, field]) => names.has(lower(key)) && enabled(field))
    .map(([key, field]) => ({ key, field, sourceField: configuredName(resolutionSource(field)),
      strict:strict.has(lower(key)), profileHostId:hostIds.has(lower(key)), mainId:mainIds.has(lower(key)) }));
}

function findCycles(adjacency) {
  const visited = new Set();
  const stack = [];
  const cycles = [];
  function visit(name) {
    const start = stack.indexOf(name);
    if (start >= 0) {
      cycles.push([...stack.slice(start), name].join(' -> '));
      return;
    }
    if (visited.has(name)) return;
    visited.add(name);
    stack.push(name);
    for (const next of adjacency.get(name) ?? []) visit(next);
    stack.pop();
  }
  for (const name of adjacency.keys()) visit(name);
  return cycles.sort();
}

export async function discoverPlan(reader, rules, { bindingClass, maxDepth, mainHostIdAttribute, manual }) {
  const writerFields = new Set(['zabbixhostid', 'zabbix_main_hostid', mainHostIdAttribute].filter(Boolean).map(canonicalField));
  const classes = new Map();
  for (const item of await reader.list('/classes')) {
    const name = nameOf(item);
    if (name && item.active !== false && item.isActive !== false) classes.set(lower(name), { ...item, name });
  }
  const canonical = name => classes.get(lower(nameOf(name)))?.name;
  const attributeCache = new Map();
  async function attributes(className) {
    if (!attributeCache.has(className)) {
      const rows = await reader.list('/classes/' + segment(className) + '/attributes');
      const fields = new Map();
      for (const row of rows) {
        const name = nameOf(row);
        if (!name) continue;
        fields.set(lower(name), { ...row, name });
        if (row.alias) fields.set(lower(row.alias), fields.get(lower(name)));
      }
      attributeCache.set(className, fields);
    }
    return attributeCache.get(className);
  }

  const domains = new Map();
  async function domainTarget(source, name) {
    if (!name) throw new Error('cmdb_missing_reference_target');
    if (!domains.has(name)) domains.set(name, await reader.item('/domains/' + segment(name)));
    const domain = domains.get(name);
    const left = canonical(domain.source ?? domain.sourceClass ?? domain._sourceType ?? domain.sourceType);
    const right = canonical(domain.destination ?? domain.destinationClass ?? domain._destinationType ??
      domain.destinationType ?? domain.target ?? domain.targetClass ?? domain._targetType);
    return left === source ? right : right === source ? left : undefined;
  }

  const declared = rules.source?.entityClasses ?? [];
  const profiles = (rules.hostProfiles ?? []).filter(enabled);
  const rootNames = declared.length ? declared : profiles.length ? [...classes.keys()] : [];
  if (manual && (!profiles.length || !rootNames.some(name=>lower(nameOf(name))===lower(manual.className))))
    throw Error('manual_class_unavailable');
  const roots = [];
  const mappings = [];
  const candidates = new Map();
  const adjacency = new Map();

  for (const requested of new Set(rootNames.map(name => lower(nameOf(name))))) {
    if (manual && requested!==lower(manual.className)) continue;
    if (requested === lower(bindingClass)) continue;
    const item = classes.get(requested);
    const relevant = profiles.filter(p => manual ? ruleMayApplyToClass(p,item?.name ?? requested) : applies(p.when?.expression, item?.name ?? requested) !== false);
    if (rules.hostProfiles?.length && !relevant.length) continue;
    if (!item) throw new Error('cmdb_root_not_in_catalog');
    if (item.prototype === true || item._prototype === true || item.isSuperclass === true || item.superclass === true) continue;
    const root = item.name;
    roots.push(root);
    const fields = [];
    const rootAttributes = await attributes(root);
    const usage = fieldUsage(rules, root, relevant);
    if (manual) {
      if (manual.onlyEmptyMainHostId && !rootAttributes.has(lower(mainHostIdAttribute))) throw Error('manual_host_field_missing');
      for (const [key,cmdbPath] of Object.entries(manual.fields))
        usage.push({key,field:{cmdbPath},filter:true});
    }
    fieldLoop: for (const { key, field, sourceField, profileHostId, mainId, strict, filter } of usage) {
      if (!filter && ['classname', 'eventtype', 'hostprofile', 'outputprofile', 'entityid'].includes(lower(key))) continue;
      const sources = [field.source, ...(field.sources ?? [])].filter(Boolean);
      const mustRead = Boolean(manual && (filter || strict || profileHostId || field.required || field.cmdbPath));
      const parts = String(field.cmdbPath ?? '').split('.').map(v => v.trim()).filter(Boolean);
      const mode = lower(field.resolve?.mode);
      const pathMode = parts.length && !['none', 'lookup'].includes(mode);
      if (lower(parts[0]) === requested) parts.shift();
      else if (parts.length > 1 && canonical(parts[0]) && !rootAttributes.has(lower(parts[0]))) continue;
      if (parts.slice(1).some(part => /^\{domain:/i.test(part))) throw new Error('cmdb_nested_domain_unsupported');
      if (/^\{domain:/i.test(parts[0]) && (!pathMode || !/^\{domain:\s*[^{}\s][^{}]*\}$/i.test(parts[0]))) {
        throw new Error('cmdb_invalid_domain_path');
      }
      const aliases = parts.length ? [] : [field.cmdbAttribute, ...(field.cmdbAttributes ?? []), ...sources, key].filter(Boolean);
      if (!parts.length) {
        const canonicalNames = new Set(aliases.map(canonicalField));
        for (const [name, attr] of rootAttributes) {
          if (canonicalNames.has(canonicalField(name)) && !aliases.includes(attr.name)) aliases.push(attr.name);
        }
        parts.push(aliases.map(name => rootAttributes.get(lower(name))?.name).find(Boolean) ?? aliases[0]);
      }
      const path = [root, ...parts].join('.');
      const steps = [];
      let owner = root;
      let leaf = null;
      let references = 0;
      for (const [index, part] of parts.entries()) {
        const domain = part.match(/^\{domain:([^}]+)\}$/i);
        const attribute = domain ? null : (await attributes(owner)).get(lower(part));
        if (mustRead && !domain && (!attribute || attribute.active===false || (filter && attribute.hidden===true) ||
            attribute.isActive===false || ['password','encrypted'].includes(lower(attribute.type))))
          throw Error('manual_invalid_field');
        const name = attribute?.name ?? part;
        const type = lower(attribute?.type);
        if (!pathMode || (!domain && type !== 'reference')) {
          if (pathMode && index !== parts.length - 1) throw new Error('cmdb_unresolved_path');
          const lookup = mode === 'lookup' || (mode !== 'none' &&
            ((pathMode && type === 'lookup') || lower(field.type) === 'lookup' || lower(field.resolve?.leafType) === 'lookup'));
          leaf = {
            name, lookup, lookupType: lookup ? nameOf(field.resolve?.lookupType || field.lookupType || attribute?.lookupType) || '' : '',
            valueMode: lower(field.resolve?.valueMode) || 'code'
          };
          break;
        }
        if (!domain && ++references > Math.min(field.resolve?.maxDepth ?? maxDepth, maxDepth)) {
          throw new Error('cmdb_path_too_deep');
        }
        const referenceTarget = attribute?.targetClass || attribute?.referenceClass || attribute?.targetClassName;
        if (bindingClass && lower(domain?.[1] ?? nameOf(referenceTarget)) === lower(bindingClass)) continue fieldLoop;
        const target = domain
          ? canonical(domain[1])
          : canonical(referenceTarget)
            ?? await domainTarget(owner, nameOf(attribute.domain ?? attribute.domainName ?? attribute._domain));
        if (!target) throw new Error('cmdb_unresolved_target');
        if (lower(target) === lower(bindingClass)) continue fieldLoop;
        steps.push({ name, className: target, domain: Boolean(domain) });
        owner = target;
      }
      const technical = !filter && (profileHostId || [key, sources[0], leaf?.name].some(name => writerFields.has(canonicalField(name))));
      fields.push({
        ...(mustRead ? {strict:true} : {}), ...(mainId ? {mainId:true} : {}),
        ...(filter ? {filter:true} : {}), key, path, steps, leaf, aliases, payloadKey: sources[0] || key,
        sourceField, technical,
        collectionMode: lower(field.resolve?.collectionMode),
        collectionSeparator: field.resolve?.collectionSeparator || '; '
      });
      if (technical || filter) continue;
      let parent = root;
      for (const { className } of steps) {
        if (!adjacency.has(parent)) adjacency.set(parent, new Set());
        adjacency.get(parent).add(className);
        parent = className;
        if (!candidates.has(className)) candidates.set(className, { paths: new Set(), roots: new Set() });
        candidates.get(className).paths.add(path);
        candidates.get(className).roots.add(root);
      }
    }
    if (manual && relevant.some(p=>p.zabbixHostIdField && !fields.some(f=>!f.filter &&
        canonicalField(f.key)===canonicalField(p.zabbixHostIdField)))) throw Error('manual_host_field_missing');
    if (manual && fields.filter(f=>f.filter && f.leaf).length!==Object.keys(manual.fields).length)
      throw Error('manual_invalid_field');
    const listFields = new Set(['Code', mainHostIdAttribute].filter(name => rootAttributes.has(lower(name))).map(lower));
    const sourceKeys = new Set(fields.map(field => field.sourceField));
    for (const field of fields) {
      field.usedAsSource = sourceKeys.has(lower(field.key));
      const start = field.steps[0] ?? field.leaf;
      if (!start.domain && lower(start.name) !== 'id') listFields.add(lower(start.name));
    }
    // A root reused as a path target may need additional leaf attributes and lookup companions.
    const recursive = fields.some(field => field.steps.some(step => step.className === root));
    mappings.push({ ...(manual ? {manual} : {}), className: root, fields, listFields: recursive ? [] : [...listFields] });
  }
  return {
    roots: roots.sort(), mappings, cycles: findCycles(adjacency),
    candidates: [...candidates.keys()].sort().map(className => ({
      className, paths: [...candidates.get(className).paths].sort(), roots: [...candidates.get(className).roots].sort()
    }))
  };
}
