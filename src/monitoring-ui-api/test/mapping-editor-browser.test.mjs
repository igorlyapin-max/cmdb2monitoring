import { testDirectory } from './api-test-server.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { chromium } from 'playwright';
import { renderHostNamePattern } from '../public/lib/host-naming.js';
import { buildDesiredCmdbuildWebhooks } from '../public/lib/webhook-logic.js';

const serviceRoot = resolve(new URL('..', import.meta.url).pathname);
const repositoryRoot = resolve(serviceRoot, '../..');
const chromeExecutable = process.env.BROWSER_EXECUTABLE_PATH
  ?? ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);

test('administration routes respect the shared draft, confirmation, publication and access mode', async () => {
  const directory = await testDirectory('.event-routes-browser-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'));
  await writeFile(activeRulesPath, JSON.stringify(rules), 'utf8');
  const server = startServer(port, directory, activeRulesPath);
  const browser = await chromium.launch({ headless: true, executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    await waitForReady(port, server);
    async function openRoutes(options) {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      await mockApi(page, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), options);
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
      await page.getByRole('button', { name: 'Маршруты событий' }).click();
      await page.locator('#eventRoutesList input').first().waitFor();
      await page.locator('#eventRoutesReload:enabled').waitFor();
      return page;
    }
    const options = { role: 'admin' };
    const page = await openRoutes(options);
    await checkGeneralAndRuleControl(page, rules);
    assert.deepEqual(await navigationOrder(page, 'admin'), ['general', 'eventRoutes', 'webhooks', 'cmdbuild']);
    assert.deepEqual(await navigationOrder(page, 'overview'), ['dashboard', 'events', 'dependencies', 'systemAudit']);
    assert.equal(await page.locator('#eventRoutesUndo, #eventRoutesRedo').count(), 0);
    assert.deepEqual(await page.locator('#eventRoutesList td:first-child').allTextContents(), ['Создание', 'Изменение']);
    const publish = page.locator('#eventRoutesPublish');
    const reload = page.locator('#eventRoutesReload');
    const create = page.getByRole('checkbox', { name: 'create -> host.create' });
    const del = page.locator('#globalLifecycle [data-lifecycle="onEntityDelete"]');
    assert.equal(await del.inputValue(), 'ignore');
    assert.equal(await publish.isDisabled(), true);
    await del.selectOption('delete');
    assert.equal(await publish.isEnabled(), true);
    await del.selectOption('ignore');
    assert.equal(await publish.isDisabled(), true);
    await create.click();
    page.once('dialog', dialog => dialog.dismiss());
    await reload.click();
    assert.equal(await create.isChecked(), true);
    page.once('dialog', dialog => dialog.accept());
    await reload.click();
    await page.locator('#eventRoutesReload:enabled').waitFor();
    assert.equal(await create.isChecked(), false);
    assert.equal(await publish.isDisabled(), true);

    await create.click();
    const dialogs = [];
    page.on('dialog', dialog => {
      dialogs.push(dialog.message());
      return dialog.message().includes('анализу webhooks') ? dialog.dismiss() : dialog.accept();
    });
    options.rulesValidation = { valid: false, errors: ['Invalid test route'] };
    await publish.click();
    await page.locator('#eventRoutesStatus.is-error').waitFor();
    assert.match(await page.locator('#eventRoutesStatus').textContent(), /Invalid test route/);
    assert.equal(await publish.isEnabled(), true);
    assert.equal(await create.isChecked(), true);
    options.rulesValidation = { valid: true, warnings: [] };
    let release;
    const paused = new Promise(resolve => { release = resolve; });
    const writes = [];
    await page.route('**/api/rules/publish', async route => {
      const payload = route.request().postDataJSON();
      writes.push(payload);
      await paused;
      Object.assign(rules, payload.rules);
      await route.fulfill({ json: { saved: true, applied: writes.length === 1, rulesVersion: rules.rulesVersion } });
    });
    const request = page.waitForRequest('**/api/rules/publish');
    await publish.click();
    await request;
    try {
      assert.equal(await publish.isDisabled(), true);
      assert.equal(await reload.isDisabled(), true);
      assert.equal(await del.isDisabled(), true);
    } finally {
      release();
    }
    await page.locator('#eventRoutesStatus.is-success').waitFor();
    await page.locator('#eventRoutesReload:enabled').waitFor();
    assert.equal(writes[0].expectedRevision, 'a'.repeat(64));
    assert.ok(dialogs.some(message => message.includes('eventRoutingRules')));
    assert.ok(dialogs.some(message => message.includes('анализу webhooks')));
    assert.equal(await publish.isDisabled(), true);
    await reload.click();
    await page.locator('#eventRoutesReload:enabled').waitFor();
    assert.equal(await create.isChecked(), true);
    await page.getByRole('checkbox', { name: 'update -> host.update' }).click();
    await publish.click();
    await page.locator('#eventRoutesStatus.is-warning').waitFor();
    await page.locator('#eventRoutesReload:enabled').waitFor();
    assert.match(await page.locator('#eventRoutesStatus').textContent(), /Правила сохранены, но применение не подтверждено/);
    assert.equal(await publish.isDisabled(), true);
    assert.equal(writes.length, 2);
    assert.equal(dialogs.filter(message => message.includes('анализу webhooks')).length, 1);

    const loss = page.locator('#globalLifecycle [data-lifecycle="onNoMatch"]');
    await loss.selectOption('delete');
    await del.selectOption('disable');
    await publish.click();
    await page.locator('#eventRoutesReload:enabled').waitFor();
    assert.equal(writes[2].confirmLifecycle,true);
    assert.deepEqual(writes[2].rules.hostLifecycle,{onEntityDelete:'disable',onNoMatch:'delete'});
    assert.ok(dialogs.some(message=>message.includes('необратимо')));
    await reload.click();
    await page.locator('#eventRoutesReload:enabled').waitFor();
    assert.equal(await loss.inputValue(),'delete');
    await page.setViewportSize({width:390,height:844});
    const bounds=await loss.boundingBox();
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=390);
    await page.setViewportSize({width:1280,height:900});

    delete rules.eventRoutingRules.find(route => route.eventType === 'create').publish;
    const editor = await openRoutes({ role: 'editor' });
    const implicit = editor.getByRole('checkbox', { name: 'create -> host.create' });
    await implicit.click();
    assert.equal(await editor.locator('#eventRoutesPublish').isEnabled(), true);
    await editor.locator('[data-view="mapping"]').click();
    await editor.locator('#mappingUndo').click();
    await editor.locator('[data-view="eventRoutes"]').click();
    await editor.locator('#eventRoutesReload:enabled').waitFor();
    assert.equal(await implicit.isChecked(), true);
    assert.equal(await editor.locator('#eventRoutesPublish').isDisabled(), true);
    await editor.locator('[data-view="mapping"]').click();
    await editor.locator('#mappingRedo').click();
    await editor.locator('[data-view="eventRoutes"]').click();
    await editor.locator('#eventRoutesReload:enabled').waitFor();
    assert.equal(await implicit.isChecked(), false);
    await implicit.click();
    assert.equal(await editor.locator('#eventRoutesPublish').isDisabled(), true);
    await editor.route('**/api/rules/publish', route => route.fulfill({ status: 403, json: { error: 'rules_publish_disabled' } }));
    await implicit.click();
    editor.on('dialog', dialog => dialog.accept());
    await editor.locator('#eventRoutesPublish').click();
    await editor.locator('#eventRoutesWriteNotice').waitFor();
    assert.equal(await editor.locator('#eventRoutesPublish').isDisabled(), true);
    assert.equal(await implicit.isChecked(), false);
    const restricted = await openRoutes({ role: 'admin', publishEnabled: false });
    await restricted.getByRole('checkbox', { name: 'create -> host.create' }).click();
    await assertVisible(restricted, '#eventRoutesWriteNotice');
    assert.match(await restricted.locator('#eventRoutesWriteNotice').textContent(), /Публикация правил запрещена/);
    assert.equal(await restricted.locator('#eventRoutesPublish').isDisabled(), true);
    assert.equal(await restricted.getByRole('checkbox', { name: 'create -> host.create' }).isChecked(), false);
    const viewer = await openRoutes({ role: 'viewer' });
    assert.equal(await viewer.locator('[data-view="general"]').isVisible(), false);
    assert.equal(await viewer.locator('[data-view="ruleControl"]').isVisible(), false);
    assert.equal(await viewer.locator('#globalLifecycle select').first().isDisabled(), true);
    assert.equal(await viewer.locator('#eventRoutesPublish').isVisible(), false);
    await viewer.close();
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await onceExit(server);
    await rm(directory, { recursive: true, force: true });
  }
});

