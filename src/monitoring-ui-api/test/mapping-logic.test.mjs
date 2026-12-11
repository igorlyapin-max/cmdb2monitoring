import assert from 'node:assert/strict';
import { hostNameFields, renderHostNamePattern } from '../public/lib/host-naming.js';
import test from 'node:test';

test('host naming resolves text and fallback without inventing missing values', () => {
  const pattern = 'edge-${brlCIName|Code}';
  assert.deepEqual(hostNameFields(pattern), ['brlCIName', 'Code']);
  assert.equal(renderHostNamePattern(pattern, field => ({ brlCIName: ' ', Code: 'Device-1' })[field]), 'edge-Device-1');
  assert.equal(renderHostNamePattern(pattern, () => null), '');
  assert.equal(hostNameFields('${Code||other}'), null);
});

import {
  classHasHostProfile,
  disambiguateSourceFieldKey,
  dynamicTagNameForField,
  dynamicTargetForField,
  dynamicZabbixTargetAllowed,
  ensureMinimalHostProfileForClass,
  hostProfileAppliesToClass,
  interfaceAddressCompatibilityIssue,
  interfaceAddressTargetForForm,
  isDynamicFromLeafTarget,
  minimalHostProfileInterfaceMode,
  nextRulesVersion,
  removeHostProfileAndDependentConfiguration,
  replaceHostProfileAddressFieldForClass,
  ruleClassConditions,
  sourceFieldTemplate,
  sourceFieldAddressKind,
  sourceFieldCanUseCatalogAttribute,
  sourceFieldKeyForCmdbPath,
  sourceFieldLabelForCmdbPath,
  sourceFieldMayReturnMultiple
} from '../public/lib/mapping-logic.js';

test('sourceFieldAddressKind recognizes IP fields by validation regex', () => {
  assert.equal(sourceFieldAddressKind('primaryAddress', {
    validationRegex: '^(?:(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\\.){3}(?:25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$'
  }), 'ip');
});

test('sourceFieldAddressKind recognizes DNS fields by alias and metadata', () => {
  assert.equal(sourceFieldAddressKind('host_name', { source: 'FQDN' }), 'dns');
  assert.equal(sourceFieldAddressKind('dns_name', {}), 'dns');
});

test('sourceFieldAddressKind classifies lookup and reference leaves before address heuristics', () => {
  assert.equal(sourceFieldAddressKind('AddressState', { type: 'lookup', lookupType: 'AddressState' }), 'lookup');
  assert.equal(sourceFieldAddressKind('AddressRef', { type: 'reference', source: 'IPAddress' }), 'reference');
});

test('sourceFieldAddressKind uses cmdbPath leaf instead of reference root', () => {
  assert.equal(sourceFieldAddressKind('ipaddressIpAddr', {
    cmdbPath: 'serveri.ipaddress.ipAddr',
    type: 'ipAddress'
  }), 'ip');
  assert.equal(sourceFieldAddressKind('ipaddressCode', {
    cmdbPath: 'serveri.ipaddress.Code',
    type: 'string'
  }), 'unknown');
  assert.equal(sourceFieldAddressKind('mgmtIpAddr', {
    cmdbPath: 'serveri.mgmt.ipAddr',
    type: 'ipAddress'
  }), 'ip');
});

test('interfaceAddressCompatibilityIssue blocks IP-looking fields in DNS target', () => {
  assert.deepEqual(
    interfaceAddressCompatibilityIssue('ipAddress', { source: 'ip_address' }, 'interfaceAddress', { mode: 'dns' }),
    { code: 'ipFieldForDnsTarget', params: { field: 'ipAddress' } });
});

test('interfaceAddressCompatibilityIssue blocks DNS-looking fields in IP target', () => {
  assert.deepEqual(
    interfaceAddressCompatibilityIssue('dnsName', { source: 'fqdn' }, 'interfaceAddress', { mode: 'ip' }),
    { code: 'dnsFieldForIpTarget', params: { field: 'dnsName' } });
});

test('interfaceAddressCompatibilityIssue blocks unconfirmed address fields', () => {
  assert.deepEqual(
    interfaceAddressCompatibilityIssue('Room', { source: 'Room' }, 'interfaceAddress', { mode: 'ip' }),
    { code: 'unknownFieldForInterfaceTarget', params: { field: 'Room', target: 'IP' } });
});

