import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildDependencyWebhookOperations,
  buildCmdbuildWebhookOperations as buildCmdbuildWebhookOperationsImpl,
  buildWebhookRequirements,
  isDependencyWebhook,
  webhookDiffFields
} from '../public/lib/webhook-logic.js';

const catalog = {
  classes: [
    { name: 'Class' },
    { name: 'Other' }
  ],
  attributes: [
    {
      className: 'Class',
      items: [
        { name: 'Id' },
        { name: 'Code' },
        { name: 'Address' },
        { name: 'LookupRef' }
      ]
    },
    {
      className: 'Other',
      items: [
        { name: 'Name' }
      ]
    }
  ]
};
const defaultWebhookUrl = 'http://cmdbwebhooks2kafka:8080/webhooks/cmdbuild';
const managedIdentifier = 'cmdb2monitoring-zabbix-host-lifecycle';

function buildCmdbuildWebhookOperations(...args) {
  const options = args[3] ?? {};
  return buildCmdbuildWebhookOperationsImpl(...args.slice(0, 3), {
    defaultUrl: defaultWebhookUrl,
    ...options
  });
}

function baseRules(overrides = {}) {
  return {
    source: {
      entityClasses: ['Class'],
      supportedEvents: ['update'],
      fields: {
        entityId: { source: 'id', cmdbAttribute: 'Id', required: true },
        code: { source: 'code', cmdbAttribute: 'Code', required: true },
        ...overrides.fields
      }
    },
    ...overrides.rules
  };
}

function currentUpdateWebhook(body = {}) {
  return {
    code: 'cmdbwebhooks2kafka-class-update',
    event: 'card_update_after',
    target: 'Class',
    method: 'post',
    url: defaultWebhookUrl,
    body: {
      source: 'cmdbuild',
      className: 'Class',
      eventType: 'update',
      cmdbuildEvent: 'card_update_after',
      id: '{card:Id}',
      code: '{card:Code}',
      ...body
    },
    active: true
  };
}

function currentNamespacedUpdateWebhook(body = {}) {
  return {
    ...currentUpdateWebhook(body),
    code: 'cmdbwebhooks2kafka-zabbix-host-class-update'
  };
}

test('dependency hooks never enter normal plans and require an explicit matching owner', () => {
  const status = {
    available: true, settings: { enabled: true }, index: { state: 'ready' },
    candidates: [{ className: 'Network', status: 'enabled', enabled: true }]
  };
  const plan = items => buildDependencyWebhookOperations(status, items, { defaultUrl: defaultWebhookUrl });
  const hooks = plan([]).map(operation => operation.desired);
  assert.deepEqual(hooks.map(item => item.eventType).sort(), ['create', 'delete', 'update']);
  assert.ok(hooks.every(item => item.url === defaultWebhookUrl && item.body.triggerType === 'related'));
  assert.deepEqual(plan([...hooks, currentNamespacedUpdateWebhook()]), []);
  const normal = buildCmdbuildWebhookOperations(baseRules(), catalog, hooks);
  assert.ok(normal.every(item => !item.code.startsWith('cmdbwebhooks2kafka-dependency-')));
  const foreign = { ...hooks[0], body: { managedIdentifier: 'different-owner' } };
  assert.throws(() => plan([foreign]), /dependency_code_conflict/);
  const drift = structuredClone(hooks);
  drift[1].body.extra = 'must not survive';
  const updates = plan(drift);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].action, 'update');
  assert.deepEqual(updates[0].desired.body, hooks[1].body);
  status.candidates[0].status = 'changed';
  assert.deepEqual(plan(hooks), []);
  status.candidates[0].status = 'unused';
  status.candidates[0].enabled = false;
  const deletes = plan([...hooks, currentNamespacedUpdateWebhook()]);
  assert.equal(deletes.length, 3);
  assert.ok(deletes.every(op => op.action === 'delete' && !op.selected));
  assert.deepEqual(plan([foreign]), []);
  status.settings.enabled = false;
  status.candidates = [];
  assert.deepEqual(plan(hooks), []);
  status.available = false;
  assert.throws(() => plan(hooks), /dependency_status_unavailable/);
});

