import { testDirectory } from './api-test-server.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

const serviceRoot = resolve(new URL('..', import.meta.url).pathname);
const repositoryRoot = resolve(serviceRoot, '../..');

test('CMDBuild credentials are validated before they are saved and distinguish 401 from 403', async () => {
  const directory = await testDirectory('.monitoring-ui-api-cmdbuild-credentials-');
  const cmdbuild = await startCmdbuildStub();
  const port = await reservePort();
  const usersPath = join(directory, 'users.json');
  const activeRulesPath = join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json');
  const password = 'test-local-admin-password';
  await writeFile(usersPath, JSON.stringify({
    version: 1,
    users: [{
      username: 'admin',
      displayName: 'Test Admin',
      role: 'admin',
      password: passwordHash(password),
      mustChangePassword: false
    }]
  }), 'utf8');

  const process = startServer(port, directory, activeRulesPath, usersPath, {
    CMDBUILD_BASE_URL: `${cmdbuild.baseUrl}/cmdbuild/services/rest/v4`,
    MONITORING_UI_OUTBOUND_ALLOWED_HOSTS: '127.0.0.1'
  });
  try {
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    assert.equal(login.status, 200);
    const headers = {
      cookie: login.headers.get('set-cookie'),
      'x-csrf-token': login.body.csrfToken
    };

    const initialRuntime = await request(port, '/api/settings/runtime', { headers: { cookie: headers.cookie } });
    assert.equal(initialRuntime.status, 200);
    assert.equal(initialRuntime.body.cmdbuild.catalogSyncTimeoutSeconds, 300);

    const savedRuntime = await request(port, '/api/settings/runtime', {
      method: 'PUT',
      headers,
      body: {
        cmdbuild: {
          baseUrl: `${cmdbuild.baseUrl}/cmdbuild/services/rest/v4`,
          maxTraversalDepth: 2,
          catalogSyncTimeoutSeconds: 1
        }
      }
    });
    assert.equal(savedRuntime.status, 200);
    assert.equal(savedRuntime.body.cmdbuild.catalogSyncTimeoutSeconds, 60);

    const rejected = await saveCmdbuildCredentials(port, headers, 'rejected', 'password');
    assert.equal(rejected.status, 428);
    assert.equal(rejected.body.error, 'credentials_required');
    assert.equal((await authStatus(port, headers.cookie)).body.user.cmdbuild.credentialsConfigured, false);

    const denied = await saveCmdbuildCredentials(port, headers, 'denied', 'password');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'cmdbuild_access_denied');
    assert.equal((await authStatus(port, headers.cookie)).body.user.cmdbuild.credentialsConfigured, false);

    const html = await saveCmdbuildCredentials(port, headers, 'html', 'password');
    assert.equal(html.status, 502);
    assert.equal(html.body.error, 'cmdbuild_invalid_response');
    assert.equal((await authStatus(port, headers.cookie)).body.user.cmdbuild.credentialsConfigured, false);

    const accepted = await saveCmdbuildCredentials(port, headers, 'reader', 'password');
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.user.cmdbuild.credentialsConfigured, true);

    cmdbuild.setResponseDelay(75);
    const started = await syncCmdbuildCatalog(port, headers);
    assert.equal(started.status, 202);
    assert.equal(started.body.status, 'running');
    assert.equal(started.body.timeoutSeconds, 60);
    const sameJob = await syncCmdbuildCatalog(port, headers);
    assert.equal(sameJob.status, 202);
    assert.equal(sameJob.body.operationId, started.body.operationId);
    const succeeded = await waitForCatalogSync(port, headers);
    assert.equal(succeeded.status, 'succeeded');
    assert.equal((await request(port, '/api/cmdbuild/catalog', { headers: { cookie: headers.cookie } })).status, 200);

    cmdbuild.setReaderStatus(401);
    const staleCredentials = await syncCmdbuildCatalog(port, headers);
    assert.equal(staleCredentials.status, 202);
    const staleFailure = await waitForCatalogSync(port, headers);
    assert.equal(staleFailure.status, 'failed');
    assert.equal(staleFailure.error.code, 'credentials_required');

    cmdbuild.setReaderStatus(200);
    const refreshed = await saveCmdbuildCredentials(port, headers, 'reader', 'password');
    assert.equal(refreshed.status, 200);

    cmdbuild.setReaderStatus(403);
    const accessDenied = await syncCmdbuildCatalog(port, headers);
    assert.equal(accessDenied.status, 202);
    const deniedFailure = await waitForCatalogSync(port, headers);
    assert.equal(deniedFailure.status, 'failed');
    assert.equal(deniedFailure.error.code, 'cmdbuild_access_denied');
  } finally {
    process.kill('SIGTERM');
    await onceExit(process);
    await new Promise(resolvePromise => cmdbuild.server.close(resolvePromise));
    await rm(directory, { recursive: true, force: true });
  }
});