test('interfaceAddressCompatibilityIssue allows matching IP and DNS targets', () => {
  assert.equal(interfaceAddressCompatibilityIssue('ipAddress', { source: 'ip_address' }, 'interfaceAddress', { mode: 'ip' }), null);
  assert.equal(interfaceAddressCompatibilityIssue('dnsName', { source: 'fqdn' }, 'interfaceAddress', { mode: 'dns' }), null);
});

test('interfaceAddressTargetForForm keeps target identity independent from selected leaf', () => {
  assert.deepEqual(interfaceAddressTargetForForm({ mode: 'dns', valueField: 'hostname' }), { mode: 'dns' });
  assert.deepEqual(interfaceAddressTargetForForm({ mode: 'ip', valueField: 'ipaddressIpAddr' }), { mode: 'ip' });
});

test('sourceFieldMayReturnMultiple blocks domain collections unless collectionMode is first', () => {
  assert.equal(sourceFieldMayReturnMultiple({ cmdbPath: 'Class.{domain:Endpoint}.AddressValue' }), true);
  assert.equal(sourceFieldMayReturnMultiple({
    cmdbPath: 'Class.{domain:Endpoint}.AddressValue',
    resolve: { collectionMode: 'first' }
  }), false);
});

test('source field key disambiguation scopes same leaf names to CMDBuild class paths', () => {
  const sourceFields = {
    hostname: {
      source: 'hostname',
      cmdbAttribute: 'hostname',
      cmdbPath: 'serveri.hostname'
    },
    ipaddressIpAddr: {
      source: 'ipaddress',
      cmdbAttribute: 'ipaddress',
      cmdbPath: 'serveri.ipaddress.ipAddr'
    }
  };

  assert.equal(sourceFieldKeyForCmdbPath('ApplicG.hostname'), 'applicGHostname');
  assert.equal(sourceFieldKeyForCmdbPath('ApplicG.{domain:IS}.Name'), 'applicGDomainISName');
  assert.equal(disambiguateSourceFieldKey('hostname', { cmdbPath: 'ApplicG.hostname' }, sourceFields), 'applicGHostname');
  assert.equal(disambiguateSourceFieldKey('ipaddressIpAddr', { cmdbPath: 'ApplicG.ipaddress.ipAddr' }, sourceFields), 'applicGIpaddressIpAddr');
  assert.equal(disambiguateSourceFieldKey('hostname', { cmdbPath: 'serveri.hostname' }, sourceFields), 'hostname');
});

test('source field labels render cmdbPath as an operator-facing path', () => {
  assert.equal(sourceFieldLabelForCmdbPath('routeCore.mgmt.ipAddr'), 'mgmt -> ipAddr / routeCore');
  assert.equal(sourceFieldLabelForCmdbPath('ApplicG.{domain:IS}.Name'), 'domain IS -> Name / ApplicG');
});

test('nextRulesVersion refreshes timestamp and keeps semantic suffix', () => {
  const now = new Date(2026, 4, 8, 14, 25, 3);
  assert.equal(
    nextRulesVersion('2026.05.04-1938-test15-profile-ip-leaf-fix', 'rules', now),
    '2026.05.08-142503-test15-profile-ip-leaf-fix');
});

test('nextRulesVersion falls back to rules name when current version has no suffix', () => {
  const now = new Date(2026, 4, 8, 14, 25, 3);
  assert.equal(
    nextRulesVersion('', 'CMDBuild to Zabbix Rules', now),
    '2026.05.08-142503-cmdbuild-to-zabbix-rules');
});

