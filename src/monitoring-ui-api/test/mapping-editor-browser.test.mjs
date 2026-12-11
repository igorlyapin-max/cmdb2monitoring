import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { chromium } from 'playwright';

const serviceRoot = resolve(new URL('..', import.meta.url).pathname);
const repositoryRoot = resolve(serviceRoot, '../..');
const chromeExecutable = process.env.BROWSER_EXECUTABLE_PATH
  ?? ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);

test('event routes preserve draft and require delete confirmation', async () => {
  const directory = await mkdtemp(join(serviceRoot, 'state', '.event-routes-browser-'));
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'));
  await writeFile(activeRulesPath, JSON.stringify(rules), 'utf8');
  const server = startServer(port, directory, activeRulesPath);
  const browser = await chromium.launch({ headless: true, executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    await waitForReady(port, server);
    const page = await browser.newPage();
    await mockApi(page, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), { role: 'admin' });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
    await page.locator('[data-view="eventRoutes"]').click();
    const del = page.getByRole('checkbox', { name: 'delete -> host.delete' });
    await assertVisible(page, '#eventRoutesList');
    page.once('dialog', dialog => dialog.dismiss());
    await del.click();
    assert.equal(await page.getByRole('checkbox', { name: 'delete -> host.delete' }).isChecked(), false);
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('checkbox', { name: 'delete -> host.delete' }).click();
    assert.equal(await page.getByRole('checkbox', { name: 'delete -> host.delete' }).isChecked(), true);
    await page.locator('#eventRoutesUndo').click();
    assert.equal(await page.getByRole('checkbox', { name: 'delete -> host.delete' }).isChecked(), false);
    await page.locator('#eventRoutesRedo').click();
    assert.equal(await page.getByRole('checkbox', { name: 'delete -> host.delete' }).isChecked(), true);
    const viewer = await browser.newPage();
    await mockApi(viewer, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), { role: 'viewer' });
    await viewer.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
    await viewer.locator('[data-view="eventRoutes"]').click();
    await assertVisible(viewer, '#eventRoutesList');
    assert.equal(await viewer.getByRole('checkbox', { name: 'delete -> host.delete' }).isDisabled(), true);
    assert.equal(await viewer.locator('#eventRoutesPublish').isVisible(), false);
    await viewer.close();
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await onceExit(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('profile creation from starter requires explicit event route confirmation', async () => {
  const directory = await mkdtemp(join(serviceRoot, 'state', '.starter-profile-browser-'));
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.json'), 'utf8'));
  rules.hostProfiles = [];
  for (const route of rules.eventRoutingRules) route.publish = false;
  await writeFile(activeRulesPath, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');
  const server = startServer(port, directory, activeRulesPath);
  const browser = await chromium.launch({ headless: true, executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    await waitForReady(port, server);
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await mockApi(page, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), {
      role: 'admin',
      rulesValidation: { valid: false, errors: ['Active hostProfiles require a publish-enabled create or update event route.'], warnings: [] }
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
    await page.locator('[data-view="profiles"]').click();
    await page.locator('#mappingProfileClass').selectOption('ARM');
    assert.equal(await page.locator('#mappingHostNamingHost').inputValue(), '${Code}');
    assert.equal(await page.locator('#mappingHostNamingSame').isChecked(), true);
    await page.locator('#mappingHostNamingSame').uncheck();
    await assertVisible(page, '#mappingHostNamingVisible');
    await page.locator('#mappingHostNamingVisible').fill('Visible ${Code}');
    await page.locator('#mappingHostNamingHost').fill('');
    await page.locator('#mappingHostNamingAttribute').selectOption('aRMCritical');
    await page.locator('#mappingHostNamingFallback').selectOption('Code');
    await page.locator('#mappingHostNamingInsert').click();
    assert.equal(await page.locator('#mappingHostNamingHost').inputValue(), '${aRMCritical|Code}');
    await page.locator('#mappingProfileName').fill('arm-test');
    const field = page.locator('#mappingProfileField option:not([value=""])').first();
    await page.locator('#mappingProfileField').selectOption(await field.getAttribute('value'));
    assert.equal(await page.locator('#mappingProfileCreate').isEnabled(), true, await page.locator('#mappingProfileStatus').textContent());
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#mappingProfileCreate').click();
    await page.locator('#mappingProfileStatus').waitFor({ state: 'visible' });
    assert.match(await page.locator('#mappingProfileStatus').textContent(), /отменена/);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#mappingProfileCreate').click();
    assert.match(await page.locator('#mappingProfileStatus').textContent(), /загружен в форму/);
    assert.equal(await page.locator('#mappingHostNamingVisible').inputValue(), 'Visible ${Code}');
    assert.ok((await page.locator('#mappingProfileStatus').boundingBox()).width > 0);
    await page.locator('[data-view="eventRoutes"]').click();
    await page.getByRole('checkbox', { name: 'update -> host.update' }).click();
    assert.equal(await page.getByRole('checkbox', { name: 'update -> host.update' }).isChecked(), false);
    await page.getByRole('checkbox', { name: 'create -> host.create' }).click();
    assert.equal(await page.getByRole('checkbox', { name: 'create -> host.create' }).isChecked(), true);
    const blocked = await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(blocked, true);
    await page.locator('[data-view="mapping"]').click();
    await page.locator('#mappingPublish').click();
    await page.waitForFunction(() => document.querySelector('#mappingActionStatus')?.textContent?.includes('Активным профилям нужен'));
    assert.match(await page.locator('#mappingActionStatus').textContent(), /Правила не применены/);
    assert.ok((await page.locator('#mappingActionStatus').boundingBox()).width > 0);
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await onceExit(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('mapping editor keeps the profile-bound condition flow usable in Russian and English', async () => {
  assert.ok(chromeExecutable, 'Set BROWSER_EXECUTABLE_PATH to a Chrome or Chromium executable.');
  const directory = await mkdtemp(join(serviceRoot, 'state', '.mapping-editor-browser-'));
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.json'), 'utf8'));
  const cmdbuildCatalog = browserTestCmdbuildCatalog();
  const zabbixCatalog = browserTestZabbixCatalog();
  const runtimeScenario = {};
  addBrowserTemplateRule(rules);
  const originalProfile = rules.hostProfiles.find(profile => profile.name === 'arm-main');
  originalProfile.hostNameTemplate = '<#= Model.Field("customHost") #>';
  originalProfile.visibleNameTemplate = 'Custom <#= Model.Code #>';
  const secondProfile = structuredClone(rules.hostProfiles.find(profile => profile.name === 'arm-main'));
  secondProfile.name = 'arm-second';
  rules.hostProfiles.push(secondProfile);
  const secondRule = structuredClone(rules.templateSelectionRules.find(rule => rule.name === 'browser-template-rule'));
  secondRule.name = 'browser-second-profile-rule';
  secondRule.when.expression.items[0].value = 'arm-second';
  rules.templateSelectionRules.push(secondRule);
  await writeFile(activeRulesPath, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');

  const server = startServer(port, directory, activeRulesPath);
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromeExecutable,
    args: ['--no-sandbox']
  });

  try {
    await waitForReady(port, server);
    const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
    page.setDefaultTimeout(10000);
    await mockApi(page, rules, cmdbuildCatalog, zabbixCatalog, {
      eventBrowserFailure: 'event-read-browser-test',
      role: 'admin',
      runtimeScenario
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });

    await page.locator('[data-view="profiles"]').click();
    await page.locator('#profiles.active #mappingProfilesPanel').waitFor({ state: 'visible' });
    assert.deepEqual(await rulesNavigationOrder(page), ['profiles', 'eventRoutes', 'mapping']);
    await assertVisible(page, '#mappingProfilesPanel');
    await page.locator('#mappingProfileClass').selectOption('ARM');
    await page.locator('[data-profile-action="select"][data-profile-name="arm-main"]').click();
    await page.locator('#mappingProfileSave').click();
    await page.evaluate(() => {
      window.savedProfileFiles = [];
      window.showSaveFilePicker = async () => ({ name: 'test.json', createWritable: async () => ({
        write: async content => window.savedProfileFiles.push(content), close: async () => {}
      }) });
    });
    const acceptSaveDialog = dialog => dialog.accept();
    page.on('dialog', acceptSaveDialog);
    await page.locator('[data-view="mapping"]').click();
    await page.locator('#mappingSaveAs').click();
    await page.waitForFunction(() => window.savedProfileFiles?.length > 0);
    const savedTemplates = await page.evaluate(() => {
      const profile = JSON.parse(window.savedProfileFiles[0]).hostProfiles.find(item => item.name === 'arm-main');
      return [profile.hostNameTemplate, profile.visibleNameTemplate];
    });
    assert.deepEqual(savedTemplates, ['<#= Model.Field("customHost") #>', 'Custom <#= Model.Code #>']);
    page.off('dialog', acceptSaveDialog);

    await page.locator('[data-view="mapping"]').click();
    await page.locator('#mappingEditor').waitFor({ state: 'visible' });
    await page.locator('#mappingEditAction').selectOption('modify');
    await assertVisible(page, '#mappingRuleProfile');
    assert.match(await page.locator('#mappingModifyRule').textContent(), /выберите профиль/i);
    await page.locator('#mappingRuleProfile').selectOption('arm-second');
    assert.equal(await page.locator('#mappingModifyRule option', { hasText: 'browser-second-profile-rule' }).count(), 1);
    assert.equal(await page.locator('#mappingModifyRule option', { hasText: 'browser-template-rule' }).count(), 0);
    await page.locator('#mappingEditAction').selectOption('delete');
    await assertVisible(page, '#mappingRuleProfile');
    assert.match(await page.locator('#mappingDeleteRules').textContent(), /browser-second-profile-rule/);
    assert.doesNotMatch(await page.locator('#mappingDeleteRules').textContent(), /browser-template-rule/);
    await page.locator('#mappingDeleteSelectAll').click();
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    assert.equal(await page.locator('.mapping-delete-checkbox:checked').count(), 0);
    assert.match(await page.locator('#mappingDeleteRules').textContent(), /browser-template-rule/);
    await page.locator('#mappingEditAction').selectOption('add');
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    await assertVisible(page, '#mappingConditionEditor');
    assert.equal(await page.locator('#mappingConditionProfileConstraint').textContent(), 'hostProfile = arm-main');
    assert.equal(await page.locator('#mappingEditClassRow').isVisible(), false);
    assert.equal(await page.locator('#mappingConditionBuilder option[value="hostProfile"]').count(), 0);

    await page.getByLabel('Оператор условия').first().selectOption('any');
    await page.getByRole('button', { name: '+ Группа' }).first().click();
    await page.locator('[data-condition-action="add-leaf"][data-condition-path="root/1"]').click();
    await setLeaf(page, 'root/0', 'aRMCritical', 'regex', '(?i)^3$');
    await setLeaf(page, 'root/1/0', 'aRMCritical', 'equals', '1');
    await setLeaf(page, 'root/1/1', 'aRMCritical', 'notEquals', '2');
    await assertVisible(page, '[data-condition-path="root/1/1"][data-condition-property="value"]');

    await page.locator('#mappingEditAction').selectOption('modify');
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    const templateRule = page.locator('#mappingModifyRule option', { hasText: 'browser-template-rule' });
    assert.equal(await templateRule.count(), 1);
    await page.locator('#mappingModifyRule').selectOption(await templateRule.getAttribute('value'));
    const selectedTemplate = JSON.parse(await page.locator('#mappingEditZabbixObject').inputValue());
    assert.equal(selectedTemplate.templateid, '90001');
    assert.equal(selectedTemplate.parentTemplates[0].templateid, '90000');
    assert.doesNotMatch(await page.locator('#mappingEditZabbixObject option:checked').textContent(), /Текущий target rule/);
    await page.locator('#mappingEditPriority').fill('101');
    await assertVisible(page, '#mappingAddRule');
    assert.equal(await page.locator('#mappingAddRule').isEnabled(), true);
    await page.locator('#mappingAddRule').click();
    await assertVisible(page, '#mappingRulesSourceStatus.is-warning');
    assert.match(
      await page.locator('#mappingRulesSourceStatus').textContent(),
      /Черновик не применен/
    );

    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#webhooksAnalyze').click();
    await page.locator('[data-webhook-detail-kind="operation"]').first().click();
    await assertVisible(page, '#webhooksDetails');
    assert.match(await page.locator('#webhooksDetails').textContent(), /http:\/\/cmdbwebhooks2kafka:8080\/webhooks\/cmdbuild/);

    await page.locator('[data-view="runtimeSettings"]').click();
    await assertVisible(page, '#runtimeSettingsForm input[name="cmdbuildWebhookTargetUrl"]');
    await page.locator('#runtimeSettingsForm input[name="cmdbuildWebhookTargetUrl"]').fill('https://monitoring-webhook.example.local/webhooks/cmdbuild');
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#saveRuntimeSettings').click();
    await page.locator('#webhooks.active').waitFor({ state: 'visible' });
    await page.locator('#webhooksOperationsTable').waitFor({ state: 'visible' });
    assert.ok((await page.locator('#webhooksOperationsTable tr').count()) > 0);
    await page.locator('[data-webhook-detail-kind="operation"]').first().click();
    assert.match(await page.locator('#webhooksDetails').textContent(), /https:\/\/monitoring-webhook\.example\.local\/webhooks\/cmdbuild/);
    assert.doesNotMatch(await page.locator('#webhooksDetails').textContent(), /cmdbwebhooks2kafka:8080/);
    assert.equal(runtimeScenario.savedWebhookTargetUrl, 'https://monitoring-webhook.example.local/webhooks/cmdbuild');
    assert.ok(runtimeScenario.webhookLoadCount >= 2);
    assert.equal(runtimeScenario.applyCount ?? 0, 0);

    runtimeScenario.webhooks = [{
      _id: '123', code: 'cmdbwebhooks2kafka-test-hook', event: 'card_update_after', target: 'ARM',
      url: runtimeScenario.savedWebhookTargetUrl,
      body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle' }
    }];
    const webhookListResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/cmdbuild/webhooks');
    await page.locator('#webhooksLoadCmdb').click();
    await webhookListResponse;
    const syncButton = page.locator('#webhooksSyncAuthorization');
    await assertVisible(page, '#webhooksSyncAuthorization');
    await syncButton.waitFor({ state: 'visible' });
    for (const scenario of [
      { status: 400, payload: { error: 'webhook_authorization_not_configured' }, expected: /Не настроен Bearer token/ },
      { status: 200, payload: { count: 1, skipped: 2, failed: 1 }, expected: /не завершена: изменено 1, пропущено 2, не подтверждено 1/ },
      { status: 200, payload: { count: 1, skipped: 3, failed: 0 }, expected: /завершена: изменено 1, пропущено 3/ }
    ]) {
      runtimeScenario.syncResponse = scenario;
      page.once('dialog', dialog => dialog.accept());
      await syncButton.click();
      const toast = page.locator('#toast', { hasText: scenario.expected });
      await toast.waitFor({ state: 'visible' });
      assert.equal(await toast.isVisible(), true);
      await page.locator('#webhooksSyncAuthorization:not([aria-busy="true"])').waitFor();
    }
    assert.deepEqual(runtimeScenario.syncRequests, [{}, {}, {}]);
    assert.equal(runtimeScenario.applyCount ?? 0, 0);

    await page.locator('[data-view="events"]').click();
    await page.locator('#refreshEvents').click();
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('event-read-browser-test'));
    assert.match(await page.locator('#toast').textContent(), /Идентификатор диагностики: event-read-browser-test/);

    await page.locator('[data-view="mapping"]').click();

    const missingTemplateRule = page.locator('#mappingModifyRule option', { hasText: 'browser-missing-template-rule' });
    assert.equal(await missingTemplateRule.count(), 1);
    await page.locator('#mappingModifyRule').selectOption(await missingTemplateRule.getAttribute('value'));
    assert.match(await page.locator('#mappingEditZabbixObject option:checked').textContent(), /Текущий target rule/);

    await page.setViewportSize({ width: 390, height: 844 });
    await assertUsableMobileGeometry(page);
    await page.screenshot({ path: '/tmp/c2m-mapping-editor-browser.png', fullPage: true });

    await page.evaluate(() => {
      document.cookie = 'c2m_lang=en; path=/; max-age=31536000';
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-view="mapping"]').click();
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    await page.getByLabel('Condition operator').first().selectOption('any');
    assert.equal(await page.locator('[data-condition-path="root"][data-condition-property="operator"] option:checked').textContent(), 'OR');
    assert.ok(await page.getByLabel('Condition field').count() > 0);

    await page.locator('[data-view="events"]').click();
    await page.locator('#refreshEvents').click();
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('event-read-browser-test'));
    await assertVisible(page, '#toast');
    assert.match(await page.locator('#toast').textContent(), /Diagnostic ID: event-read-browser-test/);

    const credentialsScenario = {};
    await page.unroute('**/api/**');
    await mockApi(page, rules, cmdbuildCatalog, zabbixCatalog, {
      requireCmdbuildCredentials: true,
      credentialsScenario
    });
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#credentialsDialog').waitFor({ state: 'visible' });
    await assertVisible(page, '#credentialsBaseUrl');
    assert.equal(await page.locator('#credentialsBaseUrl').textContent(), 'http://localhost:8090/cmdbuild/services/rest/v4');
    assert.equal(await page.locator('input[name="baseUrl"]').count(), 0);
    assert.equal(await page.locator('input[name="apiEndpoint"]').count(), 0);
    await page.locator('#credentialsForm input[name="username"]').fill('operator');
    await page.locator('#credentialsForm input[name="password"]').fill('test-value');
    await page.locator('#credentialsForm button[type="submit"]').click();
    await page.locator('#credentialsDialog').waitFor({ state: 'hidden' });
    assert.deepEqual(credentialsScenario.body, {
      service: 'cmdbuild',
      username: 'operator',
      password: 'test-value'
    });
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await onceExit(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('dashboard marks converter failed when the loaded rules SHA-256 differs', async () => {
  assert.ok(chromeExecutable, 'Set BROWSER_EXECUTABLE_PATH to a Chrome or Chromium executable.');
  const directory = await mkdtemp(join(serviceRoot, 'state', '.rules-dashboard-browser-'));
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'));
  await writeFile(activeRulesPath, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');
  const server = startServer(port, directory, activeRulesPath);
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromeExecutable,
    args: ['--no-sandbox']
  });

  try {
    await waitForReady(port, server);
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await mockApi(page, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), {
      role: 'viewer',
      health: {
        items: [{
          name: 'cmdbkafka2zabbix',
          url: 'http://cmdbkafka2zabbix:8080/health',
          ok: true,
          statusCode: 200,
          latencyMs: 4,
          rulesReloadSupported: true,
          rulesStatusSupported: true,
          rulesStatus: {
            ok: true,
            rules: {
              rulesVersion: rules.rulesVersion,
              schemaVersion: rules.schemaVersion,
              contentSha256: 'b'.repeat(64),
              location: '/app/rules/customer.json'
            }
          },
          rulesVerification: {
            ok: false,
            reason: 'content_sha256_mismatch',
            healthUrl: 'http://cmdbkafka2zabbix:8080/health',
            healthStatusCode: 200,
            rulesStatusUrl: 'http://cmdbkafka2zabbix:8080/admin/rules-status',
            rulesStatusCode: 200,
            managementPath: '/app/rules/customer.json',
            converterPath: '/app/rules/customer.json',
            managementSha256: 'a'.repeat(64),
            converterSha256: 'b'.repeat(64)
          }
        }],
        managementRules: {
          ok: true,
          rulesVersion: rules.rulesVersion,
          schemaVersion: rules.schemaVersion,
          contentSha256: 'a'.repeat(64),
          resolvedPath: '/app/rules/customer.json'
        }
      }
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
    const card = page.locator('#healthGrid .metric', { hasText: 'cmdbkafka2zabbix' });
    await assertVisible(page, '#healthGrid .metric');
    assert.equal(await card.locator('.metric-value').textContent(), 'FAIL');
    await assertVisible(page, '.rules-version-warning.status-bad');
    assert.match(await card.textContent(), /UI и микросервис используют rules с разным содержимым/);
    assert.match(await card.textContent(), /Причина rules FAIL: \[content_sha256_mismatch\]/);
    assert.match(await card.textContent(), /health: 200 http:\/\/cmdbkafka2zabbix:8080\/health/);
    assert.match(await card.textContent(), /UI: \/app\/rules\/customer\.json; sha256 a{12}/);
    assert.match(await card.textContent(), /converter: \/app\/rules\/customer\.json; sha256 b{12}/);
    assert.match(await card.textContent(), /файл: customer\.json; путь: \/app\/rules\/customer\.json/);
    assert.equal(await card.getByRole('button', { name: 'Перечитать правила конвертации' }).count(), 0);
    const box = await card.boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0);
    const verificationBox = await card.locator('.rules-version-warning.status-bad').boundingBox();
    assert.ok(verificationBox && verificationBox.width > 0 && verificationBox.height > 0);
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await onceExit(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test('dashboard renders every failed rules verification reason for a viewer', async () => {
  assert.ok(chromeExecutable, 'Set BROWSER_EXECUTABLE_PATH to a Chrome or Chromium executable.');
  const directory = await mkdtemp(join(serviceRoot, 'state', '.rules-dashboard-reasons-browser-'));
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'));
  await writeFile(activeRulesPath, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');
  const server = startServer(port, directory, activeRulesPath);
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromeExecutable,
    args: ['--no-sandbox']
  });
  const cases = [
    ['healthcheck_failed', 'Healthcheck микросервиса неуспешен.'],
    ['rules_status_unavailable', 'Микросервис недоступен для проверки загруженного rules artifact.'],
    ['management_rules_unavailable', 'Система управления не смогла прочитать активный rules-файл.'],
    ['converter_does_not_report_sha256', 'Микросервис не возвращает contentSha256. Требуется обновление образа converter.']
  ];
  const artifactFailureCases = [
    ['rules_file_missing', 'Файл правил не найден.'],
    ['rules_file_unreadable', 'Файл правил недоступен для чтения.'],
    ['rules_invalid', 'Файл правил имеет недопустимое содержимое.'],
    ['rules_path_invalid', 'Путь к файлу правил недопустим.'],
    ['rules_status_failed', 'Статус файла правил не удалось определить.']
  ];

  try {
    await waitForReady(port, server);
    for (const [reason, message] of cases) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const verification = {
        ok: false,
        reason,
        healthUrl: 'http://cmdbkafka2zabbix:8080/ready',
        healthStatusCode: reason === 'healthcheck_failed' ? 503 : 200,
        rulesStatusUrl: 'http://cmdbkafka2zabbix:8080/admin/rules-status',
        rulesStatusCode: reason === 'rules_status_unavailable' ? 503 : 200,
        managementPath: '/app/rules/customer.json',
        converterPath: '/app/rules/customer.json',
        managementSha256: 'a'.repeat(64),
        converterSha256: reason === 'converter_does_not_report_sha256' ? '' : 'a'.repeat(64),
        managementError: reason === 'management_rules_unavailable' ? 'Rules file is unavailable.' : '',
        healthError: reason === 'healthcheck_failed' ? 'Service is not ready.' : '',
        rulesStatusError: reason === 'rules_status_unavailable' ? 'Rules status is unavailable.' : ''
      };
      await mockApi(page, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), {
        role: 'viewer',
        health: {
          items: [{
            name: 'cmdbkafka2zabbix',
            url: verification.healthUrl,
            ok: reason !== 'healthcheck_failed',
            statusCode: verification.healthStatusCode,
            latencyMs: 4,
            rulesReloadSupported: true,
            rulesStatusSupported: true,
            rulesStatus: {
              ok: reason !== 'rules_status_unavailable',
              statusCode: verification.rulesStatusCode,
              rules: { rulesVersion: rules.rulesVersion, schemaVersion: rules.schemaVersion, contentSha256: verification.converterSha256, location: verification.converterPath }
            },
            rulesVerification: verification
          }],
          managementRules: reason === 'management_rules_unavailable'
            ? { ok: false, error: verification.managementError }
            : { ok: true, rulesVersion: rules.rulesVersion, schemaVersion: rules.schemaVersion, contentSha256: verification.managementSha256, resolvedPath: verification.managementPath }
        }
      });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
      const card = page.locator('#healthGrid .metric', { hasText: 'cmdbkafka2zabbix' });
      const warning = card.locator('.rules-version-warning.status-bad');
      await assertVisible(page, '#healthGrid .metric');
      await assertVisible(page, '.rules-version-warning.status-bad');
      assert.equal(await card.locator('.metric-value').textContent(), 'FAIL');
      assert.match(await warning.textContent(), new RegExp(`\\[${reason}\\]`));
      assert.match(await warning.textContent(), new RegExp(message.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')));
      assert.equal(await card.getByRole('button', { name: 'Перечитать правила конвертации' }).count(), 0);
      const box = await warning.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0);
      await page.close();
    }

    for (const [errorCode, message] of artifactFailureCases) {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      const verification = {
        ok: false,
        reason: 'rules_status_unavailable',
        healthUrl: 'http://cmdbkafka2zabbix:8080/ready',
        healthStatusCode: 200,
        rulesStatusUrl: 'http://cmdbkafka2zabbix:8080/admin/rules-status',
        rulesStatusCode: 503,
        rulesStatusErrorCode: errorCode,
        rulesStatusError: 'Rules artifact status is unavailable.',
        managementPath: '/app/rules/customer.json',
        converterPath: '',
        managementSha256: 'a'.repeat(64),
        converterSha256: ''
      };
      await mockApi(page, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), {
        role: 'viewer',
        health: {
          items: [{
            name: 'cmdbkafka2zabbix',
            url: verification.healthUrl,
            ok: true,
            statusCode: 200,
            latencyMs: 4,
            rulesReloadSupported: true,
            rulesStatusSupported: true,
            rulesStatus: { ok: false, statusCode: 503, rules: null, errorCode },
            rulesVerification: verification
          }],
          managementRules: { ok: true, rulesVersion: rules.rulesVersion, schemaVersion: rules.schemaVersion, contentSha256: verification.managementSha256, resolvedPath: verification.managementPath }
        }
      });
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
      const warning = page.locator('#healthGrid .rules-version-warning.status-bad');
      await assertVisible(page, '#healthGrid .metric');
      await assertVisible(page, '#healthGrid .rules-version-warning.status-bad');
      assert.match(await warning.textContent(), new RegExp(`\\[${errorCode}\\]`));
      assert.match(await warning.textContent(), new RegExp(message.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')));
      const box = await warning.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0);
      await page.close();
    }
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await onceExit(server);
    await rm(directory, { recursive: true, force: true });
  }
});

async function mockApi(page, rules, cmdbuildCatalog, zabbixCatalog, options = {}) {
  let cmdbuildCredentialsRequested = false;
  const role = options.role ?? 'editor';
  const runtimeScenario = options.runtimeScenario ?? {};
  const runtimeSettings = {
    filePath: 'state/ui-settings.json',
    usersFilePath: 'state/users.json',
    cmdbuild: {
      baseUrl: 'http://localhost:8090/cmdbuild/services/rest/v4',
      webhookTargetUrl: 'http://cmdbwebhooks2kafka:8080/webhooks/cmdbuild',
      maxTraversalDepth: 2,
      catalogSyncTimeoutSeconds: 300
    },
    zabbix: { apiEndpoint: '', apiToken: '', allowDynamicTagsFromCmdbLeaf: false, allowDynamicHostGroupsFromCmdbLeaf: false },
    auditStorage: { provider: 'sqlite', connectionString: '', schema: '', autoMigrate: false, commandTimeoutSeconds: 30 },
    eventBrowser: { enabled: false, bootstrapServers: '', clientId: '', securityProtocol: 'Plaintext', saslMechanism: '', username: '', password: '', sslRejectUnauthorized: true, maxMessages: 50, readTimeoutMs: 2500, topics: [] }
  };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/settings/runtime' && route.request().method() === 'PUT') {
      const submitted = JSON.parse(route.request().postData() ?? '{}');
      runtimeSettings.cmdbuild = { ...runtimeSettings.cmdbuild, ...(submitted.cmdbuild ?? {}) };
      runtimeScenario.savedWebhookTargetUrl = runtimeSettings.cmdbuild.webhookTargetUrl;
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(runtimeSettings) });
      return;
    }
    if (path === '/api/cmdbuild/webhooks/apply') {
      runtimeScenario.applyCount = (runtimeScenario.applyCount ?? 0) + 1;
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ count: 0 }) });
      return;
    }
    if (path === '/api/cmdbuild/webhooks') {
      runtimeScenario.webhookLoadCount = (runtimeScenario.webhookLoadCount ?? 0) + 1;
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ items: runtimeScenario.webhooks ?? [] }) });
      return;
    }
    if (path === '/api/cmdbuild/webhooks/sync-authorization') {
      (runtimeScenario.syncRequests ??= []).push(JSON.parse(route.request().postData() ?? '{}'));
      const { status, payload } = runtimeScenario.syncResponse;
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
      return;
    }
    if (path === '/api/cmdbuild/catalog'
      && options.requireCmdbuildCredentials
      && !cmdbuildCredentialsRequested) {
      cmdbuildCredentialsRequested = true;
      await route.fulfill({
        status: 428,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'credentials_required',
          service: 'cmdbuild',
          baseUrl: 'http://localhost:8090/cmdbuild/services/rest/v4'
        })
      });
      return;
    }
    if (path === '/api/auth/session-credentials') {
      options.credentialsScenario.body = JSON.parse(route.request().postData() ?? '{}');
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ user: { role, roleLabel: role } })
      });
      return;
    }
    if (path === '/api/events' && options.eventBrowserFailure) {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'kafka_event_browser_error',
          message: 'Kafka event browsing failed. Use the diagnostic ID in service logs.',
          eventReadId: options.eventBrowserFailure
        })
      });
      return;
    }
    const payload = path === '/api/auth/status'
      ? {
        authenticated: true,
        user: {
          identity: { login: 'browser-test', displayName: 'Browser Test' },
          role,
          roleLabel: role,
          authMethod: 'local'
        },
        csrfToken: 'browser-test'
      }
      : path === '/api/services/health'
        ? (options.health ?? { items: [], managementRules: {} })
        : path === '/api/queue/status'
          ? { enabled: false, refreshIntervalMs: 0 }
          : path === '/api/settings/runtime'
            ? runtimeSettings
            : path === '/api/settings/runtime-capabilities'
            ? {
              cmdbuild: { webhookTargetUrl: runtimeSettings.cmdbuild.webhookTargetUrl },
              zabbix: { allowDynamicTagsFromCmdbLeaf: false, allowDynamicHostGroupsFromCmdbLeaf: false }
            }
            : path === '/api/rules/current'
              ? { source: 'active', rulesVersion: rules.rulesVersion, revision: 'a'.repeat(64), publishEnabled: true, content: rules }
              : path === '/api/rules/event-routes'
                ? { routes: rules.eventRoutingRules.map(route => ({ eventType: route.eventType, present: true, enabled: route.publish !== false, method: route.method })) }
              : path === '/api/rules/validate'
                ? (options.rulesValidation ?? { valid: true, errors: [], warnings: [] })
              : path === '/api/cmdbuild/catalog'
                ? cmdbuildCatalog
                : path === '/api/zabbix/catalog' || path === '/api/zabbix/catalog/mapping'
                  ? zabbixCatalog
                  : path === '/api/zabbix/metadata'
                    ? {}
                    : {};
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(payload) });
  });
}