test('webhook Authorization sync writes only mismatched headers on owned hooks at the configured receiver', async () => {
  const token = randomBytes(32).toString('hex');
  const receiver = 'https://webhooks.example.test/webhooks/cmdbuild';
  const makeWebhook = (id, options = {}) => ({
    _id: id,
    code: 'cmdbwebhooks2kafka-' + id,
    description: 'Fixture webhook',
    event: 'card_update_after',
    target: 'Asset',
    method: 'post',
    url: options.url ?? receiver,
    headers: { 'Content-Type': 'application/json', ...(options.authorization
      ? { authorization: options.authorization } : {}) },
    body: { managedIdentifier: options.owner ?? 'cmdb2monitoring-zabbix-host-lifecycle', value: '{card:Code}' },
    language: '',
    active: true
  });
  const records = [
    makeWebhook('fresh'),
    makeWebhook('stale', { authorization: 'Bearer old-fixture' }),
    makeWebhook('already', { authorization: 'bearer ' + token }),
    makeWebhook('foreign', { owner: 'foreign-service', authorization: 'Bearer other-fixture' }),
    makeWebhook('other-target', { url: 'https://another.example.test/webhooks/cmdbuild' }),
    makeWebhook('other-path', { url: 'https://webhooks.example.test/Webhooks/cmdbuild' }),
    makeWebhook('retry')
  ];
  const before = structuredClone(records);
  await withWebhookAuthorizationFixture({ CMDBUILD_WEBHOOK_BEARER_TOKEN: token }, records, async fixture => {
    const { call, cmdbuild } = fixture;
    const sync = () => call('/api/cmdbuild/webhooks/sync-authorization', { method: 'POST', body: {} });
    const unconfigured = await sync();
    assert.equal(unconfigured.status, 400);
    assert.equal(unconfigured.body.error, 'webhook_authorization_target_not_configured');
    assert.deepEqual(cmdbuild.webhookWrites, []);
    await configureWebhookReceiver(call, receiver);

    const oversized = await call('/api/cmdbuild/webhooks/sync-authorization', {
      method: 'POST', body: { codes: Array.from({ length: 1001 }, (_, i) => 'hook' + i) }
    });
    assert.equal(oversized.status, 400);
    assert.equal(oversized.body.error, 'webhook_sync_limit');
    assert.deepEqual(cmdbuild.webhookWrites, []);

    cmdbuild.failWebhookUpdate('retry');
    const initial = await sync();
    assert.equal(initial.status, 200);
    assert.equal(initial.body.count, 2);
    assert.equal(initial.body.skipped, 3);
    assert.equal(initial.body.failed, 1);
    assert.equal(JSON.stringify(initial.body).includes(token), false);
    assert.deepEqual(cmdbuild.webhookWrites, ['fresh', 'stale', 'retry']);
    for (const index of [0, 1]) {
      assert.deepEqual(records[index], { ...before[index], headers: {
        'Content-Type': 'application/json', Authorization: 'Bearer ' + token
      } });
    }
    assert.deepEqual(records.slice(2), before.slice(2));

    cmdbuild.failWebhookUpdate(null);
    const retry = await sync();
    assert.equal(retry.body.count, 1);
    assert.equal(retry.body.skipped, 5);
    assert.equal(retry.body.failed, 0);
    assert.deepEqual(cmdbuild.webhookWrites, ['fresh', 'stale', 'retry', 'retry']);
    const repeated = await sync();
    assert.equal(repeated.body.count, 0);
    assert.equal(repeated.body.skipped, 6);
    assert.equal(repeated.body.failed, 0);
    assert.equal(cmdbuild.webhookWrites.length, 4);

    const listed = await call('/api/cmdbuild/webhooks');
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items.length, records.length);
    assert.equal(JSON.stringify(listed.body).includes(token), false);
    assert.equal(JSON.stringify(listed.body).includes('other-fixture'), false);
    assert.equal(listed.body.items.every(item => !item.raw && !Object.keys(item.headers)
      .some(key => key.toLowerCase() === 'authorization')), true);
    assert.deepEqual(listed.body.items[0].headers, { 'Content-Type': 'application/json' });
    assert.equal(fixture.output().includes(token), false);
  });
});

