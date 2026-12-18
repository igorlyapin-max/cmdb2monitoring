import { compareIPv4, ipv4Operators, isIPv4Operator, validIPv4Template } from './ipv4-set.js';

const groupOperators = new Set(['all', 'any', 'not']);
const leafOperators = new Set(['always', 'equals', 'notequals', 'regex', 'notregex', 'exists', 'empty', ...ipv4Operators.map(op => op.toLowerCase())]);
const placeholder = /\$\{([a-zA-Z0-9_]+(?:\|[a-zA-Z0-9_]+)*)\}/g;

function normalizeOperator(operator) {
  return typeof operator === 'string' ? operator.trim().toLowerCase() : '';
}

function operand(expression, operator) {
  if (operator === 'regex' || operator === 'notregex') return typeof expression.pattern === 'string' ? expression.pattern : null;
  if (operator === 'equals' || operator === 'notequals' || isIPv4Operator(operator)) {
    return typeof expression.value === 'string' ? expression.value : null;
  }
  return '';
}

export function conditionOperandFields(expression) {
  if (!expression) return [];
  const op = normalizeOperator(expression.operator);
  if (groupOperators.has(op)) return Array.isArray(expression.items) ? expression.items.flatMap(conditionOperandFields) : [];
  return [...(operand(expression, op) ?? '').matchAll(placeholder)].flatMap(match => match[1].split('|'));
}

// Literal escaping is only safe outside character classes and escape sequences.
function unsafeRegexSubstitution(pattern) {
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') {
      if (pattern.startsWith('${', ++i)) return true;
    } else if (pattern[i] === '[' && (!depth || pattern[i - 1] === '-')) {
      // .NET also supports class subtraction and a leading literal ']'.
      depth++;
      if (pattern[i + 1] === '^') i++;
      if (pattern[i + 1] === ']') i++;
    } else if (depth && pattern[i] === ']') {
      depth--;
    } else if (depth && pattern.startsWith('${', i)) {
      return true;
    }
  }
  return false;
}

function resolveOperand(text, readField, regex) {
  if (!text.includes('${')) return text;
  if (regex && unsafeRegexSubstitution(text)) return null;
  let missing = false;
  const result = text.replace(placeholder, (_, alternatives) => {
    for (const field of alternatives.split('|')) {
      const value = String(readField(field) ?? '').trim();
      if (value) return regex ? value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : value;
    }
    missing = true;
    return '';
  });
  return missing ? null : result;
}
const legacyProperties = new Set(['allRegex', 'anyRegex', 'fieldExists', 'fieldsExist', 'fallback']);
const profileScopedRuleCollections = [
  'groupSelectionRules',
  'templateSelectionRules',
  'interfaceSelectionRules',
  'tagSelectionRules',
  'proxySelectionRules',
  'proxyGroupSelectionRules',
  'hostMacroSelectionRules',
  'inventorySelectionRules',
  'interfaceProfileSelectionRules',
  'hostStatusSelectionRules',
  'maintenanceSelectionRules',
  'tlsPskSelectionRules',
  'valueMapSelectionRules'
];

export function requiredHostProfileName(rule = {}) {
  const root = conditionExpression(rule.when);
  if (normalizeOperator(root?.operator) !== 'all') {
    return '';
  }
  const values = [];
  collectRequiredEqualsValues(root, 'hostProfile', values);
  const unique = [...new Map(values.map(value => [normalizeValue(value), value])).values()];
  return unique.length === 1 ? unique[0] : '';
}

export function isProfileScopedRule(rule = {}, rules = {}) {
  const profileName = requiredHostProfileName(rule);
  return Boolean(profileName) && (rules.hostProfiles ?? [])
    .some(profile => sameValue(profile?.name, profileName, {}));
}

export function ignoredProfileScopedRules(rules = {}) {
  const ignored = [];
  for (const collection of profileScopedRuleCollections) {
    const entries = rules?.[collection];
    if (!Array.isArray(entries)) {
      continue;
    }
    entries.forEach((rule, index) => {
      const required = requiredHostProfileName(rule);
      if (!required) {
        ignored.push({ collection, index, reason: 'host_profile_required' });
      } else if (!(rules.hostProfiles ?? []).some(profile => sameValue(profile?.name, required, {}))) {
        ignored.push({ collection, index, reason: 'host_profile_unknown', profileName: required });
      }
    });
  }
  return ignored;
}

