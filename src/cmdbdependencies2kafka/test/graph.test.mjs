import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createGraph } from '../graph.mjs';
import { Store } from '../store.mjs';

const baseUrl = 'https://cmdb.example.invalid/cmdbuild/services/rest/v4';
const config = { baseUrl, username: 'reader', password: 'private-password', timeoutMs: 2000, maxDepth: 4 };
const when = (...items) => ({ expression: { operator: 'all', items } });
const equals = (field, value) => ({ field, operator: 'equals', value });
const ref = (name, targetClass) => ({ name, type: 'reference', targetClass });
const field = (source, cmdbPath) => ({ source, cmdbPath, resolve: { mode: 'cmdbPath' } });
const settings = { excludedFields: [], concurrency: 2 };

function rulesFor(fields, names) {
  return {
    source: { entityClasses: ['Server'], fields },
    hostProfiles: [{ name: 'main', when: when(equals('className', 'Server')) }],
    templateSelectionRules: [{
      when: when(equals('hostProfile', 'main'), ...names.map(field => ({ operator: 'exists', field }))),
      templates: [{ templateid: '15' }]
    }]
  };
}

function mockCmdb(t, { attributes, cards = {}, relations = {}, extra = {}, size = 100, latency = 0 }) {
  const calls = [];
  const active = { count: 0, peak: 0 };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    const path = decodeURIComponent(pathname.slice(new URL(baseUrl).pathname.length));
    const start = Number(searchParams.get('start'));
    const limit = Number(searchParams.get('limit'));
    calls.push({ path, start, limit, options, url });
    active.peak = Math.max(active.peak, ++active.count);
    try {
      if (latency) await delay(latency);
      const [, , name, kind, id, sub] = path.split('/');
      let data;
      if (path in extra) data = extra[path];
      else if (path === '/classes') data = Object.keys(attributes).map(name => ({ name, active: true }));
      else if (kind === 'attributes') data = attributes[name];
      else if (kind === 'cards' && sub === 'relations') data = relations[name + ':' + id] ?? [];
      else if (kind === 'cards' && id) data = cards[name]?.find(item => String(item._id) === id);
      else if (kind === 'cards') data = cards[name];
      if (data instanceof Response) return data;
      if (data === undefined) return Response.json({ message: 'private-upstream' }, { status: 404 });
      if (!Array.isArray(data)) return Response.json({ success: true, data });
      return Response.json({ success: true, data: data.slice(start, start + Math.min(size, limit)),
        meta: { total: data.length } });
    } finally {
      active.count--;
    }
  });
  return { calls, active };
}

test('catalog and active profiles scope naming, RHS alternatives, nested interfaces, defaults and T4', async t => {
  const attributes = {
    Server: [ref('Building', 'Office'), ref('Primary', 'Address'), ref('Backup', 'Address'),
      ref('Gateway', 'Router'), ref('Org', 'Team'), ref('TagRef', 'Tag'), ref('Unused', 'Unused')],
    Storage: [ref('Org', 'Team')], Office: [], Address: [], Router: [], Team: [], Tag: [],
    Unused: [], LinkClass: [], DisabledRoot: []
  };
  const { calls } = mockCmdb(t, { attributes });
  const rules = rulesFor({
    office: field('Building', 'Server.Building.Code'), primary: field('Primary', 'Primary.Name'),
    backup: field('Backup', 'Server.Backup.Name'), gateway: field('Gateway', 'Server.Gateway.Ip'),
    tagSource: field('TagRef', 'Server.TagRef.Label'), team: field('Org', 'Server.Org.Code'),
    storageTeam: field('Org', 'Storage.Org.Code'), unreferenced: field('Unused', 'Server.Unused.Code'),
    disabledOnly: field('Unused', 'Server.Unused.Name'), otherProfile: field('Unused', 'Server.Unused.Description')
  }, []);
  rules.source.entityClasses.push('Storage', 'DisabledRoot', 'LinkClass');
  rules.hostProfiles[0].hostNaming = { host: '${office|Code}', name: '${primary|backup}' };
  rules.hostProfiles[0].interfaces = [{ valueField: 'gateway' }, { enabled: false, valueField: 'disabledOnly' }];
  rules.hostProfiles.push({ name: 'other', when: when(equals('className', 'Storage')) },
    { name: 'disabled', enabled: false, when: when(equals('className', 'DisabledRoot')) },
    { name: 'binding', when: when(equals('className', 'LinkClass')) });
  rules.templateSelectionRules.push(
    { when: when(equals('hostProfile', 'other'), equals('otherProfile', 'x'), equals('storageTeam', 'y')) },
    { enabled: false, when: when(equals('hostProfile', 'main'), equals('disabledOnly', 'x')) });
  rules.defaults = { tags: [{ tag: 'site', valueTemplate: '<#= Model.Field("tagSource") #>' }] };
  rules.t4Templates = { make: ['<#= Model.Source("team") #>'], unused: ['<#= Model.Source("unreferenced") #>'] };
  rules.eventRoutingRules = [{ templateName: 'make', publish: true }, { templateName: 'unused', publish: false }];
  const graph = createGraph({ ...config, bindingClass: 'LinkClass' });
  const plan = await graph.discover(rules);
  assert.deepEqual(plan.roots, ['Server', 'Storage']);
  assert.deepEqual(plan.candidates, [
    { className: 'Address', paths: ['Server.Backup.Name', 'Server.Primary.Name'], roots: ['Server'] },
    { className: 'Office', paths: ['Server.Building.Code'], roots: ['Server'] },
    { className: 'Router', paths: ['Server.Gateway.Ip'], roots: ['Server'] },
    { className: 'Tag', paths: ['Server.TagRef.Label'], roots: ['Server'] },
    { className: 'Team', paths: ['Server.Org.Code', 'Storage.Org.Code'], roots: ['Server', 'Storage'] }
  ]);
  assert.ok(!calls.some(call => call.path.includes('Unused') || call.path.includes('/cards')));
  assert.ok(!JSON.stringify(plan).includes('private-password'));
});

test('approval fingerprint includes a related field excluded from the automatic index',async t=>{
  const cards={Server:[{_id:1,OwnerRef:2}],Owner:[{_id:2,Level:'low'}]};
  mockCmdb(t,{attributes:{Server:[ref('OwnerRef','Owner')],Owner:[{name:'Level',type:'string'}]},cards});
  const graph=createGraph(config);
  const rules=rulesFor({level:field('OwnerRef','Server.OwnerRef.Level')},['level']);
  const plan=await graph.discover(rules,{className:'Server',fields:{},approval:true});
  const read=()=>graph.project(plan,'Server','1',{...settings,excludedFields:['Level']});
  const before=await read();
  cards.Owner[0].Level='high';
  const after=await read();
  assert.deepEqual(after.payload,before.payload);
  assert.notEqual(after.hash,before.hash);
});

