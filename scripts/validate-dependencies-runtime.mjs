import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const worker = 'cmdbdependencies2kafka';
const bff = 'monitoring-ui-api';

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
  const topics = [env.CMDB_WEBHOOKS_TOPIC, env.CMDB_DEPENDENCIES_TOPIC, env.DEPENDENCY_RESULTS_TOPIC,
    env.ZABBIX_RESPONSES_TOPIC, env.DEPENDENCIES_DLQ_TOPIC, env.LOGS_KAFKA_TOPIC, converter?.Kafka__Output__Topic];
  if (!topics.every(topic => configured(topic) && /^[a-zA-Z0-9._-]{1,249}$/.test(topic) && topic !== '.' && topic !== '..')
      || new Set(topics).size !== topics.length) return false;
  return ingress?.Kafka__Topic === env.CMDB_WEBHOOKS_TOPIC && converter.Kafka__Input__Topic === env.CMDB_WEBHOOKS_TOPIC
    && ingress.Kafka__DependenciesTopic === env.CMDB_DEPENDENCIES_TOPIC
    && converter.Kafka__DependencyResultsTopic === env.DEPENDENCY_RESULTS_TOPIC
    && writer?.Kafka__Input__Topic === converter.Kafka__Output__Topic
    && writer.Kafka__Output__Topic === env.ZABBIX_RESPONSES_TOPIC;
}

function validBrokers(brokers) {
  return typeof brokers === 'string' && brokers.split(',').every(broker => {
    const address = broker.trim();
    const match = /^[\w.-]+:(\d+)$/.exec(address);
    return match && Number(match[1]) > 0 && Number(match[1]) <= 65535;
  });
}

function kafkaSink(env) {
  if (env.LOGS_ENABLED !== 'true' || !configured(env.KAFKA_BOOTSTRAP_SERVERS)) return false;
  const protocol = (env.KAFKA_SECURITY_PROTOCOL || 'SaslSsl').toLowerCase().replace(/[-_]/g, '');
  if (['ssl', 'plaintext'].includes(protocol)) return true;
  const mechanism = (env.KAFKA_SASL_MECHANISM || 'Plain').toLowerCase().replace(/[-_]/g, '');
  return ['saslssl', 'saslplaintext'].includes(protocol) && ['plain', 'scramsha256', 'scramsha512'].includes(mechanism) &&
    configured(env.KAFKA_USERNAME) && configured(env.KAFKA_PASSWORD);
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
  if (kafkaSink(service.environment)) return 'kafka';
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
    if (!Object.hasOwn(services, worker)) {
      if (services.cmdbwebhooks2kafka?.environment?.Kafka__DependenciesTopic !== '' ||
          services.cmdbkafka2zabbix?.environment?.Kafka__DependencyResultsTopic !== '') throw Error();
      console.log('Dependency sink not applicable: profile and routes disabled.');
      return;
    }
    if (!validBrokers(services[worker]?.environment?.KAFKA_BOOTSTRAP_SERVERS)) {
      console.error('ERROR: KafkaJS requires DNS or IPv4 host:port bootstrap addresses.');
      process.exitCode = 1;
      return;
    }
    if (!validRoutes(services)) {
      console.error('ERROR: dependency routes require distinct matching ingress, worker, converter and writer topics.');
      process.exitCode = 1;
      return;
    }
    const sink = logSink(model, collector);
    if (sink) {
      console.log(worker + ' external log sink configured: ' + sink);
      return;
    }
    console.error('ERROR: ' + worker + ' requires an external log sink: Kafka, syslog overlay or collector.');
  } catch {
    console.error('ERROR: expected --production [--collector-config vector.json] and docker compose config --format json on stdin.');
  }
  process.exitCode = 1;
}

// Render templates only. Do not inherit secrets, profile selectors or local topic overrides.
function compose(enabled, variables = {}, syslog = false) {
  const args = ['compose', '--env-file', 'deploy/production.env.example'];
  if (enabled) args.push('--env-file', 'deploy/dependencies.env.example');
  args.push('-f', 'deploy/compose.production.yml');
  if (syslog) args.push('-f', 'deploy/compose.logging-syslog.yml');
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(HOME|PATH|USER|LANG|XDG_RUNTIME_DIR|DOCKER_.*|SNAP.*)$/.test(name)));
  const json = execFileSync('docker', [...args, 'config', '--format', 'json'], {
    cwd: root, encoding: 'utf8', env: { ...env, ...variables }
  });
  return JSON.parse(json).services;
}

if (process.argv.length > 2) production();
else validateTemplates();