export function alwaysCondition() {
  return { expression: { operator: 'always' } };
}

export function conditionLeaf(field, operator, value = '') {
  const op = normalizeOperator(operator);
  const expression = { operator: operator.trim(), field };
  if (op === 'regex' || op === 'notregex') {
    expression.pattern = value;
  } else if (op === 'equals' || op === 'notequals' || isIPv4Operator(op)) {
    expression.value = value;
  }
  return expression;
}

export function allCondition(items) {
  const filtered = items.filter(Boolean);
  return filtered.length === 1 ? filtered[0] : { operator: 'all', items: filtered };
}

export function profileBoundCondition(profileName, objectExpression = { operator: 'always' }) {
  const items = [conditionLeaf('hostProfile', 'equals', String(profileName ?? '').trim())];
  if (normalizeOperator(objectExpression?.operator) !== 'always') {
    items.push(objectExpression);
  }
  return { expression: { operator: 'all', items } };
}

export function conditionExpression(condition = {}) {
  return condition?.expression ?? null;
}

export function payloadAliases(key, field) {
  const sources = Array.isArray(field?.sources) ? field.sources : [];
  const aliases = [field?.source, ...sources]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim());
  return aliases.length ? aliases : [key.trim()];
}

// CmdbWebhookEnvelope reserves the routing discriminator except for the exact CMDBuild attribute.
export function isWebhookTriggerKey(key) {
  return key !== 'TriggerType' && key.toLowerCase() === 'triggertype';
}

export function validateRulesConditions(rules = {}) {
  const errors = [];
  validateRuleProperties(rules, '$', errors);
  if (rules?.defaults && Object.hasOwn(rules.defaults, 'templates')) {
    errors.push('defaults.templates is not supported; declare every monitoring template in templateSelectionRules.');
  }

  for (const [key, field] of Object.entries(rules.source?.fields ?? {})) {
    const reserved = payloadAliases(key, field).find(isWebhookTriggerKey);
    if (reserved) {
      errors.push(`source.fields.${key} uses reserved payload alias '${reserved}'.`);
    }
  }

  for (const [collection, entries] of conditionCollections(rules)) {
    entries.forEach((rule, index) => validateRuleCondition(rule, `${collection}[${index}]`, errors));
  }
  validateProfileScopedRules(rules, errors);
  return errors;
}

export function validateCondition(condition, path = 'when') {
  const errors = [];
  if (!condition || typeof condition !== 'object') {
    return [`${path} must be an object with expression.`];
  }
  validateExpression(condition.expression, `${path}.expression`, errors);
  return errors;
}

export function conditionFields(condition = {}) {
  const fields = [];
  collectConditionFields(conditionExpression(condition), fields);
  return [...new Set(fields.filter(Boolean))];
}

export function ruleMayApplyToClass(rule = {}, className, options = {}) {
  return expressionMayApplyToClass(conditionExpression(rule.when), className, options) !== false;
}

export function conditionExactValues(condition = {}, fieldName) {
  const values = [];
  collectExactValues(conditionExpression(condition), fieldName, values);
  return [...new Set(values)];
}

export function replaceConditionField(condition, oldField, newField, options = {}) {
  const expression = conditionExpression(condition);
  const changed = replaceExpressionField(expression, oldField, newField);
  if (!changed && options.setWhenMissing && condition && typeof condition === 'object') {
    condition.expression = conditionLeaf(newField, 'exists');
    return true;
  }
  return changed;
}

export function conditionSummary(condition = {}, fieldLabel = field => field, language = 'ru') {
  return expressionSummary(conditionExpression(condition), fieldLabel, language === 'en') || (language === 'en' ? 'Invalid condition' : 'некорректное условие');
}

export function evaluateConditionExpression(condition, readField) {
  return matchesExpression(conditionExpression(condition), readField);
}

export function matchesConditionExpression(condition, readField) {
  return evaluateConditionExpression(condition, readField) === true;
}

