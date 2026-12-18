import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cmdbEndpoint } from '../src/cmdbdependencies2kafka/graph-http.mjs';
import { pamAccount } from '../src/cmdbdependencies2kafka/pam.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = 'cmdbdependencies2kafka';
const bff = 'monitoring-ui-api';
const reference = /^(?:secret|aapm):\/\//i;

function configured(value) {
  return typeof value === 'string' && value.trim() !== '' &&
    !/^\s*REPLACE_|\$\{|\.example\.local\b/i.test(value);
}

function endpoint(value, protocols) {
  if (!configured(value)) return false;
  try {
    const url = new URL(value);
    if (!protocols.includes(url.protocol)) return false;
    if (url.protocol.startsWith('unix')) return url.pathname.startsWith('/') && url.pathname.length > 1;
    return Boolean(url.hostname) && url.port !== '0';
  } catch { return false; }
}

function validRoutes(services) {
  const env = services[worker].environment;
  const ingress = services.cmdbwebhooks2kafka?.environment;
  const converter = services.cmdbkafka2zabbix?.environment;
  const writer = services.zabbixrequests2api?.environment;
  const writeback = services.zabbixbindings2cmdbuild?.environment;
  const topics = [env.CMDB_WEBHOOKS_TOPIC, env.CMDB_DEPENDENCIES_TOPIC, env.DEPENDENCY_RESULTS_TOPIC,
    env.ZABBIX_RESPONSES_TOPIC, env.DEPENDENCIES_DLQ_TOPIC, env.LOGS_KAFKA_TOPIC,
    env.ZABBIX_REQUESTS_TOPIC, env.ZABBIX_BINDINGS_TOPIC];
  if (!topics.every(topic => configured(topic) && /^[a-zA-Z0-9._-]{1,249}$/.test(topic) && topic !== '.' && topic !== '..')
      || new Set(topics).size !== topics.length) return false;
  return ingress?.Kafka__Topic === env.CMDB_WEBHOOKS_TOPIC && converter?.Kafka__Input__Topic === env.CMDB_WEBHOOKS_TOPIC
    && ingress.Kafka__DependenciesTopic === env.CMDB_DEPENDENCIES_TOPIC
    && converter.Kafka__DependencyResultsTopic === env.DEPENDENCY_RESULTS_TOPIC
    && converter.Kafka__Output__Topic === env.ZABBIX_REQUESTS_TOPIC
    && writer?.Kafka__Input__Topic === env.ZABBIX_REQUESTS_TOPIC
    && writer.Kafka__BindingOutput__Topic === env.ZABBIX_BINDINGS_TOPIC
    && writeback?.Kafka__Input__Topic === env.ZABBIX_BINDINGS_TOPIC
    && writer.Kafka__Output__Topic === env.ZABBIX_RESPONSES_TOPIC;
}

function validBrokers(brokers) {
  return typeof brokers === 'string' && brokers.split(',').every(broker => {
    const address = broker.trim();
    const match = /^[\w.-]+:(\d+)$/.exec(address);
    return match && Number(match[1]) > 0 && Number(match[1]) <= 65535;
  });
}

function validGroup(services) {
  const group = services[worker].environment.DEPENDENCIES_GROUP_ID;
  return configured(group) && group === group.trim() &&
    ['cmdbkafka2zabbix', 'zabbixrequests2api', 'zabbixbindings2cmdbuild'].every(name =>
      group !== name && group !== services[name]?.environment?.Kafka__Input__GroupId);
}

function literal(value) {
  return configured(value) && !reference.test(value.trim());
}

function validPamReference(env, value) {
  try {
    const {url, accountPath, accountName} = pamAccount(env, value);
    // The runtime parser checks syntax. Deployment also rejects template placeholders.
    const bootstrap = env.PAMTOKEN?.trim() ? [env.PAMTOKEN] : [env.PAMUSERNAME, env.PAMPASSWORD];
    return [env.PAMURL, url.hostname, accountPath, accountName, ...bootstrap].every(configured);
  } catch { return false; }
}

function validSecret(env, value) {
  return configured(value) && (!reference.test(value.trim()) || validPamReference(env, value));
}

function validCmdb(env) {
  if (!configured(env.CMDBUILD_BASE_URL) || !configured(cmdbEndpoint(env.CMDBUILD_BASE_URL, true)?.hostname)) return false;
  if (env.CMDBUILD_TOKEN?.trim()) return validSecret(env, env.CMDBUILD_TOKEN);
  return literal(env.CMDBUILD_USERNAME) && validSecret(env, env.CMDBUILD_PASSWORD);
}

function validKafka(env) {
  if (!configured(env.KAFKA_BOOTSTRAP_SERVERS)) return false;
  const protocol = (env.KAFKA_SECURITY_PROTOCOL || 'SaslSsl').toLowerCase().replace(/[-_]/g, '');
  if (protocol.endsWith('plaintext') && env.ALLOW_PLAINTEXT_KAFKA !== 'true') return false;
  if (['ssl', 'plaintext'].includes(protocol)) return true;
  const mechanism = (env.KAFKA_SASL_MECHANISM || 'Plain').toLowerCase().replace(/[-_]/g, '');
  const password = env.KAFKA_PASSWORD?.trim() ? env.KAFKA_PASSWORD : env.SASLPASSWORD;
  return ['saslssl', 'saslplaintext'].includes(protocol) && ['plain', 'scramsha256', 'scramsha512'].includes(mechanism) &&
    literal(env.KAFKA_USERNAME || env.SASLUSERNAME) && (password?.trim()
      ? validSecret(env, password) : validPamReference(env, env.SASLPASSWORDSECRET));
}

// Accept a direct Vector docker_logs -> HTTP route, not just an operator affirmation.
function collectorSink(model, collector) {
  const labels = ['com.docker.compose.service=' + worker];
  if (model.name) labels.push('com.docker.compose.project=' + model.name);
  return Object.entries(collector.sources ?? {}).some(([name, source]) =>
    source.type === 'docker_logs' && source.include_labels?.includes(labels[0]) &&
    source.include_labels.every(label => labels.includes(label)) &&
    !source.include_containers && !source.exclude_containers && !source.include_images &&
    Object.values(collector.sinks ?? {}).some(sink => sink.type === 'http' &&
      Array.isArray(sink.inputs) && sink.inputs.includes(name) && endpoint(sink.uri, ['http:', 'https:'])));
}

function logSink(model, collector) {
  const service = model.services[worker];
  const {driver, options = {}} = service.logging ?? {};
  if (service.environment.LOGS_ENABLED === 'true') return 'kafka';
  if (driver === 'syslog' && endpoint(options['syslog-address'], ['udp:', 'tcp:', 'tcp+tls:', 'unix:', 'unixgram:'])) return 'syslog';
  if (collector && [undefined, 'json-file', 'local', 'journald'].includes(driver) && collectorSink(model, collector)) return 'collector';
  return null;
}

function production() {
  // Never echo rendered JSON, parser diagnostics, addresses or credentials.
  let model, collector;
  try {
    const {values} = parseArgs({options: {production: {type: 'boolean'}, 'collector-config': {type: 'string'}}});
    if (!values.production) throw Error();
    model = JSON.parse(readFileSync(0, 'utf8'));
    if (values['collector-config'] !== undefined) collector = JSON.parse(readFileSync(values['collector-config'], 'utf8'));
    const services = model.services;
    if (!services[worker] || services[worker].profiles?.length) {
      console.error('ERROR: cmdbdependencies2kafka must be deployed without a profile.');
      process.exitCode = 1;
      return;
    }
    const env = services[worker].environment;
    const token = env?.DEPENDENCIES_ADMIN_TOKEN;
    const ui = services[bff]?.environment;
    const writer = services.zabbixrequests2api?.environment;
    if (token !== writer?.DEPENDENCIES_ADMIN_TOKEN || writer?.DEPENDENCIES_URL !== 'http://cmdbdependencies2kafka:8080'
        || !configured(token) || reference.test(token.trim()) || token !== ui?.DEPENDENCIES_ADMIN_TOKEN ||
        [ui.CMDBUILD_WEBHOOK_BEARER_TOKEN, ui.MONITORING_UI_RULES_RELOAD_TOKEN, ui.MONITORING_UI_RULES_STATUS_TOKEN].includes(token)) {
      console.error('ERROR: set the same dedicated DEPENDENCIES_ADMIN_TOKEN on the worker, writer and BFF; check DEPENDENCIES_URL.');
      process.exitCode = 1;
      return;
    }
    if (!validGroup(services)) {
      console.error('ERROR: DEPENDENCIES_GROUP_ID must be a dedicated consumer group.');
      process.exitCode = 1;
      return;
    }
    if (!validBrokers(env.KAFKA_BOOTSTRAP_SERVERS)) {
      console.error('ERROR: KafkaJS requires DNS or IPv4 host:port bootstrap addresses.');
      process.exitCode = 1;
      return;
    }
    if (!validRoutes(services)) {
      console.error('ERROR: dependency routes require distinct matching ingress, worker, converter, writer and writeback topics.');
      process.exitCode = 1;
      return;
    }
    // The consumer needs valid Kafka settings even with a non-Kafka log sink.
    if (!validKafka(env)) {
      console.error('ERROR: check worker Kafka broker, TLS policy, SASL credentials and active PAM references.');
      process.exitCode = 1;
      return;
    }
    if (!validCmdb(env)) {
      console.error('ERROR: check worker HTTPS CMDBUILD_BASE_URL, CMDBuild token or username/password and active PAM references.');
      process.exitCode = 1;
      return;
    }
    const sink = logSink(model, collector);
    if (sink) {
      console.log(worker + ' external log sink configured: ' + sink + '; secret resolution and delivery not verified.');
      return;
    }
    console.error('ERROR: ' + worker + ' requires an external log sink: Kafka, syslog overlay or collector.');
  } catch {
    console.error('ERROR: expected --production [--collector-config vector.json] and docker compose config --format json on stdin.');
  }
  process.exitCode = 1;
}

// Render templates only. Do not inherit secrets, profile selectors or local topic overrides.
function compose(variables = {}, syslog = false) {
  const args = ['compose', '--env-file', 'deploy/production.env.example'];
  args.push('-f', 'deploy/compose.production.yml');
  if (syslog) args.push('-f', 'deploy/compose.logging-syslog.yml');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(HOME|PATH|USER|LANG|XDG_RUNTIME_DIR|DOCKER_.*|SNAP.*)$/.test(name)));
  const json = execFileSync('docker', [...args, 'config', '--format', 'json'], {
    cwd: root, encoding: 'utf8', stdio: 'pipe', env: { ...env, ...variables }
  });
  return JSON.parse(json).services;
}