test('related triggers with incompatible codes never become lifecycle hooks or duplicate subscriptions', () => {
  const status = {
    available: true, settings: { enabled: true }, index: { state: 'ready' },
    candidates: [{ className: 'Class', status: 'enabled', enabled: true }]
  };
  const plan = items => buildDependencyWebhookOperations(status, items, { defaultUrl: defaultWebhookUrl });
  const hooks = plan([]).map(op => op.desired);
  const update = hooks.find(hook => hook.eventType === 'update');
  for (const key of ['triggerType', 'TRIGGERTYPE', 'triggertype', 'TriGGerTYPE']) {
    const body = { managedIdentifier, [key]: ' Related ', TriggerType: 'direct' };
    const ordinary = currentUpdateWebhook(body);
    assert.equal(isDependencyWebhook(ordinary), true);
    const normal = buildCmdbuildWebhookOperations(baseRules(), catalog, [ordinary]);
    assert.ok(normal.every(op => op.code !== ordinary.code));
    assert.throws(() => plan([ordinary]), /dependency_code_conflict/);
    const collision = currentNamespacedUpdateWebhook(body);
    assert.throws(() => plan([collision]), /dependency_code_conflict/);
    assert.throws(() => buildCmdbuildWebhookOperations(baseRules(), catalog, [collision]), /dependency_code_conflict/);
  }
  const serialized = currentUpdateWebhook({ managedIdentifier, triggerType: 'Related' });
  serialized.body = JSON.stringify(serialized.body);
  assert.equal(isDependencyWebhook(serialized), true);
  assert.throws(() => plan([serialized]), /dependency_code_conflict/);
  assert.equal(isDependencyWebhook(currentUpdateWebhook({ TriggerType: 'related' })), false);
  assert.equal(isDependencyWebhook(currentUpdateWebhook({ triggerType: ' Direct ', TriggerType: 'related' })), false);
  assert.throws(() => plan([...hooks, update]), /dependency_code_conflict/);
  for (const incompatible of [
    { ...update, code: 'cmdbwebhooks2kafka-dependency-other-update' },
    { ...update, code: 'cmdbwebhooks2kafka-dependency-class-create' },
    { ...update, body: { ...update.body, triggerType: 'direct' } },
    { ...update, body: { ...update.body, TRIGGERTYPE: 'direct' } }
  ]) assert.throws(() => plan([incompatible]), /dependency_code_conflict/);
});

test('dependency updates retain per-hook headers without copying Authorization into the desired payload', () => {
  const status = {
    available: true, settings: { enabled: true }, index: { state: 'ready' },
    candidates: [{ className: 'Network', status: 'enabled', enabled: true }]
  };
  const plan = (items, defaultUrl = defaultWebhookUrl) => buildDependencyWebhookOperations(status, items, { defaultUrl });
  const hooks = plan([]).map(op => op.desired);
  const headers = { 'Content-Type': 'application/json', 'X-Route': 'monitoring' };
  hooks[0].headers = { ...headers, aUtHoRiZaTiOn: 'Bearer fixture' };
  assert.deepEqual(plan(hooks), []);
  const updates = plan(hooks, 'https://receiver.example.test/webhooks/cmdbuild');
  assert.equal(updates.length, 3);
  for (const op of updates) {
    assert.equal(op.action, 'update');
    assert.deepEqual(op.diff, ['url']);
    assert.deepEqual(op.desired.headers, op.code === hooks[0].code ? headers : {});
  }
});