function conditionCollections(rules) {
  const result = [
    ['monitoringSuppressionRules', rules.monitoringSuppressionRules ?? []],
    ['hostProfiles', rules.hostProfiles ?? []],
    ['groupSelectionRules', rules.groupSelectionRules ?? []],
    ['templateSelectionRules', rules.templateSelectionRules ?? []],
    ['interfaceAddressRules', rules.interfaceAddressRules ?? []],
    ['interfaceSelectionRules', rules.interfaceSelectionRules ?? []],
    ['tagSelectionRules', rules.tagSelectionRules ?? []],
    ['proxySelectionRules', rules.proxySelectionRules ?? []],
    ['proxyGroupSelectionRules', rules.proxyGroupSelectionRules ?? []],
    ['hostMacroSelectionRules', rules.hostMacroSelectionRules ?? []],
    ['inventorySelectionRules', rules.inventorySelectionRules ?? []],
    ['interfaceProfileSelectionRules', rules.interfaceProfileSelectionRules ?? []],
    ['hostStatusSelectionRules', rules.hostStatusSelectionRules ?? []],
    ['maintenanceSelectionRules', rules.maintenanceSelectionRules ?? []],
    ['tlsPskSelectionRules', rules.tlsPskSelectionRules ?? []],
    ['valueMapSelectionRules', rules.valueMapSelectionRules ?? []]
  ];
  for (const [index, profile] of (rules.hostProfiles ?? []).entries()) {
    result.push([`hostProfiles[${index}].interfaces`, profile?.interfaces ?? []]);
  }
  return result.filter(([, entries]) => Array.isArray(entries));
}

function validateRuleCondition(rule, path, errors) {
  if (rule?.enabled !== undefined && typeof rule.enabled !== 'boolean') {
    errors.push(`${path}.enabled must be boolean.`);
  }
  validateExpression(rule?.when?.expression, `${path}.when.expression`, errors);
}

function validateProfileScopedRules(rules, errors) {
  const names = new Map();
  for (const [index, profile] of (rules.hostProfiles ?? []).entries()) {
    const path = `hostProfiles[${index}]`;
    const name = normalizeValue(profile?.name);
    if (!name) {
      errors.push(`${path}.name is required.`);
    } else if (names.has(name)) {
      errors.push(`${path}.name is a duplicate of hostProfiles[${names.get(name)}].name.`);
    } else {
      names.set(name, index);
    }
    validateProfileFields(profile, profile, path, rules, errors);
    if (Array.isArray(profile?.interfaces)) {
      profile.interfaces.forEach((item, i) =>
        validateProfileFields(item, profile, `${path}.interfaces[${i}]`, rules, errors));
    }
  }
  for (const collection of profileScopedRuleCollections) {
    const entries = rules?.[collection];
    if (!Array.isArray(entries)) {
      continue;
    }
    entries.forEach((rule, index) => validateProfileScopedRule(rule, `${collection}[${index}]`, rules, errors));
  }
}

function validateProfileScopedRule(rule, path, rules, errors) {
  if (!isProfileScopedRule(rule, rules)) {
    return;
  }

  const fields = conditionFields(rule.when);
  for (const field of fields) {
    if (sameField(field, 'className') || sameField(field, 'outputProfile')) {
      errors.push(`${path} cannot use '${field}' when scoped to hostProfile; derive the class from the profile.`);
    }
  }

  const profileNames = [requiredHostProfileName(rule)];
  const profile = (rules?.hostProfiles ?? [])
    .find(item => sameValue(item?.name, profileNames[0], {}));
  if (!profile) {
    errors.push(`${path}.when.expression references unknown hostProfile '${profileNames[0]}'.`);
    return;
  }
  if (rule?.enabled !== false && profile.enabled === false) {
    errors.push(`${path} references disabled hostProfile '${profile.name}'.`);
  }

  validateProfileFields(rule, profile, path, rules, errors, fields);
}

function validateProfileFields(rule, profile, path, rules, errors, selectionFields) {
  const dependencies = new Set(conditionOperandFields(rule?.when?.expression));
  const fields = new Set(selectionFields ?? conditionFields(rule?.when));
  fields.add(rule?.valueField);
  if (rule === profile) fields.add(profile?.zabbixHostIdField);
  for (const field of dependencies) {
    if (field.toLowerCase() !== 'code' && !Object.hasOwn(rules.source?.fields ?? {}, field)) {
      errors.push(`${path} references unknown source field '${field}' in a substitution.`);
    }
  }
  const profileClasses = requiredProfileValues(profile?.when?.expression, 'className');
  if (selectionFields && profileClasses.length !== 1) {
    errors.push(`${path}.when.expression cannot derive exactly one CMDBuild class from hostProfile '${profile.name}'.`);
    return;
  }
  for (const field of fields) {
    if (!field) continue;
    if (!dependencies.has(field) && ['eventType', 'hostProfile', 'className', 'outputProfile'].some(name => sameField(field, name))) continue;
    const sourceField = dependencies.has(field) ? rules.source?.fields?.[field] : sourceFieldRule(rules, field);
    const sourceClass = cmdbPathClassName(sourceField?.cmdbPath);
    if (sourceClass && profileClasses.length !== 1) {
      errors.push(`${path}.when.expression cannot derive exactly one CMDBuild class from hostProfile '${profile.name}'.`);
      return;
    }
    if (sourceClass && !sameValue(sourceClass, profileClasses[0], {})) {
      errors.push(`${path} field '${field}' belongs to CMDBuild class '${sourceClass}', not hostProfile '${profile.name}' class '${profileClasses[0]}'.`);
    }
  }
}