test('active Regex and RegexReplace inputs reach edges; pattern, replacement and disabled rules do not', async t => {
  const attributes = { Server: [ref('Office', 'Site'), ref('Service', 'App'), ref('Other', 'Unused')],
    Site: [{ name: 'Label' }], App: [{ name: 'Name' }], Unused: [] };
  const cards = { Server: [{ _id: 1, Office: 2, Service: 3 }], Site: [{ _id: 2, Label: 'A' }],
    App: [{ _id: 3, Name: 'B' }] };
  mockCmdb(t, { attributes, cards });
  const rules = rulesFor({
    site: field('Office', 'Server.Office.Label'), app: field('Service', 'Server.Service.Name'),
    unused: field('Other', 'Server.Other.Code')
  }, []);
  rules.groupSelectionRules = [
    { nameTemplate: '<#= Model.Regex( "sItE", "unused", "$1") #>' },
    { enabled: false, nameTemplate: '<#= Model.Regex("unused", ".*") #>' }
  ];
  rules.eventRoutingRules = [{ templateName: 'update', fallbackTemplateName: 'fallback' }];
  rules.t4Templates = { fallback: ["<#= Model.RegexReplace(", "'app', '(x,y)', 'unused') #>"] };
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  assert.deepEqual(plan.candidates.map(c => c.className), ['App', 'Site']);
  const before = await graph.project(plan, 'Server', 1);
  assert.deepEqual(before.payload, { id: '1', className: 'Server', Office: '2', Service: '3' });
  cards.Site[0].Label = 'C';
  const [after] = await Array.fromAsync(graph.scan(plan));
  assert.notEqual(before.hash, after.hash);
  assert.deepEqual(before.edges[0], after.edges[0]);
  assert.notEqual(before.edges[1].hash, after.edges[1].hash);
});

test('resolver aliases work in both directions, sourceField, conditions, naming and exclusions', async t => {
  const attributes = { Server: [ref('Primary', 'Ip'), ref('Dns', 'Name'), ref('OS', 'System')],
    Ip: [{ name: 'Address' }], Name: [{ name: 'Label' }], System: [{ name: 'Name' }] };
  const cards = { Server: [{ _id: 1, Primary: 2, Dns: 3, OS: 4 }], Ip: [{ _id: 2, Address: '192.0.2.3' }],
    Name: [{ _id: 3, Label: 'a' }], System: [{ _id: 4, Name: 'b' }] };
  mockCmdb(t, { attributes, cards });
  const graph = createGraph(config);
  for (const [key, alias] of [['ipAddress', 'ip_address'], ['ip_address', 'ipAddress']]) {
    const rules = rulesFor({
      [key]: field('ip_address', 'Server.Primary.Address'), dnsName: field('Dns', 'Server.Dns.Label'),
      os: field('OS', 'Server.OS.Name'), interfaceIpAddress: { source: 'Primary' },
      profileIpAddress: { ...field('Missing', 'Server.Primary.Address'),
        resolve: { mode: 'cmdbPath', sourceField: 'interface_ip' } }
    }, [alias, 'profile_ip']);
    rules.hostProfiles[0].valueField = 'profile';
    rules.hostProfiles[0].hostNaming = { host: '${fqdn|Code}' };
    rules.hostProfiles[0].when = when(equals('class', 'Server'), equals('code', '${operating_system}'));
    const plan = await graph.discover(rules);
    assert.deepEqual(plan.candidates.map(c => c.className), ['Ip', 'Name', 'System']);
    const before = await graph.project(plan, 'Server', 1, { excludedFields: [alias, 'profile_ip'] });
    assert.equal(before.payload.ip_address, '2');
    assert.equal(before.payload.Primary, '2');
    assert.equal(before.edges.length, 3);
    cards.Ip[0].Address += '1';
    assert.equal((await graph.project(plan, 'Server', 1, { excludedFields: [alias, 'profile_ip'] })).hash, before.hash);
  }
});

test('sourceField reads an earlier resolved reference, not its raw payload ID', async t => {
  const attributes = { Server: [ref('Asset', 'Asset'), ref('Site', 'Site')],
    Asset: [{ name: 'SiteId' }], Site: [{ name: 'Name' }] };
  const cards = { Server: [{ _id: 1, Asset: 10, Site: 45 }], Asset: [{ _id: 10, SiteId: 42 }],
    Site: [{ _id: 42, Name: 'A' }, { _id: 43, Name: 'B' }] };
  const { calls } = mockCmdb(t, { attributes, cards });
  const rules = rulesFor({
    pointer: field('Asset', 'Server.Asset.SiteId'),
    label: { ...field('Site', 'Server.Site.Name'), resolve: { mode: 'cmdbPath', sourceField: 'POINTER' } }
  }, ['label']);
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  const [before] = await Array.fromAsync(graph.scan(plan, settings));
  assert.deepEqual(before.payload, { id: '1', className: 'Server', Asset: '10', Site: '45' });
  assert.deepEqual(before.edges.map(e => [e.className, e.id]), [['Asset', '10'], ['Site', '42']]);
  const excluded = await graph.project(plan, 'Server', 1, { excludedFields: ['pointer'] });
  assert.deepEqual(excluded.edges[1], before.edges[1]);
  cards.Site[0].Name = 'changed';
  const [after] = await Array.fromAsync(graph.projectMany(plan, [{ c: 'Server', id: 1 }], settings));
  assert.deepEqual(after.edges[0], before.edges[0]);
  assert.notEqual(after.edges[1].hash, before.edges[1].hash);
  cards.Asset[0].SiteId = 43;
  assert.equal((await graph.project(plan, 'Server', 1)).edges[1].id, '43');
  assert.ok(!calls.some(c => /Site\/cards\/(10|45)$/.test(c.path)));
});

test('sourceField alone does not resolve a raw intermediate field or expand its unused paths', async t => {
  const attributes = { Server: [ref('Asset', 'Asset'), { name: 'Pointer' }, ref('Site', 'Site')],
    Asset: [{ name: 'SiteId' }], Site: [{ name: 'Name' }] };
  const cards = { Server: [{ _id: 1, Asset: 10, Pointer: 42, Site: 45 }], Asset: [{ _id: 10, SiteId: 43 }],
    Site: [{ _id: 42, Name: 'A' }, { _id: 43, Name: 'B' }] };
  const { calls } = mockCmdb(t, { attributes, cards });
  const rules = rulesFor({
    alternate: field('Asset', 'Server.Asset.SiteId'),
    pointer: { source: 'Pointer', resolve: { sourceField: 'alternate' } },
    label: { ...field('Site', 'Server.Site.Name'), resolve: { sourceField: 'pointer' } }
  }, ['label']);
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  const projection = await graph.project(plan, 'Server', 1);
  assert.deepEqual(projection.edges.map(e => [e.className, e.id]), [['Site', '42']]);
  assert.deepEqual(plan.candidates.map(c => c.className), ['Site']);
  assert.equal(projection.payload.Pointer, '42');
  assert.ok(!calls.some(c => c.path.includes('/Asset/cards/')));

  // An explicit mode passes ShouldResolve, even when the mode returns its input unchanged.
  rules.source.fields.pointer.resolve.mode = 'none';
  const resolved = await graph.project(await graph.discover(rules), 'Server', 1);
  assert.deepEqual(resolved.edges.map(e => [e.className, e.id]), [['Asset', '10'], ['Site', '43']]);
});