function browserTestCmdbuildCatalog() {
  return {
    classes: [{ name: 'ARM', description: 'ARM', active: true }],
    attributes: [{
      className: 'ARM',
      items: [{ name: 'aRMCritical', type: 'lookup', active: true, readable: true }]
    }],
    lookups: [],
    domains: []
  };
}

function browserTestZabbixCatalog() {
  return {
    hostGroups: [],
    templates: [{
      templateid: '90001',
      name: 'Template browser catalog match',
      host: 'Template browser catalog match',
      parentTemplates: [{ templateid: '90000', name: 'Parent template' }],
      templategroups: [{ groupid: '1', name: 'Templates' }],
      items: [{ itemid: '1', key_: 'agent.ping' }]
    }],
    templateGroups: [],
    proxies: [],
    proxyGroups: [],
    globalMacros: [],
    hostMacros: [],
    inventoryFields: [],
    interfaceProfiles: [],
    hostStatuses: [],
    tlsPskModes: [],
    maintenances: [],
    valueMaps: []
  };
}

function addBrowserTemplateRule(rules) {
  rules.templateSelectionRules = [
    ...(rules.templateSelectionRules ?? []),
    {
      name: 'browser-template-rule',
      priority: 100,
      when: {
        expression: {
          operator: 'all',
          items: [
            { operator: 'equals', field: 'hostProfile', value: 'arm-main' },
            { operator: 'equals', field: 'aRMCritical', value: '1' }
          ]
        }
      },
      templates: [{
        templateid: '90001',
        name: 'Template browser catalog match'
      }]
    },
    {
      name: 'browser-missing-template-rule',
      priority: 100,
      when: {
        expression: {
          operator: 'all',
          items: [
            { operator: 'equals', field: 'hostProfile', value: 'arm-main' },
            { operator: 'equals', field: 'aRMCritical', value: '2' }
          ]
        }
      },
      templates: [{
        templateid: '90002',
        name: 'Template browser missing'
      }]
    }
  ];
}