function collectRequiredEqualsValues(expression, fieldName, values) {
  if (!expression || typeof expression !== 'object') {
    return;
  }
  const operator = normalizeOperator(expression.operator);
  if (operator === 'all') {
    (expression.items ?? []).forEach(item => collectRequiredEqualsValues(item, fieldName, values));
    return;
  }
  if (operator === 'equals' && sameField(expression.field, fieldName) && typeof expression.value === 'string' && expression.value.trim()) {
    values.push(expression.value);
  }
}

function normalizeValue(value) {
  return String(value ?? '').trim().toLowerCase();
}

function requiredProfileValues(expression, fieldName, values = []) {
  if (!expression || typeof expression !== 'object') {
    return values;
  }
  const operator = normalizeOperator(expression.operator);
  if (operator === 'all' && Array.isArray(expression.items)) {
    expression.items.forEach(item => requiredProfileValues(item, fieldName, values));
  } else if (operator === 'equals' && sameField(expression.field, fieldName) && typeof expression.value === 'string' && expression.value.trim()) {
    values.push(expression.value);
  } else if (operator === 'regex' && sameField(expression.field, fieldName) && typeof expression.pattern === 'string') {
    let literal = expression.pattern.replaceAll('(?i)', '').trim();
    if (literal.startsWith('^') && literal.endsWith('$')) literal = literal.slice(1, -1);
    if (literal && !/[\[\](){}|*+?]/.test(literal)) values.push(literal.replaceAll('\\', '').trim());
  }
  return [...new Map(values.map(value => [String(value).trim().toLowerCase(), value])).values()];
}

function sourceFieldRule(rules, fieldName) {
  if (Object.hasOwn(rules?.source?.fields ?? {}, fieldName)) return rules.source.fields[fieldName];
  return Object.entries(rules?.source?.fields ?? {})
    .find(([field]) => sameField(field, fieldName))?.[1];
}

function cmdbPathClassName(cmdbPath) {
  return String(cmdbPath ?? '').split('.')[0].trim();
}

function validateExpression(expression, path, errors) {
  if (!expression || typeof expression !== 'object' || Array.isArray(expression)) {
    errors.push(`${path} is required.`);
    return;
  }

  for (const key of ['field', 'value', 'pattern']) {
    if (Object.hasOwn(expression, key) && typeof expression[key] !== 'string') {
      errors.push(`${path}.${key} must be a string.`);
      return;
    }
  }
  const operator = typeof expression.operator === 'string' ? expression.operator.trim() : '';
  const normalized = normalizeOperator(operator);
  if (!groupOperators.has(normalized) && !leafOperators.has(normalized)) {
    errors.push(`${path}.operator '${operator}' is unsupported.`);
    return;
  }

  const items = Array.isArray(expression.items) ? expression.items : [];
  if (normalized === 'all' || normalized === 'any') {
    if (items.length === 0) {
      errors.push(`${path}.items must contain at least one condition.`);
    }
    items.forEach((item, index) => validateExpression(item, `${path}.items[${index}]`, errors));
    return;
  }

  if (normalized === 'not') {
    if (items.length !== 1) {
      errors.push(`${path}.items must contain exactly one condition for operator 'not'.`);
    }
    items.forEach((item, index) => validateExpression(item, `${path}.items[${index}]`, errors));
    return;
  }

  if (normalized === 'always') {
    return;
  }

  if (!String(expression.field ?? '').trim()) {
    errors.push(`${path}.field is required for operator '${operator}'.`);
  }
  const text = operand(expression, normalized) ?? '';
  const literal = text.replace(placeholder, '#');
  if (literal.includes('${') || (text.includes('${') && ['hostprofile', 'classname', 'outputprofile'].includes(String(expression.field).toLowerCase()))) {
    errors.push(`${path} contains an invalid attribute substitution.`);
  }
  if (isIPv4Operator(normalized) && (text.includes('#') || !validIPv4Template(literal))) {
    errors.push(`${path}: IPv4 / CIDR: ${text}`);
  }
  if (normalized === 'equals' || normalized === 'notequals') {
    if (!text.trim()) {
      errors.push(`${path}.value is required for operator '${operator}'; use 'empty' for blank values.`);
    }
  }
  if (normalized === 'regex' || normalized === 'notregex') {
    if (!text.trim()) {
      errors.push(`${path}.pattern is required for operator '${operator}'.`);
    } else if (text.includes('${') && unsafeRegexSubstitution(text)) {
      errors.push(`${path}.pattern cannot substitute attributes inside a character class or escape sequence.`);
    } else {
      try {
        compileRegex(literal);
      } catch (error) {
        errors.push(`${path}.pattern is invalid: ${error.message}`);
      }
    }
  }
}