test('dependency deletion requires a ready index and an explicit matching removal decision', () => {
  const status = {
    available: true, settings: { enabled: true }, index: { state: 'ready' },
    candidates: ['Network', 'Rack'].map(className => ({ className, status: 'enabled', enabled: true }))
  };
  const plan = items => buildDependencyWebhookOperations(status, items, { defaultUrl: defaultWebhookUrl });
  const hooks = plan([]).map(op => op.desired);
  assert.equal(hooks.length, 6);
  status.candidates = [];
  assert.deepEqual(plan(hooks), []);
  for (const state of ['new', 'changed', 'enabled', 'unknown', undefined]) {
    status.candidates = [{ className: 'Network', status: state, enabled: false }];
    assert.deepEqual(plan(hooks), []);
  }
  for (const decision of ['rejected', 'unused']) {
    status.candidates = [{ className: 'Network', status: decision, enabled: false }];
    for (const state of ['disabled', 'missing', 'building', 'recovering', 'stale', 'error', 'unknown', undefined]) {
      status.index = state ? { state } : undefined;
      assert.deepEqual(plan(hooks), [], String(state));
    }
    status.index = { state: 'ready', error: 'index_sync_failed' };
    assert.deepEqual(plan(hooks), []);
    status.index.error = null;
    status.settings.enabled = false;
    assert.deepEqual(plan(hooks), []);
    status.settings.enabled = true;
    const deletes = plan(hooks);
    assert.equal(deletes.length, 3);
    assert.ok(deletes.every(op => op.action === 'delete' && op.target === 'Network' && !op.selected));
  }
});

test('direct webhook retains a TriggerType card attribute without introducing a related trigger', () => {
  const rules = baseRules({
    fields: { category: { source: 'TriggerType', cmdbAttribute: 'TriggerType', required: true } },
    rules: { hostProfiles: [{ name: 'main', hostNaming: { name: '${category}' } }] }
  });
  const source = structuredClone(catalog);
  source.attributes[0].items.push({ name: 'TriggerType' });
  const [operation] = buildCmdbuildWebhookOperations(rules, source, []);
  assert.equal(operation.desired.body.TriggerType, '{card:TriggerType}');
  assert.equal(Object.hasOwn(operation.desired.body, 'triggerType'), false);
});

test('webhooks isolate profile host, visible name, condition and fallback dependencies by class', () => {
  const rules = baseRules({
    fields: {
      classNamePart: { source: 'namePart', cmdbPath: 'Class.Address' },
      otherNamePart: { source: 'namePart', cmdbPath: 'Other.Name' },
      visible: { source: 'visible', cmdbPath: 'Class.LookupRef' },
      alternate: { source: 'alternate', cmdbPath: 'Class.Address.Alternate' },
      rhs: { source: 'rhs', cmdbAttribute: 'RHSValue' },
      backup: { source: 'backup', cmdbAttribute: 'BackupValue' }
    },
    rules: {
      hostProfiles: [
        { name: 'main', when: { expression: { operator: 'equals', field: 'className', value: 'Class' } },
          hostNaming: { host: '${classNamePart|Code}', name: '${visible|alternate}' } },
        { name: 'other', when: { expression: { operator: 'equals', field: 'className', value: 'Other' } },
          hostNaming: { host: '${otherNamePart}' } }
      ],
      tagSelectionRules: [{ name: 'only-main', when: { expression: { operator: 'all', items: [
        { operator: 'equals', field: 'hostProfile', value: 'main' },
        { operator: 'regex', field: 'code', pattern: '^${rhs|backup}$' }
      ] } } }]
    }
  });
  rules.source.entityClasses.push('Other');
  const shared = structuredClone(catalog);
  for (const entry of shared.attributes) entry.items.push({ name: 'RHSValue' }, { name: 'BackupValue' });
  const bodies = Object.fromEntries(buildCmdbuildWebhookOperations(rules, shared, [])
    .map(({ desired }) => [desired.target, desired.body]));
  assert.equal(bodies.Class.namePart, '{card:Address}');
  assert.equal(bodies.Class.visible, '{card:LookupRef}');
  assert.equal(bodies.Class.alternate, '{card:Address}');
  assert.equal(bodies.Class.rhs, '{card:RHSValue}');
  assert.equal(bodies.Class.backup, '{card:BackupValue}');
  assert.equal(bodies.Other.namePart, '{card:Name}');
  for (const key of ['visible', 'alternate', 'rhs', 'backup']) assert.ok(!Object.hasOwn(bodies.Other, key));
});