test('removing a last class profile prunes only unreachable class configuration', () => {
  const rules = {
    source: {
      entityClasses: ['tkm_thinCl', 'tkm_kkm'],
      fields: {
        thinAddress: { cmdbPath: 'tkm_thinCl.TKM_IPAddress.IpAddr' },
        kkmReason: { cmdbPath: 'tkm_kkm.brlActualityReason' },
        sharedLabel: { source: 'Description' }
      }
    },
    hostProfiles: [
      { name: 'thin-main', when: { expression: { operator: 'equals', field: 'className', value: 'tkm_thinCl' } }, interfaces: [{ valueField: 'thinAddress' }] },
      { name: 'kkm-main', when: { expression: { operator: 'equals', field: 'className', value: 'tkm_kkm' } }, interfaces: [{ valueField: 'kkmReason' }] }
    ],
    templateSelectionRules: [
      { name: 'kkm-template', when: { expression: { operator: 'all', items: [{ operator: 'equals', field: 'hostProfile', value: 'kkm-main' }] } } }
    ],
    eventRoutingRules: [],
    t4Templates: {
      hostCreateJsonRpcRequestLines: ['<#= Model.Source("thinAddress") #>']
    }
  };

  const removed = removeHostProfileAndDependentConfiguration(rules, 'kkm-main');

  assert.deepEqual(removed.removedClasses, ['tkm_kkm']);
  assert.equal(removed.removedRules, 1);
  assert.deepEqual(removed.removedFields, ['kkmReason']);
  assert.deepEqual(rules.source.entityClasses, ['tkm_thinCl']);
  assert.deepEqual(Object.keys(rules.source.fields).sort(), ['sharedLabel', 'thinAddress']);
  assert.deepEqual(rules.hostProfiles.map(profile => profile.name), ['thin-main']);
});

test('removing one of several profiles for a class does not report that class as deleted', () => {
  const rules = {
    source: {
      entityClasses: ['ARM'],
      fields: { armAddress: { cmdbPath: 'ARM.Address' } }
    },
    hostProfiles: [
      {
        name: 'arm-main',
        when: { expression: { operator: 'equals', field: 'className', value: 'ARM' } }
      },
      {
        name: 'arm-snmp',
        when: { expression: { operator: 'equals', field: 'className', value: 'ARM' } }
      }
    ],
    templateSelectionRules: [{
      name: 'arm-template',
      when: { expression: { operator: 'equals', field: 'hostProfile', value: 'arm-main' } }
    }]
  };

  const removed = removeHostProfileAndDependentConfiguration(rules, 'arm-main');

  assert.deepEqual(removed.affectedClasses, ['ARM']);
  assert.deepEqual(removed.removedClasses, []);
  assert.deepEqual(rules.source.entityClasses, ['ARM']);
  assert.deepEqual(Object.keys(rules.source.fields), ['armAddress']);
  assert.deepEqual(rules.hostProfiles.map(profile => profile.name), ['arm-snmp']);
});

test('source field catalog attribute compatibility rejects raw reference ids', () => {
  const referenceAttribute = { name: 'ipaddress', type: 'reference', targetClass: 'IpAddress' };
  const stringAttribute = { name: 'hostname', type: 'string' };

  assert.equal(sourceFieldCanUseCatalogAttribute(referenceAttribute, { source: 'ip_address' }), false);
  assert.equal(sourceFieldCanUseCatalogAttribute(referenceAttribute, { cmdbPath: 'serveri.ipaddress.ipAddr' }), true);
  assert.equal(sourceFieldCanUseCatalogAttribute(stringAttribute, { source: 'hostname' }), true);
});

test('ensureMinimalHostProfileForClass creates an IP profile for a new class', () => {
  const rules = { hostProfiles: [] };
  const result = ensureMinimalHostProfileForClass(rules, 'Server', 'ipAddress', { source: 'ip_address' }, { mode: 'ip' });

  assert.equal(result.created, true);
  assert.equal(result.profileName, 'server-main');
  assert.equal(rules.hostProfiles.length, 1);
  assert.equal(rules.hostProfiles[0].isMainProfile, true);
  assert.equal(rules.hostProfiles[0].createOnUpdateWhenMissing, true);
  assert.deepEqual(rules.hostProfiles[0].when, {
    expression: { operator: 'equals', field: 'className', value: 'Server' }
  });
  assert.deepEqual(rules.hostProfiles[0].interfaces[0], {
    name: 'server-main-agent-ip',
    priority: 10,
    interfaceProfileRef: 'agent',
    mode: 'ip',
    valueField: 'ipAddress',
    when: { expression: { operator: 'exists', field: 'ipAddress' } }
  });
});

