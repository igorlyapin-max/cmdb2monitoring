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
  DEPENDENCIES_ADMIN_TOKEN: 'sensitive-test-value-admin',
  DEPENDENCIES_GROUP_ID: worker, CMDBUILD_USERNAME: 'reader', CMDBUILD_PASSWORD: 'sensitive-test-value-reader',
  CMDBUILD_BASE_URL: 'https://cmdb.test/services/rest/v4',
  LOGS_ENABLED: 'false', LOGS_KAFKA_TOPIC: 'test.worker.logs',
  CMDB_WEBHOOKS_TOPIC: 'test.root', KAFKA_BOOTSTRAP_SERVERS: 'broker.test:9093',
  CMDB_DEPENDENCIES_TOPIC: 'test.related', DEPENDENCY_RESULTS_TOPIC: 'test.summary',
  ZABBIX_REQUESTS_TOPIC: 'test.requests', ZABBIX_BINDINGS_TOPIC: 'test.bindings',
  ZABBIX_RESPONSES_TOPIC: 'test.responses', DEPENDENCIES_DLQ_TOPIC: 'test.dlq',
  KAFKA_USERNAME: 'test', KAFKA_PASSWORD: 'sensitive-test-value'
};
function compose(overrides = {}, logging) {
  return {services: {
    'monitoring-ui-api': {environment: {DEPENDENCIES_ADMIN_TOKEN: environment.DEPENDENCIES_ADMIN_TOKEN}},
    [worker]: {environment: {...environment, ...overrides}, logging},
    cmdbwebhooks2kafka: {environment: {Kafka__Topic: 'test.root', Kafka__DependenciesTopic: 'test.related'}},
    cmdbkafka2zabbix: {environment: {Kafka__Input__GroupId: 'custom.converter', Kafka__Input__Topic: 'test.root', Kafka__DependencyResultsTopic: 'test.summary',
      Kafka__Output__Topic: 'test.requests'}},
    zabbixrequests2api: {environment: {DEPENDENCIES_URL:'http://cmdbdependencies2kafka:8080',
      DEPENDENCIES_ADMIN_TOKEN:environment.DEPENDENCIES_ADMIN_TOKEN, Kafka__Input__GroupId: 'custom.writer', Kafka__Input__Topic: 'test.requests',
      Kafka__Output__Topic: 'test.responses', Kafka__BindingOutput__Topic: 'test.bindings'}},
    zabbixbindings2cmdbuild: {environment: {Kafka__Input__GroupId: 'custom.writeback', Kafka__Input__Topic: 'test.bindings'}}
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

test('standard deployment requires an unconditional worker and a dedicated shared admin token', async () => {
  const model = compose({LOGS_ENABLED:'true'});
  const writer = model.services.zabbixrequests2api.environment;
  writer.DEPENDENCIES_ADMIN_TOKEN = 'mismatched';
  await check(model);
  writer.DEPENDENCIES_ADMIN_TOKEN = environment.DEPENDENCIES_ADMIN_TOKEN;
  const ui = model.services['monitoring-ui-api'].environment;
  for (const token of ['', ' ', 'REPLACE_TOKEN', 'secret://org.admin', ' AAPM://org.admin', 'mismatched']) {
    ui.DEPENDENCIES_ADMIN_TOKEN = token;
    await check(model);
    model.services[worker].environment.DEPENDENCIES_ADMIN_TOKEN = token;
    if (token !== 'mismatched') await check(model);
  }
  ui.CMDBUILD_WEBHOOK_BEARER_TOKEN = ui.DEPENDENCIES_ADMIN_TOKEN;
  await check(model);
  delete ui.CMDBUILD_WEBHOOK_BEARER_TOKEN;
  model.services[worker].profiles = ['dependencies'];
  await check(model);
  delete model.services[worker];
  model.services.cmdbwebhooks2kafka.environment.Kafka__DependenciesTopic = '';
  model.services.cmdbkafka2zabbix.environment.Kafka__DependencyResultsTopic = '';
  await check(model);
});

test('effective routes must be enabled and match even with external syslog', async () => {
  const logging = {driver: 'syslog', options: {'syslog-address': 'udp://logs.test:514'}};
  for (const [service, field] of [
    ['cmdbwebhooks2kafka', 'Kafka__Topic'], ['cmdbwebhooks2kafka', 'Kafka__DependenciesTopic'],
    ['cmdbkafka2zabbix', 'Kafka__Input__Topic'], ['cmdbkafka2zabbix', 'Kafka__DependencyResultsTopic'],
    ['zabbixrequests2api', 'Kafka__Input__Topic'], ['zabbixrequests2api', 'Kafka__Output__Topic'],
    ['zabbixrequests2api', 'Kafka__BindingOutput__Topic'], ['zabbixbindings2cmdbuild', 'Kafka__Input__Topic'],
    [worker, 'ZABBIX_BINDINGS_TOPIC'], [worker, 'ZABBIX_REQUESTS_TOPIC']
  ]) {
    const model = compose({}, logging);
    for (const value of ['', 'wrong.topic']) {
      model.services[service].environment[field] = value;
      await check(model);
    }
  }
  await check(compose({DEPENDENCIES_DLQ_TOPIC: 'test.root'}, logging));
  await check(compose({DEPENDENCIES_DLQ_TOPIC: 'test.bindings'}, logging));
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

test('production reserves both standard and effective consumer groups, even with syslog', async () => {
  const logging = {driver: 'syslog', options: {'syslog-address': 'udp://logs.test:514'}};
  for (const group of ['', ' ', ' worker ', 'cmdbkafka2zabbix', 'zabbixrequests2api', 'zabbixbindings2cmdbuild',
    'custom.converter', 'custom.writer', 'custom.writeback']) {
    await check(compose({DEPENDENCIES_GROUP_ID: group}, logging));
  }
  await check(compose({DEPENDENCIES_GROUP_ID: 'custom.worker'}, logging), /configured: syslog/);
});

test('production requires explicit plaintext opt-in for the consumer and startup log producer', async () => {
  const logging = {driver: 'syslog', options: {'syslog-address': 'udp://logs.test:514'}};
  for (const protocol of ['Plaintext', 'SaslPlaintext', 'SASL_PLAINTEXT']) {
    const env = {KAFKA_SECURITY_PROTOCOL: protocol};
    await check(compose(env, logging));
    await check(compose({...env, LOGS_ENABLED: 'true', ALLOW_PLAINTEXT_KAFKA: 'false'}));
    await check(compose({...env, LOGS_ENABLED: 'true', ALLOW_PLAINTEXT_KAFKA: 'true'}), /configured: kafka/);
  }
});

const pam = {
  LOGS_ENABLED: 'true', SECRETS_PROVIDER: 'IndeedPamAapm', PAMURL: 'https://pam.test/api',
  PAMTOKEN: 'sensitive-test-value-token', KAFKA_PASSWORD: 'secret://org.local\\accounts.sensitive-test-value'
};
const configurationOnly = /configured: kafka; secret resolution and delivery not verified/;

test('production requires a clean HTTPS CMDB endpoint before accepting literal or PAM credentials', async () => {
  const logging = {driver: 'syslog', options: {'syslog-address': 'udp://logs.test:514'}};
  for (const url of [undefined, '', 'http://cmdb.test', 'https:cmdb.test', 'https://cmdb.test:0',
    'https://user:sensitive-test-value@cmdb.test', 'https://cmdb.test/?sensitive-test-value',
    'https://cmdb.test/#sensitive-test-value', 'https://cmdb.example.local']) {
    await check(compose({CMDBUILD_BASE_URL: url}, logging));
    await check(compose({...pam, CMDBUILD_TOKEN: 'aapm://accounts.reader', CMDBUILD_BASE_URL: url}));
  }
  await check(compose({...pam, CMDBUILD_BASE_URL: 'https://cmdb.test:8443/services/rest/v4/'}), configurationOnly);
});

test('PAM validates effective references, path and bootstrap without resolving secrets', async () => {
  await check(compose(pam), configurationOnly);
  await check(compose({...pam, PAMTOKEN: '', PAMUSERNAME: 'app', PAMPASSWORD: 'sensitive-test-value',
    CMDBUILD_PASSWORD: 'aapm://accounts.reader'}), configurationOnly);
  for (const ref of ['reader', 'aapm://reader', 'secret://reader']) {
    const alias = {...pam, KAFKA_PASSWORD: '', SASLPASSWORDSECRET: ref, CMDBUILD_TOKEN: 'secret://accounts.reader'};
    await check(compose(alias));
    await check(compose({...alias, PAMDEFAULTACCOUNTPATH: 'org.local\\accounts'}), configurationOnly);
  }
  await check(compose({...pam, KAFKA_PASSWORD: '', SASLPASSWORDSECRET: 'org.local\\accounts.reader'}), configurationOnly);
  for (const overrides of [
    {SECRETS_PROVIDER: 'None'}, {SECRETS_PROVIDER: 'other'}, {PAMURL: 'http://pam.test'},
    {PAMURL: 'https://user:sensitive-test-value@pam.test'}, {PAMURL: 'https:pam.test'}, {PAMURL: ''}, {PAMTOKEN: ''},
    {PAMTOKEN: 'secret://account.token'}, {PAMTOKEN: '', PAMUSERNAME: 'app'},
    {PAMTOKEN: '', PAMUSERNAME: 'app', PAMPASSWORD: 'aapm://account.password'},
    {KAFKA_USERNAME: 'secret://account.user'}, {KAFKA_PASSWORD: 'secret://'},
    {KAFKA_PASSWORD: 'aapm://.reader'}, {KAFKA_PASSWORD: 'secret://account.'},
    {KAFKA_PASSWORD: '', SASLPASSWORDSECRET: 'https://not-a-reference.test'},
    {CMDBUILD_TOKEN: 'secret://missingpath'}, {CMDBUILD_PASSWORD: 'aapm://missingpath'}
  ]) await check(compose({...pam, ...overrides}));
});

test('active PAM settings and parsed account parts must not be deployment placeholders', async () => {
  for (const overrides of [
    {PAMURL: 'https://pam.example.local'}, {PAMURL: 'https://REPLACE_PAM_HOST/api'},
    {PAMTOKEN: 'REPLACE_TOKEN'}, {PAMTOKEN: '', PAMUSERNAME: 'REPLACE_APP', PAMPASSWORD: 'test'},
    {PAMTOKEN: '', PAMUSERNAME: 'app', PAMPASSWORD: 'REPLACE_PASSWORD'},
    {KAFKA_PASSWORD: 'secret://REPLACE_PATH.reader'}, {KAFKA_PASSWORD: 'aapm://accounts.REPLACE_NAME'},
    {KAFKA_PASSWORD: '', SASLPASSWORDSECRET: 'REPLACE_PATH.reader'},
    {KAFKA_PASSWORD: '', SASLPASSWORDSECRET: 'reader', PAMDEFAULTACCOUNTPATH: 'REPLACE_PATH'},
    {CMDBUILD_TOKEN: 'secret://accounts.${ACCOUNT_NAME}'}, {CMDBUILD_PASSWORD: 'aapm://accounts.REPLACE_NAME'}
  ]) await check(compose({...pam, ...overrides}));
  await check(compose({...pam, PAMUSERNAME: 'REPLACE_APP', PAMPASSWORD: 'REPLACE_PASSWORD',
    PAMDEFAULTACCOUNTPATH: 'REPLACE_PATH', SASLPASSWORDSECRET: 'REPLACE_NAME'}), configurationOnly);
});

test('only active credentials require PAM; a non-Kafka sink cannot conceal invalid credentials', async () => {
  const logging = {driver: 'syslog', options: {'syslog-address': 'udp://logs.test:514'}};
  await check(compose({SASLPASSWORDSECRET: 'unused', CMDBUILD_TOKEN: 'sensitive-test-value',
    CMDBUILD_PASSWORD: 'aapm://unused', SECRETS_PROVIDER: 'IndeedPamAapm'}, logging), /configured: syslog/);
  await check(compose({KAFKA_SECURITY_PROTOCOL: 'Ssl', KAFKA_PASSWORD: 'secret://unused'}, logging), /configured: syslog/);
  for (const overrides of [
    {KAFKA_PASSWORD: 'secret://account.password'}, {KAFKA_PASSWORD: '', SASLPASSWORDSECRET: 'account.password'},
    {CMDBUILD_TOKEN: 'aapm://account.token'}, {CMDBUILD_PASSWORD: 'secret://account.password'},
    {CMDBUILD_USERNAME: ''}, {CMDBUILD_PASSWORD: ''}, {KAFKA_PASSWORD: ''}, {KAFKA_USERNAME: ' '}
  ]) await check(compose(overrides, logging));
});

test('Kafka credentials follow worker overrides, then SASL aliases, then the PAM account id', async () => {
  const aliases = {LOGS_ENABLED: 'true', KAFKA_USERNAME: '', KAFKA_PASSWORD: '', SASLUSERNAME: 'app',
    SASLPASSWORD: 'sensitive-test-value', SASLPASSWORDSECRET: 'unused'};
  await check(compose(aliases), configurationOnly);
  await check(compose({...aliases, SASLPASSWORD: 'secret://accounts.reader'}));
  await check(compose({...pam, ...aliases, SASLPASSWORD: 'aapm://accounts.reader'}), configurationOnly);
  await check(compose({...pam, ...aliases, SASLPASSWORD: 'REPLACE_PASSWORD', SASLPASSWORDSECRET: 'accounts.reader'}));
  await check(compose({...aliases, SASLPASSWORD: 'REPLACE_PASSWORD', KAFKA_PASSWORD: 'sensitive-test-value'}), configurationOnly);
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
    {LOGS_KAFKA_TOPIC: 'test.bindings'}, {LOGS_KAFKA_TOPIC: 'test.requests'},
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