test('webhook includes fields used only in a comparison operand and its fallback', () => {
  const rules = baseRules({
    fields: {
      network: { source: 'network', cmdbPath: 'Class.Address.Network' },
      backup: { source: 'backup', cmdbPath: 'Class.LookupRef.Backup' }
    },
    rules: {
      hostProfiles: [{ name: 'class-main', when: { expression: { operator: 'equals', field: 'className', value: 'Class' } } }],
      templateSelectionRules: [{ when: { expression: { operator: 'all', items: [
        { operator: 'equals', field: 'hostProfile', value: 'class-main' },
        { operator: 'ipv4In', field: 'code', value: '${network|backup}' }
      ] } } }]
    }
  });
  const requirements = buildWebhookRequirements(rules, catalog)[0].fields;
  assert.equal(requirements.find(item => item.payloadKey === 'network')?.placeholderAttribute, 'Address');
  assert.equal(requirements.find(item => item.payloadKey === 'backup')?.placeholderAttribute, 'LookupRef');
  rules.templateSelectionRules = [];
  assert.ok(!buildWebhookRequirements(rules, catalog)[0].fields.some(item => ['network', 'backup'].includes(item.payloadKey)));
});

test('webhook requirements derive reference leaf payload from the root reference attribute', () => {
  const rules = baseRules({
    fields: {
      refIp: { source: 'addressIp', type: 'ipAddress', cmdbPath: 'Class.Address.Ip' }
    },
    rules: {
      hostProfiles: [
        {
          name: 'class-main',
          when: { expression: { operator: 'equals', field: 'className', value: 'Class' } },
          interfaces: [{ valueField: 'refIp' }]
        }
      ]
    }
  });

  const requirements = buildWebhookRequirements(rules, catalog)[0].fields;
  const addressRequirement = requirements.find(item => item.payloadKey === 'addressIp');

  assert.equal(addressRequirement.placeholderAttribute, 'Address');
  assert.equal(addressRequirement.cmdbPath, 'Class.Address.Ip');
  assert.match(addressRequirement.reason, /Host profiles: class-main/);
});

test('cmdbPath reference root payload shadows normalized generic ipAddress requirement', () => {
  const vpnCatalog = {
    classes: [{ name: 'VPN_HUB' }],
    attributes: [
      {
        className: 'VPN_HUB',
        items: [
          { name: 'Id' },
          { name: 'Code' },
          { name: 'ipaddress', alias: 'ip_address', type: 'reference', targetClass: 'IpAddress' }
        ]
      }
    ]
  };
  const rules = {
    source: {
      entityClasses: ['VPN_HUB'],
      supportedEvents: ['update'],
      fields: {
        entityId: { source: 'id', required: true },
        code: { source: 'code' },
        className: { source: 'className', required: true },
        ipAddress: {
          source: 'ip_address',
          sources: ['ip_address', 'PrimaryIp'],
          cmdbAttribute: 'PrimaryIp',
          validationRegex: '^(?:\\d{1,3}\\.){3}\\d{1,3}$'
        },
        vPNHUBIpaddressIpAddr: {
          source: 'ipaddress',
          cmdbAttribute: 'ipaddress',
          cmdbPath: 'VPN_HUB.ipaddress.ipAddr',
          type: 'ipAddress',
          resolve: { mode: 'cmdbPath', valueMode: 'leaf', maxDepth: 2 }
        }
      }
    },
    hostProfiles: [
      {
        name: 'vpn_hub-main',
        when: { expression: { operator: 'equals', field: 'className', value: 'VPN_HUB' } },
        interfaces: [
          {
            name: 'vpn_hub-main-agent-ip',
            mode: 'ip',
            valueField: 'vPNHUBIpaddressIpAddr',
            when: { expression: { operator: 'exists', field: 'vPNHUBIpaddressIpAddr' } }
          }
        ]
      }
    ],
    interfaceAddressRules: [
      {
        name: 'prefer-ip-address',
        mode: 'ip',
        valueField: 'ipAddress',
        when: { expression: { operator: 'exists', field: 'ipAddress' } }
      }
    ]
  };

  const requirements = buildWebhookRequirements(rules, vpnCatalog)[0].fields;
  const ipRequirement = requirements.find(item => item.payloadKey === 'ipaddress');
  const operations = buildCmdbuildWebhookOperations(rules, vpnCatalog, []);
  const create = operations.find(item => item.action === 'create');

  assert.ok(ipRequirement);
  assert.equal(requirements.some(item => item.payloadKey === 'ip_address'), false);
  assert.equal(ipRequirement.placeholderAttribute, 'ipaddress');
  assert.match(ipRequirement.reason, /Host profiles: vpn_hub-main/);
  assert.match(ipRequirement.reason, /Interface address rules: prefer-ip-address/);
  assert.equal(create.desired.body.ipaddress, '{card:ipaddress}');
  assert.equal(Object.prototype.hasOwnProperty.call(create.desired.body, 'ip_address'), false);
});

