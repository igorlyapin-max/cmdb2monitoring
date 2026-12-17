import assert from 'node:assert/strict';
import test from 'node:test';
import { createReader } from '../graph-http.mjs';

function environment(t, value) {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = value;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
}

test('production rejects unsafe CMDB endpoints before PAM lookup or sending any credentials', async t => {
  environment(t, ' Production ');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({data: {}}));
  const credentials = t.mock.fn(async () => ({token: 'fixture'}));
  for (const baseUrl of ['http://cmdb.test', 'http://127.0.0.1', 'https:cmdb.test', 'https://cmdb.test:0',
    'https://user:pass@cmdb.test', 'https://cmdb.test/?query', 'https://cmdb.test/#fragment']) {
    for (const auth of [{credentials}, {token: crypto.randomUUID()}, {username: 'reader', password: crypto.randomUUID()}]) {
      await assert.rejects(createReader({baseUrl, ...auth}).item('/classes/Asset'), {message: 'cmdb_invalid_endpoint'});
    }
  }
  assert.equal(credentials.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

for (const [mode, baseUrl] of [['production', 'https://cmdb.test:8443/api'], ['development', 'http://127.0.0.1:8080/api']]) {
  test(mode + ' keeps the configured CMDB path and authenticates without following redirects', async t => {
    environment(t, mode);
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({data: {id: 7}}));
    const reader = createReader({baseUrl: baseUrl + '/', credentials: async () => ({token: 'fixture'})});
    assert.deepEqual(await reader.item('/classes/Asset'), {id: 7});
    const [url, options] = fetch.mock.calls[0].arguments;
    assert.equal(url, baseUrl + '/classes/Asset');
    assert.equal(options.headers.authorization, 'Bearer fixture');
    assert.equal(options.redirect, 'manual');
  });
}