test('webhook Authorization sync rejects missing and conflicting configuration before writes', async t => {
  const variants = [
    ['webhook_authorization_not_configured', { CMDBUILD_WEBHOOK_BEARER_TOKEN: '' }],
    ['webhook_authorization_conflict', {
      CMDBUILD_WEBHOOK_BEARER_TOKEN: randomBytes(32).toString('hex'),
      CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER: 'Bearer ' + randomBytes(32).toString('hex')
    }]
  ];
  for (const [expected, overrides] of variants) {
    await t.test(expected, async () => {
      await withWebhookAuthorizationFixture(overrides, [], async ({ call, cmdbuild }) => {
        const result = await call('/api/cmdbuild/webhooks/sync-authorization', { method: 'POST', body: {} });
        assert.equal(result.status, 400);
        assert.equal(result.body.error, expected);
        assert.deepEqual(cmdbuild.webhookWrites, []);
        for (const secret of Object.values(overrides).filter(Boolean)) {
          assert.equal(JSON.stringify(result.body).includes(secret), false);
        }
      });
    });
  }
});

test('managed webhook create injects server token and update preserves it', async () => {
  const token = randomBytes(32).toString('hex');
  const receiver = 'https://webhooks.example.test/webhooks/cmdbuild';
  const records = [];
  const desired = {
    code: 'cmdbwebhooks2kafka-new', event: 'card_update_after', target: 'Asset', method: 'post',
    url: receiver, headers: { 'Content-Type': 'application/json', authorization: 'Bearer untrusted-browser-value' },
    body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle' }, active: true
  };
  await withWebhookAuthorizationFixture({ CMDBUILD_WEBHOOK_BEARER_TOKEN: token }, records, async fixture => {
    const { call, cmdbuild } = fixture;
    await configureWebhookReceiver(call, receiver);
    const created = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [{ action: 'create', desired }] } });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(records[0].headers.Authorization, `Bearer ${token}`);
    assert.equal(records[0].headers['Content-Type'], 'application/json');
    assert.equal(JSON.stringify(created.body).includes(token), false);
    assert.equal(fixture.output().includes(token), false);
    const updated = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [{ action: 'update', desired }] } });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(records[0].headers.Authorization, `Bearer ${token}`);
    assert.deepEqual(cmdbuild.webhookWrites, ['create:cmdbwebhooks2kafka-new', 'cmdbwebhooks2kafka-new']);
    const sync = await call('/api/cmdbuild/webhooks/sync-authorization', { method: 'POST', body: {} });
    assert.equal(sync.body.count, 0);
    const deleted = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [{ action: 'delete', code: desired.code, desired: null }] } });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  });
});

