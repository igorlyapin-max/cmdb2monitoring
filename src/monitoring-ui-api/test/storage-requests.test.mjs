import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { cmdbuildRequestBody } from '../lib/cmdbuild-request.mjs';
import { encryptStoredValue, decryptStoredValue } from '../lib/stored-value.mjs';

test('v1 Redis records round-trip; invalid records are treated as absent', () => {
  const secret = randomUUID();
  const record = { id: randomUUID(), role: 'viewer' };
  const raw = encryptStoredValue(record, secret);
  const envelope = JSON.parse(raw);
  assert.equal(envelope.v, 1);
  assert.equal(Buffer.from(envelope.tag, 'base64url').length, 16);
  assert.deepEqual(decryptStoredValue(raw, secret), record);
  assert.equal(decryptStoredValue(raw, randomUUID()), null);
  assert.equal(decryptStoredValue('invalid', secret), null);
  for (const change of [{ v: 0 }, { iv: '' }, { tag: envelope.tag.slice(0, 16) }, { tag: envelope.tag + '!' }, { data: '' }]) {
    assert.equal(decryptStoredValue(JSON.stringify({ ...envelope, ...change }), secret), null);
  }
});

test('CMDBuild accepts only administrative JSON writes for supported operations', () => {
  const path = '/administration/classes';
  const body = { name: 'Test', description: 'Test', type: 'standard', active: true, prototype: false, parent: 'Class' };
  assert.deepEqual(JSON.parse(cmdbuildRequestBody('POST', path, body)), body);
  assert.equal(cmdbuildRequestBody('DELETE', '/administration/etl/webhook/test/'), undefined);
  assert.equal(cmdbuildRequestBody('GET', '/classes'), undefined);
  assert.throws(() => cmdbuildRequestBody('POST', path, Buffer.from('data')));
  assert.throws(() => cmdbuildRequestBody('POST', path, { ...body, extra: true }));
  assert.throws(() => cmdbuildRequestBody('GET', path, body));
  assert.throws(() => cmdbuildRequestBody('POST', '/classes', body));
});