test('terminal reference exclusions suppress hashes without redirecting the next sourceField', async t => {
  const attributes = { Server: [ref('Asset', 'Asset'), ref('Site', 'Site')],
    Asset: [{ name: 'Code' }, { name: 'Description' }], Site: [{ name: 'Name' }] };
  const asset = { _id: 10, Code: '42', Description: '43' };
  const cards = { Server: [{ _id: 1, Asset: 10, Site: 45 }], Asset: [asset],
    Site: [10, 42, 43, 44].map(_id => ({ _id, Name: 'site' + _id })) };
  mockCmdb(t, { attributes, cards });
  const graph = createGraph(config);
  const plan = await graph.discover(rulesFor({
    pointer: field('Asset', 'Server.Asset'),
    label: { ...field('Site', 'Server.Site.Name'), resolve: { sourceField: 'pointer' } }
  }, ['label']));
  const project = excludedFields => graph.project(plan, 'Server', 1, { excludedFields });
  const before = await project(['Code']);
  assert.deepEqual(before.edges.map(e => [e.className, e.id]), [['Asset', '10'], ['Site', '42']]);
  asset.Description = '44';
  assert.deepEqual(await project(['Code']), before);
  asset.Code = '43';
  const after = await project(['Code']);
  assert.deepEqual(after.edges[0], before.edges[0]);
  assert.equal(after.edges[1].id, '43');
  asset.Code = null;
  assert.equal((await project(['Description'])).edges[1].id, '44');
  asset.Description = null;
  assert.equal((await project(['Code', 'Description'])).edges[1].id, '10');
});

test('mutual sourceFields resolve once in declaration order, with raw forward references', async t => {
  const attributes = { Server: [ref('Asset', 'Asset'), ref('Site', 'Site')],
    Asset: [{ name: 'SiteId' }], Site: [{ name: 'Name' }] };
  const cards = { Server: [{ _id: 1, Asset: 8, Site: 10 }], Asset: [{ _id: 10, SiteId: 42 }],
    Site: [{ _id: 42, Name: 'A' }] };
  const { calls } = mockCmdb(t, { attributes, cards });
  const rules = rulesFor({
    pointer: { ...field('Asset', 'Server.Asset.SiteId'), resolve: { mode: 'cmdbPath', sourceField: 'label' } },
    label: { ...field('Site', 'Server.Site.Name'), resolve: { mode: 'cmdbPath', sourceField: 'pointer' } }
  }, ['label']);
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  const result = await graph.project(plan, 'Server', 1, { concurrency: 1 });
  assert.deepEqual(result.edges.map(e => [e.className, e.id]), [['Asset', '10'], ['Site', '42']]);
  assert.equal(calls.filter(c => c.path.includes('/cards/')).length, 3);
});

test('sourceField follows a domain first value and falls back to its own input for an empty domain', async t => {
  const attributes = { Server: [ref('Site', 'Site')], Asset: [{ name: 'SiteId' }], Site: [{ name: 'Name' }] };
  const cards = { Server: [{ _id: 1, Site: 44 }], Asset: [{ _id: 10, SiteId: 42 }, { _id: 11, SiteId: 43 }],
    Site: [42, 43, 44].map(_id => ({ _id, Name: 'site' + _id })) };
  const relations = { 'Server:1': [10, 11].map(dstId => ({ srcType: 'Server', srcId: 1, dstType: 'Asset', dstId })) };
  mockCmdb(t, { attributes, cards, relations });
  const rules = rulesFor({
    pointer: { ...field('id', 'Server.{domain:Asset}.SiteId'), resolve: { mode: 'cmdbPath', collectionMode: 'first' } },
    label: { ...field('Site', 'Server.Site.Name'), resolve: { mode: 'cmdbPath', sourceField: 'pointer' } }
  }, ['label']);
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  const site = async () => (await graph.project(plan, 'Server', 1)).edges.find(e => e.className === 'Site')?.id;
  assert.equal(await site(), '42');
  const excluded = await graph.project(plan, 'Server', 1, { excludedFields: ['SiteId'] });
  assert.equal(excluded.edges.find(e => e.className === 'Site')?.id, '42');
  relations['Server:1'].reverse();
  assert.equal(await site(), '43');
  relations['Server:1'] = [];
  assert.equal(await site(), '44');
});

test('condition RHS and nested references reach all root cards; refresh changes only significant hashes', async t => {
  const attributes = {
    Server: [ref('Site', { name: 'Site' }), { name: 'PrimaryIp' }, { name: 'WriterId' }],
    Site: [ref('Owner', 'Owner')], Owner: [{ name: 'Network' }, { name: 'Alias' }]
  };
  const cards = {
    Server: Array.from({ length: 5 }, (_, i) => ({
      _id: i + 1, Code: 'node' + i, Site: { _id: 9, description: 'do not send' },
      PrimaryIp: '192.0.2.7', WriterId: '123', Password: crypto.randomUUID(), _modified: 1
    })),
    Site: [{ _id: 9, Owner: 8, Name: 'unrelated' }],
    Owner: [{ _id: 8, Network: '192.0.2.0/24', Alias: 'example', Password: crypto.randomUUID() }]
  };
  const { calls, active } = mockCmdb(t, { attributes, cards, size: 2, latency: 1 });
  const rules = rulesFor({
    ip: { source: 'ip_address', cmdbAttribute: 'PrimaryIp' },
    network: field('site_id', 'Server.Site.Owner.Network'),
    fallback: field('site_id', 'Server.Site.Owner.Alias'),
    zabbixHostId: { source: 'zabbix_hostid', cmdbAttribute: 'WriterId' }
  }, []);
  rules.templateSelectionRules[0].when = when(equals('hostProfile', 'main'), {
    operator: 'not', items: [{ operator: 'ipv4In', field: 'ip', value: '${network|fallback}' }]
  });
  const graph = createGraph({ ...config, mainHostIdAttribute: 'WriterId' });
  const plan = await graph.discover(rules);
  assert.deepEqual(plan.candidates.map(x => x.className), ['Owner', 'Site']);
  const projections = await Array.fromAsync(graph.scan(plan, settings));
  assert.deepEqual(projections.map(x => x.id), ['1', '2', '3', '4', '5']);
  assert.deepEqual(calls.filter(call => call.path === '/classes/Server/cards').map(c => c.start), [0, 2, 4]);
  assert.equal(calls.filter(call => call.path === '/classes/Site/cards/9').length, 3);
  assert.ok(active.peak <= settings.concurrency);
  const first = projections[0];
  assert.deepEqual(first.payload, { id: '1', className: 'Server', code: 'node0', ip_address: '192.0.2.7',
    site_id: '9', WriterId: '123', zabbix_hostid: '123' });
  assert.deepEqual(first.edges.map(e => [e.className, e.id, e.path]), [
    ['Owner', '8', 'Server.Site.Owner.Alias'], ['Owner', '8', 'Server.Site.Owner.Network'],
    ['Site', '9', 'Server.Site.Owner.Alias'], ['Site', '9', 'Server.Site.Owner.Network']
  ]);
  for (const item of [first, ...first.edges]) assert.match(item.hash, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(first), /example|192\.0\.2\.0|unrelated|do not send/);
  for (const card of [...cards.Server, ...cards.Owner]) assert.ok(!JSON.stringify(first).includes(card.Password));
  const project = (excludedFields = []) => graph.project(plan, 'Server', 1, { ...settings, excludedFields });
  cards.Server[0].WriterId = '456';
  cards.Server[0]._modified++;
  cards.Site[0].Name = 'changed';
  cards.Owner[0].Password = crypto.randomUUID();
  const unchanged = await project();
  assert.equal(unchanged.hash, first.hash);
  assert.equal(unchanged.payload.zabbix_hostid, '456');
  const excluded = await project(['network']);
  cards.Owner[0].Network = '198.51.100.0/24';
  const changed = await project();
  assert.notEqual(changed.hash, first.hash);
  assert.deepEqual(changed.edges.filter((e, i) => e.hash !== first.edges[i].hash)
    .map(e => [e.className, e.path]), [['Owner', 'Server.Site.Owner.Network']]);
  assert.equal((await project(['network'])).hash, excluded.hash);
  assert.equal(await graph.project(plan, 'Server', 'missing', settings), null);
  assert.ok(calls.every(c => c.options.method === 'GET' && c.options.redirect === 'manual'
    && c.options.headers.authorization === 'Basic ' + Buffer.from('reader:private-password').toString('base64')));
});