test('webhook create batch rejects missing token or a foreign operation before writes', async () => {
  const receiver = 'https://webhooks.example.test/webhooks/cmdbuild';
  const desired = code => ({ code, event: 'card_update_after', target: 'Asset', method: 'post', url: receiver,
    headers: {}, body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle' }, active: true });
  await withWebhookAuthorizationFixture({ CMDBUILD_WEBHOOK_BEARER_TOKEN: '' }, [], async ({ call, cmdbuild }) => {
    await configureWebhookReceiver(call, receiver);
    const result = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [{ action: 'create', desired: desired('cmdbwebhooks2kafka-one') }] } });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'webhook_authorization_not_configured');
    assert.deepEqual(cmdbuild.webhookWrites, []);
  });
  await withWebhookAuthorizationFixture({ CMDBUILD_WEBHOOK_BEARER_TOKEN: randomBytes(32).toString('hex') }, [], async ({ call, cmdbuild }) => {
    await configureWebhookReceiver(call, receiver);
    const invalid = desired('cmdbwebhooks2kafka-foreign');
    invalid.body.managedIdentifier = 'another-service';
    const result = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [
      { action: 'create', desired: desired('cmdbwebhooks2kafka-one') }, { action: 'create', desired: invalid }
    ] } });
    assert.equal(result.status, 400);
    assert.deepEqual(cmdbuild.webhookWrites, []);
    const otherTarget = { ...desired('cmdbwebhooks2kafka-two'), url: 'https://another.example.test/webhooks/cmdbuild' };
    const mismatch = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [
      { action: 'create', desired: desired('cmdbwebhooks2kafka-one') }, { action: 'create', desired: otherTarget }
    ] } });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.body.error, 'webhook_target_url_not_runtime_owned');
    assert.deepEqual(cmdbuild.webhookWrites, []);
    const wrongCase = { ...desired('cmdbwebhooks2kafka-two'), url: 'https://webhooks.example.test/Webhooks/cmdbuild' };
    const caseMismatch = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [{ action: 'create', desired: wrongCase }] } });
    assert.equal(caseMismatch.status, 400);
    assert.equal(caseMismatch.body.error, 'webhook_target_url_not_runtime_owned');
    assert.deepEqual(cmdbuild.webhookWrites, []);
    const updateMismatch = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [{ action: 'update', desired: wrongCase }] } });
    assert.equal(updateMismatch.body.error, 'webhook_target_url_not_runtime_owned');
    const mixed = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [
      { action: 'create', desired: desired('cmdbwebhooks2kafka-one') },
      { action: 'delete', code: 'foreign-webhook' }
    ] } });
    assert.equal(mixed.status, 400);
    assert.deepEqual(cmdbuild.webhookWrites, []);
  });
  await withWebhookAuthorizationFixture({ CMDBUILD_WEBHOOK_BEARER_TOKEN: 'server-token', CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER: 'Bearer conflicting-token' }, [], async ({ call, cmdbuild }) => {
    await configureWebhookReceiver(call, receiver);
    const result = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [{ action: 'create', desired: desired('cmdbwebhooks2kafka-one') }] } });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'webhook_authorization_conflict');
    assert.deepEqual(cmdbuild.webhookWrites, []);
    assert.doesNotMatch(JSON.stringify(result.body), /server-token|conflicting-token/);
  });
});

test('actual related webhook requires admin even with a lifecycle code and a forged current record', async () => {
  const receiver = 'https://webhooks.example.test/webhooks/cmdbuild';
  const direct = {
    _id: 'direct', code: 'cmdbwebhooks2kafka-lifecycle', url: receiver, target: 'Asset', active: true,
    body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle', TriggerType: 'related' }
  };
  const related = {
    ...direct, _id: 'other', code: 'cmdbwebhooks2kafka-ordinary',
    body: JSON.stringify({ ...direct.body, triggerType: 'Related', className: 'Asset' })
  };
  await withWebhookAuthorizationFixture({ CMDBUILD_WEBHOOK_BEARER_TOKEN: 'test-token' }, [direct, related],
    async ({ call, cmdbuild, loginAs }) => {
      await configureWebhookReceiver(call, receiver);
      const editor = await loginAs('editor');
      const forged = { ...related, body: direct.body };
      for (const action of ['create', 'update', 'delete']) {
        const result = await editor('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations: [
          { action: 'update', desired: direct },
          { action, code: related.code, current: forged, desired: action === 'delete' ? null : forged }
        ] } });
        assert.equal(result.status, 403);
        assert.equal(result.body.error, 'admin_required');
      }
      const sync = body => editor('/api/cmdbuild/webhooks/sync-authorization', { method: 'POST', body });
      assert.equal((await sync({ codes: [direct.code, related.code] })).status, 403);
      assert.deepEqual(cmdbuild.webhookWrites, []);
      assert.equal((await sync({})).status, 200);
      assert.deepEqual(cmdbuild.webhookWrites, ['direct']);
    });
});

