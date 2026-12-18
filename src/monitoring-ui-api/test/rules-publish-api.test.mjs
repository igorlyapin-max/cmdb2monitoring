import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { testDirectory, passwordHash, startServer, reservePort, listen, close, waitForReady, request, onceExit } from './api-test-server.mjs';
import test from 'node:test';

const serviceRoot = resolve(new URL('..', import.meta.url).pathname);
const repositoryRoot = resolve(serviceRoot, '../..');

test('publish rejects a stale active-rules revision without overwriting the file', async () => {
  const directory = await testDirectory('.monitoring-ui-api-publish-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const initialRules = await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.json'), 'utf8');
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, initialRules, 'utf8');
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

  const process = startServer(port, directory, activeRulesPath, usersPath);
  try {
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie');
    assert.ok(cookie);

    const endpointOverride = await request(port, '/api/auth/session-credentials', {
      method: 'POST',
      headers: {
        cookie,
        'x-csrf-token': login.body.csrfToken
      },
      body: {
        service: 'cmdbuild',
        username: 'operator',
        password: 'test-value',
        baseUrl: 'http://untrusted.example.local/cmdbuild/services/rest/v4'
      }
    });
    assert.equal(endpointOverride.status, 400);
    assert.equal(endpointOverride.body.error, 'integration_endpoint_override_not_allowed');

    const tooManyWebhookOperations = await request(port, '/api/cmdbuild/webhooks/apply', {
      method: 'POST',
      headers: {
        cookie,
        'x-csrf-token': login.body.csrfToken
      },
      body: {
        operations: Array.from({ length: 101 }, () => ({ selected: false }))
      }
    });
    assert.equal(tooManyWebhookOperations.status, 400);
    assert.equal(tooManyWebhookOperations.body.error, 'too_many_webhook_operations');
    assert.equal(tooManyWebhookOperations.body.limit, 100);

    const missingWebhookTarget = await request(port, '/api/cmdbuild/webhooks/apply', {
      method: 'POST',
      headers: {
        cookie,
        'x-csrf-token': login.body.csrfToken
      },
      body: {
        operations: [{
          action: 'create',
          desired: {
            code: 'cmdbwebhooks2kafka-test-update',
            url: 'https://monitoring-webhook.example.local/webhooks/cmdbuild',
            body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle' }
          }
        }]
      }
    });
    assert.equal(missingWebhookTarget.status, 400);
    assert.equal(missingWebhookTarget.body.error, 'webhook_target_url_not_configured');

    const savedRuntime = await request(port, '/api/settings/runtime', {
      method: 'PUT',
      headers: {
        cookie,
        'x-csrf-token': login.body.csrfToken
      },
      body: {
        cmdbuild: {
          webhookTargetUrl: 'https://monitoring-webhook.example.local/webhooks/cmdbuild'
        }
      }
    });
    assert.equal(savedRuntime.status, 200);
    assert.equal(savedRuntime.body.cmdbuild.webhookTargetUrl, 'https://monitoring-webhook.example.local/webhooks/cmdbuild');

    const tamperedWebhookTarget = await request(port, '/api/cmdbuild/webhooks/apply', {
      method: 'POST',
      headers: {
        cookie,
        'x-csrf-token': login.body.csrfToken
      },
      body: {
        operations: [{
          action: 'create',
          desired: {
            code: 'cmdbwebhooks2kafka-test-update',
            url: 'https://untrusted.example.local/webhooks/cmdbuild',
            body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle' }
          }
        }]
      }
    });
    assert.equal(tamperedWebhookTarget.status, 400);
    assert.equal(tamperedWebhookTarget.body.error, 'webhook_target_url_not_runtime_owned');

    const current = await request(port, '/api/rules/current', {
      headers: { cookie }
    });
    assert.equal(current.status, 200, JSON.stringify(current.body));

    const eventRoutes = await request(port, '/api/rules/event-routes', { headers: { cookie } });
    assert.equal(eventRoutes.status, 200);
    assert.deepEqual(eventRoutes.body.routes.map(route => route.eventType), ['create', 'update', 'delete']);
    assert.equal(eventRoutes.body.content, undefined);

    const invalidRoutes = structuredClone(current.body.content);
    for (const route of invalidRoutes.eventRoutingRules) route.publish = false;
    const invalidPublish = await request(port, '/api/rules/publish', {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': login.body.csrfToken },
      body: { expectedRevision: current.body.revision, rules: invalidRoutes }
    });
    assert.equal(invalidPublish.status, 422);
    assert.equal(invalidPublish.body.error, 'rules_validation_failed');
    assert.equal(await readFile(activeRulesPath, 'utf8'), initialRules);

    const risk = structuredClone(current.body.content);
    risk.hostLifecycle = {onEntityDelete:'disable',onNoMatch:'delete'};
    const unconfirmed = await request(port, '/api/rules/publish', {
      method: 'POST', headers: { cookie, 'x-csrf-token': login.body.csrfToken },
      body: { expectedRevision: current.body.revision, rules: risk }
    });
    assert.equal(unconfirmed.status,409);
    assert.equal(unconfirmed.body.error,'lifecycle_confirmation_required');
    assert.equal(await readFile(activeRulesPath,'utf8'),initialRules);

    const externalRules = JSON.parse(initialRules);
    externalRules.rulesVersion = 'external-change';
    const externalContent = JSON.stringify(externalRules, null, 2) + '\n';
    await writeFile(activeRulesPath, externalContent, 'utf8');

    const publish = await request(port, '/api/rules/publish', {
      method: 'POST',
      headers: {
        cookie,
        'x-csrf-token': login.body.csrfToken
      },
      body: {
        expectedRevision: current.body.revision,
        rules: current.body.content
      }
    });
    assert.equal(publish.status, 409);
    assert.equal(publish.body.error, 'rules_revision_conflict');
    assert.equal(await readFile(activeRulesPath, 'utf8'), externalContent);
  } finally {
    process.kill('SIGTERM');
    await onceExit(process);
    await rm(directory, { recursive: true, force: true });
  }
});

