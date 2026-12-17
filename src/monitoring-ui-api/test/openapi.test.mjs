import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const root = new URL('../../../aa/openapi/', import.meta.url);
const specs = new Map(readdirSync(root).filter(file => file.endsWith('.openapi.yaml'))
  .map(file => [file, parse(readFileSync(new URL(file, root), 'utf8'))]));
const anonymous = new Set([
  'get /health', 'get /ready', 'get /metrics', 'get /api/auth/status', 'post /api/auth/login',
  'get /auth/saml2/metadata', 'get /auth/saml2/login', 'post /auth/saml2/acs',
  'get /auth/oauth2/login', 'get /auth/oauth2/callback'
]);

// The BFF shares schemas with the worker. Resolve only repository-local files.
function resolve(file, node) {
  const seen = new Set();
  while (node?.$ref) {
    const ref = node.$ref;
    assert.ok(!seen.has(file + ref), 'Cyclic reference ' + ref);
    seen.add(file + ref);
    const [target, pointer] = ref.split('#');
    if (target) file = target.replace(/^\.\//, '');
    assert.ok(specs.has(file) && pointer?.startsWith('/'), ref);
    node = pointer.slice(1).split('/').reduce((value, key) => value?.[key], specs.get(file));
    assert.ok(node, 'Missing reference ' + ref);
  }
  return node;
}

function validateSchemas(file, node, path = '') {
  if (!node || typeof node !== 'object') return;
  if (node.$ref) resolve(file, node);
  if (node.type === 'array') {
    assert.ok(node.items && Number.isInteger(node.maxItems) && node.maxItems > 0, path + ': bounded array required');
  }
  for (const [name, value] of Object.entries(node)) validateSchemas(file, value, path + '/' + name);
}

assert.ok(specs.size >= 6, 'Missing OpenAPI contracts');
for (const [file, spec] of specs) {
  test(file + ': response bodies, references, array limits and endpoint access', () => {
    validateSchemas(file, spec);
    for (const server of spec.servers) assert.ok(server.url === '/' || server.url.startsWith('https://'), file);
    for (const [path, methods] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (!/^(get|post|put|delete|patch|head|options|trace)$/.test(method)) continue;
        const label = method + ' ' + path;
        const security = operation.security ?? spec.security;
        assert.ok(Array.isArray(security), label);
        if (security.length === 0) {
          assert.ok(anonymous.has(label) && operation['x-access-reason'], label);
        }
        for (const requirement of security) {
          const names = Object.keys(requirement);
          assert.ok(names.length && names.every(name => spec.components.securitySchemes[name]), label);
        }
        assert.ok(Object.keys(operation.responses).length, label);
        for (const [code, value] of Object.entries(operation.responses)) {
          const response = resolve(file, value);
          assert.ok(response.description, label + ' ' + code);
          if (code === '302') {
            assert.equal(response.headers?.Location?.schema?.type, 'string', label);
          } else if (!['204', '304'].includes(code)) {
            const media = Object.values(response.content ?? {});
            assert.ok(media.length && media.every(item => item.schema), label + ' ' + code);
          }
        }
      }
    }
  });
}