test('webhook routing cannot switch kind, class or event even for admin; TriggerType remains card data', async () => {
  const receiver = 'https://webhooks.example.test/webhooks/cmdbuild';
  const direct = {
    code: 'cmdbwebhooks2kafka-asset-update', url: receiver, target: 'Asset', event: 'card_update_after', active: true,
    body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle', className: 'Asset', eventType: 'update',
      id: '{card:Id}', TriggerType: 'related' }
  };
  const related = {
    ...direct, code: 'cmdbwebhooks2kafka-dependency-asset-update',
    headers: { 'Content-Type': 'application/json', 'X-Route': 'monitoring' },
    body: { ...direct.body, triggerType: 'related', TriggerType: 'direct' }
  };
  const records = [];
  await withWebhookAuthorizationFixture({ CMDBUILD_WEBHOOK_BEARER_TOKEN: 'test-token' }, records,
    async ({ call, cmdbuild, loginAs }) => {
      await configureWebhookReceiver(call, receiver);
      const apply = (caller, operations) => caller('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations } });
      const editor = await loginAs('editor');
      assert.equal((await apply(editor, [{ action: 'create', desired: direct }])).status, 200);
      for (const key of ['triggerType', 'TRIGGERTYPE', 'triggertype', 'TriGGerTYPE']) {
        const desired = { ...direct, code: 'cmdbwebhooks2kafka-extra', body: { ...direct.body, [key]: 'related' } };
        assert.equal((await apply(editor, [{ action: 'create', desired }])).status, 403);
      }
      const invalid = [
        { ...related, body: direct.body },
        { ...related, body: { ...related.body, triggerType: 'direct' } },
        { ...related, body: { ...related.body, triggerType: '{card:TriggerType}' } },
        { ...related, body: { ...related.body, TRIGGERTYPE: 'direct' } },
        { ...related, body: { ...related.body, className: 'Other' } },
        { ...related, target: 'Other' },
        { ...related, body: { ...related.body, eventType: 'delete' } },
        { ...related, event: 'card_create_after' },
        { ...related, event: 'card_unknown_after', body: { ...related.body, eventType: 'unknown' } }
      ];
      for (const desired of invalid) {
        const rejected = await apply(call, [{ action: 'create', desired }]);
        assert.equal(rejected.status, 400, JSON.stringify(desired));
      }
      assert.equal((await apply(call, [{ action: 'create', desired: related }])).status, 200);
      const [currentDirect, current] = (await call('/api/cmdbuild/webhooks')).body.items;
      const update = (current, desired) => ({ action: 'update', current, desired });
      for (const desired of invalid) {
        const rejected = await apply(call, [update(currentDirect, direct), update(current, desired)]);
        assert.equal(rejected.status, 400, JSON.stringify(desired));
      }
      for (const operation of [
        update(currentDirect, { ...direct, body: related.body }),
        update(current, { ...related, target: 'Other', body: { ...related.body, className: 'Other' } }),
        update(current, { ...related, event: 'card_create_after', body: { ...related.body, eventType: 'create' } })
      ]) {
        assert.equal((await apply(call, [operation])).status, 409);
      }
      assert.deepEqual(cmdbuild.webhookWrites, ['create:' + direct.code, 'create:' + related.code]);
      const directWithBoth = { ...direct, body: { ...direct.body, triggerType: 'direct' } };
      assert.equal((await apply(editor, [update(currentDirect, directWithBoth)])).status, 200);
      assert.equal(records[0].body.TriggerType, 'related');
      const cardAttribute = { ...direct, code: 'cmdbwebhooks2kafka-attribute',
        body: { ...direct.body, TriggerType: '{card:TriggerType}' } };
      assert.equal((await apply(editor, [{ action: 'create', desired: cardAttribute }])).status, 200);
      assert.equal(records[2].body.TriggerType, '{card:TriggerType}');
      assert.deepEqual(current.headers, related.headers);
      assert.equal((await apply(call, [update(current, { ...related, headers: {}, description: 'Changed' })])).status, 200);
      assert.deepEqual(records[1].headers, { ...related.headers, Authorization: 'Bearer test-token' });
      const fresh = (await call('/api/cmdbuild/webhooks')).body.items[1];
      assert.equal((await apply(call, [update(fresh, { ...related, headers: { 'x-route': 'new' } })])).status, 200);
      assert.deepEqual(records[1].headers, { 'Content-Type': 'application/json', 'x-route': 'new', Authorization: 'Bearer test-token' });
    });
});

