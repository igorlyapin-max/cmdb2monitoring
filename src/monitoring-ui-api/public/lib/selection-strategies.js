import { conditionFields, requiredHostProfileName } from './condition-expression.js';

export const strategyTypes = [
  { key: 'templates', collection: 'templateSelectionRules' },
  { key: 'hostGroups', collection: 'groupSelectionRules' },
  { key: 'tags', collection: 'tagSelectionRules' },
  { key: 'hostMacros', collection: 'hostMacroSelectionRules' },
  { key: 'inventoryFields', collection: 'inventorySelectionRules' },
  { key: 'maintenances', collection: 'maintenanceSelectionRules' },
  { key: 'valueMaps', collection: 'valueMapSelectionRules' },
  { key: 'proxies', collection: 'proxySelectionRules', single: true },
  { key: 'proxyGroups', collection: 'proxyGroupSelectionRules', single: true },
  { key: 'interfaceProfiles', collection: 'interfaceProfileSelectionRules', single: true },
  { key: 'hostStatuses', collection: 'hostStatusSelectionRules', single: true },
  { key: 'tlsPskModes', collection: 'tlsPskSelectionRules', single: true }
];

// Both paths use the same strategy, but each has its own priority order.
const collections = [...strategyTypes, { key: 'interfaceProfiles', collection: 'interfaceSelectionRules' }];

export function resolveStrategy(rules, profile, key) {
  const type = strategyTypes.find(item => item.key === key);
  if (!type || type.single) return 'firstMatch';
  return profile?.selectionStrategies?.[key] ?? rules.selectionStrategies?.[key] ?? 'allMatches';
}

export function strategyErrors(rules) {
  const errors = [];
  const reservedTag = item => ['cmdb2monitoring.identity','cmdb2monitoring.disabled'].includes(String(item?.tag ?? '').trim().toLowerCase());
  if (list(rules.defaults?.tags).some(reservedTag)
      || list(rules.tagSelectionRules).some(rule => list(rule?.tags).some(reservedTag))) {
    errors.push('Теги cmdb2monitoring.identity и cmdb2monitoring.disabled зарезервированы для управления узлами.');
  }
  function check(owner, path) {
    for (const name of Object.keys(owner ?? {})) {
      if (name.toLowerCase() === 'selectionstrategies' && name !== 'selectionStrategies') {
        errors.push(`${path}.${name} must be spelled selectionStrategies.`);
      }
    }
    const values = owner?.selectionStrategies;
    if (values === undefined) return;
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      errors.push(`${path}.selectionStrategies must be an object.`);
      return;
    }
    for (const [key, mode] of Object.entries(values)) {
      const type = strategyTypes.find(item => item.key === key);
      if (!type) errors.push(`${path}.selectionStrategies.${key} is not supported.`);
      else if (mode !== 'firstMatch' && (mode !== 'allMatches' || type.single)) {
        errors.push(`${path}.selectionStrategies.${key} must be ${type.single ? 'firstMatch' : 'firstMatch or allMatches'}.`);
      }
    }
  }
  check(rules, '$');
  if (Array.isArray(rules.hostProfiles)) rules.hostProfiles.forEach((p, i) => check(p, `hostProfiles[${i}]`));
  return errors;
}

export function strategyTies(rules) {
  const profiles = new Map((rules.hostProfiles ?? []).map(p => [p.name?.toLowerCase(), p]));
  const ties = [];
  for (const { key, collection } of collections) {
    if (!Array.isArray(rules[collection])) continue;
    const buckets = new Map();
    for (const [index, rule] of rules[collection].entries()) {
      if (!rule || rule.enabled === false) continue;
      const profile = profiles.get(requiredHostProfileName(rule).toLowerCase());
      if (!profile || profile.enabled === false || resolveStrategy(rules, profile, key) !== 'firstMatch') continue;
      const priority = Number(rule.priority ?? 1000);
      const id = JSON.stringify([profile.name, priority]);
      if (!buckets.has(id)) buckets.set(id, { profile: profile.name, key, priority, names: [] });
      buckets.get(id).names.push(rule.name || `${collection}[${index}]`);
    }
    for (const bucket of buckets.values()) if (bucket.names.length > 1) ties.push(bucket);
  }
  return ties;
}

const present = value => value != null && String(value).trim() !== '';
const list = value => Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
const singular = {
  hostMacros: 'hostMacro', inventoryFields: 'inventoryField', maintenances: 'maintenance', valueMaps: 'valueMap',
  proxies: 'proxy', proxyGroups: 'proxyGroup', hostStatuses: 'hostStatus', tlsPskModes: 'tlsPsk'
};

function usable(key, item) {
  if (!item) return false;
  switch (key) {
    case 'templates': return present(item.templateid ?? item.templateId);
    case 'hostGroups': return present(item.groupid ?? item.groupId) || present(item.name);
    case 'tags': return present(item.tag);
    case 'hostMacros': return present(item.macro);
    case 'inventoryFields': return present(item.field) || present(item.name);
    case 'maintenances': return present(item.maintenanceid ?? item.maintenanceId) || present(item.name);
    case 'valueMaps': return present(item.valuemapid ?? item.valueMapId) || present(item.name);
    case 'proxies': return present(item.proxyid ?? item.proxyId);
    case 'proxyGroups': return present(item.proxy_groupid);
    case 'hostStatuses': return present(item.status);
    case 'tlsPskModes': return ['tls_connect', 'tls_accept', 'tls_psk_identity', 'tls_psk'].some(name => present(item[name]));
    default: return false;
  }
}

