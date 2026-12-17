const definitions = [
  ['POST', /^\/administration\/classes$/, ['name', 'description', 'type', 'prototype', 'active', 'parent']],
  ['POST', /^\/administration\/classes\/[^/?#]+\/attributes$/, [
    'name', 'description', 'mode', 'type', 'maxLength', 'active', 'showInGrid', 'showInReducedGrid', 'unique', 'mandatory'
  ]]
];
const webhookFields = ['code', 'description', 'event', 'target', 'method', 'url', 'headers', 'body', 'language', 'active'];
const webhookItem = /^\/administration\/etl\/webhook\/[^/?#]+\/$/;

export function cmdbuildRequestBody(method, path, payload) {
  if (method === 'GET' && payload === undefined) return undefined;
  if (method === 'DELETE' && webhookItem.test(path) && payload === undefined) return undefined;
  const webhook = (method === 'POST' && path === '/administration/etl/webhook/') ||
    (method === 'PUT' && webhookItem.test(path));
  const fields = webhook ? webhookFields : definitions.find(([verb, pattern]) => verb === method && pattern.test(path))?.[2];
  if (!fields || !payload || Object.getPrototypeOf(payload) !== Object.prototype ||
      Object.keys(payload).some(key => !fields.includes(key))) {
    throw new TypeError('Invalid CMDBuild request.');
  }
  for (const field of fields) {
    const value = payload[field];
    if (webhook && (field === 'headers' || field === 'body')) {
      if (value && Object.getPrototypeOf(value) === Object.prototype) continue;
    } else if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) {
      continue;
    }
    throw new TypeError('Invalid CMDBuild request field.');
  }
  return JSON.stringify(payload);
}