if (process.argv.length > 2) production();
else validateTemplates();

function validateTemplates() {
  assert.throws(() => compose(), /DEPENDENCIES_ADMIN_TOKEN/);
  const secret = {DEPENDENCIES_ADMIN_TOKEN: 'test-only'};
  const defaults = compose(secret);
  const env = defaults[worker].environment;
  assert.equal(env.CMDB_DEPENDENCIES_TOPIC, 'cmdbuild.dependencies');
  assert.equal(env.DEPENDENCY_RESULTS_TOPIC, 'cmdbuild.dependency.results');
  assert.equal(env.DEPENDENCIES_DLQ_TOPIC, 'cmdbuild.dependencies.dlq');
  assert.equal(env.DEPENDENCIES_GROUP_ID, worker);
  assert.equal(env.DEPENDENCIES_ADMIN_TOKEN, secret.DEPENDENCIES_ADMIN_TOKEN);
  assert.equal(env.DEBUG_ENABLED, 'false');
  assert.equal(env.DEBUG_LEVEL, 'Basic');
  assert.equal(env.LOGS_ENABLED, 'false');
  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.ALLOW_PLAINTEXT_KAFKA, 'false');
  assert.equal(env.SECRETS_PROVIDER, 'None');
  for (const key of ['PAMURL','PAMTOKEN','PAMUSERNAME','PAMPASSWORD','PAMDEFAULTACCOUNTPATH','SASLPASSWORDSECRET']) {
    assert.equal(env[key], '', key);
  }
  assert.equal(logSink({services: defaults}), null);
  assert.equal(env.KAFKA_USERNAME, defaults.cmdbkafka2zabbix.environment.SASLUSERNAME);
  assert.equal(env.KAFKA_PASSWORD, defaults.cmdbkafka2zabbix.environment.SASLPASSWORD);

  const overrides = {
    CMDB_WEBHOOKS_TOPIC: 'root.test', CMDB_DEPENDENCIES_TOPIC: 'related.test',
    DEPENDENCY_RESULTS_TOPIC: 'summary.test', ZABBIX_RESPONSES_TOPIC: 'response.test',
    ZABBIX_REQUESTS_TOPIC: 'request.test', ZABBIX_BINDINGS_TOPIC: 'binding.test',
    DEPENDENCIES_DLQ_TOPIC: 'failed.test', LOGS_KAFKA_TOPIC: 'worker.logs.test',
    DEPENDENCIES_ADMIN_TOKEN: 'test-only', DEPENDENCIES_GROUP_ID: 'worker.test',
    KAFKA_BOOTSTRAP_SERVERS: 'broker.test:9093',
    KAFKA_USERNAME: 'worker', KAFKA_PASSWORD: 'test-only', CMDBUILD_TOKEN: 'test-only',
    CMDBUILD_BASE_URL: 'https://cmdb.test/services/rest/v4',
    ALLOW_PLAINTEXT_KAFKA: 'true', SECRETS_PROVIDER: 'IndeedPamAapm',
    PAMURL: 'https://pam.test', PAMTOKEN: 'test-token', PAMUSERNAME: 'app', PAMPASSWORD: 'test-password',
    PAMDEFAULTACCOUNTPATH: 'test.path', SASLPASSWORDSECRET: 'reader',
    CMDBUILD_MAIN_HOST_ID_ATTRIBUTE: 'MainId', CMDBUILD_BINDING_CLASS: 'Bindings',
    LOGS_ENABLED: 'true', DEBUG_ENABLED: 'true', DEBUG_LEVEL: 'Verbose'
  };
  const custom = compose({
    ...overrides, SYSLOG_ADDRESS: 'udp://127.0.0.1:514',
    CONVERSION_RULES_FILE_PATH: 'rules/custom.json', CMDB_WEBHOOK_TECHNICAL_FIELDS: 'MainId,ChangedAt'
  }, true);
  for (const [key, value] of Object.entries(overrides)) assert.equal(custom[worker].environment[key], value, key);
  assert.equal(custom.cmdbwebhooks2kafka.environment.CmdbWebhook__TechnicalFields, 'MainId,ChangedAt');
  assert.equal(custom[worker].logging.driver, 'syslog');
  assert.ok(validKafka(custom[worker].environment) && validCmdb(custom[worker].environment));
  assert.equal(logSink({services: custom}), 'kafka');
  assert.equal(logSink({services: compose({...secret, SYSLOG_ADDRESS: 'udp://127.0.0.1:514'}, true)}), 'syslog');

  const implicit = compose({...secret, CMDB_DEPENDENCIES_TOPIC: '', DEPENDENCY_RESULTS_TOPIC: '',
    SECRETS_PROVIDER: 'IndeedPamAapm', PAMURL: 'https://pam.test', PAMTOKEN: 'test-token',
    PAMDEFAULTACCOUNTPATH: 'test.path', SASLUSERNAME: 'reader', SASLPASSWORD: '', SASLPASSWORDSECRET: 'reader',
    KAFKA_BOOTSTRAP_SERVERS: 'broker.test:9093', CMDBUILD_TOKEN: 'aapm://reader',
    CMDBUILD_BASE_URL: 'https://cmdb.test/services/rest/v4'});
  const pam = implicit[worker].environment;
  assert.equal(pam.KAFKA_USERNAME, 'reader');
  assert.equal(pam.KAFKA_PASSWORD, '');
  assert.equal(pam.SASLPASSWORDSECRET, 'reader');
  assert.ok(validKafka(pam) && validCmdb(pam));
  assert.equal(implicit.cmdbkafka2zabbix.environment.Secrets__IndeedPamAapm__DefaultAccountPath, pam.PAMDEFAULTACCOUNTPATH);
  assert.equal(implicit[bff].environment.PAMDEFAULTACCOUNTPATH, pam.PAMDEFAULTACCOUNTPATH);
  for (const services of [defaults, custom, implicit]) {
    const w = services[worker];
    const e = w.environment;
    assert.ok(validBrokers(e.KAFKA_BOOTSTRAP_SERVERS));
    assert.ok(validRoutes(services));
    const ui = services[bff].environment;
    const converter = services.cmdbkafka2zabbix.environment;
    const ingress = services.cmdbwebhooks2kafka.environment;
    assert.equal(w.build, undefined);
    assert.ok(w.image.endsWith('/cmdb2monitoring/cmdbdependencies2kafka:REPLACE_WITH_VERSION_FROM_ROOT_VERSION_FILE'));
    assert.equal(w.deploy.replicas, 1);
    assert.equal(e.PORT, '8080');
    assert.equal(e.HOST, '0.0.0.0');
    assert.deepEqual(w.healthcheck.test, ['CMD', 'node', '/app/scripts/ready.mjs']);
    assert.deepEqual(services[bff].healthcheck.test, w.healthcheck.test);
    assert.equal(w.ports, undefined);
    assert.equal(w.profiles, undefined);
    for (const name of Object.keys(defaults)) assert.deepEqual(services[name].ports, defaults[name].ports);
    const rules = name => services[name].volumes.find(v => v.target === '/app/rules');
    assert.equal(rules(worker).source, rules('cmdbkafka2zabbix').source);
    assert.equal(rules(worker).source, rules(bff).source);
    assert.equal(rules(worker).read_only, true);
    assert.equal(e.RULES_PATH, '/app/' + converter.ConversionRules__RulesFilePath);
    assert.equal(e.RULES_PATH, '/app/' + ui.RULES_ACTIVE_FILE_PATH);
    assert.equal(e.STATE_DIR, '/app/state');
    assert.ok(w.volumes.some(v => v.target === e.STATE_DIR && v.type === 'volume' && v.source === worker + '-state' && !v.read_only));
    assert.equal(ui.DEPENDENCIES_URL, 'http://cmdbdependencies2kafka:8080');
    assert.equal(ui.DEPENDENCIES_ADMIN_TOKEN, e.DEPENDENCIES_ADMIN_TOKEN);
    assert.equal(services.zabbixrequests2api.environment.DEPENDENCIES_URL, ui.DEPENDENCIES_URL);
    assert.equal(services.zabbixrequests2api.environment.DEPENDENCIES_ADMIN_TOKEN, e.DEPENDENCIES_ADMIN_TOKEN);
    assert.deepEqual(Object.keys(services).filter(s => 'DEPENDENCIES_ADMIN_TOKEN' in (services[s].environment ?? {})).sort(), [worker, bff, 'zabbixrequests2api']);
    assert.equal(e.CMDBUILD_SOURCE_ID, converter.ConversionRules__SourceId);
    assert.equal(e.CMDBUILD_BINDING_CLASS, ingress.CmdbWebhook__BindingClassName);
    assert.equal(e.CMDBUILD_MAIN_HOST_ID_ATTRIBUTE, services.zabbixbindings2cmdbuild.environment.Cmdbuild__MainHostIdAttributeName);
    assert.equal(e.CMDB_WEBHOOKS_TOPIC, converter.Kafka__Input__Topic);
    assert.equal(e.CMDB_DEPENDENCIES_TOPIC, ingress.Kafka__DependenciesTopic);
    assert.equal(e.DEPENDENCY_RESULTS_TOPIC, converter.Kafka__DependencyResultsTopic);
    assert.equal(e.ZABBIX_RESPONSES_TOPIC, services.zabbixrequests2api.environment.Kafka__Output__Topic);
    assert.ok(validGroup(services));
    assert.ok(JSON.parse(ui.MONITORING_UI_HEALTH_ENDPOINTS_JSON).some(item => item.Name === worker && item.Url === ui.DEPENDENCIES_URL + '/ready'));
    const topics = JSON.parse(ui.MONITORING_UI_EVENTS_TOPICS_JSON).map(item => item.Name);
    assert.equal(new Set(topics).size, topics.length);
    for (const name of [e.CMDB_DEPENDENCIES_TOPIC, e.DEPENDENCY_RESULTS_TOPIC, e.DEPENDENCIES_DLQ_TOPIC, e.LOGS_KAFKA_TOPIC]) {
      assert.ok(topics.includes(name), name);
    }
  }
  console.log('Dependency Compose contracts passed: standard deployment, required token, defaults, overrides + syslog. Deployment not checked.');
}