function lookupItems(rules, key, rule) {
  const single = singular[key];
  if (key !== 'hostStatuses' && key !== 'tlsPskModes' && rule[key]?.length) return list(rule[key]);
  if (single && usable(key, rule[single])) return [rule[single]];
  if (key === 'tlsPskModes' && usable(key, rule.tlsPskMode)) return [rule.tlsPskMode];
  if (key === 'templates') return [];
  const defaultsKey = ['proxies', 'proxyGroups', 'hostStatuses', 'tlsPskModes'].includes(key) ? single : key;
  const refs = key === 'tlsPskModes' ? ['tlsPsk', 'tlsPskMode'] : [key, single];
  const refers = refs.some(name => name && String(rule[name + 'Ref'] ?? '').toLowerCase() === ('defaults.' + defaultsKey).toLowerCase());
  return refers ? list(rules.defaults?.[defaultsKey]) : [];
}

function dynamicItems(rule, key, context) {
  const field = rule.valueField || conditionFields(rule.when).find(name =>
    !['classname', 'eventtype', 'hostprofile'].includes(name.replaceAll('_', '').toLowerCase()));
  const tag = rule.tags?.[0];
  const groups = key === 'hostGroups';
  const template = groups ? rule.hostGroups?.[0]?.nameTemplate : tag?.valueTemplate;
  const literal = groups ? null : tag?.value;
  const raw = present(literal) ? literal : present(template) ? context.render(template) : field && context.read(field);
  const values = new Set(String(raw ?? '').split(/[\n;,]/).map(value => value.trim()).filter(Boolean));
  const suffix = (field || 'value').replace(/([a-z0-9])([A-Z])/g, '$1.$2').replaceAll('_', '.').toLowerCase();
  return [...values].map(value => groups
    ? { name: value, createIfMissing: Boolean(rule.createIfMissing || rule.hostGroups?.some(item => item.createIfMissing)) }
    : { tag: tag?.tag || 'cmdb.' + suffix, value, allowMultipleValues: true });
}

function assignments(rules, key, rule, context) {
  if (key === 'interfaceProfiles') {
    const ref = rule[context.collection === 'interfaceSelectionRules' ? 'interfaceRef' : 'interfaceProfileRef'];
    if (!present(ref)) return [];
    const profile = rules.defaults?.interfaceProfiles?.[ref];
    if (profile) return [profile];
    if (/^agentInterface$/i.test(ref)) return [rules.defaults?.agentInterface ?? {}];
    if (/^snmpInterface$/i.test(ref)) return [rules.defaults?.snmpInterface ?? {}];
    return [];
  }
  if (['hostGroups', 'tags'].includes(key) && String(rule.targetMode).toLowerCase() === 'dynamicfromleaf') {
    return dynamicItems(rule, key, context);
  }
  const items = lookupItems(rules, key, rule).filter(item => usable(key, item));
  if (key !== 'inventoryFields') return items;
  return items.map(item => ({
    ...item, value: present(item.value) ? item.value : context.render(item.valueTemplate ?? '')
  })).filter(item => present(item.value));
}

// During static validation, a field or template may produce a value at runtime.
const staticContext = { read: field => field, render: template => template };

export function strategyWarnings(rules) {
  const warnings = [];
  const profiles = new Map((rules.hostProfiles ?? []).map(p => [p.name?.toLowerCase(), p]));
  for (const { key, collection } of collections) {
    if (!Array.isArray(rules[collection])) continue;
    for (const [index, rule] of rules[collection].entries()) {
      if (!rule || rule.enabled === false) continue;
      const profile = profiles.get(requiredHostProfileName(rule).toLowerCase());
      if (profile?.enabled === false) continue;
      if (!assignments(rules, key, rule, { ...staticContext, collection }).length) {
        const label = rule.name ? ` «${rule.name}»` : '';
        const reference = Object.entries(rule).find(([name, value]) => name.endsWith('Ref') && typeof value === 'string' && value)?.[1];
        const reason = reference ? `не задано значение ${reference}` : 'нет пригодных назначений';
        warnings.push(`Профиль «${profile?.name ?? requiredHostProfileName(rule)}», ${collection}[${index}]${label}, приоритет ${rule.priority ?? 1000}: ${reason}. Выбор продолжится со следующего правила.`);
      }
    }
  }
  return warnings;
}

export function selectMatchingRules(rules, profileName, key, entries, matches, context = staticContext) {
  const profile = (rules.hostProfiles ?? []).find(p => p.name?.toLowerCase() === profileName?.toLowerCase());
  if (profile?.enabled === false) return [];
  const first = resolveStrategy(rules, profile, key) === 'firstMatch';
  const selected = [];
  // Stable sort on a copy: the order in the shared draft breaks priority ties.
  for (const rule of [...entries].sort((a, b) => (a.priority ?? 1000) - (b.priority ?? 1000))) {
    if (rule.enabled === false || !matches(rule)) continue;
    const items = assignments(rules, key, rule, context);
    if (!items.length) continue;
    if (context.outputs) selected.push(...items);
    else selected.push(rule);
    if (first) break;
  }
  return selected;
}