test('both domain directions, intermediate references, duplicate edges, paging and lookup updates', async t => {
  const path = 'Server.{domain:Service}.Team.Level';
  const rules = rulesFor({
    viaDomain: field('__domainResolver', path), label: field('id', 'Server.{domain:Service}.Label')
  }, ['viaDomain', 'label']);
  const attributes = { Server: [], Service: [ref('Team', 'Team'), { name: 'Label' }],
    Team: [{ name: 'Level', type: 'lookup', lookupType: 'Levels' }] };
  const cards = { Server: [{ _id: 1, Code: 'a' }], Service: [
    { _id: 2, Team: 7, Label: 'A' }, { _id: 3, Team: 7, Label: 'B' }
  ], Team: [{ _id: 7, Level: 12 }] };
  const relations = { 'Server:1': [
    { _sourceType: 'Server', _sourceId: 1, _destinationType: 'Service', _destinationId: 2 },
    { source: { _type: 'Service', _id: 3 }, destination: { _type: 'Server', _id: 1 } },
    { srcType: 'Server', srcId: 1, dstClass: 'Service', dstId: 2 },
    { _sourceType: 'Server', _sourceId: 99, _targetType: 'Service', _targetId: 98 }
  ] };
  const values = [{ _id: 11, code: 'basic' }, { _id: 12, code: 'premium' }];
  const { calls } = mockCmdb(t, { attributes, cards, relations, size: 1,
    extra: { '/lookup_types/Levels/values': values } });
  const graph = createGraph({ ...config, token: 'private-token' });
  const plan = await graph.discover(rules);
  const project = () => graph.project(plan, 'Server', 1, settings);
  const initial = await project();
  assert.deepEqual(initial.payload, { id: '1', className: 'Server', code: 'a', __domainResolver: '1' });
  assert.equal(initial.edges.length, 5);
  assert.deepEqual(initial.edges.filter(e => e.path === path).map(e => e.id), ['2', '3', '7']);
  assert.ok(!calls.some(c => c.path.endsWith('/98')));
  assert.ok(calls.every(c => c.options.headers.authorization === 'Bearer private-token' && !c.url.includes('private')));
  relations['Server:1'].reverse();
  assert.deepEqual(await project(), initial);
  values[1].code = 'revised';
  assert.notEqual((await project()).hash, initial.hash);
  relations['Server:1'] = [];
  assert.deepEqual((await project()).edges, []);
});

test('catalog-derived roots, domain metadata and cyclic paths stay bounded without self edges', async t => {
  const attributes = {
    Server: [ref('Parent', 'Server'), { name: 'Site', type: 'reference', domain: 'ServerToSite' }],
    Site: [ref('Host', 'Server')], NotServer: [], ZabbixHostBinding: []
  };
  const cards = {
    Server: [{ _id: 1, Code: 'abc', Parent: 1, Site: 2, Hostname: 'host' }],
    Site: [{ _id: 2, Host: 1 }]
  };
  const extra = { '/domains/ServerToSite': { source: { name: 'Site' }, destinationClass: 'Server' } };
  const { calls } = mockCmdb(t, { attributes, cards, extra });
  const rules = rulesFor({
    self: field('Parent', 'Server.Parent.Code'), back: field('Site', 'Server.Site.Host.Hostname')
  }, ['self', 'back']);
  delete rules.source.entityClasses;
  rules.hostProfiles[0].when = when({ operator: 'regex', field: 'className', pattern: '(?i)^server$' });
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  assert.deepEqual(plan.roots, ['Server']);
  assert.deepEqual(plan.cycles, ['Server -> Server', 'Server -> Site -> Server']);
  const result = await graph.project(plan, 'Server', 1);
  assert.deepEqual(result.edges.map(e => e.className), ['Site']);
  assert.equal(calls.filter(c => c.path.includes('/cards/')).length, 2);
  cards.Server[0].Hostname = 'new';
  assert.notEqual((await graph.project(plan, 'Server', 1)).hash, result.hash);
  await assert.rejects(createGraph({ ...config, maxDepth: 1 }).discover(rules), /cmdb_path_too_deep/);
});

test('scan bounds concurrent reads and shares references only inside the current page', async t => {
  const attributes = { Server: [ref('Site', 'Site')], Site: [{ name: 'Code' }] };
  const cards = {
    Server: [5, 6, 7, 5, 8, 9].map((Site, i) => ({ _id: i + 1, Site })),
    Site: [5, 6, 7, 8, 9].map(_id => ({ _id, Code: 'site-' + _id }))
  };
  const { calls, active } = mockCmdb(t, { attributes, cards, latency: 2 });
  const graph = createGraph(config);
  const plan = await graph.discover(rulesFor({ site: field('Site', 'Server.Site') }, ['site']));
  const first = await Array.fromAsync(graph.scan(plan, settings));
  assert.equal(active.peak, 2);
  assert.equal(calls.filter(c => c.path === '/classes/Site/cards/5').length, 1);
  assert.equal(first.length, 6);
  cards.Site[0].Code = 'new';
  const second = await Array.fromAsync(graph.scan(plan, settings));
  assert.deepEqual(second.filter((p, i) => p.hash !== first[i].hash).map(p => p.id), ['1', '4']);
  cards.Site.shift();
  assert.deepEqual((await graph.project(plan, 'Server', 1)).edges, []);
});