test('literal ipAddress payload keeps the generic ip_address key', () => {
  const rules = baseRules({
    fields: {
      ipAddress: {
        source: 'ip_address',
        cmdbAttribute: 'ip_address',
        validationRegex: '^(?:\\d{1,3}\\.){3}\\d{1,3}$'
      }
    },
    rules: {
      interfaceAddressRules: [
        {
          name: 'prefer-ip-address',
          mode: 'ip',
          valueField: 'ipAddress',
          when: { expression: { operator: 'exists', field: 'ipAddress' } }
        }
      ]
    }
  });
  const literalCatalog = {
    classes: [{ name: 'Class' }],
    attributes: [
      {
        className: 'Class',
        items: [
          { name: 'Id' },
          { name: 'Code' },
          { name: 'ip_address', type: 'inet' }
        ]
      }
    ]
  };

  const requirement = buildWebhookRequirements(rules, literalCatalog)[0].fields
    .find(item => item.payloadKey === 'ip_address');
  const operations = buildCmdbuildWebhookOperations(rules, literalCatalog, []);
  const create = operations.find(item => item.action === 'create');

  assert.ok(requirement);
  assert.equal(requirement.placeholderAttribute, 'ip_address');
  assert.equal(create.desired.body.ip_address, '{card:ip_address}');
});

test('webhook operations report missing payload requirements with rule context', () => {
  const rules = baseRules({
    fields: {
      refIp: { source: 'addressIp', type: 'ipAddress', cmdbPath: 'Class.Address.Ip' }
    },
    rules: {
      hostProfiles: [
        {
          name: 'class-main',
          when: { expression: { operator: 'equals', field: 'className', value: 'Class' } },
          interfaces: [{ valueField: 'refIp' }]
        }
      ]
    }
  });

  const operations = buildCmdbuildWebhookOperations(rules, catalog, [currentNamespacedUpdateWebhook()]);
  const update = operations.find(item => item.action === 'update');

  assert.ok(update);
  assert.deepEqual(update.missingPayloadRequirements.map(item => item.payloadKey), ['addressIp']);
  assert.match(update.missingPayloadRequirements[0].reason, /Host profiles: class-main/);
});

test('domain leaf requirements use the current card id as resolver payload', () => {
  const rules = baseRules({
    fields: {
      domainState: { source: 'domainState', type: 'lookup', cmdbPath: 'Class.{domain:Related}.State' }
    },
    rules: {
      groupSelectionRules: [
        {
          name: 'domain state host group',
          when: { expression: { operator: 'equals', field: 'className', value: 'Class' } },
          targetMode: 'dynamicFromLeaf',
          valueField: 'domainState'
        }
      ]
    }
  });

  const requirement = buildWebhookRequirements(rules, catalog)[0].fields
    .find(item => item.payloadKey === 'domainState');
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [currentNamespacedUpdateWebhook()]);
  const update = operations.find(item => item.action === 'update');

  assert.equal(requirement.placeholderAttribute, 'Id');
  assert.equal(requirement.domainResolver, true);
  assert.equal(update.desired.body.domainState, '{card:Id}');
  assert.equal(update.missingPayloadRequirements[0].domainResolver, true);
});

test('foreign-root cmdbPath does not add payload to unrelated class webhook', () => {
  const rules = baseRules({
    fields: {
      foreignName: { source: 'foreignName', cmdbPath: 'Other.Name.Value' }
    },
    rules: {
      tagSelectionRules: [
        {
          name: 'foreign tag',
          when: { expression: { operator: 'equals', field: 'className', value: 'Class' } },
          valueField: 'foreignName'
        }
      ]
    }
  });

  const requirements = buildWebhookRequirements(rules, catalog)[0].fields;

  assert.equal(requirements.some(item => item.payloadKey === 'foreignName'), false);
});