test('related updates require fresh snapshots; deletes require ready worker decisions for the stored target', async () => {
  const receiver = 'https://webhooks.example.test/webhooks/cmdbuild';
  const hook = {
    _id: 'related', code: 'cmdbwebhooks2kafka-ordinary', url: receiver, target: 'Asset', active: true,
    headers: { Authorization: 'Bearer private-token' }, event: 'card_update_after',
    body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle', triggerType: 'related', className: 'Asset', eventType: 'update' }
  };
  const records = [hook, { ...hook, _id: 'another', code: 'cmdbwebhooks2kafka-dependency-asset-create',
    event: 'card_create_after', body: { ...hook.body, eventType: 'create' } }];
  await withWebhookAuthorizationFixture({}, records, async ({ call, cmdbuild }) => {
    await configureWebhookReceiver(call, receiver);
    const list = async () => (await call('/api/cmdbuild/webhooks')).body.items;
    const [current] = await list();
    const apply = operations => call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations } });
    const desired = { ...current, description: 'Changed' };
    const downgraded = await apply([{ action: 'update', current,
      desired: { ...desired, body: { ...desired.body, triggerType: undefined, TriggerType: 'related' } } }]);
    assert.equal(downgraded.status, 409);
    for (const action of ['update', 'delete']) {
      for (const snapshot of [undefined, { ...current, active: undefined }, { ...current, active: false },
        { ...current, body: {} }, { ...current, _id: 'old' }, { ...current, target: 'Other' }]) {
        const stale = await apply([{ action, code: current.code, current: snapshot, desired: action === 'update' ? desired : null }]);
        assert.equal(stale.status, 409);
        assert.equal(stale.body.error, 'webhook_plan_stale');
      }
    }
    assert.deepEqual(cmdbuild.webhookWrites, []);
    assert.equal((await apply([{ action: 'update', current, desired }])).status, 200);
    assert.equal(records[0].headers.Authorization, hook.headers.Authorization);

    const [fresh, another] = await list();
    const rejected = { className: 'Asset', enabled: false, status: 'rejected' };
    const ready = { available: true, settings: { enabled: true }, index: { state: 'ready' }, candidates: [rejected] };
    const deletion = { action: 'delete', code: fresh.code, current: fresh, target: 'Other', status: ready };
    const batch = [{ action: 'update', current: another, desired: another }, deletion];
    for (const status of [
      { ...ready, available: false }, { ...ready, settings: { enabled: false } },
      ...['stale', 'building', 'disabled', 'error', 'missing'].map(state => ({ ...ready, index: { state } })),
      { ...ready, index: { state: 'ready', error: 'sync_failed' } },
      ...[[], [{ ...rejected, className: 'Other' }], [rejected, rejected], [{ ...rejected, enabled: true }],
        ...['new', 'changed', 'enabled', undefined].map(status => [{ ...rejected, status }])]
        .map(candidates => ({ ...ready, candidates }))
    ]) {
      cmdbuild.setDependencyStatus(status);
      const result = await apply(batch);
      assert.equal(result.status, 409, JSON.stringify(status));
    }
    cmdbuild.setDependencyStatus(ready, 403);
    assert.equal((await apply(batch)).status, 502);
    assert.deepEqual(cmdbuild.webhookWrites, ['related']);
    cmdbuild.setDependencyStatus(ready);
    assert.equal((await apply([deletion])).status, 200);
    cmdbuild.setDependencyStatus({ ...ready, candidates: [{ ...rejected, status: 'unused' }] });
    assert.equal((await apply([{ action: 'delete', code: another.code, current: another }])).status, 200);
    assert.deepEqual(cmdbuild.webhookWrites, ['related', 'delete:related', 'delete:another']);
    assert.deepEqual(records, []);
  });
});

test('related deletion stops mid-batch when the worker re-enables the class', async () => {
  const receiver = 'https://webhooks.example.test/webhooks/cmdbuild';
  const records = ['create', 'update'].map(eventType => ({
    _id: eventType, code: 'cmdbwebhooks2kafka-dependency-asset-' + eventType,
    url: receiver, target: 'Asset', event: 'card_' + eventType + '_after', active: true,
    body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle', triggerType: 'related',
      className: 'Asset', id: '{card:Id}', eventType }
  }));
  await withWebhookAuthorizationFixture({}, records, async ({ call, cmdbuild }) => {
    await configureWebhookReceiver(call, receiver);
    cmdbuild.setDependencyStatus(() => {
      const enabled = records.length < 2;
      return {
        available: true, settings: { enabled: true }, index: { state: 'ready' },
        candidates: [{ className: 'Asset', enabled, status: enabled ? 'enabled' : 'rejected' }]
      };
    });
    const { items } = (await call('/api/cmdbuild/webhooks')).body;
    const operations = items.map(current => ({ action: 'delete', code: current.code, current }));
    const result = await call('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations } });
    assert.deepEqual(cmdbuild.webhookWrites, ['delete:create']);
    assert.deepEqual(records.map(record => record._id), ['update']);
    assert.equal(result.body.error, 'webhook_operations_partial');
    assert.deepEqual(result.body.results, [{ action: 'delete', code: items[0].code, status: 'applied' }]);
    assert.equal(result.body.remaining, 1);
  });
});