test('ensureMinimalHostProfileForClass uses DNS mode when target is DNS', () => {
  const rules = { hostProfiles: [] };
  const result = ensureMinimalHostProfileForClass(rules, 'DnsOnlyCI', 'dnsName', { source: 'fqdn' }, { mode: 'dns' });

  assert.equal(result.created, true);
  assert.equal(rules.hostProfiles[0].interfaces[0].mode, 'dns');
  assert.equal(rules.hostProfiles[0].interfaces[0].valueField, 'dnsName');
});

test('ensureMinimalHostProfileForClass does not create a profile when one already matches', () => {
  const rules = {
    hostProfiles: [
      {
        name: 'existing',
        when: { expression: { operator: 'equals', field: 'className', value: 'Server' } }
      }
    ]
  };

  const result = ensureMinimalHostProfileForClass(rules, 'Server', 'ipAddress', { source: 'ip_address' }, { mode: 'ip' });
  assert.equal(result.created, false);
  assert.equal(rules.hostProfiles.length, 1);
});

test('ensureMinimalHostProfileForClass can explicitly create an additional profile', () => {
  const rules = {
    hostProfiles: [
      {
        name: 'serveri-main',
        when: { expression: { operator: 'equals', field: 'className', value: 'serveri' } }
      }
    ]
  };

  const result = ensureMinimalHostProfileForClass(
    rules,
    'serveri',
    'mgmtIpAddr',
    { cmdbPath: 'serveri.mgmt.ipAddr', type: 'ipAddress' },
    { mode: 'ip' },
    { forceAdditional: true, profileName: 'serveri-mgmt' });

  assert.equal(result.created, true);
  assert.equal(result.additional, true);
  assert.equal(result.profileName, 'serveri-mgmt');
  assert.equal(rules.hostProfiles.length, 2);
  assert.equal(rules.hostProfiles[1].isMainProfile, false);
  assert.deepEqual(rules.hostProfiles[1].hostNaming, { host: '${Code}' });
  assert.deepEqual(rules.hostProfiles[1].when.expression, {
    operator: 'all',
    items: [
      { operator: 'equals', field: 'className', value: 'serveri' },
      {
        operator: 'any',
        items: [
          { operator: 'exists', field: 'mgmtIpAddr' },
          { operator: 'equals', field: 'eventType', value: 'delete' }
        ]
      }
    ]
  });
  assert.equal(rules.hostProfiles[1].interfaces[0].valueField, 'mgmtIpAddr');
});

test('replaceHostProfileAddressFieldForClass rewrites class-scoped invalid interface fields', () => {
  const rules = {
    source: {
      fields: {
        ipAddress: { source: 'ip_address', validationRegex: '^(?:\\d{1,3}\\.){3}\\d{1,3}$' },
        ipaddressIpAddr: { cmdbPath: 'serveri.ipaddress.ipAddr', type: 'ipAddress' }
      }
    },
    hostProfiles: [
      {
        name: 'serveri-main',
        when: { expression: { operator: 'equals', field: 'className', value: 'serveri' } },
        interfaces: [
          {
            name: 'agent',
            mode: 'ip',
            valueField: 'ipAddress',
            when: { expression: { operator: 'exists', field: 'ipAddress' } }
          }
        ]
      },
      {
        name: 'server-main',
        when: { expression: { operator: 'equals', field: 'className', value: 'Server' } },
        interfaces: [
          {
            name: 'agent',
            mode: 'ip',
            valueField: 'ipAddress',
            when: { expression: { operator: 'exists', field: 'ipAddress' } }
          }
        ]
      }
    ]
  };

  const result = replaceHostProfileAddressFieldForClass(
    rules,
    'serveri',
    'ipaddressIpAddr',
    rules.source.fields.ipaddressIpAddr,
    { mode: 'ip' },
    { shouldReplace: currentField => currentField === 'ipAddress' });

  assert.deepEqual(result, { changed: true, count: 1, profiles: ['serveri-main'] });
  assert.equal(rules.hostProfiles[0].interfaces[0].valueField, 'ipaddressIpAddr');
  assert.equal(rules.hostProfiles[0].interfaces[0].when.expression.field, 'ipaddressIpAddr');
  assert.equal(rules.hostProfiles[1].interfaces[0].valueField, 'ipAddress');
});