async function checkGeneralAndRuleControl(page, rules) {
  assert.equal(await page.locator('#mapping #mappingRenameHosts, #mapping #mappingValidationSummary').count(), 0);
  const rename = page.locator('#mappingRenameHosts');
  const save = page.locator('#generalPublish');
  await page.locator('[data-view="general"]').click();
  await page.locator('#generalReload:enabled').waitFor();
  await page.locator('#renameHelp').click();
  await assertVisible(page, '#renameGuide');
  await page.keyboard.press('Escape');
  assert.equal(await save.isDisabled(), true);
  await rename.uncheck();
  assert.equal(await save.isEnabled(), true);
  for (const [view, button] of [['profiles', 'loadProfiles'], ['mapping', 'loadMapping']]) {
    await page.locator(`[data-view="${view}"]`).click();
    let confirmed = false;
    page.once('dialog', dialog => { confirmed = true; return dialog.dismiss(); });
    await page.locator('#' + button).click();
    assert.equal(confirmed, true);
    assert.equal(await rename.isChecked(), false);
    assert.equal(await page.locator('#mappingUndo').isEnabled(), true);
  }
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/rules/current', async route => {
    await pending;
    await route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } });
  }, { times: 1 });
  page.once('dialog', dialog => dialog.accept());
  const loading = page.waitForRequest('**/api/rules/current');
  await page.locator('#loadMapping').click();
  await loading;
  try {
    await page.locator('[data-view="general"]').click();
    for (const id of ['loadProfiles', 'generalReload', 'mappingUndo', 'mappingRenameHosts', 'generalPublish']) {
      assert.equal(await page.locator('#' + id).isDisabled(), true, id);
    }
  } finally {
    release();
  }
  await page.locator('#generalReload:enabled').waitFor();
  assert.equal(await rename.isChecked(), false);
  assert.equal(await save.isEnabled(), true);
  assert.equal(await page.locator('#mappingUndo').isEnabled(), true);
  const operationId = 'c'.repeat(64);
  let approval;
  await page.route(/\/api\/dependencies\/lifecycle(?:\/approve|\?offset=\d+)$/,route=>{
    if (route.request().method()==='POST') {
      approval=route.request().postDataJSON();
      return route.fulfill({json:{ok:true}});
    }
    return route.fulfill({json:{pending:approval?0:1,items:[{operationId,className:'CI',card:'8',profile:'main',
      host:'example.test',hostId:'42',reason:'no_template_rule_matched',status:approval?'approved':'pending'}]}});
  });
  await page.locator('[data-view="ruleControl"]').click();
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('#lifecycleRequests .danger').click();
  await page.locator('#lifecycleRequests').filter({hasText:'Подтверждено'}).waitFor();
  assert.deepEqual(approval,{operationId});
  const source = page.locator('#controlSource');
  assert.equal(await source.inputValue(), 'saved');
  await page.route('**/api/rules/current', route => route.fulfill({ json: {
    revision: 'b'.repeat(64), publishEnabled: false, content: { ...rules, rulesVersion: 'external-version' }
  } }), { times: 1 });
  await page.locator('#mappingRunValidation').click();
  await page.locator('#controlVersion').filter({ hasText: 'external-version' }).waitFor();
  await source.selectOption('draft');
  await page.locator('#mappingRunValidation').click();
  await page.locator('#controlVersion').filter({ hasText: 'Текущий черновик' }).waitFor();
  assert.doesNotMatch(await page.locator('#controlVersion').textContent(), /external-version/);
  await page.locator('[data-view="general"]').click();
  await page.locator('#generalReload:enabled').waitFor();
  assert.equal(await rename.isChecked(), false);
  assert.equal(await save.isEnabled(), true);
  await rename.check();
  assert.equal(await save.isDisabled(), true);
  await page.locator('[data-view="eventRoutes"]').click();
  await page.locator('#eventRoutesReload:enabled').waitFor();
}