async function configureWebhookReceiver(call, webhookTargetUrl) {
  const settings = await call('/api/settings/runtime', {
    method: 'PUT', body: { cmdbuild: { webhookTargetUrl } }
  });
  assert.equal(settings.status, 200);
}

async function withWebhookAuthorizationFixture(overrides, records, run) {
  const directory = await testDirectory('.monitoring-ui-webhook-');
  const cmdbuild = await startCmdbuildStub(records);
  const port = await reservePort();
  const usersPath = join(directory, 'users.json');
  const password = 'webhook-fixture-admin';
  await writeFile(usersPath, JSON.stringify({ version: 1, users: ['admin', 'editor'].map(role => ({
    username: role, displayName: role, role,
    password: passwordHash(password), mustChangePassword: false
  })) }), 'utf8');
  const child = startServer(port, directory, join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'),
    usersPath, {
      CMDBUILD_BASE_URL: cmdbuild.baseUrl + '/cmdbuild/services/rest/v4',
      DEPENDENCIES_URL: cmdbuild.baseUrl,
      DEPENDENCIES_ADMIN_TOKEN: 'worker-fixture-token',
      MONITORING_UI_OUTBOUND_ALLOWED_HOSTS: '127.0.0.1,webhooks.example.test',
      MONITORING_UI_DEBUG_LOGGING_ENABLED: 'true',
      MONITORING_UI_DEBUG_LOGGING_LEVEL: 'Verbose',
      CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER: '',
      ...overrides
    });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  try {
    await waitForReady(port, child);
    const loginAs = async username => {
      const login = await request(port, '/api/auth/login', { method: 'POST', body: { username, password } });
      assert.equal(login.status, 200);
      const headers = { cookie: login.headers.get('set-cookie'), 'x-csrf-token': login.body.csrfToken };
      assert.equal((await saveCmdbuildCredentials(port, headers, 'reader', 'fixture-password')).status, 200);
      return (path, options = {}) => request(port, path, { ...options, headers });
    };
    await run({ call: await loginAs('admin'), loginAs, cmdbuild, output: () => output });
  } finally {
    child.kill('SIGTERM');
    await onceExit(child);
    await new Promise(resolvePromise => cmdbuild.server.close(resolvePromise));
    await rm(directory, { recursive: true, force: true });
  }
}

async function saveCmdbuildCredentials(port, headers, username, password) {
  return request(port, '/api/auth/session-credentials', {
    method: 'POST',
    headers,
    body: { service: 'cmdbuild', username, password }
  });
}

async function authStatus(port, cookie) {
  return request(port, '/api/auth/status', { headers: { cookie } });
}

async function syncCmdbuildCatalog(port, headers) {
  return request(port, '/api/cmdbuild/catalog/sync', {
    method: 'POST',
    headers
  });
}

async function waitForCatalogSync(port, headers) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await request(port, '/api/cmdbuild/catalog/sync/status', {
      headers: { cookie: headers.cookie }
    });
    if (response.status === 200 && response.body.status !== 'running') {
      return response.body;
    }
    await delay(25);
  }
  throw new Error('CMDBuild catalog synchronization did not finish.');
}