test('projectMany shares bounded reads across owners of different classes, skips 404 and refreshes per page', async t => {
  const attributes = { Server: [ref('Site', 'Site')], Storage: [ref('Site', 'Site')], Site: [{ name: 'Code' }] };
  const cards = { Server: [{ _id: 1, Site: 7 }], Storage: [{ _id: 2, Site: 7 }], Site: [{ _id: 7, Code: 'A' }] };
  const { calls, active } = mockCmdb(t, { attributes, cards, latency: 1 });
  const graph = createGraph(config);
  const rules = rulesFor({ site: field('Site', 'Site.Code') }, ['site']);
  rules.source.entityClasses.push('Storage');
  rules.hostProfiles[0].when = when({ operator: 'always' });
  const plan = await graph.discover(rules);
  const owners = [{ c: 'storage', id: 2 }, { c: 'Server', id: '1' }, { c: 'Server', id: 3 }];
  const batch = rows => Array.fromAsync(graph.projectMany(plan, rows, settings));
  const results = await batch([...owners, ...Array(98).fill(owners[1])]);
  assert.equal(results.length, 100);
  assert.deepEqual(results.slice(0, 2).map(p => [p.className, p.id]), [['Storage', '2'], ['Server', '1']]);
  assert.equal(active.peak, settings.concurrency);
  assert.equal(calls.filter(c => c.path === '/classes/Site/cards/7').length, 2);
  assert.equal(calls.filter(c => c.path === '/classes/Server/cards/1').length, 2);
  assert.ok(!calls.some(c => c.path.endsWith('/cards')));
  assert.deepEqual(results[0], await graph.project(plan, 'Storage', 2, settings));
  cards.Site[0].Code = 'B';
  const refreshed = await batch(owners);
  assert.notEqual(refreshed[0].hash, results[0].hash);
  assert.notEqual(refreshed[1].hash, results[1].hash);
  assert.deepEqual(await batch([]), []);
  await assert.rejects(batch([{ c: 'Site', id: 7 }]), /cmdb_unknown_root/);
});

test('nested domain paths fail discovery before any reference or relation traversal', async t => {
  const { calls } = mockCmdb(t, { attributes: { Server: [ref('App', 'Service')], Service: [], Owner: [] } });
  const graph = createGraph(config);
  for (const path of [
    'Server.{domain:Service}.{domain:Owner}.Department',
    'Server.App.{DOMAIN:Owner}.Department',
    '{domain:Service}.Parent.{domain:Owner}.Department',
    'App.{domain:Owner}'
  ]) {
    const rules = rulesFor({ department: field('id', path) }, ['department']);
    await assert.rejects(graph.discover(rules), { message: 'cmdb_nested_domain_unsupported' });
  }
  await assert.rejects(graph.discover(rulesFor({ invalid: field('id', 'Server.{domain: }.Name') }, ['invalid'])),
    { message: 'cmdb_invalid_domain_path' });
  await assert.rejects(graph.discover(rulesFor({ invalid: field('id', 'Server.{domain:LinkName}.Name') }, ['invalid'])),
    { message: 'cmdb_unresolved_target' });
  assert.ok(calls.every(c => ['/classes', '/classes/Server/attributes'].includes(c.path)));
});

test('lookup mode and exclusions preserve relationship changes for domain followed by a reference', async t => {
  const attributes = {
    Server: [{ name: 'State', type: 'lookup', lookupType: 'State' }],
    Service: [ref('Team', 'Owner')], Owner: [{ name: 'Department' }]
  };
  const cards = {
    Server: [{ _id: 1, State: 5, BeginDate: 'yesterday' }], Service: [{ _id: 2, Team: 3 }],
    Owner: [{ _id: 3, Department: 'A' }]
  };
  const relations = {
    'Server:1': [{ _sourceId: 1, _sourceType: 'Server', _targetType: 'Service', _targetId: 2 }]
  };
  const values = [{ _id: 5, code: 'active', description: 'Active' }];
  mockCmdb(t, { attributes, cards, relations, extra: { '/lookup_types/State/values': values } });
  const graph = createGraph({ ...config, maxDepth: 1 });
  const plan = await graph.discover(rulesFor({
    department: field('id', 'Server.{domain:Service}.Team.Department'),
    state: { source: 'State', type: 'lookup', resolve: { mode: 'lookup', valueMode: 'description' } },
    date: { source: 'BeginDate', required: true }
  }, ['state', 'department']));
  const current = () => graph.project(plan, 'Server', 1, { excludedFields: ['DEPARTMENT'] });
  const before = await current();
  assert.deepEqual(before.edges.map(e => e.className), ['Owner', 'Service']);
  cards.Server[0].BeginDate = 'today';
  cards.Owner[0].Department = 'B';
  values[0].code = 'not-used';
  assert.equal((await current()).hash, before.hash);
  values[0].description = 'Retired';
  assert.notEqual((await current()).hash, before.hash);
  cards.Service[0].Team = null;
  assert.deepEqual((await current()).edges.map(e => e.className), ['Service']);
});

test('only card 404 is absent; authorization failures, redirects, invalid bodies and incomplete pages fail closed', async t => {
  const rules = rulesFor({}, []);
  const extra = {};
  const { calls } = mockCmdb(t, { attributes: { Server: [] }, extra });
  const graph = createGraph({ ...config, token: 'private-token' });
  const plan = await graph.discover(rules);
  const path = '/classes/Server/cards/1';
  for (const [response, message] of [
    [new Response('private-body', { status: 302, headers: { location: 'https://elsewhere.invalid/' } }), 'cmdb_http_302'],
    [new Response('private-body', { status: 401 }), 'cmdb_http_401'],
    [new Response('private-body', { status: 403 }), 'cmdb_http_403'],
    [new Response('private-body', { status: 503 }), 'cmdb_http_503'],
    [new Response('private-body'), 'cmdb_invalid_response'],
    [Response.json({ success: false, message: 'private-body' }), 'cmdb_invalid_response'],
    [Response.json({ data: { _id: 99 } }), 'cmdb_unexpected_card_id']
  ]) {
    extra[path] = response;
    await assert.rejects(graph.project(plan, 'Server', 1), error => error.message === message && !error.cause);
  }
  assert.ok(calls.every(c => c.url.startsWith(baseUrl + '/') && c.options.redirect === 'manual'));
  extra['/classes/Server/cards'] = Response.json({ data: [], meta: { total: 4 } });
  await assert.rejects(Array.fromAsync(graph.scan(plan)), /cmdb_incomplete_page/);
  const count = calls.length;
  await assert.rejects(graph.project(plan, 'Server', '..'), /cmdb_invalid_resource/);
  await assert.rejects(createGraph({ baseUrl }).discover(rules), /cmdb_credentials_required/);
  await assert.rejects(createGraph({ ...config, baseUrl: 'https://user:private@invalid/' }).discover(rules), /cmdb_invalid_endpoint/);
  assert.equal(calls.length, count);
});

test('request timeout cancels fetch; transport errors never include credentials or upstream text', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (++calls === 1) await delay(200, null, { signal });
    throw new Error('private-password');
  });
  const graph = createGraph({ ...config, timeoutMs: 10 });
  await assert.rejects(graph.discover({}), { message: 'cmdb_timeout' });
  await assert.rejects(graph.discover({}), { message: 'cmdb_request_failed' });
});