test('virtual runtime fields are not serialized into CMDBuild webhook payload', () => {
  const rules = baseRules({
    fields: {
      hostProfile: { source: 'hostProfile', required: true },
      outputProfile: { source: 'outputProfile', required: true }
    },
    rules: {
      templateSelectionRules: [
        {
          name: 'profile template',
          when: { expression: { operator: 'equals', field: 'hostProfile', value: 'class-main' } },
          template: 'Template OS'
        }
      ]
    }
  });

  const requirements = buildWebhookRequirements(rules, catalog)[0].fields;

  assert.equal(requirements.some(item => item.payloadKey === 'hostProfile'), false);
  assert.equal(requirements.some(item => item.payloadKey === 'outputProfile'), false);
});

test('obsolete managed webhooks are proposed for explicit delete only', () => {
  const rules = baseRules();
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [
    currentUpdateWebhook(),
    {
      code: 'cmdbwebhooks2kafka-obsolete-update',
      event: 'card_update_after',
      target: 'Obsolete',
      url: defaultWebhookUrl,
      body: {}
    }
  ]);

  const deleted = operations.find(item => item.code === 'cmdbwebhooks2kafka-obsolete-update');

  assert.equal(deleted.action, 'delete');
  assert.equal(deleted.selected, false);
});

test('foreign managed webhook with same base code is not updated', () => {
  const rules = baseRules();
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [
    {
      code: 'cmdbwebhooks2kafka-class-update',
      event: 'card_update_after',
      target: 'Class',
      method: 'post',
      url: 'http://172.18.0.1:5180/webhooks/cmdbuild',
      body: {
        source: 'cmdbuild',
        managedIdentifier: 'cmdb2monitoring-service-suppression',
        targetTopic: 'service-suppression.cmdb.events.raw',
        className: 'Class',
        eventType: 'update',
        id: '{card:Id}',
        code: '{card:Code}'
      }
    }
  ]);

  assert.equal(operations.length, 1);
  assert.equal(operations[0].action, 'create');
  assert.equal(operations[0].code, 'cmdbwebhooks2kafka-zabbix-host-class-update');
  assert.equal(operations[0].desired.body.managedIdentifier, managedIdentifier);
});

test('foreign managed obsolete webhooks are ignored', () => {
  const rules = baseRules();
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [
    currentUpdateWebhook(),
    {
      code: 'cmdbwebhooks2kafka-obsolete-update',
      event: 'card_update_after',
      target: 'Obsolete',
      body: {
        source: 'cmdbuild',
        managedIdentifier: 'cmdb2monitoring-service-suppression',
        targetTopic: 'service-suppression.cmdb.events.raw'
      }
    }
  ]);

  assert.equal(operations.some(item => item.code === 'cmdbwebhooks2kafka-obsolete-update'), false);
});

test('legacy owned webhooks are replaced by namespaced lifecycle webhooks', () => {
  const rules = baseRules();
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [currentUpdateWebhook()]);
  const create = operations.find(item => item.action === 'create');
  const removeLegacy = operations.find(item => item.action === 'delete');

  assert.ok(create);
  assert.equal(create.code, 'cmdbwebhooks2kafka-zabbix-host-class-update');
  assert.equal(create.desired.body.managedIdentifier, managedIdentifier);
  assert.ok(removeLegacy);
  assert.equal(removeLegacy.code, 'cmdbwebhooks2kafka-class-update');
  assert.equal(removeLegacy.selected, false);
});

test('unmanaged current webhooks are not matched, deleted, or used as defaults', () => {
  const rules = baseRules();
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [
    {
      code: 'other-system-class-update',
      event: 'card_update_after',
      target: 'Class',
      method: 'post',
      url: 'http://foreign.example/webhook',
      headers: { Authorization: 'Bearer foreign' },
      body: {
        source: 'foreign',
        id: '{card:Id}',
        code: '{card:Code}'
      }
    }
  ]);

  assert.equal(operations.length, 1);
  assert.equal(operations[0].action, 'create');
  assert.equal(operations[0].code, 'cmdbwebhooks2kafka-zabbix-host-class-update');
  assert.equal(operations[0].desired.url, defaultWebhookUrl);
  assert.equal(operations.some(item => item.code === 'other-system-class-update'), false);
});

