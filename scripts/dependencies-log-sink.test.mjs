import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./validate-production-runtime.sh', import.meta.url));
const worker = 'cmdbdependencies2kafka';
const environment = {
  LOGS_ENABLED: 'false', LOGS_KAFKA_TOPIC: 'test.worker.logs',
  CMDB_WEBHOOKS_TOPIC: 'test.root', KAFKA_BOOTSTRAP_SERVERS: 'broker.test:9093',
  CMDB_DEPENDENCIES_TOPIC: 'test.related', DEPENDENCY_RESULTS_TOPIC: 'test.summary',
  ZABBIX_RESPONSES_TOPIC: 'test.responses', DEPENDENCIES_DLQ_TOPIC: 'test.dlq',
  KAFKA_USERNAME: 'test', KAFKA_PASSWORD: 'sensitive-test-value'
};
function compose(overrides = {}, logging) {
  return {services: {
    [worker]: {environment: {...environment, ...overrides}, logging},
    cmdbwebhooks2kafka: {environment: {Kafka__Topic: 'test.root', Kafka__DependenciesTopic: 'test.related'}},
    cmdbkafka2zabbix: {environment: {Kafka__Input__Topic: 'test.root', Kafka__DependencyResultsTopic: 'test.summary',
      Kafka__Output__Topic: 'test.requests'}},
    zabbixrequests2api: {environment: {Kafka__Input__Topic: 'test.requests', Kafka__Output__Topic: 'test.responses'}}
  }};
}

async function check(model, expected, ...args) {
  const child = spawn('bash', [script, '--production', ...args], {
    env: {PATH: process.env.PATH, LOGS_ENABLED: 'true', SYSLOG_ADDRESS: 'udp://unused.test:514'}
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  child.stdin.end(typeof model === 'string' ? model : JSON.stringify(model));
  const [status] = await once(child, 'close');
  assert.doesNotMatch(output, /sensitive-test-value/);
  assert.equal(status, expected ? 0 : 1, output);
  assert.match(output, expected ?? /ERROR:/);
}

test('disabled profile is exempt only with both routes disabled', async () => {
  const services = {
    cmdbwebhooks2kafka: {environment: {Kafka__DependenciesTopic: ''}},
    cmdbkafka2zabbix: {environment: {Kafka__DependencyResultsTopic: ''}}
  };
  await check({services}, /not applicable/);
  services.cmdbwebhooks2kafka.environment.Kafka__DependenciesTopic = 'test.related';
  await check({services});
  services.cmdbwebhooks2kafka.environment.Kafka__DependenciesTopic = '';
  services.cmdbkafka2zabbix.environment.Kafka__DependencyResultsTopic = 'test.summary';
  await check({services});
});

test('effective routes must be enabled and match even with external syslog', async () => {
  const logging = {driver: 'syslog', options: {'syslog-address': 'udp://logs.test:514'}};
  for (const [service, field] of [
    ['cmdbwebhooks2kafka', 'Kafka__Topic'], ['cmdbwebhooks2kafka', 'Kafka__DependenciesTopic'],
    ['cmdbkafka2zabbix', 'Kafka__Input__Topic'], ['cmdbkafka2zabbix', 'Kafka__DependencyResultsTopic'],
    ['zabbixrequests2api', 'Kafka__Input__Topic'], ['zabbixrequests2api', 'Kafka__Output__Topic']
  ]) {
    const model = compose({}, logging);
    for (const value of ['', 'wrong.topic']) {
      model.services[service].environment[field] = value;
      await check(model);
    }
  }
  await check(compose({DEPENDENCIES_DLQ_TOPIC: 'test.root'}, logging));
  const model = compose({}, logging);
  delete model.services.cmdbkafka2zabbix;
  await check(model);
});

test('KafkaJS bootstrap rejects IPv6 literals independently of the sink', async () => {
  const logging = {driver: 'syslog', options: {'syslog-address': 'udp://logs.test:514'}};
  for (const address of ['[::1]:9092', '::1:9092', 'broker.test:9093,[2001:db8::1]:9093']) {
    await check(compose({KAFKA_BOOTSTRAP_SERVERS: address}, logging));
    await check(compose({KAFKA_BOOTSTRAP_SERVERS: address, LOGS_ENABLED: 'true'}));
  }
  await check(compose({KAFKA_BOOTSTRAP_SERVERS: 'broker.test:9092, 127.0.0.1:9093'}, logging), /configured: syslog/);
});

test('worker console only, inherited flags and other services do not prove a sink', async () => {
  const model = compose({COLLECTOR_ENABLED: 'true'});
  model.services.other = {logging: {driver: 'syslog', options: {'syslog-address': 'tcp://host.test:514'}}};
  await check(model);
  await check(compose({}, {driver: 'json-file'}));
  await check(compose({}, {driver: 'none'}));
});

test('Kafka requires an enabled, non-colliding topic and a configured broker', async () => {
  const enabled = {LOGS_ENABLED: 'true'};
  await check(compose(enabled), /configured: kafka/);
  await check(compose({...enabled, KAFKA_SECURITY_PROTOCOL: 'Ssl', KAFKA_PASSWORD: ''}), /configured: kafka/);
  for (const overrides of [
    {LOGS_ENABLED: 'TRUE'}, {LOGS_KAFKA_TOPIC: '  '}, {LOGS_KAFKA_TOPIC: 'test.root'},
    {CMDB_DEPENDENCIES_TOPIC: 'test.root'}, {KAFKA_SASL_MECHANISM: 'invalid'},
    {KAFKA_BOOTSTRAP_SERVERS: ''}, {KAFKA_BOOTSTRAP_SERVERS: 'kafka01.example.local:9093'},
    {KAFKA_PASSWORD: 'REPLACE_KAFKA_SASL_PASSWORD'}
  ]) await check(compose({...enabled, ...overrides}));
});

test('syslog proof comes from the active worker overlay and its resolved address', async () => {
  const overlay = address => compose({}, {driver: 'syslog', options: {'syslog-address': address}});
  await check(overlay('udp://logs.test:514'), /configured: syslog/);
  for (const address of [undefined, '', 'udp://', 'https://wrong.test:443', '${SYSLOG_ADDRESS}']) {
    await check(overlay(address));
  }
});

test('collector requires a connected route for this worker in the supplied config', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dependencies-sink-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'vector.json');
  const args = ['--collector-config', path];
  const route = async (service, inputs, uri) => writeFile(path, JSON.stringify({
    sources: {worker: {type: 'docker_logs', include_labels: ['com.docker.compose.service=' + service]}},
    sinks: {external: {type: 'http', inputs, uri}}
  }));
  const endpoint = 'https://collector.test/logs';
  await check(compose(), null, ...args);
  await route('other', ['worker'], endpoint);
  await check(compose(), null, ...args);
  await route(worker, ['unrelated'], endpoint);
  await check(compose(), null, ...args);
  await route(worker, ['worker'], '');
  await check(compose(), null, ...args);
  await route(worker, ['worker'], endpoint);
  await check(compose(), /configured: collector/, ...args);
  await check(compose({}, {driver: 'none'}), null, ...args);
});

test('empty or malformed model and unknown arguments fail without echoing input', async () => {
  for (const model of ['', '{"sensitive-test-value":', {}, {services: {}}]) await check(model);
  await check(compose({LOGS_ENABLED: 'true'}), null, '--unknown');
});