function validateTemplates() {
  const base = compose(false);
  assert.ok(!base[worker]);
  assert.equal(base.cmdbwebhooks2kafka.environment.Kafka__DependenciesTopic, '');
  assert.equal(base.cmdbkafka2zabbix.environment.Kafka__DependencyResultsTopic, '');
  assert.equal(base[bff].environment.DEPENDENCIES_ADMIN_TOKEN, '');
  assert.ok(!JSON.parse(base[bff].environment.MONITORING_UI_HEALTH_ENDPOINTS_JSON).some(item => item.Name === worker));
  assert.ok(!JSON.parse(base[bff].environment.MONITORING_UI_EVENTS_TOPICS_JSON).some(item => item.Service === worker));

  const defaults = compose(true);
  const env = defaults[worker].environment;
  assert.equal(env.CMDB_DEPENDENCIES_TOPIC, 'cmdbuild.dependencies');
  assert.equal(env.DEPENDENCY_RESULTS_TOPIC, 'cmdbuild.dependency.results');
  assert.equal(env.DEPENDENCIES_DLQ_TOPIC, 'cmdbuild.dependencies.dlq');
  assert.equal(env.DEPENDENCIES_GROUP_ID, worker);
  assert.equal(env.DEPENDENCIES_ADMIN_TOKEN, '');
  assert.equal(env.DEBUG_ENABLED, 'false');
  assert.equal(env.DEBUG_LEVEL, 'Basic');
  assert.equal(env.LOGS_ENABLED, 'false');
  assert.equal(logSink({services: defaults}), null);
  assert.equal(env.KAFKA_USERNAME, defaults.cmdbkafka2zabbix.environment.SASLUSERNAME);
  assert.equal(env.KAFKA_PASSWORD, defaults.cmdbkafka2zabbix.environment.SASLPASSWORD);

  const overrides = {
    CMDB_WEBHOOKS_TOPIC: 'root.test', CMDB_DEPENDENCIES_TOPIC: 'related.test',
    DEPENDENCY_RESULTS_TOPIC: 'summary.test', ZABBIX_RESPONSES_TOPIC: 'response.test',
    DEPENDENCIES_DLQ_TOPIC: 'failed.test', LOGS_KAFKA_TOPIC: 'worker.logs.test',
    DEPENDENCIES_ADMIN_TOKEN: 'test-only', DEPENDENCIES_GROUP_ID: 'worker.test',
    KAFKA_BOOTSTRAP_SERVERS: 'broker.test:9093',
    KAFKA_USERNAME: 'worker', KAFKA_PASSWORD: 'test-only', CMDBUILD_TOKEN: 'test-only',
    CMDBUILD_MAIN_HOST_ID_ATTRIBUTE: 'MainId', CMDBUILD_BINDING_CLASS: 'Bindings',
    LOGS_ENABLED: 'true', DEBUG_ENABLED: 'true', DEBUG_LEVEL: 'Verbose'
  };
  const custom = compose(true, {
    ...overrides, SYSLOG_ADDRESS: 'udp://127.0.0.1:514',
    CONVERSION_RULES_FILE_PATH: 'rules/custom.json', CMDB_WEBHOOK_TECHNICAL_FIELDS: 'MainId,ChangedAt'
  }, true);
  for (const [key, value] of Object.entries(overrides)) assert.equal(custom[worker].environment[key], value, key);
  assert.equal(custom.cmdbwebhooks2kafka.environment.CmdbWebhook__TechnicalFields, 'MainId,ChangedAt');
  assert.equal(custom[worker].logging.driver, 'syslog');
  assert.equal(logSink({services: custom}), 'kafka');
  assert.equal(logSink({services: compose(true, {SYSLOG_ADDRESS: 'udp://127.0.0.1:514'}, true)}), 'syslog');

  for (const services of [defaults, custom]) {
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
    assert.match(w.healthcheck.test.join(' '), /127\.0\.0\.1:8080\/ready/);
    assert.equal(w.ports, undefined);
    for (const name of Object.keys(base)) assert.deepEqual(services[name].ports, base[name].ports);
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
    assert.deepEqual(Object.keys(services).filter(s => 'DEPENDENCIES_ADMIN_TOKEN' in (services[s].environment ?? {})).sort(), [worker, bff]);
    assert.equal(e.CMDBUILD_SOURCE_ID, converter.ConversionRules__SourceId);
    assert.equal(e.CMDBUILD_BINDING_CLASS, ingress.CmdbWebhook__BindingClassName);
    assert.equal(e.CMDBUILD_MAIN_HOST_ID_ATTRIBUTE, services.zabbixbindings2cmdbuild.environment.Cmdbuild__MainHostIdAttributeName);
    assert.equal(e.CMDB_WEBHOOKS_TOPIC, converter.Kafka__Input__Topic);
    assert.equal(e.CMDB_DEPENDENCIES_TOPIC, ingress.Kafka__DependenciesTopic);
    assert.equal(e.DEPENDENCY_RESULTS_TOPIC, converter.Kafka__DependencyResultsTopic);
    assert.equal(e.ZABBIX_RESPONSES_TOPIC, services.zabbixrequests2api.environment.Kafka__Output__Topic);
    assert.notEqual(e.DEPENDENCIES_GROUP_ID, converter.Kafka__Input__GroupId);
    assert.ok(JSON.parse(ui.MONITORING_UI_HEALTH_ENDPOINTS_JSON).some(item => item.Name === worker && item.Url === ui.DEPENDENCIES_URL + '/ready'));
    const topics = JSON.parse(ui.MONITORING_UI_EVENTS_TOPICS_JSON).map(item => item.Name);
    assert.equal(new Set(topics).size, topics.length);
    for (const name of [e.CMDB_DEPENDENCIES_TOPIC, e.DEPENDENCY_RESULTS_TOPIC, e.DEPENDENCIES_DLQ_TOPIC, e.LOGS_KAFKA_TOPIC]) {
      assert.ok(topics.includes(name), name);
    }
  }
  console.log('Dependency Compose template contracts passed: off, enabled, overrides + syslog. Deployment not checked.');
}