test('new managed webhooks use zabbix host code segment', () => {
  const rules = baseRules();
  const operations = buildCmdbuildWebhookOperations(rules, catalog, []);

  assert.equal(operations.length, 1);
  assert.equal(operations[0].action, 'create');
  assert.equal(operations[0].code, 'cmdbwebhooks2kafka-zabbix-host-class-update');
});

test('configured target URL replaces the URL of an owned webhook', () => {
  const targetUrl = 'https://monitoring-webhook.example.local/webhooks/cmdbuild';
  const operations = buildCmdbuildWebhookOperations(baseRules(), catalog, [
    currentNamespacedUpdateWebhook({ managedIdentifier })
  ], { defaultUrl: targetUrl });
  const update = operations.find(item => item.action === 'update');

  assert.ok(update);
  assert.equal(update.desired.url, targetUrl);
  assert.ok(update.diff.includes('url'));
});

test('webhook planning rejects an absent configured target URL', () => {
  assert.throws(
    () => buildCmdbuildWebhookOperationsImpl(baseRules(), catalog, []),
    /CMDBuild webhook target URL is not configured/
  );
});

test('managed webhooks do not reuse a foreign class placeholder prefix', () => {
  const rules = baseRules({
    fields: {
      addressIp: { source: 'addressIp', cmdbAttribute: 'Address', required: true }
    }
  });
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [
    {
      code: 'cmdbwebhooks2kafka-zabbix-host-other-update',
      event: 'card_update_after',
      target: 'Other',
      method: 'post',
      url: defaultWebhookUrl,
      body: {
        source: 'cmdbuild',
        managedIdentifier,
        className: 'Other',
        eventType: 'update',
        cmdbuildEvent: 'card_update_after',
        id: '{server:Id}'
      },
      active: true
    }
  ]);
  const create = operations.find(item => item.action === 'create');

  assert.ok(create);
  assert.equal(create.code, 'cmdbwebhooks2kafka-zabbix-host-class-update');
  assert.equal(create.desired.body.id, '{card:Id}');
  assert.equal(create.desired.body.addressIp, '{card:Address}');
});

test('managed webhooks replace mismatched placeholder prefix for the target class', () => {
  const rules = baseRules({
    fields: {
      addressIp: { source: 'addressIp', cmdbAttribute: 'Address', required: true }
    }
  });
  const operations = buildCmdbuildWebhookOperations(rules, catalog, [
    currentNamespacedUpdateWebhook({
      id: '{server:Id}',
      code: '{server:Code}',
      hostname: '{server:hostname}',
      addressIp: '{server:Address}'
    })
  ]);
  const update = operations.find(item => item.action === 'update');

  assert.ok(update);
  assert.equal(update.desired.body.id, '{card:Id}');
  assert.equal(update.desired.body.code, '{card:Code}');
  assert.equal(update.desired.body.hostname, '{card:hostname}');
  assert.equal(update.desired.body.addressIp, '{card:Address}');
});

test('authorization header drift is outside normal webhook configuration diff', () => {
  const current = {
    ...currentUpdateWebhook({ managedIdentifier }),
    headers: {
      Authorization: 'Bearer old',
      'X-Webhook-Mode': 'managed'
    }
  };
  const desiredWithNewToken = {
    ...current,
    headers: {
      Authorization: 'Bearer new',
      'X-Webhook-Mode': 'managed'
    }
  };
  const desiredWithHeaderConfigChange = {
    ...current,
    headers: {
      Authorization: 'Bearer old',
      'X-Webhook-Mode': 'manual'
    }
  };

  assert.deepEqual(webhookDiffFields(current, desiredWithNewToken), []);
  assert.deepEqual(webhookDiffFields(current, desiredWithHeaderConfigChange), ['headers']);
});