function validateRuleProperties(value, path, errors) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateRuleProperties(item, `${path}[${index}]`, errors));
    return;
  }
  if (!value || typeof value !== 'object') {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key.toLowerCase() === 'enabled' && key !== 'enabled' && path.toLowerCase() !== '$.source.fields') {
      errors.push(`${path}.${key} must be spelled enabled.`);
    }
    if (legacyProperties.has(key)) {
      errors.push(`${path}.${key} is not supported; use when.expression.`);
    }
    if (key === 'templatesRef' && item === 'defaults.templates') {
      errors.push(`${path}.${key} is not supported; declare every monitoring template in templateSelectionRules.`);
    }
    validateRuleProperties(item, `${path}.${key}`, errors);
  }
}

function collectConditionFields(expression, fields) {
  if (!expression || typeof expression !== 'object') {
    return;
  }
  const operator = normalizeOperator(expression.operator);
  if (groupOperators.has(operator)) {
    if (Array.isArray(expression.items)) expression.items.forEach(item => collectConditionFields(item, fields));
  } else if (operator !== 'always' && expression.field) {
    fields.push(expression.field, ...conditionOperandFields(expression));
  }
}

function collectExactValues(expression, fieldName, values) {
  if (!expression || typeof expression !== 'object') {
    return;
  }
  const operator = normalizeOperator(expression.operator);
  if (groupOperators.has(operator)) {
    (expression.items ?? []).forEach(item => collectExactValues(item, fieldName, values));
    return;
  }
  if ((operator === 'equals' || operator === 'regex') && sameField(expression.field, fieldName)) {
    if (operator === 'equals' && expression.value) {
      values.push(expression.value);
    } else if (operator === 'regex') {
      values.push(...regexLiteralValues(expression.pattern));
    }
  }
}

function replaceExpressionField(expression, oldField, newField) {
  if (!expression || typeof expression !== 'object') {
    return false;
  }
  const operator = normalizeOperator(expression.operator);
  if (groupOperators.has(operator)) {
    return (expression.items ?? []).some(item => replaceExpressionField(item, oldField, newField));
  }
  if (expression.field && sameField(expression.field, oldField)) {
    expression.field = newField;
    return true;
  }
  return false;
}

function expressionMayApplyToClass(expression, className, options) {
  if (!expression || typeof expression !== 'object') return null;
  const operator = normalizeOperator(expression.operator);
  if (operator === 'always') return true;
  if (operator === 'all' || operator === 'any') {
    const decisive = operator === 'any';
    const matches = (expression.items ?? []).map(item => expressionMayApplyToClass(item, className, options));
    return matches.includes(decisive) ? decisive : matches.includes(null) ? null : !decisive;
  }
  if (operator === 'not') {
    const match = expressionMayApplyToClass(expression.items?.[0], className, options);
    return match === null ? null : !match;
  }
  if (!sameField(expression.field, 'className') || String(expression.value ?? expression.pattern ?? '').includes('${')) return null;
  if (operator === 'equals') {
    return sameValue(expression.value, className, options);
  }
  if (operator === 'notequals') {
    return !sameValue(expression.value, className, options);
  }
  if (operator === 'regex') {
    try {
      return compileRegex(expression.pattern).test(className);
    } catch {
      return false;
    }
  }
  if (operator === 'notregex') {
    try {
      return !compileRegex(expression.pattern).test(className);
    } catch {
      return true;
    }
  }
  return null;
}