test('server write policy blocks publication and reload even for an admin', async () => {
  const directory = await testDirectory('.monitoring-ui-api-read-only-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const initial = await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8');
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, initial);
  await writeFile(usersPath, JSON.stringify({
    version: 1,
    users: [{ username: 'admin', displayName: 'Test Admin', role: 'admin', password: passwordHash(password), mustChangePassword: false }]
  }));
  const server = startServer(port, directory, activeRulesPath, usersPath, { RULES_ACTIVE_WRITE_ENABLED: 'false' });
  try {
    await waitForReady(port, server);
    const login = await request(port, '/api/auth/login', { method: 'POST', body: { username: 'admin', password } });
    assert.equal(login.status, 200);
    const headers = { cookie: login.headers.get('set-cookie'), 'x-csrf-token': login.body.csrfToken };
    const current = await request(port, '/api/rules/current', { headers });
    assert.equal(current.body.publishEnabled, false);
    const rules = current.body.content;
    rules.eventRoutingRules.find(route => route.eventType === 'create').publish = true;
    for (const action of ['publish', 'retry-reload']) {
      const response = await request(port, '/api/rules/' + action, {
        method: 'POST', headers, body: { rules, expectedRevision: current.body.revision }
      });
      assert.equal(response.status, 403);
      assert.equal(response.body.error, 'rules_publish_disabled');
    }
    assert.equal(await readFile(activeRulesPath, 'utf8'), initial);
  } finally {
    server.kill('SIGTERM');
    await onceExit(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('route publication requires the converter to confirm the saved artifact', async () => {
  const directory = await testDirectory('.monitoring-ui-api-rules-mismatch-');
  const port = await reservePort();
  const converterPort = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'), 'utf8');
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

  let converterSha = '0'.repeat(64);
  let validationMode = 'reject';
  let validatedSha;
  let reloads = 0;
  const converter = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/admin/rules-validate') {
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.authorization, 'Bearer test-rules-token');
      const hash = createHash('sha256');
      for await (const bytes of request) hash.update(bytes);
      validatedSha = hash.digest('hex');
      if (validationMode === 'reject') {
        response.statusCode = 422;
        response.end(JSON.stringify({ stage: 'parse_json', detail: 'private-candidate-content' }));
      } else {
        response.end(JSON.stringify({ valid: true, contentSha256: validationMode === 'accept' ? validatedSha : converterSha }));
      }
      return;
    }
    if (request.url === '/admin/reload-rules') {
      reloads++;
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    if (request.url === '/admin/rules-status') {
      response.end(JSON.stringify({
        rules: {
          rulesVersion: 'same-version',
          schemaVersion: '0.2',
          contentSha256: converterSha,
          reachabilityIssues: [],
          location: '/app/rules/other.json'
        }
      }));
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await listen(converter, converterPort);

  const process = startServer(port, directory, activeRulesPath, usersPath, {
    MONITORING_UI_HEALTH_ENDPOINTS_JSON: JSON.stringify([{
      Name: 'cmdbkafka2zabbix',
      Url: `http://127.0.0.1:${converterPort}/health`,
      RulesReloadUrl: `http://127.0.0.1:${converterPort}/admin/reload-rules`,
      RulesReloadToken: 'test-rules-token',
      RulesStatusUrl: `http://127.0.0.1:${converterPort}/admin/rules-status`
    }])
  });
  try {
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    const current = await request(port, '/api/rules/current', { headers: { cookie: login.headers.get('set-cookie') } });
    assert.equal(current.body.publishEnabled, true);
    const rules = structuredClone(current.body.content);
    rules.rulesVersion = 'same-version';
    rules.selectionStrategies = { templates: 'firstMatch' };
    rules.eventRoutingRules.find(route => route.eventType === 'update').publish = true;
    rules.hostProfiles = [{ name: 'main', createOnUpdateWhenMissing: false, when: {
      expression: { operator: 'equals', field: 'className', value: 'Server' }
    } }];
    const before = await readFile(activeRulesPath);
    for (const [mode, status] of [['reject', 422], ['wrong-hash', 502]]) {
      validationMode = mode;
      const failed = await request(port, '/api/rules/publish', {
        method: 'POST',
        headers: { cookie: login.headers.get('set-cookie'), 'x-csrf-token': login.body.csrfToken },
        body: { rules, expectedRevision: current.body.revision }
      });
      assert.equal(failed.status, status);
      assert.doesNotMatch(JSON.stringify(failed.body), /private-candidate-content/);
      assert.deepEqual(await readFile(activeRulesPath), before);
      assert.equal(reloads, 0);
    }
    validationMode = 'accept';
    const publish = await request(port, '/api/rules/publish', {
      method: 'POST',
      headers: {
        cookie: login.headers.get('set-cookie'),
        'x-csrf-token': login.body.csrfToken
      },
      body: { rules, expectedRevision: current.body.revision }
    });

    assert.equal(publish.status, 200, JSON.stringify(publish.body));
    assert.equal(publish.body.saved, true);
    assert.equal(publish.body.applied, false);
    assert.equal(publish.body.converterStatus.reason, 'content_sha256_mismatch');
    assert.notEqual(publish.body.converterStatus.expectedSha256, publish.body.converterStatus.actualSha256);

    const retry = await request(port, '/api/rules/retry-reload', {
      method: 'POST',
      headers: {
        cookie: login.headers.get('set-cookie'),
        'x-csrf-token': login.body.csrfToken
      },
      body: {}
    });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.applied, false);
    assert.equal(retry.body.converterStatus.reason, 'content_sha256_mismatch');
    assert.equal(retry.body.resolvedPath, activeRulesPath);
    const saved = await readFile(activeRulesPath);
    assert.equal(JSON.parse(saved).eventRoutingRules.find(route => route.eventType === 'update').publish, true);
    assert.equal(Object.hasOwn(JSON.parse(saved).hostProfiles[0], 'createOnUpdateWhenMissing'), false);
    assert.deepEqual(JSON.parse(saved).selectionStrategies, { templates: 'firstMatch' });
    converterSha = createHash('sha256').update(saved).digest('hex');
    assert.equal(validatedSha, converterSha);
    const confirmed = await request(port, '/api/rules/retry-reload', {
      method: 'POST',
      headers: { cookie: login.headers.get('set-cookie'), 'x-csrf-token': login.body.csrfToken },
      body: {}
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.applied, true);
    assert.deepEqual(await readFile(activeRulesPath), saved);
  } finally {
    process.kill('SIGTERM');
    await onceExit(process);
    await close(converter);
    await rm(directory, { recursive: true, force: true });
  }
});

test('health exposes a specific non-secret rules verification reason for each failed artifact state', async () => {
  const directory = await testDirectory('.monitoring-ui-api-rules-verification-');
  const port = await reservePort();
  const converterPort = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'), 'utf8');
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

  const converterState = { healthStatus: 200, statusStatus: 200, statusCode: '', contentSha256: '' };
  const converter = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/health') {
      response.statusCode = converterState.healthStatus;
      response.end(JSON.stringify({ status: converterState.healthStatus === 200 ? 'ok' : 'failed' }));
      return;
    }
    if (request.url?.startsWith('/admin/rules-status')) {
      response.statusCode = converterState.statusStatus;
      response.end(JSON.stringify(converterState.statusStatus === 200 ? {
        rules: {
          contentSha256: converterState.contentSha256,
          location: '/app/rules/customer.json',
          repositoryUrl: 'https://viewer:must-not-leak@git.example.test/customer-rules.git'
        }
      } : {
        code: converterState.statusCode,
        detail: 'Internal mounted rules path must not be exposed by the BFF: /customer/private/rules.json'
      }));
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  await listen(converter, converterPort);

  const process = startServer(port, directory, activeRulesPath, usersPath, {
    MONITORING_UI_HEALTH_ENDPOINTS_JSON: JSON.stringify([{
      Name: 'cmdbkafka2zabbix',
      Url: `http://127.0.0.1:${converterPort}/health`,
      RulesStatusUrl: `http://127.0.0.1:${converterPort}/admin/rules-status?token=not-for-ui`
    }])
  });
  try {
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    const cookie = login.headers.get('set-cookie');
    const current = await request(port, '/api/rules/current', { headers: { cookie } });
    converterState.contentSha256 = current.body.revision;

    const initialHealth = await request(port, '/api/services/health', { headers: { cookie } });
    assert.equal(initialHealth.status, 200, JSON.stringify(initialHealth.body));
    assert.equal(initialHealth.body.items[0].rulesStatus.rules.repositoryUrl, undefined);
    assert.equal(initialHealth.body.items[0].rulesVerification.rulesStatusErrorCode, undefined);
    assert.doesNotMatch(JSON.stringify(initialHealth.body), /must-not-leak/);

    const readVerification = async () => {
      const health = await request(port, '/api/services/health', { headers: { cookie } });
      assert.equal(health.status, 200, JSON.stringify(health.body));
      return health.body.items[0].rulesVerification;
    };

    converterState.healthStatus = 503;
    let verification = await readVerification();
    assert.equal(verification.reason, 'healthcheck_failed');
    assert.equal(verification.healthStatusCode, 503);

    converterState.healthStatus = 200;
    converterState.statusStatus = 401;
    verification = await readVerification();
    assert.equal(verification.reason, 'rules_status_unavailable');
    assert.equal(verification.rulesStatusCode, 401);
    assert.equal(verification.rulesStatusErrorCode, undefined);
    assert.doesNotMatch(JSON.stringify(verification), /not-for-ui/);

    converterState.statusStatus = 503;
    converterState.statusCode = 'rules_file_unreadable';
    verification = await readVerification();
    assert.equal(verification.reason, 'rules_status_unavailable');
    assert.equal(verification.rulesStatusErrorCode, 'rules_file_unreadable');
    assert.doesNotMatch(JSON.stringify(verification), /customer\/private/);

    converterState.statusCode = 'untrusted_converter_code';
    verification = await readVerification();
    assert.equal(verification.rulesStatusErrorCode, undefined);

    converterState.statusStatus = 200;
    converterState.statusCode = '';
    converterState.contentSha256 = '';
    verification = await readVerification();
    assert.equal(verification.reason, 'converter_does_not_report_sha256');

    converterState.contentSha256 = 'f'.repeat(64);
    verification = await readVerification();
    assert.equal(verification.reason, 'content_sha256_mismatch');
    assert.equal(verification.converterPath, '/app/rules/customer.json');

    await rm(activeRulesPath);
    verification = await readVerification();
    assert.equal(verification.reason, 'management_rules_unavailable');
  } finally {
    process.kill('SIGTERM');
    await onceExit(process);
    await close(converter);
    await rm(directory, { recursive: true, force: true });
  }
});

test('production permits a blank CMDBuild webhook target but rejects unsafe runtime values', async () => {
  const directory = await testDirectory('.monitoring-ui-api-webhook-target-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const baseOverrides = productionRuntimeOverrides();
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
  await writeFile(
    activeRulesPath,
    await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'),
    'utf8'
  );
  let process = null;

  try {
    process = startServer(port, directory, activeRulesPath, usersPath, baseOverrides);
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
      const initial = await request(port, '/api/settings/runtime', { headers: { cookie: headers.cookie } });
      assert.equal(initial.status, 200);
      assert.equal(initial.body.cmdbuild.webhookTargetUrl, '');

      for (const targetUrl of [
        'http://localhost./webhooks/cmdbuild',
        'http://127.0.0.1/webhooks/cmdbuild',
        'http://[::1]/webhooks/cmdbuild',
        'http://[::ffff:127.0.0.1]/webhooks/cmdbuild',
        'http://0.0.0.0/webhooks/cmdbuild',
        'http://[::]/webhooks/cmdbuild',
        'https://token@monitoring-webhook.example.local/webhooks/cmdbuild',
        'https://monitoring-webhook.example.local/webhooks/cmdbuild?token=value',
        'https://monitoring-webhook.example.local/webhooks/cmdbuild#fragment'
      ]) {
        const update = await request(port, '/api/settings/runtime', {
          method: 'PUT',
          headers,
          body: { cmdbuild: { webhookTargetUrl: targetUrl } }
        });
        assert.equal(update.status, 400);
        assert.equal(update.body.error, 'invalid_cmdbuild_webhook_target');
      }
      const saved = await request(port, '/api/settings/runtime', {
        method: 'PUT',
        headers,
        body: { cmdbuild: { webhookTargetUrl: 'https://monitoring-webhook.example.local/webhooks/cmdbuild/' } }
      });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.cmdbuild.webhookTargetUrl, 'https://monitoring-webhook.example.local/webhooks/cmdbuild');
    } finally {
      process.kill('SIGTERM');
      await onceExit(process);
      process = null;
    }
    process = startServer(port, directory, activeRulesPath, usersPath, baseOverrides);
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    const restored = await request(port, '/api/settings/runtime', { headers: { cookie: login.headers.get('set-cookie') } });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.cmdbuild.webhookTargetUrl, 'https://monitoring-webhook.example.local/webhooks/cmdbuild');
    process.kill('SIGTERM');
    await onceExit(process);
    process = null;
  } finally {
    if (process?.exitCode === null) {
      process.kill('SIGTERM');
      await onceExit(process);
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('fails startup with a clear error when persisted UI settings are invalid JSON', async () => {
  const directory = await testDirectory('.monitoring-ui-api-invalid-settings-');
  const port = await reservePort();
  const settingsPath = join(directory, 'settings.json');
  let process = null;

  try {
    await writeFile(settingsPath, '{invalid json\n', 'utf8');
    process = startServer(port, directory, join(directory, 'rules.json'), join(directory, 'users.json'));
    const output = await waitForExitOutput(process);
    assert.notEqual(process.exitCode, 0);
    assert.match(output, /Persisted UI settings file is invalid JSON/);
  } finally {
    if (process?.exitCode === null) {
      process.kill('SIGTERM');
      await onceExit(process);
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test('Event Browser API returns a diagnostic id that is written to structured logs', async () => {
  const directory = await testDirectory('.monitoring-ui-api-event-browser-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const rules = await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8');
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, rules, 'utf8');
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
    MONITORING_UI_EVENTS_ENABLED: 'true',
    MONITORING_UI_EVENTS_TOPICS: 'test.events',
    MONITORING_UI_KAFKA_BOOTSTRAP_SERVERS: '127.0.0.1:1',
    MONITORING_UI_KAFKA_ALLOW_PLAINTEXT: 'true',
    MONITORING_UI_EVENTS_READ_TIMEOUT_MS: '500'
  });
  try {
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    const events = await request(port, '/api/events?topic=test.events&readTimeoutMs=500', {
      headers: { cookie: login.headers.get('set-cookie') }
    });
    assert.equal(events.status, 502);
    assert.equal(events.body.error, 'kafka_event_browser_error');
    assert.match(events.body.eventReadId, /^[0-9a-f-]{36}$/i);
    await waitFor(() => process.output.includes(events.body.eventReadId));
    assert.match(process.output, /Event Browser Kafka read failed/);
  } finally {
    process.kill('SIGTERM');
    await onceExit(process);
    await rm(directory, { recursive: true, force: true });
  }
});

test('activation of inherited lifecycle policies requires confirmation', async () => {
  const { lifecycleRiskChanged } = await import('../public/lib/mapping-logic.js');
  const next = { hostLifecycle: { onNoMatch: 'disable' }, hostProfiles: [{ name: 'main' }],
    eventRoutingRules: [{ eventType: 'update' }] };
  assert.equal(lifecycleRiskChanged(next, next), false);
  assert.ok(lifecycleRiskChanged({ ...next, hostProfiles: [] }, next));
  assert.ok(lifecycleRiskChanged({ ...next, hostProfiles: [{ name: 'main', enabled: false }] }, next));
  assert.ok(lifecycleRiskChanged({ ...next, eventRoutingRules: [{ eventType: 'update', publish: false }] }, next));
});

test('profile dry-run renders firstMatch from the converter interface and publish rejects ambiguous scopes', async t => {
  const directory = await testDirectory('.profile-scope-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const initial = await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'));
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, initial);
  await writeFile(usersPath, JSON.stringify({ version: 1, users: [{
    username: 'admin', displayName: 'Test Admin', role: 'admin', password: passwordHash(password), mustChangePassword: false
  }] }));
  const child = startServer(port, directory, activeRulesPath, usersPath, { MONITORING_UI_HEALTH_ENDPOINTS_JSON: '[]' });
  t.after(async () => {
    child.kill('SIGTERM');
    await onceExit(child);
    await rm(directory, { recursive: true, force: true });
  });
  await waitForReady(port, child);
  const login = await request(port, '/api/auth/login', { method: 'POST', body: { username: 'admin', password } });
  assert.equal(login.status, 200);
  const headers = { cookie: login.headers.get('set-cookie'), 'x-csrf-token': login.body.csrfToken };
  const post = (path, body) => request(port, '/api/rules/' + path, { method: 'POST', headers, body });
  const rules = JSON.parse(initial);
  rules.eventRoutingRules.find(item => item.eventType === 'create').publish = true;
  rules.source.fields.managementDns = { cmdbPath: 'Asset.Dns', source: 'managementDns' };
  rules.source.fields.Enabled = { cmdbPath: 'Asset.Enabled', source: 'Enabled' };
  rules.source.fields.triggerType = { cmdbPath: 'Asset.TriggerType', source: 'TriggerType' };
  rules.source.fields.otherIp = { cmdbPath: 'Other.Ip', source: 'otherIp' };
  const condition = { operator: 'equals', field: 'className', value: 'Asset' };
  const always = { expression: { operator: 'always' } };
  const profile = {
    name: 'asset-dns', when: { expression: condition }, priority: 10, selectionStrategies: { inventoryFields: 'firstMatch' },
    interfaceProfileRef: 'snmp', valueField: 'managementDns', mode: 'dns',
    interfaces: [
      { priority: 30, when: always, valueField: 'ipAddress', mode: 'ip' },
      { priority: 10, when: always, valueField: 'ipAddress', enabled: false },
      { priority: 20, when: { expression: { operator: 'exists', field: 'managementDns' } } }
    ]
  };
  const ipProfile = { name: 'asset-ip', when: { expression: condition }, priority: 20, valueField: 'ipAddress' };
  rules.hostProfiles = [ipProfile, profile];
  rules.templateSelectionRules = rules.hostProfiles.map(({ name }) => ({
    when: { expression: { operator: 'all', items: [{ operator: 'equals', field: 'hostProfile', value: name }] } },
    templates: [{ templateid: '10564' }]
  }));
  rules.inventorySelectionRules = rules.hostProfiles.flatMap(({ name }) => ['Ip', 'Dns'].map((key, priority) => ({
    priority, when: { expression: { operator: 'all', items: [{ operator: 'equals', field: 'hostProfile', value: name }] } },
    inventoryFields: [{ field: 'location', valueTemplate: '<#= Model.Interface.' + key + ' #>' }]
  })));
  const payload = { className: 'Asset', eventType: 'create', id: '5', ipAddress: '192.0.2.4',
    managementDns: 'dns.example.test', TriggerType: 'business', triggerType: 'direct' };
  const dry = await post('dry-run', { rules, payload });
  assert.equal(dry.status, 200);
  assert.deepEqual(dry.body.validation.errors, []);
  assert.equal(dry.body.source.triggerType, 'business');
  const withoutAttribute = await post('dry-run', { rules, payload: { ...payload, TriggerType: undefined } });
  assert.equal(Object.hasOwn(withoutAttribute.body.source, 'triggerType'), false);
  assert.equal(dry.body.result.interface.type, 2);
  assert.equal(dry.body.result.interface.ip, '');
  assert.deepEqual(dry.body.results.map(model => model.inventory.map(item => item.value)), [[payload.managementDns], [payload.ipAddress]]);
  const explicit = await post('dry-run', { rules, payload: { ...payload, hostProfile: 'ASSET-DNS', managementDns: '' } });
  assert.equal(explicit.body.results.length, 1);
  assert.equal(explicit.body.result.inventory[0].value, payload.ipAddress);

  await t.test('host naming matches the converter fixtures', async () => {
    const { normalization, cases } = JSON.parse(await readFile(join(repositoryRoot, 'tests/host-name-cases.json')));
    for (const { code, hostNameTemplate, hostNaming, expected } of cases) {
      const result = await post('dry-run', {
        rules: { ...rules, normalization, hostProfiles: [{ ...ipProfile, hostNameTemplate, hostNaming }] },
        payload: { ...payload, code }
      });
      assert.equal(result.body.result?.host, expected, JSON.stringify(result.body.summary));
    }
  });

  await t.test('create keeps only profiles with an effective template', async () => {
    const invalid = await post('dry-run', {
      rules: { ...rules, hostProfiles: [{ ...ipProfile, hostNaming: { host: 'bad/name' } }] }, payload
    });
    assert.deepEqual(invalid.body.summary, { resultCount: 0, skipReason: 'invalid_host_name' });
    assert.deepEqual(invalid.body.preview.possibleMethods, []);
    const partial = await post('dry-run', { rules: { ...rules, templateSelectionRules: [rules.templateSelectionRules[0]] }, payload });
    assert.deepEqual(partial.body.summary, { resultCount: 1, skipReason: null });
    assert.equal(partial.body.result.interface.ip, payload.ipAddress);
    assert.deepEqual(partial.body.preview, partial.body.result);
    for (const change of [
      { templateSelectionRules: [] },
      { templateSelectionRules: rules.templateSelectionRules.map(rule => ({ ...rule, enabled: false })) },
      { templateConflictRules: [{ whenTemplateIds: ['10564'], removeTemplateIds: ['10564'] }] }
    ]) {
      const { body } = await post('dry-run', { rules: { ...rules, ...change }, payload });
      assert.deepEqual(body.summary, { resultCount: 0, skipReason: 'no_template_rule_matched' });
      assert.deepEqual(body.results, []);
      assert.equal(body.result, null);
      assert.equal(body.preview.interface.dns, payload.managementDns);
      assert.deepEqual(body.preview.templates, []);
    }
  });
  await t.test('update previews per-profile bindings, naming, conflicts and suppression without mutations', async () => {
    const update = structuredClone(rules);
    update.eventRoutingRules.find(item => item.eventType === 'update').publish = true;
    update.hostProfiles[0].isMainProfile = true;
    update.hostProfiles[1].isMainProfile = false;
    update.hostProfiles[1].hostNaming = { host: 'asset-${Code}' };
    const preview = async change => (await post('dry-run', {
      rules: { ...update, ...change }, payload: { ...payload, eventType: 'update', code: 'web', zabbixHostId: '25' }
    })).body;
    const loss = await preview({ hostLifecycle:{onNoMatch:'delete'}, templateSelectionRules:[],
      hostProfiles:[{...update.hostProfiles[0],hostLifecycle:{onNoMatch:'disable'}}, update.hostProfiles[1]] });
    assert.deepEqual(loss.decisions.map(d=>[d.profile,d.action,d.approvalRequired,d.ownershipVerified]),
      [['asset-dns','delete',true,false],['asset-ip','disable',false,false]]);
    const missingLookup = await preview({
      hostLifecycle: { onNoMatch: 'delete' },
      source: { ...update.source, fields: { ...update.source.fields,
        Enabled: { type: 'lookup', source: 'TriggerType', lookupType: 'Missing' } } },
      hostProfiles: [update.hostProfiles[0], { ...update.hostProfiles[1], when: { expression: {
        operator: 'all', items: [condition, { operator: 'equals', field: 'Enabled', value: 'active' }]
      } } }]
    });
    assert.deepEqual(missingLookup.decisions.map(d => d.action), ['error', 'apply']);
    assert.equal(missingLookup.decisions[0].reason, 'lifecycle_data_unavailable');
    const result = await preview({});
    assert.equal(result.results[0].host, 'asset-web');
    assert.equal(result.results[0].method, 'host.get');
    assert.deepEqual(result.results[0].possibleMethods, ['host.update', 'host.create']);
    assert.deepEqual(result.results[1].possibleMethods, ['host.update']);
    assert.equal((await preview({ templateConflictRules: [{ whenTemplateIds: ['10564'], removeTemplateIds: ['10564'] }] }))
      .summary.skipReason, 'no_template_rule_matched');
    assert.match((await preview({ monitoringSuppressionRules: [{ name: 'offline', when: always }] }))
      .summary.skipReason, /^monitoring_suppressed:offline:/);
  });

  await t.test('create honors suppression priority before template and profile selection', async () => {
    const monitoringSuppressionRules = [
      { priority: 1, name: 'disabled', enabled: false, when: always },
      { priority: 30, name: 'later', when: always },
      { priority: 10, name: 'maintenance', reason: 'offline', when: { expression: condition } }
    ];
    for (const change of [{}, { templateSelectionRules: [] }, { hostProfiles: [] }]) {
      const { body } = await post('dry-run', { rules: { ...rules, ...change, monitoringSuppressionRules }, payload });
      assert.deepEqual(body.summary, { resultCount: 0, skipReason: 'monitoring_suppressed:maintenance:offline' });
      assert.deepEqual(body.results, []);
      assert.equal(body.result, null);
      assert.ok(body.preview);
    }
  });

  const foreign = { operator: 'exists', field: 'otherIp' };
  const invalid = [
    [r => { r.source.fields.businessTrigger = { source: 'triggerType' }; }, /reserved payload alias 'triggerType'/],
    [r => { r.source.fields.triggerType.sources = ['other', ' triggerType ']; }, /reserved payload alias 'triggerType'/],
    [r => { r.source.fields.triggerType = { cmdbAttribute: 'TriggerType' }; }, /reserved payload alias 'triggerType'/],
    [r => { r.source.fields.business = { source: 'TRIGGERTYPE' }; }, /reserved payload alias 'TRIGGERTYPE'/],
    [r => { r.source.fields.triggerType.sources = ['TriggerType', ' TriGGerTYPE ']; }, /reserved payload alias 'TriGGerTYPE'/],
    [r => { r.source.fields.triggertype = { source: ' ' }; }, /reserved payload alias 'triggertype'/],
    [r => r.hostProfiles.push({ ...profile, name: ' ASSET-DNS ', enabled: false }), /duplicate of hostProfiles/],
    [r => { r.hostProfiles[1].name = ' '; }, /name is required/],
    [r => { r.hostProfiles[1].Enabled = false; }, /Enabled must be spelled enabled/],
    [r => { r.hostProfiles[1].interfaces[0].ENABLED = false; }, /ENABLED must be spelled enabled/],
    [r => { r.inventorySelectionRules[0].Enabled = true; }, /Enabled must be spelled enabled/],
    [r => { r.eventRoutingRules[0].Enabled = true; }, /Enabled must be spelled enabled/],
    [r => { r.eventRoutingRules[0].requiresZabbixHostId = null; }, /requiresZabbixHostId/],
    [r => Object.assign(r.eventRoutingRules.find(item => item.eventType === 'update'),
      { publish: true, fallbackMethod: '' }), /host.get fallback/],
    [r => Object.assign(r.eventRoutingRules.find(item => item.eventType === 'update'),
      { publish: true, templateName: 'hostDeleteJsonRpcRequestLines' }), /hostUpdateJsonRpcRequestLines/],
    [r => Object.assign(r.eventRoutingRules.find(item => item.eventType === 'delete'),
      { publish: true, method: 'host.create' }), /requires host.delete/],
    [r => { r.hostProfiles[1].hostLifecycle = {onNoMatch:'remove'}; }, /hostLifecycle/],
    [r => { r.hostLifecycle = {onDelete:'delete'}; }, /hostLifecycle/],
    [r => { r.hostProfiles[1].enabled = 'false'; }, /enabled must be boolean/],
    [r => { r.hostProfiles[1].when.expression = { operator: 'all', items: [condition, foreign] }; }, /field 'otherIp' belongs/],
    [r => { r.hostProfiles[1].interfaces[0].when = { expression: foreign }; }, /interfaces\[0\] field 'otherIp' belongs/],
    [r => { r.hostProfiles[1].interfaces[0].valueField = 'otherIp'; }, /interfaces\[0\] field 'otherIp' belongs/]
  ];
  for (const [mutate, expected] of invalid) {
    const candidate = structuredClone(rules);
    mutate(candidate);
    const result = await post('publish', { rules: candidate, expectedRevision: createHash('sha256').update(initial).digest('hex') });
    assert.equal(result.status, 422);
    assert.equal(result.body.error, 'rules_validation_failed');
    assert.match(result.body.validation.errors.join('\n'), expected);
    assert.deepEqual(await readFile(activeRulesPath), initial);
  }
});

test('production rules starter validates as a safe no-op', async () => {
  const directory = await testDirectory('.monitoring-ui-api-production-starter-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const starter = JSON.parse(await readFile(
    join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'),
    'utf8'));
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, `${JSON.stringify(starter, null, 2)}\n`, 'utf8');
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

  const process = startServer(port, directory, activeRulesPath, usersPath);
  try {
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    assert.equal(login.status, 200);

    const validation = await request(port, '/api/rules/validate', {
      method: 'POST',
      headers: {
        cookie: login.headers.get('set-cookie'),
        'x-csrf-token': login.body.csrfToken
      },
      body: { rules: starter }
    });
    assert.equal(validation.status, 200);
    assert.equal(validation.body.valid, true);
    assert.deepEqual(validation.body.errors, []);

    for (const selectionStrategies of [null, [], { unknown: 'firstMatch' }, { proxies: 'allMatches' }, { templates: 'first' }]) {
      const invalid = await request(port, '/api/rules/validate', {
        method: 'POST',
        headers: { cookie: login.headers.get('set-cookie'), 'x-csrf-token': login.body.csrfToken },
        body: { rules: { ...starter, selectionStrategies } }
      });
      assert.equal(invalid.body.valid, false);
      assert.ok(invalid.body.errors.some(error => error.includes('selectionStrategies')));
    }

    const legacyRules = structuredClone(starter);
    legacyRules.templateSelectionRules.push({
      when: { expression: { operator: 'always' } }
    });
    const legacyValidation = await request(port, '/api/rules/validate', {
      method: 'POST',
      headers: {
        cookie: login.headers.get('set-cookie'),
        'x-csrf-token': login.body.csrfToken
      },
      body: { rules: legacyRules }
    });
    assert.equal(legacyValidation.status, 200);
    assert.equal(legacyValidation.body.valid, false);
    assert.ok(legacyValidation.body.errors.includes(
      'templateSelectionRules[0] must declare one known hostProfile with root all/equals scope: host_profile_required.'));
  } finally {
    process.kill('SIGTERM');
    await onceExit(process);
    await rm(directory, { recursive: true, force: true });
  }
});

test('production rejects an insecure SAML metadata endpoint before settings are saved', async () => {
  const directory = await testDirectory('.monitoring-ui-api-production-saml-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const usersPath = join(directory, 'users.json');
  const rules = await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8');
  const password = 'test-local-admin-password';
  await writeFile(activeRulesPath, rules, 'utf8');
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
    NODE_ENV: 'Production',
    MONITORING_UI_TRANSPORT_ALLOW_PLAIN_HTTP: 'true',
    MONITORING_UI_EVENTS_ENABLED: 'false',
    MONITORING_UI_KAFKA_ALLOW_PLAINTEXT: 'true',
    MONITORING_UI_LOGS_ENABLED: 'false',
    CMDBUILD_BASE_URL: 'https://cmdbuild.example.local/cmdbuild/services/rest/v4',
    ZABBIX_API_ENDPOINT: 'https://zabbix.example.local/api_jsonrpc.php',
    MONITORING_UI_OUTBOUND_ALLOWED_HOSTS: 'cmdbuild.example.local,zabbix.example.local,idp.example.local',
    MONITORING_UI_HEALTH_ENDPOINTS_JSON: JSON.stringify([
      { Name: 'cmdbwebhooks2kafka', Url: 'http://cmdbwebhooks2kafka:8080/health' },
      {
        Name: 'cmdbkafka2zabbix',
        Url: 'http://cmdbkafka2zabbix:8080/health',
        RulesReloadUrl: 'http://cmdbkafka2zabbix:8080/admin/reload-rules',
        RulesReloadToken: 'test-rules-token',
        RulesStatusUrl: 'http://cmdbkafka2zabbix:8080/admin/rules-status'
      },
      { Name: 'zabbixrequests2api', Url: 'http://zabbixrequests2api:8080/health' },
      { Name: 'zabbixbindings2cmdbuild', Url: 'http://zabbixbindings2cmdbuild:8080/health' }
    ])
  });
  try {
    await waitForReady(port, process);
    const login = await request(port, '/api/auth/login', {
      method: 'POST',
      body: { username: 'admin', password }
    });
    assert.equal(login.status, 200);

    const capabilities = await request(port, '/api/settings/runtime-capabilities', {
      headers: { cookie: login.headers.get('set-cookie') }
    });
    assert.equal(capabilities.status, 200);
    assert.equal(capabilities.body.cmdbuild.webhookTargetUrl, '');

    const update = await request(port, '/api/settings/idp', {
      method: 'PUT',
      headers: {
        cookie: login.headers.get('set-cookie'),
        'x-csrf-token': login.body.csrfToken
      },
      body: {
        provider: 'SAML2',
        enabled: true,
        metadataUrl: 'http://idp.example.local/saml/metadata'
      }
    });
    assert.equal(update.status, 400);
    assert.equal(update.body.error, 'invalid_auth_settings');
    assert.match(update.body.message, /provider URLs, TLS/);

    const settings = await request(port, '/api/settings/idp', {
      headers: { cookie: login.headers.get('set-cookie') }
    });
    assert.equal(settings.status, 200);
    assert.equal(settings.body.metadataUrl, '');
  } finally {
    process.kill('SIGTERM');
    await onceExit(process);
    await rm(directory, { recursive: true, force: true });
  }
});

test('dependency API: server-owned token, viewer redaction, editor read only, admin requires CSRF', async t => {
  const directory = await testDirectory('.dependency-api-');
  const port = await reservePort();
  const workerPort = await reservePort();
  const usersPath = join(directory, 'users.json');
  const password = 'temporary-test-password';
  const secret = randomBytes(32).toString('hex');
  const calls = [];
  const starter = await readFile(join(repositoryRoot,'rules/cmdbuild-to-zabbix-host-create.production-empty.json'));
  await writeFile(join(directory,'rules.json'),starter);
  const worker = createServer((req,res) => {
    calls.push([req.method, req.url, req.headers.authorization === 'Bearer ' + secret]);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/admin/status'
      ? {available:true,settings:{enabled:false,rate:20},index:{
        state:'disabled', entities:3, lastSync:'2026-01-01T00:00:00.000Z',
        exclusionWarnings:['private path'], cycles:['private cycle'], error:'internal detail', cards:{private:true}
      },candidates:[{className:'IP'}]}
      : {ok:true}));
  });
  await listen(worker,workerPort);
  await writeFile(usersPath,JSON.stringify({version:1,users:['admin','editor','viewer'].map(role => ({
    username:role, displayName:role, role, password:passwordHash(password), mustChangePassword:false
  }))}));
  const server = startServer(port,directory,join(directory,'rules.json'),usersPath,{
    DEPENDENCIES_URL:'http://127.0.0.1:' + workerPort, DEPENDENCIES_ADMIN_TOKEN:secret
  });
  t.after(async () => {
    server.kill('SIGTERM');
    await onceExit(server);
    await close(worker);
    await rm(directory,{recursive:true,force:true});
  });
  await waitForReady(port,server);
  for (const username of ['viewer','editor','admin']) {
    const login = await request(port,'/api/auth/login',{method:'POST',body:{username,password}});
    assert.equal(login.status,200);
    const cookie = login.headers.get('set-cookie');
    const headers = {cookie,'x-csrf-token':login.body.csrfToken};
    const status = await request(port,'/api/dependencies/status',{headers});
    assert.equal(status.status,200);
    assert.equal(JSON.stringify(status.body).includes(secret),false);
    assert.equal(Boolean(status.body.candidates),username !== 'viewer');
    if (username === 'viewer') assert.deepEqual(status.body, {
      available:true, settings:{enabled:false}, index:{state:'disabled', entities:3, lastSync:'2026-01-01T00:00:00.000Z'}
    });
    const journal = await request(port,'/api/dependencies/operations?limit=10&token=test',{headers});
    assert.equal(journal.status,username==='viewer' ? 403 : 200);
    const run={method:'POST',body:{initiator:'not-owner'}};
    const lifecycle='/api/dependencies/lifecycle';
    assert.equal((await request(port,lifecycle,{headers})).status,username==='viewer'?403:200);
    assert.equal((await request(port,lifecycle+'/approve',{...run,headers:{cookie}})).status,403);
    for (const action of ['approve','cancel']) {
      assert.equal((await request(port,lifecycle+'/'+action,{...run,headers})).status,username==='admin'?200:403);
    }
    assert.equal((await request(port,lifecycle+'/claim',{...run,headers})).status,404);
    const manual='/api/dependencies/manual/';
    assert.equal((await request(port,manual+'operations',{headers})).status,username==='viewer'?403:200);
    assert.equal((await request(port,manual+'search',{...run,headers:{cookie}})).status,403);
    assert.equal((await request(port,manual+'search',{...run,headers})).status,username==='admin'?200:403);
    assert.equal((await request(port,manual+'operations/abc/retry',{...run,headers})).status,username==='admin'?200:403);
    const write = {method:'PUT',body:{enabled:true}};
    assert.equal((await request(port,'/api/dependencies/settings',{...write,headers:{cookie}})).status,403);
    assert.equal((await request(port,'/api/dependencies/settings',{...write,headers})).status,username==='admin'?200:403);
    if (username==='editor') {
      const result = await request(port,'/api/cmdbuild/webhooks/apply',{method:'POST',headers,body:{
        operations:[{action:'delete',desired:{id:'cmdbwebhooks2kafka-dependency-ip-delete'}}]
      }});
      assert.equal(result.status,403);
    }
  }
  assert.equal(calls.filter(([method]) => method==='PUT').length,1);
  assert.ok(calls.every(([,path,auth]) => auth && !path.includes('token=')));
});