async function startCmdbuildStub(webhooks = []) {
  let readerStatus = 200;
  let responseDelayMs = 0;
  let failWebhookId;
  let dependencyStatus;
  const webhookWrites = [];
  const webhookPath = '/cmdbuild/services/rest/v4/administration/etl/webhook/';
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/admin/status' && dependencyStatus
        && request.headers.authorization === 'Bearer worker-fixture-token') {
      const { code, data } = dependencyStatus;
      response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(typeof data === 'function' ? data() : data));
      return;
    }
    if (request.method === 'GET' && request.url === webhookPath + '?detailed=true') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: webhooks }));
      return;
    }
    if (request.method === 'POST' && request.url === webhookPath) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const created = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      webhookWrites.push(`create:${created.code}`);
      webhooks.push({ _id: created.code, ...created });
      response.writeHead(204).end();
      return;
    }
    if (request.method === 'DELETE' && request.url.startsWith(webhookPath)) {
      const id = decodeURIComponent(request.url.slice(webhookPath.length).replace(/\/$/, ''));
      const index = webhooks.findIndex(item => item._id === id);
      if (index < 0) { response.writeHead(404).end(); return; }
      webhookWrites.push(`delete:${id}`);
      webhooks.splice(index, 1);
      response.writeHead(204).end();
      return;
    }
    if (request.method === 'PUT' && request.url.startsWith(webhookPath)) {
      const id = decodeURIComponent(request.url.slice(webhookPath.length).replace(/\/$/, ''));
      const index = webhooks.findIndex(item => item._id === id);
      if (index === -1) {
        response.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const updated = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      webhookWrites.push(id);
      if (id === failWebhookId) {
        // An upstream error may echo the Authorization written in the request body.
        response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify(updated));
        return;
      }
      webhooks[index] = { _id: id, ...updated };
      response.writeHead(204).end();
      return;
    }
    if (request.url !== '/cmdbuild/services/rest/v4/classes') {
      response.writeHead(404).end();
      return;
    }

    const authorization = request.headers.authorization;
    const username = authorization ? Buffer.from(authorization.replace(/^Basic\s+/i, ''), 'base64').toString('utf8').split(':', 1)[0] : '';
    if (username === 'rejected') {
      response.writeHead(401, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    if (username === 'denied') {
      response.writeHead(403, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    if (username === 'html') {
      response.writeHead(200, { 'content-type': 'text/html' }).end('<html>proxy response</html>');
      return;
    }
    if (username === 'reader' && readerStatus !== 200) {
      response.writeHead(readerStatus, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    if (responseDelayMs > 0) {
      await delay(responseDelayMs);
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [] }));
  });
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    webhookWrites,
    setDependencyStatus: (data, code = 200) => { dependencyStatus = { data, code }; },
    failWebhookUpdate: id => { failWebhookId = id; },
    setReaderStatus: status => { readerStatus = status; },
    setResponseDelay: delayMs => { responseDelayMs = delayMs; }
  };
}

function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return {
    algorithm: 'pbkdf2-sha256',
    iterations: 210000,
    keyLength: 32,
    digest: 'sha256',
    salt,
    hash: pbkdf2Sync(password, salt, 210000, 32, 'sha256').toString('hex')
  };
}

function startServer(port, directory, activeRulesPath, usersPath, overrides = {}) {
  return spawn(process.execPath, ['server.mjs'], {
    cwd: serviceRoot,
    env: {
      ...process.env,
      NODE_ENV: 'Development',
      PORT: String(port),
      MONITORING_UI_HOST: '127.0.0.1',
      MONITORING_UI_SETTINGS_FILE: join(directory, 'settings.json'),
      MONITORING_UI_USERS_FILE: usersPath,
      MONITORING_UI_EVENTS_ENABLED: 'false',
      MONITORING_UI_LOGS_ENABLED: 'false',
      RULES_ACTIVE_BASE_DIRECTORY: repositoryRoot,
      RULES_ACTIVE_FILE_PATH: activeRulesPath,
      RULES_ACTIVE_WRITE_ENABLED: 'false',
      ...overrides
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const { port } = server.address();
  await new Promise(resolvePromise => server.close(resolvePromise));
  return port;
}

async function waitForReady(port, child) {
  let output = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); });
  child.stderr.on('data', chunk => { output += chunk.toString(); });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error('monitoring-ui-api exited before readiness: ' + output);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`);
      if (response.ok && (await response.json()).ready === true) {
        return;
      }
    } catch {
      // Retry while the spawned BFF initializes its local state.
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
  throw new Error('monitoring-ui-api did not become ready: ' + output);
}

async function request(port, path, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.headers ?? {}),
      ...(options.body ? { 'content-type': 'application/json' } : {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  return {
    status: response.status,
    headers: response.headers,
    body: await response.json()
  };
}

async function onceExit(child) {
  if (child.exitCode !== null) {
    return;
  }
  await new Promise(resolvePromise => child.once('exit', resolvePromise));
}

function delay(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}