test('identifier-only card lists are hydrated without rounding CMDBuild long ids; failed dependencies abort the scan', async t => {
  const rootId = '9007199254740993';
  const childId = '9007199254740995';
  const extra = {
    '/classes/Server/cards': new Response('{"data":[{"_id":9007199254740993}]}'),
    ['/classes/Server/cards/' + rootId]: new Response('{"data":{"_id":9007199254740993,"Site":9007199254740995}}')
  };
  const attributes = { Server: [ref('Site', 'Site')], Site: [{ name: 'Name' }] };
  const cards = { Server: [{ _id: rootId, Site: childId }], Site: [{ _id: childId, Name: 'first' }] };
  mockCmdb(t, { attributes, cards, extra });
  const graph = createGraph(config);
  const plan = await graph.discover(rulesFor({ site: field('Site', 'Server.Site.Name') }, ['site']));
  const [item] = await Array.fromAsync(graph.scan(plan));
  assert.equal(item.id, rootId);
  assert.equal(item.payload.Site, childId);
  assert.equal(item.edges[0].id, childId);
  delete extra['/classes/Server/cards'];
  delete extra['/classes/Server/cards/' + rootId];
  assert.deepEqual(await graph.project(plan, 'Server', rootId), item);
  extra['/classes/Site/cards/' + childId] = new Response('private', { status: 403 });
  await assert.rejects(Array.fromAsync(graph.scan(plan)), /cmdb_http_403/);
});

test('a partial list cannot erase the new owner of a moved reference during reconciliation', async t => {
  const attributes = { Server: [ref('Site', 'Site')], Site: [{ name: 'Name' }] };
  const cards = { Server: [{ _id: 1, Code: 'A', Site: 42 }, { _id: 2, Code: 'B', Site: null }],
    Site: [{ _id: 42, Name: 'office' }] };
  const extra = {};
  const { calls } = mockCmdb(t, { attributes, cards, extra });
  const graph = createGraph(config);
  const plan = await graph.discover(rulesFor({ site: field('Site', 'Server.Site.Name') }, ['site']));
  const store = new Store(':memory:');
  t.after(() => store.db.close());
  async function sync(now) {
    store.beginScan();
    for await (const projection of graph.scan(plan, settings)) {
      store.replaceRoot(projection.className, projection.id, projection, true);
    }
    store.finishScan(new Set(['Site']), 'rules', false, now);
  }
  await sync(1);
  assert.ok(!calls.some(c => c.path.startsWith('/classes/Server/cards/')));
  cards.Server[0].Site = null;
  cards.Server[1].Site = 42;
  extra['/classes/Server/cards'] = cards.Server.map(({ _id, Code }) => ({ _id, Code }));
  await sync(2);
  await sync(3);
  assert.deepEqual(store.all('SELECT id FROM tasks ORDER BY id').map(row => row.id), ['1', '2']);
  assert.deepEqual(store.all('SELECT id,rid FROM edges').map(row => [row.id, row.rid]), [['2', '42']]);
});

test('binding class and unrelated condition branches never become dependencies; disabled profiles do not scan', async t => {
  const attributes = { Server: [ref('Link', 'Binding'), ref('Location', 'Office'), ref('Other', 'Unrelated')],
    Binding: [], Office: [], Unrelated: [] };
  const { calls } = mockCmdb(t, { attributes });
  const graph = createGraph({ ...config, bindingClass: 'Binding' });
  const rules = rulesFor({
    binding: field('Link', 'Server.Link.Owner'), ignored: field('Other', 'Server.Other.Code'),
    office: field('Location', 'Server.Location.Code')
  }, ['binding']);
  rules.hostProfiles[0].when = { expression: { operator: 'any', items: [
    when(equals('className', 'Server'), { field: 'code', operator: 'regex', pattern: '^${office}$' }).expression,
    when(equals('className', 'Storage'), equals('ignored', 'value')).expression
  ] } };
  const plan = await graph.discover(rules);
  assert.deepEqual(plan.candidates.map(item => item.className), ['Office']);
  assert.ok(calls.every(c => !/Binding|Unrelated/.test(c.path)));
  rules.hostProfiles[0].enabled = false;
  const disabled = await graph.discover(rules);
  assert.deepEqual(disabled.roots, []);
  assert.deepEqual(disabled.candidates, []);
});

test('first ignores tail values but tracks the first non-empty value in REST order', async t => {
  const rules = rulesFor({ site: field('id', 'Server.{domain:Office}.Name') }, ['site']);
  rules.source.fields.site.resolve.collectionMode = 'first';
  const relations = { 'Server:1': [2, 3, 4].map(dstId => ({ srcType: 'Server', srcId: 1, dstType: 'Office', dstId })) };
  const cards = { Server: [{ _id: 1 }], Office: [{ _id: 2, Name: ' ' }, { _id: 3, Name: 'A' }, { _id: 4, Name: 'B' }] };
  mockCmdb(t, { attributes: { Server: [], Office: [{ name: 'Name' }] }, relations, cards, size: 1 });
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  const project = () => graph.project(plan, 'Server', 1, settings);
  const before = await project();
  assert.equal(before.edges.length, 3);
  for (const value of ['C', 'A', null]) {
    cards.Office[2].Name = value;
    assert.deepEqual(await project(), before);
  }
  cards.Office[1].Name = 'changed';
  assert.notDeepEqual((await project()).edges, before.edges);
  cards.Office[0].Name = 'winner';
  const selected = await project();
  assert.notDeepEqual(selected.edges, before.edges);
  cards.Office[1].Name = 'ignored';
  assert.deepEqual(await project(), selected);
  cards.Office[0].Name = null;
  assert.notDeepEqual((await project()).edges, selected.edges);
});

test('first domain member changes are reflected in the edge set used by synchronization', async t => {
  const rules = rulesFor({ site: field('id', 'Server.{domain:Office}.Name') }, ['site']);
  rules.source.fields.site.resolve.collectionMode = 'first';
  const relations = { 'Server:1': [2, 3].map(id => ({ srcType: 'Server', srcId: 1, dstType: 'Office', dstId: id })) };
  mockCmdb(t, { attributes: { Server: [], Office: [{ name: 'Name' }] }, relations,
    cards: { Server: [{ _id: 1 }], Office: [{ _id: 2, Name: 'A' }, { _id: 3, Name: 'B' }] } });
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  const before = await graph.project(plan, 'Server', 1);
  relations['Server:1'].reverse();
  const after = await graph.project(plan, 'Server', 1);
  assert.notEqual(before.hash, after.hash);
  assert.notDeepEqual(before.edges, after.edges);
});