function productionRuntimeOverrides() {
  return {
    NODE_ENV: 'Production',
    MONITORING_UI_TRANSPORT_ALLOW_PLAIN_HTTP: 'true',
    MONITORING_UI_EVENTS_ENABLED: 'false',
    MONITORING_UI_KAFKA_ALLOW_PLAINTEXT: 'true',
    MONITORING_UI_LOGS_ENABLED: 'false',
    CMDBUILD_BASE_URL: 'https://cmdbuild.example.local/cmdbuild/services/rest/v4',
    ZABBIX_API_ENDPOINT: 'https://zabbix.example.local/api_jsonrpc.php',
    MONITORING_UI_OUTBOUND_ALLOWED_HOSTS: 'cmdbuild.example.local,zabbix.example.local,idp.example.local',
    MONITORING_UI_HEALTH_ENDPOINTS_JSON: JSON.stringify([
      { Name: 'cmdbwebhooks2kafka', Url: 'http://cmdbwebhooks2kafka:8080/health' },
      {
        Name: 'cmdbkafka2zabbix',
        Url: 'http://cmdbkafka2zabbix:8080/health',
        RulesReloadUrl: 'http://cmdbkafka2zabbix:8080/admin/reload-rules',
        RulesReloadToken: 'test-rules-token',
        RulesStatusUrl: 'http://cmdbkafka2zabbix:8080/admin/rules-status'
      },
      { Name: 'zabbixrequests2api', Url: 'http://zabbixrequests2api:8080/health' },
      { Name: 'zabbixbindings2cmdbuild', Url: 'http://zabbixbindings2cmdbuild:8080/health' }
    ])
  };
}

async function waitForExitOutput(child) {
  await Promise.race([
    onceExit(child),
    new Promise((_, reject) => setTimeout(() => reject(new Error('monitoring-ui-api did not fail fast')), 3000))
  ]);
  return child.output;
}

async function waitFor(predicate, timeoutMs = 3000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error('Condition was not met before timeout.');
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
}