function matchesExpression(expression, readField) {
  if (!expression || typeof expression !== 'object') {
    return false;
  }
  const operator = normalizeOperator(expression.operator);
  if (operator === 'always') {
    return true;
  }
  if (operator === 'all' || operator === 'any') {
    if (!Array.isArray(expression.items) || !expression.items.length) return false;
    const decisive = operator === 'any';
    let result = !decisive;
    for (const child of expression.items) {
      const match = matchesExpression(child, readField);
      if (match === decisive) return decisive;
      if (match === null) result = null;
    }
    return result;
  }
  if (operator === 'not') {
    if (!Array.isArray(expression.items) || expression.items.length !== 1) return false;
    const match = matchesExpression(expression.items[0], readField);
    return match === null ? null : !match;
  }

  const value = String(readField(expression.field) ?? '').trim();
  if (operator === 'exists') {
    return value !== '';
  }
  if (operator === 'empty') {
    return value === '';
  }
  const text = operand(expression, operator);
  if (!text?.trim()) return null;
  const right = resolveOperand(text, readField, operator.endsWith('regex'));
  if (right === null || (!value && text.includes('${'))) return null;
  if (isIPv4Operator(operator)) return compareIPv4(operator, value, right);
  if (value === '') {
    return false;
  }
  if (operator === 'equals') {
    return value.localeCompare(right.trim(), undefined, { sensitivity: 'accent' }) === 0;
  }
  if (operator === 'notequals') {
    return value.localeCompare(right.trim(), undefined, { sensitivity: 'accent' }) !== 0;
  }
  try {
    if (operator === 'regex') {
      return compileRegex(right).test(value);
    }
    if (operator === 'notregex') {
      return !compileRegex(right).test(value);
    }
  } catch {
    return null;
  }
  return false;
}

function expressionSummary(expression, fieldLabel, english) {
  if (!expression || typeof expression !== 'object') {
    return '';
  }
  const operator = normalizeOperator(expression.operator);
  if (operator === 'always') {
    return english ? 'Always' : 'Всегда';
  }
  if (operator === 'all' || operator === 'any') {
    const separator = operator === 'all' ? (english ? ' AND ' : ' И ') : (english ? ' OR ' : ' ИЛИ ');
    return `(${(expression.items ?? []).map(item => expressionSummary(item, fieldLabel, english)).filter(Boolean).join(separator)})`;
  }
  if (operator === 'not') {
    return `${english ? 'NOT' : 'НЕ'} (${expressionSummary(expression.items?.[0], fieldLabel, english)})`;
  }
  const field = fieldLabel(expression.field || '?');
  if (isIPv4Operator(operator)) return `${field} ${expression.operator} ${expression.value ?? ''}`;
  return {
    equals: `${field} = ${expression.value ?? ''}`,
    notequals: `${field} != ${expression.value ?? ''}`,
    regex: `${field} regex ${expression.pattern ?? ''}`,
    notregex: `${field} not regex ${expression.pattern ?? ''}`,
    exists: `${field} ${english ? 'is set' : 'заполнено'}`,
    empty: `${field} ${english ? 'is empty' : 'пусто'}`
  }[operator] ?? '';
}

function compileRegex(pattern) {
  const value = String(pattern ?? '');
  const ignoreCase = value.startsWith('(?i)');
  return new RegExp(ignoreCase ? value.slice(4) : value, ignoreCase ? 'i' : '');
}

function regexLiteralValues(pattern) {
  const cleaned = String(pattern ?? '').replaceAll('(?i)', '').replace(/\^|\$/g, '').replace(/[()]/g, '');
  if (!cleaned.includes('|')) {
    const value = cleaned.replace(/\\/g, '').replace(/[\[\]{}.*+?^$]/g, '').trim();
    return value ? [value] : [];
  }
  return cleaned.split('|').map(value => value.replace(/\\/g, '').replace(/[\[\]{}.*+?^$]/g, '').trim()).filter(Boolean);
}

function sameField(left, right) {
  return String(left ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase()
    === String(right ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function sameValue(left, right, options) {
  const normalize = options.normalize ?? (value => String(value ?? '').trim().toLowerCase());
  return normalize(left) === normalize(right);
}