test('ensureMinimalHostProfileForClass uses selected interface profile options', () => {
  const rules = { hostProfiles: [] };
  const result = ensureMinimalHostProfileForClass(
    rules,
    'NetworkDevice',
    'mgmtDns',
    { source: 'FQDN' },
    { mode: 'dns' },
    { profileName: 'network-device-mgmt', interfaceProfileRef: 'snmp', createOnUpdateWhenMissing: false });

  assert.equal(result.created, true);
  assert.equal(rules.hostProfiles[0].isMainProfile, true);
  assert.equal(rules.hostProfiles[0].createOnUpdateWhenMissing, false);
  assert.equal(rules.hostProfiles[0].interfaces[0].name, 'network-device-mgmt-snmp-dns');
  assert.equal(rules.hostProfiles[0].interfaces[0].interfaceProfileRef, 'snmp');
});

test('disabled profiles do not satisfy class matching and can be replaced', () => {
  const rules = {
    hostProfiles: [
      {
        name: 'disabled',
        enabled: false,
        when: { expression: { operator: 'equals', field: 'className', value: 'Server' } }
      }
    ]
  };

  assert.equal(classHasHostProfile(rules, 'Server'), false);
  const result = ensureMinimalHostProfileForClass(rules, 'Server', 'ipAddress', { source: 'ip_address' }, { mode: 'ip' });
  assert.equal(result.created, true);
  assert.equal(result.profileName, 'server-main');
  assert.equal(rules.hostProfiles.length, 2);
});

test('hostProfileAppliesToClass supports class regex alternatives and global profiles', () => {
  assert.equal(hostProfileAppliesToClass({
    when: { expression: { operator: 'regex', field: 'className', pattern: '(?i)^(Server|NetworkDevice)$' } }
  }, 'NetworkDevice'), true);

  assert.equal(hostProfileAppliesToClass({ name: 'global' }, 'AnyConcreteClass'), true);
});

test('ruleClassConditions derives concrete classes from anchored class regex conditions', () => {
  assert.deepEqual(ruleClassConditions({
    when: {
      expression: {
        operator: 'all',
        items: [
          { operator: 'regex', field: 'className', pattern: '(?i)^(ARM|Printer)$' },
          { operator: 'exists', field: 'ipAddress' }
        ]
      }
    }
  }), ['ARM', 'Printer']);

  assert.deepEqual(ruleClassConditions({
    when: { expression: { operator: 'regex', field: 'className', pattern: '(?i)^ARM.*$' } }
  }), []);
});

test('minimalHostProfileInterfaceMode returns empty mode for non-address leaves', () => {
  assert.equal(minimalHostProfileInterfaceMode('Location', { source: 'Room' }, {}), '');
});

test('dynamicZabbixTargetAllowed is explicit for tags and host groups only', () => {
  const runtime = {
    zabbix: {
      allowDynamicTagsFromCmdbLeaf: true,
      allowDynamicHostGroupsFromCmdbLeaf: false
    }
  };

  assert.equal(dynamicZabbixTargetAllowed('tags', runtime), true);
  assert.equal(dynamicZabbixTargetAllowed('hostGroups', runtime), false);
  assert.equal(dynamicZabbixTargetAllowed('templates', runtime), false);
  assert.equal(dynamicZabbixTargetAllowed('interfaces', runtime), false);
});

test('dynamicTargetForField serializes explicit dynamic targets', () => {
  assert.deepEqual(dynamicTargetForField('hostGroups', 'environment'), {
    targetMode: 'dynamicFromLeaf',
    valueField: 'environment',
    createIfMissing: true,
    nameTemplate: '<#= Model.Source("environment") #>'
  });

  assert.deepEqual(dynamicTargetForField('tags', 'lifecycleState'), {
    targetMode: 'dynamicFromLeaf',
    valueField: 'lifecycleState',
    createIfMissing: true,
    tag: 'cmdb.lifecycle.state',
    valueTemplate: '<#= Model.Source("lifecycleState") #>'
  });
});

test('dynamic target helpers identify dynamicFromLeaf and escape templates', () => {
  assert.equal(isDynamicFromLeafTarget({ targetMode: 'dynamicFromLeaf' }), true);
  assert.equal(isDynamicFromLeafTarget({ targetMode: 'static' }), false);
  assert.equal(dynamicTagNameForField('Address State'), 'cmdb.address.state');
  assert.equal(sourceFieldTemplate('quoted"field'), '<#= Model.Source("quoted\\"field") #>');
});