test('profile creation from starter requires explicit event route confirmation', async () => {
  const directory = await testDirectory('.starter-profile-browser-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.json'), 'utf8'));
  rules.hostProfiles = [];
  rules.source.fields.Network = { source: 'Network', cmdbPath: 'Server.Network' };
  for (const route of rules.eventRoutingRules) route.publish = false;
  await writeFile(activeRulesPath, `${JSON.stringify(rules, null, 2)}\n`, 'utf8');
  const server = startServer(port, directory, activeRulesPath);
  const browser = await chromium.launch({ headless: true, executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    await waitForReady(port, server);
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const catalog = browserTestCmdbuildCatalog();
    catalog.classes.push({ name: 'Server', active: true });
    catalog.attributes.push({ className: 'Server', items: [{ name: 'rack', description: 'Стойка' }] });
    await mockApi(page, rules, catalog, browserTestZabbixCatalog(), {
      role: 'admin',
      rulesValidation: { valid: false, errors: ['Active hostProfiles require a publish-enabled create or update event route.'], warnings: [] }
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'networkidle' });
    await page.locator('[data-view="profiles"]').click();
    await checkHostNameEditor(page);
    assert.equal(await page.locator('#mappingProfileCreateOnUpdate').count(), 0);
    await page.locator('#mappingProfileClass').selectOption('ARM');
    assert.equal(await page.locator('#mappingHostNamingHost').inputValue(), '${Code}');
    assert.equal(await page.locator('#mappingHostNamingSame').isChecked(), true);
    await page.locator('#mappingHostNamingSame').uncheck();
    await assertVisible(page, '#mappingHostNamingVisible');
    const visible = page.locator('#mappingHostNamingVisible');
    await visible.fill('Visible ${');
    await page.locator('#visibleNameOptions [data-name="Code"]').click();
    assert.equal(await visible.inputValue(), 'Visible ${Code}');
    const host = page.locator('#mappingHostNamingHost');
    await host.fill('${');
    await assertVisible(page, '#hostNameOptions');
    await host.pressSequentially('aRm');
    assert.deepEqual(await page.locator('#hostNameOptions [role="option"]').allTextContents(), ['aRMCriticalКритичность']);
    await host.press('Enter');
    assert.equal(await host.inputValue(), '${aRMCritical}');
    await host.press('ArrowLeft');
    await host.pressSequentially('|');
    await assertVisible(page, '#hostNameOptions');
    await host.press('Tab');
    assert.equal(await host.inputValue(), '${aRMCritical|Code}');
    const field = page.locator('#mappingProfileField option:not([value=""])').first();
    await page.locator('#mappingProfileField').selectOption(await field.getAttribute('value'));
    await page.locator('#mappingProfileName').fill('arm-test');
    assert.equal(await page.locator('#mappingProfileCreate').isEnabled(), true, await page.locator('#mappingProfileStatus').textContent());
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#mappingProfileCreate').click();
    await page.locator('#mappingProfileStatus').waitFor({ state: 'visible' });
    assert.match(await page.locator('#mappingProfileStatus').textContent(), /отменена/);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#mappingProfileCreate').click();
    assert.match(await page.locator('#mappingProfileStatus').textContent(), /загружен в форму/);
    await page.locator('#mappingProfileSave').click();
    await page.locator('#mappingProfileClass').selectOption('Server');
    await page.locator('#mappingProfileClass').selectOption('ARM');
    await page.locator('[data-profile-action="select"][data-profile-name="arm-test"]').click();
    assert.equal(await host.inputValue(), '${aRMCritical|Code}');
    assert.equal(await page.locator('#mappingHostNamingVisible').inputValue(), 'Visible ${Code}');
    await host.fill('arm-${Net');
    await page.locator('#hostNameOptions [data-name="Network"]').click();
    await visible.fill('Label ${aRMCritical|Network|Code}');
    await page.locator('#mappingProfileSave').click();
    await page.locator('[data-view="mapping"]').click();
    await page.locator('#mappingUndo').click();
    await page.locator('[data-view="profiles"]').click();
    assert.equal(await host.inputValue(), '${aRMCritical|Code}');
    assert.equal(await visible.inputValue(), 'Visible ${Code}');
    await page.locator('[data-view="mapping"]').click();
    await page.locator('#mappingRedo').click();
    await page.locator('[data-view="profiles"]').click();
    assert.equal(await host.inputValue(), 'arm-${Network}');
    assert.equal(await visible.inputValue(), 'Label ${aRMCritical|Network|Code}');
    await page.locator('[data-view="mapping"]').click();
    const [draft, snippets] = await captureDraftExport(page);
    const alias = Object.keys(draft.source.fields).find(key => draft.source.fields[key].cmdbPath === 'ARM.Network');
    assert.ok(alias && alias !== 'Network');
    assert.equal(draft.source.fields.Network.cmdbPath, 'Server.Network');
    assert.equal(Object.hasOwn(draft.hostProfiles[0], 'createOnUpdateWhenMissing'), false);
    assert.deepEqual(draft.hostProfiles[0].hostNaming, {
      host: 'arm-${' + alias + '}', name: 'Label ${aRMCritical|' + alias + '|Code}'
    });
    const expected = buildDesiredCmdbuildWebhooks(draft, catalog, [], { defaultUrl: 'http://example.test' })
      .find(hook => hook.target === 'ARM' && hook.eventType === 'create');
    assert.equal(expected.body.Network, '{card:Network}');
    assert.equal(expected.body.aRMCritical, '{card:aRMCritical}');
    assert.ok(snippets.includes(JSON.stringify(expected.body, null, 2)));
    await page.locator('[data-view="profiles"]').click();
    assert.ok((await page.locator('#mappingProfileStatus').boundingBox()).width > 0);
    await page.locator('[data-view="eventRoutes"]').click();
    await page.locator('#eventRoutesHelp').click();
    await assertVisible(page, '#eventRoutesGuide');
    assert.match(await page.locator('#eventRoutesGuide').innerText(), /Отключение create не запрещает создание/);
    await page.keyboard.press('Escape');
    assert.match(await page.locator('#eventRoutesList').innerText(), /host.update \/ host.create/);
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

async function captureDraftExport(page) {
  await page.evaluate(() => {
    window.savedProfileFiles = [];
    window.showSaveFilePicker = async () => ({ name: 'test.json', createWritable: async () => ({
      write: async content => window.savedProfileFiles.push(content), close: async () => {}
    }) });
  });
  const accept = dialog => dialog.accept();
  page.on('dialog', accept);
  try {
    await page.locator('#mappingSaveAs').click();
    await page.waitForFunction(() => window.savedProfileFiles.length === 2);
    return await page.evaluate(() => [JSON.parse(window.savedProfileFiles[0]), window.savedProfileFiles[1]]);
  } finally {
    page.off('dialog', accept);
  }
}

test('mapping editor keeps the profile-bound condition flow usable in Russian and English', async () => {
  assert.ok(chromeExecutable, 'Set BROWSER_EXECUTABLE_PATH to a Chrome or Chromium executable.');
  const directory = await testDirectory('.mapping-editor-browser-');
  const port = await reservePort();
  const activeRulesPath = join(directory, 'rules.json');
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.json'), 'utf8'));
  const cmdbuildCatalog = browserTestCmdbuildCatalog();
  const zabbixCatalog = browserTestZabbixCatalog();
  const runtimeScenario = {};
  addBrowserTemplateRule(rules);
  rules.source.fields.Network = { source: 'Network', cmdbPath: 'Server.Network' };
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

    await page.locator('[data-view="general"]').click();
    await page.locator('#generalReload:enabled').waitFor();
    const globalStrategy = page.locator('#generalStrategies [data-strategy="templates"]');
    assert.equal(await globalStrategy.inputValue(), 'allMatches');
    assert.equal(await page.locator('#generalStrategies select:disabled').count(), 5);
    await globalStrategy.selectOption('firstMatch');
    assert.equal(await page.locator('#generalPublish').isEnabled(), true);
    await page.locator('[data-view="ruleControl"]').click();
    await page.locator('#controlSource').selectOption('draft');
    await page.locator('#mappingRunValidation').click();
    const warning = page.locator('.validation-issue-warning', { hasText: 'browser-template-rule' }).first();
    await warning.waitFor();
    assert.match(await warning.textContent(), /arm-main.*100.*browser-template-rule.*browser-missing-template-rule/);

    await page.locator('[data-view="profiles"]').click();
    await page.locator('#profiles.active #mappingProfilesPanel').waitFor({ state: 'visible' });
    assert.deepEqual(await navigationOrder(page, 'rules'), ['profiles', 'mapping', 'ruleControl']);
    await assertVisible(page, '#mappingProfilesPanel');
    await page.locator('#mappingProfileClass').selectOption('ARM');
    await page.locator('[data-profile-action="select"][data-profile-name="arm-main"]').click();
    await page.locator('.profile-strategies summary').click();
    const override = page.locator('#profileStrategies [data-strategy="templates"]');
    assert.match(await override.locator('option:checked').textContent(), /Наследовать: Первое совпадение/);
    await override.selectOption('allMatches');
    const lifecycle = page.locator('#profileLifecycle [data-lifecycle="onNoMatch"]');
    assert.match(await lifecycle.locator('option:checked').textContent(), /Наследовать: Ничего/);
    await lifecycle.selectOption('disable');
    await page.setViewportSize({ width: 1024, height: 900 });
    const panel = await page.locator('#mappingProfilesPanel').boundingBox();
    const lifecycleBox = await page.locator('#profileLifecycle').boundingBox();
    assert.ok(lifecycleBox.y + lifecycleBox.height <= (await page.locator('.profile-strategies').boundingBox()).y);
    for (const control of await page.locator('#profileStrategies select, .mapping-profile-row-actions button').all()) {
      const box = await control.boundingBox();
      assert.ok(box.x + box.width <= panel.x + panel.width, 'Profile actions and overrides must fit the panel.');
    }
    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.locator('#mappingProfileSave').click();
    await page.locator('[data-profile-action="select"][data-profile-name="arm-second"]').click();
    assert.equal(await override.inputValue(), '');
    await page.locator('[data-profile-action="select"][data-profile-name="arm-main"]').click();
    assert.equal(await override.inputValue(), 'allMatches');
    assert.equal(await lifecycle.inputValue(), 'disable');
    await lifecycle.selectOption('');
    await override.selectOption('');
    await page.locator('#mappingProfileSave').click();
    await page.locator('[data-view="mapping"]').click();
    assert.equal(await override.inputValue(), '');
    await page.locator('#mappingUndo').click();
    assert.equal(await override.inputValue(), 'allMatches');
    await page.locator('#mappingUndo').click();
    assert.equal(await override.inputValue(), '');
    await page.locator('#mappingRedo').click();
    assert.equal(await override.inputValue(), 'allMatches');
    await page.locator('[data-view="ruleControl"]').click();
    await page.locator('#controlSource').selectOption('draft');
    await page.locator('#mappingRunValidation').click();
    await page.locator('#controlVersion:not(:empty)').waitFor();
    assert.equal(await warning.count(), 0);
    await page.locator('[data-view="mapping"]').click();
    const [profileExport] = await captureDraftExport(page);
    const profile = profileExport.hostProfiles.find(item => item.name === 'arm-main');
    const savedTemplates = [profile.hostNameTemplate, profile.visibleNameTemplate];
    assert.deepEqual(savedTemplates, ['<#= Model.Field("customHost") #>', 'Custom <#= Model.Code #>']);

    await page.locator('[data-view="mapping"]').click();
    await page.locator('#mappingEditor').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#mappingRulesSourceStatus, .mapping-workflow, .mapping-diagnostics-details').count(), 0);
    const tree = page.locator('#mappingRuleTree');
    assert.match(await tree.textContent(), /Выберите профиль/);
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
    await assertRuleLayout(page, 'delete');
    await page.locator('#mappingDeleteSelectAll').click();
    assert.match(await page.locator('#mappingDeleteSummary').textContent(), /Выбрано правил: 1/);
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#mappingDeleteSelected').click();
    assert.match(await tree.textContent(), /Для выбранного профиля нет правил/);
    await page.locator('#mappingUndo').click();
    assert.match(await tree.textContent(), /browser-second-profile-rule/);
    await page.locator('#mappingRedo').click();
    assert.doesNotMatch(await tree.textContent(), /browser-second-profile-rule/);
    await page.locator('#mappingUndo').click();
    await page.locator('#mappingDeleteSelectAll').click();
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    assert.equal(await page.locator('.mapping-delete-checkbox:checked').count(), 0);
    assert.match(await page.locator('#mappingDeleteRules').textContent(), /browser-template-rule/);
    await page.locator('#mappingEditAction').selectOption('add');
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    await assertVisible(page, '#mappingConditionEditor');
    await page.locator('#conditionHelp').click();
    await assertVisible(page, '#conditionGuide');
    assert.match(await page.locator('#conditionGuide').textContent(), /MonitoringNetwork/);
    await page.keyboard.press('Escape');
    assert.match(await page.locator('#mappingRuleProfile option:checked').textContent(), /arm-main \/ ARM/);
    await assertRuleLayout(page, 'add');
    await page.locator('#mappingRuleProfile').selectOption('arm-second');
    assert.doesNotMatch(await tree.textContent(), /browser-template-rule/);
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    assert.match(await tree.textContent(), /browser-template-rule/);
    assert.doesNotMatch(await tree.textContent(), /browser-second-profile-rule/);
    const longName = 'new-rule-' + 'x'.repeat(80);
    await page.locator('#mappingEditTargetType').selectOption('templates');
    const target = page.locator('#mappingEditZabbixObject option', { hasText: 'Template browser catalog match' }).first();
    await page.locator('#mappingEditZabbixObject').selectOption(await target.getAttribute('value'));
    await page.locator('#mappingEditRuleName').fill(longName);
    await page.locator('#mappingAddRule').click();
    await page.locator('#mappingDeleteView').selectOption('rules');
    const newRule = tree.getByText(longName, { exact: true });
    await tree.locator('.mapping-delete-group', { hasText: longName }).locator('button').first().click();
    assert.equal(await newRule.isVisible(), true);
    await assertRuleLayout(page, 'add');
    await page.locator('#mappingUndo').click();
    assert.equal(await newRule.count(), 0);
    await page.locator('#mappingDeleteView').selectOption('cmdbuild');
    await tree.locator('.mapping-delete-group-toggle').first().click();
    assert.equal(await tree.locator('.mapping-delete-group-toggle').first().getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('#mappingEditClassRow').isVisible(), false);
    assert.equal(await page.locator('#mappingConditionBuilder option[value="hostProfile"]').count(), 0);

    await page.getByLabel('Оператор условия').first().selectOption('any');
    await page.getByRole('button', { name: '+ Группа' }).first().click();
    await page.locator('[data-condition-action="add-leaf"][data-condition-path="root/1"]').click();
    await setLeaf(page, 'root/0', 'aRMCritical', 'regex', '(?i)^${Co');
    const pattern = page.locator('[data-condition-path="root/0"][data-condition-property="pattern"]');
    await pattern.press('Enter');
    assert.equal(await pattern.inputValue(), '(?i)^${Code}');
    await setLeaf(page, 'root/1/0', 'aRMCritical', 'equals', '1');
    await setLeaf(page, 'root/1/1', 'aRMCritical', 'notEquals', '2');
    await assertVisible(page, '[data-condition-path="root/1/1"][data-condition-property="value"]');

    await page.locator('#mappingEditAction').selectOption('modify');
    await page.locator('#mappingRuleProfile').selectOption('arm-main');
    const templateRule = page.locator('#mappingModifyRule option', { hasText: 'browser-template-rule' });
    assert.equal(await templateRule.count(), 1);
    await page.locator('#mappingModifyRule').selectOption(await templateRule.getAttribute('value'));
    assert.match(await page.locator('#ruleStrategy').textContent(), /Все совпадения.*Настройка профиля/);
    await page.locator('#strategyHelp').click();
    await assertVisible(page, '#strategyGuide');
    await page.keyboard.press('Escape');
    await assertRuleLayout(page, 'modify');
    for (const view of ['rules', 'zabbix', 'cmdbuild']) {
      await page.locator('#mappingDeleteView').selectOption(view);
      const current = tree.locator('[aria-current="true"]').first();
      assert.equal(await current.isVisible(), true, view);
      assert.match(await current.textContent(), /browser-template-rule/);
      assert.doesNotMatch(await tree.textContent(), /browser-second-profile-rule/);
    }
    const selectedTemplate = JSON.parse(await page.locator('#mappingEditZabbixObject').inputValue());
    assert.equal(selectedTemplate.templateid, '90001');
    assert.equal(selectedTemplate.parentTemplates[0].templateid, '90000');
    assert.doesNotMatch(await page.locator('#mappingEditZabbixObject option:checked').textContent(), /Текущий target rule/);
    await page.locator('#mappingEditPriority').fill('101');
    const path = await page.locator('#mappingConditionBuilder [data-condition-property="field"]').first().getAttribute('data-condition-path');
    await setLeaf(page, path, 'aRMCritical', 'ipv4In', '10.0.0.0/33');
    assert.equal(await page.locator('#mappingAddRule').isDisabled(), true);
    const operand = page.locator(`[data-condition-path="${path}"][data-condition-property="value"]`);
    await operand.fill('10.0.0.0/8,${Net');
    await page.locator('#mappingConditionBuilder [data-name="Network"]').click();
    assert.equal(await operand.inputValue(), '10.0.0.0/8,${Network}');
    await assertVisible(page, '#mappingAddRule');
    assert.equal(await page.locator('#mappingAddRule').isEnabled(), true);
    await page.locator('#mappingAddRule').click();
    await page.locator('#mappingModifyRule').selectOption(await templateRule.getAttribute('value'));
    assert.equal(await operand.inputValue(), '10.0.0.0/8,${Network}');
    await operand.fill('${Net');
    await page.locator('#mappingConditionBuilder [data-name="Network"]').click();
    assert.equal(await operand.inputValue(), '${Network}');
    const [exported, snippets] = await captureDraftExport(page);
    assert.deepEqual(exported.selectionStrategies, { templates: 'firstMatch' });
    assert.deepEqual(exported.hostProfiles.find(p => p.name === 'arm-main').selectionStrategies, { templates: 'allMatches' });
    assert.deepEqual(exported.templateSelectionRules.map(r => r.name), rules.templateSelectionRules.map(r => r.name));
    assert.equal(exported.source.fields.Network.cmdbPath, 'Server.Network');
    const alias = Object.keys(exported.source.fields).find(key => exported.source.fields[key].cmdbPath === 'ARM.Network');
    assert.ok(alias && alias !== 'Network');
    assert.match(snippets, /"Network": "\{card:Network\}"/);
    const saved = exported.templateSelectionRules.find(rule => rule.name === 'browser-template-rule');
    assert.equal(saved.when.expression.items[1].operator, 'ipv4In');
    assert.equal(saved.when.expression.items[1].value, '10.0.0.0/8,${' + alias + '}');
    await assertVisible(page, '#mapping .view-header #mappingDraftWarning');
    assert.match(await page.locator('#mappingDraftWarning').textContent(), /Черновик не применен/);

    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#webhooksAnalyze').click();
    await page.locator('[data-webhook-detail-kind="operation"]').first().click();
    await assertVisible(page, '#webhooksDetails');
    assert.match(await page.locator('#webhooksDetails').textContent(), /http:\/\/cmdbwebhooks2kafka:8080\/webhooks\/cmdbuild/);

    const runtimeLoad = page.waitForResponse('**/api/settings/runtime');
    await page.locator('[data-view="runtimeSettings"]').click();
    await (await runtimeLoad).finished();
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
    assert.equal(await page.locator('#mappingRuleTreeTitle').textContent(), 'Profile rules');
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
  const directory = await testDirectory('.rules-dashboard-browser-');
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
  const directory = await testDirectory('.rules-dashboard-reasons-browser-');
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

const detailAttemptId = '59d27fac-f461-47a0-a4d0-60fe17e5276e';

function dependencyFixture() {
  return {
    available: true,
    settings: {
      enabled: false, debounceSeconds: 5, maxDelaySeconds: 30, batchSize: 100, rate: 20, concurrency: 5,
      bulkThreshold: 1000, approvalThreshold: 10000, retentionDays: 30, syncMinutes: 15, rebuildHours: 24,
      attempts: 5, retrySeconds: 5, lagThreshold: 1000, excludedFields: ['Notes']
    },
    index: {
      state: 'disabled', entities: 32, cards: 41, edges: 78, lastSync: '2026-01-15T01:02:03Z',
      queued: 3, paused: 4, waiting: 77, pending: 2, failed: 1, dead: 5, consumerReady: false,
      dlqError: 'dlq_delivery_failed', error: null, exclusionWarnings: ['Network.Notes']
    },
    candidates: ['new', 'changed', 'enabled', 'rejected', 'unused'].map((status, index) => ({
      className: ['Network', 'Rack', 'Address', 'Group', 'Legacy'][index], paths: ['ARM.Location.' + index],
      roots: [index === 2 ? 'Server' : 'ARM'], status, enabled: status === 'enabled', signature: 'signature-' + index
    })),
    cycles: ['ARM > Rack > ARM']
  };
}

async function openDependencyPage(browser, role, status) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  // No listeners or external traffic: serve the actual public files through Playwright.
  await page.route('**/*', route => {
    const path = new URL(route.request().url()).pathname;
    const file = join(serviceRoot, 'public', path === '/' ? 'index.html' : path);
    return existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });
  const rules = JSON.parse(await readFile(join(repositoryRoot, 'rules/cmdbuild-to-zabbix-host-create.production-empty.json'), 'utf8'));
  const runtimeScenario = { webhooks: [] };
  await mockApi(page, rules, browserTestCmdbuildCatalog(), browserTestZabbixCatalog(), { role, runtimeScenario });
  const writes = [];
  const reads = [];
  const operation = {
    id: 'abc-123', createdAt: '2026-01-16T00:00:00Z', className: 'Network', cardId: 42,
    eventType: 'update', found: 456, processed: 44, failed: 0, merged: 3, ignored: 7,
    status: 'pending', control: 'pending', finished: null, correlationId: 'cor-123', reason: 'approval', durationMs: 512
  };
  const card = {
    className: 'ARM', cardId: 128, status: 'applied', reason: null, partial: false,
    correlationId: 'cor-detail', attemptId: detailAttemptId
  };
  await page.route('**/api/dependencies/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.slice('/api/dependencies'.length);
    if (req.method() === 'GET') {
      reads.push(path + url.search);
      if (path === '/status') {
        if (status.unreachable) return route.fulfill({ status: 503, json: { error: 'unavailable' } });
        return route.fulfill({ json: status });
      }
      if (path === '/operations') return route.fulfill({ json: { items: [operation], total: 51 } });
      return route.fulfill({ json: { items: [{ ...card, path: 'ARM.Network.' + url.searchParams.get('offset') }], total: 101 } });
    }
    const body = req.postDataJSON();
    writes.push({ path, method: req.method(), body, csrf: req.headers()['x-csrf-token'] });
    if (path === '/settings') {
      Object.assign(status.settings, body);
      status.index.state = status.settings.enabled ? 'ready' : 'disabled';
    } else if (path === '/decisions') {
      for (const item of body.decisions) {
        Object.assign(status.candidates.find(candidate => candidate.className === item.className), {
          enabled: item.enabled, status: item.enabled ? 'enabled' : 'rejected'
        });
      }
    } else if (path.startsWith('/operations/')) {
      operation.status = { start: 'processing', pause: 'paused', resume: 'queued', cancel: 'cancelled', retry: 'queued' }[path.split('/').at(-1)];
      operation.control = operation.status === 'processing' ? 'queued' : operation.status;
      operation.finished = operation.status === 'cancelled' ? Date.now() : null;
      if (path.endsWith('/retry')) {
        Object.assign(operation, { failed: 0, partial: 0, manualRetries: 1 });
        Object.assign(card, { status: 'queued', reason: 'manual_retry', reasons: [], partial: false, manualRetries: 1 });
      }
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/cmdbuild/webhooks/apply', async route => {
    const { operations } = route.request().postDataJSON();
    writes.push({ path: '/webhooks/apply', operations });
    for (const op of operations) {
      runtimeScenario.webhooks = runtimeScenario.webhooks.filter(hook => hook.code !== op.code);
      if (op.action !== 'delete') runtimeScenario.webhooks.push(op.desired);
    }
    return route.fulfill({ json: { count: operations.length } });
  });
  await page.goto('http://ui.test/', { waitUntil: 'networkidle' });
  assert.deepEqual(errors, []);
  return { page, reads, writes, errors, operation, card, runtimeScenario };
}

test('dependency administration: sync while disabled, tune, decide, provision and delete related triggers separately', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const status = dependencyFixture();
    const { page, writes, errors, runtimeScenario } = await openDependencyPage(browser, 'admin', status);
    const nav = view => page.locator('[data-view="' + view + '"]').click();
    const dashboard = page.locator('#dependencyDashboard');
    assert.equal(await dashboard.locator('dd').count(), 11);
    assert.equal(await dashboard.locator('[data-metric="consumerReady"] .status-bad').count(), 0);
    for (const [metric, value] of Object.entries({ queued: '3', paused: '4', waiting: '77', pending: '2', dead: '5', consumerReady: 'Выключен' })) {
      const selector = '#dependencyCounts [data-metric="' + metric + '"] dd';
      await assertVisible(page, selector);
      assert.equal(await page.locator(selector).innerText(), value);
    }
    await assertVisible(page, '#dependencyWarnings .status-bad');
    assert.match(await dashboard.innerText(), /dlq_delivery_failed/);
    assert.match(await dashboard.innerText(), /78/);
    assert.match(await dashboard.textContent(), /Network.Notes/);
    assert.match(await dashboard.textContent(), /ARM > Rack > ARM/);
    const rebuild = dashboard.locator('[data-dep-command="rebuild"]');
    assert.equal(await rebuild.isDisabled(), true);
    await dashboard.locator('[data-dep-command="sync"]').click();
    await dashboard.locator('.is-success').waitFor();
    assert.equal(writes.at(-1).path, '/sync');
    await nav('general');
    await page.locator('#dependencyEnabled').check();
    await page.locator('#dependencyGeneral .is-success').waitFor();
    assert.deepEqual(writes.at(-1), { path: '/settings', method: 'PUT', body: { enabled: true }, csrf: 'browser-test' });
    assert.equal(await page.locator('#generalPublish').isDisabled(), true);
    Object.assign(status.index, { error: 'kafka_topic_missing_related' });
    await nav('dashboard');
    await dashboard.getByText(/Kafka .*CMDB_DEPENDENCIES_TOPIC/).waitFor();
    await dashboard.locator('[data-metric="consumerReady"] .status-bad').getByText('Не готов').waitFor();
    await nav('general');
    Object.assign(status.index, { error: null, consumerReady: true, dlqError: null });
    await nav('dashboard');
    await dashboard.locator('[data-metric="consumerReady"] dd').getByText('Готов', { exact: true }).waitFor();
    assert.doesNotMatch(await dashboard.innerText(), /dlq_delivery_failed/);
    page.once('dialog', dialog => dialog.accept());
    await rebuild.click();
    await dashboard.locator('.is-success').waitFor();
    assert.equal(writes.at(-1).path, '/rebuild');
    await nav('runtimeSettings');
    await page.locator('#dependencyTuning summary').click();
    const form = page.locator('#dependencySettings');
    await form.locator('[name="rate"]').fill('37');
    await form.locator('[name="excludedFields"]').fill('Notes, State\nState');
    await page.locator('#dependencySave').click();
    await page.locator('#dependencyTuning .is-success').waitFor();
    assert.deepEqual(writes.at(-1).body, { rate: 37, excludedFields: ['Notes', 'State'] });
    await form.locator('[name="rate"]').fill('41');
    page.once('dialog', dialog => dialog.dismiss());
    await nav('dashboard');
    await assertVisible(page, '#dependencySave');
    assert.equal(await form.locator('[name="rate"]').inputValue(), '41');
    page.once('dialog', dialog => dialog.accept());
    await nav('dashboard');
    await assertVisible(page, '#dependencyDashboard');
    await nav('runtimeSettings');
    await page.locator('#dependencyTuning[aria-busy="false"]').waitFor();
    assert.equal(await form.locator('[name="rate"]').inputValue(), '37');
    assert.equal(await page.locator('#dependencySave').isDisabled(), true);
    assert.equal(writes.filter(write => write.path === '/settings').length, 2);
    await nav('dashboard');
    await page.locator('#dependencyDecisionsLink').click();
    const candidates = page.locator('#dependencyCandidates');
    await candidates.locator('[data-filter="new"]').click();
    assert.equal(await candidates.locator('[data-candidate]').count(), 1);
    await candidates.locator('[data-page="candidate"]').check();
    await candidates.locator('[data-filter="changed"]').click();
    assert.equal(await page.locator('#dependencyAccept').isDisabled(), true);
    await candidates.locator('[data-filter="all"]').click();
    await page.locator('#dependencyRoot').selectOption('ARM');
    await page.locator('#dependencySearch').fill('location.0');
    assert.equal(await candidates.locator('[data-candidate]').count(), 1);
    await candidates.locator('[data-page="candidate"]').check();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#dependencyAccept').click();
    await candidates.locator('.is-success').waitFor();
    assert.deepEqual(writes.at(-1).body, { decisions: [{ className: 'Network', enabled: true, signature: 'signature-0' }] });

    await page.locator('#dependencyPlanTab').click();
    const plan = page.locator('#dependencyPlan');
    await plan.locator('[data-provision]').first().waitFor();
    assert.equal(await plan.locator('[data-provision]').count(), 6);
    const before = writes.length;
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#dependencyApply').click();
    assert.equal(writes.length, before);
    status.candidates[0].signature = 'updated-after-preview';
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#dependencyApply').click();
    await plan.locator('.is-error').waitFor();
    assert.equal(writes.length, before);
    await page.locator('#dependencyAnalyze').click();
    await plan.locator('[data-provision]').first().waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#dependencyApply').click();
    await plan.locator('.is-success').waitFor();
    assert.equal(writes.at(-1).operations.length, 6);
    assert.equal(runtimeScenario.webhooks.length, 6);
    const hook = runtimeScenario.webhooks.find(hook => hook.code === 'cmdbwebhooks2kafka-dependency-network-update');
    assert.deepEqual(hook.body, {
      triggerType: 'related', className: 'Network', id: '{card:Id}', eventType: 'update',
      managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle'
    });
    await page.locator('#webhookLifecycleTab').click();
    await page.locator('#webhooksAnalyze').click();
    await page.locator('#webhooksAnalyze:not([aria-busy])').waitFor();
    assert.doesNotMatch(await page.locator('#webhooksOperationsTable').textContent(), /cmdbwebhooks2kafka-dependency-/);
    await page.locator('#dependencyCandidatesTab').click();
    await candidates.locator('[data-candidate]').first().check();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#dependencyReject').click();
    await candidates.locator('.is-success').waitFor();
    assert.equal(writes.at(-1).body.decisions[0].enabled, false);
    await page.locator('#dependencyPlanTab').click();
    await plan.locator('[data-provision]').first().waitFor();
    assert.equal(await plan.locator('[data-provision]').count(), 3);
    assert.equal(await page.locator('#dependencyDelete').isDisabled(), true);
    await plan.locator('[data-page="provision"]').check();
    assert.equal(await page.locator('#dependencyApply').isDisabled(), true);
    const beforeDelete = writes.length;
    for (const drift of [() => { hook.active = false; }, () => { status.index.state = 'stale'; }]) {
      drift();
      page.once('dialog', dialog => dialog.accept());
      await page.locator('#dependencyDelete').click();
      await plan.locator('.is-error').waitFor();
      assert.equal(writes.length, beforeDelete);
      assert.equal(await page.locator('#dependencyDelete').isVisible(), false);
      status.index.state = 'ready';
      await page.locator('#dependencyAnalyze').click();
      await plan.locator('[data-page="provision"]').check();
    }
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#dependencyDelete').click();
    await plan.locator('.is-success').waitFor();
    assert.ok(writes.at(-1).operations.every(item => item.action === 'delete' && item.code.includes('-network-')));
    assert.equal(writes.at(-1).operations.find(item => item.code === hook.code).current.active, false);
    assert.equal(runtimeScenario.webhooks.length, 3);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('dependency webhook occupying a lifecycle code blocks a cached plan without entering lifecycle rows', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const { page, runtimeScenario, writes, errors } = await openDependencyPage(browser, 'admin', dependencyFixture());
    const code = 'cmdbwebhooks2kafka-zabbix-host-arm-update';
    runtimeScenario.webhooks = [{
      code, event: 'card_update_after', target: 'ARM',
      body: { triggerType: 'related', className: 'ARM', eventType: 'update' }
    }];
    const source = { entityClasses: ['Server'], supportedEvents: ['update'] };
    await page.route('**/api/rules/current', route => route.fulfill({ json: { source: 'active', content: { source } } }));
    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#webhooksLoadCmdb').click();
    await page.locator('#webhooksLoadCmdb:not([aria-busy])').waitFor();
    const table = page.locator('#webhooksOperationsTable');
    const analyze = page.locator('#webhooksAnalyze');
    const apply = page.locator('#webhooksApplyCmdb');
    assert.doesNotMatch(await table.innerText(), /zabbix-host-arm-update/);
    await analyze.click();
    await table.locator('[data-webhook-detail-kind="operation"]').first().waitFor();
    assert.equal(await apply.isEnabled(), true);
    source.entityClasses = ['ARM'];
    await analyze.click();
    await page.locator('#webhooksStatus').filter({ hasText: 'Конфликт webhook зависимостей' }).waitFor();
    assert.equal(await apply.isDisabled(), true);
    assert.equal(await page.locator('#webhooksUndo').isDisabled(), true);
    assert.equal(await table.locator('[data-webhook-detail-kind]').count(), 0);
    runtimeScenario.webhooks = [];
    await analyze.click();
    await table.getByText(code, { exact: true }).first().waitFor();
    assert.equal(await apply.isEnabled(), true);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('dependency webhook preview lists fields and header names only and blocks trigger conflicts', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const status = dependencyFixture();
    status.settings.enabled = true;
    status.index.state = 'ready';
    const { page, runtimeScenario, writes, errors } = await openDependencyPage(browser, 'admin', status);
    const hook = {
      code: 'cmdbwebhooks2kafka-dependency-address-update', target: 'Address', event: 'card_update_after',
      active: false, url: 'http://cmdbwebhooks2kafka:8080/webhooks/cmdbuild', description: 'Address update',
      headers: { 'X-Routing-Key': 'test-route-value', Authorization: 'test-auth-value' },
      body: { managedIdentifier: 'cmdb2monitoring-zabbix-host-lifecycle', className: 'Address',
        triggerType: 'related', id: '{card:Id}', eventType: 'update' }
    };
    runtimeScenario.webhooks = [hook];
    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#dependencyPlanTab').click();
    const plan = page.locator('#dependencyPlan');
    const row = plan.locator('tr').filter({ hasText: hook.code });
    await row.locator('summary').click();
    assert.match(await row.innerText(), /Изменения: active/);
    assert.match(await row.innerText(), /Заголовки: X-Routing-Key/);
    assert.doesNotMatch(await plan.innerHTML(), /test-route-value|test-auth-value|Authorization/i);
    hook.body.triggerType = 'direct';
    await page.locator('#dependencyAnalyze').click();
    await plan.locator('.is-error').filter({ hasText: 'triggerType' }).waitFor();
    assert.equal(await plan.locator('[data-provision]').count(), 0);
    assert.equal(await page.locator('#dependencyApply').isVisible(), false);
    assert.deepEqual(writes, []);

    hook.body.triggerType = 'related';
    await page.context().addCookies([{ name: 'c2m_lang', value: 'en', url: page.url() }]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#dependencyPlanTab').click();
    await row.getByText('Headers: X-Routing-Key').waitFor();
    await page.route('**/api/cmdbuild/webhooks/apply', route =>
      route.fulfill({ status: 409, json: { error: 'dependency_webhook_conflict' } }), { times: 1 });
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#dependencyApply').click();
    await plan.locator('.is-error').filter({ hasText: 'trigger type' }).waitFor();
    assert.equal(await page.locator('#dependencyApply').isVisible(), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('dependency webhook selection spans pages and enforces the apply limit', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const status = dependencyFixture();
    status.settings.enabled = true;
    status.index.state = 'ready';
    status.candidates = Array.from({ length: 34 }, (_, i) => ({
      ...status.candidates[2], className: 'Class' + i, signature: 'signature-' + i
    }));
    const { page, writes, errors } = await openDependencyPage(browser, 'admin', status);
    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#dependencyPlanTab').click();
    const plan = page.locator('#dependencyPlan');
    const boxes = plan.locator('[data-provision]');
    const pager = plan.locator('.dep-pager button');
    const all = plan.locator('[data-page="provision"]');
    const apply = page.locator('#dependencyApply');
    await boxes.first().waitFor();
    assert.equal(await plan.locator('[data-provision]:checked').count(), 100);
    await pager.last().click();
    assert.equal(await boxes.count(), 2);
    assert.equal(await boxes.first().isChecked(), false);
    await boxes.first().check();
    const secondPage = await boxes.first().getAttribute('aria-label');
    await assertVisible(page, '#dependencyPlanCount .status-warn');
    assert.equal(await apply.isDisabled(), true);
    await pager.first().click();
    await all.uncheck();
    await boxes.last().check();
    const firstPage = await boxes.last().getAttribute('aria-label');
    await pager.last().click();
    assert.equal(await boxes.first().isChecked(), true);
    assert.equal(await boxes.last().isChecked(), false);
    assert.equal(await all.evaluate(node => node.indeterminate), true);
    assert.match(await page.locator('#dependencyPlanCount').innerText(), /Выбрано: 2$/);
    page.once('dialog', dialog => dialog.accept());
    await apply.click();
    await plan.locator('.is-success').waitFor();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].operations.map(op => op.code), [firstPage, secondPage]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('dependency journal: permissions, actions, paging and mobile detail geometry', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const { page, reads, writes, errors, operation } = await openDependencyPage(browser, 'admin', dependencyFixture());
    await page.locator('#dependencyJournalLink').click();
    await page.locator('[data-operation-id]').click();
    await page.getByText('cor-detail', { exact: true }).waitFor();
    await assertVisible(page, '#dependencyCards th:text-is("attemptId")');
    await assertVisible(page, '#dependencyCards td:text-is("' + detailAttemptId + '")');
    assert.ok(reads.includes('/operations?limit=50&offset=0'));
    assert.ok(reads.includes('/operations/abc-123?limit=100&offset=0'));
    await page.locator('#dependencyCards .dep-pager button').last().click();
    await page.getByText('ARM.Network.100').waitFor();
    assert.ok(reads.includes('/operations/abc-123?limit=100&offset=100'));
    await page.locator('#dependencyCloseDetails').click();
    for (const action of ['start', 'pause', 'resume', 'cancel']) {
      page.once('dialog', dialog => dialog.accept());
      await page.locator('[data-dep-action="' + action + '"]').click();
      await page.locator('#dependencies .is-success').waitFor();
      assert.equal(writes.at(-1).path, '/operations/abc-123/' + action);
    }
    Object.assign(operation, { status: 'failed', control: 'queued', finished: Date.now(), failed: 1 });
    await page.locator('#dependencyRefreshJournal').click();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('[data-dep-action="retry"]').click();
    await page.locator('#dependencies .is-success').waitFor();
    assert.equal(writes.at(-1).path, '/operations/abc-123/retry');
    await page.locator('#dependencyOperations .dep-pager button').last().click();
    await page.locator('#dependencyOperations .dep-pager button:disabled').last().waitFor();
    assert.ok(reads.includes('/operations?limit=50&offset=50'));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('[data-operation-id]').click();
    await page.getByText('cor-detail', { exact: true }).waitFor();
    await assertVisible(page, '#dependencyCards td[data-heading="attemptId"]:text-is("' + detailAttemptId + '")');
    for (const selector of ['#dependencyOperations', '#dependencyCards']) {
      assert.equal(await page.locator(selector + ' .dep-scroll').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
    }
    assert.deepEqual(errors, []);
    const editor = await openDependencyPage(browser, 'editor', dependencyFixture());
    await editor.page.locator('[data-view="dependencies"]').click();
    await editor.page.locator('[data-operation-id]').click();
    await editor.page.getByText('cor-detail', { exact: true }).waitFor();
    assert.equal(await editor.page.locator('[data-dep-action]').count(), 0);
    await editor.page.locator('[data-view="general"]').click();
    assert.equal(await editor.page.locator('#dependencyEnabled').isVisible(), false);
    await editor.page.locator('[data-view="webhooks"]').click();
    await editor.page.locator('#dependencyCandidatesTab').click();
    await editor.page.locator('#dependencyClasses td').first().waitFor();
    assert.equal(await editor.page.locator('#dependencyAccept').isVisible(), false);
    assert.deepEqual(editor.writes, []);
    const { index } = dependencyFixture();
    const viewer = await openDependencyPage(browser, 'viewer', { available: true, settings: { enabled: false }, index });
    assert.equal(await viewer.page.locator('#dependencyCounts dd').count(), 10);
    assert.equal(await viewer.page.locator('[data-view="dependencies"]').isVisible(), false);
    assert.equal(await viewer.page.locator('#dependencyDashboard button:visible').count(), 0);
    assert.deepEqual(viewer.writes, []);
  } finally {
    await browser.close();
  }
});

test('dependency journal offers retry only after failure is final and control is queued', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const { page, operation, writes, errors } = await openDependencyPage(browser, 'admin', dependencyFixture());
    const cases = [
      ['queued', 'queued', null, ['pause', 'cancel']],
      ['processing', 'queued', null, ['pause', 'cancel']],
      ['sent', 'queued', null, ['pause', 'cancel']],
      ['converted', 'queued', null, ['pause', 'cancel']],
      ['paused', 'paused', null, ['resume', 'cancel']],
      ['paused', 'paused', 123, []],
      ['completed', 'queued', 123, []],
      ['failed', 'cancelled', 123, []],
      ['failed', 'queued', null, []],
      ['failed', 'queued', 0, ['retry']]
    ];
    const items = cases.map(([status, control, finished], index) => ({
      ...operation, id: 'op-' + index, status, control, finished, failed: 1
    }));
    await page.route('**/api/dependencies/operations?*', route => route.fulfill({ json: { items, total: items.length } }));
    await page.locator('#dependencyJournalLink').click();
    await page.locator('[data-operation-id="op-0"]').waitFor();
    const actions = await page.locator('#dependencyOperations tbody tr').evaluateAll(rows =>
      rows.map(row => Array.from(row.querySelectorAll('[data-dep-action]'), button => button.dataset.depAction)));
    assert.deepEqual(actions, cases.map(entry => entry[3]));
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('dependency journal refreshes actions and open details after conflicts and confirms retry per failed CI', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const { page, reads, writes, errors, operation, card } = await openDependencyPage(browser, 'admin', dependencyFixture());
    const action = name => page.locator('[data-dep-action="' + name + '"]');
    const cards = page.locator('#dependencyCards');
    operation.failed = 0;
    await page.locator('#dependencyJournalLink').click();
    await page.locator('#dependencyOperations .dep-pager button').last().click();
    await page.locator('#dependencyOperations .dep-pager button:disabled').last().waitFor();
    await page.locator('[data-operation-id]').click();
    await cards.locator('.dep-pager button').last().click();
    await cards.getByText('ARM.Network.100').waitFor();
    for (const [command, status, next] of [['start', 409, 'processing'], ['pause', 400, 'failed']]) {
      await page.route('**/api/dependencies/operations/abc-123/' + command, route => {
        const failed = next === 'failed';
        Object.assign(operation, { status: next, control: 'queued', finished: failed ? Date.now() : null,
          failed: Number(failed), partial: Number(failed) });
        Object.assign(card, { status: next, partial: failed, reason: failed ? 'host_binding_lookup_failed' : null,
          reasons: failed ? ['host_binding_lookup_failed', 'no_template_rule_matched'] : [] });
        return route.fulfill({ status, json: { error: 'invalid_request' } });
      }, { times: 1 });
      const before = reads.length;
      page.once('dialog', dialog => dialog.accept());
      await action(command).click();
      await cards.locator('[data-state="' + next + '"]').waitFor();
      await page.locator('#dependencies .is-error').filter({ hasText: 'Состояние операции изменилось' }).waitFor();
      assert.equal(await action(command).count(), 0);
      assert.deepEqual(reads.slice(before), ['/status', '/operations?limit=50&offset=50', '/operations/abc-123?limit=100&offset=100']);
    }
    assert.match(await cards.innerText(), /Частичная ошибка/);
    assert.match(await page.locator('#dependencyOperationSummary').innerText(), /частично применёнными профилями: 1/);
    assert.match(await cards.innerText(), /Не удалось прочитать привязку.*host_binding_lookup_failed/);
    assert.equal(await cards.getByText(/host_binding_lookup_failed/).count(), 1);
    assert.match(await cards.innerText(), /no_template_rule_matched/);
    let confirmation;
    page.once('dialog', dialog => { confirmation = dialog.message(); return dialog.dismiss(); });
    await action('retry').click();
    assert.match(confirmation, /КЕ с ошибками \(1\).*все профили/);
    assert.deepEqual(writes, []);

    await page.context().addCookies([{ name: 'c2m_lang', value: 'en', url: page.url() }]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#dependencyJournalLink').click();
    await page.locator('[data-operation-id]').click();
    await cards.getByText(/Partial failure/).waitFor();
    assert.match(await cards.innerText(), /Could not read the Zabbix host binding/);
    operation.retryBlockedReason = 'class_disabled';
    await page.locator('#dependencyRefreshJournal').click();
    await page.locator('#dependencyOperations').getByText(/related class is not enabled/i).waitFor();
    assert.equal(await action('retry').count(), 0);
    assert.match(await cards.innerText(), /host_binding_lookup_failed/);
    delete operation.retryBlockedReason;
    card.partial = false;
    operation.partial = 0;
    await page.locator('#dependencyRefreshJournal').click();
    await cards.getByText(/Partial failure/).waitFor({ state: 'hidden' });
    await cards.getByText(/host_binding_lookup_failed/).waitFor();
    assert.doesNotMatch(await cards.innerText(), /Partial failure/);
    page.once('dialog', dialog => { confirmation = dialog.message(); return dialog.accept(); });
    await action('retry').click();
    await cards.getByText(/Manual retry/).waitFor();
    assert.match(await cards.innerText(), /Manual retries: 1/);
    assert.doesNotMatch(await cards.innerText(), /host_binding_lookup_failed/);
    assert.match(confirmation, /failed CIs \(1\).*All profiles/);
    assert.deepEqual(writes, [{ path: '/operations/abc-123/retry', method: 'POST', body: {}, csrf: 'browser-test' }]);
    assert.equal(await action('retry').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('dependency PAM errors are localized without displaying upstream messages', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const status = dependencyFixture();
    Object.assign(status.index, { state: 'error', error: 'pam_unavailable', partial: 2 });
    const { page, errors } = await openDependencyPage(browser, 'admin', status);
    const dashboard = page.locator('#dependencyDashboard');
    assert.match(await dashboard.innerText(), /PAM недоступен.*pam_unavailable/);
    assert.match(await dashboard.innerText(), /частично применёнными профилями: 2/);
    status.index.error = 'pam_config_invalid';
    await page.locator('#refreshDashboard').click();
    await dashboard.getByText(/Некорректная конфигурация PAM.*pam_config_invalid/).waitFor();
    await page.context().addCookies([{ name: 'c2m_lang', value: 'en', url: page.url() }]);
    await page.reload({ waitUntil: 'networkidle' });
    assert.match(await dashboard.innerText(), /Invalid PAM configuration/);
    await page.route('**/api/dependencies/status', route => route.fulfill({
      status: 503, json: { error: 'pam_unavailable', message: 'test-private-detail' }
    }), { times: 1 });
    await page.locator('#refreshDashboard').click();
    await dashboard.getByText(/PAM is unavailable/).waitFor();
    assert.doesNotMatch(await dashboard.innerText(), /test-private-detail/);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('dependency service offline and unconfigured: no edits or accidental cleanup, recovery on refresh', async () => {
  const browser = await chromium.launch({ executablePath: chromeExecutable, args: ['--no-sandbox'] });
  try {
    const status = { available: false, index: { state: 'disabled' } };
    const { page, writes, reads, errors } = await openDependencyPage(browser, 'admin', status);
    await assertVisible(page, '#dependencyState[data-state="unconfigured"]');
    assert.equal(await page.locator('#dependencyDashboard [data-dep-command="sync"]').isDisabled(), true);
    status.unreachable = true;
    await page.locator('[data-view="dependencies"]').click();
    await page.locator('#dependencies .is-warning').waitFor();
    assert.ok(!reads.some(path => path.startsWith('/operations')));
    await page.locator('[data-view="general"]').click();
    await page.locator('#mappingRenameHosts:enabled').waitFor();
    assert.equal(await page.locator('#dependencyEnabled').isDisabled(), true);
    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#dependencyPlanTab').click();
    await page.locator('#dependencyPlan .is-warning').waitFor();
    assert.equal(await page.locator('#dependencyApply').isVisible(), false);
    Object.assign(status, dependencyFixture(), { unreachable: false, candidates: [] });
    await page.locator('[data-view="dashboard"]').click();
    await page.locator('#dependencyState[data-state="disabled"]').waitFor();
    await assertVisible(page, '#dependencyState[data-state="disabled"]');
    await page.locator('#dependencyDashboard [data-dep-command="sync"]:enabled').waitFor();
    await page.locator('[data-view="webhooks"]').click();
    await page.locator('#dependencyCandidatesTab').click();
    await page.locator('#dependencyCandidates[aria-busy="false"] #dependencyClasses .dep-empty').waitFor();
    assert.equal(await page.locator('#dependencyCandidates [data-dep-command="sync"]').isEnabled(), true);
    assert.match(await page.locator('[data-i18n="mapping.referenceWarning"]').textContent(), /По умолчанию/);
    await page.context().addCookies([{ name: 'c2m_lang', value: 'en', url: page.url() }]);
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#dependencyDecisionsLink').click();
    await page.locator('#dependencyCandidates[aria-busy="false"] #dependencyClasses .dep-empty').waitFor();
    assert.match(await page.locator('[data-i18n="mapping.referenceWarning"]').textContent(), /By default/);
    assert.match(await page.locator('[data-i18n="help.dependencies.1"]').textContent(), /off by default/);
    assert.match(await page.locator('#dependencyClasses').textContent(), /No related classes/);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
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
              ? { source: 'active', rulesVersion: rules.rulesVersion, revision: 'a'.repeat(64), publishEnabled: options.publishEnabled ?? true, content: rules }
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

async function checkHostNameEditor(page) {
  const help = page.locator('#mappingHostNamingHelp');
  const guide = page.locator('#hostNamingGuide');
  await help.click();
  await assertVisible(page, '#hostNamingGuide');
  await guide.evaluate(node => { node.scrollTop = node.scrollHeight; });
  const closeButton = guide.getByRole('button');
  assert.ok((await closeButton.boundingBox()).y >= (await guide.boundingBox()).y);
  const examples = await guide.locator('tbody tr').evaluateAll(rows => rows.map(row => [
    row.cells[0].firstChild.textContent, !!row.querySelector('small'), row.cells[1].textContent
  ]));
  assert.equal(examples.length, 7);
  for (const [pattern, empty, expected] of examples) {
    const values = { Code: 'R4B0354997', brlCIName: empty ? '' : 'pc-001' };
    assert.equal(renderHostNamePattern(pattern, name => values[name]), expected);
  }
  await closeButton.click();
  assert.equal(await guide.isVisible(), false);
  await help.click();
  await page.keyboard.press('Escape');
  assert.equal(await guide.isVisible(), false);
  const host = page.locator('#mappingHostNamingHost');
  await page.locator('#mappingProfileClass').selectOption('Server');
  await host.fill('srv-${.ru-${Code}');
  await host.press('Home');
  for (let i = 0; i < 6; i++) await host.press('ArrowRight');
  const options = page.locator('#hostNameOptions');
  assert.deepEqual(await options.locator('[role="option"]').allTextContents(), ['Code', 'rackСтойка']);
  await host.press('Escape');
  assert.equal(await options.isVisible(), false);
  await host.press('ArrowDown');
  await host.press('ArrowDown');
  await host.press('Enter');
  assert.equal(await host.inputValue(), 'srv-${rack}.ru-${Code}');
  await host.fill('${сто');
  await options.locator('[data-name="rack"]').click();
  assert.equal(await host.inputValue(), '${rack}');
}

function browserTestCmdbuildCatalog() {
  return {
    classes: [{ name: 'ARM', description: 'ARM', active: true }],
    attributes: [{
      className: 'ARM',
      items: [
        { name: 'aRMCritical', description: 'Критичность', type: 'lookup', active: true, readable: true },
        { name: 'Network', description: 'Подсеть', type: 'string' }
      ]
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

async function navigationOrder(page, group) {
  return page.locator(`.nav-section:has([data-i18n="nav.group.${group}"]) .nav-item[data-view]`)
    .evaluateAll(items => items.map(item => item.dataset.view));
}

async function assertVisible(page, selector) {
  const box = await page.locator(selector).boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, `${selector} must be visibly usable.`);
}

async function assertRuleLayout(page, action) {
  const tree = page.locator('#mappingRuleTree');
  assert.equal(await tree.count(), 1);
  assert.equal(await tree.locator('input[type=checkbox]').count() > 0, action === 'delete');
  assert.equal(await page.locator('#mappingDeleteSelected').isVisible(), action === 'delete');
  const original = page.viewportSize();
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const box = selector => page.locator(selector).boundingBox();
    const actionBox = await box('#mappingEditAction');
    const profile = await box('#mappingRuleProfile');
    assert.equal(actionBox.width, profile.width);
    assert.equal(actionBox.y === profile.y, width !== 390);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${action} at ${width}px`);
    if (action === 'delete') {
      const list = await box('#mappingDeleteRules');
      assert.ok((await box('#mappingDeleteView')).y < list.y);
      assert.ok((await box('#mappingDeleteSelected')).y >= list.y + list.height);
    } else {
      const fullWidth = (await box('.mapping-editor-toolbar')).width;
      assert.equal((await box('#mappingConditionEditor')).width, fullWidth);
      if (action === 'modify') assert.equal((await box('#mappingModifyRule')).width, fullWidth);
      for (const [a, b] of [['#mappingEditTargetType', '#mappingEditZabbixObject'], ['#mappingEditRuleName', '#mappingEditPriority']]) {
        assert.equal((await box(a)).y === (await box(b)).y, width !== 390);
      }
    }
  }
  await page.setViewportSize(original);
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

test('manual CMDBuild operations: isolate filters, preview selected cards, confirm and restrict editor',async t=>{
  const directory=await testDirectory('.manual-');
  const port=await reservePort();
  const path=join(directory,'rules.json');
  const rules=JSON.parse(await readFile(join(repositoryRoot,'rules/cmdbuild-to-zabbix-host-create.production-empty.json')));
  rules.eventRoutingRules.find(r=>r.eventType==='update').publish=true;
  rules.source.entityClasses=['ARM'];
  rules.hostLifecycle={onNoMatch:'disable'};
  rules.hostProfiles=[{name:'main',when:{expression:{field:'className',operator:'equals',value:'ARM'}}}];
  await writeFile(path,JSON.stringify(rules));
  const server=startServer(port,directory,path);
  t.after(async()=>{server.kill('SIGTERM');await onceExit(server);await rm(directory,{recursive:true,force:true});});
  await waitForReady(port,server);
  const browser=await chromium.launch({headless:true,executablePath:chromeExecutable,args:['--no-sandbox']});
  t.after(()=>browser.close());
  for (const role of ['admin','editor']) {
    const page=await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors=[],writes=[];
    page.on('pageerror',e=>errors.push(e.message));
    const catalog=browserTestCmdbuildCatalog();
    await mockApi(page,rules,catalog,browserTestZabbixCatalog(),{role});
    let selected=true,firstPage=true;
    await page.route('**/api/dependencies/manual/**',route=>{
      const request=route.request(),url=new URL(request.url());
      if (request.method()==='GET') return route.fulfill({json:{items:[],total:0,error:'kafka_connect_failed'}});
      const body=request.postDataJSON();
      const cmd=url.pathname.split('/').at(-1);
      writes.push({cmd,body});
      if (cmd==='select') selected=body.selected;
      if (cmd==='search' && !firstPage) return route.fulfill({status:503,json:{error:'dependencies_unavailable'}});
      if (cmd==='page' && firstPage) {
        firstPage=false;
        return route.fulfill({json:{status:'scanning',scanned:1}});
      }
      if (cmd==='page') return route.fulfill({json:{status:'ready',selection:1,matched:2,selected:selected?2:1,
        items:['1','2'].map(id=>({id,code:'ARM-'+id,values:{Network:'192.0.2.9'},selected:id==='1'||selected}))}});
      return route.fulfill({json:{id:'job'}});
    });
    await page.goto('http://127.0.0.1:'+port,{waitUntil:'networkidle'});
    await page.click('[data-view=cmdbuild]');
    await page.locator('#manualJobs').getByText('Нет записей').waitFor();
    assert.equal(await page.locator('#cmdbuildLookupBulkForm').count(),0);
    await page.locator('#manualHistoryStatus').getByText(/Нет подключения к Kafka/).waitFor();
    assert.equal(await page.isVisible('#manualSearch'),role==='admin');
    if (role!=='admin') continue;
    await page.click('[data-view=mapping]');
    await page.click('[data-view=cmdbuild]');
    catalog.attributes[0].items.push({name:'NewField',type:'string'});
    await page.route('**/api/cmdbuild/catalog/sync',route=>route.fulfill({json:{status:'succeeded'}}));
    await page.click('#syncCmdbuild');
    await page.locator('#cmdbAttributes').getByText('3',{exact:true}).waitFor({state:'attached'});
    await page.selectOption('#manualClass','ARM');
    await page.selectOption('#manualConditions [data-condition-property=operator]','ipv4In');
    assert.equal(await page.locator('#manualConditions [data-condition-property=field] option[value="NewField"]').count(),1);
    await page.selectOption('#manualConditions [data-condition-property=field]','Network');
    await page.fill('#manualConditions input','192.0.2.0/24');
    await page.click('#manualFind');
    await page.locator('#manualStatus').getByText(/Проверено: 1/).waitFor();
    assert.ok(await page.isDisabled('#manualFind'));
    assert.equal(writes[0].body.expectedRevision,'a'.repeat(64));
    await page.getByRole('checkbox',{name:'ARM-2'}).uncheck();
    await page.locator('#manualStatus').getByText(/Выбрано: 1/).waitFor();
    assert.deepEqual(writes[0].body.fields,{Network:'ARM.Network'});
    assert.equal(writes[0].body.expression.value,'192.0.2.0/24');
    assert.equal(writes[0].body.onlyEmptyMainHostId,true);
    await page.click('#manualFind');
    await page.locator('#manualStatus').getByText(/Сервис пересчёта недоступен/).waitFor();
    assert.equal(await page.getByRole('checkbox',{name:'ARM-2'}).isChecked(),false);
    for (const width of [1366,390]) {
      await page.setViewportSize({width,height:850});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    }
    page.once('dialog',d=>{assert.match(d.message(),/отключение мониторинга/);return d.dismiss();});
    await page.getByText('Запустить пересчёт',{exact:true}).click();
    assert.ok(writes.every(w=>w.cmd!=='start'));
    page.once('dialog',d=>d.accept());
    await page.getByText('Запустить пересчёт',{exact:true}).click();
    await page.locator('#manualStatus').getByText(/Задание создано/).waitFor();
    assert.equal(writes.at(-1).body.count,1);
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