test('host ID writes remain in payload only; binding targets and writer-only paths are not candidates', async t => {
  const attributes = { Server: [ref('Location', 'Site'), ref('Link', 'Binding'), ref('Asset', 'Asset'),
    { name: 'ProfileId' }, { name: 'ipAddress' }, { name: 'WriterId' }],
    Site: [{ name: 'Code' }, { name: 'WriterId' }], Binding: [], Asset: [{ name: 'zabbix_host_id' }] };
  const cards = { Server: [{ _id: 1, ProfileId: 9, WriterId: 10, ipAddress: '192.0.2.1', Location: 2, Link: 4, Asset: 5 }],
    Site: [{ _id: 2, Code: 'A', WriterId: 6, _modified: 1 }] };
  const { calls } = mockCmdb(t, { attributes, cards });
  const rules = rulesFor({
    zabbix_host_id: { source: 'zabbix_hostid' },
    alt: { source: 'secondary_id', cmdbAttribute: 'ProfileId' },
    ip_address: { source: 'ip_address' },
    site: field('Location', 'Server.Location.Code'), technical: field('Location', 'Server.Location.WriterId'),
    technicalOnly: field('Asset', 'Server.Asset.zabbix_host_id'),
    viaDomain: field('id', 'Server.{domain:binding}.Code'),
    viaReference: field('Link', 'Server.Link.Code')
  }, ['site', 'technical', 'technicalOnly', 'viaDomain', 'viaReference']);
  rules.source.entityClasses.push('Binding');
  rules.hostProfiles[0].when = when({ operator: 'always' });
  rules.hostProfiles[0].zabbixHostIdField = 'alt';
  const graph = createGraph({ ...config, bindingClass: 'BINDING', mainHostIdAttribute: 'WriterId' });
  const plan = await graph.discover(rules);
  assert.deepEqual(plan.roots, ['Server']);
  assert.deepEqual(plan.candidates, [{ className: 'Site', roots: ['Server'], paths: ['Server.Location.Code'] }]);
  const [before] = await Array.fromAsync(graph.scan(plan));
  Object.assign(cards.Server[0], { ProfileId: 11, WriterId: 12, Link: 8 });
  Object.assign(cards.Site[0], { WriterId: 7, _modified: 2 });
  const [after] = await Array.fromAsync(graph.projectMany(plan, [{ c: 'Server', id: '1' }]));
  assert.equal(after.payload.ip_address, '192.0.2.1');
  assert.equal(after.payload.zabbix_hostid, '12');
  assert.equal(after.payload.secondary_id, '11');
  assert.equal(after.hash, before.hash);
  assert.deepEqual(after.edges, before.edges);
  assert.equal(after.edges.length, 1);
  assert.ok(calls.every(c => !/Binding|Asset\/cards|relations/i.test(c.path)));
  cards.Server[0].ipAddress = '192.0.2.2';
  assert.notEqual((await graph.project(plan, 'Server', 1)).hash, after.hash);
});

for (const mode of ['first', 'join', 'json', '']) {
  test('domain ' + (mode || 'default') + ' orders distinct non-empty results, including shared reference leaves', async t => {
    const rules = rulesFor({ label: field('__domainResolver', 'Server.{domain:Service}.Team.Label') }, ['label']);
    rules.source.fields.label.resolve.collectionMode = mode;
    const attributes = { Server: [], Service: [ref('Team', 'Team')], Team: [{ name: 'Label' }] };
    const cards = { Server: [{ _id: 1 }], Service: [7, 8, 9, 8, 10, 11].map((Team, index) => ({ _id: index + 1, Team })),
      Team: [{ _id: 7, Label: ' ' }, { _id: 8, Label: 'A' }, { _id: 9, Label: 'B' },
        { _id: 10, Label: 'C' }, { _id: 11, Label: 'a' }] };
    const relations = {};
    const order = (...ids) => {
      relations['Server:1'] = ids.map(id => ({ srcType: 'Server', srcId: 1, dstType: 'Service', dstId: id }));
    };
    mockCmdb(t, { attributes, cards, relations, size: 2 });
    const graph = createGraph(config);
    const plan = await graph.discover(rules);
    const project = () => graph.project(plan, 'Server', 1, settings);
    order(1, 2, 3, 4, 5, 6, 2);
    const before = await project();
    assert.equal(before.edges.length, 11);
    for (const edge of before.edges) assert.deepEqual(Object.keys(edge).sort(), ['className', 'hash', 'id', 'path']);
    order(4, 1, 6, 3, 5, 2);
    assert.deepEqual(await project(), before);
    order(1, 2, 5, 3, 4, 6);
    const tail = await project();
    assert.equal(tail.hash === before.hash, mode === 'first');
    assert.equal(tail.edges.every((edge, i) => edge.hash === before.edges[i].hash), mode === 'first');
    order(1, 3, 2, 4, 5, 6);
    const after = await project();
    assert.notEqual(before.hash, after.hash);
    assert.notDeepEqual(before.edges.filter(e => e.className === 'Service'), after.edges.filter(e => e.className === 'Service'));
    // For first the significant leaf moves from 8 to 9. Other modes only change member ranks.
    assert.deepEqual(after.edges.filter((e, i) => e.className === 'Team' && e.hash !== before.edges[i].hash)
      .map(e => e.id), mode === 'first' ? ['8', '9'] : []);
    if (mode === 'first') {
      cards.Team[1].Label = 'ignored';
      assert.deepEqual(await project(), after);
      cards.Team[2].Label = 'selected';
      assert.deepEqual((await project()).edges.filter((e, i) => e.hash !== after.edges[i].hash)
        .map(e => [e.className, e.id]), [['Team', '9']]);
      cards.Team[1].Label = 'A';
      cards.Team[2].Label = 'B';
    }
    order(1, 6, 3, 4, 5, 2);
    assert.notEqual((await project()).hash, before.hash);
  });
}

test('domain first uses lookup companions even without lookup type metadata', async t => {
  const rules = rulesFor({ status: field('id', 'Server.{domain:Service}.State') }, ['status']);
  Object.assign(rules.source.fields.status.resolve, { collectionMode: 'first', valueMode: 'translation' });
  const attributes = { Server: [], Service: [{ name: 'State', type: 'lookup' }] };
  const cards = { Server: [{ _id: 1 }], Service: [
    { _id: 2, _State_description_translation: 'Active' },
    { _id: 3, State: 12, _State_description_translation: 'Retired' }
  ] };
  const relations = { 'Server:1': [2, 3].map(id => ({ srcType: 'Server', srcId: 1, dstType: 'Service', dstId: id })) };
  mockCmdb(t, { attributes, cards, relations });
  const graph = createGraph(config);
  const plan = await graph.discover(rules);
  const project = () => graph.project(plan, 'Server', 1);
  const before = await project();
  cards.Service[0]._State_description_translation = 'Updated';
  const updated = await project();
  assert.notEqual(updated.hash, before.hash);
  assert.deepEqual(updated.edges[1], before.edges[1]);
  relations['Server:1'].reverse();
  assert.notEqual((await project()).edges[1].hash, updated.edges[1].hash);
});