async function setLeaf(page, path, field, operator, value) {
  await page.locator(`[data-condition-path="${path}"][data-condition-property="operator"]`).selectOption(operator);
  await page.locator(`[data-condition-path="${path}"][data-condition-property="field"]`).selectOption(field);
  const property = operator === 'regex' || operator === 'notRegex' ? 'pattern' : 'value';
  await page.locator(`[data-condition-path="${path}"][data-condition-property="${property}"]`).fill(value);
}

async function rulesNavigationOrder(page) {
  return page.evaluate(() => {
    const section = document.querySelector('[data-view="profiles"]')?.closest('.nav-section');
    return [...(section?.querySelectorAll('.nav-item[data-view]') ?? [])].map(item => item.dataset.view);
  });
}

async function assertVisible(page, selector) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, `${selector} must be visibly usable.`);
}

async function assertUsableMobileGeometry(page) {
  const geometry = await page.evaluate(() => ({
    viewport: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    controls: [...document.querySelectorAll('#mappingConditionBuilder button, #mappingConditionBuilder select, #mappingConditionBuilder input')]
      .map(control => {
        const box = control.getBoundingClientRect();
        return { width: box.width, height: box.height, right: box.right };
      }),
    overflowing: [...document.querySelectorAll('body *')]
      .map(element => {
        const box = element.getBoundingClientRect();
        return {
          selector: element.id ? `#${element.id}` : element.className || element.tagName,
          right: Math.round(box.right),
          width: Math.round(box.width)
        };
      })
      .filter(element => element.right > window.innerWidth + 1)
      .slice(0, 10)
  }));

  assert.ok(geometry.scrollWidth <= geometry.viewport,
    `Mapping editor must not create horizontal overflow on mobile: ${JSON.stringify(geometry)}`);
  for (const control of geometry.controls) {
    assert.ok(control.width > 0 && control.height > 0 && control.right <= geometry.viewport,
      `Condition control must fit inside the mobile viewport: ${JSON.stringify(control)}`);
  }
}

function startServer(port, directory, activeRulesPath) {
  return spawn(process.execPath, ['server.mjs'], {
    cwd: serviceRoot,
    env: {
      ...process.env,
      NODE_ENV: 'Development',
      PORT: String(port),
      MONITORING_UI_HOST: '127.0.0.1',
      MONITORING_UI_SETTINGS_FILE: join(directory, 'settings.json'),
      MONITORING_UI_USERS_FILE: join(directory, 'users.json'),
      MONITORING_UI_EVENTS_ENABLED: 'false',
      MONITORING_UI_LOGS_ENABLED: 'false',
      RULES_ACTIVE_BASE_DIRECTORY: directory,
      RULES_ACTIVE_FILE_PATH: activeRulesPath,
      RULES_ACTIVE_WRITE_ENABLED: 'false'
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
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`monitoring-ui-api exited before readiness: ${output}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/ready`);
      if (response.ok && (await response.json()).ready === true) {
        return;
      }
    } catch {
      // Wait for the BFF to initialize its state directory.
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
  }
  throw new Error(`monitoring-ui-api did not become ready: ${output}`);
}

async function onceExit(child) {
  if (child.exitCode === null) {
    await new Promise(resolvePromise => child.once('exit', resolvePromise));
  }
}