test('repeated reference targets stop a branch before its unreachable leaf, including domain self-cycles', async t => {
  const attributes = { Server: [ref('Owner', 'Team')], Team: [ref('Parent', 'Team'), ref('Extra', 'Extra')], Extra: [] };
  const cards = { Server: [{ _id: 1, Owner: 2 }], Team: [{ _id: 2, Parent: 2, Extra: 3 }], Extra: [{ _id: 3, Code: 'a' }] };
  const relations = { 'Server:1': [{ srcType: 'Server', srcId: 1, dstType: 'Team', dstId: 2 }] };
  const { calls } = mockCmdb(t, { attributes, cards, relations });
  const graph = createGraph(config);
  const plan = await graph.discover(rulesFor({
    direct: field('Owner', 'Server.Owner.Parent.Extra.Code'),
    domain: field('id', 'Server.{domain:Team}.Parent.Extra.Code')
  }, ['direct', 'domain']));
  assert.deepEqual(plan.cycles, ['Team -> Team']);
  const before = await graph.project(plan, 'Server', 1);
  assert.deepEqual(before.edges.map(e => e.className), ['Team', 'Team']);
  assert.ok(!calls.some(c => c.path.startsWith('/classes/Extra/cards')));
  cards.Team[0].Parent = 4;
  cards.Team.push({ _id: 4, Extra: 3 });
  const after = await graph.project(plan, 'Server', 1);
  assert.equal(after.edges.filter(e => e.className === 'Extra').length, 2);
  assert.notEqual(before.hash, after.hash);
});

test('manual filter resolves lookup, reference, domain and RHS without changing CMDBuild or the dependency index',async t=>{
  const {Engine}=await import('../engine.mjs');
  const cards={Server:[1,2,3,4].map(_id=>({_id,Code:'A'+_id,Office:20,State:11,Pattern:'A',
    zabbix_main_hostid:_id===4?'704':null})),Office:[{_id:20,IP:'192.0.2.1'}],Site:[{_id:30,Code:'KZ'}]};
  const {calls}=mockCmdb(t,{
    attributes:{Server:[ref('Office','Office'),{name:'State',type:'lookup',lookupType:'Status'},
      {name:'Code'},{name:'Pattern'},{name:'zabbix_main_hostid'}],Office:[{name:'IP'}],Site:[{name:'Code'}]},
    cards,extra:{'/lookup_types/Status/values':[{_id:11,code:'ready'}]},
    relations:Object.fromEntries(cards.Server.map(({_id})=>['Server:'+_id,[{_sourceType:'Server',_sourceId:_id,
      _destinationType:'Site',_destinationId:30}]]))
  });
  const rules=rulesFor({},[]);
  rules.eventRoutingRules=[{eventType:'update',method:'host.update'}];
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const sent=[];
  const engine=new Engine({store,source:'test',rules:async()=>rules,graph:createGraph(config),
    transport:{connected:true,send:async event=>sent.push(event)}});
  const manual=engine.manual;
  const input={initiator:'operator',className:'Server',onlyEmptyMainHostId:true,
    fields:{label:'Server.Code',pattern:'Server.Pattern',office:'Server.Office.IP',site:'Server.{domain:Site}.Code',state:'Server.State'},
    expression:when(equals('state','ready'),equals('site','KZ'),
      {operator:'regex',field:'label',pattern:'^'+'${pattern}'},
      {operator:'ipv4In',field:'office',value:'192.0.2.0/24'}).expression};
  const search=async()=>{
    const {id}=await manual.create(input);
    await manual.tick();
    await manual.inFlight;
    return manual.page(id,input.initiator,50,0);
  };
  const page=await search();
  assert.equal(page.status,'ready',page.error);
  assert.equal(page.matched,3);
  assert.equal(page.items[0].values.office,'192.0.2.1');
  assert.equal(page.items[0].values.site,'KZ');
  assert.equal(sent.length,0);
  manual.select(page.id,{initiator:'operator',selection:0,cardId:'2',selected:false});
  await manual.start(page.id,{initiator:'operator',count:2,selection:1,confirm:true});
  cards.Server[2].Code='B';
  cards.Server.push({...cards.Server[0],_id:5});
  await engine.tick();
  assert.deepEqual(sent.map(item=>item.entityId),['1']);
  assert.equal(sent[0].triggerType,'manual');
  assert.equal(sent[0].payload.office,undefined);
  assert.equal(manual.journal(page.id,10,0).items[1].reason,'manual_filter_changed');
  assert.equal(engine.settings.enabled,false);
  assert.equal(store.stats().entities,0);
  delete cards.Server[0].Office;
  assert.equal((await search()).error,'manual_field_unreadable');
  assert.ok(calls.every(call=>(call.options.method ?? 'GET')==='GET'));
});

test('manual projections: explicit main ID, inaccessible suppression, incomplete domain and exact lookup ID',async t=>{
  const card={_id:1,Code:'ci',AltId:null,Hold:null,State:11,zabbix_main_hostid:null};
  const relations=[];
  const choices=[{_id:21,code:'11'},{_id:11,code:'active'}];
  mockCmdb(t,{cards:{Server:[card]},relations:{'Server:1':relations},extra:{'/lookup_types/Status/values':choices},
    attributes:{Server:[{name:'AltId'},{name:'Hold'},{name:'zabbix_main_hostid'},{name:'State',type:'lookup',lookupType:'Status'}],
      Site:[{name:'Code'}]}});
  const graph=createGraph(config);
  const rules=rulesFor({custom:field('AltId','Server.AltId'),blocked:field('Hold','Server.Hold')},[]);
  rules.hostProfiles[0].zabbixHostIdField='custom';
  rules.monitoringSuppressionRules=[{when:when(equals('blocked','1'))}];
  const spec={className:'Server',fields:{state:'Server.State',site:'Server.{domain:Site}.Code'},onlyEmptyMainHostId:true};
  const plan=await graph.discover(rules,spec);
  const project=()=>graph.project(plan,'Server','1',settings);
  const {preview}=await project();
  assert.equal(preview.hostId,null);
  assert.deepEqual({...preview.values},{state:'active',site:null});
  card.AltId=707;
  assert.equal((await project()).preview.hostId,'707');
  delete card.Hold;
  await assert.rejects(project,/manual_field_unreadable/);
  card.Hold=null;
  relations.push({_sourceType:'Server',_sourceId:1,_destinationType:'Site'});
  await assert.rejects(project,/manual_relation_incomplete/);
  relations.pop();
  delete choices[1].code;
  await assert.rejects(project,/manual_lookup_unreadable/);
  rules.hostProfiles[0].when=when({operator:'not',items:[{operator:'any',items:[equals('className','Server'),equals('blocked','1')]}]});
  assert.deepEqual((await graph.discover(rules,spec)).roots,[]);
});

test('manual: configured common host ID is visible even when the default attribute is empty',async t=>{
  const card={_id:1,zabbix_main_hostid:null,LegacyBinding:703};
  mockCmdb(t,{cards:{Server:[card]},attributes:{Server:[{name:'LegacyBinding'},{name:'zabbix_main_hostid'}]}});
  const graph=createGraph(config);
  const rules=rulesFor({zabbixHostId:field('LegacyBinding','Server.LegacyBinding')},[]);
  const plan=await graph.discover(rules,{className:'Server',fields:{},onlyEmptyMainHostId:true});
  assert.equal((await graph.project(plan,'Server','1',settings)).preview.hostId,'703');
});
