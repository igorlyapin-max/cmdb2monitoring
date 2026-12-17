import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectNet, isIP } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, open, readFile, writeFile, stat, unlink, rename } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Kafka, logLevel } from 'kafkajs';
import { Client as LdapClient } from 'ldapts';
import { SAML, ValidateInResponseTo, generateServiceProviderMetadata } from '@node-saml/node-saml';
import { parseStringPromise } from 'xml2js';
import {
  createSerialExecutor,
  readActiveRulesDocument,
  rulesRevision,
  serializeRules,
  writeRulesAtomically
} from './lib/active-rules-publication.mjs';
import { applyHealthEndpointsConfig } from './lib/health-endpoints-config.mjs';
import {
  applyEventBrowserTopicsEnvironmentOverride,
  hasDeploymentEventTopicsOverride,
  kafkaSaslMechanism,
  validateEventBrowserConfiguration
} from './lib/event-browser-config.mjs';
import { EventBrowserReadError, readKafkaTopicMessages } from './lib/event-browser-reader.mjs';
import {
  assertConfiguredEndpointOverride,
  assertOutboundEndpoint,
  normalizeAllowedOutboundHosts
} from './lib/outbound-endpoints.mjs';
import {
  ignoredProfileScopedRules,
  isWebhookTriggerKey,
  matchesConditionExpression,
  payloadAliases,
  validateRulesConditions
} from './public/lib/condition-expression.js';
import { eventRouteErrors, removeObsoleteProfileOptions, ruleClassConditions } from './public/lib/mapping-logic.js';
import { selectMatchingRules, strategyErrors, strategyTies, strategyWarnings } from './public/lib/selection-strategies.js';
import { hostNameFields, renderHostNamePattern } from './public/lib/host-naming.js';
import { mappedGroups, normalizeRoleMappingPayload, oauthClaims, providerGroups, rolesFromGroups, usesOpenId } from './lib/authorization.mjs';

const serviceRoot = resolve(fileURLToPath(new URL('.', import.meta.url)));
const repositoryRoot = resolve(serviceRoot, '../..');
const applicationVersion = readApplicationVersion();
const buildIdentity = {
  applicationVersion,
  gitRevision: safeBuildIdentityValue(process.env.GIT_REVISION, 'unknown'),
  buildProvenance: safeBuildIdentityValue(process.env.BUILD_PROVENANCE, 'unverified-local'),
  sourceState: safeBuildIdentityValue(process.env.SOURCE_STATE, 'dirty-or-unverified')
};
const environment = process.env.NODE_ENV || 'Development';
const resolvedSecretReferences = new Map();
let logger = createBootstrapLogger();
if (/^(secret|aapm):\/\//i.test(process.env.DEPENDENCIES_ADMIN_TOKEN?.trim())) {
  throw new Error('DEPENDENCIES_ADMIN_TOKEN requires a dedicated token, not a PAM reference.');
}
const config = await loadConfig();
logger = createStructuredLogger(config);
validateCmdbuildApiConfig(config);
validateCmdbuildWebhookTargetConfig(config);
validateRuntimeSecurityConfig(config);
validateProvider(activeProvider(config), config.Idp);
if (isBlank(config.Cmdbuild?.Webhooks?.TargetUrl)) {
  logger.warn('CMDBuild webhook target URL is not configured; webhook planning and apply are disabled.');
}
logger.info('Health endpoints configured', {
  count: config.Services?.HealthEndpoints?.length ?? 0,
  names: (config.Services?.HealthEndpoints ?? []).map(endpoint => endpoint.Name)
});
const startedAt = new Date();
const serviceCounters = new Map();
const sessionStore = await createSessionStore('session');
const oauthStateStore = await createSessionStore('oauth');
const authCheckStore = await createSessionStore('auth-check');
const runSettingsChange = createSerialExecutor();
const runActiveRulesOperation = createSerialExecutor();
const runWebhookMutation = createSerialExecutor();
let cmdbuildCatalogSyncJob = createCmdbuildCatalogSyncJob();
let samlMetadataCache = null;

const roles = {
  viewer: {
    key: 'viewer',
    label: 'Просмотр',
    legacy: ['readonly'],
    views: ['dashboard', 'events', 'about', 'help']
  },
  editor: {
    key: 'editor',
    label: 'Редактирование правил',
    legacy: ['operator'],
    views: ['dashboard', 'events', 'systemAudit', 'dependencies', 'mapping', 'webhooks', 'cmdbuild', 'about', 'help']
  },
  admin: {
    key: 'admin',
    label: 'Администрирование',
    legacy: ['administrator'],
    views: ['dashboard', 'events', 'systemAudit', 'dependencies', 'mapping', 'webhooks', 'cmdbuild', 'authSettings', 'runtimeSettings', 'gitSettings', 'about', 'help']
  }
};

const managedCmdbuildWebhookPrefix = 'cmdbwebhooks2kafka-';
const cmdbuildWebhookOperationsLimit = 100;
const ownedCmdbuildWebhookIdentifier = 'cmdb2monitoring-zabbix-host-lifecycle';
const cmdbuildWebhookAuthorizationHeaderName = 'Authorization';
const auditMainHostIdAttributeName = 'zabbix_main_hostid';
const auditBindingClassName = 'ZabbixHostBinding';
const cmdbuildLookupBulkBatchTtlMs = 30 * 60 * 1000;
const cmdbuildLookupBulkBatches = new Map();
const queueMonitorSnapshots = new Map();
const rateLimitBuckets = new Map();
const auditBindingAttributes = [
  { name: 'OwnerClass', description: 'CMDBuild owner class', maxLength: 100 },
  { name: 'OwnerCardId', description: 'CMDBuild owner card id', maxLength: 64 },
  { name: 'OwnerCode', description: 'CMDBuild owner code', maxLength: 100 },
  { name: 'HostProfile', description: 'cmdb2monitoring hostProfile name', maxLength: 128 },
  { name: 'ZabbixHostId', description: 'Zabbix hostid', maxLength: 64 },
  { name: 'ZabbixHostName', description: 'Zabbix host technical name', maxLength: 255 },
  { name: 'BindingStatus', description: 'Binding status', maxLength: 32 },
  { name: 'RulesVersion', description: 'Conversion rules version', maxLength: 128 },
  { name: 'LastSyncAt', description: 'Last sync timestamp', maxLength: 64 }
];

const defaultLocalUsers = [
  { username: 'admin', role: 'admin', displayName: 'Администрирование' }
];

const passwordHashSettings = {
  algorithm: 'pbkdf2-sha256',
  iterations: 210000,
  keyLength: 32,
  digest: 'sha256'
};

await ensureRuntimeDirectories();
await ensureUsersFile();

if (config.Zabbix?.Catalog?.SyncOnStartup) {
  logger.warn('Zabbix catalog SyncOnStartup is configured but requires user credentials; skipping startup sync.');
}

if (config.Cmdbuild?.Catalog?.SyncOnStartup) {
  logger.warn('CMDBuild catalog SyncOnStartup is configured but requires user credentials; skipping startup sync.');
}

logger.debugBasic('Service started with extended debug logging', {
  debugLoggingLevel: config.DebugLogging?.Level ?? 'Basic'
});

logger.debugVerbose('Runtime configuration loaded', {
  service: config.Service.Name, provider: activeProvider(config)
});

const server = await createApplicationServer(async (request, response) => {
  try {
    await route(request, response);
  } catch (error) {
    const statusCode = error?.statusCode ?? 500;
    recordHttpFailureMetrics(request, statusCode);
    if (statusCode >= 500) {
      logger.error('HTTP request failed', {
        method: request.method,
        url: requestPathname(request),
        statusCode
      }, error);
    }

    sendJson(response, statusCode, {
      error: error?.code ?? 'internal_error',
      message: error instanceof Error ? error.message : 'Unexpected error',
      ...(error?.details ? error.details : {})
    });
  }
});

server.on('error', error => {
  logger.error('Service listen failed', {
    host: config.Service.Host,
    port: config.Service.Port
  }, error);
  process.exit(1);
});

server.listen(config.Service.Port, config.Service.Host, () => {
  logger.info('Service is listening', {
    url: serviceBaseUrl()
  });
});

async function route(request, response) {
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  const path = trimTrailingSlash(url.pathname);
  incrementCounter('http_requests_total');

  if (!applyRequestRateLimit(request, response, path)) {
    return;
  }

  if (request.method === 'GET' && path === config.Service.HealthRoute) {
    sendJson(response, 200, {
      service: config.Service.Name,
      status: 'ok',
      ...buildIdentity,
      startedAt: startedAt.toISOString()
    });
    return;
  }

  if (request.method === 'GET' && path === '/ready') {
    const readiness = await buildReadinessReport();
    sendJson(response, readiness.ready ? 200 : 503, readiness);
    return;
  }

  if (request.method === 'GET' && path === '/metrics') {
    sendText(response, 200, await buildPrometheusMetrics(), 'text/plain; version=0.0.4; charset=utf-8');
    return;
  }

  if (path.startsWith('/api/')) {
    await routeApi(request, response, url, path);
    return;
  }

  if (path.startsWith('/auth/saml2')) {
    await routeSaml(request, response, url, path);
    return;
  }

  if (path.startsWith('/auth/oauth2')) {
    await routeOauth2(request, response, url, path);
    return;
  }

  await serveStatic(response, path);
}

function createBootstrapLogger() {
  const configuration = {
    Service: {
      Name: 'monitoring-ui-api'
    },
    ElkLogging: {
      Kafka: {
        ServiceName: 'monitoring-ui-api',
        Environment: environment
      }
    }
  };

  return {
    info(message, labels = {}) {
      writeConsoleLogRecord(buildLogRecord(configuration, 'Information', message, labels), 'Information');
    },
    warn(message, labels = {}) {
      writeConsoleLogRecord(buildLogRecord(configuration, 'Warning', message, labels), 'Warning');
    },
    error(message, labels = {}, error = null) {
      writeConsoleLogRecord(buildLogRecord(configuration, 'Error', message, labels, error), 'Error');
    },
    debugBasic() {},
    debugVerbose() {},
    async close() {}
  };
}

function createStructuredLogger(configuration) {
  const loggingOptions = configuration.Logging ?? {};
  const minimumLevel = normalizeLogLevel(
    loggingOptions.MinimumLevel
    ?? loggingOptions.minimumLevel
    ?? loggingOptions.LogLevel?.Default
    ?? loggingOptions.logLevel?.default
    ?? 'Information');
  const debugLoggingOptions = configuration.DebugLogging ?? {};
  const kafkaLogSink = createKafkaLogSink(configuration);

  return {
    info(message, labels = {}) {
      writeLog('Information', message, labels);
    },
    warn(message, labels = {}) {
      writeLog('Warning', message, labels);
    },
    error(message, labels = {}, error = null) {
      writeLog('Error', message, labels, error);
    },
    debugBasic(message, labels = {}) {
      writeExtendedDebugLog('Basic', message, labels);
    },
    debugVerbose(message, labels = {}) {
      writeExtendedDebugLog('Verbose', message, labels);
    },
    async close() {
      await kafkaLogSink.close();
    }
  };

  function writeExtendedDebugLog(debugLevel, message, labels) {
    if (!isDebugLoggingEnabled(debugLoggingOptions, debugLevel)) {
      return;
    }

    writeLog('Information', `ExtendedDebug ${debugLevel}: ${message}`, {
      ...labels,
      debugLevel
    });
  }

  function writeLog(level, message, labels = {}, error = null) {
    if (!isLogLevelEnabled(level, minimumLevel)) {
      return;
    }

    const record = buildLogRecord(configuration, level, message, labels, error);
    writeConsoleLogRecord(record, level);
    void kafkaLogSink.write(record);
  }
}

function createKafkaLogSink(configuration) {
  const elkLogging = configuration.ElkLogging ?? {};
  const kafkaOptions = elkLogging.Kafka ?? elkLogging.kafka ?? {};
  const enabled = elkLogging.Enabled === true && kafkaOptions.Enabled === true;
  const topic = kafkaOptions.Topic ?? kafkaOptions.topic ?? '';
  const flushTimeoutMs = clampInt(kafkaOptions.FlushTimeoutMs ?? kafkaOptions.flushTimeoutMs, 5000, 250, 30000);
  const messageTimeoutMs = clampInt(kafkaOptions.MessageTimeoutMs ?? kafkaOptions.messageTimeoutMs, 30000, 250, 120000);
  let producerPromise = null;
  let producer = null;
  let lastErrorAt = 0;

  return {
    async write(record) {
      if (!enabled || isBlank(topic)) {
        return;
      }

      try {
        const connectedProducer = await getProducer();
        await connectedProducer.send({
          topic,
          acks: kafkaAcks(kafkaOptions.Acks ?? kafkaOptions.acks),
          timeout: messageTimeoutMs,
          messages: [
            {
              key: record['event.id'] ?? record['log.logger'] ?? configuration.Service?.Name ?? 'monitoring-ui-api',
              value: JSON.stringify(record),
              headers: {
                service: String(record['service.name'] ?? ''),
                environment: String(record['service.environment'] ?? ''),
                level: String(record['log.level'] ?? '')
              }
            }
          ]
        });
      } catch (error) {
        producerPromise = null;
        producer = null;
        const now = Date.now();
        if (now - lastErrorAt >= 60000) {
          lastErrorAt = now;
          writeConsoleLogRecord(buildLogRecord(
            configuration,
            'Error',
            'Failed to write log event to Kafka log topic',
            { topic },
            error), 'Error');
        }
      }
    },
    async close() {
      if (!producer) {
        return;
      }

      try {
        await Promise.race([
          producer.disconnect(),
          new Promise(resolve => setTimeout(resolve, flushTimeoutMs))
        ]);
      } catch {
        // Ignore shutdown-time sink cleanup errors.
      }
    }
  };

  async function getProducer() {
    if (!producerPromise) {
      producerPromise = createProducer();
    }

    producer = await producerPromise;
    return producer;
  }

  async function createProducer() {
    const brokers = normalizeStringArray(kafkaOptions.BootstrapServers ?? kafkaOptions.bootstrapServers);
    if (brokers.length === 0) {
      throw new Error('ElkLogging.Kafka.BootstrapServers is not configured.');
    }

    const kafka = new Kafka({
      clientId: kafkaOptions.ClientId || kafkaOptions.clientId || `${configuration.Service?.Name ?? 'monitoring-ui-api'}-logs`,
      brokers,
      ssl: kafkaGenericSslOptions(kafkaOptions),
      sasl: kafkaGenericSaslOptions(kafkaOptions),
      logLevel: logLevel.NOTHING
    });
    const createdProducer = kafka.producer({
      idempotent: kafkaOptions.EnableIdempotence === true
    });
    await createdProducer.connect();
    return createdProducer;
  }
}

function buildLogRecord(configuration, level, message, labels = {}, error = null) {
  const serviceName = configuration.ElkLogging?.Kafka?.ServiceName
    || configuration.Service?.Name
    || 'monitoring-ui-api';
  const serviceEnvironment = configuration.ElkLogging?.Kafka?.Environment || environment;
  const record = {
    '@timestamp': new Date().toISOString(),
    message: redactSecretString(String(message ?? '')),
    'log.level': level,
    'log.logger': 'monitoring-ui-api',
    'service.name': serviceName,
    'service.environment': serviceEnvironment
  };

  const redactedLabels = redactForLog(labels);
  if (isPlainObject(redactedLabels) && Object.keys(redactedLabels).length > 0) {
    record.labels = redactedLabels;
  }

  if (error) {
    record['error.type'] = error?.constructor?.name ?? typeof error;
    record['error.message'] = redactSecretString(error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.stack) {
      record['error.stack_trace'] = redactSecretString(error.stack);
    }
  }

  return record;
}

function writeConsoleLogRecord(record, level) {
  const stream = logLevelNumber(level) >= logLevelNumber('Warning')
    ? process.stderr
    : process.stdout;
  stream.write(`${JSON.stringify(record)}\n`);
}

function redactForLog(value, key = '') {
  if (value === undefined) {
    return undefined;
  }

  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'string') {
    return isSecretKey(key) ? 'XXXXX' : redactSecretString(value);
  }

  if (value instanceof Error) {
    return {
      type: value.constructor?.name ?? 'Error',
      message: redactSecretString(value.message)
    };
  }

  if (Array.isArray(value)) {
    return value.map(item => redactForLog(item, key));
  }

  if (!isPlainObject(value)) {
    return redactSecretString(String(value));
  }

  return Object.fromEntries(Object.entries(value).map(([nestedKey, nested]) => [
    nestedKey,
    isSecretKey(nestedKey) ? 'XXXXX' : redactForLog(nested, nestedKey)
  ]));
}

function isDebugLoggingEnabled(options = {}, eventLevel = 'Basic') {
  if (options.Enabled !== true) {
    return false;
  }

  const configuredLevel = normalizeDebugLoggingLevel(options.Level);
  const requestedLevel = normalizeDebugLoggingLevel(eventLevel);
  return requestedLevel === 'Basic' || configuredLevel === 'Verbose';
}

function normalizeDebugLoggingLevel(value) {
  return String(value ?? 'Basic').toLowerCase() === 'verbose' ? 'Verbose' : 'Basic';
}

function isLogLevelEnabled(level, minimumLevel) {
  return logLevelNumber(level) >= minimumLevel;
}

function normalizeLogLevel(value) {
  const normalized = String(value ?? 'Information').toLowerCase();
  return logLevelNumber({
    trace: 'Trace',
    debug: 'Debug',
    information: 'Information',
    info: 'Information',
    warning: 'Warning',
    warn: 'Warning',
    error: 'Error',
    critical: 'Critical',
    fatal: 'Critical'
  }[normalized] ?? 'Information');
}

function logLevelNumber(level) {
  return {
    Trace: 0,
    Debug: 1,
    Information: 2,
    Warning: 3,
    Error: 4,
    Critical: 5
  }[String(level)] ?? 2;
}

function kafkaAcks(value) {
  const normalized = String(value ?? 'All').toLowerCase();
  if (normalized === 'none' || normalized === '0') {
    return 0;
  }
  if (normalized === 'leader' || normalized === '1') {
    return 1;
  }

  return -1;
}

function kafkaGenericSslOptions(options) {
  const protocol = options.SecurityProtocol ?? options.securityProtocol ?? 'Plaintext';
  if (!String(protocol).toLowerCase().includes('ssl')) {
    return undefined;
  }

  return {
    rejectUnauthorized: options.SslRejectUnauthorized !== false,
    ca: readOptionalPem(options.SslCaLocation ?? options.sslCaLocation),
    cert: readOptionalPem(options.SslCertificateLocation ?? options.sslCertificateLocation),
    key: readOptionalPem(options.SslKeyLocation ?? options.sslKeyLocation)
  };
}

function kafkaGenericSaslOptions(options) {
  const protocol = options.SecurityProtocol ?? options.securityProtocol ?? 'Plaintext';
  if (!String(protocol).toLowerCase().includes('sasl')) {
    return undefined;
  }

  const mechanism = kafkaSaslMechanism(options.SaslMechanism ?? options.saslMechanism);
  if (!mechanism) {
    throw new Error('ElkLogging.Kafka.SaslMechanism is not supported by monitoring-ui-api.');
  }

  if (isBlank(options.Username ?? options.username) || isBlank(options.Password ?? options.password)) {
    throw new Error('ElkLogging Kafka SASL username/password are required.');
  }

  return {
    mechanism,
    username: options.Username ?? options.username,
    password: options.Password ?? options.password
  };
}

function applyRequestRateLimit(request, response, path) {
  const options = config.RateLimit ?? {};
  if (options.Enabled === false) {
    return true;
  }

  const scope = rateLimitScope(path);
  if (!scope) {
    return true;
  }

  const configuredLimit = scope === 'auth'
    ? Number(options.AuthPermitLimit ?? options.authPermitLimit ?? 60)
    : Number(options.ApiPermitLimit ?? options.apiPermitLimit ?? 600);
  const configuredWindowSeconds = Number(options.WindowSeconds ?? options.windowSeconds ?? 60);
  const defaultLimit = scope === 'auth' ? 60 : 600;
  const limit = Number.isFinite(configuredLimit) ? Math.max(1, Math.floor(configuredLimit)) : defaultLimit;
  const windowMs = (Number.isFinite(configuredWindowSeconds) ? Math.max(1, configuredWindowSeconds) : 60) * 1000;
  const key = `${scope}:${request.socket?.remoteAddress ?? 'unknown'}`;
  if (tryAcquireRateLimit(key, limit, windowMs)) {
    return true;
  }

  incrementCounter(`rate_limited_${scope}`);
  sendJson(response, 429, {
    error: 'rate_limited',
    message: 'Too many requests.'
  });
  return false;
}

function rateLimitScope(path) {
  if (path.startsWith('/auth/') || path.startsWith('/api/auth/')) {
    return 'auth';
  }
  if (path.startsWith('/api/')) {
    return 'api';
  }

  return '';
}

function tryAcquireRateLimit(key, limit, windowMs) {
  const now = Date.now();
  const current = rateLimitBuckets.get(key);
  if (!current || now - current.windowStartMs >= windowMs) {
    rateLimitBuckets.set(key, {
      windowStartMs: now,
      count: 1
    });
    cleanupRateLimitBuckets(now, windowMs);
    return true;
  }

  if (current.count >= limit) {
    return false;
  }

  current.count++;
  return true;
}

function cleanupRateLimitBuckets(now, windowMs) {
  if (rateLimitBuckets.size < 10000) {
    return;
  }

  for (const [key, bucket] of rateLimitBuckets.entries()) {
    if (now - bucket.windowStartMs >= windowMs) {
      rateLimitBuckets.delete(key);
    }
  }
}

async function routeApi(request, response, url, path) {
  if (request.method === 'GET' && path === '/api/auth/status') {
    const session = await getSession(request);
    sendJson(response, 200, {
      authenticated: Boolean(session),
      applicationVersion,
      user: session ? publicUser(session) : null,
      csrfToken: session?.csrfToken ?? null,
      idp: session?.roles.includes('admin') ? publicIdpSettings() : {
        enabled: isIdpEnabled(), provider: idpProvider(), loginRoute: idpLoginRoute()
      },
      auth: {
        useIdp: isIdpEnabled(),
        provider: idpProvider(),
        roles: publicRoles(),
        usersFilePath: publicUsersFilePath()
      },
      runtime: publicRuntimeCapabilities()
    });
    return;
  }

  if (request.method === 'POST' && path === '/api/auth/login') {
    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    const session = await login(payload);
    const cookie = buildSessionCookie(session.id);
    incrementCounter('auth_login_success');
    logger.info('Login succeeded', { provider: session.authMethod });
    sendJson(response, 200, {
      authenticated: true,
      applicationVersion,
      user: publicUser(session),
      csrfToken: session.csrfToken
    }, {
      'Set-Cookie': cookie
    });
    return;
  }

  if (request.method === 'POST' && path === '/api/auth/logout') {
    const sessionId = readCookie(request, config.Auth.SessionCookieName);
    if (sessionId) {
      await sessionStore.delete(sessionId);
    }

    sendJson(response, 200, { success: true }, {
      'Set-Cookie': buildExpiredSessionCookie()
    });
    return;
  }

  if (request.method === 'POST' && path === '/api/auth/change-password') {
    const session = await requireSession(request, response);
    if (!session) {
      return;
    }
    if (!validateCsrfRequest(request, response, session)) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await withSettingsLock(session, () => changeOwnPassword(session, payload)));
    return;
  }

  if (request.method === 'POST' && path === '/api/auth/session-credentials') {
    const session = await requireSession(request, response);
    if (!session) {
      return;
    }
    if (!validateCsrfRequest(request, response, session)) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await saveSessionCredentials(session, payload));
    return;
  }

  const session = await requireSession(request, response);
  if (!session) {
    return;
  }
  if (isMutatingRequest(request) && !validateCsrfRequest(request, response, session)) {
    return;
  }

  if (request.method === 'GET' && path === '/api/users') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readPublicUsers());
    return;
  }

  if (request.method === 'POST' && path === '/api/users/reset-password') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await withSettingsLock(session, () => resetUserPassword(payload)));
    return;
  }

  if (path.startsWith('/api/dependencies/')) {
    const route = path.slice('/api/dependencies/'.length);
    const read = request.method === 'GET';
    if (!(read && /^(status|operations(?:\/[a-f0-9-]+)?)$/.test(route)
        || request.method === 'PUT' && /^(settings|decisions)$/.test(route)
        || request.method === 'POST' && /^(sync|rebuild|operations\/[a-f0-9-]+\/(start|pause|resume|cancel|retry))$/.test(route))) {
      throw httpError(404, 'unknown_dependency_operation', 'Unknown dependency operation.');
    }
    requireRole(session, response, !read ? ['admin'] : route === 'status' ? ['viewer', 'editor', 'admin'] : ['editor', 'admin']);
    if (response.writableEnded) return;
    if (route === 'status' && (!process.env.DEPENDENCIES_URL || !process.env.DEPENDENCIES_ADMIN_TOKEN)) {
      sendJson(response, 200, { available: false, index: { state: 'disabled' } });
      return;
    }
    const body = read ? undefined : JSON.stringify(await readJsonBody(request, config.Rules.MaxUploadBytes));
    const forward = () => requestDependencyAdmin(route, request.method, body, url.searchParams);
    const { status, data } = await (request.method === 'PUT' ? runWebhookMutation(forward) : forward());
    if (route === 'status' && !session.roles.some(role => ['admin', 'editor'].includes(normalizeRoleKey(role)))) {
      sendJson(response, status, viewerDependencyStatus(data));
    } else sendJson(response, status, data);
    return;
  }

  if (request.method === 'GET' && path === '/api/services/health') {
    requireRole(session, response, ['viewer', 'editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readServicesHealth());
    return;
  }

  if (request.method === 'GET' && path === '/api/queue/status') {
    requireRole(session, response, ['viewer', 'editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readQueueMonitorStatus());
    return;
  }

  if (request.method === 'POST' && path.startsWith('/api/services/') && path.endsWith('/reload-rules')) {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const serviceName = decodeURIComponent(path.slice('/api/services/'.length, -'/reload-rules'.length));
    sendJson(response, 200, await reloadServiceRulesAndVerify(serviceName));
    return;
  }

  if (request.method === 'GET' && path === '/api/events') {
    requireRole(session, response, ['viewer', 'editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readKafkaEvents(url));
    return;
  }

  if (request.method === 'GET' && path === '/api/rules/event-routes') {
    requireRole(session, response, ['viewer', 'editor', 'admin']);
    if (response.writableEnded) return;
    const document = await readCurrentRules();
    const routes = ['create', 'update', 'delete'].map(eventType => {
      const matches = (document.content.eventRoutingRules ?? []).filter(route => equalsIgnoreCase(route.eventType, eventType));
      const method = matches.length === 1 ? String(matches[0].method ?? '') : '';
      return { eventType, present: matches.length === 1, enabled: matches.length === 1 && matches[0].publish !== false, method: /^host\.(create|update|delete)$/.test(method) ? method : '' };
    });
    const application = await readRulesApplicationStatus('cmdbkafka2zabbix', document.revision);
    sendJson(response, 200, { routes, application: { applied: application.applied, reason: application.reason, artifactMatched: application.artifactMatched ?? false, reachabilityIssues: application.reachabilityIssues ?? null } });
    return;
  }

  if (request.method === 'GET' && path === '/api/rules/current') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readCurrentRules());
    return;
  }

  if (request.method === 'POST' && path === '/api/rules/publish') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await publishActiveRules(payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/rules/retry-reload') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await retryActiveRulesReload());
    return;
  }

  if (request.method === 'POST' && path === '/api/rules/validate') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await validateRulesPayload(payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/rules/dry-run') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await dryRunRules(payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/rules/starter') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await createStarterRules());
    return;
  }

  if (request.method === 'POST' && path === '/api/rules/upload') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await uploadRules(payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/rules/fix-mapping') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await fixRulesMapping(payload));
    return;
  }

  if (request.method === 'GET' && path === '/api/rules/history') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 410, {
      error: 'rules_history_disabled',
      message: 'Git history is managed outside monitoring-ui-api.'
    });
    return;
  }

  if (request.method === 'GET' && path === '/api/zabbix/catalog/status') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readCatalogStatus(config.Zabbix.Catalog.CacheFilePath));
    return;
  }

  if (request.method === 'GET' && path === '/api/zabbix/catalog') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readCatalogCache(config.Zabbix.Catalog.CacheFilePath));
    return;
  }

  if (request.method === 'GET' && path === '/api/zabbix/catalog/mapping') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const catalog = await readCatalogCache(config.Zabbix.Catalog.CacheFilePath);
    sendJson(response, 200, readZabbixMappingCatalog(catalog));
    return;
  }

  if (request.method === 'GET' && path.startsWith('/api/zabbix/catalog/')) {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const catalog = await readCatalogCache(config.Zabbix.Catalog.CacheFilePath);
    sendJson(response, 200, readCatalogCollection(catalog, path.split('/').pop()));
    return;
  }

  if (request.method === 'POST' && path === '/api/zabbix/catalog/sync') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await syncZabbixCatalog(session));
    return;
  }

  if (request.method === 'GET' && path === '/api/zabbix/metadata') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const catalog = await readCatalogCache(config.Zabbix.Catalog.CacheFilePath);
    sendJson(response, 200, readZabbixMetadata(catalog));
    return;
  }

  if (request.method === 'POST' && path === '/api/zabbix/metadata/sync') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const catalog = await syncZabbixCatalog(session);
    sendJson(response, 200, readZabbixMetadata(catalog));
    return;
  }

  if (request.method === 'GET' && path === '/api/cmdbuild/catalog/status') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readCatalogStatus(config.Cmdbuild.Catalog.CacheFilePath));
    return;
  }

  if (request.method === 'GET' && path === '/api/cmdbuild/catalog/sync/status') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, publicCmdbuildCatalogSyncJob());
    return;
  }

  if (request.method === 'GET' && path === '/api/cmdbuild/catalog') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readCatalogCache(config.Cmdbuild.Catalog.CacheFilePath));
    return;
  }

  if (request.method === 'GET' && path.startsWith('/api/cmdbuild/catalog/')) {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const catalog = await readCatalogCache(config.Cmdbuild.Catalog.CacheFilePath);
    sendJson(response, 200, readCatalogCollection(catalog, path.split('/').pop()));
    return;
  }

  if (request.method === 'POST' && path === '/api/cmdbuild/catalog/sync') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 202, startCmdbuildCatalogSync(session));
    return;
  }

  if (request.method === 'POST' && path === '/api/cmdbuild/catalog/lookup-bulk-change') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await applyCmdbuildLookupBulkChange(session, payload));
    return;
  }

  if (request.method === 'GET' && path === '/api/cmdbuild/webhooks') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await readCmdbuildWebhooks(session));
    return;
  }

  if (request.method === 'POST' && path === '/api/cmdbuild/webhooks/apply') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await runWebhookMutation(() => applyCmdbuildWebhookOperations(session, payload)));
    return;
  }

  if (request.method === 'POST' && path === '/api/cmdbuild/webhooks/sync-authorization') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await runWebhookMutation(() => syncCmdbuildWebhookAuthorization(session, payload)));
    return;
  }

  if (request.method === 'POST' && path === '/api/cmdbuild/audit-model/plan') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await analyzeCmdbuildAuditModel(session, payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/cmdbuild/audit-model/apply') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await applyCmdbuildAuditModel(session, payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/audit/quick') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await runQuickAudit(session, payload));
    return;
  }

  if (request.method === 'GET' && path === '/api/settings/idp') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, publicIdpSettings());
    return;
  }

  if (path === '/api/settings/idp/test' && ['POST', 'GET'].includes(request.method)) {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) return;
    if (request.method === 'GET') {
      const check = await ownedAuthCheck(session, url.searchParams.get('id'));
      sendJson(response, 200, { ...(check.result ?? { pending: true }), ...checkLifetime(check) });
    } else {
      const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
      await startAuthCheck(session, payload, request, response);
    }
    return;
  }

  if (request.method === 'PUT' && path === '/api/settings/idp') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await withSettingsLock(session, () => saveIdpSettings(payload, session)));
    return;
  }

  if (request.method === 'GET' && path === '/api/settings/runtime-capabilities') {
    requireRole(session, response, ['editor', 'admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, publicRuntimeCapabilities());
    return;
  }

  if (request.method === 'GET' && path === '/api/settings/runtime') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, publicRuntimeSettings());
    return;
  }

  if (request.method === 'PUT' && path === '/api/settings/runtime') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await withSettingsLock(session, () => saveRuntimeSettings(payload)));
    return;
  }

  if (request.method === 'GET' && path === '/api/settings/git') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    sendJson(response, 200, await publicGitSettings());
    return;
  }

  if (request.method === 'PUT' && path === '/api/settings/git') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await withSettingsLock(session, () => saveGitSettings(payload)));
    return;
  }

  if (request.method === 'POST' && path === '/api/settings/git/check') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await checkGitSettings(payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/settings/git/load') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await loadGitRulesCopy(payload));
    return;
  }

  if (request.method === 'POST' && path === '/api/settings/git/export') {
    requireRole(session, response, ['admin']);
    if (response.writableEnded) {
      return;
    }

    const payload = await readJsonBody(request, config.Rules.MaxUploadBytes);
    sendJson(response, 200, await exportGitRulesCopy(payload));
    return;
  }

  sendJson(response, 404, {
    error: 'not_found',
    path
  });
}

async function routeSaml(request, response, url, path) {
  if (request.method === 'GET' && path === '/auth/saml2/metadata') {
    assertIdpProvider('saml2');
    const metadata = await buildSamlMetadata();
    response.writeHead(200, {
      ...securityHeaders(),
      'content-type': 'application/samlmetadata+xml; charset=utf-8',
      'cache-control': 'no-store'
    });
    response.end(metadata);
    return;
  }

  if (request.method === 'GET' && path === '/auth/saml2/login') {
    return startFederatedLogin('saml2', request, response, url);
  }

  if (request.method === 'POST' && path === '/auth/saml2/acs') {
    const form = await readFormBody(request, config.Auth.MaxSamlPostBytes ?? 1048576);
    return finishFederation('saml2', form, request, response);
  }

  if (request.method === 'GET' && path === '/auth/saml2/logout') {
    const sessionId = readCookie(request, config.Auth.SessionCookieName);
    const session = await getSession(request);
    if (sessionId) {
      await sessionStore.delete(sessionId);
    }

    const expiredCookie = buildExpiredSessionCookie();
    if (session?.saml?.profile && !isBlank(config.Idp.SloUrl || config.Idp.sloUrl)) {
      const saml = await createSamlClient();
      const redirectUrl = await saml.getLogoutUrlAsync(session.saml.profile, '/', {});
      sendRedirect(response, redirectUrl, { 'Set-Cookie': expiredCookie });
      return;
    }

    sendRedirect(response, '/', { 'Set-Cookie': expiredCookie });
    return;
  }

  sendJson(response, 404, {
    error: 'not_found',
    path
  });
}

async function routeOauth2(request, response, url, path) {
  if (request.method === 'GET' && path === '/auth/oauth2/login') {
    return startFederatedLogin('oauth2', request, response, url);
  }
  if (request.method === 'GET' && path === '/auth/oauth2/callback') {
    return finishFederation('oauth2', Object.fromEntries(url.searchParams), request, response);
  }
  sendJson(response, 404, { error: 'not_found', path });
}

async function startFederatedLogin(method, request, response, url) {
  if (activeProvider(config) !== method) {
    throw httpError(409, 'idp_provider_mismatch', 'This sign-in method is not active.');
  }
  const returnUrl = safeRelayState(url.searchParams.get('returnUrl'));
  const { redirectUrl, cookie } = await beginFederation(method, config.Idp, request, returnUrl);
  sendRedirect(response, redirectUrl, { 'Set-Cookie': cookie });
}

// node-saml creates a new client on ACS. Keep its request ID in the one-use login state.
function samlRequestCache(flow) {
  return {
    async saveAsync(key, value) {
      flow.samlRequest = { key, value };
      return { value, createdAt: Date.now() };
    },
    async getAsync(key) {
      return flow.samlRequest?.key === key ? flow.samlRequest.value : null;
    },
    async removeAsync(key) {
      if (flow.samlRequest?.key !== key) return null;
      delete flow.samlRequest;
      return key;
    }
  };
}

async function beginFederation(method, idp, request, returnUrl, checkId) {
  const state = randomBytes(24).toString('hex');
  const flow = { method, checkId, returnUrl, base: authRevision(), browser: newCsrfToken() };
  let redirectUrl;
  if (method === 'saml2') {
    const saml = await createSamlClient(idp, samlRequestCache(flow));
    redirectUrl = await saml.getAuthorizeUrlAsync(state, request.headers.host, {});
  } else {
    const settings = normalizeOauth2SettingsPayload({}, idp.OAuth2);
    flow.verifier = newCsrfToken();
    flow.nonce = newCsrfToken();
    const url = new URL(settings.authorizationUrl);
    const params = {
      response_type: 'code', client_id: settings.clientId, redirect_uri: settings.redirectUri,
      scope: settings.scopes, state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(flow.verifier).digest('base64url')
    };
    if (usesOpenId(settings)) params.nonce = flow.nonce;
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    redirectUrl = url.href;
  }
  const ttl = oauthStateTtlMs();
  await oauthStateStore.set(state, flow, ttl);
  const secure = secureCookieSuffix();
  const sameSite = method === 'saml2' && secure ? 'None' : 'Lax';
  const cookie = 'c2m-auth-' + state + '=' + flow.browser + '; HttpOnly; Path=/auth/; SameSite='
    + sameSite + '; Max-Age=' + Math.ceil(ttl / 1000) + secure;
  return { redirectUrl, cookie };
}

async function finishFederation(method, form, request, response) {
  const state = method === 'saml2' ? form.RelayState : form.state;
  const flow = /^[a-f0-9]{48}$/.test(state) && await oauthStateStore.take(state);
  if (!flow || flow.method !== method || flow.base !== authRevision() ||
      flow.browser !== readCookie(request, 'c2m-auth-' + state)) throw invalidIdentity();
  const check = flow.checkId && await authCheckStore.get(flow.checkId);
  if (flow.checkId ? !check?.idp || check.base !== flow.base || check.expires <= Date.now()
                   : activeProvider(config) !== method) throw invalidIdentity();
  const idp = check ? check.idp : config.Idp;
  let identity, profile;
  try {
    if (method === 'saml2') {
      const saml = await createSamlClient(idp, samlRequestCache(flow));
      const validation = await saml.validatePostResponseAsync(form);
      profile = validation.profile;
      const issuer = saml.options.idpIssuer;
      if (!profile || validation.loggedOut || (issuer && profile.issuer !== issuer)) throw invalidIdentity();
      identity = samlIdentityFromProfile(profile, idp);
    } else {
      if (form.error || isBlank(form.code)) throw invalidIdentity();
      const settings = normalizeOauth2SettingsPayload({}, idp.OAuth2);
      const tokens = await exchangeOauth2Code(form.code, settings, flow.verifier);
      identity = oauthIdentity(await oauthClaims(settings, tokens, flow.nonce), settings);
    }
    if (typeof identity.login !== 'string' || isBlank(identity.login) || authRevision() !== flow.base) throw invalidIdentity();
  } catch {
    if (check) await completeAuthCheck(check, { error: 'identity_invalid', roles: [], groups: [] });
    throw invalidIdentity();
  }

  const result = externalAccess(method, identity, idp);
  const expired = 'c2m-auth-' + state + '=; Path=/auth/; Max-Age=0; HttpOnly' + secureCookieSuffix();
  if (check) {
    await completeAuthCheck(check, result);
    sendText(response, 200, 'Проверка завершена. Вернитесь к настройкам авторизации.',
      'text/plain; charset=utf-8', { 'Set-Cookie': expired });
    return;
  }
  const session = externalSession(method, identity, result.roles, profile);
  await saveSession(session);
  incrementCounter('auth_login_success');
  logger.info('Login succeeded', { provider: method, roleCount: session.roles.length });
  sendRedirect(response, flow.returnUrl, { 'Set-Cookie': [expired, buildSessionCookie(session.id)] });
}

async function loadConfig() {
  const base = JSON.parse(await readFile(join(serviceRoot, 'config/appsettings.json'), 'utf8'));
  const environmentConfigPath = join(serviceRoot, `config/appsettings.${environment}.json`);
  const merged = existsSync(environmentConfigPath)
    ? mergeObjects(base, JSON.parse(await readFile(environmentConfigPath, 'utf8')))
    : base;

  applyUiSettingsFileEnvOverride(merged);
  await applyPersistedUiSettings(merged);
  applyEnvOverrides(merged);
  applyEventBrowserTopicsEnvironmentOverride(merged, { environment });
  applyHealthEndpointsConfig(merged, { environment });
  applyPamCompatibilityEnvironment(merged);
  applySecretCompanionReferences(merged);
  await resolveSecretReferences(merged, 'monitoring-ui-api');
  return merged;
}

function readApplicationVersion() {
  const configured = String(process.env.APPLICATION_VERSION ?? '').trim();
  if (configured) {
    if (configured !== '0.0.0.0' && !/^\d{2}\.\d{2}\.\d{2}\.\d{2}$/.test(configured)) {
      throw new Error(`APPLICATION_VERSION must have format XX.YY.ZZ.NN: ${configured}`);
    }
    return configured;
  }

  const versionFile = [
    join(serviceRoot, 'VERSION'),
    join(repositoryRoot, 'VERSION')
  ].find(existsSync);

  if (!versionFile) {
    return '0.0.0.0';
  }

  const version = readFileSync(versionFile, 'utf8').trim();
  if (version !== '0.0.0.0' && !/^\d{2}\.\d{2}\.\d{2}\.\d{2}$/.test(version)) {
    throw new Error(`VERSION must have format XX.YY.ZZ.NN: ${versionFile}`);
  }

  return version;
}

function safeBuildIdentityValue(value, fallback) {
  const normalized = String(value ?? '').trim();
  return normalized && normalized.length <= 128 ? normalized : fallback;
}

async function resolveSecretReferences(target, serviceName, destination = resolvedSecretReferences) {
  const references = [];
  collectSecretReferences(target, [], references);
  const active = activeProvider(target);
  for (let i = references.length - 1; i >= 0; i--) {
    const [root, section] = references[i].path;
    if (root !== 'Idp') continue;
    const provider = section === 'OAuth2' ? 'oauth2' : section === 'Ldap' ? 'ldap' : 'saml2';
    if (provider !== active) {
      references.splice(i, 1);
    } else if (!['Idp.Ldap.BindPassword', 'Idp.OAuth2.ClientSecret', 'Idp.SpPrivateKey',
      'Idp.SpCertificate', 'Idp.IdpX509Certificate'].includes(references[i].path.join('.'))) {
      throw new Error('Secret references are only supported in provider credential fields.');
    }
  }
  if (references.length === 0) {
    return;
  }

  const provider = String(target.Secrets?.Provider ?? target.Secrets?.provider ?? 'None');
  if (provider.toLowerCase() !== 'indeedpamaapm') {
    throw new Error(`Configuration contains secret:// references, but Secrets.Provider is '${provider}'.`);
  }

  for (const reference of references) {
    const secret = await readIndeedPamAapmSecret(target, serviceName, reference.secretId);
    setPath(target, reference.path, secret);
    destination.set(reference.path.join('.'), reference.originalValue);
  }
}

function collectSecretReferences(value, path, references) {
  if (path[0] === 'Secrets') {
    return;
  }

  if (typeof value === 'string') {
    const secretId = readSecretReferenceId(value);
    if (secretId) {
      references.push({ path, secretId, originalValue: value.trim() });
    }
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => collectSecretReferences(item, [...path, index], references));
    return;
  }

  if (isPlainObject(value)) {
    for (const [key, nested] of Object.entries(value)) {
      collectSecretReferences(nested, [...path, key], references);
    }
  }
}

function readSecretReferenceId(value) {
  const trimmed = String(value ?? '').trim();
  for (const prefix of ['secret://', 'aapm://']) {
    if (trimmed.toLowerCase().startsWith(prefix)) {
      const secretId = trimmed.slice(prefix.length).trim();
      return secretId || null;
    }
  }

  return null;
}

async function readIndeedPamAapmSecret(target, serviceName, secretId) {
  const aapm = target.Secrets?.IndeedPamAapm ?? target.Secrets?.indeedPamAapm ?? {};
  const references = target.Secrets?.References ?? target.Secrets?.references ?? {};
  const reference = references[secretId] ?? references[String(secretId).toLowerCase()] ?? null;
  const parsed = parseAapmSecretId(secretId);

  const baseUrl = requiredSecretSetting(aapm.BaseUrl ?? aapm.baseUrl, 'Secrets.IndeedPamAapm.BaseUrl');
  const endpointPath = aapm.PasswordEndpointPath ?? aapm.passwordEndpointPath ?? '/sc_aapm_ui/rest/aapm/password';
  const applicationCredentials = await readAapmApplicationCredentials(aapm);
  const accountPath = requiredSecretSetting(
    firstNonBlank(reference?.AccountPath, reference?.accountPath, parsed.accountPath, aapm.DefaultAccountPath, aapm.defaultAccountPath),
    `Secrets.References.${secretId}.AccountPath`);
  const accountName = requiredSecretSetting(
    firstNonBlank(reference?.AccountName, reference?.accountName, parsed.accountName),
    `Secrets.References.${secretId}.AccountName`);
  const responseType = reference?.ResponseType ?? reference?.responseType ?? aapm.ResponseType ?? aapm.responseType ?? 'json';
  const valueJsonPath = reference?.ValueJsonPath ?? reference?.valueJsonPath ?? aapm.ValueJsonPath ?? aapm.valueJsonPath ?? 'password';
  const timeoutMs = clampInt(aapm.TimeoutMs ?? aapm.timeoutMs, 10000, 1000, 120000);
  const url = new URL(`${String(baseUrl).replace(/\/+$/, '')}/${String(endpointPath).replace(/^\/+/, '')}`);

  for (const [key, value] of Object.entries({
    token: applicationCredentials.token,
    sapmaccountpath: accountPath,
    sapmaccountname: accountName,
    responsetype: responseType,
    passwordexpirationinminute: reference?.PasswordExpirationInMinute ?? reference?.passwordExpirationInMinute ?? aapm.PasswordExpirationInMinute ?? aapm.passwordExpirationInMinute,
    passwordchangerequired: boolQueryValue(reference?.PasswordChangeRequired ?? reference?.passwordChangeRequired ?? aapm.PasswordChangeRequired ?? aapm.passwordChangeRequired),
    comment: formatSecretComment(
      reference?.Comment ?? reference?.comment ?? aapm.Comment ?? aapm.comment ?? `cmdb2monitoring ${serviceName} ${secretId}`,
      serviceName,
      secretId),
    tenantid: reference?.TenantId ?? reference?.tenantId ?? aapm.TenantId ?? aapm.tenantId,
    pin: reference?.Pin ?? reference?.pin ?? aapm.Pin ?? aapm.pin
  })) {
    if (!isBlank(value)) {
      url.searchParams.set(key, String(value));
    }
  }

  const headers = {};
  if (!isBlank(applicationCredentials.username) && !isBlank(applicationCredentials.password)) {
    headers.Authorization = `Basic ${Buffer.from(`${applicationCredentials.username}:${applicationCredentials.password}`).toString('base64')}`;

    if (aapm.SendApplicationCredentialsInQuery === true || aapm.sendApplicationCredentialsInQuery === true) {
      logger.warn('Secrets.IndeedPamAapm.SendApplicationCredentialsInQuery is deprecated and can leak credentials through URLs.');
      url.searchParams.set('username', applicationCredentials.username);
      url.searchParams.set('password', applicationCredentials.password);
    }
  }

  const endpoint = assertOutboundEndpoint(url, {
    name: 'PAM',
    environment,
    allowedHosts: target.Security?.OutboundAllowedHosts ?? []
  });
  const response = await fetch(endpoint, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Indeed PAM AAPM secret '${secretId}' request failed with HTTP ${response.status}.`);
  }

  const secret = extractAapmSecretValue(body, responseType, valueJsonPath);
  if (isBlank(secret)) {
    throw new Error(`Indeed PAM AAPM secret '${secretId}' returned an empty value.`);
  }

  return secret;
}

async function readAapmApplicationCredentials(aapm) {
  const token = aapm.ApplicationToken ?? aapm.applicationToken;
  if (!isBlank(token)) {
    return { token: String(token).trim(), username: '', password: '' };
  }

  const tokenFile = aapm.ApplicationTokenFile ?? aapm.applicationTokenFile;
  if (!isBlank(tokenFile)) {
    const fullPath = isAbsolute(String(tokenFile)) ? String(tokenFile) : resolve(serviceRoot, String(tokenFile));
    return { token: (await readFile(fullPath, 'utf8')).trim(), username: '', password: '' };
  }

  const username = aapm.ApplicationUsername ?? aapm.applicationUsername;
  const password = aapm.ApplicationPassword ?? aapm.applicationPassword;
  if (!isBlank(username) && !isBlank(password)) {
    return { token: '', username: String(username).trim(), password: String(password).trim() };
  }

  throw new Error('Indeed PAM AAPM credentials are not configured. Set Secrets.IndeedPamAapm.ApplicationToken, ApplicationTokenFile, or ApplicationUsername/ApplicationPassword.');
}

function parseAapmSecretId(secretId) {
  const value = String(secretId ?? '').trim();
  for (const separator of ['.', '/']) {
    const index = value.lastIndexOf(separator);
    if (index > 0 && index < value.length - 1) {
      return {
        accountPath: value.slice(0, index),
        accountName: value.slice(index + 1)
      };
    }
  }

  return { accountPath: '', accountName: '' };
}

function requiredSecretSetting(value, path) {
  if (isBlank(value)) {
    throw new Error(`Required Indeed PAM AAPM configuration value is missing: ${path}.`);
  }

  return String(value).trim();
}

function boolQueryValue(value) {
  return typeof value === 'boolean' ? String(value) : value;
}

function formatSecretComment(comment, serviceName, secretId) {
  return String(comment)
    .replaceAll('{service}', serviceName)
    .replaceAll('{secretId}', secretId);
}

function extractAapmSecretValue(body, responseType, valueJsonPath) {
  if (String(responseType).toLowerCase() !== 'json') {
    return body.trim();
  }

  const parsed = JSON.parse(body);
  if (typeof parsed === 'string') {
    return parsed;
  }

  for (const path of [valueJsonPath, 'password', 'value', 'secret', 'Password']) {
    const value = readJsonPath(parsed, path);
    if (!isBlank(value)) {
      return String(value);
    }
  }

  return '';
}

function readJsonPath(value, path) {
  let current = value;
  for (const part of String(path ?? '').split(/[.:]/).filter(Boolean)) {
    current = current?.[part];
  }

  return ['string', 'number', 'boolean'].includes(typeof current) ? current : '';
}

async function applyPersistedUiSettings(target) {
  const settingsPath = resolveUiSettingsFile(target);
  if (!existsSync(settingsPath)) {
    return;
  }

  let persisted;
  try {
    persisted = JSON.parse(await readFile(settingsPath, 'utf8'));
  } catch (error) {
    throw new Error(`Persisted UI settings file is invalid JSON: ${settingsPath}`, { cause: error });
  }
  if (persisted.idp) {
    applyIdpSettings(target, persisted.idp);
  }

  applyRuntimeSettings(target, persisted);
}

function mergeObjects(base, override) {
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override ?? {})) {
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = mergeObjects(result[key], value);
    } else {
      result[key] = value;
    }
  }

  return result;
}

function applyEnvOverrides(target) {
  const mapping = {
    PORT: ['Service', 'Port'],
    MONITORING_UI_HOST: ['Service', 'Host'],
    MONITORING_UI_TRANSPORT_MODE: ['Transport', 'Mode'],
    MONITORING_UI_TRANSPORT_ALLOW_PLAIN_HTTP: ['Transport', 'AllowPlainHttp'],
    MONITORING_UI_TRANSPORT_CERT_PATH: ['Transport', 'Certificate', 'Path'],
    MONITORING_UI_TRANSPORT_KEY_PATH: ['Transport', 'Certificate', 'KeyPath'],
    MONITORING_UI_TRANSPORT_CERT_PASSWORD: ['Transport', 'Certificate', 'Password'],
    MONITORING_UI_USE_IDP: ['Auth', 'UseIdp'],
    MONITORING_UI_SECURE_COOKIES: ['Auth', 'SecureCookies'],
    MONITORING_UI_SESSION_ENCRYPTION_KEY: ['Auth', 'SessionEncryptionKey'],
    MONITORING_UI_SESSION_STORE_MODE: ['Auth', 'SessionStore', 'Mode'],
    MONITORING_UI_REDIS_URL: ['Auth', 'SessionStore', 'Redis', 'Url'],
    MONITORING_UI_REDIS_USERNAME: ['Auth', 'SessionStore', 'Redis', 'Username'],
    MONITORING_UI_REDIS_PASSWORD: ['Auth', 'SessionStore', 'Redis', 'Password'],
    MONITORING_UI_REDIS_TLS: ['Auth', 'SessionStore', 'Redis', 'Tls'],
    MONITORING_UI_REDIS_REJECT_UNAUTHORIZED: ['Auth', 'SessionStore', 'Redis', 'RejectUnauthorized'],
    IDP_PROVIDER: ['Idp', 'Provider'],
    SAML2_METADATA_URL: ['Idp', 'MetadataUrl'],
    SAML2_ENTITY_ID: ['Idp', 'EntityId'],
    SAML2_SSO_URL: ['Idp', 'SsoUrl'],
    SAML2_SLO_URL: ['Idp', 'SloUrl'],
    SAML2_IDP_CERT: ['Idp', 'IdpX509Certificate'],
    SAML2_IDP_CERT_PATH: ['Idp', 'IdpX509CertificatePath'],
    SAML2_SP_ENTITY_ID: ['Idp', 'SpEntityId'],
    SAML2_ACS_URL: ['Idp', 'AcsUrl'],
    SAML2_SP_CERT_PATH: ['Idp', 'SpCertificatePath'],
    SAML2_SP_PRIVATE_KEY_PATH: ['Idp', 'SpPrivateKeyPath'],
    SAML2_GROUPS_ATTRIBUTE: ['Idp', 'AttributeMapping', 'Groups'],
    OAUTH2_AUTHORIZATION_URL: ['Idp', 'OAuth2', 'AuthorizationUrl'],
    OAUTH2_TOKEN_URL: ['Idp', 'OAuth2', 'TokenUrl'],
    OAUTH2_USERINFO_URL: ['Idp', 'OAuth2', 'UserInfoUrl'],
    OAUTH2_CLIENT_ID: ['Idp', 'OAuth2', 'ClientId'],
    OAUTH2_CLIENT_SECRET: ['Idp', 'OAuth2', 'ClientSecret'],
    OAUTH2_REDIRECT_URI: ['Idp', 'OAuth2', 'RedirectUri'],
    OAUTH2_SCOPES: ['Idp', 'OAuth2', 'Scopes'],
    OAUTH2_LOGIN_CLAIM: ['Idp', 'OAuth2', 'LoginClaim'],
    OAUTH2_EMAIL_CLAIM: ['Idp', 'OAuth2', 'EmailClaim'],
    OAUTH2_DISPLAY_NAME_CLAIM: ['Idp', 'OAuth2', 'DisplayNameClaim'],
    OAUTH2_GROUPS_CLAIM: ['Idp', 'OAuth2', 'GroupsClaim'],
    OAUTH2_GROUPS_SOURCE: ['Idp', 'OAuth2', 'GroupsSource'],
    OAUTH2_ISSUER: ['Idp', 'OAuth2', 'Issuer'],
    OAUTH2_JWKS_URL: ['Idp', 'OAuth2', 'JwksUrl'],
    LDAP_PROTOCOL: ['Idp', 'Ldap', 'Protocol'],
    LDAP_HOST: ['Idp', 'Ldap', 'Host'],
    LDAP_PORT: ['Idp', 'Ldap', 'Port'],
    LDAP_BASE_DN: ['Idp', 'Ldap', 'BaseDn'],
    LDAP_BIND_DN: ['Idp', 'Ldap', 'BindDn'],
    LDAP_BIND_PASSWORD: ['Idp', 'Ldap', 'BindPassword'],
    LDAP_USER_DN_TEMPLATE: ['Idp', 'Ldap', 'UserDnTemplate'],
    LDAP_USER_SEARCH_BASE: ['Idp', 'Ldap', 'UserSearchBase'],
    LDAP_USER_FILTER: ['Idp', 'Ldap', 'UserFilter'],
    LDAP_GROUP_SEARCH_BASE: ['Idp', 'Ldap', 'GroupSearchBase'],
    LDAP_GROUP_FILTER: ['Idp', 'Ldap', 'GroupFilter'],
    LDAP_GROUP_NAME_ATTRIBUTE: ['Idp', 'Ldap', 'GroupNameAttribute'],
    LDAP_LOGIN_ATTRIBUTE: ['Idp', 'Ldap', 'LoginAttribute'],
    LDAP_EMAIL_ATTRIBUTE: ['Idp', 'Ldap', 'EmailAttribute'],
    LDAP_DISPLAY_NAME_ATTRIBUTE: ['Idp', 'Ldap', 'DisplayNameAttribute'],
    LDAP_GROUPS_ATTRIBUTE: ['Idp', 'Ldap', 'GroupsAttribute'],
    LDAP_TLS_REJECT_UNAUTHORIZED: ['Idp', 'Ldap', 'TlsRejectUnauthorized'],
    CMDBUILD_BASE_URL: ['Cmdbuild', 'BaseUrl'],
    CMDBUILD_API_VERSION: ['Cmdbuild', 'ApiVersion'],
    CMDBUILD_ALLOW_INSECURE_HTTP: ['Cmdbuild', 'Tls', 'AllowInsecureHttp'],
    CMDBUILD_TLS_REJECT_UNAUTHORIZED: ['Cmdbuild', 'Tls', 'RejectUnauthorized'],
    CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER: ['Cmdbuild', 'Webhooks', 'AuthorizationHeader'],
    CMDBUILD_WEBHOOK_BEARER_TOKEN: ['Cmdbuild', 'Webhooks', 'BearerToken'],
    ZABBIX_API_ENDPOINT: ['Zabbix', 'ApiEndpoint'],
    ZABBIX_ALLOW_INSECURE_HTTP: ['Zabbix', 'Tls', 'AllowInsecureHttp'],
    ZABBIX_TLS_REJECT_UNAUTHORIZED: ['Zabbix', 'Tls', 'RejectUnauthorized'],
    ZABBIX_API_TOKEN: ['Zabbix', 'ApiToken'],
    RULES_READ_FROM_GIT: ['Rules', 'ReadFromGit'],
    RULES_REPOSITORY_URL: ['Rules', 'RepositoryUrl'],
    RULES_REPOSITORY_PATH: ['Rules', 'RepositoryPath'],
    RULES_FILE_PATH: ['Rules', 'RulesFilePath'],
    RULES_ACTIVE_BASE_DIRECTORY: ['Rules', 'ActiveBaseDirectory'],
    RULES_ACTIVE_FILE_PATH: ['Rules', 'ActiveFilePath'],
    RULES_ACTIVE_WRITE_ENABLED: ['Rules', 'ActiveWriteEnabled'],
    AUDIT_STORAGE_PROVIDER: ['AuditStorage', 'Provider'],
    AUDIT_STORAGE_CONNECTION_STRING: ['AuditStorage', 'ConnectionString'],
    AUDIT_STORAGE_SCHEMA: ['AuditStorage', 'Schema'],
    AUDIT_STORAGE_AUTO_MIGRATE: ['AuditStorage', 'AutoMigrate'],
    AUDIT_STORAGE_COMMAND_TIMEOUT_SECONDS: ['AuditStorage', 'CommandTimeoutSeconds'],
    MONITORING_UI_SETTINGS_FILE: ['UiSettings', 'FilePath'],
    MONITORING_UI_USERS_FILE: ['Auth', 'UsersFilePath'],
    MONITORING_UI_EVENTS_ENABLED: ['EventBrowser', 'Enabled'],
    MONITORING_UI_KAFKA_BOOTSTRAP_SERVERS: ['EventBrowser', 'BootstrapServers'],
    MONITORING_UI_KAFKA_SECURITY_PROTOCOL: ['EventBrowser', 'SecurityProtocol'],
    MONITORING_UI_KAFKA_ALLOW_PLAINTEXT: ['EventBrowser', 'AllowPlaintextKafka'],
    MONITORING_UI_KAFKA_SASL_MECHANISM: ['EventBrowser', 'SaslMechanism'],
    MONITORING_UI_KAFKA_USERNAME: ['EventBrowser', 'Username'],
    MONITORING_UI_KAFKA_PASSWORD: ['EventBrowser', 'Password'],
    MONITORING_UI_KAFKA_SSL_CA_LOCATION: ['EventBrowser', 'SslCaLocation'],
    MONITORING_UI_KAFKA_SSL_CERTIFICATE_LOCATION: ['EventBrowser', 'SslCertificateLocation'],
    MONITORING_UI_KAFKA_SSL_KEY_LOCATION: ['EventBrowser', 'SslKeyLocation'],
    MONITORING_UI_KAFKA_SSL_REJECT_UNAUTHORIZED: ['EventBrowser', 'SslRejectUnauthorized'],
    MONITORING_UI_EVENTS_MAX_MESSAGES: ['EventBrowser', 'MaxMessages'],
    MONITORING_UI_EVENTS_READ_TIMEOUT_MS: ['EventBrowser', 'ReadTimeoutMs'],
    MONITORING_UI_QUEUE_MONITOR_ENABLED: ['QueueMonitor', 'Enabled'],
    MONITORING_UI_QUEUE_MONITOR_REFRESH_INTERVAL_MS: ['QueueMonitor', 'RefreshIntervalMs'],
    MONITORING_UI_RATE_LIMIT_ENABLED: ['RateLimit', 'Enabled'],
    MONITORING_UI_RATE_LIMIT_WINDOW_SECONDS: ['RateLimit', 'WindowSeconds'],
    MONITORING_UI_RATE_LIMIT_AUTH_PERMIT_LIMIT: ['RateLimit', 'AuthPermitLimit'],
    MONITORING_UI_RATE_LIMIT_API_PERMIT_LIMIT: ['RateLimit', 'ApiPermitLimit'],
    MONITORING_UI_LOG_LEVEL: ['Logging', 'MinimumLevel'],
    MONITORING_UI_DEBUG_LOGGING_ENABLED: ['DebugLogging', 'Enabled'],
    MONITORING_UI_DEBUG_LOGGING_LEVEL: ['DebugLogging', 'Level'],
    MONITORING_UI_LOGS_ENABLED: ['ElkLogging', 'Enabled'],
    MONITORING_UI_LOGS_KAFKA_ENABLED: ['ElkLogging', 'Kafka', 'Enabled'],
    MONITORING_UI_LOGS_KAFKA_BOOTSTRAP_SERVERS: ['ElkLogging', 'Kafka', 'BootstrapServers'],
    MONITORING_UI_LOGS_KAFKA_TOPIC: ['ElkLogging', 'Kafka', 'Topic'],
    MONITORING_UI_LOGS_KAFKA_CLIENT_ID: ['ElkLogging', 'Kafka', 'ClientId'],
    MONITORING_UI_LOGS_KAFKA_SECURITY_PROTOCOL: ['ElkLogging', 'Kafka', 'SecurityProtocol'],
    MONITORING_UI_LOGS_KAFKA_ALLOW_PLAINTEXT: ['ElkLogging', 'Kafka', 'AllowPlaintextKafka'],
    MONITORING_UI_LOGS_KAFKA_SASL_MECHANISM: ['ElkLogging', 'Kafka', 'SaslMechanism'],
    MONITORING_UI_LOGS_KAFKA_USERNAME: ['ElkLogging', 'Kafka', 'Username'],
    MONITORING_UI_LOGS_KAFKA_PASSWORD: ['ElkLogging', 'Kafka', 'Password'],
    MONITORING_UI_LOGS_KAFKA_SSL_CA_LOCATION: ['ElkLogging', 'Kafka', 'SslCaLocation'],
    MONITORING_UI_LOGS_KAFKA_SSL_CERTIFICATE_LOCATION: ['ElkLogging', 'Kafka', 'SslCertificateLocation'],
    MONITORING_UI_LOGS_KAFKA_SSL_KEY_LOCATION: ['ElkLogging', 'Kafka', 'SslKeyLocation'],
    MONITORING_UI_LOGS_KAFKA_SSL_REJECT_UNAUTHORIZED: ['ElkLogging', 'Kafka', 'SslRejectUnauthorized'],
    MONITORING_UI_LOGS_KAFKA_ACKS: ['ElkLogging', 'Kafka', 'Acks'],
    MONITORING_UI_LOGS_KAFKA_MESSAGE_TIMEOUT_MS: ['ElkLogging', 'Kafka', 'MessageTimeoutMs'],
    MONITORING_UI_LOGS_KAFKA_MINIMUM_LEVEL: ['ElkLogging', 'Kafka', 'MinimumLevel'],
    MONITORING_UI_LOGS_KAFKA_FLUSH_TIMEOUT_MS: ['ElkLogging', 'Kafka', 'FlushTimeoutMs']
  };

  for (const [envName, path] of Object.entries(mapping)) {
    if (process.env[envName] === undefined) {
      continue;
    }

    if (envName === 'MONITORING_UI_USE_IDP') {
      const mode = process.env[envName].trim().toLowerCase();
      if (!mode) continue;
      if (!['true', 'false'].includes(mode)) throw new Error('MONITORING_UI_USE_IDP must be true or false.');
      target.Idp.Enabled = target.Auth.UseIdp = mode === 'true';
      continue;
    }
    if (path[0] === 'Idp' && !['LDAP_PORT', 'LDAP_TLS_REJECT_UNAUTHORIZED'].includes(envName)) {
      if (!isBlank(process.env[envName])) setPath(target, path, process.env[envName]);
      continue;
    }
    setPath(target, path, parseEnvValue(process.env[envName]));
  }

  if (process.env.MONITORING_UI_OUTBOUND_ALLOWED_HOSTS !== undefined) {
    target.Security ??= {};
    target.Security.OutboundAllowedHosts = normalizeAllowedOutboundHosts(process.env.MONITORING_UI_OUTBOUND_ALLOWED_HOSTS);
  }
}

function applyUiSettingsFileEnvOverride(target) {
  const settingsFile = String(process.env.MONITORING_UI_SETTINGS_FILE ?? '').trim();
  if (!settingsFile) {
    return;
  }
  target.UiSettings ??= {};
  target.UiSettings.FilePath = settingsFile;
}

function applyPamCompatibilityEnvironment(target) {
  target.Secrets ??= {};
  target.Secrets.IndeedPamAapm ??= {};

  setIfBlank(target, ['Secrets', 'IndeedPamAapm', 'BaseUrl'], process.env.PAMURL);
  setIfBlank(target, ['Secrets', 'IndeedPamAapm', 'ApplicationUsername'], process.env.PAMUSERNAME);
  setIfBlank(target, ['Secrets', 'IndeedPamAapm', 'ApplicationPassword'], process.env.PAMPASSWORD);
  setIfBlank(target, ['Secrets', 'IndeedPamAapm', 'ApplicationToken'], process.env.PAMTOKEN);
  setIfBlank(target, ['Secrets', 'IndeedPamAapm', 'DefaultAccountPath'], process.env.PAMDEFAULTACCOUNTPATH);

  const hasPamCompatibility =
    !isBlank(process.env.PAMURL)
    || !isBlank(process.env.PAMTOKEN)
    || (!isBlank(process.env.PAMUSERNAME) && !isBlank(process.env.PAMPASSWORD));
  if (hasPamCompatibility && String(target.Secrets.Provider ?? 'None').toLowerCase() === 'none') {
    target.Secrets.Provider = 'IndeedPamAapm';
  }

  applyCommonSaslCompatibility(target);
}

function applyCommonSaslCompatibility(target) {
  const username = process.env.SASLUSERNAME;
  const password = process.env.SASLPASSWORD;
  const passwordSecret = process.env.SASLPASSWORDSECRET;
  const sectionPaths = [
    ['Kafka'],
    ['Kafka', 'Input'],
    ['Kafka', 'Output'],
    ['Kafka', 'BindingOutput'],
    ['ElkLogging', 'Kafka'],
    ['EventBrowser']
  ];

  for (const sectionPath of sectionPaths) {
    const section = readPath(target, sectionPath);
    if (!isPlainObject(section)) {
      continue;
    }

    if (!isBlank(username) && isBlank(section.Username)) {
      section.Username = username;
    }

    if (!isBlank(section.Password)) {
      continue;
    }

    if (!isBlank(password)) {
      section.Password = password;
    } else if (!isBlank(passwordSecret)) {
      section.Password = ensureSecretReference(passwordSecret);
    }
  }
}

function validateCmdbuildApiConfig(target) {
  target.Cmdbuild ??= {};
  target.Cmdbuild.ApiVersion = normalizeCmdbuildApiVersion(target.Cmdbuild.ApiVersion);
  target.Cmdbuild.BaseUrl = normalizeCmdbuildRestV4BaseUrl(target.Cmdbuild.BaseUrl);
  if (target.Cmdbuild.ApiVersion !== 'v4') {
    throw new Error(`CMDBuild ApiVersion must be v4; '${target.Cmdbuild.ApiVersion}' is not supported.`);
  }

  if (!isBlank(target.Cmdbuild.BaseUrl) && !isCmdbuildRestV4BaseUrl(target.Cmdbuild.BaseUrl)) {
    throw new Error('CMDBuild BaseUrl must point to /cmdbuild/services/rest/v4.');
  }
}

function validateCmdbuildWebhookTargetConfig(target) {
  const configuredTargetUrl = String(target.Cmdbuild?.Webhooks?.TargetUrl ?? '').trim();
  const targetUrl = configuredTargetUrl;
  if (!targetUrl) {
    target.Cmdbuild ??= {};
    target.Cmdbuild.Webhooks ??= {};
    target.Cmdbuild.Webhooks.TargetUrl = '';
    return;
  }

  if (!URL.canParse(targetUrl)) {
    throw invalidCmdbuildWebhookTarget('CMDBuild Webhooks.TargetUrl must be an absolute HTTP or HTTPS URL.');
  }

  const parsed = new URL(targetUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw invalidCmdbuildWebhookTarget('CMDBuild Webhooks.TargetUrl must use HTTP or HTTPS.');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw invalidCmdbuildWebhookTarget('CMDBuild Webhooks.TargetUrl must not contain credentials, query parameters, or a fragment.');
  }
  if (parsed.pathname.replace(/\/+$/, '') !== '/webhooks/cmdbuild') {
    throw invalidCmdbuildWebhookTarget('CMDBuild Webhooks.TargetUrl must end with /webhooks/cmdbuild.');
  }
  if (environment === 'Production' && isLocalOrUnspecifiedHostname(parsed.hostname)) {
    throw invalidCmdbuildWebhookTarget('Production CMDBuild Webhooks.TargetUrl must not use a loopback or unspecified host.');
  }

  target.Cmdbuild.Webhooks.TargetUrl = targetUrl.replace(/\/+$/, '');
}

function invalidCmdbuildWebhookTarget(message) {
  return httpError(400, 'invalid_cmdbuild_webhook_target', message);
}

function isLocalOrUnspecifiedHostname(hostname) {
  const normalized = String(hostname ?? '').trim().toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (normalized === 'localhost') {
    return true;
  }

  const family = isIP(normalized);
  if (family === 4) {
    const octets = normalized.split('.').map(Number);
    return octets[0] === 127 || octets.every(octet => octet === 0);
  }
  if (family !== 6) {
    return false;
  }

  const address = ipv6AddressAsBigInt(normalized);
  if (address === null || address === 0n || address === 1n) {
    return true;
  }
  const ipv4MappedPrefix = 0xffffn;
  if ((address >> 32n) !== ipv4MappedPrefix) {
    return false;
  }
  const mappedIpv4 = Number(address & 0xffffffffn);
  return ((mappedIpv4 >>> 24) === 127) || mappedIpv4 === 0;
}

function ipv6AddressAsBigInt(value) {
  const [left, right] = value.split('::');
  if (value.split('::').length > 2) {
    return null;
  }
  const leftParts = left ? left.split(':') : [];
  const rightParts = right ? right.split(':') : [];
  const parts = value.includes('::')
    ? [...leftParts, ...Array(8 - leftParts.length - rightParts.length).fill('0'), ...rightParts]
    : leftParts;
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/i.test(part))) {
    return null;
  }
  return parts.reduce((result, part) => (result << 16n) + BigInt(`0x${part}`), 0n);
}

function normalizeCmdbuildApiVersion(value) {
  const normalized = String(value ?? 'v4').trim().toLowerCase();
  return normalized === '4' ? 'v4' : normalized;
}

function normalizeCmdbuildRestV4BaseUrl(value) {
  if (isBlank(value)) {
    return value ?? '';
  }

  return String(value).trim().replace(/\/services\/rest\/v3\/?$/i, '/services/rest/v4');
}

function isCmdbuildRestV4BaseUrl(value) {
  if (!URL.canParse(value)) {
    return false;
  }

  return /\/services\/rest\/v4\/?$/i.test(new URL(value).pathname);
}

function validateRuntimeSecurityConfig(target) {
  const outboundAllowedHosts = target.Security?.OutboundAllowedHosts ?? [];
  const provider = activeProvider(target);
  const oauth = provider === 'oauth2' ? normalizeOauth2SettingsPayload({}, target.Idp.OAuth2) : null;
  for (const [name, url, tls] of [
    ['CMDBuild', target.Cmdbuild?.BaseUrl, target.Cmdbuild?.Tls],
    ['Zabbix', target.Zabbix?.ApiEndpoint, target.Zabbix?.Tls],
    ['OAuth2 authorization', oauth?.authorizationUrl],
    ['OAuth2 token', oauth?.tokenUrl],
    ['OAuth2 userinfo', oauth?.groupsSource === 'userInfo' ? oauth.userInfoUrl : ''],
    ['OIDC JWKS', oauth && usesOpenId(oauth) ? oauth.jwksUrl : ''],
    ['SAML metadata', provider === 'saml2' ? target.Idp.MetadataUrl : ''],
    ['SAML SSO', provider === 'saml2' ? target.Idp.SsoUrl : ''],
    ['PAM', target.Secrets?.IndeedPamAapm?.BaseUrl]
  ]) {
    assertOutboundEndpoint(url, { name, environment, allowedHosts: outboundAllowedHosts });
    if (environment === 'Production' && tls?.RejectUnauthorized === false) {
      throw new Error(`Production ${name} TLS must reject unauthorized certificates.`);
    }
  }

  if (environment !== 'Production') {
    return;
  }

  const transport = target.Transport ?? {};
  if (String(transport.Mode ?? 'Http').toLowerCase() !== 'https' && transport.AllowPlainHttp !== true) {
    throw new Error('Production monitoring-ui-api requires Transport.Mode=Https unless Transport.AllowPlainHttp=true.');
  }

  const redis = target.Auth?.SessionStore?.Redis ?? {};
  if (String(target.Auth?.SessionStore?.Mode ?? 'Memory').toLowerCase() === 'redis') {
    const redisUrl = String(redis.Url ?? redis.url ?? '').trim();
    if (!redisUrl) {
      throw new Error('Production Redis session store requires Auth.SessionStore.Redis.Url.');
    }
    if (!URL.canParse(redisUrl) || new URL(redisUrl).protocol !== 'rediss:') {
      throw new Error('Production Redis session store requires a rediss:// URL.');
    }
    if (redis.RejectUnauthorized === false || redis.rejectUnauthorized === false) {
      throw new Error('Production Redis session store must reject unauthorized TLS certificates.');
    }
  }

  const eventBrowser = target.EventBrowser ?? {};
  const protocol = String(eventBrowser.SecurityProtocol ?? 'Plaintext').toLowerCase();
  if ((protocol === 'plaintext' || protocol === 'saslplaintext') && eventBrowser.AllowPlaintextKafka !== true) {
    throw new Error('Production EventBrowser Kafka requires Ssl/SaslSsl unless EventBrowser.AllowPlaintextKafka=true.');
  }

  const elkLoggingKafka = target.ElkLogging?.Kafka ?? {};
  const logProtocol = String(elkLoggingKafka.SecurityProtocol ?? 'Plaintext').toLowerCase();
  if (target.ElkLogging?.Enabled === true
    && elkLoggingKafka.Enabled === true
    && (logProtocol === 'plaintext' || logProtocol === 'saslplaintext')
    && elkLoggingKafka.AllowPlaintextKafka !== true) {
    throw new Error('Production ElkLogging Kafka requires Ssl/SaslSsl unless ElkLogging.Kafka.AllowPlaintextKafka=true.');
  }
}

function applySecretCompanionReferences(target) {
  applySecretCompanionReferencesInner(target, []);
}

function applySecretCompanionReferencesInner(value, path) {
  if (path[0] === 'Secrets') {
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => applySecretCompanionReferencesInner(item, [...path, index]));
    return;
  }

  if (!isPlainObject(value)) {
    return;
  }

  for (const [key, nested] of Object.entries(value)) {
    if (typeof nested === 'string'
      && key.endsWith('Secret')
      && key.length > 'Secret'.length) {
      const targetKey = key.slice(0, -'Secret'.length);
      if (Object.prototype.hasOwnProperty.call(value, targetKey) && isBlank(value[targetKey])) {
        value[targetKey] = ensureSecretReference(nested);
      }
    }

    applySecretCompanionReferencesInner(nested, [...path, key]);
  }
}

function ensureSecretReference(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed.toLowerCase().startsWith('secret://') || trimmed.toLowerCase().startsWith('aapm://')
    ? trimmed
    : `secret://${trimmed}`;
}

function setIfBlank(target, path, value) {
  if (!isBlank(value) && isBlank(readPath(target, path))) {
    setPath(target, path, String(value));
  }
}

function readPath(target, path) {
  let current = target;
  for (const part of path) {
    if (current === undefined || current === null) {
      return undefined;
    }

    current = current[part];
  }

  return current;
}

async function createApplicationServer(handler) {
  const transport = config.Transport ?? {};
  const mode = String(transport.Mode ?? transport.mode ?? 'Http').toLowerCase();
  if (mode !== 'https') {
    return createHttpServer(handler);
  }

  const certificate = transport.Certificate ?? transport.certificate ?? {};
  const certPath = certificate.Path ?? certificate.path;
  const keyPath = certificate.KeyPath ?? certificate.keyPath;
  if (isBlank(certPath) || isBlank(keyPath)) {
    throw new Error('Transport HTTPS mode requires Transport.Certificate.Path and Transport.Certificate.KeyPath.');
  }

  return createHttpsServer({
    cert: await readFile(resolveServicePath(certPath, false)),
    key: await readFile(resolveServicePath(keyPath, false)),
    passphrase: (certificate.Password ?? certificate.password) || undefined
  }, handler);
}

function serviceBaseUrl() {
  const transport = config.Transport ?? {};
  const scheme = String(transport.Mode ?? transport.mode ?? 'Http').toLowerCase() === 'https'
    ? 'https'
    : 'http';
  return `${scheme}://${config.Service.Host}:${config.Service.Port}`;
}

async function createSessionStore(kind) {
  const storeOptions = config.Auth?.SessionStore ?? {};
  const mode = String(storeOptions.Mode ?? storeOptions.mode ?? 'Memory').toLowerCase();
  const prefix = `${storeOptions.KeyPrefix ?? storeOptions.keyPrefix ?? 'cmdb2m'}:${kind}:`;
  if (mode === 'redis') {
    const redis = normalizeRedisOptions(storeOptions.Redis ?? storeOptions.redis ?? {});
    const encryptionKey = sessionEncryptionKey();
    if (isBlank(encryptionKey)) {
      throw new Error('Auth.SessionEncryptionKey is required when Auth.SessionStore.Mode=Redis.');
    }

    return redisStore(prefix, redis, encryptionKey);
  }

  return memoryStore(prefix);
}

function memoryStore(prefix) {
  const values = new Map();
  return {
    async take(id) {
      const value = this.get(id);
      values.delete(`${prefix}${id}`);
      return value;
    },
    async get(id) {
      const item = values.get(`${prefix}${id}`);
      if (!item) {
        return null;
      }

      if (Date.now() > item.expiresAt) {
        values.delete(`${prefix}${id}`);
        return null;
      }

      return { ...item.value };
    },
    async set(id, value, ttlMs = sessionTtlMs()) {
      if (prefix.endsWith(':oauth:') || prefix.endsWith(':auth-check:')) {
        const now = Date.now();
        for (const [key, item] of values) if (item.expiresAt <= now) values.delete(key);
      }
      values.set(`${prefix}${id}`, {
        value: { ...value, id },
        expiresAt: Date.now() + ttlMs
      });
    },
    async delete(id) {
      values.delete(`${prefix}${id}`);
    },
    async list() {
      const result = [];
      for (const [key, item] of values.entries()) {
        if (!key.startsWith(prefix)) {
          continue;
        }
        if (Date.now() > item.expiresAt) {
          values.delete(key);
          continue;
        }
        result.push({ ...item.value, id: key.slice(prefix.length) });
      }
      return result;
    }
  };
}

function redisStore(prefix, options, encryptionKey) {
  return {
    async take(id) {
      const payload = await redisCommand(options, ['GETDEL', `${prefix}${id}`]);
      return payload ? decryptStoredValue(payload, encryptionKey) : null;
    },
    async get(id) {
      const payload = await redisCommand(options, ['GET', `${prefix}${id}`]);
      return payload ? decryptStoredValue(payload, encryptionKey) : null;
    },
    async set(id, value, ttlMs = sessionTtlMs()) {
      await redisCommand(options, [
        'SET',
        `${prefix}${id}`,
        encryptStoredValue({ ...value, id }, encryptionKey),
        'PX',
        String(ttlMs)
      ]);
    },
    async delete(id) {
      await redisCommand(options, ['DEL', `${prefix}${id}`]);
    },
    async list() {
      const keys = await redisCommand(options, ['KEYS', `${prefix}*`]);
      const result = [];
      for (const key of keys ?? []) {
        const payload = await redisCommand(options, ['GET', key]);
        if (!payload) {
          continue;
        }
        const value = decryptStoredValue(payload, encryptionKey);
        result.push({ ...value, id: String(key).slice(prefix.length) });
      }
      return result;
    }
  };
}

function normalizeRedisOptions(options) {
  const rawUrl = options.Url ?? options.url ?? '';
  if (isBlank(rawUrl)) {
    throw new Error('Auth.SessionStore.Redis.Url is required when Auth.SessionStore.Mode=Redis.');
  }
  const url = new URL(rawUrl);
  return {
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'rediss:' ? 6380 : 6379)),
    tls: url.protocol === 'rediss:' || options.Tls === true || options.tls === true,
    username: decodeURIComponent(url.username || options.Username || options.username || ''),
    password: decodeURIComponent(url.password || options.Password || options.password || ''),
    database: Number(url.pathname?.replace('/', '') || options.Database || options.database || 0),
    connectTimeoutMs: Number(options.ConnectTimeoutMs ?? options.connectTimeoutMs ?? 5000),
    rejectUnauthorized: options.RejectUnauthorized !== false && options.rejectUnauthorized !== false
  };
}

async function redisCommand(options, args) {
  const socket = options.tls
    ? connectTls({
      host: options.host,
      port: options.port,
      rejectUnauthorized: options.rejectUnauthorized
    })
    : connectNet({
      host: options.host,
      port: options.port
    });

  socket.setTimeout(options.connectTimeoutMs);
  try {
    await onceSocket(socket, options.tls ? 'secureConnect' : 'connect');
    if (!isBlank(options.password)) {
      const authArgs = isBlank(options.username)
        ? ['AUTH', options.password]
        : ['AUTH', options.username, options.password];
      await writeRedisCommand(socket, authArgs);
    }
    if (options.database > 0) {
      await writeRedisCommand(socket, ['SELECT', String(options.database)]);
    }
    return await writeRedisCommand(socket, args);
  } finally {
    socket.end();
  }
}

function onceSocket(socket, ...events) {
  return new Promise((resolvePromise, rejectPromise) => {
    const cleanup = () => {
      socket.off('error', onError);
      socket.off('timeout', onTimeout);
      for (const event of events) {
        socket.off(event, onReady);
      }
    };
    const onReady = () => {
      cleanup();
      resolvePromise();
    };
    const onError = error => {
      cleanup();
      rejectPromise(error);
    };
    const onTimeout = () => {
      cleanup();
      rejectPromise(new Error('Redis connection timed out.'));
    };
    socket.once('error', onError);
    socket.once('timeout', onTimeout);
    for (const event of events) {
      socket.once(event, onReady);
    }
  });
}

function writeRedisCommand(socket, args) {
  const payload = Buffer.concat([
    Buffer.from(`*${args.length}\r\n`, 'utf8'),
    ...args.flatMap(arg => {
      const value = Buffer.from(String(arg), 'utf8');
      return [Buffer.from(`$${value.length}\r\n`, 'utf8'), value, Buffer.from('\r\n', 'utf8')];
    })
  ]);

  return new Promise((resolvePromise, rejectPromise) => {
    let buffer = Buffer.alloc(0);
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
    };
    const onError = error => {
      cleanup();
      rejectPromise(error);
    };
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const parsed = parseRedisResponse(buffer);
      if (!parsed.done) {
        return;
      }
      cleanup();
      if (parsed.error) {
        rejectPromise(new Error(parsed.error));
        return;
      }
      resolvePromise(parsed.value);
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.write(payload);
  });
}

function parseRedisResponse(buffer, offset = 0) {
  if (offset >= buffer.length) {
    return { done: false };
  }
  const type = String.fromCharCode(buffer[offset]);
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd === -1) {
    return { done: false };
  }
  const line = buffer.toString('utf8', offset + 1, lineEnd);
  const next = lineEnd + 2;
  if (type === '+') {
    return { done: true, value: line, offset: next };
  }
  if (type === '-') {
    return { done: true, error: line, offset: next };
  }
  if (type === ':') {
    return { done: true, value: Number(line), offset: next };
  }
  if (type === '$') {
    const length = Number(line);
    if (length === -1) {
      return { done: true, value: null, offset: next };
    }
    const end = next + length;
    if (buffer.length < end + 2) {
      return { done: false };
    }
    return { done: true, value: buffer.toString('utf8', next, end), offset: end + 2 };
  }
  if (type === '*') {
    const length = Number(line);
    const values = [];
    let current = next;
    for (let index = 0; index < length; index++) {
      const parsed = parseRedisResponse(buffer, current);
      if (!parsed.done) {
        return { done: false };
      }
      values.push(parsed.value);
      current = parsed.offset;
    }
    return { done: true, value: values, offset: current };
  }
  return { done: true, error: `Unsupported Redis response type '${type}'`, offset: next };
}

function encryptStoredValue(value, secret) {
  const key = createHash('sha256').update(String(secret)).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), 'utf8'),
    cipher.final()
  ]);
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: ciphertext.toString('base64url')
  });
}

function decryptStoredValue(payload, secret) {
  const envelope = JSON.parse(payload);
  const key = createHash('sha256').update(String(secret)).digest();
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
  return JSON.parse(Buffer.concat([
    decipher.update(Buffer.from(envelope.data, 'base64url')),
    decipher.final()
  ]).toString('utf8'));
}

function sessionEncryptionKey() {
  return config.Auth?.SessionEncryptionKey
    ?? config.Auth?.sessionEncryptionKey
    ?? process.env.MONITORING_UI_SESSION_ENCRYPTION_KEY
    ?? '';
}

function sessionTtlMs() {
  return Math.max(60, Number(config.Auth.SessionTimeoutMinutes ?? 60)) * 60 * 1000;
}

function oauthStateTtlMs() {
  return Math.max(60, Number(config.Auth.RequestStateTimeoutSeconds ?? 600)) * 1000;
}

function newCsrfToken() {
  return randomBytes(32).toString('base64url');
}

async function saveSession(session) {
  session.csrfToken ||= newCsrfToken();
  await sessionStore.set(session.id, session, sessionTtlMs());
}

async function ensureRuntimeDirectories() {
  for (const configuredPath of [
    config.Cmdbuild.Catalog.CacheFilePath,
    config.Zabbix.Catalog.CacheFilePath,
    config.UiSettings?.FilePath ?? 'state/ui-settings.json',
    config.Auth?.UsersFilePath ?? join(dirname(config.UiSettings?.FilePath ?? 'state/ui-settings.json'), 'users.json')
  ]) {
    await mkdir(resolveServicePath(configuredPath, true), { recursive: true });
  }
}

async function login(payload) {
  const revision = authRevision();
  let session;
  if (!isIdpEnabled()) {
    session = await authenticateLocal(payload);
  } else if (idpProvider() === 'ldap') {
    const idp = config.Idp;
    const identity = await verifyLdap(payload, idp);
    session = externalSession('ldap', identity, externalAccess('ldap', identity, idp).roles);
  } else {
    throw httpError(409, 'idp_enabled', 'Use ' + idpLoginRoute() + ' when IdP mode is enabled.');
  }
  if (revision !== authRevision()) throw invalidIdentity();
  await saveSession(session);
  return session;
}

async function verifyLocalCredentials(payload) {
  const username = String(payload?.username ?? '').trim();
  const password = String(payload?.password ?? '');
  if (isBlank(username) || isBlank(password)) {
    throw httpError(400, 'missing_local_credentials', 'Local username and password are required.');
  }

  const store = await readUsersStore();
  const user = store.users.find(item => item.username.toLowerCase() === username.toLowerCase());
  if (!user || !verifyPassword(password, user.password)) {
    throw httpError(401, 'invalid_local_credentials', 'Invalid username or password.');
  }

  return user;
}

async function authenticateLocal(payload) {
  const user = await verifyLocalCredentials(payload);
  const role = normalizeRoleKey(user.role);

  const session = {
    id: randomUUID(),
    authMethod: 'local',
    authRevision: authRevision(),
    localUsername: user.username,
    createdAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
    csrfToken: newCsrfToken(),
    roles: [role],
    passwordChangeRequired: Boolean(user.mustChangePassword),
    identity: {
      login: user.username,
      email: user.email ?? '',
      displayName: user.displayName || user.username,
      groups: []
    },
    cmdbuild: buildLocalCmdbuildSessionCredentials(),
    zabbix: buildLocalZabbixSessionCredentials()
  };

  return session;
}

async function ensureUsersFile() {
  const usersPath = resolveUsersFile(config);
  await mkdir(dirname(usersPath), { recursive: true });

  if (!existsSync(usersPath)) {
    const now = new Date().toISOString();
    const bootstrapPassword = randomBytes(18).toString('base64url');
    const store = {
      version: 1,
      createdAt: now,
      updatedAt: now,
      users: defaultLocalUsers.map(user => ({
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        password: hashPassword(bootstrapPassword),
        mustChangePassword: true,
        createdAt: now,
        updatedAt: now
      }))
    };
    await writeUsersStore(store);
    const bootstrapPasswordPath = await writeBootstrapPasswordFile('admin', bootstrapPassword);
    logger.warn('Bootstrap local admin was created with a one-time password file', {
      username: 'admin',
      bootstrapPasswordPath
    });
    return;
  }

  const store = await readUsersStore();
  let changed = false;
  for (const defaultUser of defaultLocalUsers) {
    if (store.users.some(user => user.username.toLowerCase() === defaultUser.username)) {
      continue;
    }

    const now = new Date().toISOString();
    const bootstrapPassword = randomBytes(18).toString('base64url');
    store.users.push({
      username: defaultUser.username,
      displayName: defaultUser.displayName,
      role: defaultUser.role,
      password: hashPassword(bootstrapPassword),
      mustChangePassword: true,
      createdAt: now,
      updatedAt: now
    });
    const bootstrapPasswordPath = await writeBootstrapPasswordFile(defaultUser.username, bootstrapPassword);
    logger.warn('Bootstrap local user was created with a one-time password file', {
      username: defaultUser.username,
      bootstrapPasswordPath
    });
    changed = true;
  }

  if (changed) {
    store.updatedAt = new Date().toISOString();
    await writeUsersStore(store);
  }
}

async function writeBootstrapPasswordFile(username, password) {
  const usersPath = resolveUsersFile(config);
  const safeUsername = sanitizeFileSegment(username);
  const passwordPath = join(dirname(usersPath), `bootstrap-${safeUsername}-password.txt`);
  const content = [
    `username=${username}`,
    `password=${password}`,
    `createdAt=${new Date().toISOString()}`,
    'rotateAfterFirstLogin=true',
    ''
  ].join('\n');

  await writeFile(passwordPath, content, { mode: 0o600 });
  return passwordPath;
}

function sanitizeFileSegment(value) {
  const normalized = String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '-');
  return normalized || 'user';
}

async function readUsersStore() {
  const usersPath = resolveUsersFile(config);
  if (!existsSync(usersPath)) {
    await ensureUsersFile();
  }

  const store = JSON.parse(await readFile(usersPath, 'utf8'));
  return {
    version: Number(store.version ?? 1),
    createdAt: store.createdAt ?? '',
    updatedAt: store.updatedAt ?? '',
    users: Array.isArray(store.users) ? store.users.map(normalizeStoredUser) : []
  };
}

async function writeUsersStore(store) {
  const usersPath = resolveUsersFile(config);
  await mkdir(dirname(usersPath), { recursive: true });
  await writeFile(usersPath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

function normalizeStoredUser(user) {
  return {
    username: String(user.username ?? '').trim(),
    displayName: user.displayName ?? user.username ?? '',
    email: user.email ?? '',
    role: normalizeRoleKey(user.role),
    password: normalizePasswordHash(user.password),
    mustChangePassword: Boolean(user.mustChangePassword),
    createdAt: user.createdAt ?? '',
    updatedAt: user.updatedAt ?? ''
  };
}

function normalizePasswordHash(password) {
  if (password?.algorithm === passwordHashSettings.algorithm && password.hash && password.salt) {
    return {
      algorithm: passwordHashSettings.algorithm,
      iterations: Number(password.iterations ?? passwordHashSettings.iterations),
      keyLength: Number(password.keyLength ?? passwordHashSettings.keyLength),
      digest: password.digest ?? passwordHashSettings.digest,
      salt: String(password.salt),
      hash: String(password.hash)
    };
  }

  return {
    ...passwordHashSettings,
    salt: '',
    hash: ''
  };
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(
    String(password),
    salt,
    passwordHashSettings.iterations,
    passwordHashSettings.keyLength,
    passwordHashSettings.digest
  ).toString('hex');

  return {
    ...passwordHashSettings,
    salt,
    hash
  };
}

function verifyPassword(password, hashSettings) {
  const settings = normalizePasswordHash(hashSettings);
  if (isBlank(settings.salt) || isBlank(settings.hash)) {
    return false;
  }

  const calculated = pbkdf2Sync(
    String(password),
    settings.salt,
    settings.iterations,
    settings.keyLength,
    settings.digest
  );
  const expected = Buffer.from(settings.hash, 'hex');
  return calculated.length === expected.length && timingSafeEqual(calculated, expected);
}

async function changeOwnPassword(session, payload) {
  if (session.authMethod !== 'local' || isBlank(session.localUsername)) {
    throw httpError(400, 'password_change_not_supported', 'Password change is supported only for local users.');
  }

  const currentPassword = String(payload?.currentPassword ?? '');
  const newPassword = String(payload?.newPassword ?? '');
  assertNewPassword(newPassword);

  const store = await readUsersStore();
  const user = store.users.find(item => item.username.toLowerCase() === session.localUsername.toLowerCase());
  if (!user || !verifyPassword(currentPassword, user.password)) {
    throw httpError(401, 'invalid_current_password', 'Current password is invalid.');
  }

  user.password = hashPassword(newPassword);
  user.mustChangePassword = false;
  user.updatedAt = new Date().toISOString();
  store.updatedAt = user.updatedAt;
  await writeUsersStore(store);

  session.passwordChangeRequired = false;
  await saveSession(session);
  return {
    success: true,
    user: publicUser(session)
  };
}

async function readPublicUsers() {
  const store = await readUsersStore();
  return {
    usersFilePath: publicUsersFilePath(),
    roles: publicRoles(),
    users: store.users
      .filter(user => !isBlank(user.username))
      .map(publicStoredUser)
      .sort((left, right) => left.username.localeCompare(right.username))
  };
}

async function resetUserPassword(payload) {
  const username = String(payload?.username ?? '').trim();
  const newPassword = String(payload?.newPassword ?? '');
  assertNewPassword(newPassword);

  const store = await readUsersStore();
  const user = store.users.find(item => item.username.toLowerCase() === username.toLowerCase());
  if (!user) {
    throw httpError(404, 'user_not_found', `User "${username}" was not found.`);
  }

  user.password = hashPassword(newPassword);
  user.mustChangePassword = payload?.mustChangePassword !== false;
  user.updatedAt = new Date().toISOString();
  store.updatedAt = user.updatedAt;
  await writeUsersStore(store);

  for (const activeSession of await sessionStore.list()) {
    if (activeSession.localUsername?.toLowerCase() === username.toLowerCase()) {
      activeSession.passwordChangeRequired = Boolean(user.mustChangePassword);
      await saveSession(activeSession);
    }
  }

  return await readPublicUsers();
}

async function saveSessionCredentials(session, payload) {
  const service = String(payload?.service ?? '').toLowerCase();
  if (!['cmdbuild', 'zabbix'].includes(service)) {
    throw httpError(400, 'invalid_service', 'Credential service must be cmdbuild or zabbix.');
  }

  const username = String(payload?.username ?? '').trim();
  const password = String(payload?.password ?? '');
  if (isBlank(username) || isBlank(password)) {
    throw httpError(400, 'missing_integration_credentials', 'Integration username and password are required.');
  }

  if (service === 'cmdbuild') {
    const baseUrl = configuredCmdbuildEndpoint();
    try {
      assertConfiguredEndpointOverride(payload?.baseUrl, baseUrl, 'CMDBuild');
    } catch (error) {
      throw httpError(400, 'integration_endpoint_override_not_allowed', error.message);
    }
    const credentials = {
      baseUrl,
      username,
      password
    };
    await validateCmdbuildSessionCredentials(credentials);
    session.cmdbuild = credentials;
  } else {
    const apiEndpoint = configuredZabbixEndpoint();
    try {
      assertConfiguredEndpointOverride(payload?.apiEndpoint, apiEndpoint, 'Zabbix');
    } catch (error) {
      throw httpError(400, 'integration_endpoint_override_not_allowed', error.message);
    }
    session.zabbix = {
      apiEndpoint,
      username,
      password,
      apiToken: session.zabbix?.apiToken ?? ''
    };
  }

  await saveSession(session);
  return {
    success: true,
    user: publicUser(session)
  };
}

function assertNewPassword(password) {
  if (isBlank(password) || String(password).length < 5) {
    throw httpError(400, 'weak_password', 'Password must contain at least 5 characters.');
  }
}

async function readServicesHealth() {
  const items = [];
  const managementRulesPromise = readManagementRulesStatus();
  await Promise.all((config.Services.HealthEndpoints ?? []).map(async endpoint => {
    const startedAt = Date.now();
    const rulesStatusSupported = !isBlank(endpoint.RulesStatusUrl ?? endpoint.rulesStatusUrl);
    const rulesStatusPromise = rulesStatusSupported
      ? readServiceRulesStatus(endpoint)
      : Promise.resolve(null);
    try {
      const result = await fetch(endpoint.Url, { signal: AbortSignal.timeout(2000) });
      items.push({
        name: endpoint.Name,
        url: endpoint.Url,
        ok: result.ok,
        statusCode: result.status,
        latencyMs: Date.now() - startedAt,
        rulesReloadSupported: !isBlank(endpoint.RulesReloadUrl ?? endpoint.rulesReloadUrl),
        rulesStatusSupported,
        rulesStatus: await rulesStatusPromise,
        body: await safeJson(result)
      });
    } catch (error) {
      items.push({
        name: endpoint.Name,
        url: endpoint.Url,
        ok: false,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        rulesReloadSupported: !isBlank(endpoint.RulesReloadUrl ?? endpoint.rulesReloadUrl),
        rulesStatusSupported,
        rulesStatus: await rulesStatusPromise,
        error: error instanceof Error ? error.message : 'request_failed'
      });
    }
  }));

  items.sort((left, right) => left.name.localeCompare(right.name));
  const managementRules = await managementRulesPromise;
  for (const item of items) {
    item.rulesVerification = describeRulesVerification(item, managementRules);
  }
  return {
    items,
    managementRules
  };
}

function describeRulesVerification(item, managementRules) {
  if (!item.rulesStatusSupported) {
    return { ok: true, reason: 'not_applicable' };
  }

  const rulesStatus = item.rulesStatus ?? {};
  const verification = {
    ok: false,
    reason: '',
    healthUrl: sanitizeDiagnosticUrl(item.url),
    healthStatusCode: item.statusCode ?? null,
    healthError: redactSecretString(item.error ?? ''),
    rulesStatusUrl: sanitizeDiagnosticUrl(rulesStatus.url),
    rulesStatusCode: rulesStatus.statusCode ?? null,
    rulesStatusError: redactSecretString(rulesStatus.error ?? ''),
    managementPath: managementRules?.resolvedPath ?? managementRules?.path ?? '',
    converterPath: rulesStatus?.rules?.location ?? '',
    managementSha256: String(managementRules?.contentSha256 ?? managementRules?.revision ?? '').toLowerCase(),
    converterSha256: String(rulesStatus?.rules?.contentSha256 ?? '').toLowerCase()
  };
  const rulesStatusErrorCode = publicRulesStatusErrorCode(rulesStatus.errorCode);
  if (rulesStatusErrorCode) {
    verification.rulesStatusErrorCode = rulesStatusErrorCode;
  }

  if (!item.ok) {
    verification.reason = 'healthcheck_failed';
    return verification;
  }
  if (managementRules?.ok === false) {
    verification.reason = 'management_rules_unavailable';
    verification.managementError = redactSecretString(managementRules.error ?? '');
    return verification;
  }
  if (!rulesStatus.ok) {
    verification.reason = 'rules_status_unavailable';
    return verification;
  }
  if (!verification.converterSha256) {
    verification.reason = 'converter_does_not_report_sha256';
    return verification;
  }
  if (!verification.managementSha256 || verification.managementSha256 !== verification.converterSha256) {
    verification.reason = 'content_sha256_mismatch';
    return verification;
  }

  verification.artifactMatched = true;
  verification.reachabilityIssues = rulesStatus.rules?.reachabilityIssues ?? null;
  if (!verification.reachabilityIssues) { verification.reason = 'rules_diagnostics_unavailable'; return verification; }
  if (verification.reachabilityIssues.length) { verification.reason = 'rules_not_fully_applied'; return verification; }

  return { ...verification, ok: true, reason: 'ok' };
}

function sanitizeDiagnosticUrl(value) {
  if (isBlank(value)) {
    return '';
  }
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}

async function readQueueMonitorStatus() {
  const monitor = config.QueueMonitor ?? {};
  const refreshIntervalMs = clampInt(monitor.RefreshIntervalMs ?? monitor.refreshIntervalMs, 5000, 5000, 10000);
  const enabled = (monitor.Enabled ?? monitor.enabled ?? false) === true;
  const pipelines = normalizeQueueMonitorPipelines(monitor);
  const collectedAt = new Date().toISOString();

  if (!enabled || pipelines.length === 0) {
    return {
      enabled,
      refreshIntervalMs,
      collectedAt,
      items: []
    };
  }

  const items = await Promise.all(pipelines.map(async pipeline => {
    try {
      return await readQueuePipelineStatus(pipeline);
    } catch (error) {
      return queuePipelineErrorStatus(pipeline, error);
    }
  }));

  return {
    enabled: true,
    refreshIntervalMs,
    collectedAt,
    items
  };
}

function normalizeQueueMonitorPipelines(monitor) {
  const warningThreshold = clampInt(monitor.WarningThreshold ?? monitor.warningThreshold, 1000, 0, 1_000_000_000);
  const criticalThreshold = clampInt(monitor.CriticalThreshold ?? monitor.criticalThreshold, 10000, 1, 1_000_000_000);
  return (Array.isArray(monitor.Pipelines ?? monitor.pipelines) ? (monitor.Pipelines ?? monitor.pipelines) : [])
    .map((pipeline, index) => ({
      name: String(pipeline.Name ?? pipeline.name ?? `Queue ${index + 1}`).trim(),
      topic: String(pipeline.Topic ?? pipeline.topic ?? '').trim(),
      mode: normalizeQueueMonitorMode(pipeline.Mode ?? pipeline.mode),
      stateFilePath: String(pipeline.StateFilePath ?? pipeline.stateFilePath ?? '').trim(),
      warningThreshold: clampInt(
        pipeline.WarningThreshold ?? pipeline.warningThreshold,
        warningThreshold,
        0,
        1_000_000_000),
      criticalThreshold: clampInt(
        pipeline.CriticalThreshold ?? pipeline.criticalThreshold,
        criticalThreshold,
        1,
        1_000_000_000)
    }))
    .filter(pipeline => !isBlank(pipeline.topic));
}

async function readQueuePipelineStatus(pipeline) {
  const offsets = await readKafkaTopicOffsets(pipeline.topic);
  if (pipeline.mode === 'TopicDepth') {
    return readTopicDepthQueueStatus(pipeline, offsets);
  }

  const stateInfo = await readQueueStateDocument(pipeline.stateFilePath);
  const stateDocument = stateInfo.document;
  const stateTopic = queueStateValue(stateDocument, 'lastInputTopic', 'LastInputTopic');
  const statePartition = queueNumberOrNull(queueStateValue(stateDocument, 'lastInputPartition', 'LastInputPartition'));
  const lastInputOffset = queueNumberOrNull(queueStateValue(stateDocument, 'lastInputOffset', 'LastInputOffset'));
  const lastMethod = queueStateValue(stateDocument, 'lastMethod', 'LastMethod') ?? null;
  const lastEventType = queueStateValue(stateDocument, 'lastEventType', 'LastEventType') ?? null;
  const highOffset = queueOffsetsSum(offsets, 'high');
  const lowOffset = queueOffsetsSum(offsets, 'low');
  const stateTopicMatches = isBlank(stateTopic) || stateTopic === pipeline.topic;
  const canCalculateLag = stateDocument && stateTopicMatches && Number.isFinite(lastInputOffset) && Number.isFinite(statePartition);
  const partitions = offsets.map(offset => queuePartitionStatus(offset, statePartition, lastInputOffset, canCalculateLag));
  const lag = canCalculateLag
    ? queueNumberFromBigInt(partitions.reduce((sum, item) => sum + parseQueueOffset(item.lag), 0n))
    : null;
  const snapshot = updateQueueMonitorSnapshot(pipeline, lag);
  const status = queueLagStatus(lag, pipeline, stateInfo.error || (!stateTopicMatches ? 'state_topic_mismatch' : ''));

  return {
    name: pipeline.name,
    topic: pipeline.topic,
    mode: pipeline.mode,
    status,
    lag,
    warningThreshold: pipeline.warningThreshold,
    criticalThreshold: pipeline.criticalThreshold,
    highOffset: queueNumberFromBigInt(highOffset),
    lowOffset: queueNumberFromBigInt(lowOffset),
    processedNextOffset: queueProcessedNextOffset(partitions),
    lastInputOffset,
    lastInputPartition: statePartition,
    lastEntityId: queueStateValue(stateDocument, 'lastEntityId', 'LastEntityId') ?? null,
    lastMethod,
    lastEventType,
    lastOperation: lastMethod ?? lastEventType,
    lastProcessedAt: queueStateValue(stateDocument, 'processedAt', 'ProcessedAt') ?? null,
    stateFilePath: pipeline.stateFilePath,
    resolvedStateFilePath: stateInfo.resolvedPath,
    stateError: stateInfo.error || (!stateTopicMatches ? `State topic '${stateTopic}' does not match '${pipeline.topic}'.` : null),
    lagDelta: snapshot.lagDelta,
    drainRatePerSecond: snapshot.drainRatePerSecond,
    etaSeconds: snapshot.etaSeconds,
    partitions
  };
}

function readTopicDepthQueueStatus(pipeline, offsets) {
  const highOffset = queueOffsetsSum(offsets, 'high');
  const lowOffset = queueOffsetsSum(offsets, 'low');
  const depth = queueNumberFromBigInt(highOffset > lowOffset ? highOffset - lowOffset : 0n);
  const partitions = offsets.map(offset => queueTopicDepthPartitionStatus(offset));
  const snapshot = updateQueueMonitorSnapshot(pipeline, depth);
  const status = queueLagStatus(depth, pipeline, null);

  return {
    name: pipeline.name,
    topic: pipeline.topic,
    mode: pipeline.mode,
    status,
    lag: depth,
    warningThreshold: pipeline.warningThreshold,
    criticalThreshold: pipeline.criticalThreshold,
    highOffset: queueNumberFromBigInt(highOffset),
    lowOffset: queueNumberFromBigInt(lowOffset),
    processedNextOffset: queueNumberFromBigInt(lowOffset),
    lastInputOffset: null,
    lastInputPartition: null,
    lastEntityId: null,
    lastMethod: null,
    lastEventType: null,
    lastOperation: 'dead-letter',
    lastProcessedAt: null,
    stateFilePath: pipeline.stateFilePath,
    resolvedStateFilePath: '',
    stateError: null,
    lagDelta: snapshot.lagDelta,
    drainRatePerSecond: snapshot.drainRatePerSecond,
    etaSeconds: snapshot.etaSeconds,
    partitions
  };
}

function queuePipelineErrorStatus(pipeline, error) {
  return {
    name: pipeline.name,
    topic: pipeline.topic,
    mode: pipeline.mode,
    status: 'unknown',
    lag: null,
    warningThreshold: pipeline.warningThreshold,
    criticalThreshold: pipeline.criticalThreshold,
    highOffset: null,
    lowOffset: null,
    processedNextOffset: null,
    lastInputOffset: null,
    lastInputPartition: null,
    lastEntityId: null,
    lastMethod: null,
    lastEventType: null,
    lastOperation: null,
    lastProcessedAt: null,
    stateFilePath: pipeline.stateFilePath,
    resolvedStateFilePath: '',
    stateError: error instanceof Error ? error.message : 'queue_status_failed',
    lagDelta: null,
    drainRatePerSecond: null,
    etaSeconds: null,
    partitions: []
  };
}

function normalizeQueueMonitorMode(value) {
  const mode = String(value ?? 'Lag').trim().toLowerCase();
  if (mode === 'topicdepth' || mode === 'topic_depth' || mode === 'depth') {
    return 'TopicDepth';
  }

  return 'Lag';
}

async function readKafkaTopicOffsets(topic) {
  const kafka = createKafkaClient();
  const admin = kafka.admin();
  try {
    await admin.connect();
    return await admin.fetchTopicOffsets(topic);
  } finally {
    await disconnectKafka(admin);
  }
}

async function readQueueStateDocument(configuredPath) {
  if (isBlank(configuredPath)) {
    return {
      resolvedPath: '',
      document: null,
      error: 'state_file_not_configured'
    };
  }

  const resolvedPath = resolveQueueStatePath(configuredPath);
  if (!existsSync(resolvedPath)) {
    return {
      resolvedPath,
      document: null,
      error: 'state_file_missing'
    };
  }

  try {
    return {
      resolvedPath,
      document: JSON.parse(await readFile(resolvedPath, 'utf8')),
      error: null
    };
  } catch (error) {
    return {
      resolvedPath,
      document: null,
      error: error instanceof Error ? error.message : 'state_file_read_failed'
    };
  }
}

function resolveQueueStatePath(configuredPath) {
  const fullPath = isAbsolute(configuredPath)
    ? normalize(configuredPath)
    : resolve(serviceRoot, configuredPath);
  if (!isPathInside(repositoryRoot, fullPath)) {
    throw httpError(400, 'invalid_queue_state_path', 'Queue monitor state file path escapes repository root.');
  }

  return fullPath;
}

function queuePartitionStatus(offset, statePartition, lastInputOffset, canCalculateLag) {
  const partition = Number(offset.partition);
  const low = parseQueueOffset(offset.low);
  const high = parseQueueOffset(offset.high ?? offset.offset);
  const processedNext = canCalculateLag && partition === statePartition
    ? parseQueueOffset(lastInputOffset) + 1n
    : low;
  const lag = high > processedNext ? high - processedNext : 0n;
  return {
    partition,
    low: queueNumberFromBigInt(low),
    high: queueNumberFromBigInt(high),
    processedNext: queueNumberFromBigInt(processedNext),
    lag: queueNumberFromBigInt(lag)
  };
}

function queueTopicDepthPartitionStatus(offset) {
  const partition = Number(offset.partition);
  const low = parseQueueOffset(offset.low);
  const high = parseQueueOffset(offset.high ?? offset.offset);
  const lag = high > low ? high - low : 0n;
  return {
    partition,
    low: queueNumberFromBigInt(low),
    high: queueNumberFromBigInt(high),
    processedNext: queueNumberFromBigInt(low),
    lag: queueNumberFromBigInt(lag)
  };
}

function queueOffsetsSum(offsets, key) {
  return offsets.reduce((sum, offset) => sum + parseQueueOffset(offset[key] ?? offset.offset), 0n);
}

function queueProcessedNextOffset(partitions) {
  if (partitions.length === 0) {
    return null;
  }

  return partitions.reduce((sum, item) => sum + (Number.isFinite(item.processedNext) ? item.processedNext : 0), 0);
}

function queueLagStatus(lag, pipeline, stateError) {
  if (stateError || lag === null || lag === undefined || !Number.isFinite(lag)) {
    return 'unknown';
  }
  if (lag >= pipeline.criticalThreshold) {
    return 'critical';
  }
  if (lag >= pipeline.warningThreshold) {
    return 'warn';
  }
  return 'ok';
}

function updateQueueMonitorSnapshot(pipeline, lag) {
  const key = `${pipeline.mode}|${pipeline.topic}|${pipeline.stateFilePath}`;
  const now = Date.now();
  const previous = queueMonitorSnapshots.get(key);
  const result = {
    lagDelta: null,
    drainRatePerSecond: null,
    etaSeconds: null
  };

  if (previous && Number.isFinite(lag) && Number.isFinite(previous.lag)) {
    const elapsedSeconds = Math.max(0.001, (now - previous.observedAtMs) / 1000);
    result.lagDelta = lag - previous.lag;
    if (result.lagDelta < 0) {
      result.drainRatePerSecond = Math.abs(result.lagDelta) / elapsedSeconds;
      result.etaSeconds = result.drainRatePerSecond > 0 ? lag / result.drainRatePerSecond : null;
    }
  }

  queueMonitorSnapshots.set(key, {
    lag,
    observedAtMs: now
  });
  return result;
}

function queueStateValue(document, ...keys) {
  for (const key of keys) {
    if (document && Object.prototype.hasOwnProperty.call(document, key)) {
      return document[key];
    }
  }

  return undefined;
}

function queueNumberOrNull(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function parseQueueOffset(value) {
  if (value === undefined || value === null || value === '') {
    return 0n;
  }

  try {
    return BigInt(String(value));
  } catch {
    return 0n;
  }
}

function queueNumberFromBigInt(value) {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (value > max) {
    return Number.MAX_SAFE_INTEGER;
  }

  return Number(value);
}

async function readServiceRulesStatus(endpoint) {
  const statusUrl = endpoint.RulesStatusUrl ?? endpoint.rulesStatusUrl ?? '';
  if (isBlank(statusUrl)) {
    return null;
  }

  const token = endpoint.RulesStatusToken
    ?? endpoint.rulesStatusToken
    ?? endpoint.RulesReloadToken
    ?? endpoint.rulesReloadToken
    ?? '';
  const startedAt = Date.now();
  try {
    const result = await fetch(statusUrl, {
      headers: {
        accept: 'application/json',
        ...(isBlank(token) ? {} : { authorization: `Bearer ${token}` })
      },
      signal: AbortSignal.timeout(3000)
    });
    const payload = await safeJson(result);
    const errorCode = publicRulesStatusErrorCode(payload?.code);
    return {
      url: statusUrl,
      ok: result.ok,
      statusCode: result.status,
      latencyMs: Date.now() - startedAt,
      rules: publicRulesStatus(payload?.rules),
      errorCode,
      error: result.ok ? null : (errorCode ? 'Rules artifact status is unavailable.' : `Rules status returned HTTP ${result.status}.`)
    };
  } catch (error) {
    return {
      url: statusUrl,
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - startedAt,
      rules: null,
      errorCode: '',
      error: error instanceof Error ? error.message : 'request_failed'
    };
  }
}

function publicRulesStatus(rules) {
  if (!isPlainObject(rules)) {
    return null;
  }
  const allowedReasons = new Set(['host_profile_required', 'host_profile_unknown', 'host_profile_disabled']);
  const reachabilityIssues = Array.isArray(rules.reachabilityIssues)
    ? rules.reachabilityIssues.filter(item => /^[A-Za-z]+SelectionRules$/.test(String(item?.collection ?? '')) && Number.isSafeInteger(item?.index) && item.index >= 0 && allowedReasons.has(item?.reason)).map(item => ({ collection: item.collection, index: item.index, reason: item.reason }))
    : null;
  if (Array.isArray(rules.reachabilityIssues) && reachabilityIssues.length !== rules.reachabilityIssues.length) return null;
  return {
    name: String(rules.name ?? ''),
    schemaVersion: String(rules.schemaVersion ?? ''),
    rulesVersion: String(rules.rulesVersion ?? ''),
    contentSha256: String(rules.contentSha256 ?? '').toLowerCase(),
    location: String(rules.location ?? ''),
    reachabilityIssues
  };
}

function publicRulesStatusErrorCode(value) {
  const code = String(value ?? '');
  return new Set([
    'rules_file_missing',
    'rules_file_unreadable',
    'rules_invalid',
    'rules_path_invalid',
    'rules_status_failed'
  ]).has(code) ? code : '';
}

async function readRulesApplicationStatus(serviceName, expectedSha256) {
  const endpoint = (config.Services.HealthEndpoints ?? [])
    .find(item => String(item.Name ?? item.name ?? '').toLowerCase() === String(serviceName ?? '').toLowerCase());
  if (!endpoint) {
    return { applied: false, reason: 'service_not_configured', expectedSha256, actualSha256: '' };
  }

  const status = await readServiceRulesStatus(endpoint);
  const actualSha256 = String(status?.rules?.contentSha256 ?? '').toLowerCase();
  const artifactMatched = Boolean(status?.ok) && actualSha256 === String(expectedSha256 ?? '').toLowerCase();
  const reachabilityIssues = status?.rules?.reachabilityIssues ?? null;
  const applied = artifactMatched && Array.isArray(reachabilityIssues) && reachabilityIssues.length === 0;
  if (!applied) {
    logger.warn('Converter rules application could not be fully verified', {
      service: serviceName,
      expectedSha256,
      actualSha256,
      artifactMatched,
      reachabilityIssueCount: reachabilityIssues?.length ?? null,
      statusCode: status?.statusCode ?? null,
      location: status?.rules?.location ?? ''
    });
  }
  return {
    applied,
    reason: applied ? '' : (!status?.ok ? 'rules_status_unavailable' : !artifactMatched ? 'content_sha256_mismatch' : !reachabilityIssues ? 'rules_diagnostics_unavailable' : 'rules_not_fully_applied'),
    artifactMatched,
    reachabilityIssues,
    expectedSha256,
    actualSha256,
    location: status?.rules?.location ?? '',
    status
  };
}

async function readManagementRulesStatus() {
  try {
    const rules = await readCurrentRules();
    return {
      ok: true,
      source: rules.source,
      path: rules.path,
      resolvedPath: rules.resolvedPath,
      name: rules.name,
      schemaVersion: rules.schemaVersion,
      rulesVersion: rules.rulesVersion,
      contentSha256: rules.contentSha256,
      valid: Boolean(rules.validation?.valid)
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'rules_read_failed'
    };
  }
}

async function reloadServiceRules(serviceName) {
  try {
    const result = await reloadServiceRulesCore(serviceName);
    incrementCounter('rules_reload_success');
    return result;
  } catch (error) {
    incrementCounter('rules_reload_failure');
    throw error;
  }
}

function rulesAdminEndpoint(serviceName) {
  const endpoint = (config.Services.HealthEndpoints ?? [])
    .find(item => String(item.Name ?? item.name ?? '').toLowerCase() === String(serviceName ?? '').toLowerCase());
  if (!endpoint) {
    throw httpError(404, 'service_not_found', `Service '${serviceName}' is not configured.`);
  }

  const reloadUrl = endpoint.RulesReloadUrl ?? endpoint.rulesReloadUrl ?? '';
  if (isBlank(reloadUrl)) {
    throw httpError(404, 'rules_reload_not_supported', `Service '${serviceName}' does not support rules reload.`);
  }

  const token = endpoint.RulesReloadToken ?? endpoint.rulesReloadToken ?? '';
  return { endpoint, reloadUrl, token };
}

async function validateConverterCandidate(rules) {
  const { reloadUrl, token } = rulesAdminEndpoint('cmdbkafka2zabbix');
  const content = serializeRules(rules);
  let response;
  try {
    response = await fetch(new URL('/admin/rules-validate', reloadUrl), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(isBlank(token) ? {} : { authorization: `Bearer ${token}` })
      },
      body: content,
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    throw httpError(503, 'rules_validation_unavailable', 'Конвертер недоступен для проверки. Файл не изменён.');
  }
  const result = await safeJson(response);
  if (response.status === 422) {
    const stage = result?.stage === 'parse_json' ? 'parse_json' : 'validate_schema';
    const message = `Конвертер отклонил правила (${stage}). Файл не изменён.`;
    throw httpError(422, 'rules_validation_failed', message, {
      validation: { valid: false, errors: [message], warnings: [] }
    });
  }
  if (!response.ok || result?.valid !== true || result.contentSha256 !== rulesRevision(content)) {
    throw httpError(502, 'rules_validation_unconfirmed',
      `Конвертер не подтвердил проверку файла (HTTP ${response.status}). Файл не изменён.`);
  }
}

async function reloadServiceRulesCore(serviceName) {
  const { endpoint, reloadUrl, token } = rulesAdminEndpoint(serviceName);
  const startedAt = Date.now();
  const response = await fetch(reloadUrl, {
    method: 'POST',
    redirect: 'error',
    headers: {
      accept: 'application/json',
      ...(isBlank(token) ? {} : { authorization: `Bearer ${token}` })
    },
    signal: AbortSignal.timeout(10000)
  });
  const payload = await safeJson(response);
  if (!response.ok) {
    throw httpError(502, 'rules_reload_failed', payload?.detail || payload?.title || payload?.message || `Rules reload returned HTTP ${response.status}.`, {
      service: endpoint.Name,
      statusCode: response.status,
      body: payload
    });
  }

  return {
    service: endpoint.Name,
    ok: true,
    statusCode: response.status,
    latencyMs: Date.now() - startedAt,
    response: payload
  };
}

async function reloadServiceRulesAndVerify(serviceName) {
  const reload = await reloadServiceRules(serviceName);
  if (!equalsIgnoreCase(serviceName, 'cmdbkafka2zabbix')) {
    return { ...reload, applied: true };
  }

  const document = await readActiveRulesDocument(resolveActiveRulesPath(activeRulesSettings()));
  const converterStatus = await readRulesApplicationStatus(serviceName, document.revision);
  return {
    ...reload,
    applied: converterStatus.applied,
    path: activeRulesSettings().filePath,
    resolvedPath: resolveActiveRulesPath(activeRulesSettings()),
    revision: document.revision,
    converterStatus
  };
}

async function readKafkaEvents(url) {
  const eventBrowser = config.EventBrowser ?? {};
  const topics = publicEventTopics();
  if (!eventBrowser.Enabled) {
    return {
      items: [],
      topics,
      selectedTopic: null,
      source: 'disabled',
      message: 'Kafka event browsing is disabled.'
    };
  }

  try {
    validateEventBrowserConfiguration(eventBrowser);
  } catch (error) {
    throw httpError(500, 'kafka_event_browser_config_invalid', error.message);
  }

  if (topics.length === 0) {
    return {
      items: [],
      topics,
      selectedTopic: null,
      source: 'not_configured',
      message: 'Kafka event browsing has no configured topics.'
    };
  }

  const requestedTopic = url.searchParams.get('topic') || topics[0].name;
  const topic = topics.find(item => item.name === requestedTopic);
  if (!topic) {
    throw httpError(400, 'unknown_topic', `Topic '${requestedTopic}' is not configured for event browsing.`);
  }

  const maxMessages = clampInt(url.searchParams.get('maxMessages'), eventBrowser.MaxMessages ?? 50, 1, 500);
  const readTimeoutMs = clampInt(url.searchParams.get('readTimeoutMs'), eventBrowser.ReadTimeoutMs ?? 2500, 500, 30000);
  const eventReadId = randomUUID();
  let items;
  try {
    items = await readKafkaTopicMessages({
      kafka: createKafkaClient(),
      topic,
      maxMessages,
      readTimeoutMs,
      groupId: `${config.EventBrowser.ClientId || 'monitoring-ui-api-events'}-${randomUUID()}`,
      onStage: (stage, labels = {}) => {
        const error = labels.error;
        logger.debugBasic('Event Browser Kafka read stage', {
          eventReadId,
          topic: topic.name,
          stage,
          partition: labels.partition
        });
        if (error) {
          logger.error('Event Browser Kafka consumer crashed', {
            eventReadId,
            topic: topic.name,
            stage,
            kafkaErrorType: error.name
          }, error);
        }
      }
    });
  } catch (error) {
    const cause = error instanceof EventBrowserReadError && error.cause instanceof Error ? error.cause : error;
    logger.error('Event Browser Kafka read failed', {
      eventReadId,
      topic: topic.name,
      stage: error instanceof EventBrowserReadError ? error.stage : 'client-create',
      kafkaErrorType: cause instanceof Error ? cause.name : 'UnknownError'
    }, cause instanceof Error ? cause : null);
    throw httpError(502, 'kafka_event_browser_error', 'Kafka event browsing failed. Use the diagnostic ID in service logs.', {
      eventReadId
    });
  }

  return {
    items,
    topics,
    selectedTopic: topic.name,
    source: 'kafka',
    settings: {
      bootstrapServers: eventBrowser.BootstrapServers,
      maxMessages,
      readTimeoutMs
    },
    message: items.length === 0 ? 'Topic has no readable messages in the selected offset window.' : ''
  };
}

function createKafkaClient() {
  const eventBrowser = config.EventBrowser ?? {};
  const brokers = normalizeStringArray(eventBrowser.BootstrapServers);
  if (brokers.length === 0) {
    throw httpError(500, 'kafka_event_browser_config_invalid', 'EventBrowser.BootstrapServers is not configured.');
  }

  return new Kafka({
    clientId: eventBrowser.ClientId || 'monitoring-ui-api-events',
    brokers,
    ssl: kafkaSslOptions(eventBrowser),
    sasl: kafkaSaslOptions(eventBrowser),
    connectionTimeout: clampInt(eventBrowser.ReadTimeoutMs, 2500, 500, 30000),
    requestTimeout: clampInt(eventBrowser.ReadTimeoutMs, 2500, 500, 30000),
    logLevel: logLevel.NOTHING
  });
}

function kafkaSslOptions(eventBrowser) {
  const protocol = eventBrowser.SecurityProtocol ?? 'Plaintext';
  if (!String(protocol).toLowerCase().includes('ssl')) {
    return undefined;
  }

  return {
    rejectUnauthorized: eventBrowser.SslRejectUnauthorized !== false,
    ca: readOptionalPem(eventBrowser.SslCaLocation),
    cert: readOptionalPem(eventBrowser.SslCertificateLocation),
    key: readOptionalPem(eventBrowser.SslKeyLocation)
  };
}

function readOptionalPem(path) {
  return isBlank(path) ? undefined : readFileSync(resolveServicePath(path, false), 'utf8');
}

function kafkaSaslOptions(eventBrowser) {
  const protocol = eventBrowser.SecurityProtocol ?? 'Plaintext';
  if (!String(protocol).toLowerCase().includes('sasl')) {
    return undefined;
  }

  const mechanism = kafkaSaslMechanism(eventBrowser.SaslMechanism);
  if (!mechanism) {
    throw httpError(500, 'kafka_event_browser_config_invalid', 'EventBrowser.SaslMechanism must be Plain, ScramSha256, or ScramSha512 for a SASL Kafka protocol.');
  }

  if (isBlank(eventBrowser.Username) || isBlank(eventBrowser.Password)) {
    throw httpError(500, 'kafka_event_browser_config_invalid', 'EventBrowser SASL username/password are required.');
  }

  return {
    mechanism,
    username: eventBrowser.Username,
    password: eventBrowser.Password
  };
}

async function disconnectKafka(client) {
  try {
    await client.disconnect();
  } catch {
    // Ignore cleanup errors after read timeout or failed connection attempts.
  }
}

async function readCurrentRules() {
  const settings = activeRulesSettings();
  const path = resolveActiveRulesPath(settings);
  const document = await readActiveRulesDocument(path);
  const rules = document.rules;
  return {
    path: settings.filePath,
    resolvedPath: path,
    source: 'active',
    revision: document.revision,
    contentSha256: document.revision,
    publishEnabled: settings.writeEnabled,
    fileName: basename(path),
    schemaVersion: rules.schemaVersion,
    rulesVersion: rules.rulesVersion ?? '',
    name: rules.name,
    validation: await validateRulesObject(rules),
    content: rules
  };
}

async function publishActiveRules(payload) {
  const settings = activeRulesSettings();
  if (!settings.writeEnabled) {
    throw httpError(403, 'rules_publish_disabled', 'Active rules publishing is disabled by configuration.');
  }

  const expectedRevision = requiredActiveRulesRevision(payload);
  const rules = normalizeRulesPayload(payload);
  removeObsoleteProfileOptions(rules);
  const validation = await validateRulesObject(rules);
  if (!validation.valid) {
    throw httpError(422, 'rules_validation_failed', 'Conversion rules validation failed.', { validation });
  }

  return runActiveRulesOperation(async () => {
    const path = resolveActiveRulesPath(settings);
    const checkRevision = async () => {
      const current = await readActiveRulesDocument(path);
      if (current.revision === expectedRevision) return;
      throw httpError(409, 'rules_revision_conflict', 'The active rules file changed. Reload it before publishing your draft.', {
        expectedRevision,
        currentRevision: current.revision,
        currentRulesVersion: current.rules.rulesVersion ?? ''
      });
    };
    await checkRevision();
    await validateConverterCandidate(rules);
    await checkRevision();
    const written = await writeRulesAtomically(path, rules);
    try {
      const reload = await reloadServiceRules('cmdbkafka2zabbix');
      const converterStatus = await readRulesApplicationStatus('cmdbkafka2zabbix', written.revision);
      return {
        saved: true,
        applied: converterStatus.applied,
        path: settings.filePath,
        resolvedPath: path,
        revision: written.revision,
        rulesVersion: rules.rulesVersion ?? '',
        validation,
        reload,
        converterStatus
      };
    } catch (error) {
      logger.warn('Conversion rules were saved but the converter reload failed', {
        path: settings.filePath,
        rulesVersion: rules.rulesVersion ?? '',
        error: error instanceof Error ? error.message : 'rules_reload_failed'
      });
      return {
        saved: true,
        applied: false,
        path: settings.filePath,
        resolvedPath: path,
        revision: written.revision,
        rulesVersion: rules.rulesVersion ?? '',
        validation,
        reload: {
          ok: false,
          error: error instanceof Error ? error.message : 'rules_reload_failed'
        }
      };
    }
  });
}

async function retryActiveRulesReload() {
  const settings = activeRulesSettings();
  if (!settings.writeEnabled) {
    throw httpError(403, 'rules_publish_disabled', 'Active rules publishing is disabled by configuration.');
  }

  return runActiveRulesOperation(async () => {
    const path = resolveActiveRulesPath(settings);
    const document = await readActiveRulesDocument(path);
    const reload = await reloadServiceRules('cmdbkafka2zabbix');
    const converterStatus = await readRulesApplicationStatus('cmdbkafka2zabbix', document.revision);
    return {
      applied: converterStatus.applied,
      path: settings.filePath,
      resolvedPath: path,
      revision: document.revision,
      rulesVersion: document.rules.rulesVersion ?? '',
      reload,
      converterStatus
    };
  });
}

function requiredActiveRulesRevision(payload) {
  const revision = String(payload?.expectedRevision ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(revision)) {
    throw httpError(422, 'rules_revision_required', 'expectedRevision must be the 64-character revision returned by /api/rules/current.');
  }

  return revision;
}

async function validateRulesPayload(payload) {
  const rules = isEmptyObject(payload) ? (await readCurrentRules()).content : normalizeRulesPayload(payload);
  return validateRulesObject(rules);
}

async function validateRulesObject(rules) {
  const errors = [];
  const warnings = [];

  requireString(rules, 'schemaVersion', errors);
  requireString(rules, 'rulesVersion', errors);
  requireString(rules, 'name', errors);
  requireObject(rules, 'source', errors);
  requireObject(rules, 'zabbix', errors);
  requireObject(rules, 'defaults', errors);
  requireArray(rules, 'eventRoutingRules', errors);
  requireArrayProperty(rules, 'groupSelectionRules', errors);
  requireArrayProperty(rules, 'templateSelectionRules', errors);
  requireArrayProperty(rules, 'interfaceAddressRules', errors);
  requireArrayProperty(rules, 'interfaceSelectionRules', errors);
  requireArrayProperty(rules, 'tagSelectionRules', errors);
  errors.push(...validateRulesConditions(rules));
  errors.push(...strategyErrors(rules));
  warnings.push(...strategyWarnings(rules));
  for (const tie of strategyTies(rules)) {
    warnings.push(`${tie.profile}: ${tie.key}, priority ${tie.priority}: ${tie.names.join(', ')}. firstMatch uses file order.`);
  }
  errors.push(...ignoredProfileScopedRules(rules).map(item => {
    const profile = item.profileName ? " '" + item.profileName + "'" : '';
    return item.collection + '[' + item.index + '] must declare one known hostProfile with root all/equals scope: '
      + item.reason + profile + '.';
  }));
  errors.push(...validateActiveProfileRoutes(rules));
  if (rules.renameExistingHosts !== undefined && typeof rules.renameExistingHosts !== 'boolean') {
    errors.push('renameExistingHosts must be boolean.');
  }
  const hostPatterns = new Set();
  for (const [index, profile] of (Array.isArray(rules.hostProfiles) ? rules.hostProfiles : []).entries()) {
    if (profile?.hostNaming == null) continue;
    const path = `hostProfiles[${index}].hostNaming`;
    const classes = ruleClassConditions(profile);
    const keys = Object.keys(rules.source?.fields ?? {});
    for (const pattern of [profile.hostNaming.host, ...(profile.hostNaming.name == null ? [] : [profile.hostNaming.name])]) {
      const fields = hostNameFields(pattern);
      if (!fields || fields.some(field => {
        if (equalsIgnoreCase(field, 'Code')) return false;
        const key = keys.find(key => equalsIgnoreCase(key, field));
        const owner = key && String(rules.source.fields[key]?.cmdbPath ?? '').split('.')[0];
        return !key || (owner && !classes.some(name => equalsIgnoreCase(name, owner)));
      })) errors.push(`${path} contains an invalid pattern or an unavailable source field.`);
    }
    if (profile.enabled !== false) {
      for (const className of classes) {
        const key = `${className}:${String(profile.hostNaming.host).trim()}`.toLowerCase();
        if (hostPatterns.has(key)) errors.push(`${path} duplicates a technical name pattern for the class.`);
        hostPatterns.add(key);
      }
    }
  }

  for (const eventType of ['create', 'update', 'delete']) {
    if (!rules.eventRoutingRules?.some(route => equalsIgnoreCase(route.eventType, eventType))) {
      errors.push(`eventRoutingRules must contain '${eventType}'.`);
    }
  }

  for (const templateName of [
    'hostCreateJsonRpcRequestLines',
    'hostUpdateJsonRpcRequestLines',
    'hostDeleteJsonRpcRequestLines',
    'hostGetByHostJsonRpcRequestLines'
  ]) {
    if (!Array.isArray(rules.t4Templates?.[templateName]) || rules.t4Templates[templateName].length === 0) {
      errors.push(`t4Templates.${templateName} must be a non-empty array.`);
    }
  }

  const hostGetTemplate = (rules.t4Templates?.hostGetByHostJsonRpcRequestLines ?? []).join('\n');
  for (const marker of ['cmdb2monitoring', 'fallbackForMethod', 'fallbackUpdateParams', 'fallbackCreateParams', 'createOnUpdateWhenMissing', 'selectInterfaces']) {
    if (!hostGetTemplate.includes(marker)) {
      errors.push(`hostGetByHostJsonRpcRequestLines must contain '${marker}'.`);
    }
  }

  await validateRulesAgainstCatalogs(rules, errors, warnings);

  return {
    valid: errors.length === 0,
    errors,
    warnings
  };
}

function validateActiveProfileRoutes(rules) {
  const duplicateEventTypes = (rules.eventRoutingRules ?? [])
    .map((route, index) => ({ eventType: String(route.eventType ?? '').trim(), index }))
    .filter(route => route.eventType)
    .reduce((duplicates, route) => {
      const key = route.eventType.toLowerCase();
      const entries = duplicates.get(key) ?? [];
      entries.push(route);
      duplicates.set(key, entries);
      return duplicates;
    }, new Map());
  const errors = [...duplicateEventTypes.values()]
    .filter(routes => routes.length > 1)
    .map(routes => `eventRoutingRules declares duplicate eventType '${routes[0].eventType}' at indexes ${routes.map(route => route.index).join(', ')}.`);
  errors.push(...eventRouteErrors(rules));
  const profiles = (rules.hostProfiles ?? []).filter(profile => profile.enabled !== false);
  if (profiles.length === 0) {
    return errors;
  }
  const enabledRoutes = (rules.eventRoutingRules ?? [])
    .filter(route => route.publish !== false)
    .map(route => String(route.eventType ?? '').toLowerCase());
  if (!enabledRoutes.some(eventType => eventType === 'create' || eventType === 'update')) {
    errors.push('Active hostProfiles require a publish-enabled create or update event route.');
  }
  return errors;
}

async function validateRulesAgainstCatalogs(rules, errors, warnings) {
  const ruleReferences = {
    ...rules,
    catalog: undefined
  };
  const zabbixCatalog = await tryReadCatalogCache(config.Zabbix.Catalog.CacheFilePath);
  if (zabbixCatalog?.templates?.length) {
    const templateIds = new Set(zabbixCatalog.templates.map(template => String(template.templateid)));
    for (const templateId of collectLookupIds(ruleReferences, 'templateid')) {
      if (!templateIds.has(templateId)) {
        errors.push(`Zabbix templateid '${templateId}' is not present in catalog cache.`);
      }
    }
  } else if (config.Zabbix.Catalog.ValidateRulesAgainstCatalog) {
    warnings.push('Zabbix catalog cache is empty; template/group validation against catalog was skipped.');
  }

  if (zabbixCatalog?.hostGroups?.length) {
    const groupIds = new Set(zabbixCatalog.hostGroups.map(group => String(group.groupid)));
    for (const groupId of collectLookupIds(ruleReferences, 'groupid')) {
      if (!groupIds.has(groupId)) {
        errors.push(`Zabbix host groupid '${groupId}' is not present in catalog cache.`);
      }
    }
  }

  const cmdbuildCatalog = await tryReadCatalogCache(config.Cmdbuild.Catalog.CacheFilePath);
  if (cmdbuildCatalog?.classes?.length && Array.isArray(rules.source?.entityClasses)) {
    const classNames = new Set(cmdbuildCatalog.classes.map(item => String(item.name).toLowerCase()));
    for (const className of rules.source.entityClasses) {
      if (!classNames.has(String(className).toLowerCase())) {
        errors.push(`CMDBuild class '${className}' is not present in catalog cache.`);
      }
    }
  } else if (config.Cmdbuild.Catalog.ValidateRulesAgainstCatalog) {
    warnings.push('CMDBuild catalog cache is empty; class/attribute validation against catalog was skipped.');
  }
}

async function dryRunRules(payload) {
  const rules = payload?.rules ? normalizeRulesPayload({ content: payload.rules }) : (await readCurrentRules()).content;
  const source = payload?.payload ?? payload?.source ?? {};
  const validation = await validateRulesObject(rules);
  const cmdbuildCatalog = await tryReadCatalogCache(config.Cmdbuild.Catalog.CacheFilePath);
  const normalized = resolveLookupFieldsFromCatalog(normalizeSourcePayload(source, rules), rules, cmdbuildCatalog);
  const route = (rules.eventRoutingRules ?? []).find(item => equalsIgnoreCase(item.eventType, normalized.eventType));
  const profiles = auditHostProfilesForSource(rules, normalized)
    .filter(profile => isBlank(normalized.hostProfile) || equalsIgnoreCase(profile.name, normalized.hostProfile));
  const models = profiles.map(profile => {
    const name = isBlank(profile.name) ? 'default' : profile.name;
    return buildDryRunModel(rules, { ...normalized, hostProfile: name, outputProfile: name }, route, profile);
  });
  const needsTemplate = ['create', 'update'].includes(String(normalized.eventType).toLowerCase());
  const suppression = needsTemplate && auditSuppressionForSource(rules, normalized);
  const named = models.filter(model => !model.invalidHostName);
  const publishable = needsTemplate ? named.filter(model => model.templates.length > 0) : named;
  const preview = publishable[0] ?? models[0] ?? buildDryRunModel(rules, normalized, route);
  let skipReason = null;
  if (!route) skipReason = `event type '${normalized.eventType || ''}' is not routed`;
  else if (route.publish === false) skipReason = `event type '${route.eventType}' is disabled for publishing`;
  else if (suppression) {
    skipReason = `monitoring_suppressed:${firstNonBlank(suppression.name, 'unnamed')}:${firstNonBlank(suppression.reason, 'matched')}`;
  } else if (!models.length) skipReason = 'no_host_profile_matched';
  else if (!named.length) skipReason = 'invalid_host_name';
  else if (needsTemplate && !publishable.length) skipReason = 'no_template_rule_matched';
  const results = skipReason ? [] : publishable;

  return {
    validation,
    source: normalized,
    route: route ? {
      eventType: route.eventType,
      method: route.method,
      requiresZabbixHostId: Boolean(route.requiresZabbixHostId),
      fallbackMethod: route.fallbackMethod || null,
      fallbackForMethod: preview.fallbackForMethod
    } : null,
    summary: {
      resultCount: results.length,
      skipReason
    },
    result: results[0] ?? null,
    results,
    preview
  };
}

async function createStarterRules() {
  const templatePath = 'rules/cmdbuild-to-zabbix-host-create.production-empty.json';
  const template = JSON.parse(await readFile(resolveRepoPath(templatePath), 'utf8'));
  const current = await readCurrentRules();
  const cmdbuildCatalog = await tryReadCatalogCache(config.Cmdbuild.Catalog.CacheFilePath);
  const zabbixCatalog = await tryReadCatalogCache(config.Zabbix.Catalog.CacheFilePath);
  assertStarterCatalogCaches(cmdbuildCatalog, zabbixCatalog);
  const rules = structuredClone(template);
  const generatedAt = new Date().toISOString();
  const hostGroups = normalizeStarterHostGroups(zabbixCatalog?.hostGroups);
  const templates = normalizeStarterTemplates(zabbixCatalog?.templates);
  const templateGroups = normalizeStarterTemplateGroups(zabbixCatalog?.templateGroups);

  rules.name = 'cmdbuild-to-zabbix-host-create-production-starter';
  rules.rulesVersion = `starter-${generatedAt.replace(/[:.]/g, '-')}`;
  rules.description = `Clean production starter generated from current monitoring-ui-api environment at ${generatedAt}. Routes remain publish=false until an operator completes and validates rules.`;
  rules.source = {
    ...(rules.source ?? {}),
    topic: selectCmdbuildEventsTopic()
  };
  rules.zabbix = {
    ...(rules.zabbix ?? {}),
    apiEndpoint: config.Zabbix?.ApiEndpoint ?? zabbixCatalog?.zabbixEndpoint ?? ''
  };
  rules.catalog = {
    ...(rules.catalog ?? {}),
    generatedAt,
    hostGroups,
    templateGroups,
    templates,
    proxies: normalizeStarterByFields(zabbixCatalog?.proxies, ['proxyid', 'name', 'operating_mode']),
    proxyGroups: normalizeStarterByFields(zabbixCatalog?.proxyGroups, ['proxy_groupid', 'name', 'failover_delay']),
    globalMacros: normalizeStarterByFields(zabbixCatalog?.globalMacros, ['globalmacroid', 'macro', 'description', 'type']),
    hostMacros: normalizeStarterHostMacros(zabbixCatalog?.hostMacros),
    inventoryFields: normalizeStarterByFields(zabbixCatalog?.inventoryFields ?? zabbixInventoryFields(), ['name']),
    interfaceProfiles: normalizeStarterByFields(zabbixCatalog?.interfaceProfiles ?? zabbixInterfaceProfiles(), ['name', 'type', 'defaultPort', 'payload']),
    hostStatuses: normalizeStarterByFields(zabbixCatalog?.hostStatuses ?? zabbixHostStatuses(), ['status', 'name']),
    tlsPskModes: normalizeStarterByFields(zabbixCatalog?.tlsPskModes ?? zabbixTlsPskModes(), ['name', 'tls_connect', 'tls_accept']),
    maintenances: normalizeStarterByFields(zabbixCatalog?.maintenances, ['maintenanceid', 'name', 'maintenance_type']),
    valueMaps: normalizeStarterValueMaps(zabbixCatalog?.valueMaps),
    cmdbuild: normalizeStarterCmdbuildCatalog(cmdbuildCatalog)
  };
  rules.lookups = {
    ...(rules.lookups ?? {}),
    hostGroups,
    templates
  };
  delete rules.lookups.templateGroups;

  if (!hasCompleteT4Templates(rules) && hasCompleteT4Templates(current.content)) {
    rules.t4Templates = structuredClone(current.content.t4Templates);
  }

  const validation = await validateRulesObject(rules);
  return {
    generatedAt,
    templatePath,
    targetPath: config.Rules.RulesFilePath,
    saved: false,
    note: 'Starter was generated in memory only. Save it through the browser, review it locally, then publish it to the rules git repository outside monitoring-ui-api.',
    source: {
      topic: rules.source.topic,
      zabbixApiEndpoint: rules.zabbix.apiEndpoint,
      catalogSyncedAt: zabbixCatalog?.syncedAt ?? null,
      cmdbuildCatalogSyncedAt: cmdbuildCatalog?.syncedAt ?? null,
      zabbixCatalogSyncedAt: zabbixCatalog?.syncedAt ?? null,
      cmdbuildCatalogCounts: {
        classes: rules.catalog.cmdbuild.classes.length,
        attributes: rules.catalog.cmdbuild.attributes.length,
        lookups: rules.catalog.cmdbuild.lookups.length,
        domains: rules.catalog.cmdbuild.domains.length
      },
      catalogCounts: {
        hostGroups: rules.catalog.hostGroups.length,
        templates: rules.catalog.templates.length,
        templateGroups: rules.catalog.templateGroups.length,
        proxies: rules.catalog.proxies.length,
        proxyGroups: rules.catalog.proxyGroups.length,
        globalMacros: rules.catalog.globalMacros.length,
        hostMacros: rules.catalog.hostMacros.length,
        inventoryFields: rules.catalog.inventoryFields.length,
        maintenances: rules.catalog.maintenances.length,
        valueMaps: rules.catalog.valueMaps.length
      }
    },
    validation,
    content: rules
  };
}

function assertStarterCatalogCaches(cmdbuildCatalog, zabbixCatalog) {
  const catalogs = [
    starterCatalogStatus('cmdbuild', config.Cmdbuild.Catalog.CacheFilePath, cmdbuildCatalog, ['classes', 'attributes']),
    starterCatalogStatus('zabbix', config.Zabbix.Catalog.CacheFilePath, zabbixCatalog, ['hostGroups', 'templates'])
  ];
  const missing = catalogs.filter(item => !item.ready);
  if (missing.length === 0) {
    return;
  }

  throw httpError(
    409,
    'starter_catalog_cache_empty',
    'CMDBuild and Zabbix catalog caches must be loaded before creating an empty rules starter.',
    { catalogs, missing: missing.map(item => item.system) }
  );
}

function starterCatalogStatus(system, path, catalog, requiredCollections) {
  const collectionCounts = Object.fromEntries(requiredCollections.map(collection => [
    collection,
    Array.isArray(catalog?.[collection]) ? catalog[collection].length : 0
  ]));
  const emptyCollections = Object.entries(collectionCounts)
    .filter(([, count]) => count === 0)
    .map(([collection]) => collection);
  const exists = Boolean(catalog) && catalog.exists !== false;

  return {
    system,
    path,
    exists,
    syncedAt: catalog?.syncedAt ?? null,
    requiredCollections,
    collectionCounts,
    emptyCollections,
    ready: exists && emptyCollections.length === 0
  };
}

function selectCmdbuildEventsTopic() {
  const topics = publicEventTopics();
  return topics.find(topic =>
    equalsIgnoreCase(topic.service, 'cmdbwebhooks2kafka')
    && equalsIgnoreCase(topic.direction, 'output'))?.name
    ?? topics.find(topic => topic.name.includes('cmdbuild.webhooks'))?.name
    ?? '';
}

function hasCompleteT4Templates(rules) {
  return [
    'hostCreateJsonRpcRequestLines',
    'hostUpdateJsonRpcRequestLines',
    'hostDeleteJsonRpcRequestLines',
    'hostGetByHostJsonRpcRequestLines'
  ].every(templateName => Array.isArray(rules?.t4Templates?.[templateName]) && rules.t4Templates[templateName].length > 0);
}

function normalizeStarterHostGroups(items = []) {
  return normalizeStarterByFields(items, ['name', 'groupid']);
}

function normalizeStarterTemplateGroups(items = []) {
  return normalizeStarterByFields(items, ['name', 'groupid']);
}

function normalizeStarterTemplates(items = []) {
  return normalizeStarterByFields(items, ['name', 'templateid', 'host']);
}

function normalizeStarterHostMacros(items = []) {
  return normalizeStarterByFields(items, ['hostmacroid', 'hostid', 'macro', 'description', 'type', 'host']);
}

function normalizeStarterValueMaps(items = []) {
  return (Array.isArray(items) ? items : [])
    .map(item => ({
      ...pickFields(item, ['valuemapid', 'name']),
      mappings: Array.isArray(item?.mappings)
        ? item.mappings.map(mapping => pickFields(mapping, ['type', 'value', 'newvalue']))
        : []
    }))
    .filter(item => Object.keys(item).some(key => key !== 'mappings' || item.mappings.length > 0));
}

function normalizeStarterCmdbuildCatalog(catalog = {}) {
  return {
    syncedAt: catalog?.syncedAt ?? null,
    cmdbuildEndpoint: catalog?.cmdbuildEndpoint ?? null,
    classes: normalizeStarterByFields(catalog?.classes, ['name', 'description', 'active', 'parent']),
    attributes: (Array.isArray(catalog?.attributes) ? catalog.attributes : [])
      .map(item => ({
        className: item.className,
        items: normalizeStarterByFields(item.items, [
          'name',
          'description',
          'type',
          'lookupType',
          'targetClass',
          'domain',
          'direction',
          'index'
        ])
      }))
      .filter(item => item.className && item.items.length > 0),
    lookups: (Array.isArray(catalog?.lookups) ? catalog.lookups : [])
      .map(item => ({
        ...pickFields(item, ['name', 'description', '_id']),
        values: normalizeStarterByFields(item.values, ['code', 'description', '_id', 'active'])
      }))
      .filter(item => Object.keys(item).some(key => key !== 'values' || item.values.length > 0)),
    domains: normalizeStarterByFields(catalog?.domains, ['name', 'description', 'source', 'destination', 'cardinality'])
  };
}

function normalizeStarterByFields(items = [], fields = []) {
  return (Array.isArray(items) ? items : [])
    .map(item => pickFields(item, fields))
    .filter(item => Object.keys(item).length > 0);
}

function pickFields(item, fields) {
  const result = {};
  for (const field of fields) {
    if (item?.[field] !== undefined && item[field] !== null && item[field] !== '') {
      result[field] = item[field];
    }
  }
  return result;
}

async function uploadRules(payload) {
  if (!config.Rules.AllowUpload) {
    throw httpError(403, 'rules_local_file_disabled', 'Local rules file processing is disabled by configuration.');
  }

  const rules = normalizeRulesPayload(payload);
  const validation = await validateRulesObject(rules);
  if (!validation.valid) {
    return {
      saved: false,
      validation,
      content: rules
    };
  }

  return {
    saved: false,
    path: config.Rules.RulesFilePath,
    note: 'monitoring-ui-api does not write or commit conversion rules. Save the JSON through the browser and publish it to git outside the application.',
    validation,
    content: rules
  };
}

async function fixRulesMapping(payload) {
  if (!config.Rules.AllowUpload) {
    throw httpError(403, 'rules_local_file_disabled', 'Local rules file processing is disabled by configuration.');
  }

  const operations = normalizeRulesFixOperations(payload?.operations);
  if (operations.length === 0) {
    throw httpError(400, 'empty_rules_fix', 'No mapping fix operations were selected.');
  }

  const current = await readCurrentRules();
  const rules = structuredClone(current.content);
  const changes = applyRulesFixOperations(rules, operations);
  const validation = await validateRulesObject(rules);

  if (!validation.valid) {
    return {
      saved: false,
      path: config.Rules.RulesFilePath,
      validation,
      changes,
      content: rules
    };
  }

  if (changes.length === 0) {
    return {
      saved: false,
      path: config.Rules.RulesFilePath,
      validation,
      changes,
      content: rules
    };
  }

  return {
    saved: false,
    path: config.Rules.RulesFilePath,
    note: 'Rules were changed in memory only. Save the returned JSON through the browser and publish it to git outside monitoring-ui-api.',
    validation,
    changes,
    content: rules
  };
}

function normalizeRulesFixOperations(value) {
  if (!Array.isArray(value)) {
    throw httpError(400, 'invalid_rules_fix', 'operations must be an array.');
  }

  return value.slice(0, 250).map(operation => ({
    scope: String(operation?.scope ?? ''),
    kind: String(operation?.kind ?? ''),
    id: String(operation?.id ?? ''),
    name: String(operation?.name ?? ''),
    className: String(operation?.className ?? ''),
    fieldKey: String(operation?.fieldKey ?? ''),
    source: String(operation?.source ?? '')
  })).filter(operation => operation.scope && operation.kind);
}

function applyRulesFixOperations(rules, operations) {
  const changes = [];
  for (const operation of operations) {
    if (operation.scope === 'zabbix' && operation.kind === 'hostGroup') {
      removeRuleItemReferences(rules, operation, {
        lookupPath: ['lookups', 'hostGroups'],
        defaultsPath: ['defaults', 'hostGroups'],
        rulesList: 'groupSelectionRules',
        itemProperty: 'hostGroups',
        idField: 'groupid'
      }, changes);
    } else if (operation.scope === 'zabbix' && operation.kind === 'template') {
      removeRuleItemReferences(rules, operation, {
        lookupPath: ['lookups', 'templates'],
        defaultsPath: ['defaults', 'templates'],
        rulesList: 'templateSelectionRules',
        itemProperty: 'templates',
        idField: 'templateid'
      }, changes);
    } else if (operation.scope === 'zabbix' && operation.kind === 'templateGroup') {
      removeRuleItemReferences(rules, operation, {
        lookupPath: ['lookups', 'templateGroups'],
        defaultsPath: ['defaults', 'templateGroups'],
        rulesList: 'templateGroupSelectionRules',
        itemProperty: 'templateGroups',
        idField: 'groupid'
      }, changes);
    } else if (operation.scope === 'cmdbuild' && operation.kind === 'class') {
      removeSourceClassReference(rules, operation, changes);
    } else if (operation.scope === 'cmdbuild' && operation.kind === 'attribute') {
      removeSourceFieldReference(rules, operation, changes);
    }
  }

  return changes;
}

function removeRuleItemReferences(rules, operation, spec, changes) {
  const matcher = item => sameRulesFixItem(item, spec.idField, operation.id, operation.name);
  let removed = 0;
  removed += removeItemsAtPath(rules, spec.lookupPath, matcher);
  removed += removeItemsAtPath(rules, spec.defaultsPath, matcher);
  for (const rule of rules[spec.rulesList] ?? []) {
    removed += removeItemsFromArray(rule[spec.itemProperty], matcher);
  }

  if (removed > 0) {
    changes.push({
      scope: operation.scope,
      kind: operation.kind,
      id: operation.id,
      name: operation.name,
      removed
    });
  }
}

function removeSourceClassReference(rules, operation, changes) {
  const removed = removeItemsFromArray(rules.source?.entityClasses, item => sameNormalized(item, operation.className));
  if (removed > 0) {
    changes.push({
      scope: operation.scope,
      kind: operation.kind,
      className: operation.className,
      removed
    });
  }
}

function removeSourceFieldReference(rules, operation, changes) {
  const fields = rules.source?.fields;
  if (!fields || !fields[operation.fieldKey]) {
    return;
  }

  const source = fields[operation.fieldKey]?.source;
  if (operation.source && !sameNormalized(source, operation.source)) {
    return;
  }

  delete fields[operation.fieldKey];
  changes.push({
    scope: operation.scope,
    kind: operation.kind,
    className: operation.className,
    fieldKey: operation.fieldKey,
    source: operation.source,
    removed: 1
  });
}

function removeItemsAtPath(root, path, matcher) {
  const items = path.reduce((current, part) => current?.[part], root);
  return removeItemsFromArray(items, matcher);
}

function removeItemsFromArray(items, matcher) {
  if (!Array.isArray(items)) {
    return 0;
  }

  const originalLength = items.length;
  const kept = items.filter(item => !matcher(item));
  items.splice(0, items.length, ...kept);
  return originalLength - kept.length;
}

function sameRulesFixItem(item, idField, id, name) {
  const wanted = [id, name].map(normalizeToken).filter(Boolean);
  if (wanted.length === 0) {
    return false;
  }

  return [item?.[idField], item?.name, item?.host]
    .map(normalizeToken)
    .some(candidate => wanted.includes(candidate));
}

function sameNormalized(left, right) {
  return normalizeToken(left) === normalizeToken(right);
}

async function syncZabbixCatalog(session) {
  try {
    const catalog = await syncZabbixCatalogCore(session);
    incrementCounter('zabbix_catalog_sync_success');
    return catalog;
  } catch (error) {
    incrementCounter('zabbix_catalog_sync_failure');
    throw error;
  }
}

async function syncZabbixCatalogCore(session) {
  const credentials = requireZabbixSessionCredentials(session);
  const apiEndpoint = credentials.apiEndpoint || config.Zabbix.ApiEndpoint;
  const token = await resolveZabbixToken(apiEndpoint, credentials);
  const zabbixVersion = await readZabbixVersion(apiEndpoint);
  const hostGroups = await zabbixCall(apiEndpoint, token, 'hostgroup.get', {
    output: ['groupid', 'name']
  });
  const templateGroups = await zabbixCallOptional(apiEndpoint, token, 'templategroup.get', {
    output: ['groupid', 'name']
  });
  const templates = await zabbixCall(apiEndpoint, token, 'template.get', {
    output: ['templateid', 'host', 'name'],
    selectTemplateGroups: ['groupid', 'name'],
    selectParentTemplates: ['templateid', 'host', 'name'],
    selectItems: ['itemid', 'key_', 'name', 'inventory_link'],
    selectDiscoveryRules: ['itemid', 'key_', 'name']
  });
  const hosts = await zabbixCallOptional(apiEndpoint, token, 'host.get', {
    output: ['hostid', 'host', 'name'],
    selectTags: ['tag', 'value'],
    selectParentTemplates: ['templateid', 'host', 'name']
  });
  const tags = collectZabbixTags(hosts);
  const proxies = await zabbixCallOptional(apiEndpoint, token, 'proxy.get', {
    output: ['proxyid', 'name']
  });
  const proxyGroups = await zabbixCallOptional(apiEndpoint, token, 'proxygroup.get', {
    output: ['proxy_groupid', 'name']
  });
  const globalMacros = await zabbixCallOptional(apiEndpoint, token, 'globalmacro.get', {
    output: ['globalmacroid', 'macro', 'value', 'description', 'type']
  });
  const hostMacros = await zabbixCallOptional(apiEndpoint, token, 'usermacro.get', {
    output: ['hostmacroid', 'hostid', 'macro', 'value', 'description', 'type'],
    selectHosts: ['hostid', 'host', 'name']
  });
  const maintenances = await zabbixCallOptional(apiEndpoint, token, 'maintenance.get', {
    output: ['maintenanceid', 'name', 'maintenance_type']
  });
  const valueMaps = await zabbixCallOptional(apiEndpoint, token, 'valuemap.get', {
    output: ['valuemapid', 'name'],
    selectMappings: ['type', 'value', 'newvalue']
  });

  const catalog = {
    syncedAt: new Date().toISOString(),
    zabbixEndpoint: apiEndpoint,
    zabbixVersion,
    hostGroups,
    templateGroups,
    templates,
    hosts,
    tags,
    proxies,
    proxyGroups,
    globalMacros,
    hostMacros,
    inventoryFields: zabbixInventoryFields(),
    interfaceProfiles: zabbixInterfaceProfiles(),
    hostStatuses: zabbixHostStatuses(),
    maintenances,
    tlsPskModes: zabbixTlsPskModes(),
    valueMaps
  };
  catalog.templateCompatibility = buildZabbixTemplateCompatibility(catalog);
  await writeCatalogCache(config.Zabbix.Catalog.CacheFilePath, catalog);

  return catalog;
}

async function readZabbixVersion(apiEndpoint) {
  try {
    const result = await zabbixRawCall(apiEndpoint, null, {
      jsonrpc: '2.0',
      method: 'apiinfo.version',
      params: {},
      id: Date.now()
    });
    return result.result ?? '';
  } catch {
    return '';
  }
}

function createCmdbuildCatalogSyncJob() {
  return {
    id: '',
    status: 'idle',
    phase: 'idle',
    timeoutSeconds: cmdbuildCatalogSyncTimeoutSeconds(),
    startedAt: null,
    completedAt: null,
    progress: {},
    error: null
  };
}

function publicCmdbuildCatalogSyncJob() {
  const job = cmdbuildCatalogSyncJob;
  const startedAtMs = Date.parse(job.startedAt ?? '');
  const endedAtMs = job.completedAt ? Date.parse(job.completedAt) : Date.now();
  const elapsedMs = Number.isFinite(startedAtMs) && Number.isFinite(endedAtMs)
    ? Math.max(0, endedAtMs - startedAtMs)
    : 0;
  return {
    operationId: job.id || null,
    status: job.status,
    phase: job.phase,
    timeoutSeconds: job.timeoutSeconds,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    elapsedMs,
    progress: { ...job.progress },
    error: job.error ? { ...job.error } : null
  };
}

function startCmdbuildCatalogSync(session) {
  if (cmdbuildCatalogSyncJob.status === 'running') {
    return publicCmdbuildCatalogSyncJob();
  }

  const credentials = snapshotCmdbuildSessionCredentials(session);
  const job = {
    id: randomUUID(),
    status: 'running',
    phase: 'starting',
    timeoutSeconds: cmdbuildCatalogSyncTimeoutSeconds(),
    startedAt: new Date().toISOString(),
    completedAt: null,
    progress: {},
    error: null
  };
  cmdbuildCatalogSyncJob = job;
  void runCmdbuildCatalogSyncJob(job, credentials);
  return publicCmdbuildCatalogSyncJob();
}

function snapshotCmdbuildSessionCredentials(session) {
  const credentials = requireCmdbuildSessionCredentials(session);
  return {
    baseUrl: credentials.baseUrl ?? '',
    username: credentials.username ?? '',
    password: credentials.password ?? '',
    accessToken: credentials.accessToken ?? ''
  };
}

async function runCmdbuildCatalogSyncJob(job, credentials) {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(httpError(
      408,
      'cmdbuild_catalog_sync_timeout',
      `CMDBuild catalog synchronization exceeded ${job.timeoutSeconds} seconds.`));
  }, job.timeoutSeconds * 1000);
  try {
    await syncCmdbuildCatalogNow(null, {
      credentials,
      signal: controller.signal,
      onProgress: progress => updateCmdbuildCatalogSyncJob(job, progress)
    });
    updateCmdbuildCatalogSyncJob(job, {
      status: 'succeeded',
      phase: 'completed',
      completedAt: new Date().toISOString()
    });
    logger.info('CMDBuild catalog synchronization completed', {
      operationId: job.id,
      timeoutSeconds: job.timeoutSeconds,
      elapsedMs: Date.now() - Date.parse(job.startedAt),
      progress: job.progress
    });
  } catch (error) {
    const statusCode = error?.statusCode ?? 500;
    updateCmdbuildCatalogSyncJob(job, {
      status: 'failed',
      phase: 'failed',
      completedAt: new Date().toISOString(),
      error: {
        code: error?.code ?? 'cmdbuild_catalog_sync_failed',
        message: error instanceof Error ? error.message : 'CMDBuild catalog synchronization failed.',
        statusCode
      }
    });
    logger.warn('CMDBuild catalog synchronization failed', {
      operationId: job.id,
      timeoutSeconds: job.timeoutSeconds,
      elapsedMs: Date.now() - Date.parse(job.startedAt),
      code: error?.code ?? 'cmdbuild_catalog_sync_failed',
      statusCode
    });
  } finally {
    clearTimeout(timeout);
  }
}

function updateCmdbuildCatalogSyncJob(job, update) {
  if (cmdbuildCatalogSyncJob.id !== job.id) {
    return;
  }

  if (update.progress) {
    Object.assign(job.progress, update.progress);
  }
  for (const field of ['status', 'phase', 'completedAt', 'error']) {
    if (update[field] !== undefined) {
      job[field] = update[field];
    }
  }
}

async function syncCmdbuildCatalogNow(session, options = {}) {
  try {
    const catalog = await syncCmdbuildCatalogCore(session, options);
    incrementCounter('cmdbuild_catalog_sync_success');
    return catalog;
  } catch (error) {
    incrementCounter('cmdbuild_catalog_sync_failure');
    throw error;
  }
}

async function syncCmdbuildCatalogCore(session, options = {}) {
  const credentials = options.credentials ?? requireCmdbuildSessionCredentials(session);
  const signal = options.signal;
  const reportProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const baseUrl = withoutTrailingSlash(credentials.baseUrl || config.Cmdbuild.BaseUrl);
  const catalogScope = config.Cmdbuild.Catalog.IncludeInactiveClasses ? 'administration' : 'management';
  const get = path => cmdbuildGet(baseUrl, path, credentials, {}, { signal });
  assertCmdbuildCatalogSyncActive(signal);
  reportProgress({ phase: 'classes' });
  const classesResult = await get(cmdbuildRestPath('/classes', catalogScope));
  const classes = normalizeCmdbuildList(classesResult).map(item => ({
    name: item.name ?? item._id ?? item.id,
    description: item.description ?? item.label ?? '',
    active: item.active ?? item.isActive ?? true,
    parent: item.parent ?? item.superclass ?? item.prototype ?? null,
    raw: item
  })).filter(item => item.name);

  const selectedClasses = config.Cmdbuild.Catalog.IncludeInactiveClasses
    ? classes
    : classes.filter(item => item.active !== false);
  const attributes = [];
  const selectedClassSlice = selectedClasses.slice(0, 250);
  reportProgress({ phase: 'attributes', classesTotal: selectedClassSlice.length, classesCompleted: 0 });
  for (const [index, cmdbClass] of selectedClassSlice.entries()) {
    assertCmdbuildCatalogSyncActive(signal);
    try {
      const attributesResult = await get(cmdbuildRestPath(`/classes/${encodeURIComponent(cmdbClass.name)}/attributes`, catalogScope));
      attributes.push({
        className: cmdbClass.name,
        items: normalizeCmdbuildList(attributesResult)
      });
    } catch (error) {
      assertCmdbuildCatalogSyncActive(signal);
      attributes.push({
        className: cmdbClass.name,
        error: error instanceof Error ? error.message : 'request_failed',
        items: []
      });
    }
    reportProgress({ classesCompleted: index + 1 });
  }

  let lookups = [];
  if (config.Cmdbuild.Catalog.IncludeLookupValues) {
    try {
      assertCmdbuildCatalogSyncActive(signal);
      const lookupTypes = normalizeCmdbuildList(await get(cmdbuildRestPath('/lookup_types')));
      const lookupTypeSlice = lookupTypes.slice(0, 500);
      reportProgress({ phase: 'lookup-values', lookupTypesTotal: lookupTypeSlice.length, lookupTypesCompleted: 0 });
      for (const [index, lookup] of lookupTypeSlice.entries()) {
        assertCmdbuildCatalogSyncActive(signal);
        const lookupName = lookup.name ?? lookup._id ?? lookup.id;
        if (isBlank(lookupName)) {
          reportProgress({ lookupTypesCompleted: index + 1 });
          continue;
        }

        try {
          const valuesResult = await get(cmdbuildRestPath(`/lookup_types/${encodeURIComponent(lookupName)}/values`));
          lookups.push({
            ...lookup,
            name: lookup.name ?? lookupName,
            values: normalizeCmdbuildList(valuesResult)
          });
        } catch (error) {
          assertCmdbuildCatalogSyncActive(signal);
          lookups.push({
            ...lookup,
            name: lookup.name ?? lookupName,
            values: [],
            valuesError: error instanceof Error ? error.message : 'request_failed'
          });
        }
        reportProgress({ lookupTypesCompleted: index + 1 });
      }
    } catch (error) {
      assertCmdbuildCatalogSyncActive(signal);
      lookups = [];
    }
  }

  let domains = [];
  try {
    assertCmdbuildCatalogSyncActive(signal);
    const domainSummaries = normalizeCmdbuildList(await get(cmdbuildRestPath('/domains')));
    const domainSlice = domainSummaries.slice(0, 500);
    reportProgress({ phase: 'domains', domainsTotal: domainSlice.length, domainsCompleted: 0 });
    for (const [index, summary] of domainSlice.entries()) {
      assertCmdbuildCatalogSyncActive(signal);
      const domainName = summary.name ?? summary._id ?? summary.id ?? '';
      let item = summary;
      if (!isBlank(domainName)) {
        try {
          item = normalizeCmdbuildItem(await get(cmdbuildRestPath(`/domains/${encodeURIComponent(domainName)}`))) ?? summary;
        } catch (error) {
          assertCmdbuildCatalogSyncActive(signal);
          item = {
            ...summary,
            detailError: error instanceof Error ? error.message : 'request_failed'
          };
        }
      }

      domains.push(normalizeCmdbuildDomain(item));
      reportProgress({ domainsCompleted: index + 1 });
    }

    domains = domains.filter(item => !isBlank(item.name) || !isBlank(item.source) || !isBlank(item.destination));
  } catch (error) {
    assertCmdbuildCatalogSyncActive(signal);
    domains = [];
  }

  const catalog = {
    syncedAt: new Date().toISOString(),
    cmdbuildEndpoint: baseUrl,
    maxTraversalDepth: cmdbuildTraversalMaxDepth(config.Cmdbuild?.Catalog?.MaxTraversalDepth),
    classes: selectedClasses,
    attributes,
    lookups,
    domains
  };
  assertCmdbuildCatalogSyncActive(signal);
  await writeCatalogCache(config.Cmdbuild.Catalog.CacheFilePath, catalog);

  return catalog;
}

function assertCmdbuildCatalogSyncActive(signal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : httpError(408, 'cmdbuild_catalog_sync_timeout', 'CMDBuild catalog synchronization timed out.');
  }
}

async function applyCmdbuildLookupBulkChange(session, payload = {}) {
  const batchKey = cmdbuildLookupBulkBatchCacheKey(payload);
  if (batchKey) {
    pruneCmdbuildLookupBulkBatches();
    const cached = cmdbuildLookupBulkBatches.get(batchKey);
    if (cached?.result) {
      return cached.result;
    }

    if (cached?.promise) {
      return await cached.promise;
    }

    const startedAt = Date.now();
    const promise = runCmdbuildLookupBulkChange(session, payload);
    cmdbuildLookupBulkBatches.set(batchKey, { startedAt, promise });
    try {
      const result = await promise;
      cmdbuildLookupBulkBatches.set(batchKey, {
        startedAt,
        completedAt: Date.now(),
        result
      });
      return result;
    } catch (error) {
      cmdbuildLookupBulkBatches.delete(batchKey);
      throw error;
    }
  }

  return await runCmdbuildLookupBulkChange(session, payload);
}

async function runCmdbuildLookupBulkChange(session, payload = {}) {
  const credentials = requireCmdbuildSessionCredentials(session);
  const baseUrl = withoutTrailingSlash(credentials.baseUrl || config.Cmdbuild.BaseUrl);
  const className = String(payload.className ?? '').trim();
  const attributeName = String(payload.attributeName ?? '').trim();
  const onlyEmptyMainHostId = payload.onlyEmptyMainHostId === true;
  if (isBlank(className) || isBlank(attributeName)) {
    throw httpError(400, 'missing_lookup_bulk_parameters', 'CMDBuild className and attributeName are required.');
  }

  if (onlyEmptyMainHostId) {
    await ensureCmdbuildAttributeExists(baseUrl, credentials, className, auditMainHostIdAttributeName);
  }

  const attribute = normalizeCmdbuildItem(await cmdbuildGet(
    baseUrl,
    cmdbuildRestPath(`/classes/${encodeURIComponent(className)}/attributes/${encodeURIComponent(attributeName)}`),
    credentials
  ));
  if (!isCmdbuildWritableLookupAttribute(attribute)) {
    throw httpError(400, 'not_writable_lookup_attribute', `Attribute ${className}.${attributeName} is not a writable lookup attribute.`);
  }

  const lookupType = cmdbuildAttributeLookupType(attribute);
  if (isBlank(lookupType)) {
    throw httpError(400, 'missing_lookup_type', `Attribute ${className}.${attributeName} does not expose lookupType.`);
  }

  const values = normalizeCmdbuildList(await cmdbuildGet(
    baseUrl,
    cmdbuildRestPath(`/lookup_types/${encodeURIComponent(lookupType)}/values?limit=500`),
    credentials
  ))
    .filter(item => item.active !== false)
    .map(item => ({
      id: normalizeCmdbuildLookupId(item._id ?? item.id),
      code: item.code ?? '',
      description: item.description ?? item._description ?? ''
    }))
    .filter(item => item.id !== null);
  if (values.length < 2) {
    throw httpError(400, 'not_enough_lookup_values', `Lookup ${lookupType} must contain at least two active values.`);
  }

  const batchSize = 100;
  const maxCards = normalizePositiveInteger(payload.maxCards, 10000, 10000);
  const startOffset = normalizeNonNegativeInteger(payload.offset, 0, 10000000);
  let offset = startOffset;
  const cardsById = new Map();
  let duplicateCardsSkipped = 0;
  let paginationStopped = false;
  let reportedTotal = null;

  while (cardsById.size < maxCards) {
    const page = await readCmdbuildCardsPage(baseUrl, credentials, className, Math.min(batchSize, maxCards - cardsById.size), offset);
    const batch = page.cards;
    reportedTotal = page.total ?? reportedTotal;
    if (batch.length === 0) {
      break;
    }

    let added = 0;
    for (const card of batch) {
      const cardId = readCmdbuildCardIdentifier(card);
      if (isBlank(cardId)) {
        duplicateCardsSkipped += 1;
        continue;
      }

      const key = String(cardId);
      if (cardsById.has(key)) {
        duplicateCardsSkipped += 1;
        continue;
      }

      cardsById.set(key, card);
      added += 1;
    }

    if (added === 0) {
      paginationStopped = true;
      break;
    }

    offset += batch.length;
    if (batch.length < batchSize || (reportedTotal !== null && offset >= reportedTotal)) {
      break;
    }
  }

  const cards = [...cardsById.values()];
  const total = cards.length;
  let changed = 0;
  let skipped = 0;
  let filteredOutByMainHostId = 0;
  const failures = [];
  const samples = [];

  for (const card of cards) {
    const cardId = readCmdbuildCardIdentifier(card);
    if (onlyEmptyMainHostId && !isBlank(readCmdbuildCardField(card, auditMainHostIdAttributeName))) {
      filteredOutByMainHostId += 1;
      continue;
    }

    const currentValue = normalizeCmdbuildLookupId(readCmdbuildCardField(card, attributeName));
    const nextValue = nextCmdbuildLookupValue(currentValue, values);
    if (nextValue === null || sameCmdbuildLookupId(currentValue, nextValue)) {
      skipped += 1;
      continue;
    }

    if (isBlank(cardId)) {
      skipped += 1;
      continue;
    }

    try {
      await cmdbuildRequest(
        baseUrl,
        cmdbuildRestPath(`/classes/${encodeURIComponent(className)}/cards/${encodeURIComponent(cardId)}`),
        credentials,
        {
          method: 'PUT',
          body: { [attributeName]: nextValue }
        }
      );
      changed += 1;
      if (samples.length < 20) {
        samples.push({
          cardId,
          code: readCmdbuildCardField(card, 'Code') ?? '',
          from: currentValue,
          to: nextValue
        });
      }
    } catch (error) {
      failures.push({
        cardId,
        code: readCmdbuildCardField(card, 'Code') ?? '',
        message: error instanceof Error ? error.message : 'request_failed'
      });
    }
  }

  return {
    className,
    attributeName,
    lookupType,
    offset: startOffset,
    nextOffset: offset,
    maxCards,
    total,
    changed,
    skipped,
    failed: failures.length,
    cmdbuildReportedTotal: reportedTotal,
    duplicateCardsSkipped,
    onlyEmptyMainHostId,
    mainHostIdAttributeName: auditMainHostIdAttributeName,
    filteredOutByMainHostId,
    paginationStopped,
    failures: failures.slice(0, 50),
    samples
  };
}

function cmdbuildLookupBulkBatchCacheKey(payload = {}) {
  const batchId = String(payload.batchId ?? '').trim();
  if (isBlank(batchId)) {
    return '';
  }

  return JSON.stringify([
    batchId,
    String(payload.className ?? '').trim(),
    String(payload.attributeName ?? '').trim(),
    payload.onlyEmptyMainHostId === true,
    normalizePositiveInteger(payload.maxCards, 10000, 10000),
    normalizeNonNegativeInteger(payload.offset, 0, 10000000)
  ]);
}

function pruneCmdbuildLookupBulkBatches() {
  const threshold = Date.now() - cmdbuildLookupBulkBatchTtlMs;
  for (const [key, item] of cmdbuildLookupBulkBatches.entries()) {
    const timestamp = item.completedAt ?? item.startedAt ?? 0;
    if (timestamp < threshold) {
      cmdbuildLookupBulkBatches.delete(key);
    }
  }
}

async function ensureCmdbuildAttributeExists(baseUrl, credentials, className, attributeName) {
  try {
    await cmdbuildGet(
      baseUrl,
      cmdbuildRestPath(`/classes/${encodeURIComponent(className)}/attributes/${encodeURIComponent(attributeName)}`),
      credentials
    );
  } catch (error) {
    throw httpError(
      400,
      'missing_cmdbuild_attribute',
      `Class ${className} does not expose required attribute ${attributeName}. Apply the audit model before using this filter.`
    );
  }
}

function isCmdbuildWritableLookupAttribute(attribute) {
  const type = String(attribute?.type ?? '').toLowerCase();
  const lookupType = cmdbuildAttributeLookupType(attribute);
  if (!attribute || type === 'lookuparray') {
    return false;
  }

  return (type === 'lookup' || !isBlank(lookupType))
    && String(attribute.mode ?? '').toLowerCase() !== 'read'
    && attribute._can_update !== false
    && attribute.writable !== false
    && attribute.hidden !== true;
}

function cmdbuildAttributeLookupType(attribute) {
  return String(firstNonBlank(attribute?.lookupType, attribute?.lookup_type, attribute?._lookupType)).trim();
}

function normalizeCmdbuildLookupId(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  if (isPlainObject(value)) {
    return normalizeCmdbuildLookupId(value._id ?? value.id);
  }
  return String(value);
}

function nextCmdbuildLookupValue(currentValue, values) {
  if (values.length === 0) {
    return null;
  }

  const currentIndex = values.findIndex(item => sameCmdbuildLookupId(item.id, currentValue));
  if (currentIndex < 0) {
    return values[0].id;
  }

  return values[(currentIndex + 1) % values.length].id;
}

function sameCmdbuildLookupId(left, right) {
  return String(left ?? '') === String(right ?? '');
}

function readCmdbuildCardIdentifier(card) {
  return readCmdbuildCardField(card, '_id') ?? readCmdbuildCardField(card, 'id') ?? readCmdbuildCardField(card, 'Id');
}

function normalizePositiveInteger(value, fallback, maximum = fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(Math.floor(parsed), maximum)
    : fallback;
}

function normalizeNonNegativeInteger(value, fallback, maximum = fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.min(Math.floor(parsed), maximum)
    : fallback;
}

function normalizeCmdbuildDomain(item = {}) {
  return {
    name: item.name ?? item._id ?? item.id ?? '',
    description: item.description ?? item.label ?? item._description ?? '',
    source: item.source ?? item.sourceClass ?? item._sourceType ?? item.sourceType ?? null,
    destination: item.destination ?? item.destinationClass ?? item._destinationType ?? item.destinationType
      ?? item.target ?? item.targetClass ?? item._targetType ?? item.targetType ?? null,
    cardinality: item.cardinality ?? item.type ?? '',
    raw: item
  };
}

async function requestDependencyAdmin(route, method = 'GET', body, searchParams) {
  const base = process.env.DEPENDENCIES_URL;
  const token = process.env.DEPENDENCIES_ADMIN_TOKEN;
  if (!base || !token) throw httpError(503, 'dependencies_not_configured', 'Сервис зависимостей не настроен.');
  const path = '/admin/' + route;
  const endpoint = URL.canParse(path, base) && new URL(path, base);
  if (!endpoint || endpoint.username || endpoint.password || !['http:', 'https:'].includes(endpoint.protocol)
      || environment === 'Production' && endpoint.origin !== 'http://cmdbdependencies2kafka:8080') {
    throw httpError(503, 'dependencies_invalid_origin', 'Некорректный адрес сервиса зависимостей.');
  }
  for (const key of ['limit', 'offset']) {
    if (searchParams?.has(key)) endpoint.searchParams.set(key, searchParams.get(key));
  }
  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body
    });
  } catch {
    throw httpError(503, 'dependencies_unavailable', 'Сервис зависимостей недоступен.');
  }
  const data = await safeJson(upstream);
  if (!data || upstream.status >= 500 || upstream.status === 401 || (route === 'status' && upstream.status !== 200)) {
    throw httpError(502, 'dependencies_error', 'Не удалось получить ответ сервиса зависимостей.');
  }
  return { status: upstream.status, data };
}

function viewerDependencyStatus(data) {
  const states = ['disabled', 'missing', 'building', 'recovering', 'stale', 'ready', 'error'];
  const index = { state: states.includes(data.index?.state) ? data.index.state : 'error' };
  for (const key of ['entities', 'cards', 'edges', 'queued', 'pending', 'failed']) {
    const value = data.index?.[key];
    if (Number.isSafeInteger(value) && value >= 0) index[key] = value;
  }
  const lastSync = data.index?.lastSync;
  if (typeof lastSync === 'string' && Number.isFinite(Date.parse(lastSync))) {
    index.lastSync = new Date(lastSync).toISOString();
  }
  return { available: data.available === true, settings: { enabled: data.settings?.enabled === true }, index };
}

async function readCmdbuildWebhooks(session) {
  const credentials = requireCmdbuildSessionCredentials(session);
  const baseUrl = withoutTrailingSlash(credentials.baseUrl || config.Cmdbuild.BaseUrl);
  const result = await cmdbuildGet(baseUrl, cmdbuildRestPath('/etl/webhook/?detailed=true', 'administration'), credentials);

  return {
    loadedAt: new Date().toISOString(),
    cmdbuildEndpoint: baseUrl,
    managedPrefix: managedCmdbuildWebhookPrefix,
    items: normalizeCmdbuildList(result).map(webhookSnapshot).filter(item => item.code)
  };
}

function hasDependencyWebhookCode(hook) {
  return [hook?.code, hook?._id, hook?.id, hook?.name]
    .some(code => normalizeCmdbuildWebhookCode(code).startsWith('cmdbwebhooks2kafka-dependency-'));
}

function webhookTriggerType(hook) {
  const triggers = Object.entries(parseJsonObject(hook?.body))
    .filter(([key]) => isWebhookTriggerKey(key));
  if (!triggers.length) return 'direct';
  if (triggers.length !== 1 || typeof triggers[0][1] !== 'string') return null;
  const type = triggers[0][1].trim().toLowerCase();
  return type === 'direct' || type === 'related' ? type : null;
}

function isRelatedWebhook(hook) {
  return hasDependencyWebhookCode(hook) || webhookTriggerType(hook) !== 'direct';
}

function assertWebhookRouting(desired, existing) {
  const type = webhookTriggerType(desired);
  const { body, target, event } = desired;
  if (!type || (hasDependencyWebhookCode(desired) && type !== 'related')
      || (!existing && type === 'related' && !hasDependencyWebhookCode(desired))) {
    throw httpError(400, 'invalid_webhook_trigger', 'Invalid webhook trigger for the managed code.');
  }
  if (existing && webhookTriggerType(existing) !== type) {
    throw httpError(409, 'dependency_webhook_conflict', 'Cannot change the webhook trigger type.');
  }
  if (type === 'related') {
    if (typeof target !== 'string' || !target.trim() || target !== target.trim() || target.length > 128
        || /[\x00-\x1f\x7f]/.test(target) || body.className !== target
        || !['create', 'update', 'delete'].includes(body.eventType) || event !== `card_${body.eventType}_after`) {
      throw httpError(400, 'invalid_dependency_webhook', 'Related webhook class and event must match its target and event.');
    }
    if (existing && (existing.target !== target || existing.body.className !== body.className
        || existing.event !== event || existing.body.eventType !== body.eventType)) {
      throw httpError(409, 'dependency_webhook_conflict', 'Cannot change the class or event of a related webhook.');
    }
  }
}

function requireWebhookAdmin(session) {
  if (!session.roles.some(role => normalizeRoleKey(role) === 'admin')) {
    throw httpError(403, 'admin_required', 'Настройка связанных объектов доступна администратору.');
  }
}

function webhookSnapshot(hook) {
  const { raw, ...snapshot } = normalizeCmdbuildWebhook(hook);
  snapshot.headers = setCmdbuildWebhookAuthorization(snapshot.headers, '');
  return snapshot;
}

function assertCurrentWebhook(current, existing) {
  if (typeof current?.active !== 'boolean' || !isDeepStrictEqual(webhookSnapshot(current), webhookSnapshot(existing))) {
    throw httpError(409, 'webhook_plan_stale', 'Reload the webhook list and confirm the new plan.');
  }
}

async function assertRelatedDeletionsAllowed(webhooks) {
  // Read a fresh decision from the worker, never from the submitted plan.
  const { data } = await requestDependencyAdmin('status');
  if (data.available !== true || data.settings?.enabled !== true || data.index?.state !== 'ready'
      || data.index.error || !Array.isArray(data.candidates)) {
    throw httpError(409, 'dependency_index_not_ready', 'A ready dependency index is required.');
  }
  for (const hook of webhooks) {
    const classNames = Object.entries(hook.body).filter(([key]) => key.toLowerCase() === 'classname');
    const matches = data.candidates.filter(item => typeof item?.className === 'string'
      && equalsIgnoreCase(item.className, hook.target));
    if (typeof hook.target !== 'string' || isBlank(hook.target)
        || classNames.some(([, name]) => typeof name !== 'string' || !equalsIgnoreCase(name, hook.target))
        || matches.length !== 1 || matches[0].enabled !== false || !['rejected', 'unused'].includes(matches[0].status)) {
      throw httpError(409, 'dependency_deletion_not_confirmed', 'No confirmed rejection or unused class for this webhook.');
    }
  }
}

async function applyCmdbuildWebhookOperations(session, payload) {
  const requestedOperations = Array.isArray(payload?.operations) ? payload.operations : [];
  if (requestedOperations.length > cmdbuildWebhookOperationsLimit) {
    throw httpError(
      400,
      'too_many_webhook_operations',
      `At most ${cmdbuildWebhookOperationsLimit} CMDBuild webhook operations can be applied in one request.`,
      { limit: cmdbuildWebhookOperationsLimit }
    );
  }
  const operations = requestedOperations.filter(operation => operation?.selected !== false);
  if (operations.length === 0) {
    throw httpError(400, 'empty_webhook_operations', 'No selected CMDBuild webhook operations were provided.');
  }

  for (const operation of operations) {
    const action = String(operation?.action ?? '').trim().toLowerCase();
    if ([operation, operation?.current, operation?.desired].some(isRelatedWebhook)) requireWebhookAdmin(session);
    if (action === 'create' || action === 'update') {
      assertDeploymentOwnedCmdbuildWebhookTarget(operation?.desired);
    }
  }

  const credentials = requireCmdbuildSessionCredentials(session);
  const baseUrl = withoutTrailingSlash(credentials.baseUrl || config.Cmdbuild.BaseUrl);
  const existingByCode = await readCmdbuildWebhooksByCode(baseUrl, credentials);
  const prepared = [];
  const seen = new Set();
  const relatedDeletes = [];
  for (const operation of operations) {
    const action = String(operation?.action ?? '').trim().toLowerCase();
    if (!['create', 'update', 'delete'].includes(action)) {
      throw httpError(400, 'unsupported_webhook_operation', 'Unsupported webhook operation.');
    }
    let desired = action === 'delete' ? null : normalizeCmdbuildWebhookPayload(operation.desired);
    const code = firstNonBlank(desired?.code, operation.code, operation.current?.code);
    if (typeof code !== 'string' || !code.startsWith(managedCmdbuildWebhookPrefix)) {
      throw httpError(400, 'unsafe_webhook_operation', 'Webhook is outside the managed prefix.');
    }
    const key = normalizeCmdbuildWebhookCode(code);
    const existing = existingByCode.get(key);
    const related = isRelatedWebhook(existing);
    if (related) requireWebhookAdmin(session);
    if (seen.has(key)) throw httpError(400, 'duplicate_webhook_operation', 'Webhook operations must have distinct codes.');
    seen.add(key);
    if (desired) {
      const target = webhookAuthorizationSyncTarget(config.Cmdbuild?.Webhooks?.TargetUrl);
      if (!target || (environment === 'Production' && !normalizeAllowedOutboundHosts(config.Security?.OutboundAllowedHosts ?? []).includes(new URL(target).hostname))) {
        throw httpError(400, 'webhook_authorization_target_not_configured', 'Configure an allowed CMDBuild webhook target URL before writing webhooks.');
      }
      requireManagedCmdbuildWebhookPayload(desired, operation.code || code);
    }

    if (action === 'create') {
      rejectConflictingForeignCmdbuildWebhook(existingByCode, code);
      if (existing) throw httpError(409, 'webhook_plan_stale', 'Webhook already exists. Reload the webhook list.');
      assertWebhookRouting(desired, null);
      const authorization = configuredCmdbuildWebhookAuthorization();
      if (isBlank(authorization)) {
        throw httpError(400, 'webhook_authorization_not_configured', 'CMDBuild webhook Bearer token is not configured.');
      }
      desired.headers = setCmdbuildWebhookAuthorization(desired.headers, authorization);
    } else {
      requireExistingManagedCmdbuildWebhook(existingByCode, code, desired);
      if (related || isRelatedWebhook(desired) || operation.current != null) {
        assertCurrentWebhook(operation.current, existing);
      }
      if (desired) {
        assertWebhookRouting(desired, existing);
        desired = preserveExistingCmdbuildWebhookAuthorization(desired, existing);
      } else if (related) {
        relatedDeletes.push(existing);
      }
    }
    prepared.push({ action, code, desired, existing });
  }
  if (relatedDeletes.length) await assertRelatedDeletionsAllowed(relatedDeletes);

  const results = [];
  try {
    for (const { action, code, desired, existing } of prepared) {
      if (results.length && action === 'delete' && isRelatedWebhook(existing)) {
        await assertRelatedDeletionsAllowed([existing]);
      }
      const path = existing ? `/etl/webhook/${encodeURIComponent(existing._id)}/` : '/etl/webhook/';
      await cmdbuildRequest(baseUrl, path, credentials, {
        method: action === 'create' ? 'POST' : action === 'update' ? 'PUT' : 'DELETE',
        pathScope: 'administration',
        body: desired ?? undefined,
        redirect: 'error'
      });
      results.push({ action, code, status: 'applied' });
    }
  } catch (error) {
    throw httpError(error.statusCode === 409 ? 409 : 502, 'webhook_operations_partial', 'Webhook operation outcome may be incomplete; reload the list before retrying.', { results, uncertain: error.statusCode !== 409, remaining: operations.length - results.length });
  }

  return {
    appliedAt: new Date().toISOString(),
    cmdbuildEndpoint: baseUrl,
    count: results.length,
    results
  };
}

function assertDeploymentOwnedCmdbuildWebhookTarget(desired) {
  const requestedUrl = URL.canParse(desired?.url ?? '') ? new URL(desired.url).href.replace(/\/+$/, '') : '';
  const configuredTarget = config.Cmdbuild?.Webhooks?.TargetUrl;
  const configuredUrl = URL.canParse(configuredTarget ?? '') ? new URL(configuredTarget).href.replace(/\/+$/, '') : '';
  if (!configuredUrl) {
    throw httpError(
      400,
      'webhook_target_url_not_configured',
      'CMDBuild webhook target URL is not configured in Runtime Settings.'
    );
  }
  if (requestedUrl !== configuredUrl) {
    throw httpError(
      400,
      'webhook_target_url_not_runtime_owned',
      'CMDBuild webhook URL must match the Runtime Settings target URL.'
    );
  }
}

async function syncCmdbuildWebhookAuthorization(session, payload = {}) {
  const authorization = configuredCmdbuildWebhookAuthorization();
  if (isBlank(authorization)) {
    throw httpError(
      400,
      'webhook_authorization_not_configured',
      'CMDBuild webhook Authorization sync is not configured.'
    );
  }

  const targetUrl = webhookAuthorizationSyncTarget(config.Cmdbuild?.Webhooks?.TargetUrl);
  const allowedHosts = normalizeAllowedOutboundHosts(config.Security?.OutboundAllowedHosts ?? []);
  if (!targetUrl || (environment === 'Production' && !allowedHosts.includes(new URL(targetUrl).hostname))) {
    throw httpError(400, 'webhook_authorization_target_not_configured',
      'Configure an allowed CMDBuild webhook target URL before synchronizing Authorization.');
  }

  const credentials = requireCmdbuildSessionCredentials(session);
  const baseUrl = withoutTrailingSlash(credentials.baseUrl || config.Cmdbuild.BaseUrl);
  const existingByCode = await readCmdbuildWebhooksByCode(baseUrl, credentials);
  const requestedCodes = new Set(normalizeStringArray(payload?.codes).map(normalizeCmdbuildWebhookCode));
  const candidates = [...existingByCode.values()]
    .filter(webhook => isOwnedCmdbuildWebhook(webhook))
    .filter(webhook => requestedCodes.size === 0 || requestedCodes.has(normalizeCmdbuildWebhookCode(webhook.code)));
  if (requestedCodes.size && candidates.some(isRelatedWebhook)) requireWebhookAdmin(session);
  const admin = session.roles.some(role => normalizeRoleKey(role) === 'admin');
  const results = [];

  for (const existing of candidates) {
    if (!admin && isRelatedWebhook(existing)) continue;
    const code = existing.code;
    if (webhookAuthorizationSyncTarget(existing.url) !== targetUrl) {
      results.push({ action: 'syncAuthorization', code, status: 'skipped_target' });
      continue;
    }
    const currentAuthorization = cmdbuildWebhookAuthorization(existing.headers);
    if (parseWebhookBearerToken(currentAuthorization) === parseWebhookBearerToken(authorization)) {
      results.push({ action: 'syncAuthorization', code, status: 'unchanged' });
      continue;
    }

    const desired = normalizeCmdbuildWebhookPayload({
      ...existing,
      headers: setCmdbuildWebhookAuthorization(existing.headers, authorization)
    });
    requireManagedCmdbuildWebhookPayload(desired, code);
    const id = encodeURIComponent(firstNonBlank(existing._id, existing.id, code));
    try {
      await cmdbuildRequest(baseUrl, `/etl/webhook/${id}/`, credentials, {
        method: 'PUT',
        pathScope: 'administration',
        body: desired,
        redirect: 'error'
      });
      results.push({ action: 'syncAuthorization', code, status: 'applied' });
    } catch (error) {
      if (error?.code === 'credentials_required') throw error;
      logger.warn('CMDBuild webhook Authorization update was not confirmed', { code });
      results.push({ action: 'syncAuthorization', code, status: 'failed' });
    }
  }

  return {
    appliedAt: new Date().toISOString(),
    cmdbuildEndpoint: baseUrl,
    count: results.filter(item => item.status === 'applied').length,
    skipped: results.filter(item => item.status === 'unchanged' || item.status === 'skipped_target').length,
    failed: results.filter(item => item.status === 'failed').length,
    total: results.length,
    results
  };
}

function webhookAuthorizationSyncTarget(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return '';
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.pathname === '/webhooks/cmdbuild' ? url.href : '';
}

async function readCmdbuildWebhooksByCode(baseUrl, credentials) {
  const result = await cmdbuildGet(baseUrl, cmdbuildRestPath('/etl/webhook/?detailed=true', 'administration'), credentials);
  const byCode = new Map();
  for (const item of normalizeCmdbuildList(result).map(normalizeCmdbuildWebhook)) {
    if (!item.code) continue;
    const key = normalizeCmdbuildWebhookCode(item.code);
    if (byCode.has(key) && key.startsWith(managedCmdbuildWebhookPrefix)) {
      throw httpError(409, 'webhook_code_conflict', 'Ambiguous managed webhook code.');
    }
    byCode.set(key, item);
  }
  return byCode;
}

function requireManagedCmdbuildWebhookPayload(payload, expectedCode) {
  if (!String(payload.code).startsWith(managedCmdbuildWebhookPrefix)
    || normalizeCmdbuildWebhookCode(payload.code) !== normalizeCmdbuildWebhookCode(expectedCode)) {
    throw httpError(400, 'unsafe_webhook_operation', `Webhook '${payload.code}' does not match managed operation '${expectedCode}'.`);
  }
  const identifier = cmdbuildWebhookManagedIdentifier(payload);
  if (identifier !== ownedCmdbuildWebhookIdentifier) {
    throw httpError(400, 'unsafe_webhook_operation', `Webhook '${payload.code}' is not owned by '${ownedCmdbuildWebhookIdentifier}'.`);
  }
}

function rejectConflictingForeignCmdbuildWebhook(existingByCode, code) {
  const existing = existingByCode.get(normalizeCmdbuildWebhookCode(code));
  if (existing && !isOwnedCmdbuildWebhook(existing)) {
    throw httpError(409, 'foreign_webhook_conflict', `Webhook '${code}' already exists but is owned by another service.`);
  }
}

function requireExistingManagedCmdbuildWebhook(existingByCode, code, desired = null) {
  const existing = existingByCode.get(normalizeCmdbuildWebhookCode(code));
  if (!existing || !isOwnedCmdbuildWebhook(existing, desired)) {
    throw httpError(404, 'webhook_not_found', `Managed webhook '${code}' was not found in CMDBuild.`);
  }
  return existing;
}

function isOwnedCmdbuildWebhook(webhook, desired = null) {
  if (!String(webhook?.code ?? '').startsWith(managedCmdbuildWebhookPrefix)) {
    return false;
  }

  const identifier = cmdbuildWebhookManagedIdentifier(webhook);
  if (identifier) {
    return identifier === ownedCmdbuildWebhookIdentifier;
  }

  const body = parseJsonObject(webhook?.body);
  if (!isBlank(firstNonBlank(body.targetTopic, body.TargetTopic))) {
    return false;
  }

  // Legacy monitoring webhooks did not have managedIdentifier. Only allow
  // migration when the existing record still points at the desired endpoint.
  if (desired?.url && normalizeWebhookUrl(webhook.url) !== normalizeWebhookUrl(desired.url)) {
    return false;
  }

  return desired !== null;
}

function cmdbuildWebhookManagedIdentifier(webhook) {
  const body = parseJsonObject(webhook?.body);
  return String(firstNonBlank(body.managedIdentifier, body.ManagedIdentifier) ?? '').trim();
}

function preserveExistingCmdbuildWebhookAuthorization(desired, existing) {
  const currentAuthorization = cmdbuildWebhookAuthorization(existing?.headers);
  const headers = new Map();
  if (isRelatedWebhook(existing)) {
    for (const [key, value] of Object.entries(existing.headers)) headers.set(key.toLowerCase(), [key, value]);
  }
  for (const [key, value] of Object.entries(desired.headers)) headers.set(key.toLowerCase(), [key, value]);
  return {
    ...desired,
    headers: setCmdbuildWebhookAuthorization(Object.fromEntries(headers.values()), currentAuthorization)
  };
}

function configuredCmdbuildWebhookAuthorization() {
  const webhooksConfig = config.Cmdbuild?.Webhooks ?? config.Cmdbuild?.webhooks ?? {};
  const explicitHeader = firstNonBlank(
    webhooksConfig.AuthorizationHeader,
    webhooksConfig.authorizationHeader,
    webhooksConfig.Authorization,
    webhooksConfig.authorization
  );
  const bearerToken = String(firstNonBlank(
    webhooksConfig.BearerToken,
    webhooksConfig.bearerToken,
    config.CmdbWebhook?.BearerToken,
    config.CmdbWebhook?.bearerToken
  ) ?? '').trim();
  const explicitToken = parseWebhookBearerToken(explicitHeader);
  if ((!isBlank(explicitHeader) && !explicitToken) || /\s/.test(bearerToken)) {
    throw httpError(400, 'webhook_authorization_invalid', 'Configure a valid Bearer token for CMDBuild webhook synchronization.');
  }
  if (bearerToken && explicitToken && bearerToken !== explicitToken) {
    throw httpError(400, 'webhook_authorization_conflict', 'CMDBuild webhook Bearer token and Authorization header disagree.');
  }
  const token = bearerToken || explicitToken;
  return token ? `Bearer ${token}` : '';
}

function parseWebhookBearerToken(authorization) {
  return /^Bearer[ \t]+([^\s]+)$/i.exec(String(authorization ?? '').trim())?.[1] ?? '';
}

function cmdbuildWebhookAuthorization(headers) {
  const normalizedHeaders = parseJsonObject(headers);
  const key = Object.keys(normalizedHeaders)
    .find(item => item.toLowerCase() === cmdbuildWebhookAuthorizationHeaderName.toLowerCase());
  return key ? String(normalizedHeaders[key] ?? '').trim() : '';
}

function setCmdbuildWebhookAuthorization(headers, authorization) {
  const normalizedHeaders = { ...parseJsonObject(headers) };
  for (const key of Object.keys(normalizedHeaders)) {
    if (key.toLowerCase() === cmdbuildWebhookAuthorizationHeaderName.toLowerCase()) {
      delete normalizedHeaders[key];
    }
  }
  if (!isBlank(authorization)) {
    normalizedHeaders[cmdbuildWebhookAuthorizationHeaderName] = String(authorization).trim();
  }
  return normalizedHeaders;
}

async function analyzeCmdbuildAuditModel(session, payload = {}) {
  const credentials = requireCmdbuildSessionCredentials(session);
  const baseUrl = withoutTrailingSlash(credentials.baseUrl || config.Cmdbuild.BaseUrl);
  const rules = await readCurrentRules();
  const catalog = await syncCmdbuildCatalogNow(session);
  const parentClass = stringOrDefault(payload.parentClass, defaultAuditBindingParentClass(catalog));
  const plan = buildCmdbuildAuditModelPlan(rules.content ?? rules, catalog, parentClass);

  return {
    analyzedAt: new Date().toISOString(),
    cmdbuildEndpoint: baseUrl,
    catalogSyncedAt: catalog.syncedAt ?? '',
    rulesVersion: plan.rulesVersion,
    schemaVersion: plan.schemaVersion,
    parentClass,
    mainAttributeName: auditMainHostIdAttributeName,
    bindingClassName: auditBindingClassName,
    classes: catalog.classes ?? [],
    ...plan
  };
}

async function applyCmdbuildAuditModel(session, payload = {}) {
  const credentials = requireCmdbuildSessionCredentials(session);
  const baseUrl = withoutTrailingSlash(credentials.baseUrl || config.Cmdbuild.BaseUrl);
  const rules = await readCurrentRules();
  let catalog = await syncCmdbuildCatalogNow(session);
  const parentClass = stringOrDefault(payload.parentClass, defaultAuditBindingParentClass(catalog));
  const before = buildCmdbuildAuditModelPlan(rules.content ?? rules, catalog, parentClass);
  const results = [];

  for (const item of before.classChecks) {
    if (!item.exists) {
      results.push({
        action: 'skip_main_attribute',
        className: item.className,
        status: 'skipped',
        reason: 'class_missing'
      });
      continue;
    }
    if (item.hasMainHostId) {
      continue;
    }

    await createCmdbuildStringAttribute(baseUrl, credentials, item.className, {
      name: auditMainHostIdAttributeName,
      description: 'Zabbix main host ID',
      maxLength: 64,
      showInGrid: false
    });
    results.push({
      action: 'create_main_attribute',
      className: item.className,
      attribute: auditMainHostIdAttributeName,
      status: 'applied'
    });
  }

  if (!before.bindingClass.exists) {
    await createCmdbuildClass(baseUrl, credentials, parentClass, {
      name: auditBindingClassName,
      description: 'Zabbix Host Binding'
    });
    results.push({
      action: 'create_binding_class',
      className: auditBindingClassName,
      parentClass,
      status: 'applied'
    });
  }

  for (const attribute of before.bindingAttributes) {
    if (attribute.exists) {
      continue;
    }
    const definition = auditBindingAttributes.find(item => sameNormalized(item.name, attribute.name));
    await createCmdbuildStringAttribute(baseUrl, credentials, auditBindingClassName, {
      name: definition?.name ?? attribute.name,
      description: definition?.description ?? attribute.name,
      maxLength: definition?.maxLength ?? 128,
      showInGrid: ['OwnerClass', 'OwnerCardId', 'HostProfile', 'ZabbixHostId'].some(item => sameNormalized(item, attribute.name))
    });
    results.push({
      action: 'create_binding_attribute',
      className: auditBindingClassName,
      attribute: definition?.name ?? attribute.name,
      status: 'applied'
    });
  }

  catalog = await syncCmdbuildCatalogNow(session);
  const after = buildCmdbuildAuditModelPlan(rules.content ?? rules, catalog, parentClass);
  return {
    appliedAt: new Date().toISOString(),
    cmdbuildEndpoint: baseUrl,
    catalogSyncedAt: catalog.syncedAt ?? '',
    rulesVersion: after.rulesVersion,
    schemaVersion: after.schemaVersion,
    parentClass,
    mainAttributeName: auditMainHostIdAttributeName,
    bindingClassName: auditBindingClassName,
    count: results.length,
    results,
    classes: catalog.classes ?? [],
    ...after
  };
}

async function runQuickAudit(session, payload = {}) {
  const cmdbuildCredentials = requireCmdbuildSessionCredentials(session);
  const zabbixCredentials = requireZabbixSessionCredentials(session);
  const cmdbuildBaseUrl = withoutTrailingSlash(cmdbuildCredentials.baseUrl || config.Cmdbuild.BaseUrl);
  const zabbixEndpoint = zabbixCredentials.apiEndpoint || config.Zabbix.ApiEndpoint;
  const rulesDocument = await readCurrentRules();
  const rules = rulesDocument.content ?? rulesDocument;
  const cmdbuildCatalog = await syncCmdbuildCatalogNow(session);
  const zabbixToken = await resolveZabbixToken(zabbixEndpoint, zabbixCredentials);
  const scope = quickAuditScope(cmdbuildCatalog, rules, payload);
  const maxCardsPerClass = clampInt(payload.maxCards, 100, 1, 500);
  const cardsOffset = clampInt(payload.offset, 0, 0, 1000000000);
  const bindingCards = await readAuditBindingCards(cmdbuildBaseUrl, cmdbuildCredentials, cmdbuildCatalog);
  const bindingMap = buildAuditBindingMap(bindingCards);
  const pendingItems = [];
  const fetchErrors = [];
  let cardCount = 0;

  for (const cmdbClass of scope.selectedClasses) {
    let cards = [];
    try {
      cards = await readCmdbuildCards(cmdbuildBaseUrl, cmdbuildCredentials, cmdbClass.name, maxCardsPerClass, cardsOffset);
    } catch (error) {
      fetchErrors.push({
        className: cmdbClass.name,
        severity: 'error',
        reason: 'cmdbuild_cards_read_failed',
        notes: [error instanceof Error ? error.message : 'CMDBuild cards read failed.']
      });
      continue;
    }

    cardCount += cards.length;
    for (const card of cards) {
      pendingItems.push(...buildQuickAuditItemsForCard({
        rules,
        catalog: cmdbuildCatalog,
        cmdbClass,
        card,
        bindingMap
      }));
    }
  }

  const zabbixHosts = await readZabbixHostsForQuickAudit(
    zabbixEndpoint,
    zabbixToken,
    pendingItems.map(item => item.expected ?? {})
  );
  const items = [
    ...fetchErrors,
    ...pendingItems.map(item => compareQuickAuditItem(item, zabbixHosts))
  ];

  return {
    auditedAt: new Date().toISOString(),
    cmdbuildEndpoint: cmdbuildBaseUrl,
    zabbixEndpoint,
    catalogSyncedAt: cmdbuildCatalog.syncedAt ?? '',
    rulesVersion: rules.rulesVersion ?? '',
    schemaVersion: rules.schemaVersion ?? '',
    classes: cmdbuildCatalog.classes ?? [],
    scope: {
      className: scope.className,
      includeDescendants: scope.includeDescendants,
      onlyRulesClasses: scope.onlyRulesClasses,
      maxCardsPerClass,
      offset: cardsOffset,
      nextOffset: cardsOffset + maxCardsPerClass,
      participatingClasses: scope.participatingClasses,
      selectedClasses: scope.selectedClasses.map(item => item.name)
    },
    summary: quickAuditSummary(items, scope.selectedClasses.length, cardCount),
    items
  };
}

function buildCmdbuildAuditModelPlan(rules = {}, catalog = {}, parentClass = 'Class') {
  const participatingClasses = conversionParticipatingClasses(rules, catalog);
  const classChecks = participatingClasses.map(className => {
    const catalogClass = findCmdbuildCatalogClass(catalog, className);
    const attributes = catalogAttributesForClass(catalog, catalogClass?.name ?? className);
    const mainAttribute = findCmdbuildCatalogAttribute(attributes, auditMainHostIdAttributeName);
    return {
      className,
      description: catalogClass?.description ?? '',
      exists: Boolean(catalogClass),
      hasMainHostId: Boolean(mainAttribute),
      inherited: Boolean(mainAttribute?.inherited),
      attributeType: mainAttribute?.type ?? '',
      action: !catalogClass
        ? 'class_missing'
        : mainAttribute
          ? 'none'
          : 'create_attribute'
    };
  });

  const bindingClass = findCmdbuildCatalogClass(catalog, auditBindingClassName);
  const bindingAttributes = auditBindingAttributes.map(attribute => {
    const existing = bindingClass
      ? findCmdbuildCatalogAttribute(catalogAttributesForClass(catalog, bindingClass.name), attribute.name)
      : null;
    return {
      name: attribute.name,
      description: attribute.description,
      exists: Boolean(existing),
      type: existing?.type ?? 'string',
      action: existing ? 'none' : 'create_attribute'
    };
  });
  const operations = [
    ...classChecks
      .filter(item => item.action === 'create_attribute')
      .map(item => ({
        action: 'create_main_attribute',
        className: item.className,
        attribute: auditMainHostIdAttributeName
      })),
    ...(!bindingClass ? [{
      action: 'create_binding_class',
      className: auditBindingClassName,
      parentClass
    }] : []),
    ...bindingAttributes
      .filter(item => item.action === 'create_attribute')
      .map(item => ({
        action: 'create_binding_attribute',
        className: auditBindingClassName,
        attribute: item.name
      }))
  ];

  return {
    schemaVersion: rules.schemaVersion ?? '',
    rulesVersion: rules.rulesVersion ?? '',
    participatingClasses,
    classChecks,
    bindingClass: {
      name: auditBindingClassName,
      parentClass: bindingClass?.parent ?? parentClass,
      exists: Boolean(bindingClass),
      description: bindingClass?.description ?? ''
    },
    bindingAttributes,
    operations,
    ready: operations.length === 0
  };
}

function uniqueTokens(values = []) {
  const result = [];
  for (const value of values) {
    if (isBlank(value) || result.some(item => auditSameValue(item, value))) {
      continue;
    }
    result.push(String(value).trim());
  }
  return result;
}

function auditComparableKey(value) {
  return String(value ?? '').trim().toLocaleLowerCase();
}

function auditSameValue(left, right) {
  return auditComparableKey(left) === auditComparableKey(right);
}

function quickAuditScope(catalog = {}, rules = {}, payload = {}) {
  const className = stringOrDefault(payload.className, 'Class');
  const includeDescendants = payload.includeDescendants !== false;
  const onlyRulesClasses = payload.onlyRulesClasses !== false;
  const participatingClasses = conversionParticipatingClasses(rules, catalog);
  const catalogByName = new Map((catalog.classes ?? [])
    .filter(item => item?.name)
    .map(item => [auditComparableKey(item.name), item]));
  let selectedNames;

  if (auditSameValue(className, 'Class')) {
    selectedNames = onlyRulesClasses
      ? participatingClasses
      : [...catalogByName.values()].map(item => item.name);
  } else {
    selectedNames = includeDescendants
      ? cmdbuildClassWithDescendants(catalog, className)
      : [className];
    if (onlyRulesClasses) {
      selectedNames = selectedNames.filter(name => participatingClasses.some(item => auditSameValue(item, name)));
    }
  }

  const selectedClasses = [];
  for (const name of uniqueTokens(selectedNames)) {
    if (auditSameValue(name, auditBindingClassName)) {
      continue;
    }
    const catalogClass = catalogByName.get(auditComparableKey(name));
    selectedClasses.push({
      name: catalogClass?.name ?? name,
      description: catalogClass?.description ?? ''
    });
  }

  return {
    className,
    includeDescendants,
    onlyRulesClasses,
    participatingClasses,
    selectedClasses: selectedClasses.sort((left, right) => compareText(left.name, right.name))
  };
}

function cmdbuildClassWithDescendants(catalog = {}, className = '') {
  const byName = new Map((catalog.classes ?? [])
    .filter(item => item?.name)
    .map(item => [auditComparableKey(item.name), item]));
  const selected = byName.get(auditComparableKey(className));
  if (!selected) {
    return [className];
  }

  const childrenByParent = new Map();
  for (const item of byName.values()) {
    const parent = cmdbuildCatalogClassParent(item);
    if (isBlank(parent)) {
      continue;
    }
    const key = auditComparableKey(parent);
    const items = childrenByParent.get(key) ?? [];
    items.push(item);
    childrenByParent.set(key, items);
  }

  const result = [];
  const visit = item => {
    if (!item?.name || result.some(name => auditSameValue(name, item.name))) {
      return;
    }
    result.push(item.name);
    for (const child of childrenByParent.get(auditComparableKey(item.name)) ?? []) {
      visit(child);
    }
  };
  visit(selected);
  return result;
}

function cmdbuildCatalogClassParent(item = {}) {
  if (typeof item.parent === 'string') {
    return item.parent;
  }
  if (isPlainObject(item.parent)) {
    return item.parent.name ?? item.parent._id ?? item.parent.id ?? '';
  }
  const raw = item.raw ?? {};
  if (typeof raw.parent === 'string') {
    return raw.parent;
  }
  if (isPlainObject(raw.parent)) {
    return raw.parent.name ?? raw.parent._id ?? raw.parent.id ?? '';
  }
  return raw.superclass ?? raw.prototype ?? '';
}

async function readCmdbuildCardsPage(baseUrl, credentials, className, limit, offset = 0) {
  const params = new URLSearchParams({
    limit: String(limit),
    start: String(offset)
  });
  const result = await cmdbuildGet(
    baseUrl,
    cmdbuildRestPath(`/classes/${encodeURIComponent(className)}/cards?${params}`),
    credentials);
  return {
    cards: normalizeCmdbuildList(result),
    total: normalizeCmdbuildResultTotal(result)
  };
}

async function readCmdbuildCards(baseUrl, credentials, className, limit, offset = 0) {
  return (await readCmdbuildCardsPage(baseUrl, credentials, className, limit, offset)).cards;
}

async function readAuditBindingCards(baseUrl, credentials, catalog = {}) {
  if (!findCmdbuildCatalogClass(catalog, auditBindingClassName)) {
    return [];
  }

  try {
    return await readCmdbuildCards(baseUrl, credentials, auditBindingClassName, 5000);
  } catch {
    return [];
  }
}

function buildAuditBindingMap(cards = []) {
  const result = new Map();
  for (const card of cards) {
    const status = readCmdbuildCardField(card, 'BindingStatus');
    if (equalsIgnoreCase(status, 'deleted')) {
      continue;
    }
    const key = auditBindingKey(
      readCmdbuildCardField(card, 'OwnerClass'),
      readCmdbuildCardField(card, 'OwnerCardId'),
      readCmdbuildCardField(card, 'HostProfile')
    );
    if (!isBlank(key)) {
      result.set(key, card);
    }
  }
  return result;
}

function auditBindingKey(className, cardId, hostProfile) {
  const parts = [className, cardId, hostProfile].map(value => String(value ?? '').trim());
  return parts.some(isBlank) ? '' : parts.map(auditComparableKey).join(':');
}

function auditHostProfileIsMain(profile, index) {
  if (typeof profile?.isMainProfile === 'boolean') {
    return profile.isMainProfile;
  }

  const profileName = normalizeToken(profile?.name ?? '');
  if (!profileName || profileName === 'default' || profileName === 'main') {
    return true;
  }

  const hostNameTemplate = String(profile?.hostNameTemplate ?? '');
  if (hostNameTemplate) {
    return !hostNameTemplate.includes('HostProfileName');
  }

  return index === 0;
}

function buildQuickAuditItemsForCard({ rules, catalog, cmdbClass, card, bindingMap }) {
  const source = normalizeAuditCardSource(card, rules, catalog, cmdbClass.name);
  const cardId = source.entityId || source.id || readCmdbuildCardField(card, 'id');
  const code = source.code || readCmdbuildCardField(card, 'code');
  const suppression = auditSuppressionForSource(rules, source);
  const profiles = auditHostProfilesForSource(rules, source);
  if (profiles.length === 0) {
    return [{
      className: cmdbClass.name,
      cardId,
      code,
      profileName: '',
      profileRole: '',
      severity: suppression ? 'ok' : 'warning',
      reason: suppression ? 'suppressed_no_profile' : 'no_host_profile_matched',
      checks: [suppression ? 'suppressed_by_rule' : 'no_host_profile_matched'],
      notes: [suppression
        ? `Monitoring is suppressed by ${suppression.reason || suppression.name}.`
        : 'No hostProfiles[] rule matched the CMDBuild card.'],
      suppression,
      expected: null,
      actual: null
    }];
  }

  return profiles.map((profile, index) => {
    const isMainProfile = auditHostProfileIsMain(profile, index);
    const profileName = stringOrDefault(profile.name, isMainProfile ? 'main' : `profile-${index + 1}`);
    const profileSource = {
      ...source,
      hostProfile: profileName,
      outputProfile: profile.outputProfile ?? profileName
    };
    const expected = buildQuickAuditExpectation({
      rules,
      card,
      source: profileSource,
      profile,
      profileName,
      isMainProfile,
      bindingMap
    });
    return {
      className: cmdbClass.name,
      cardId,
      code,
      profileName,
      profileRole: isMainProfile ? 'main' : 'additional',
      suppression,
      expected,
      actual: null,
      severity: 'info',
      checks: [],
      notes: []
    };
  });
}

function normalizeAuditCardSource(card = {}, rules = {}, catalog = {}, className = '') {
  const normalizedCard = {};
  for (const [key, value] of Object.entries(card)) {
    normalizedCard[key] = normalizeCmdbuildCardValue(value);
  }

  const id = firstNonBlank(
    readCmdbuildCardField(card, '_id'),
    readCmdbuildCardField(card, 'id'),
    normalizedCard._id,
    normalizedCard.id
  );
  const code = firstNonBlank(
    readCmdbuildCardField(card, 'code'),
    readCmdbuildCardField(card, 'Code'),
    readCmdbuildCardField(card, '_code'),
    normalizedCard.code,
    normalizedCard.Code,
    id
  );
  const payload = {
    ...normalizedCard,
    id,
    entityId: id,
    code,
    className,
    entityType: className,
    eventType: 'update'
  };
  return resolveLookupFieldsFromCatalog(normalizeSourcePayload(payload, rules), rules, catalog);
}

function normalizeCmdbuildCardValue(value) {
  if (Array.isArray(value)) {
    return value.map(normalizeCmdbuildCardValue).filter(item => !isBlank(item)).join(',');
  }
  if (!isPlainObject(value)) {
    return value;
  }
  return firstNonBlank(
    value.code,
    value._code,
    value.name,
    value._description_translation,
    value.description,
    value._id,
    value.id
  );
}

function readCmdbuildCardField(card = {}, fieldName = '') {
  if (!card || isBlank(fieldName)) {
    return '';
  }
  const variants = [fieldName, `_${fieldName}`, fieldName.replace(/^_/, '')];
  for (const variant of variants) {
    if (card[variant] !== undefined) {
      return normalizeCmdbuildCardValue(card[variant]);
    }
  }
  const wanted = normalizeToken(fieldName);
  const key = Object.keys(card).find(item => normalizeToken(item) === wanted || normalizeToken(item.replace(/^_/, '')) === wanted);
  return key ? normalizeCmdbuildCardValue(card[key]) : '';
}

function auditSuppressionForSource(rules = {}, source = {}) {
  return (rules.monitoringSuppressionRules ?? [])
    .filter(rule => rule?.enabled !== false)
    .sort((left, right) => (left.priority ?? 1000) - (right.priority ?? 1000))
    .find(rule => auditRuleMatches(rule, source, false)) ?? null;
}

function auditHostProfilesForSource(rules = {}, source = {}) {
  return (rules.hostProfiles ?? [])
    .filter(profile => profile?.enabled !== false)
    .sort((left, right) => (left.priority ?? 1000) - (right.priority ?? 1000))
    .filter(profile => auditRuleMatches(profile, source, true));
}

function auditRuleMatches(rule = {}, source = {}, emptyMatches = true) {
  const when = rule.when;
  if (!isPlainObject(when) || Object.keys(when).length === 0) {
    return emptyMatches;
  }
  return matchesCondition(when, source);
}

function profileHostNames(rules, source, profile, model) {
  const readNameField = field => equalsIgnoreCase(field, 'Code') ? source.code : readSourceField(source, field);
  if (profile.hostNaming) {
    const host = renderHostNamePattern(profile.hostNaming.host, readNameField);
    const visibleName = profile.hostNaming.name == null ? host : renderHostNamePattern(profile.hostNaming.name, readNameField);
    return { host, visibleName };
  }
  let raw;
  if (!isBlank(profile.hostNameTemplate)) {
    raw = renderSimple(profile.hostNameTemplate, model);
  } else {
    const settings = rules.normalization?.hostName ?? {};
    const input = (settings.inputPriority ?? []).map(readNameField).find(value => !isBlank(value));
    raw = isBlank(input) ? renderSimple(settings.fallbackTemplate ?? '', model)
      : renderSimple(settings.prefixTemplate ?? '', model) + input;
  }
  const host = normalizeRenderedHostName(rules, raw, source);
  const template = !isBlank(profile.visibleNameTemplate)
    ? profile.visibleNameTemplate : rules.normalization?.visibleName?.template;
  const visibleName = !isBlank(template)
    ? renderSimple(template, { ...model, Host: host })
    : `${model.ClassName} ${source.code ?? model.EntityId ?? ''}`.trim();
  return { host, visibleName };
}

function buildQuickAuditExpectation({ rules, card, source, profile, profileName, isMainProfile, bindingMap }) {
  const interfaces = selectProfileInterfaces(rules, profile, source);
  const model = quickAuditTemplateModel(rules, source, profileName, interfaces[0]);
  const { host, visibleName } = profileHostNames(rules, source, profile, model);
  const bindingCard = isMainProfile
    ? null
    : bindingMap.get(auditBindingKey(source.className, source.entityId || source.id, profileName));
  const bindingHostId = isMainProfile
    ? readCmdbuildCardField(card, auditMainHostIdAttributeName)
    : readCmdbuildCardField(bindingCard, 'ZabbixHostId');
  const groupModel = { ...model, Host: host, VisibleName: visibleName };
  const hostStatus = selectedOutputs(rules, source, 'hostStatuses', 'hostStatusSelectionRules')[0]
    ?? rules.defaults?.hostStatus
    ?? rules.defaults?.host;

  return {
    host,
    visibleName,
    bindingHostId,
    bindingSource: isMainProfile ? auditMainHostIdAttributeName : auditBindingClassName,
    bindingStatus: isMainProfile ? (isBlank(bindingHostId) ? 'missing' : 'active') : readCmdbuildCardField(bindingCard, 'BindingStatus'),
    interfaces,
    groups: auditLookupItems(rules, source, 'hostGroups', 'groupSelectionRules', groupModel),
    templates: auditLookupItems(rules, source, 'templates', 'templateSelectionRules', groupModel),
    maintenances: auditLookupItems(rules, source, 'maintenances', 'maintenanceSelectionRules', groupModel),
    status: hostStatus?.status ?? rules.defaults?.host?.status ?? 0
  };
}

function quickAuditTemplateModel(rules, source, profileName, firstInterface = {}) {
  const className = source.className || source.entityType || 'unknown';
  const model = {
    ClassName: className,
    EntityId: source.entityId || source.id,
    Code: source.code,
    IpAddress: source.ipAddress || source.ip_address,
    DnsName: source.dnsName || source.dns_name,
    OperatingSystem: source.os,
    ZabbixTag: source.zabbixTag,
    EventType: source.eventType,
    HostProfileName: profileName,
    OutputProfileName: source.outputProfile ?? profileName,
    Host: '',
    VisibleName: `${className} ${source.code || source.id || source.entityId || ''}`.trim(),
    Interface: firstInterface,
    Fields: source
  };
  return model;
}

function selectProfileInterfaces(rules, profile = {}, source) {
  const matched = (profile.interfaces ?? [])
    .filter(rule => rule.enabled !== false && auditRuleMatches(rule, source, true))
    .sort((left, right) => (left.priority ?? 1000) - (right.priority ?? 1000));
  // Match the converter: inherit the field and mode together, independently of the interface settings.
  return (matched.length ? matched : [{}]).map(rule => {
    const ref = firstNonBlank(rule.interfaceProfileRef, rule.interfaceRef, profile.interfaceProfileRef, profile.interfaceRef);
    const settings = ref ? resolveInterfaceProfile(rules, ref) : selectInterfaceSettings(rules, source);
    const { valueField, mode } = isBlank(rule.valueField) ? profile : rule;
    let address;
    if (isBlank(valueField)) {
      address = selectInterfaceAddress(rules, source);
    } else {
      const value = Object.hasOwn(source, valueField) ? source[valueField] : readSourceField(source, valueField);
      const inferred = canonicalSourceField(valueField) === 'dnsName' ? 'dns' : 'ip';
      address = isBlank(value) ? null : { mode: firstNonBlank(mode, inferred), value };
    }
    const mapped = applyInterfaceAddress(settings, address, source);
    if (!matched.length) return mapped;
    return {
      ...mapped, name: rule.name ?? '', sourceField: valueField,
      mode: address?.mode ?? (mapped.useip === 0 ? 'dns' : 'ip'),
      address: address?.value ?? firstNonBlank(mapped.ip, mapped.dns)
    };
  }).filter(item => !isBlank(item.ip) || !isBlank(item.dns));
}

function resolveInterfaceProfile(rules = {}, profileRef = '') {
  if (!isBlank(profileRef)) {
    const key = String(profileRef).trim();
    if (rules.defaults?.interfaceProfiles?.[key]) {
      return rules.defaults.interfaceProfiles[key];
    }
    if (equalsIgnoreCase(key, 'agent') || equalsIgnoreCase(key, 'agentInterface')) {
      return rules.defaults?.agentInterface ?? {};
    }
    if (equalsIgnoreCase(key, 'snmpInterface')) {
      return rules.defaults?.snmpInterface ?? {};
    }
  }
  return rules.defaults?.agentInterface ?? {};
}

function auditLookupItems(rules, source, key, collection, model) {
  const items = selectedOutputs(rules, source, key, collection, model);

  const unique = new Map();
  for (const item of items) {
    const rendered = {
      ...item,
      name: item.name ?? (item.nameTemplate ? renderSimple(item.nameTemplate, model) : undefined),
      host: item.host ?? (item.hostTemplate ? renderSimple(item.hostTemplate, model) : undefined),
      value: item.value ?? (item.valueTemplate ? renderSimple(item.valueTemplate, model) : undefined)
    };
    const key = rendered.groupid
      || rendered.templateid
      || rendered.maintenanceid
      || rendered.maintenanceId
      || rendered.host
      || rendered.name
      || rendered.value;
    if (!isBlank(key)) {
      unique.set(String(key), rendered);
    }
  }

  return [...unique.values()];
}

async function readZabbixHostsForQuickAudit(apiEndpoint, token, expectedItems = []) {
  const hostids = uniqueTokens(expectedItems.map(item => item.bindingHostId).filter(value => !isBlank(value)));
  const hosts = uniqueTokens(expectedItems.map(item => item.host).filter(value => !isBlank(value)));
  const byHostId = new Map();
  const byHost = new Map();
  const add = item => {
    if (!item) {
      return;
    }
    if (!isBlank(item.hostid)) {
      byHostId.set(String(item.hostid), item);
    }
    if (!isBlank(item.host)) {
      byHost.set(auditComparableKey(item.host), item);
    }
  };

  const params = {
    output: ['hostid', 'host', 'name', 'status'],
    selectInterfaces: ['interfaceid', 'type', 'main', 'useip', 'ip', 'dns', 'port'],
    selectGroups: ['groupid', 'name'],
    selectParentTemplates: ['templateid', 'host', 'name'],
    selectTags: ['tag', 'value']
  };
  if (hostids.length > 0) {
    for (const item of await zabbixCall(apiEndpoint, token, 'host.get', {
      ...params,
      hostids
    })) {
      add(item);
    }
  }
  if (hosts.length > 0) {
    for (const item of await zabbixCall(apiEndpoint, token, 'host.get', {
      ...params,
      filter: { host: hosts }
    })) {
      add(item);
    }
  }

  const maintenancesByHostId = await readZabbixMaintenanceMembershipsForQuickAudit(apiEndpoint, token, expectedItems);
  return { byHostId, byHost, maintenancesByHostId };
}

async function readZabbixMaintenanceMembershipsForQuickAudit(apiEndpoint, token, expectedItems = []) {
  const expectedMaintenances = expectedItems.flatMap(item => item.maintenances ?? []);
  if (expectedMaintenances.length === 0) {
    return new Map();
  }

  const maintenanceIds = uniqueTokens(expectedMaintenances
    .map(item => item.maintenanceid ?? item.maintenanceId)
    .filter(value => !isBlank(value)));
  const maintenanceNames = uniqueTokens(expectedMaintenances
    .map(item => item.name)
    .filter(value => !isBlank(value)));
  const params = {
    output: ['maintenanceid', 'name', 'maintenance_type'],
    selectHosts: ['hostid', 'host', 'name'],
    ...(maintenanceIds.length > 0 ? { maintenanceids: maintenanceIds } : {})
  };
  const maintenances = await zabbixCall(apiEndpoint, token, 'maintenance.get', params);
  const wanted = maintenanceIds.length > 0
    ? maintenances
    : maintenances.filter(item => maintenanceNames.some(name => auditSameValue(name, item.name)));
  const result = new Map();
  for (const maintenance of wanted) {
    for (const host of maintenance.hosts ?? []) {
      if (isBlank(host.hostid)) {
        continue;
      }
      const items = result.get(String(host.hostid)) ?? [];
      items.push({
        maintenanceid: maintenance.maintenanceid ?? '',
        name: maintenance.name ?? '',
        maintenance_type: maintenance.maintenance_type ?? ''
      });
      result.set(String(host.hostid), items);
    }
  }

  return result;
}

function compareQuickAuditItem(item = {}, zabbixHosts = {}) {
  if (!item.expected) {
    return item;
  }

  const expected = item.expected;
  const actual = !isBlank(expected.bindingHostId)
    ? zabbixHosts.byHostId.get(String(expected.bindingHostId))
    : null;
  const actualByHost = !actual && !isBlank(expected.host)
    ? zabbixHosts.byHost.get(auditComparableKey(expected.host))
    : null;
  const zabbixHost = actual ?? actualByHost ?? null;
  if (zabbixHost && !zabbixHost.maintenances) {
    zabbixHost.maintenances = zabbixHosts.maintenancesByHostId?.get(String(zabbixHost.hostid)) ?? [];
  }
  const checks = [];
  const notes = [];

  if (item.suppression) {
    if (zabbixHost) {
      checks.push({ severity: 'error', code: 'suppressed_host_exists', message: `Object is marked "не ставить на мониторинг", but Zabbix host ${zabbixHost.host} exists.` });
    } else {
      checks.push({ severity: 'ok', code: 'suppressed_host_absent', message: `Object is marked "не ставить на мониторинг" by ${item.suppression.reason || item.suppression.name}.` });
    }
    return finalizeQuickAuditItem(item, zabbixHost, checks, notes);
  }

  if (isBlank(expected.host)) {
    checks.push({ severity: 'error', code: 'expected_host_empty', message: 'Expected Zabbix host name is empty.' });
  }
  if (!zabbixHost) {
    checks.push({ severity: 'error', code: 'zabbix_host_missing', message: `Zabbix host ${expected.host || expected.bindingHostId || '-'} was not found.` });
    return finalizeQuickAuditItem(item, zabbixHost, checks, notes);
  }
  if (isBlank(expected.bindingHostId)) {
    checks.push({ severity: 'warning', code: 'binding_missing', message: `Binding ${expected.bindingSource} is empty; host was found by name.` });
  }
  if (!auditSameValue(zabbixHost.host, expected.host)) {
    checks.push({ severity: 'warning', code: 'host_name_mismatch', message: `Expected host ${expected.host}, actual ${zabbixHost.host}.` });
  }

  const missingInterfaces = expected.interfaces.filter(expectedInterface => !zabbixInterfaceExists(zabbixHost.interfaces ?? [], expectedInterface));
  if (expected.interfaces.length === 0) {
    checks.push({ severity: 'warning', code: 'expected_interface_empty', message: 'Expected interface set is empty.' });
  } else if (missingInterfaces.length > 0) {
    checks.push({ severity: 'error', code: 'interface_missing', message: `Missing interface address: ${missingInterfaces.map(formatAuditInterface).join(', ')}.` });
  }

  const missingGroups = expected.groups.filter(group => !zabbixCollectionContains(zabbixHost.groups ?? [], group, 'groupid'));
  if (missingGroups.length > 0) {
    checks.push({ severity: 'error', code: 'host_group_missing', message: `Missing host groups: ${missingGroups.map(auditLookupItemName).join(', ')}.` });
  }
  const missingTemplates = expected.templates.filter(template => !zabbixCollectionContains(zabbixHost.parentTemplates ?? [], template, 'templateid'));
  if (missingTemplates.length > 0) {
    checks.push({ severity: 'error', code: 'template_missing', message: `Missing templates: ${missingTemplates.map(auditLookupItemName).join(', ')}.` });
  }
  const missingMaintenances = expected.maintenances.filter(maintenance => !zabbixCollectionContains(zabbixHost.maintenances ?? [], maintenance, 'maintenanceid'));
  if (missingMaintenances.length > 0) {
    checks.push({ severity: 'warning', code: 'maintenance_missing', message: `Missing maintenances: ${missingMaintenances.map(auditLookupItemName).join(', ')}.` });
  }
  if (!isBlank(expected.status) && String(zabbixHost.status) !== String(expected.status)) {
    checks.push({ severity: 'warning', code: 'status_mismatch', message: `Expected status ${expected.status}, actual ${zabbixHost.status}.` });
  }
  if (checks.length === 0) {
    checks.push({ severity: 'ok', code: 'matched', message: 'Main audited parameters match.' });
  }

  return finalizeQuickAuditItem(item, zabbixHost, checks, notes);
}

function finalizeQuickAuditItem(item = {}, zabbixHost, checks = [], notes = []) {
  const severity = checks.reduce((current, check) => worstQuickAuditSeverity(current, check.severity), 'ok');
  return {
    ...item,
    actual: zabbixHost ? {
      hostid: zabbixHost.hostid ?? '',
      host: zabbixHost.host ?? '',
      name: zabbixHost.name ?? '',
      status: zabbixHost.status ?? '',
      interfaces: zabbixHost.interfaces ?? [],
      groups: zabbixHost.groups ?? [],
      templates: zabbixHost.parentTemplates ?? [],
      maintenances: zabbixHost.maintenances ?? []
    } : null,
    severity,
    checks: checks.map(check => check.code),
    notes: [...notes, ...checks.map(check => check.message)]
  };
}

function worstQuickAuditSeverity(current, next) {
  const order = { ok: 0, info: 0, warning: 1, error: 2 };
  return (order[next] ?? 0) > (order[current] ?? 0) ? next : current;
}

function zabbixInterfaceExists(actualInterfaces = [], expected = {}) {
  const expectedUseIp = Number(expected.useip ?? 1);
  const expectedAddress = expectedUseIp === 1 ? expected.ip : expected.dns;
  if (isBlank(expectedAddress)) {
    return false;
  }
  return actualInterfaces.some(item => {
    if (!isBlank(expected.type) && String(item.type) !== String(expected.type)) {
      return false;
    }
    const actualAddress = Number(item.useip ?? 1) === 1 ? item.ip : item.dns;
    return auditSameValue(actualAddress, expectedAddress);
  });
}

function zabbixCollectionContains(actualItems = [], expected = {}, idField = '') {
  const candidates = [
    expected[idField],
    idField === 'maintenanceid' ? expected.maintenanceId : null,
    expected.name,
    expected.host,
    expected.value
  ].filter(value => !isBlank(value)).map(auditComparableKey);
  return actualItems.some(item => [item[idField], idField === 'maintenanceid' ? item.maintenanceId : null, item.name, item.host, item.value]
    .filter(value => !isBlank(value))
    .map(auditComparableKey)
    .some(value => candidates.includes(value)));
}

function auditLookupItemName(item = {}) {
  return firstNonBlank(item.name, item.host, item.value, item.groupid, item.templateid, '-');
}

function formatAuditInterface(item = {}) {
  const address = Number(item.useip ?? 1) === 1 ? item.ip : item.dns;
  return [item.name, `type=${item.type ?? ''}`, address].filter(value => !isBlank(value)).join(' ');
}

function quickAuditSummary(items = [], classCount = 0, cardCount = 0) {
  const summary = {
    classes: classCount,
    cards: cardCount,
    profiles: items.length,
    ok: 0,
    warning: 0,
    error: 0
  };
  for (const item of items) {
    const severity = ['ok', 'warning', 'error'].includes(item.severity) ? item.severity : 'warning';
    summary[severity] += 1;
  }
  return summary;
}

function conversionParticipatingClasses(rules = {}, catalog = {}) {
  const result = [];
  const add = value => {
    const className = String(value ?? '').trim();
    if (!className || result.some(item => sameNormalized(item, className))) {
      return;
    }
    result.push(className);
  };

  for (const className of (rules.source?.entityClasses ?? [])) {
    add(className);
  }
  for (const field of Object.values(rules.source?.fields ?? {})) {
    const root = cmdbPathRootClass(field?.cmdbPath);
    if (root && findCmdbuildCatalogClass(catalog, root)) {
      add(root);
    }
  }
  collectClassNameConditions(rules, add);

  return result;
}

function cmdbPathRootClass(cmdbPath) {
  const first = String(cmdbPath ?? '').split('.').map(item => item.trim()).find(Boolean);
  if (!first || first.startsWith('{')) {
    return '';
  }
  return first;
}

function collectClassNameConditions(value, add) {
  if (Array.isArray(value)) {
    value.forEach(item => collectClassNameConditions(item, add));
    return;
  }
  if (!isPlainObject(value)) {
    return;
  }

  if (sameNormalized(value.field, 'className') && !isBlank(value.pattern)) {
    classNamesFromRegex(value.pattern).forEach(add);
  }
  Object.values(value).forEach(item => collectClassNameConditions(item, add));
}

function classNamesFromRegex(pattern) {
  let value = String(pattern ?? '').trim();
  value = value.replace(/^\(\?i\)/i, '');
  value = value.replace(/^\^/, '').replace(/\$$/, '');
  if (value.startsWith('(') && value.endsWith(')')) {
    value = value.slice(1, -1);
  }

  return value
    .split('|')
    .map(item => item.trim())
    .filter(item => /^[A-Za-z_][A-Za-z0-9_]*$/.test(item));
}

function findCmdbuildCatalogClass(catalog = {}, className = '') {
  return (catalog.classes ?? []).find(item => sameNormalized(item.name, className) || sameNormalized(item.description, className));
}

function catalogAttributesForClass(catalog = {}, className = '') {
  return (catalog.attributes ?? [])
    .find(item => sameNormalized(item.className, className))
    ?.items ?? [];
}

function findCmdbuildCatalogAttribute(attributes = [], name = '') {
  return attributes.find(item => sameNormalized(item.name, name) || sameNormalized(item._id, name));
}

function defaultAuditBindingParentClass(catalog = {}) {
  const ci = findCmdbuildCatalogClass(catalog, 'CI');
  return ci?.name ?? 'Class';
}

async function createCmdbuildClass(baseUrl, credentials, parentClass, definition) {
  const body = {
    name: definition.name,
    description: definition.description ?? definition.name,
    type: 'standard',
    prototype: false,
    active: true,
    parent: stringOrDefault(parentClass, 'Class')
  };
  await cmdbuildRequest(baseUrl, '/classes', credentials, {
    method: 'POST',
    pathScope: 'administration',
    body
  });
}

async function createCmdbuildStringAttribute(baseUrl, credentials, className, definition) {
  const body = {
    name: definition.name,
    description: definition.description ?? definition.name,
    mode: 'write',
    type: 'string',
    maxLength: clampInt(definition.maxLength, 128, 1, 1024),
    active: true,
    showInGrid: Boolean(definition.showInGrid),
    showInReducedGrid: false,
    unique: false,
    mandatory: false
  };
  await cmdbuildRequest(baseUrl, `/classes/${encodeURIComponent(className)}/attributes`, credentials, {
    method: 'POST',
    pathScope: 'administration',
    body
  });
}

function normalizeCmdbuildWebhook(item = {}) {
  const code = firstNonBlank(item.code, item._id, item.id, item.name);
  return {
    _id: firstNonBlank(item._id, item.id, code),
    id: firstNonBlank(item.id, item._id, code),
    code,
    description: item.description ?? '',
    event: item.event ?? '',
    target: item.target ?? '',
    method: String(item.method ?? 'post').toLowerCase(),
    url: item.url ?? '',
    headers: parseJsonObject(item.headers),
    body: parseJsonObject(item.body),
    language: item.language ?? '',
    active: item.active !== false,
    raw: item
  };
}

function normalizeCmdbuildWebhookPayload(item = {}) {
  const code = firstNonBlank(item.code, item._id, item.id, item.name);
  if (isBlank(code)) {
    throw httpError(400, 'invalid_webhook_payload', 'Webhook code is required.');
  }

  return {
    code,
    description: item.description ?? '',
    event: item.event ?? '',
    target: item.target ?? '',
    method: String(item.method ?? 'post').toLowerCase(),
    url: item.url ?? '',
    headers: parseJsonObject(item.headers),
    body: parseJsonObject(item.body),
    language: item.language ?? '',
    active: item.active !== false
  };
}

function normalizeCmdbuildWebhookCode(code) {
  return String(code ?? '')
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function parseJsonObject(value) {
  if (isPlainObject(value)) {
    return value;
  }

  if (typeof value === 'string' && !isBlank(value)) {
    try {
      const parsed = JSON.parse(value);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  return {};
}

function firstNonBlank(...values) {
  return values.find(value => !isBlank(value)) ?? '';
}

async function resolveZabbixToken(apiEndpoint, credentials) {
  if (!isBlank(credentials.apiToken)) {
    return credentials.apiToken;
  }

  let result;
  try {
    result = await zabbixRawCall(apiEndpoint, null, {
      jsonrpc: '2.0',
      method: 'user.login',
      params: {
        username: credentials.username,
        password: credentials.password
      },
      id: 1
    });
  } catch (error) {
    if (isZabbixAuthenticationError(error)) {
      throw httpError(
        428,
        'credentials_required',
        'Zabbix credentials were rejected. Re-enter Zabbix login/password or configure an API token through the deployment environment.',
        {
          service: 'zabbix',
          apiEndpoint
        });
    }
    throw error;
  }

  if (!result.result) {
    throw httpError(502, 'zabbix_login_failed', 'Zabbix login did not return a token.');
  }

  return result.result;
}

function isZabbixAuthenticationError(error) {
  const message = String(error?.message ?? '');
  return error?.code === 'zabbix_api_error'
    && /incorrect user name|password|account is temporarily blocked/i.test(message);
}

function requireZabbixSessionCredentials(session) {
  session.zabbix = {
    ...(session.zabbix ?? {}),
    apiEndpoint: configuredZabbixEndpoint()
  };

  const configuredToken = currentZabbixApiToken(session);
  if (!isBlank(configuredToken)) {
    session.zabbix.apiToken = configuredToken;
    return session.zabbix;
  }

  if (!isBlank(session.zabbix.username) && !isBlank(session.zabbix.password)) {
    return session.zabbix;
  }

  throw httpError(428, 'credentials_required', 'Zabbix credentials are required for this operation.', {
    service: 'zabbix',
    apiEndpoint: session.zabbix.apiEndpoint || config.Zabbix.ApiEndpoint
  });
}

function requireCmdbuildSessionCredentials(session) {
  session.cmdbuild = {
    ...(session.cmdbuild ?? {}),
    baseUrl: configuredCmdbuildEndpoint()
  };

  if (!isBlank(session.cmdbuild.baseUrl) && !isCmdbuildRestV4BaseUrl(session.cmdbuild.baseUrl)) {
    throw httpError(400, 'unsupported_cmdbuild_api_version', 'CMDBuild BaseUrl must point to REST API v4.', {
      service: 'cmdbuild',
      baseUrl: session.cmdbuild.baseUrl
    });
  }

  if (!isBlank(session.cmdbuild.username) && !isBlank(session.cmdbuild.password)) {
    return session.cmdbuild;
  }

  throw httpError(428, 'credentials_required', 'CMDBuild credentials are required for this operation.', {
    service: 'cmdbuild',
    baseUrl: session.cmdbuild.baseUrl || config.Cmdbuild.BaseUrl
  });
}

function configuredCmdbuildEndpoint() {
  const baseUrl = normalizeCmdbuildRestV4BaseUrl(config.Cmdbuild?.BaseUrl ?? '');
  if (!isCmdbuildRestV4BaseUrl(baseUrl)) {
    throw httpError(500, 'cmdbuild_endpoint_not_configured', 'CMDBuild BaseUrl must point to REST API v4.');
  }
  return baseUrl;
}

function configuredZabbixEndpoint() {
  const endpoint = String(config.Zabbix?.ApiEndpoint ?? '').trim();
  if (!URL.canParse(endpoint)) {
    throw httpError(500, 'zabbix_endpoint_not_configured', 'Zabbix ApiEndpoint must be an absolute URL.');
  }
  return endpoint;
}

async function validateCmdbuildSessionCredentials(credentials) {
  const catalogScope = config.Cmdbuild.Catalog.IncludeInactiveClasses ? 'administration' : 'management';
  await cmdbuildGet(
    credentials.baseUrl,
    cmdbuildRestPath('/classes', catalogScope),
    credentials);
}

function currentZabbixApiToken(session) {
  const serviceAccount = config.Zabbix.ServiceAccount ?? {};
  return [config.Zabbix.ApiToken, config.Zabbix.apiToken, serviceAccount.ApiToken, serviceAccount.apiToken]
    .find(value => !isBlank(value)) ?? '';
}

function cmdbuildRestPath(path, scope = 'management') {
  const normalizedPath = String(path ?? '').replace(/^\/+/, '');
  if (scope === 'administration' && !normalizedPath.startsWith('administration/')) {
    return `/administration/${normalizedPath}`;
  }

  return `/${normalizedPath}`;
}

async function zabbixCall(apiEndpoint, token, method, params) {
  const result = await zabbixRawCall(apiEndpoint, token, {
    jsonrpc: '2.0',
    method,
    params,
    id: Date.now()
  });
  return result.result ?? [];
}

async function zabbixCallOptional(apiEndpoint, token, method, params) {
  try {
    return await zabbixCall(apiEndpoint, token, method, params);
  } catch {
    return [];
  }
}

async function zabbixRawCall(apiEndpoint, token, body) {
  const endpoint = assertOutboundEndpoint(apiEndpoint, {
    name: 'Zabbix',
    environment,
    allowedHosts: config.Security?.OutboundAllowedHosts ?? []
  });
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  const json = await response.json();
  if (!response.ok || json.error) {
    throw httpError(502, 'zabbix_api_error', json.error?.data || json.error?.message || `HTTP ${response.status}`);
  }

  return json;
}

async function cmdbuildGet(baseUrl, path, credentials, headers = {}, options = {}) {
  return cmdbuildRequest(baseUrl, path, credentials, { ...options, headers });
}

async function cmdbuildRequest(baseUrl, path, credentials, options = {}) {
  const normalizedBaseUrl = normalizeCmdbuildRestV4BaseUrl(baseUrl);
  if (!isCmdbuildRestV4BaseUrl(normalizedBaseUrl)) {
    throw httpError(400, 'unsupported_cmdbuild_api_version', 'CMDBuild BaseUrl must point to REST API v4.', {
      service: 'cmdbuild',
      baseUrl: normalizedBaseUrl
    });
  }

  const endpoint = assertOutboundEndpoint(normalizedBaseUrl, {
    name: 'CMDBuild',
    environment,
    allowedHosts: config.Security?.OutboundAllowedHosts ?? []
  });

  const requestPath = options.pathScope
    ? cmdbuildRestPath(path, options.pathScope)
    : path;
  const authorization = !isBlank(credentials.accessToken)
    ? `Bearer ${credentials.accessToken}`
    : `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
  const requestTimeout = AbortSignal.timeout(10000);
  const response = await fetch(`${withoutTrailingSlash(endpoint)}${requestPath}`, {
    method: options.method ?? 'GET',
    redirect: options.redirect,
    headers: {
      accept: 'application/json',
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
      authorization
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: options.signal ? AbortSignal.any([options.signal, requestTimeout]) : requestTimeout
  });

  if (response.status === 401) {
    logger.warn('CMDBuild credentials were rejected', {
      path: requestPath,
      statusCode: response.status
    });
    throw httpError(
      428,
      'credentials_required',
      'CMDBuild credentials were rejected. Re-enter CMDBuild login/password.',
      {
        service: 'cmdbuild',
        baseUrl: normalizedBaseUrl
      });
  }

  if (response.status === 403) {
    logger.warn('CMDBuild access was denied', {
      path: requestPath,
      statusCode: response.status
    });
    throw httpError(
      403,
      'cmdbuild_access_denied',
      `CMDBuild denied access to ${requestPath}. Grant the configured CMDBuild account the required REST permission.`,
      {
        service: 'cmdbuild',
        baseUrl: normalizedBaseUrl,
        path: requestPath
      });
  }

  if (!response.ok) {
    throw httpError(502, 'cmdbuild_api_error', `CMDBuild returned HTTP ${response.status} for ${requestPath}.`);
  }

  if (response.status === 204) {
    return null;
  }

  const text = await response.text();
  if (isBlank(text)) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    throw httpError(
      502,
      'cmdbuild_invalid_response',
      `CMDBuild returned a non-JSON response for ${requestPath}.`,
      {
        service: 'cmdbuild',
        path: requestPath,
        statusCode: response.status,
        contentType: response.headers.get('content-type') ?? ''
      });
  }
}

// Serialize read-modify-write across all sections sharing ui-settings.json, and
// password changes that could invalidate a pending switch to local sign-in.
function withSettingsLock(session, change) {
  return runSettingsChange(() => {
    if (session.authRevision !== authRevision()) throw invalidIdentity();
    return change();
  });
}

function localProof(user) {
  return createHash('sha256').update(JSON.stringify([
    user.username, user.role, user.password, user.mustChangePassword, user.updatedAt
  ])).digest('hex');
}

function authRevision(target = config) {
  return createHash('sha256').update(JSON.stringify([activeProvider(target), target.Idp])).digest('hex');
}

async function authDraft(payload) {
  if (!isPlainObject(payload) || typeof payload.enabled !== 'boolean') {
    throw httpError(400, 'invalid_auth_settings', 'Select the authentication mode.');
  }
  const persisted = await readPersistedUiSettings();
  if (payload.enabled && !['ldap', 'saml2', 'oauth2', 'oidc'].includes(String(payload.provider ?? '').toLowerCase())) {
    throw httpError(400, 'invalid_auth_settings', 'Select LDAP, SAML2 or OAuth2/OIDC.');
  }
  const provider = normalizeIdpProvider(payload.provider ?? config.Idp.Provider);
  const saved = { ...persisted.idp, enabled: payload.enabled, provider };
  if (payload.enabled) {
    saved.roleMapping = normalizeRoleMappingPayload(payload.roleMapping ?? config.Idp.RoleMapping);
    if (provider === 'saml2') {
      for (const key of ['metadataUrl', 'entityId', 'ssoUrl', 'sloUrl', 'sloCallbackUrl', 'spEntityId',
        'acsUrl', 'nameIdFormat', 'authnRequestBinding', 'requireSignedAssertions', 'requireSignedResponses',
        'requireEncryptedAssertions', 'clockSkewSeconds']) {
        if (payload[key] !== undefined) saved[key] = payload[key];
      }
      for (const key of ['idpX509Certificate', 'spCertificate', 'spPrivateKey']) {
        if (!isBlank(payload[key])) saved[key] = payload[key];
      }
      saved.attributeMapping = {
        ...config.Idp.AttributeMapping, ...payload.attributeMapping,
        Groups: payload.attributeMapping?.Groups ?? payload.attributeMapping?.groups ?? config.Idp.AttributeMapping?.Groups ?? 'groups'
      };
    } else if (provider === 'oauth2') {
      saved.oauth2 = normalizeOauth2SettingsPayload(payload.oauth2);
      // A blank password preserves the configured source, not a copy of its resolved value.
      if (isBlank(payload.oauth2?.clientSecret)) saved.oauth2.clientSecret = persisted.idp?.oauth2?.clientSecret ?? '';
    } else {
      saved.ldap = normalizeLdapSettingsPayload(payload.ldap);
      if (isBlank(payload.ldap?.bindPassword)) saved.ldap.bindPassword = persisted.idp?.ldap?.bindPassword ?? '';
    }
  }
  const target = structuredClone(config);
  for (const [path, reference] of resolvedSecretReferences) {
    if (path.startsWith('Idp.')) setPath(target, path.split('.'), reference);
  }
  applyIdpSettings(target, saved);
  validateRuntimeSecurityConfig(target);
  const effective = structuredClone(target);
  applyEnvOverrides(effective);
  const sourceRevision = authRevision(target);
  if (authRevision(effective) !== sourceRevision) {
    throw httpError(409, 'auth_managed_by_environment', 'Deployment settings override this change.');
  }
  const references = new Map();
  try {
    await resolveSecretReferences(target, 'monitoring-ui-api', references);
  } catch {
    throw httpError(400, 'auth_secret_unavailable', 'Cannot resolve the active provider credentials.');
  }
  const method = activeProvider(target);
  validateProvider(method, target.Idp);
  // Verify both the configured reference and its resolved value.
  const revision = createHash('sha256').update(sourceRevision).update(authRevision(target)).digest('hex');
  return { saved, target, method, revision, references };
}

function validateProvider(method, idp) {
  const invalid = field => { throw httpError(400, 'invalid_auth_settings', 'Check ' + field + '.'); };
  if (method === 'local') return;
  if (method === 'saml2') {
    if (isBlank(idp.MetadataUrl) && (isBlank(idp.SsoUrl) || isBlank(idp.IdpX509Certificate) && isBlank(idp.IdpX509CertificatePath))) {
      invalid('SAML metadata or SSO URL and signing certificate');
    }
    if (isBlank(idp.AttributeMapping?.Groups)) invalid('SAML groups attribute');
    if (idp.RequireSignedAssertions !== true && idp.RequireSignedResponses !== true) invalid('SAML signature');
    if (!Number.isFinite(idp.ClockSkewSeconds) || idp.ClockSkewSeconds < 0) invalid('SAML clock skew');
  }
  if (method === 'ldap') {
    const ldap = normalizeLdapSettingsPayload({}, idp.Ldap);
    if (isBlank(ldap.baseDn) && isBlank(ldap.userSearchBase)) invalid('LDAP base DN');
    if (isBlank(ldap.userDnTemplate) && (isBlank(ldap.bindDn) || isBlank(ldap.bindPassword))) invalid('LDAP bind');
    if (isBlank(ldap.host) || !/^[\w.-]+$/.test(ldap.host) || !Number.isInteger(ldap.port)
        || ldap.port < 1 || ldap.port > 65535) invalid('LDAP host or port');
    if (environment === 'Production' && (!normalizeAllowedOutboundHosts(config.Security?.OutboundAllowedHosts ?? []).includes(ldap.host.toLowerCase())
        || ldap.tlsRejectUnauthorized === false)) invalid('LDAP allowed host or certificate verification');
    return;
  }
  if (method !== 'oauth2') return;
  const settings = normalizeOauth2SettingsPayload({}, idp.OAuth2);
  if (typeof settings.scopes !== 'string') invalid('Scopes');
  if (!['userInfo', 'idToken'].includes(settings.groupsSource)) invalid('GroupsSource');
  for (const field of ['authorizationUrl', 'tokenUrl', 'clientId', 'redirectUri', 'groupsClaim']) {
    if (typeof settings[field] !== 'string' || isBlank(settings[field])) invalid(field);
  }
  if (settings.groupsSource === 'userInfo' && isBlank(settings.userInfoUrl)) invalid('UserInfo URL');
  if (usesOpenId(settings)) {
    if (!settings.scopes.split(/\s+/).includes('openid')) invalid('openid scope');
    if (!URL.canParse(settings.issuer) || !/^https?:\/\//i.test(settings.issuer) ||
        /[?#]/.test(settings.issuer) || new URL(settings.issuer).username || new URL(settings.issuer).password ||
        (environment === 'Production' && new URL(settings.issuer).protocol !== 'https:')) invalid('Issuer');
    if (isBlank(settings.jwksUrl)) invalid('JWKS URL');
  }
}

async function ownedAuthCheck(session, id) {
  const check = typeof id === 'string' && await authCheckStore.get(id);
  if (!check || check.owner !== session.id || check.base !== authRevision() || check.expires <= Date.now()) {
    throw httpError(409, 'auth_check_required', 'Verify administrator access for the current settings.');
  }
  return check;
}

async function saveIdpSettings(payload, session) {
  const draft = await authDraft(payload);
  if (draft.method === 'local' && !isIdpEnabled()) return publicIdpSettings();
  const check = await ownedAuthCheck(session, payload.checkId);
  if (!check.result?.roles?.includes('admin') || check.revision !== draft.revision) {
    throw httpError(403, 'auth_admin_required', 'Verify administrator access for these settings.');
  }
  if (draft.method === 'local') {
    const { users } = await readUsersStore();
    const current = users.find(user => user.username === check.result.login);
    if (!current || current.role !== 'admin' || localProof(current) !== check.localProof) {
      await authCheckStore.delete(payload.checkId);
      throw httpError(409, 'auth_check_required', 'Local administrator changed. Verify access again.');
    }
  }
  await authCheckStore.delete(payload.checkId);
  const persisted = await readPersistedUiSettings();
  draft.saved.authRevision = randomUUID();
  draft.saved.savedAt = new Date().toISOString();
  persisted.idp = draft.saved;
  await writePersistedUiSettings(persisted);
  config.Idp = draft.target.Idp;
  config.Idp.AuthRevision = draft.saved.authRevision;
  config.Auth.UseIdp = draft.saved.enabled;
  for (const key of resolvedSecretReferences.keys()) {
    if (key.startsWith('Idp.')) resolvedSecretReferences.delete(key);
  }
  for (const [key, value] of draft.references) resolvedSecretReferences.set(key, value);
  samlMetadataCache = null;
  logger.info('Authorization settings applied', { provider: draft.method });
  return { ...publicIdpSettings(), signInRequired: true };
}

function applyIdpSettings(targetConfig, idp = {}) {
  const current = targetConfig.Idp ?? {};
  const oauth2 = normalizeOauth2SettingsPayload(idp.oauth2 ?? idp.OAuth2 ?? {}, current.OAuth2 ?? current.oauth2 ?? {});
  const ldap = normalizeLdapSettingsPayload(idp.ldap ?? idp.Ldap ?? {}, current.Ldap ?? current.ldap ?? {});
  const provider = normalizeIdpProvider(idp.provider ?? idp.Provider ?? current.Provider ?? current.provider ?? 'SAML2');

  targetConfig.Idp = {
    ...current,
    Provider: provider === 'oauth2' ? 'OAuth2' : provider === 'ldap' ? 'LDAP' : 'SAML2',
    Enabled: Boolean(idp.enabled ?? idp.Enabled),
    AuthRevision: idp.authRevision ?? current.AuthRevision ?? '',
    MetadataUrl: idp.metadataUrl ?? idp.MetadataUrl ?? current.MetadataUrl ?? current.metadataUrl ?? '',
    EntityId: idp.entityId ?? idp.EntityId ?? current.EntityId ?? current.entityId ?? '',
    SsoUrl: idp.ssoUrl ?? idp.SsoUrl ?? current.SsoUrl ?? current.ssoUrl ?? '',
    SloUrl: idp.sloUrl ?? idp.SloUrl ?? current.SloUrl ?? current.sloUrl ?? '',
    SloCallbackUrl: idp.sloCallbackUrl ?? idp.SloCallbackUrl ?? current.SloCallbackUrl ?? current.sloCallbackUrl ?? '',
    IdpX509Certificate: idp.idpX509Certificate ?? idp.IdpX509Certificate ?? current.IdpX509Certificate ?? current.idpX509Certificate ?? '',
    SpEntityId: idp.spEntityId ?? idp.SpEntityId ?? current.SpEntityId ?? current.spEntityId ?? '',
    AcsUrl: idp.acsUrl ?? idp.AcsUrl ?? current.AcsUrl ?? current.acsUrl ?? '',
    SpCertificate: idp.spCertificate ?? idp.SpCertificate ?? current.SpCertificate ?? current.spCertificate ?? '',
    SpPrivateKey: idp.spPrivateKey ?? idp.SpPrivateKey ?? current.SpPrivateKey ?? current.spPrivateKey ?? '',
    NameIdFormat: idp.nameIdFormat ?? idp.NameIdFormat ?? current.NameIdFormat ?? current.nameIdFormat ?? '',
    AuthnRequestBinding: idp.authnRequestBinding ?? idp.AuthnRequestBinding ?? current.AuthnRequestBinding ?? current.authnRequestBinding ?? 'HTTP-Redirect',
    RequireSignedAssertions: idp.requireSignedAssertions ?? idp.RequireSignedAssertions ?? current.RequireSignedAssertions ?? current.requireSignedAssertions ?? true,
    RequireSignedResponses: idp.requireSignedResponses ?? idp.RequireSignedResponses ?? current.RequireSignedResponses ?? current.requireSignedResponses ?? false,
    RequireEncryptedAssertions: idp.requireEncryptedAssertions ?? idp.RequireEncryptedAssertions ?? current.RequireEncryptedAssertions ?? current.requireEncryptedAssertions ?? false,
    ClockSkewSeconds: Number(idp.clockSkewSeconds ?? idp.ClockSkewSeconds ?? current.ClockSkewSeconds ?? current.clockSkewSeconds ?? 120),
    AttributeMapping: idp.attributeMapping ?? idp.AttributeMapping ?? current.AttributeMapping ?? current.attributeMapping ?? {},
    RoleMapping: normalizeRoleMappingPayload(idp.roleMapping ?? idp.RoleMapping ?? current.RoleMapping ?? current.roleMapping ?? {}),
    OAuth2: {
      AuthorizationUrl: oauth2.authorizationUrl,
      TokenUrl: oauth2.tokenUrl,
      UserInfoUrl: oauth2.userInfoUrl,
      ClientId: oauth2.clientId,
      ClientSecret: oauth2.clientSecret,
      RedirectUri: oauth2.redirectUri,
      Scopes: oauth2.scopes,
      LoginClaim: oauth2.loginClaim,
      EmailClaim: oauth2.emailClaim,
      DisplayNameClaim: oauth2.displayNameClaim,
      Issuer: oauth2.issuer,
      JwksUrl: oauth2.jwksUrl,
      GroupsSource: oauth2.groupsSource,
      GroupsClaim: oauth2.groupsClaim
    },
    Ldap: {
      Protocol: ldap.protocol,
      Host: ldap.host,
      Port: ldap.port,
      BaseDn: ldap.baseDn,
      BindDn: ldap.bindDn,
      BindPassword: ldap.bindPassword,
      UserDnTemplate: ldap.userDnTemplate,
      UserSearchBase: ldap.userSearchBase,
      UserFilter: ldap.userFilter,
      GroupSearchBase: ldap.groupSearchBase,
      GroupFilter: ldap.groupFilter,
      GroupNameAttribute: ldap.groupNameAttribute,
      LoginAttribute: ldap.loginAttribute,
      EmailAttribute: ldap.emailAttribute,
      DisplayNameAttribute: ldap.displayNameAttribute,
      GroupsAttribute: ldap.groupsAttribute,
      TlsRejectUnauthorized: ldap.tlsRejectUnauthorized
    }
  };
  targetConfig.Auth.UseIdp = targetConfig.Idp.Enabled;
}

function normalizeOauth2SettingsPayload(payload = {}, existingSettings = null) {
  const existing = existingSettings ?? config.Idp.OAuth2 ?? config.Idp.oauth2 ?? {};
  return {
    authorizationUrl: payload.authorizationUrl ?? existing.AuthorizationUrl ?? existing.authorizationUrl ?? '',
    tokenUrl: payload.tokenUrl ?? existing.TokenUrl ?? existing.tokenUrl ?? '',
    userInfoUrl: payload.userInfoUrl ?? existing.UserInfoUrl ?? existing.userInfoUrl ?? '',
    groupsSource: payload.groupsSource ?? existing.GroupsSource ?? existing.groupsSource ?? 'userInfo',
    issuer: payload.issuer ?? existing.Issuer ?? existing.issuer ?? '',
    jwksUrl: payload.jwksUrl ?? existing.JwksUrl ?? existing.jwksUrl ?? '',
    clientId: payload.clientId ?? existing.ClientId ?? existing.clientId ?? '',
    clientSecret: isBlank(payload.clientSecret)
      ? existing.ClientSecret ?? existing.clientSecret ?? ''
      : payload.clientSecret,
    redirectUri: payload.redirectUri ?? existing.RedirectUri ?? existing.redirectUri ?? 'http://localhost:5090/auth/oauth2/callback',
    scopes: payload.scopes ?? existing.Scopes ?? existing.scopes ?? 'openid profile email',
    loginClaim: payload.loginClaim ?? existing.LoginClaim ?? existing.loginClaim ?? 'preferred_username',
    emailClaim: payload.emailClaim ?? existing.EmailClaim ?? existing.emailClaim ?? 'email',
    displayNameClaim: payload.displayNameClaim ?? existing.DisplayNameClaim ?? existing.displayNameClaim ?? 'name',
    groupsClaim: payload.groupsClaim ?? existing.GroupsClaim ?? existing.groupsClaim ?? 'groups'
  };
}

function normalizeLdapSettingsPayload(payload = {}, existingSettings = null) {
  const existing = existingSettings ?? config.Idp.Ldap ?? config.Idp.ldap ?? {};
  const protocol = normalizeLdapProtocol(payload.protocol ?? existing.Protocol ?? existing.protocol ?? 'ldap');
  const defaultPort = protocol === 'ldaps' ? 636 : 389;
  const port = Number(payload.port ?? existing.Port ?? existing.port ?? defaultPort);
  return {
    protocol,
    host: payload.host ?? existing.Host ?? existing.host ?? '',
    port: Number.isFinite(port) && port > 0 ? port : defaultPort,
    baseDn: payload.baseDn ?? existing.BaseDn ?? existing.baseDn ?? '',
    bindDn: payload.bindDn ?? existing.BindDn ?? existing.bindDn ?? '',
    bindPassword: isBlank(payload.bindPassword)
      ? existing.BindPassword ?? existing.bindPassword ?? ''
      : payload.bindPassword,
    userDnTemplate: payload.userDnTemplate ?? existing.UserDnTemplate ?? existing.userDnTemplate ?? '',
    userSearchBase: payload.userSearchBase ?? existing.UserSearchBase ?? existing.userSearchBase ?? '',
    userFilter: payload.userFilter ?? existing.UserFilter ?? existing.userFilter ?? '(|(sAMAccountName={login})(userPrincipalName={login})(uid={login}))',
    groupSearchBase: payload.groupSearchBase ?? existing.GroupSearchBase ?? existing.groupSearchBase ?? '',
    groupFilter: payload.groupFilter ?? existing.GroupFilter ?? existing.groupFilter ?? '(|(member={dn})(memberUid={login}))',
    groupNameAttribute: payload.groupNameAttribute ?? existing.GroupNameAttribute ?? existing.groupNameAttribute ?? 'cn',
    loginAttribute: payload.loginAttribute ?? existing.LoginAttribute ?? existing.loginAttribute ?? 'sAMAccountName',
    emailAttribute: payload.emailAttribute ?? existing.EmailAttribute ?? existing.emailAttribute ?? 'mail',
    displayNameAttribute: payload.displayNameAttribute ?? existing.DisplayNameAttribute ?? existing.displayNameAttribute ?? 'displayName',
    groupsAttribute: payload.groupsAttribute ?? existing.GroupsAttribute ?? existing.groupsAttribute ?? 'memberOf',
    tlsRejectUnauthorized: payload.tlsRejectUnauthorized ?? existing.TlsRejectUnauthorized ?? existing.tlsRejectUnauthorized ?? true
  };
}

async function saveRuntimeSettings(payload) {
  const persisted = await readPersistedUiSettings();
  const runtime = normalizeRuntimeSettingsPayload(payload);

  const nextConfig = structuredClone(config);
  applyRuntimeSettings(nextConfig, runtime);
  applyEventBrowserTopicsEnvironmentOverride(nextConfig, { environment });
  validateCmdbuildApiConfig(nextConfig);
  validateCmdbuildWebhookTargetConfig(nextConfig);
  validateRuntimeSecurityConfig(nextConfig);
  validateEventBrowserConfiguration(nextConfig.EventBrowser);
  runtime.cmdbuild.webhookTargetUrl = nextConfig.Cmdbuild?.Webhooks?.TargetUrl ?? '';

  delete persisted.auth;
  Object.assign(persisted, runtime);
  if (hasDeploymentEventTopicsOverride()) {
    delete persisted.eventBrowser?.topics;
  }
  await writePersistedUiSettings(persisted);
  clearResolvedSecretReferences([
    'Zabbix.ApiToken',
    'Zabbix.ServiceAccount.ApiToken',
    'AuditStorage.ConnectionString',
    'EventBrowser.Password'
  ]);
  applyRuntimeSettings(config, runtime);
  applyEventBrowserTopicsEnvironmentOverride(config, { environment });
  await resolveSecretReferences(config, 'monitoring-ui-api');

  return publicRuntimeSettings();
}

async function publicGitSettings() {
  return {
    filePath: config.UiSettings?.FilePath ?? 'state/ui-settings.json',
    rules: publicRulesSettings(),
    status: await checkGitSettings({ rules: publicRulesSettings() })
  };
}

function publicRulesSettings() {
  const rules = config.Rules ?? {};
  return {
    rulesFilePath: rules.RulesFilePath ?? 'rules/cmdbuild-to-zabbix-host-create.json',
    readFromGit: Boolean(rules.ReadFromGit),
    repositoryUrl: rules.RepositoryUrl ?? '',
    repositoryPath: rules.RepositoryPath ?? ''
  };
}

async function saveGitSettings(payload = {}) {
  const persisted = await readPersistedUiSettings();
  const rules = normalizeRulesSettingsPayload(payload.rules ?? payload);

  delete persisted.auth;
  persisted.rules = rules;
  await writePersistedUiSettings(persisted);
  applyRuntimeSettings(config, { rules });

  return publicGitSettings();
}

async function checkGitSettings(payload = {}) {
  const rules = normalizeRulesSettingsPayload(payload.rules ?? payload);
  const result = {
    ok: false,
    readMode: rules.readFromGit ? 'git' : 'disk',
    rulesFilePath: rules.rulesFilePath,
    repositoryUrl: rules.repositoryUrl,
    repositoryPath: rules.repositoryPath,
    resolvedRepositoryPath: '',
    resolvedPath: '',
    fileExists: false,
    schemaVersion: '',
    rulesVersion: '',
    name: '',
    message: ''
  };

  try {
    const fullPath = resolveRulesStoragePath(rules);
    result.resolvedRepositoryPath = resolveRulesStorageRoot(rules);
    result.resolvedPath = fullPath;
    result.fileExists = existsSync(fullPath);
    if (!result.fileExists) {
      result.message = `Rules file does not exist: ${rules.rulesFilePath}`;
      return result;
    }

    const rulesDocument = JSON.parse(await readFile(fullPath, 'utf8'));
    result.schemaVersion = rulesDocument.schemaVersion ?? '';
    result.rulesVersion = rulesDocument.rulesVersion ?? '';
    result.name = rulesDocument.name ?? '';
    if (rules.readFromGit && isBlank(rules.repositoryUrl)) {
      result.message = 'Git mode is enabled, but repository URL is empty.';
      return result;
    }

    result.ok = true;
    result.message = rules.readFromGit
      ? 'Git settings are syntactically valid. The operator still publishes rules to git outside monitoring-ui-api.'
      : 'Disk rules file is available.';
    return result;
  } catch (error) {
    result.message = error instanceof Error ? error.message : String(error);
    return result;
  }
}

async function loadGitRulesCopy(payload = {}) {
  const rules = normalizeRulesSettingsPayload(payload.rules ?? payload);
  const status = await checkGitSettings({ rules });
  if (!status.fileExists) {
    return {
      ...status,
      content: null
    };
  }

  const content = JSON.parse(await readFile(status.resolvedPath, 'utf8'));
  return {
    ...status,
    content
  };
}

async function exportGitRulesCopy(payload = {}) {
  const rules = normalizeRulesSettingsPayload(payload.rules ?? payload);
  const content = payload.content ?? payload.rulesDocument ?? null;
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw httpError(400, 'rules_content_required', 'Rules content is required for git export.');
  }

  const rulesPath = resolveRulesStoragePath(rules);
  await mkdir(dirname(rulesPath), { recursive: true });
  await writeFile(rulesPath, `${JSON.stringify(content, null, 2)}\n`, 'utf8');

  const webhooksPath = webhookArtifactPathForRulesPath(rulesPath);
  const webhooks = redactWebhookSecrets(payload.webhooks ?? {
    generatedAt: new Date().toISOString(),
    note: 'Webhook artifact was not supplied by the UI.'
  });
  await writeFile(webhooksPath, `${JSON.stringify(webhooks, null, 2)}\n`, 'utf8');

  return {
    ...(await checkGitSettings({ rules })),
    written: {
      rulesPath,
      webhooksPath
    },
    note: 'Files were written to the configured local copy. Commit and push are intentionally not performed by monitoring-ui-api.'
  };
}

function normalizeRuntimeSettingsPayload(payload = {}) {
  const cmdbuild = payload.cmdbuild ?? {};
  const zabbix = payload.zabbix ?? {};
  const auditStorage = payload.auditStorage ?? {};
  const currentMaxTraversalDepth = cmdbuildTraversalMaxDepth(config.Cmdbuild?.Catalog?.MaxTraversalDepth);
  const currentCatalogSyncTimeout = cmdbuildCatalogSyncTimeoutSeconds(config.Cmdbuild?.Catalog?.SyncTimeoutSeconds);
  const result = {
    cmdbuild: {
      baseUrl: cmdbuild.baseUrl ?? config.Cmdbuild?.BaseUrl ?? '',
      webhookTargetUrl: cmdbuild.webhookTargetUrl ?? config.Cmdbuild?.Webhooks?.TargetUrl ?? '',
      maxTraversalDepth: cmdbuildTraversalMaxDepth(cmdbuild.maxTraversalDepth ?? currentMaxTraversalDepth),
      catalogSyncTimeoutSeconds: cmdbuildCatalogSyncTimeoutSeconds(
        cmdbuild.catalogSyncTimeoutSeconds ?? currentCatalogSyncTimeout)
    },
    zabbix: {
      apiEndpoint: zabbix.apiEndpoint ?? '',
      apiToken: zabbix.apiToken ?? zabbix.serviceAccount?.apiToken ?? '',
      allowDynamicTagsFromCmdbLeaf: booleanSettingOrDefault(
        zabbix,
        'allowDynamicTagsFromCmdbLeaf',
        Boolean(config.Zabbix.AllowDynamicTagsFromCmdbLeaf)),
      allowDynamicHostGroupsFromCmdbLeaf: booleanSettingOrDefault(
        zabbix,
        'allowDynamicHostGroupsFromCmdbLeaf',
        Boolean(config.Zabbix.AllowDynamicHostGroupsFromCmdbLeaf))
    },
    auditStorage: normalizeAuditStorageSettingsPayload(auditStorage, config.AuditStorage ?? {}),
    eventBrowser: {
      enabled: Boolean(payload.eventBrowser?.enabled),
      bootstrapServers: payload.eventBrowser?.bootstrapServers ?? '',
      clientId: payload.eventBrowser?.clientId ?? 'monitoring-ui-api-events',
      securityProtocol: payload.eventBrowser?.securityProtocol ?? 'Plaintext',
      saslMechanism: payload.eventBrowser?.saslMechanism ?? '',
      username: payload.eventBrowser?.username ?? '',
      password: payload.eventBrowser?.password ?? '',
      sslRejectUnauthorized: payload.eventBrowser?.sslRejectUnauthorized !== false,
      maxMessages: clampInt(payload.eventBrowser?.maxMessages, config.EventBrowser?.MaxMessages ?? 50, 1, 500),
      readTimeoutMs: clampInt(payload.eventBrowser?.readTimeoutMs, config.EventBrowser?.ReadTimeoutMs ?? 2500, 500, 30000),
      topics: normalizeEventTopics(payload.eventBrowser?.topics)
    }
  };
  if (payload.rules !== undefined) {
    result.rules = normalizeRulesSettingsPayload(payload.rules);
  }
  return result;
}

function normalizeAuditStorageSettingsPayload(auditStorage = {}, current = {}) {
  const provider = normalizeAuditStorageProvider(
    auditStorage.provider ?? auditStorage.Provider ?? current.Provider ?? current.provider ?? 'sqlite');
  return {
    provider,
    connectionString: auditStorage.connectionString
      ?? auditStorage.ConnectionString
      ?? current.ConnectionString
      ?? current.connectionString
      ?? '',
    schema: provider === 'sqlite'
      ? ''
      : String(auditStorage.schema ?? auditStorage.Schema ?? current.Schema ?? current.schema ?? 'public').trim(),
    autoMigrate: booleanSettingOrDefault(
      auditStorage,
      'autoMigrate',
      current.AutoMigrate ?? current.autoMigrate ?? false),
    commandTimeoutSeconds: clampInt(
      auditStorage.commandTimeoutSeconds ?? auditStorage.CommandTimeoutSeconds,
      current.CommandTimeoutSeconds ?? current.commandTimeoutSeconds ?? 30,
      1,
      300)
  };
}

function normalizeAuditStorageProvider(value) {
  const normalized = String(value ?? 'sqlite').trim().toLowerCase();
  if (['postgres', 'postgresql', 'pgsql'].includes(normalized)) {
    return 'postgresql';
  }

  return 'sqlite';
}

function normalizeRulesSettingsPayload(rules = {}) {
  return {
    rulesFilePath: stringOrDefault(rules.rulesFilePath, config.Rules?.RulesFilePath ?? 'rules/cmdbuild-to-zabbix-host-create.json'),
    readFromGit: Boolean(rules.readFromGit),
    repositoryUrl: rules.repositoryUrl ?? '',
    repositoryPath: stringOrDefault(rules.repositoryPath, config.Rules?.RepositoryPath ?? '')
  };
}

function activeRulesSettings() {
  const rules = config.Rules ?? {};
  return {
    baseDirectory: stringOrDefault(rules.ActiveBaseDirectory, '../..'),
    filePath: stringOrDefault(rules.ActiveFilePath, 'rules/cmdbuild-to-zabbix-host-create.json'),
    writeEnabled: Boolean(rules.ActiveWriteEnabled)
  };
}

function resolveActiveRulesPath(settings = activeRulesSettings()) {
  const root = resolve(serviceRoot, settings.baseDirectory);
  const fullPath = resolve(root, settings.filePath);
  if (!isPathInside(root, fullPath)) {
    throw httpError(400, 'invalid_active_rules_path', 'Active rules file path escapes configured storage root.');
  }

  return fullPath;
}

function resolveRulesStorageRoot(rules) {
  if (!rules.readFromGit || isBlank(rules.repositoryPath)) {
    return repositoryRoot;
  }

  return resolveRepoPath(rules.repositoryPath);
}

function resolveRulesStoragePath(rules) {
  const root = resolveRulesStorageRoot(rules);
  const fullPath = resolve(root, rules.rulesFilePath);
  if (!isPathInside(root, fullPath)) {
    throw httpError(400, 'invalid_rules_path', 'Rules file path escapes configured storage root.');
  }

  return fullPath;
}

function webhookArtifactPathForRulesPath(rulesPath) {
  const extension = extname(rulesPath) || '.json';
  return join(dirname(rulesPath), `${basename(rulesPath, extension)}.webhooks.json`);
}

function redactWebhookSecrets(value) {
  if (Array.isArray(value)) {
    return value.map(redactWebhookSecrets);
  }
  if (!value || typeof value !== 'object') {
    return redactSecretString(value);
  }

  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    isSecretKey(key) ? 'XXXXX' : redactWebhookSecrets(nested)
  ]));
}

function redactSecretString(value) {
  if (typeof value !== 'string') {
    return value;
  }

  return value
    .replace(/Bearer\s+[-._~+/=A-Za-z0-9]+/gi, 'Bearer XXXXX')
    .replace(/Basic\s+[+/=A-Za-z0-9]+/gi, 'Basic XXXXX')
    .replace(/((?:password|token|secret|api[_-]?key)=)[^&\s]+/gi, '$1XXXXX');
}

function isSecretKey(key) {
  const normalized = normalizeToken(key);
  return normalized.includes('authorization')
    || normalized.includes('token')
    || normalized.includes('password')
    || normalized.includes('secret')
    || normalized.includes('apikey')
    || normalized.includes('privatekey')
    || normalized.includes('connectionstring')
    || normalized.includes('sessionencryptionkey');
}

function applyRuntimeSettings(target, persisted = {}) {
  if (persisted.cmdbuild) {
    target.Cmdbuild ??= {};
    target.Cmdbuild.Catalog ??= {};
    target.Cmdbuild.Webhooks ??= {};
    target.Cmdbuild.BaseUrl = normalizeCmdbuildRestV4BaseUrl(persisted.cmdbuild.baseUrl ?? target.Cmdbuild.BaseUrl);
    target.Cmdbuild.Webhooks.TargetUrl = persisted.cmdbuild.webhookTargetUrl ?? target.Cmdbuild.Webhooks.TargetUrl ?? '';
    target.Cmdbuild.ApiVersion = 'v4';
    target.Cmdbuild.Catalog.MaxTraversalDepth = cmdbuildTraversalMaxDepth(
      persisted.cmdbuild.maxTraversalDepth ?? target.Cmdbuild.Catalog.MaxTraversalDepth);
    target.Cmdbuild.Catalog.SyncTimeoutSeconds = cmdbuildCatalogSyncTimeoutSeconds(
      persisted.cmdbuild.catalogSyncTimeoutSeconds ?? target.Cmdbuild.Catalog.SyncTimeoutSeconds);
    delete target.Cmdbuild.UseIdp;
    delete target.Cmdbuild.ServiceAccount;
  }

  if (persisted.zabbix) {
    target.Zabbix.ApiEndpoint = persisted.zabbix.apiEndpoint ?? target.Zabbix.ApiEndpoint;
    target.Zabbix.ApiToken = persisted.zabbix.apiToken
      ?? persisted.zabbix.serviceAccount?.apiToken
      ?? target.Zabbix.ApiToken
      ?? target.Zabbix.ServiceAccount?.ApiToken
      ?? '';
    target.Zabbix.AllowDynamicTagsFromCmdbLeaf = booleanSettingOrDefault(
      persisted.zabbix,
      'allowDynamicTagsFromCmdbLeaf',
      target.Zabbix.AllowDynamicTagsFromCmdbLeaf);
    target.Zabbix.AllowDynamicHostGroupsFromCmdbLeaf = booleanSettingOrDefault(
      persisted.zabbix,
      'allowDynamicHostGroupsFromCmdbLeaf',
      target.Zabbix.AllowDynamicHostGroupsFromCmdbLeaf);
    delete target.Zabbix.UseIdp;
    delete target.Zabbix.ServiceAccount;
  }

  if (persisted.rules) {
    target.Rules ??= {};
    target.Rules.RulesFilePath = stringOrDefault(
      persisted.rules.rulesFilePath,
      target.Rules.RulesFilePath ?? 'rules/cmdbuild-to-zabbix-host-create.json');
    target.Rules.ReadFromGit = Boolean(persisted.rules.readFromGit);
    target.Rules.RepositoryUrl = persisted.rules.repositoryUrl ?? target.Rules.RepositoryUrl ?? '';
    target.Rules.RepositoryPath = persisted.rules.repositoryPath ?? target.Rules.RepositoryPath ?? '';
  }

  if (persisted.auditStorage) {
    const auditStorage = normalizeAuditStorageSettingsPayload(persisted.auditStorage, target.AuditStorage ?? {});
    target.AuditStorage = {
      ...(target.AuditStorage ?? {}),
      Provider: auditStorage.provider,
      ConnectionString: auditStorage.connectionString,
      Schema: auditStorage.schema,
      AutoMigrate: auditStorage.autoMigrate,
      CommandTimeoutSeconds: auditStorage.commandTimeoutSeconds
    };
  }

  if (persisted.eventBrowser) {
    const eventBrowser = persisted.eventBrowser;
    target.EventBrowser = {
      ...(target.EventBrowser ?? {}),
      Enabled: Boolean(eventBrowser.enabled),
      BootstrapServers: eventBrowser.bootstrapServers ?? target.EventBrowser?.BootstrapServers ?? '',
      ClientId: eventBrowser.clientId ?? target.EventBrowser?.ClientId ?? '',
      SecurityProtocol: eventBrowser.securityProtocol ?? target.EventBrowser?.SecurityProtocol ?? 'Plaintext',
      SaslMechanism: eventBrowser.saslMechanism ?? target.EventBrowser?.SaslMechanism ?? '',
      Username: eventBrowser.username ?? target.EventBrowser?.Username ?? '',
      Password: eventBrowser.password ?? target.EventBrowser?.Password ?? '',
      SslRejectUnauthorized: eventBrowser.sslRejectUnauthorized !== false,
      MaxMessages: clampInt(eventBrowser.maxMessages, target.EventBrowser?.MaxMessages ?? 50, 1, 500),
      ReadTimeoutMs: clampInt(eventBrowser.readTimeoutMs, target.EventBrowser?.ReadTimeoutMs ?? 2500, 500, 30000),
      Topics: normalizeEventTopics(eventBrowser.topics).map(topic => ({
        Name: topic.name,
        Service: topic.service,
        Direction: topic.direction,
        Description: topic.description
      }))
    };
  }
}

async function readPersistedUiSettings() {
  const settingsPath = resolveUiSettingsFile(config);
  if (!existsSync(settingsPath)) {
    return {};
  }

  return JSON.parse(await readFile(settingsPath, 'utf8'));
}

async function writePersistedUiSettings(settings) {
  const settingsPath = resolveUiSettingsFile(config);
  const settingsDirectory = dirname(settingsPath);
  const temporaryPath = join(settingsDirectory, `.${basename(settingsPath)}.${randomUUID()}.tmp`);
  await mkdir(settingsDirectory, { recursive: true });

  try {
    const temporaryFile = await open(temporaryPath, 'w', 0o600);
    try {
      await temporaryFile.writeFile(`${JSON.stringify(settings, null, 2)}\n`, 'utf8');
      await temporaryFile.sync();
    } finally {
      await temporaryFile.close();
    }
    await rename(temporaryPath, settingsPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function invalidIdentity() {
  return httpError(401, 'identity_invalid', 'Could not verify the external identity.');
}

async function verifyLdap(payload, idp) {
  const username = String(payload.username ?? '').trim();
  const password = String(payload.password ?? '');
  if (!username || !password) throw invalidIdentity();
  try {
    return await authenticateLdapUser(username, password, resolveLdapSettings(idp));
  } catch {
    throw invalidIdentity();
  }
}

function externalAccess(method, identity, idp) {
  const source = method === 'ldap' ? 'LDAP' : method === 'saml2'
    ? 'SAML: ' + idp.AttributeMapping.Groups
    : (idp.OAuth2.GroupsSource === 'idToken' ? 'ID token: ' : 'UserInfo: ') + idp.OAuth2.GroupsClaim;
  const { login, groups } = identity;
  return { source, login, groups, roles: rolesFromGroups(groups, idp.RoleMapping) };
}

function externalSession(method, identity, roles, profile) {
  if (!roles.length) {
    incrementCounter('auth_login_denied');
    logger.warn('No role mapped for external login', { provider: method, groupCount: identity.groups.length });
    throw httpError(403, 'role_not_mapped', 'No group is mapped to an application role.');
  }
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(), authMethod: method, authRevision: authRevision(), identity, roles,
    createdAt: now, lastSeenAt: now, csrfToken: newCsrfToken(),
    cmdbuild: buildLocalCmdbuildSessionCredentials(),
    zabbix: buildLocalZabbixSessionCredentials()
  };
  if (profile) {
    const { issuer, nameID, nameIDFormat, sessionIndex, nameQualifier, spNameQualifier } = profile;
    session.saml = { profile: { issuer, nameID, nameIDFormat, sessionIndex, nameQualifier, spNameQualifier } };
  }
  return session;
}

function checkLifetime(check) {
  return { expires: check.expires, expiresInSeconds: Math.max(0, Math.floor((check.expires - Date.now()) / 1000)) };
}

async function startAuthCheck(session, payload, request, response) {
  const base = authRevision();
  const { method, target, revision } = await authDraft(payload.settings);
  if (base !== authRevision() || session.authRevision !== base) throw invalidIdentity();
  const check = {
    id: randomUUID(), owner: session.id, base, revision, expires: Date.now() + oauthStateTtlMs()
  };
  if (method === 'saml2' || method === 'oauth2') {
    const { redirectUrl, cookie } = await beginFederation(method, target.Idp, request, '/', check.id);
    await authCheckStore.set(check.id, { ...check, idp: target.Idp }, oauthStateTtlMs());
    sendJson(response, 200, { checkId: check.id, ...checkLifetime(check), redirectUrl, pending: true }, { 'Set-Cookie': cookie });
    return;
  }
  let result;
  if (method === 'ldap') {
    result = externalAccess(method, await verifyLdap(payload, target.Idp), target.Idp);
  } else {
    const user = await verifyLocalCredentials(payload);
    check.localProof = localProof(user);
    result = { source: 'Local', login: user.username, groups: [], roles: [user.role] };
  }
  await completeAuthCheck(check, result);
  sendJson(response, 200, { ...result, checkId: check.id, ...checkLifetime(check) });
}

async function completeAuthCheck(check, result) {
  const ttl = check.expires - Date.now();
  if (ttl <= 0 || check.base !== authRevision()) throw invalidIdentity();
  delete check.idp;
  await authCheckStore.set(check.id, { ...check, result }, ttl);
  incrementCounter(result.roles.includes('admin') ? 'auth_check_admin' : 'auth_check_denied');
}

function buildLocalCmdbuildSessionCredentials() {
  return {
    baseUrl: config.Cmdbuild.BaseUrl ?? '',
    username: '',
    password: ''
  };
}

function buildLocalZabbixSessionCredentials() {
  return {
    apiEndpoint: config.Zabbix.ApiEndpoint ?? '',
    username: '',
    password: '',
    apiToken: config.Zabbix.ApiToken ?? config.Zabbix.apiToken ?? config.Zabbix.ServiceAccount?.ApiToken ?? config.Zabbix.ServiceAccount?.apiToken ?? ''
  };
}

function samlIdentityFromProfile(profile, idp) {
  const mapping = idp.AttributeMapping;
  const login = firstProfileValue(profile, [
    mapping.Login,
    mapping.login,
    'uid',
    'username',
    'nameID'
  ]) ?? profile.nameID;
  const email = firstProfileValue(profile, [
    mapping.Email,
    mapping.email,
    'email',
    'mail',
    'urn:oid:0.9.2342.19200300.100.1.3'
  ]);
  const displayName = firstProfileValue(profile, [
    mapping.DisplayName,
    mapping.displayName,
    'displayName',
    'cn',
    'name'
  ]) ?? login;
  const groups = mappedGroups(profile.attributes, mapping.Groups);

  return {
    login,
    email: email ?? '',
    displayName,
    groups
  };
}

function oauthIdentity(claims, settings) {
  const login = firstClaimValue(claims, [settings.loginClaim, 'preferred_username', 'upn', 'email', 'sub']);
  return {
    login,
    email: firstClaimValue(claims, [settings.emailClaim, 'email', 'mail']) ?? '',
    displayName: firstClaimValue(claims, [settings.displayNameClaim, 'name', 'displayName', 'cn']) ?? login,
    groups: mappedGroups(claims, settings.groupsClaim)
  };
}

async function exchangeOauth2Code(code, settings, verifier) {
  const tokenUrl = assertOutboundEndpoint(settings.tokenUrl, {
    name: 'OAuth2 token',
    environment,
    allowedHosts: config.Security?.OutboundAllowedHosts ?? []
  });
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code, code_verifier: verifier,
    redirect_uri: settings.redirectUri,
    client_id: settings.clientId
  });
  if (!isBlank(settings.clientSecret)) {
    body.set('client_secret', settings.clientSecret);
  }

  const response = await fetch(tokenUrl, {
    method: 'POST', redirect: 'error',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json'
    },
    body,
    signal: AbortSignal.timeout(10000)
  });
  const payload = await safeJson(response);
  if (!response.ok || !payload || payload.error) throw invalidIdentity();

  return payload;
}

async function authenticateLdapUser(username, password, settings) {
  const client = new LdapClient({
    url: `${settings.protocol}://${settings.host}:${settings.port}`,
    timeout: 10000,
    connectTimeout: 10000,
    // ldapts treats the presence of TLS options as implicit LDAPS.
    tlsOptions: settings.protocol === 'ldaps' ? { rejectUnauthorized: settings.tlsRejectUnauthorized } : undefined
  });

  try {
    const serviceBound = !isBlank(settings.bindDn) && !isBlank(settings.bindPassword);
    if (serviceBound) {
      await client.bind(settings.bindDn, settings.bindPassword);
    }

    const userEntry = serviceBound
      ? await findLdapUser(client, settings, username)
      : await bindAndFindUserWithoutServiceAccount(client, settings, username, password);
    const userDn = ldapEntryDn(userEntry) || renderTemplate(settings.userDnTemplate, { login: username });

    if (serviceBound) {
      await client.bind(userDn, password);
      await client.bind(settings.bindDn, settings.bindPassword);
    }

    const groups = await readLdapGroups(client, settings, userEntry, username, userDn);
    return {
      login: ldapFirstValue(userEntry[settings.loginAttribute]) || username,
      email: ldapFirstValue(userEntry[settings.emailAttribute]) || '',
      displayName: ldapFirstValue(userEntry[settings.displayNameAttribute]) || username,
      groups
    };
  } finally {
    try {
      await client.unbind();
    } catch {
      // ignore LDAP disconnect errors
    }
  }
}

async function bindAndFindUserWithoutServiceAccount(client, settings, username, password) {
  if (isBlank(settings.userDnTemplate)) {
    throw httpError(400, 'ldap_bind_dn_required', 'LDAP bindDn/bindPassword or userDnTemplate is required.');
  }

  const userDn = renderTemplate(settings.userDnTemplate, { login: username });
  await client.bind(userDn, password);
  return await findLdapUser(client, settings, username, userDn);
}

async function findLdapUser(client, settings, username, knownDn = '') {
  const searchBase = settings.userSearchBase || settings.baseDn;
  if (isBlank(searchBase)) {
    throw httpError(400, 'ldap_base_dn_required', 'LDAP base DN is required.');
  }

  const filter = renderTemplate(settings.userFilter, {
    login: ldapEscape(username),
    dn: ldapEscape(knownDn)
  });
  const result = await client.search(searchBase, {
    scope: 'sub',
    filter,
    attributes: [
      settings.loginAttribute,
      settings.emailAttribute,
      settings.displayNameAttribute,
      settings.groupsAttribute,
      'dn',
      'distinguishedName',
      'memberOf',
      'cn'
    ]
  });
  const user = result.searchEntries?.[0];
  if (!user || result.searchEntries.length !== 1) {
    throw httpError(401, 'ldap_user_not_found', 'LDAP user was not found.');
  }

  return user;
}

async function readLdapGroups(client, settings, userEntry, username, userDn) {
  const directGroups = providerGroups(userEntry[settings.groupsAttribute]);
  const searchBase = settings.groupSearchBase || settings.baseDn;
  if (isBlank(searchBase) || isBlank(settings.groupFilter)) {
    return directGroups;
  }

  const filter = renderTemplate(settings.groupFilter, {
    login: ldapEscape(username),
    dn: ldapEscape(userDn)
  });
  const result = await client.search(searchBase, {
    scope: 'sub',
    filter,
    attributes: [settings.groupNameAttribute, 'cn', 'distinguishedName']
  });

  const searchGroups = (result.searchEntries ?? [])
    .flatMap(entry => [
      ldapFirstValue(entry[settings.groupNameAttribute]),
      ldapFirstValue(entry.cn),
      ldapFirstValue(entry.distinguishedName),
      ldapEntryDn(entry)
    ])
    .filter(Boolean);

  return [...new Set([...directGroups, ...searchGroups])];
}

async function createSamlClient(idp = config.Idp, cacheProvider) {
  const settings = await resolveSamlSettings({ idp });
  const options = {
    callbackUrl: settings.acsUrl,
    entryPoint: settings.ssoUrl,
    issuer: settings.spEntityId,
    audience: settings.spEntityId,
    idpCert: settings.idpCerts,
    idpIssuer: settings.entityId || undefined,
    identifierFormat: settings.nameIdFormat || null,
    acceptedClockSkewMs: settings.clockSkewSeconds * 1000,
    validateInResponseTo: ValidateInResponseTo.always,
    ...(cacheProvider ? { cacheProvider } : {}),
    requestIdExpirationPeriodMs: (idp.RequestIdExpirationMinutes ?? 30) * 60 * 1000,
    wantAssertionsSigned: Boolean(settings.requireSignedAssertions),
    wantAuthnResponseSigned: Boolean(idp.RequireSignedResponses ?? idp.requireSignedResponses ?? false),
    signatureAlgorithm: idp.SignatureAlgorithm ?? idp.signatureAlgorithm ?? 'sha256',
    digestAlgorithm: idp.DigestAlgorithm ?? idp.digestAlgorithm ?? 'sha256',
    logoutUrl: settings.sloUrl || settings.ssoUrl,
    logoutCallbackUrl: settings.sloCallbackUrl || undefined,
    disableRequestedAuthnContext: Boolean(idp.DisableRequestedAuthnContext ?? idp.disableRequestedAuthnContext ?? false)
  };

  if (!isBlank(settings.authnRequestBinding)) {
    options.authnRequestBinding = settings.authnRequestBinding;
  }

  if (!isBlank(settings.spPrivateKey)) {
    options.privateKey = settings.spPrivateKey;
  }

  if (!isBlank(settings.spCertificate)) {
    options.publicCert = settings.spCertificate;
  }

  if (settings.requireEncryptedAssertions && !isBlank(settings.spPrivateKey)) {
    options.decryptionPvk = settings.spPrivateKey;
  }

  return new SAML(options);
}

async function buildSamlMetadata() {
  const settings = await resolveSamlSettings({ metadataOnly: true });
  return generateServiceProviderMetadata({
    issuer: settings.spEntityId,
    callbackUrl: settings.acsUrl,
    logoutCallbackUrl: settings.sloCallbackUrl || undefined,
    identifierFormat: settings.nameIdFormat || null,
    wantAssertionsSigned: Boolean(settings.requireSignedAssertions),
    privateKey: settings.spPrivateKey || undefined,
    publicCerts: settings.spCertificate || undefined,
    signatureAlgorithm: config.Idp.SignatureAlgorithm ?? config.Idp.signatureAlgorithm ?? 'sha256',
    digestAlgorithm: config.Idp.DigestAlgorithm ?? config.Idp.digestAlgorithm ?? 'sha256',
    signMetadata: Boolean(config.Idp.SignMetadata ?? config.Idp.signMetadata ?? false)
  });
}

async function resolveSamlSettings(options = {}) {
  const idp = options.idp ?? config.Idp;
  const metadataUrl = configValue(idp, 'MetadataUrl');
  const metadata = !isBlank(metadataUrl) ? await readIdpMetadata(metadataUrl) : {};
  const idpCertText = await readConfiguredPem(
    configValue(idp, 'IdpX509Certificate'),
    configValue(idp, 'IdpX509CertificatePath')
  );
  const spCertificate = await readConfiguredPem(
    configValue(idp, 'SpCertificate'),
    configValue(idp, 'SpCertificatePath')
  );
  const spPrivateKey = await readConfiguredPem(
    configValue(idp, 'SpPrivateKey'),
    configValue(idp, 'SpPrivateKeyPath')
  );
  const settings = {
    entityId: configValue(idp, 'EntityId') || metadata.entityId || '',
    ssoUrl: configValue(idp, 'SsoUrl') || metadata.ssoUrl || '',
    sloUrl: configValue(idp, 'SloUrl') || metadata.sloUrl || '',
    spEntityId: configValue(idp, 'SpEntityId') || 'cmdb2monitoring-monitoring-ui',
    acsUrl: configValue(idp, 'AcsUrl') || 'http://localhost:5090/auth/saml2/acs',
    sloCallbackUrl: configValue(idp, 'SloCallbackUrl') || 'http://localhost:5090/auth/saml2/logout',
    nameIdFormat: configValue(idp, 'NameIdFormat') || 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    requireSignedAssertions: Boolean(idp.RequireSignedAssertions ?? idp.requireSignedAssertions ?? true),
    requireEncryptedAssertions: Boolean(idp.RequireEncryptedAssertions ?? idp.requireEncryptedAssertions ?? false),
    clockSkewSeconds: Number(idp.ClockSkewSeconds ?? idp.clockSkewSeconds ?? 120),
    authnRequestBinding: configValue(idp, 'AuthnRequestBinding'),
    idpCerts: normalizePemList(idpCertText || metadata.signingCertificates || []),
    spCertificate: normalizePem(spCertificate, 'CERTIFICATE'),
    spPrivateKey: normalizePem(spPrivateKey, 'PRIVATE KEY')
  };

  if (isBlank(settings.spEntityId)) {
    throw httpError(500, 'saml_config_invalid', 'SAML SP entity id is not configured.');
  }

  if (isBlank(settings.acsUrl)) {
    throw httpError(500, 'saml_config_invalid', 'SAML ACS URL is not configured.');
  }

  if (!options.metadataOnly) {
    for (const url of [settings.ssoUrl, settings.sloUrl]) {
      assertOutboundEndpoint(url, { name: 'SAML', environment, allowedHosts: config.Security?.OutboundAllowedHosts ?? [] });
    }
    if (isBlank(settings.ssoUrl)) {
      throw httpError(500, 'saml_config_invalid', 'SAML IdP SSO URL is not configured.');
    }

    if (settings.idpCerts.length === 0) {
      throw httpError(500, 'saml_config_invalid', 'SAML IdP signing certificate is not configured.');
    }
  }

  return settings;
}

async function readIdpMetadata(metadataUrl) {
  const endpoint = assertOutboundEndpoint(metadataUrl, {
    name: 'SAML metadata',
    environment,
    allowedHosts: config.Security?.OutboundAllowedHosts ?? []
  });
  const now = Date.now();
  const ttlMs = Number(config.Idp.MetadataCacheTtlSeconds ?? config.Idp.metadataCacheTtlSeconds ?? 300) * 1000;
  if (samlMetadataCache?.url === endpoint && now - samlMetadataCache.loadedAt < ttlMs) {
    return samlMetadataCache.value;
  }

  const response = await fetch(endpoint, {
    redirect: 'error',
    headers: { accept: 'application/samlmetadata+xml, application/xml, text/xml' },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) {
    throw httpError(502, 'saml_metadata_error', `IdP metadata returned HTTP ${response.status}.`);
  }

  const value = await extractIdpMetadata(await response.text());
  samlMetadataCache = {
    url: endpoint,
    loadedAt: now,
    value
  };
  return value;
}

async function extractIdpMetadata(xml) {
  const parsed = await parseStringPromise(xml, {
    explicitArray: false,
    trim: true
  });
  const entityDescriptor = findXmlNode(parsed, 'EntityDescriptor');
  const idpDescriptor = findXmlNode(entityDescriptor, 'IDPSSODescriptor');
  const ssoServices = xmlChildren(idpDescriptor, 'SingleSignOnService');
  const sloServices = xmlChildren(idpDescriptor, 'SingleLogoutService');
  const keyDescriptors = xmlChildren(idpDescriptor, 'KeyDescriptor');
  const signingCertificates = [];

  for (const keyDescriptor of keyDescriptors) {
    const use = xmlAttributes(keyDescriptor).use ?? 'signing';
    if (use !== 'signing') {
      continue;
    }

    const certificate = xmlText(findXmlNode(keyDescriptor, 'X509Certificate'));
    if (!isBlank(certificate)) {
      signingCertificates.push(certificate);
    }
  }

  return {
    entityId: xmlAttributes(entityDescriptor).entityID ?? '',
    ssoUrl: preferredSamlBindingLocation(ssoServices),
    sloUrl: preferredSamlBindingLocation(sloServices),
    signingCertificates
  };
}

function publicIdpSettings() {
  const oauth2 = normalizeOauth2SettingsPayload(config.Idp.OAuth2 ?? config.Idp.oauth2 ?? {});
  const ldap = normalizeLdapSettingsPayload(config.Idp.Ldap ?? config.Idp.ldap ?? {});
  return {
    provider: idpProvider(),
    enabled: isIdpEnabled(),
    metadataUrl: configValue(config.Idp, 'MetadataUrl'),
    entityId: configValue(config.Idp, 'EntityId'),
    ssoUrl: configValue(config.Idp, 'SsoUrl'),
    sloUrl: configValue(config.Idp, 'SloUrl'),
    spEntityId: configValue(config.Idp, 'SpEntityId'),
    acsUrl: configValue(config.Idp, 'AcsUrl'),
    sloCallbackUrl: configValue(config.Idp, 'SloCallbackUrl'),
    metadataRoute: '/auth/saml2/metadata',
    loginRoute: idpLoginRoute(),
    logoutRoute: '/auth/saml2/logout',
    nameIdFormat: configValue(config.Idp, 'NameIdFormat'),
    authnRequestBinding: configValue(config.Idp, 'AuthnRequestBinding'),
    requireSignedAssertions: Boolean(config.Idp.RequireSignedAssertions ?? config.Idp.requireSignedAssertions),
    requireSignedResponses: Boolean(config.Idp.RequireSignedResponses ?? config.Idp.requireSignedResponses ?? false),
    requireEncryptedAssertions: Boolean(config.Idp.RequireEncryptedAssertions ?? config.Idp.requireEncryptedAssertions),
    clockSkewSeconds: Number(config.Idp.ClockSkewSeconds ?? config.Idp.clockSkewSeconds ?? 120),
    attributeMapping: config.Idp.AttributeMapping || config.Idp.attributeMapping || {},
    roleMapping: normalizeRoleMappingPayload(config.Idp.RoleMapping || config.Idp.roleMapping || {}),
    oauth2: {
      ...oauth2,
      clientSecret: ''
    },
    ldap: {
      ...ldap,
      bindPassword: ''
    },
    secretsConfigured: {
      idpX509Certificate: !isBlank(configValue(config.Idp, 'IdpX509Certificate') || configValue(config.Idp, 'IdpX509CertificatePath')),
      spCertificate: !isBlank(configValue(config.Idp, 'SpCertificate') || configValue(config.Idp, 'SpCertificatePath')),
      spPrivateKey: !isBlank(configValue(config.Idp, 'SpPrivateKey') || configValue(config.Idp, 'SpPrivateKeyPath')),
      oauth2ClientSecret: !isBlank(oauth2.clientSecret),
      ldapBindPassword: !isBlank(ldap.bindPassword)
    }
  };
}

function publicRoles() {
  return Object.values(roles).map(role => ({
    key: role.key,
    label: role.label,
    views: role.views
  }));
}

function publicUsersFilePath() {
  return relative(serviceRoot, resolveUsersFile(config)) || basename(resolveUsersFile(config));
}

function publicStoredUser(user) {
  const role = roles[normalizeRoleKey(user.role)] ?? roles.viewer;
  return {
    username: user.username,
    displayName: user.displayName,
    role: role.key,
    roleLabel: role.label,
    mustChangePassword: Boolean(user.mustChangePassword),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt
  };
}

function normalizeRoleKey(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (roles[normalized]) {
    return normalized;
  }

  for (const role of Object.values(roles)) {
    if (role.legacy.includes(normalized)) {
      return role.key;
    }
  }

  return 'viewer';
}

function publicRuntimeSettings() {
  const eventBrowser = config.EventBrowser ?? {};
  const rules = config.Rules ?? {};
  const auditStorage = normalizeAuditStorageSettingsPayload(config.AuditStorage ?? {}, config.AuditStorage ?? {});
  auditStorage.connectionString = secretDisplayValue('AuditStorage.ConnectionString', auditStorage.connectionString);

  return {
    filePath: config.UiSettings?.FilePath ?? 'state/ui-settings.json',
    usersFilePath: publicUsersFilePath(),
    cmdbuild: {
      baseUrl: config.Cmdbuild.BaseUrl ?? '',
      webhookTargetUrl: config.Cmdbuild?.Webhooks?.TargetUrl ?? '',
      maxTraversalDepth: cmdbuildTraversalMaxDepth(config.Cmdbuild?.Catalog?.MaxTraversalDepth),
      catalogSyncTimeoutSeconds: cmdbuildCatalogSyncTimeoutSeconds(config.Cmdbuild?.Catalog?.SyncTimeoutSeconds)
    },
    zabbix: {
      apiEndpoint: config.Zabbix.ApiEndpoint ?? '',
      apiToken: secretDisplayValue(
        ['Zabbix.ApiToken', 'Zabbix.ServiceAccount.ApiToken'],
        currentZabbixApiToken(null)),
      allowDynamicTagsFromCmdbLeaf: Boolean(config.Zabbix.AllowDynamicTagsFromCmdbLeaf),
      allowDynamicHostGroupsFromCmdbLeaf: Boolean(config.Zabbix.AllowDynamicHostGroupsFromCmdbLeaf)
    },
    rules: {
      rulesFilePath: rules.RulesFilePath ?? 'rules/cmdbuild-to-zabbix-host-create.json',
      readFromGit: Boolean(rules.ReadFromGit),
      repositoryUrl: rules.RepositoryUrl ?? ''
    },
    auditStorage,
    eventBrowser: {
      enabled: Boolean(eventBrowser.Enabled),
      bootstrapServers: eventBrowser.BootstrapServers ?? '',
      clientId: eventBrowser.ClientId ?? '',
      securityProtocol: eventBrowser.SecurityProtocol ?? 'Plaintext',
      saslMechanism: eventBrowser.SaslMechanism ?? '',
      username: eventBrowser.Username ?? '',
      password: secretDisplayValue('EventBrowser.Password', eventBrowser.Password ?? ''),
      sslRejectUnauthorized: eventBrowser.SslRejectUnauthorized !== false,
      maxMessages: eventBrowser.MaxMessages ?? 50,
      readTimeoutMs: eventBrowser.ReadTimeoutMs ?? 2500,
      topics: publicEventTopics(),
      topicsManagedByDeployment: hasDeploymentEventTopicsOverride()
    }
  };
}

function secretDisplayValue(path, fallback) {
  const paths = Array.isArray(path) ? path : [path];
  for (const item of paths) {
    if (resolvedSecretReferences.has(item)) {
      return resolvedSecretReferences.get(item);
    }
  }

  return fallback ?? '';
}

function clearResolvedSecretReferences(paths) {
  for (const path of paths) {
    resolvedSecretReferences.delete(path);
  }
}

function publicRuntimeCapabilities() {
  return {
    cmdbuild: {
      webhookTargetUrl: config.Cmdbuild?.Webhooks?.TargetUrl ?? ''
    },
    zabbix: {
      allowDynamicTagsFromCmdbLeaf: Boolean(config.Zabbix.AllowDynamicTagsFromCmdbLeaf),
      allowDynamicHostGroupsFromCmdbLeaf: Boolean(config.Zabbix.AllowDynamicHostGroupsFromCmdbLeaf)
    }
  };
}

function publicEventTopics() {
  return normalizeEventTopics(config.EventBrowser?.Topics);
}

function normalizeEventTopics(topics) {
  return (Array.isArray(topics) ? topics : [])
    .map(topic => {
      if (typeof topic === 'string') {
        return {
          name: topic,
          service: '',
          direction: '',
          description: ''
        };
      }

      return {
        name: topic?.Name ?? topic?.name ?? '',
        service: topic?.Service ?? topic?.service ?? '',
        direction: topic?.Direction ?? topic?.direction ?? '',
        description: topic?.Description ?? topic?.description ?? ''
      };
    })
    .filter(topic => !isBlank(topic.name));
}

function buildDryRunModel(rules, source, route, profile = {}) {
  const firstInterface = selectProfileInterfaces(rules, profile, source)[0] ?? { ip: '', dns: '' };
  const model = quickAuditTemplateModel(rules, source, source.hostProfile, firstInterface);
  const { host, visibleName } = profileHostNames(rules, source, profile, model);
  model.Host = host;
  model.VisibleName = visibleName;
  const binding = !isBlank(profile.zabbixHostIdField) ? readSourceField(source, profile.zabbixHostIdField)
    : auditHostProfileIsMain(profile, -1) ? source.zabbixHostId : null;
  const fallbackForMethod = route?.requiresZabbixHostId && isBlank(binding) ? route.method : null;
  // Dry-run never reads live bindings or queries Zabbix.
  const validNames = /^[a-zA-Z0-9_. -]{1,128}$/.test(host) && !isBlank(host)
    && !isBlank(visibleName) && visibleName.length <= 128 && !/\p{Cc}/u.test(visibleName);
  const invalidHostName = route?.method === 'host.create' && !validNames;
  const possibleMethods = route && route.publish !== false && !invalidHostName ? [route.method] : [];
  if (fallbackForMethod === 'host.update' && validNames && possibleMethods.length) possibleMethods.push('host.create');
  const hostStatus = selectedOutputs(rules, source, 'hostStatuses', 'hostStatusSelectionRules')[0]
    ?? rules.defaults?.hostStatus;
  const proxy = selectedOutputs(rules, source, 'proxies', 'proxySelectionRules')[0] ?? rules.defaults?.proxy ?? null;
  const proxyGroup = selectedOutputs(rules, source, 'proxyGroups', 'proxyGroupSelectionRules')[0] ?? rules.defaults?.proxyGroup ?? null;
  const tlsPsk = selectedOutputs(rules, source, 'tlsPskModes', 'tlsPskSelectionRules')[0]
    ?? rules.defaults?.tlsPsk;

  return {
    host,
    visibleName: model.VisibleName,
    method: fallbackForMethod ? route.fallbackMethod : route?.method,
    fallbackForMethod,
    status: hostStatus?.status ?? rules.defaults?.host?.status ?? 0,
    invalidHostName,
    possibleMethods,
    proxy,
    proxyGroup,
    tlsPsk,
    groups: selectLookupItems(rules, source, 'hostGroups', 'groupSelectionRules', model),
    templates: dryRunTemplates(rules, source, model),
    interface: model.Interface,
    tags: selectTags(rules, source, model),
    macros: selectRenderedItems(rules, source, 'hostMacros', 'hostMacroSelectionRules', model, 'macro'),
    inventory: selectRenderedItems(rules, source, 'inventoryFields', 'inventorySelectionRules', model, 'field'),
    maintenances: selectLookupItems(rules, source, 'maintenances', 'maintenanceSelectionRules', model),
    valueMaps: selectLookupItems(rules, source, 'valueMaps', 'valueMapSelectionRules', model),
    requestId: buildRequestId(source.entityId || source.id || host)
  };
}

function normalizeRenderedHostName(rules, value, source) {
  const settings = rules.normalization?.hostName;
  for (const replacement of settings?.regexReplacements ?? []) {
    if (isBlank(replacement.pattern)) continue;
    value = value.replace(new RegExp(replacement.pattern, 'g'), replacement.replacement ?? '');
  }
  if (settings?.lowercase) value = value.toLowerCase();
  return isBlank(value) ? `cmdb-${source.entityId || source.id}` : value;
}

function selectedOutputs(rules, source, key, collection, model = {}) {
  return selectMatchingRules(rules, source.hostProfile, key, rules[collection] ?? [],
    rule => auditRuleMatches(rule, source, false), {
      collection,
      outputs: true,
      render: template => renderSimple(template, model),
      read: field => readSourceField(source, field)
    });
}

function dryRunTemplates(rules, source, model) {
  const templates = selectLookupItems(rules, source, 'templates', 'templateSelectionRules', model);
  if (equalsIgnoreCase(source.eventType, 'delete') || !rules.templateConflictRules?.length) return templates;
  const id = item => String(item.templateid ?? item.templateId).toLowerCase();
  const selected = new Set(templates.map(id));
  const removed = new Set();
  for (const rule of rules.templateConflictRules) {
    if (rule.whenTemplateIds?.some(value => selected.has(String(value).toLowerCase()))) {
      for (const value of rule.removeTemplateIds ?? []) removed.add(String(value).toLowerCase());
    }
  }
  return templates.filter(item => !removed.has(id(item)));
}

function selectLookupItems(rules, source, key, collection, model) {
  const items = selectedOutputs(rules, source, key, collection, model);

  const unique = new Map();
  for (const item of items) {
    unique.set(
      item.groupid
        || item.templateid
        || item.templateId
        || item.proxyid
        || item.proxy_groupid
        || item.maintenanceid
        || item.valuemapid
        || item.macro
        || item.field
        || item.name,
      item);
  }

  return [...unique.values()];
}

function selectRenderedItems(rules, source, propertyName, collection, model, keyName) {
  const defaults = rules.defaults?.[propertyName] ?? [];
  const selected = selectedOutputs(rules, source, propertyName, collection, model);
  const items = [...defaults, ...selected].map(item => ({
    ...item,
    value: item.value || renderSimple(item.valueTemplate, model)
  }));
  const unique = new Map();
  for (const item of items) {
    const key = item[keyName] || item.name || item.macro;
    if (key) {
      unique.set(key, item);
    }
  }

  return [...unique.values()];
}

function selectInterfaceSettings(rules, source) {
  return selectedOutputs(rules, source, 'interfaceProfiles', 'interfaceProfileSelectionRules')[0]
    ?? selectedOutputs(rules, source, 'interfaceProfiles', 'interfaceSelectionRules')[0]
    ?? rules.defaults?.agentInterface;
}

function selectInterfaceAddress(rules, source) {
  const rulesList = (rules.interfaceAddressRules ?? []).filter(rule => rule.enabled !== false);
  if (rulesList.length === 0) {
    if (!isBlank(readSourceField(source, 'ipAddress'))) {
      return { mode: 'ip', value: readSourceField(source, 'ipAddress') };
    }

    if (!isBlank(readSourceField(source, 'dnsName'))) {
      return { mode: 'dns', value: readSourceField(source, 'dnsName') };
    }

    return null;
  }

  for (const rule of rulesList.sort((left, right) => (left.priority ?? 1000) - (right.priority ?? 1000))) {
    if (!matchesCondition(rule.when, source)) continue;
    const valueField = rule.valueField || rule.mode;
    const value = readSourceField(source, valueField);
    if (!isBlank(value)) {
      return { mode: rule.mode || (canonicalSourceField(valueField) === 'dnsName' ? 'dns' : 'ip'), value };
    }
  }
  return null;
}

function applyInterfaceAddress(profile = {}, address, source) {
  const useDns = equalsIgnoreCase(address?.mode, 'dns');
  return {
    ...profile,
    useip: address ? (useDns ? 0 : 1) : profile.useip,
    ip: useDns ? '' : address?.value ?? readSourceField(source, 'ipAddress') ?? '',
    dns: useDns ? address?.value ?? readSourceField(source, 'dnsName') ?? profile.dns ?? '' : profile.dns ?? ''
  };
}

function selectTags(rules, source, model) {
  const selected = selectedOutputs(rules, source, 'tags', 'tagSelectionRules', model);
  const unique = new Map();
  for (const item of [...(rules.defaults?.tags ?? []), ...selected]) {
    if (isBlank(item.tag)) continue;
    const value = isBlank(item.value) ? renderSimple(item.valueTemplate, model) : item.value;
    const key = item.allowMultipleValues ? item.tag + '\u001f' + value : item.tag;
    unique.set(key.toLowerCase(), { tag: item.tag, value });
  }
  return [...unique.values()];
}

function matchesCondition(condition = {}, source) {
  return matchesConditionExpression(condition, field => readSourceField(source, field));
}

function normalizeSourcePayload(payload, rules = null) {
  const data = payload.payload ?? payload;
  const normalized = {
    ...data,
    source: data.source ?? payload.source ?? 'cmdbuild',
    eventType: data.eventType ?? payload.eventType ?? 'create',
    entityType: data.entityType ?? payload.entityType ?? data.className,
    entityId: data.id ?? payload.entityId ?? payload.id,
    id: data.id ?? payload.id,
    code: data.code ?? payload.code,
    className: data.className ?? payload.className ?? payload.entityType,
    ip_address: data.ip_address ?? data.ipAddress ?? payload.ip_address ?? payload.ipAddress,
    ipAddress: data.ipAddress ?? data.ip_address ?? payload.ipAddress ?? payload.ip_address,
    dns_name: data.dns_name ?? data.dnsName ?? data.fqdn ?? data.host_dns ?? data.hostname
      ?? payload.dns_name ?? payload.dnsName ?? payload.fqdn ?? payload.host_dns ?? payload.hostname,
    dnsName: data.dnsName ?? data.dns_name ?? data.fqdn ?? data.host_dns ?? data.hostname
      ?? payload.dnsName ?? payload.dns_name ?? payload.fqdn ?? payload.host_dns ?? payload.hostname,
    description: data.description ?? payload.description,
    os: data.os ?? data.OS ?? payload.os ?? payload.OS,
    zabbixTag: data.zabbixTag ?? payload.zabbixTag,
    zabbixHostId: data.zabbix_hostid ?? data.zabbixHostId ?? payload.zabbix_hostid ?? payload.zabbixHostId
  };

  for (const [fieldName, fieldRule] of Object.entries(rules?.source?.fields ?? {})) {
    if (isWebhookTriggerKey(fieldName)) delete normalized[fieldName];
    const value = payloadAliases(fieldName, fieldRule)
      .map(sourceName => readPayloadProperty(data, sourceName) ?? readPayloadProperty(payload, sourceName))
      .find(value => !isBlank(value));
    if (!isBlank(value)) {
      normalized[fieldName] = value;
    }
  }

  normalized.ip_address = normalized.ipAddress ?? normalized.ip_address;
  normalized.ipAddress = normalized.ipAddress ?? normalized.ip_address;
  normalized.dns_name = normalized.dnsName ?? normalized.dns_name;
  normalized.dnsName = normalized.dnsName ?? normalized.dns_name;
  return normalized;
}

function resolveLookupFieldsFromCatalog(source, rules = null, catalog = null) {
  if (!rules?.source?.fields || !Array.isArray(catalog?.lookups) || catalog.lookups.length === 0) {
    return source;
  }

  const resolved = { ...source };
  for (const [fieldName, fieldRule] of Object.entries(rules.source.fields)) {
    if (!isLookupSourceRule(fieldRule)) {
      continue;
    }

    const rawValue = readSourceField(resolved, fieldName);
    if (isBlank(rawValue)) {
      continue;
    }

    const lookupType = fieldRule.resolve?.lookupType ?? fieldRule.lookupType;
    const resolvedValue = resolveLookupValueFromCatalog(
      catalog,
      lookupType,
      rawValue,
      fieldRule.resolve?.valueMode ?? 'code');
    if (isBlank(resolvedValue)) {
      continue;
    }

    resolved[fieldName] = resolvedValue;
    const canonical = canonicalSourceField(fieldName);
    resolved[canonical] = resolvedValue;
    if (canonical === 'os') {
      resolved.OS = resolvedValue;
    }
    if (canonical === 'zabbixTag') {
      resolved.zabbixTag = resolvedValue;
    }
  }

  return resolved;
}

function isLookupSourceRule(fieldRule = {}) {
  return equalsIgnoreCase(fieldRule.type, 'lookup')
    || equalsIgnoreCase(fieldRule.resolve?.leafType, 'lookup')
    || !isBlank(fieldRule.lookupType)
    || !isBlank(fieldRule.resolve?.lookupType);
}

function resolveLookupValueFromCatalog(catalog, lookupType, rawValue, valueMode = 'code') {
  if (isBlank(lookupType)) {
    return rawValue;
  }

  const lookup = (catalog.lookups ?? []).find(item => equalsIgnoreCase(item.name, lookupType) || equalsIgnoreCase(item._id, lookupType));
  const values = normalizeCmdbuildList(lookup?.values ?? []);
  const match = values.find(item => [item._id, item.id, item.code, item.description, item._description_translation]
    .some(value => equalsIgnoreCase(value, rawValue)));
  if (!match) {
    return rawValue;
  }

  const id = match._id ?? match.id;
  return String(valueMode).toLowerCase() === 'id'
    ? id
    : String(valueMode).toLowerCase() === 'description'
      ? (match.description ?? match.code ?? id)
      : String(valueMode).toLowerCase() === 'translation'
        ? (match._description_translation ?? match.description ?? match.code ?? id)
        : (match.code ?? match.description ?? id);
}

function readSourceField(source, field) {
  const canonical = canonicalSourceField(field);
  if (source[canonical] !== undefined) {
    return source[canonical];
  }

  const normalized = field?.toLowerCase();
  return {
    source: source.source,
    eventtype: source.eventType,
    entitytype: source.entityType,
    entityid: source.entityId ?? source.id,
    id: source.id ?? source.entityId,
    code: source.code,
    classname: source.className,
    class: source.className,
    ipaddress: source.ipAddress ?? source.ip_address,
    ip_address: source.ipAddress ?? source.ip_address,
    profileipaddress: source.profileIpAddress ?? source.profile,
    profile: source.profileIpAddress ?? source.profile,
    profile2ipaddress: source.profile2IpAddress ?? source.profile2,
    profile2: source.profile2IpAddress ?? source.profile2,
    interfaceipaddress: source.interfaceIpAddress ?? source.interface,
    interface: source.interfaceIpAddress ?? source.interface,
    interface2ipaddress: source.interface2IpAddress ?? source.interface2,
    interface2: source.interface2IpAddress ?? source.interface2,
    dnsname: source.dnsName ?? source.dns_name,
    dns_name: source.dnsName ?? source.dns_name,
    fqdn: source.dnsName ?? source.dns_name,
    hostname: source.dnsName ?? source.dns_name,
    host_dns: source.dnsName ?? source.dns_name,
    profilednsname: source.profileDnsName ?? source.profile_dns,
    profiledns: source.profileDnsName ?? source.profile_dns,
    profile_dns: source.profileDnsName ?? source.profile_dns,
    os: source.os,
    operatingsystem: source.os,
    zabbixtag: source.zabbixTag,
    zabbix_tag: source.zabbixTag,
    zabbixhostid: source.zabbixHostId,
    zabbix_hostid: source.zabbixHostId
  }[normalized] ?? source[field] ?? source[normalized];
}

function readPayloadProperty(payload, propertyName) {
  if (!payload || isBlank(propertyName)) {
    return null;
  }

  if (payload[propertyName] !== undefined) {
    return payload[propertyName];
  }

  const wanted = String(propertyName).toLowerCase();
  if (wanted === 'triggertype') return null;
  const key = Object.keys(payload).find(item => item.toLowerCase() === wanted);
  return key ? payload[key] : null;
}

function canonicalSourceField(field) {
  const normalized = String(field ?? '').replaceAll('_', '').toLowerCase();
  return {
    entityid: 'entityId',
    id: 'entityId',
    classname: 'className',
    class: 'className',
    ipaddress: 'ipAddress',
    profileipaddress: 'profileIpAddress',
    profile: 'profileIpAddress',
    profile2ipaddress: 'profile2IpAddress',
    profile2: 'profile2IpAddress',
    interfaceipaddress: 'interfaceIpAddress',
    interface: 'interfaceIpAddress',
    interface2ipaddress: 'interface2IpAddress',
    interface2: 'interface2IpAddress',
    dnsname: 'dnsName',
    fqdn: 'dnsName',
    hostname: 'dnsName',
    hostdns: 'dnsName',
    profilednsname: 'profileDnsName',
    profiledns: 'profileDnsName',
    zabbixhostid: 'zabbixHostId',
    os: 'os',
    operatingsystem: 'os',
    zabbixtag: 'zabbixTag',
    eventtype: 'eventType'
  }[normalized] ?? field;
}

function normalizeRulesPayload(payload) {
  if (payload?.content && typeof payload.content === 'string') {
    return JSON.parse(payload.content);
  }

  if (payload?.content && typeof payload.content === 'object') {
    return payload.content;
  }

  if (payload?.rules && typeof payload.rules === 'object') {
    return payload.rules;
  }

  if (payload && typeof payload === 'object') {
    return payload;
  }

  throw httpError(400, 'invalid_rules_payload', 'Rules payload must contain JSON object or content string.');
}

function isEmptyObject(value) {
  return value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length === 0;
}

async function serveStatic(response, path) {
  const publicDir = resolveServicePath(config.Service.PublicDir, false);
  const requestedPath = path === '/' ? '/index.html' : path;
  const fullPath = normalize(resolve(publicDir, `.${requestedPath}`));
  if (!isPathInside(publicDir, fullPath) || !existsSync(fullPath)) {
    sendJson(response, 404, { error: 'not_found' });
    return;
  }

  response.writeHead(200, {
    ...securityHeaders(),
    'content-type': contentTypeFor(fullPath),
    'cache-control': 'no-store'
  });
  response.end(await readFile(fullPath));
}

async function readJsonBody(request, maxBytes) {
  const text = await readBodyText(request, maxBytes);
  if (text.length === 0) {
    return {};
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw httpError(400, 'invalid_json', error instanceof Error ? error.message : 'Invalid JSON');
  }
}

async function readFormBody(request, maxBytes) {
  const text = await readBodyText(request, maxBytes);
  const params = new URLSearchParams(text);
  return Object.fromEntries(params.entries());
}

async function readBodyText(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw httpError(413, 'payload_too_large', 'Request body is too large.');
    }

    chunks.push(chunk);
  }

  if (chunks.length === 0) {
    return '';
  }

  return Buffer.concat(chunks).toString('utf8');
}

async function requireSession(request, response) {
  const session = await getSession(request);
  if (!session) {
    incrementCounter('auth_failure');
    sendJson(response, 401, {
      error: 'not_authenticated'
    });
    return null;
  }

  return session;
}

async function getSession(request) {
  const sessionId = readCookie(request, config.Auth.SessionCookieName);
  if (!sessionId) {
    return null;
  }

  const session = await sessionStore.get(sessionId);
  if (!session) {
    return null;
  }

  if (session.authMethod !== activeProvider(config) || session.authRevision !== authRevision()) {
    await sessionStore.delete(sessionId);
    return null;
  }

  const expiresAt = Date.parse(session.lastSeenAt) + (config.Auth.SessionTimeoutMinutes * 60 * 1000);
  if (Date.now() > expiresAt) {
    await sessionStore.delete(sessionId);
    return null;
  }

  const absoluteLifetimeMinutes = Number(config.Auth.SessionAbsoluteLifetimeMinutes ?? 480);
  const absoluteExpiresAt = Date.parse(session.createdAt) + (absoluteLifetimeMinutes * 60 * 1000);
  if (Number.isFinite(absoluteExpiresAt) && Date.now() > absoluteExpiresAt) {
    await sessionStore.delete(sessionId);
    return null;
  }

  session.lastSeenAt = new Date().toISOString();
  session.csrfToken ||= newCsrfToken();
  await saveSession(session);
  return session;
}

function isMutatingRequest(request) {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method);
}

function validateCsrfRequest(request, response, session) {
  const provided = request.headers['x-csrf-token'];
  const expected = session.csrfToken;
  if (isBlank(expected) || isBlank(provided)) {
    incrementCounter('auth_failure');
    sendJson(response, 403, {
      error: 'csrf_required'
    });
    return false;
  }

  const actualBytes = Buffer.from(String(provided));
  const expectedBytes = Buffer.from(String(expected));
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
    incrementCounter('auth_failure');
    sendJson(response, 403, {
      error: 'csrf_invalid'
    });
    return false;
  }

  return true;
}

function requireRole(session, response, allowedRoles) {
  const normalizedAllowed = allowedRoles.map(normalizeRoleKey);
  const normalizedSessionRoles = (session.roles ?? []).map(normalizeRoleKey);
  if (!normalizedAllowed.some(role => normalizedSessionRoles.includes(role))) {
    incrementCounter('authorization_failure');
    sendJson(response, 403, {
      error: 'forbidden'
    });
  }
}

function publicUser(session) {
  const primaryRole = normalizeRoleKey(session.roles?.[0]);
  const role = roles[primaryRole] ?? roles.viewer;
  return {
    authMethod: session.authMethod ?? 'local',
    role: role.key,
    roleLabel: role.label,
    roles: (session.roles ?? []).map(normalizeRoleKey),
    passwordChangeRequired: Boolean(session.passwordChangeRequired),
    createdAt: session.createdAt,
    identity: session.identity ? {
      login: session.identity.login,
      email: session.identity.email,
      displayName: session.identity.displayName,
      groups: session.identity.groups
    } : null,
    cmdbuild: {
      baseUrl: session.cmdbuild?.baseUrl ?? config.Cmdbuild.BaseUrl ?? '',
      username: session.cmdbuild?.username ?? '',
      credentialsConfigured: !isBlank(session.cmdbuild?.username) && !isBlank(session.cmdbuild?.password)
    },
    zabbix: {
      apiEndpoint: session.zabbix?.apiEndpoint ?? config.Zabbix.ApiEndpoint ?? '',
      username: session.zabbix?.username ?? '',
      apiTokenConfigured: !isBlank(currentZabbixApiToken(session))
    }
  };
}

async function readCatalogStatus(cachePath) {
  const fullPath = resolveServiceFile(cachePath);
  if (!existsSync(fullPath)) {
    return {
      exists: false,
      path: cachePath
    };
  }

  const info = await stat(fullPath);
  const cache = await readCatalogCache(cachePath);
  return {
    exists: true,
    path: cachePath,
    sizeBytes: info.size,
    modifiedAt: info.mtime.toISOString(),
    syncedAt: cache.syncedAt ?? null
  };
}

async function readCatalogCache(cachePath) {
  const fullPath = resolveServiceFile(cachePath);
  if (!existsSync(fullPath)) {
    return {
      exists: false,
      items: []
    };
  }

  return withCatalogDefaults(JSON.parse(await readFile(fullPath, 'utf8')));
}

async function tryReadCatalogCache(cachePath) {
  try {
    return await readCatalogCache(cachePath);
  } catch {
    return null;
  }
}

async function writeCatalogCache(cachePath, catalog) {
  const fullPath = resolveServiceFile(cachePath);
  const temporaryPath = `${fullPath}.${randomUUID()}.tmp`;
  await mkdir(resolveServicePath(cachePath, true), { recursive: true });
  try {
    await writeFile(temporaryPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
    await rename(temporaryPath, fullPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

function withCatalogDefaults(catalog) {
  if (!catalog || (!catalog.zabbixEndpoint && !catalog.hostGroups && !catalog.templates)) {
    return catalog;
  }

  const withDefaults = {
    ...catalog,
    inventoryFields: catalog.inventoryFields ?? zabbixInventoryFields(),
    interfaceProfiles: catalog.interfaceProfiles ?? zabbixInterfaceProfiles(),
    hostStatuses: catalog.hostStatuses ?? zabbixHostStatuses(),
    tlsPskModes: catalog.tlsPskModes ?? zabbixTlsPskModes()
  };
  withDefaults.templateCompatibility ??= buildZabbixTemplateCompatibility(withDefaults);
  return withDefaults;
}

function readZabbixMetadata(catalog) {
  const normalized = withCatalogDefaults(catalog) ?? {};
  const templates = normalizeZabbixTemplateMetadata(normalized.templates ?? []);
  const hosts = normalizeZabbixHostTemplateMetadata(normalized.hosts ?? []);
  const compatibility = normalized.templateCompatibility ?? buildZabbixTemplateCompatibility(normalized);
  return {
    syncedAt: normalized.syncedAt ?? null,
    zabbixEndpoint: normalized.zabbixEndpoint ?? null,
    zabbixVersion: normalized.zabbixVersion ?? '',
    templateCount: templates.length,
    hostCount: hosts.length,
    hostGroupCount: Array.isArray(normalized.hostGroups) ? normalized.hostGroups.length : 0,
    conflictCount: compatibility.conflicts?.length ?? 0,
    templates,
    hosts,
    conflicts: compatibility.conflicts ?? [],
    indexes: compatibility.indexes ?? {}
  };
}

function buildZabbixTemplateCompatibility(catalog = {}) {
  const templates = normalizeZabbixTemplateMetadata(catalog.templates ?? []);
  const conflicts = [
    ...duplicateTemplateMetadataConflicts(templates, 'itemKey', template => template.itemKeys),
    ...duplicateTemplateMetadataConflicts(templates, 'discoveryRuleKey', template => template.discoveryRuleKeys),
    ...duplicateTemplateInventoryConflicts(templates)
  ].sort((left, right) => compareText(left.type, right.type) || compareText(left.key, right.key));

  return {
    generatedAt: new Date().toISOString(),
    conflicts,
    indexes: {
      templatesByItemKey: metadataIndexByTemplateKeys(templates, template => template.itemKeys),
      templatesByDiscoveryRuleKey: metadataIndexByTemplateKeys(templates, template => template.discoveryRuleKeys),
      templatesByInventoryLink: metadataIndexByTemplateInventory(templates)
    }
  };
}

function normalizeZabbixTemplateMetadata(templates) {
  return (Array.isArray(templates) ? templates : [])
    .map(template => {
      const itemInfos = normalizeZabbixItems(template.items);
      return {
        templateid: template.templateid ?? '',
        host: template.host ?? '',
        name: template.name ?? template.host ?? template.templateid ?? '',
        groups: template.templategroups ?? template.groups ?? [],
        parentTemplates: template.parentTemplates ?? [],
        itemKeys: uniqueStrings(itemInfos.map(item => item.key)),
        discoveryRuleKeys: uniqueStrings(normalizeZabbixItems(template.discoveryRules).map(item => item.key)),
        inventoryLinks: itemInfos
          .filter(item => !isBlank(item.inventoryLink) && item.inventoryLink !== '0')
          .map(item => ({
            inventoryLink: item.inventoryLink,
            itemKey: item.key,
            itemName: item.name
          }))
      };
    })
    .filter(template => !isBlank(template.templateid));
}

function normalizeZabbixItems(items) {
  return (Array.isArray(items) ? items : [])
    .map(item => ({
      key: item.key_ ?? item.key ?? '',
      name: item.name ?? '',
      inventoryLink: String(item.inventory_link ?? item.inventoryLink ?? '0')
    }))
    .filter(item => !isBlank(item.key));
}

function normalizeZabbixHostTemplateMetadata(hosts) {
  return (Array.isArray(hosts) ? hosts : [])
    .map(host => ({
      hostid: host.hostid ?? '',
      host: host.host ?? '',
      name: host.name ?? host.host ?? host.hostid ?? '',
      parentTemplates: (host.parentTemplates ?? []).map(templateConflictOwner)
    }))
    .filter(host => !isBlank(host.hostid));
}

function duplicateTemplateMetadataConflicts(templates, type, keySelector) {
  const ownersByKey = new Map();
  for (const template of templates) {
    for (const key of keySelector(template)) {
      if (isBlank(key)) {
        continue;
      }
      const owners = ownersByKey.get(key) ?? [];
      owners.push(templateConflictOwner(template));
      ownersByKey.set(key, owners);
    }
  }

  return [...ownersByKey.entries()]
    .filter(([, owners]) => uniqueStrings(owners.map(owner => owner.templateid)).length > 1)
    .map(([key, owners]) => ({
      type,
      key,
      templates: uniqueTemplateOwners(owners),
      message: templateConflictMessage(type, key, owners)
    }));
}

function duplicateTemplateInventoryConflicts(templates) {
  const ownersByInventoryLink = new Map();
  for (const template of templates) {
    for (const link of template.inventoryLinks ?? []) {
      const owners = ownersByInventoryLink.get(link.inventoryLink) ?? [];
      owners.push({
        ...templateConflictOwner(template),
        itemKey: link.itemKey,
        itemName: link.itemName
      });
      ownersByInventoryLink.set(link.inventoryLink, owners);
    }
  }

  return [...ownersByInventoryLink.entries()]
    .filter(([, owners]) => uniqueStrings(owners.map(owner => owner.templateid)).length > 1)
    .map(([key, owners]) => ({
      type: 'inventoryLink',
      key,
      templates: uniqueTemplateOwners(owners),
      items: owners.map(owner => ({
        templateid: owner.templateid,
        templateName: owner.name,
        itemKey: owner.itemKey,
        itemName: owner.itemName
      })),
      message: templateConflictMessage('inventoryLink', key, owners)
    }));
}

function templateConflictOwner(template) {
  return {
    templateid: template.templateid,
    name: template.name || template.host || template.templateid,
    host: template.host
  };
}

function uniqueTemplateOwners(owners) {
  const seen = new Set();
  const result = [];
  for (const owner of owners) {
    const key = normalizeToken(owner.templateid);
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({
      templateid: owner.templateid,
      name: owner.name,
      host: owner.host
    });
  }
  return result;
}

function templateConflictMessage(type, key, owners) {
  const names = uniqueTemplateOwners(owners)
    .map(owner => `${owner.name || owner.host || owner.templateid} (${owner.templateid})`)
    .join(', ');
  const label = {
    itemKey: 'duplicate item key',
    discoveryRuleKey: 'duplicate LLD rule key',
    inventoryLink: 'duplicate inventory link'
  }[type] ?? type;
  return `${label} ${key}: ${names}`;
}

function metadataIndexByTemplateKeys(templates, keySelector) {
  const index = {};
  for (const template of templates) {
    for (const key of keySelector(template)) {
      if (isBlank(key)) {
        continue;
      }
      index[key] ??= [];
      index[key].push(templateConflictOwner(template));
    }
  }
  return index;
}

function metadataIndexByTemplateInventory(templates) {
  const index = {};
  for (const template of templates) {
    for (const link of template.inventoryLinks ?? []) {
      if (isBlank(link.inventoryLink)) {
        continue;
      }
      index[link.inventoryLink] ??= [];
      index[link.inventoryLink].push({
        ...templateConflictOwner(template),
        itemKey: link.itemKey
      });
    }
  }
  return index;
}

function uniqueStrings(values) {
  return [...new Set(values
    .map(value => String(value ?? '').trim())
    .filter(Boolean))];
}

function readCatalogCollection(catalog, name) {
  const mapping = {
    templates: 'templates',
    'host-groups': 'hostGroups',
    'template-groups': 'templateGroups',
    tags: 'tags',
    proxies: 'proxies',
    'proxy-groups': 'proxyGroups',
    'global-macros': 'globalMacros',
    'host-macros': 'hostMacros',
    'inventory-fields': 'inventoryFields',
    'interface-profiles': 'interfaceProfiles',
    'host-statuses': 'hostStatuses',
    maintenances: 'maintenances',
    'tls-psk-modes': 'tlsPskModes',
    'value-maps': 'valueMaps',
    classes: 'classes',
    domains: 'domains',
    lookups: 'lookups',
    attributes: 'attributes'
  };
  return {
    items: catalog?.[mapping[name] ?? name] ?? []
  };
}

function readZabbixMappingCatalog(catalog) {
  const collection = name => Array.isArray(catalog?.[name]) ? catalog[name] : [];
  const compactTemplates = collection('templates').map(template => ({
    templateid: template.templateid,
    host: template.host,
    name: template.name,
    groups: template.templategroups ?? template.groups ?? [],
    itemKeys: normalizeZabbixItems(template.items).map(item => item.key),
    discoveryRuleKeys: normalizeZabbixItems(template.discoveryRules).map(item => item.key),
    inventoryLinks: normalizeZabbixItems(template.items)
      .filter(item => !isBlank(item.inventoryLink) && item.inventoryLink !== '0')
      .map(item => ({ inventoryLink: item.inventoryLink, itemKey: item.key }))
  }));

  return {
    syncedAt: catalog?.syncedAt ?? null,
    zabbixEndpoint: catalog?.zabbixEndpoint ?? null,
    zabbixVersion: catalog?.zabbixVersion ?? '',
    templateCompatibility: catalog?.templateCompatibility ?? buildZabbixTemplateCompatibility(catalog ?? {}),
    hostGroups: collection('hostGroups'),
    templateGroups: collection('templateGroups'),
    templates: compactTemplates,
    tags: collection('tags'),
    proxies: [],
    proxyGroups: [],
    globalMacros: [],
    inventoryFields: [],
    interfaceProfiles: [],
    hostStatuses: [],
    maintenances: [],
    tlsPskModes: [],
    hostMacros: [],
    valueMaps: [],
    counts: {
      hostGroups: collection('hostGroups').length,
      templateGroups: collection('templateGroups').length,
      templates: collection('templates').length,
      tags: collection('tags').length,
      proxies: collection('proxies').length,
      proxyGroups: collection('proxyGroups').length,
      globalMacros: collection('globalMacros').length,
      hostMacros: collection('hostMacros').length,
      inventoryFields: collection('inventoryFields').length,
      interfaceProfiles: collection('interfaceProfiles').length,
      hostStatuses: collection('hostStatuses').length,
      maintenances: collection('maintenances').length,
      tlsPskModes: collection('tlsPskModes').length,
      valueMaps: collection('valueMaps').length
    }
  };
}

function collectZabbixTags(hosts) {
  const tags = new Map();
  for (const host of hosts ?? []) {
    for (const tag of host.tags ?? []) {
      const key = `${tag.tag}\u0000${tag.value ?? ''}`;
      tags.set(key, {
        tag: tag.tag,
        value: tag.value ?? ''
      });
    }
  }

  return [...tags.values()].sort((left, right) => `${left.tag}:${left.value}`.localeCompare(`${right.tag}:${right.value}`));
}

function zabbixInventoryFields() {
  return [
    'type',
    'type_full',
    'name',
    'alias',
    'os',
    'os_full',
    'os_short',
    'serialno_a',
    'serialno_b',
    'tag',
    'asset_tag',
    'macaddress_a',
    'macaddress_b',
    'hardware',
    'hardware_full',
    'software',
    'software_full',
    'software_app_a',
    'software_app_b',
    'software_app_c',
    'software_app_d',
    'software_app_e',
    'contact',
    'location',
    'location_lat',
    'location_lon',
    'notes',
    'chassis',
    'model',
    'hw_arch',
    'vendor',
    'contract_number',
    'installer_name',
    'deployment_status',
    'url_a',
    'url_b',
    'url_c',
    'host_networks',
    'host_netmask',
    'host_router',
    'oob_ip',
    'oob_netmask',
    'oob_router',
    'date_hw_purchase',
    'date_hw_install',
    'date_hw_expiry',
    'date_hw_decomm',
    'site_address_a',
    'site_address_b',
    'site_address_c',
    'site_city',
    'site_state',
    'site_country',
    'site_zip',
    'site_rack',
    'site_notes',
    'poc_1_name',
    'poc_1_email',
    'poc_1_phone_a',
    'poc_1_phone_b',
    'poc_1_cell',
    'poc_1_screen',
    'poc_1_notes',
    'poc_2_name',
    'poc_2_email',
    'poc_2_phone_a',
    'poc_2_phone_b',
    'poc_2_cell',
    'poc_2_screen',
    'poc_2_notes'
  ].map(name => ({ name }));
}

function zabbixInterfaceProfiles() {
  return [
    { name: 'agent', type: 1, defaultPort: '10050', payload: 'interfaces[]' },
    { name: 'snmp', type: 2, defaultPort: '161', payload: 'interfaces[]' },
    { name: 'ipmi', type: 3, defaultPort: '623', payload: 'interfaces[]' },
    { name: 'jmx', type: 4, defaultPort: '12345', payload: 'interfaces[]' }
  ];
}

function zabbixHostStatuses() {
  return [
    { status: 0, name: 'monitored' },
    { status: 1, name: 'unmonitored' }
  ];
}

function zabbixTlsPskModes() {
  return [
    { name: 'none', tls_connect: 1, tls_accept: 1 },
    { name: 'psk', tls_connect: 2, tls_accept: 2 },
    { name: 'certificate', tls_connect: 4, tls_accept: 4 }
  ];
}

function normalizeCmdbuildList(result) {
  if (Array.isArray(result)) {
    return result;
  }

  if (Array.isArray(result?.data)) {
    return result.data;
  }

  if (Array.isArray(result?.items)) {
    return result.items;
  }

  return [];
}

function normalizeCmdbuildResultTotal(result) {
  const total = Number(result?.meta?.total ?? result?.total ?? result?.count);
  return Number.isFinite(total) && total >= 0
    ? Math.floor(total)
    : null;
}

function normalizeCmdbuildItem(result) {
  if (Array.isArray(result)) {
    return result[0] ?? null;
  }

  if (isPlainObject(result?.data)) {
    return result.data;
  }

  if (isPlainObject(result?.item)) {
    return result.item;
  }

  return isPlainObject(result) ? result : null;
}

function collectLookupIds(value, idPropertyName, result = new Set()) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectLookupIds(item, idPropertyName, result);
    }
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key.toLowerCase() === idPropertyName.toLowerCase() && !isBlank(item)) {
        result.add(String(item));
      } else {
        collectLookupIds(item, idPropertyName, result);
      }
    }
  }

  return [...result];
}

function buildRequestId(value) {
  let hash = 17;
  for (const character of String(value)) {
    hash = ((hash * 31) + character.charCodeAt(0)) | 0;
  }

  return Math.abs(hash);
}

function renderSimple(template = '', model) {
  return template
    .replaceAll('<#= Model.ClassName #>', model.ClassName ?? '')
    .replaceAll('<#= Model.EntityId #>', model.EntityId ?? '')
    .replaceAll('<#= Model.Code ?? Model.EntityId #>', model.Code ?? model.EntityId ?? '')
    .replaceAll('<#= Model.Code #>', model.Code ?? '')
    .replaceAll('<#= Model.Host #>', model.Host ?? '')
    .replaceAll('<#= Model.VisibleName #>', model.VisibleName ?? '')
    .replaceAll('<#= Model.HostProfileName #>', model.HostProfileName ?? '')
    .replaceAll('<#= Model.OutputProfileName #>', model.OutputProfileName ?? '')
    .replaceAll('<#= Model.IpAddress #>', model.IpAddress ?? '')
    .replaceAll('<#= Model.DnsName #>', model.DnsName ?? '')
    .replaceAll('<#= Model.Interface.Ip #>', model.Interface?.ip ?? model.Interface?.Ip ?? '')
    .replaceAll('<#= Model.Interface.Dns #>', model.Interface?.dns ?? model.Interface?.Dns ?? '')
    .replaceAll('<#= Model.OperatingSystem #>', model.OperatingSystem ?? '')
    .replaceAll('<#= Model.ZabbixTag #>', model.ZabbixTag ?? '')
    .replaceAll('<#= Model.EventType #>', model.EventType ?? '')
    .replace(/<#=\s*Model\.(Regex|RegexReplace)\((.*?)\)\s*#>/gs, (_, functionName, argsText) =>
      renderSimpleRegexFunction(functionName, argsText, model))
    .replace(/<#=\s*Model\.Source\(["']([^"']+)["']\)\s*#>/g, (_, name) => readSourceField(model.Fields ?? {}, name) ?? '')
    .replace(/<#=\s*Model\.Field\(["']([^"']+)["']\)\s*#>/g, (_, name) => readSourceField(model.Fields ?? {}, name) ?? '');
}

function renderSimpleRegexFunction(functionName, argsText, model) {
  const args = parseQuotedArguments(argsText);
  if (args.length < 2) {
    return '';
  }

  const value = readSourceField(model.Fields ?? {}, args[0]) ?? '';
  const regex = compileRuleRegex(args[1]);
  if (args.length >= 3 || equalsIgnoreCase(functionName, 'RegexReplace')) {
    const replaceRegex = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
    return String(value).replace(replaceRegex, args[2] ?? '');
  }

  const match = String(value).match(regex);
  if (!match) {
    return '';
  }

  return match.length > 1 ? match[1] : match[0];
}

function parseQuotedArguments(argsText = '') {
  const result = [];
  let index = 0;
  while (index < argsText.length) {
    while (index < argsText.length && (/\s|,/.test(argsText[index]))) {
      index++;
    }
    if (index >= argsText.length) {
      break;
    }

    const quote = argsText[index];
    if (quote !== '"' && quote !== "'") {
      break;
    }

    index++;
    let value = '';
    while (index < argsText.length) {
      const current = argsText[index++];
      if (current === quote) {
        break;
      }
      if (current === '\\' && index < argsText.length) {
        const escaped = argsText[index++];
        value += {
          n: '\n',
          r: '\r',
          t: '\t',
          '\\': '\\',
          '"': '"',
          "'": "'"
        }[escaped] ?? `\\${escaped}`;
        continue;
      }
      value += current;
    }
    result.push(value);
  }
  return result;
}

function compileRuleRegex(pattern) {
  let source = String(pattern ?? '');
  let flags = '';
  if (source.startsWith('(?i)')) {
    flags = 'i';
    source = source.slice(4);
  }

  return new RegExp(source, flags);
}

function sendJson(response, statusCode, payload, headers = {}) {
  response.writeHead(statusCode, {
    ...securityHeaders(),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers
  });
  response.end(`${JSON.stringify(payload)}\n`);
}

function sendText(response, statusCode, payload, contentType, headers = {}) {
  response.writeHead(statusCode, {
    ...securityHeaders(),
    'content-type': contentType,
    'cache-control': 'no-store',
    ...headers
  });
  response.end(payload);
}

function incrementCounter(name, value = 1) {
  serviceCounters.set(name, (serviceCounters.get(name) ?? 0) + value);
}

function recordHttpFailureMetrics(request, statusCode) {
  if (statusCode < 400) {
    return;
  }

  incrementCounter('http_error');
  const path = requestPathname(request);
  if (isAuthFailurePath(path)) {
    if (statusCode === 401) logger.warn('Authentication failed', { provider: activeProvider(config), statusCode });
    incrementCounter('auth_failure');
  }
}

function requestPathname(request) {
  try {
    return trimTrailingSlash(new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`).pathname);
  } catch {
    return '';
  }
}

function isAuthFailurePath(path) {
  return path.startsWith('/auth/') || path.startsWith('/api/auth/');
}

async function buildPrometheusMetrics() {
  const serviceName = config.Service.Name;
  const service = escapePrometheusLabel(serviceName);
  const lines = [
    '# HELP cmdb2monitoring_service_started_at_seconds Unix timestamp when the service started.',
    '# TYPE cmdb2monitoring_service_started_at_seconds gauge',
    `cmdb2monitoring_service_started_at_seconds{service="${service}"} ${Math.floor(startedAt.getTime() / 1000)}`,
    '# HELP cmdb2monitoring_events_total Service event counters. The name label identifies the event.',
    '# TYPE cmdb2monitoring_events_total counter'
  ];
  for (const [name, value] of [...serviceCounters.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`cmdb2monitoring_events_total{service="${service}",name="${escapePrometheusLabel(name)}"} ${value}`);
  }
  appendQueueMonitorPrometheusMetrics(lines, serviceName, await readQueueMonitorStatus());
  return `${lines.join('\n')}\n`;
}

function appendQueueMonitorPrometheusMetrics(lines, service, status) {
  const serviceLabel = escapePrometheusLabel(service);
  lines.push(
    '# HELP cmdb2monitoring_queue_monitor_enabled Queue monitor enabled flag from monitoring-ui-api.',
    '# TYPE cmdb2monitoring_queue_monitor_enabled gauge',
    `cmdb2monitoring_queue_monitor_enabled{service="${serviceLabel}"} ${status.enabled ? 1 : 0}`,
    '# HELP cmdb2monitoring_queue_lag Kafka queue lag or topic depth for configured QueueMonitor pipelines.',
    '# TYPE cmdb2monitoring_queue_lag gauge',
    '# HELP cmdb2monitoring_queue_status Queue status: 0 unknown, 1 ok, 2 warning, 3 critical.',
    '# TYPE cmdb2monitoring_queue_status gauge',
    '# HELP cmdb2monitoring_queue_threshold Queue warning or critical threshold.',
    '# TYPE cmdb2monitoring_queue_threshold gauge',
    '# HELP cmdb2monitoring_queue_state_error Queue state or offset read error flag.',
    '# TYPE cmdb2monitoring_queue_state_error gauge'
  );

  for (const item of status.items ?? []) {
    const labels = queueMetricLabels(service, item);
    if (Number.isFinite(item.lag)) {
      lines.push(`cmdb2monitoring_queue_lag{${labels}} ${prometheusNumber(item.lag)}`);
    }
    lines.push(`cmdb2monitoring_queue_status{${labels}} ${queueStatusMetricValue(item.status)}`);
    lines.push(`cmdb2monitoring_queue_threshold{${labels},threshold="warning"} ${prometheusNumber(item.warningThreshold)}`);
    lines.push(`cmdb2monitoring_queue_threshold{${labels},threshold="critical"} ${prometheusNumber(item.criticalThreshold)}`);
    lines.push(`cmdb2monitoring_queue_state_error{${labels}} ${item.stateError ? 1 : 0}`);
  }
}

function queueMetricLabels(service, item) {
  return [
    ['service', service],
    ['pipeline', item.name],
    ['topic', item.topic],
    ['mode', item.mode]
  ].map(([name, value]) => `${name}="${escapePrometheusLabel(String(value ?? ''))}"`).join(',');
}

function queueStatusMetricValue(status) {
  return {
    ok: 1,
    warning: 2,
    critical: 3
  }[String(status ?? '').toLowerCase()] ?? 0;
}

function prometheusNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? String(number) : '0';
}

async function buildReadinessReport() {
  const checks = [];
  for (const [name, configuredPath] of runtimeReadinessPaths()) {
    checks.push(await runReadinessCheck(name, () => checkWritableConfiguredFile(configuredPath)));
  }

  if (config.Rules?.ReadFromGit === true) {
    checks.push(await runReadinessCheck(
      'rules-repository',
      () => checkWritableConfiguredDirectory(config.Rules.RepositoryPath ?? 'rules-git-working-copy')));
  }

  checks.push(await runReadinessCheck('active-rules', checkActiveRulesReady));

  checks.push(await runReadinessCheck('session-store', checkSessionStoreReady));

  const ready = checks.every(check => check.ready);
  return {
    service: config.Service.Name,
    status: ready ? 'ready' : 'not_ready',
    ready,
    startedAt: startedAt.toISOString(),
    checkedAt: new Date().toISOString(),
    checks: checks.map(check => ({
      name: check.name,
      status: check.ready ? 'ready' : 'not_ready',
      message: check.message
    }))
  };
}

function runtimeReadinessPaths() {
  const paths = [
    ['ui-settings', config.UiSettings?.FilePath ?? 'state/ui-settings.json'],
    ['local-users', config.Auth?.UsersFilePath ?? join(dirname(config.UiSettings?.FilePath ?? 'state/ui-settings.json'), 'users.json')],
    ['cmdbuild-catalog-cache', config.Cmdbuild?.Catalog?.CacheFilePath],
    ['zabbix-catalog-cache', config.Zabbix?.Catalog?.CacheFilePath]
  ];

  if (String(config.AuditStorage?.Provider ?? '').toLowerCase() === 'sqlite') {
    const auditPath = sqliteDataSourcePath(config.AuditStorage?.ConnectionString);
    if (!isBlank(auditPath)) {
      paths.push(['audit-storage', auditPath]);
    }
  }

  return paths.filter(([, configuredPath]) => !isBlank(configuredPath));
}

async function runReadinessCheck(name, check) {
  try {
    const message = await check();
    return { name, ready: true, message };
  } catch (error) {
    return {
      name,
      ready: false,
      message: redactSecretString(error instanceof Error ? error.message : String(error))
    };
  }
}

async function checkWritableConfiguredFile(configuredPath) {
  const resolvedPath = resolveServiceFile(configuredPath);
  if (!isPathInside(serviceRoot, resolvedPath)) {
    throw new Error(`Configured path escapes service root: ${configuredPath}`);
  }

  const directory = dirname(resolvedPath);
  await mkdir(directory, { recursive: true });
  const probePath = join(directory, `.${basename(resolvedPath)}.ready-${randomUUID()}.tmp`);
  try {
    await writeFile(probePath, 'ready', 'utf8');
    return `Writable: ${relative(serviceRoot, directory) || '.'}`;
  } finally {
    try {
      await unlink(probePath);
    } catch {
      // Ignore cleanup errors after a successful readiness write attempt.
    }
  }
}

async function checkWritableConfiguredDirectory(configuredPath) {
  const directory = resolveServiceFile(configuredPath);
  if (!isPathInside(serviceRoot, directory)) {
    throw new Error(`Configured directory escapes service root: ${configuredPath}`);
  }

  await mkdir(directory, { recursive: true });
  const probePath = join(directory, `.ready-${randomUUID()}.tmp`);
  try {
    await writeFile(probePath, 'ready', 'utf8');
    return `Writable: ${relative(serviceRoot, directory) || '.'}`;
  } finally {
    try {
      await unlink(probePath);
    } catch {
      // Ignore cleanup errors after a successful readiness write attempt.
    }
  }
}

async function checkActiveRulesReady() {
  const settings = activeRulesSettings();
  const rulesPath = resolveActiveRulesPath(settings);
  JSON.parse(await readFile(rulesPath, 'utf8'));
  if (!settings.writeEnabled) {
    return `Readable: ${rulesPath}`;
  }

  const directory = dirname(rulesPath);
  const probePath = join(directory, `.${basename(rulesPath)}.ready-${randomUUID()}.tmp`);
  try {
    await writeFile(probePath, 'ready', { encoding: 'utf8', flag: 'wx' });
    return `Readable and writable: ${rulesPath}`;
  } finally {
    await unlink(probePath).catch(() => {});
  }
}

async function checkSessionStoreReady() {
  const storeOptions = config.Auth?.SessionStore ?? {};
  const mode = String(storeOptions.Mode ?? storeOptions.mode ?? 'Memory').toLowerCase();
  if (mode !== 'redis') {
    return 'Memory session store is ready.';
  }

  await redisCommand(normalizeRedisOptions(storeOptions.Redis ?? storeOptions.redis ?? {}), ['PING']);
  return 'Redis session store is reachable.';
}

function sqliteDataSourcePath(connectionString) {
  for (const segment of String(connectionString ?? '').split(';')) {
    const [rawKey, ...rawValue] = segment.split('=');
    const key = rawKey?.trim().toLowerCase();
    if (key === 'data source' || key === 'filename') {
      return rawValue.join('=').trim();
    }
  }

  return '';
}

function escapePrometheusLabel(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function sendRedirect(response, location, headers = {}) {
  response.writeHead(302, {
    ...securityHeaders(),
    location,
    'cache-control': 'no-store',
    ...headers
  });
  response.end();
}

async function safeJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function httpError(statusCode, code, message, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  if (details) {
    error.details = details;
  }
  return error;
}

function readCookie(request, name) {
  const cookies = request.headers.cookie?.split(';') ?? [];
  for (const cookie of cookies) {
    const [rawName, ...rawValue] = cookie.trim().split('=');
    if (rawName === name) {
      return decodeURIComponent(rawValue.join('='));
    }
  }

  return null;
}

function buildSessionCookie(sessionId) {
  const maxAge = Math.max(60, Number(config.Auth.SessionTimeoutMinutes) * 60);
  return `${config.Auth.SessionCookieName}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookieSuffix()}`;
}

function buildExpiredSessionCookie() {
  return `${config.Auth.SessionCookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookieSuffix()}`;
}

function secureCookieSuffix() {
  const transport = config.Transport ?? {};
  const secure = config.Auth.SecureCookies === true
    || config.Auth.secureCookies === true
    || String(transport.Mode ?? transport.mode ?? '').toLowerCase() === 'https'
    || environment === 'Production';
  return secure ? '; Secure' : '';
}

function securityHeaders() {
  const headers = {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'"
  };
  if (String(config.Transport?.Mode ?? config.Transport?.mode ?? '').toLowerCase() === 'https') {
    headers['Strict-Transport-Security'] = 'max-age=63072000; includeSubDomains';
  }
  return headers;
}

function safeRelayState(value) {
  const fallback = '/';
  if (isBlank(value)) {
    return fallback;
  }

  const text = String(value);
  if (text.startsWith('/') && !text.startsWith('//') && !/[\\\r\n\t]/.test(text)) {
    return text;
  }

  return fallback;
}

function contentTypeFor(path) {
  return {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml'
  }[extname(path)] ?? 'application/octet-stream';
}

function resolveServiceFile(path) {
  return resolve(serviceRoot, path);
}

function resolveServicePath(path, directoryOnly) {
  const fullPath = resolve(serviceRoot, path);
  return directoryOnly ? resolve(fullPath, '..') : fullPath;
}

function resolveRepoPath(path) {
  const fullPath = resolve(repositoryRoot, path);
  if (!isPathInside(repositoryRoot, fullPath)) {
    throw httpError(400, 'invalid_path', 'Configured path escapes repository root.');
  }

  return fullPath;
}

function isPathInside(root, path) {
  const relativePath = relative(root, path);
  return relativePath === '' || (!relativePath.startsWith('..') && !relativePath.startsWith('/'));
}

function resolveUiSettingsFile(target) {
  return resolve(serviceRoot, target.UiSettings?.FilePath ?? 'state/ui-settings.json');
}

function resolveUsersFile(target) {
  const settingsPath = target.UiSettings?.FilePath ?? 'state/ui-settings.json';
  const usersPath = target.Auth?.UsersFilePath ?? join(dirname(settingsPath), 'users.json');
  return resolve(serviceRoot, usersPath);
}

function trimTrailingSlash(path) {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

function withoutTrailingSlash(value) {
  return String(value).replace(/\/+$/, '');
}

function normalizeWebhookUrl(value) {
  return withoutTrailingSlash(value).trim().toLowerCase();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function booleanSettingOrDefault(source, key, defaultValue) {
  return Object.prototype.hasOwnProperty.call(source ?? {}, key)
    ? Boolean(source[key])
    : Boolean(defaultValue);
}

function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

function activeProvider(target) {
  return target.Auth?.UseIdp || target.Idp?.Enabled || target.Idp?.enabled
    ? normalizeIdpProvider(target.Idp.Provider ?? target.Idp.provider) : 'local';
}

function isIdpEnabled() {
  return Boolean(config.Auth.UseIdp || config.Idp.Enabled || config.Idp.enabled);
}

function idpProvider() {
  return normalizeIdpProvider(config.Idp.Provider ?? config.Idp.provider ?? 'SAML2');
}

function normalizeIdpProvider(value) {
  const normalized = String(value ?? 'SAML2').trim().toLowerCase();
  if (['oauth2', 'oauth', 'oidc', 'openidconnect'].includes(normalized)) {
    return 'oauth2';
  }
  if (['ldap', 'ldaps', 'msad', 'ad', 'active-directory', 'activedirectory'].includes(normalized)) {
    return 'ldap';
  }
  return 'saml2';
}

function idpLoginRoute() {
  return {
    saml2: '/auth/saml2/login',
    oauth2: '/auth/oauth2/login',
    ldap: '/api/auth/login'
  }[idpProvider()] ?? '/auth/saml2/login';
}

function assertIdpProvider(provider) {
  if (idpProvider() !== provider) {
    throw httpError(409, 'idp_provider_mismatch', `Configured IdP provider is ${idpProvider()}.`);
  }
}

function resolveLdapSettings(idp) {
  const settings = normalizeLdapSettingsPayload({}, idp.Ldap);
  if (isBlank(settings.host)) {
    throw httpError(500, 'ldap_not_configured', 'LDAP host is not configured.');
  }
  if (isBlank(settings.baseDn) && isBlank(settings.userSearchBase)) {
    throw httpError(500, 'ldap_not_configured', 'LDAP baseDn or userSearchBase is not configured.');
  }

  return settings;
}

function normalizeLdapProtocol(value) {
  return String(value ?? 'ldap').trim().toLowerCase() === 'ldaps' ? 'ldaps' : 'ldap';
}

function configValue(section, pascalName) {
  const camelName = `${pascalName[0].toLowerCase()}${pascalName.slice(1)}`;
  return !isBlank(section?.[pascalName]) ? section[pascalName] : (section?.[camelName] ?? '');
}

async function readConfiguredPem(value, path) {
  if (!isBlank(value)) {
    return String(value).replaceAll('\\n', '\n');
  }

  if (isBlank(path)) {
    return '';
  }

  const fullPath = resolveServiceFile(path);
  return (await readFile(fullPath, 'utf8')).replaceAll('\\n', '\n');
}

function normalizePemList(value) {
  const items = Array.isArray(value) ? value : [value];
  return items
    .flatMap(item => normalizeStringArray(item))
    .map(item => normalizePem(item, 'CERTIFICATE'))
    .filter(item => !isBlank(item));
}

function normalizePem(value, label) {
  if (isBlank(value)) {
    return '';
  }

  const text = String(value).replaceAll('\\n', '\n').trim();
  if (text.includes('-----BEGIN ')) {
    return text;
  }

  const compact = text.replace(/\s+/g, '');
  const lines = compact.match(/.{1,64}/g) ?? [compact];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

function firstProfileValue(profile, names) {
  for (const name of names.filter(item => !isBlank(item))) {
    if (name === 'nameID') {
      return profile.nameID;
    }

    const value = profile[name];
    if (Array.isArray(value) && value.length > 0) {
      return value[0];
    }

    if (!isBlank(value)) {
      return value;
    }
  }

  return null;
}

function normalizeStringArray(value) {
  if (Array.isArray(value)) {
    return value.flatMap(item => normalizeStringArray(item));
  }

  if (isBlank(value)) {
    return [];
  }

  return String(value)
    .split(/[;,]/)
    .map(item => item.trim())
    .filter(item => item.length > 0);
}

function firstClaimValue(claims, names) {
  for (const name of names.filter(Boolean)) {
    const value = claims?.[name];
    if (!isBlank(value)) {
      return Array.isArray(value) ? value[0] : value;
    }
  }

  return null;
}

function renderTemplate(template, values) {
  return String(template ?? '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_, key) => values[key] ?? '');
}

function ldapEscape(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\5c')
    .replace(/\*/g, '\\2a')
    .replace(/\(/g, '\\28')
    .replace(/\)/g, '\\29')
    .replace(/\0/g, '\\00');
}

function ldapFirstValue(value) {
  if (Array.isArray(value)) {
    return value[0] ?? '';
  }
  return value ?? '';
}

function ldapEntryDn(entry) {
  return ldapFirstValue(entry?.dn) || ldapFirstValue(entry?.distinguishedName) || ldapFirstValue(entry?.objectName);
}

function findXmlNode(node, wantedName) {
  if (!node || typeof node !== 'object') {
    return null;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findXmlNode(item, wantedName);
      if (found) {
        return found;
      }
    }
    return null;
  }

  for (const [key, value] of Object.entries(node)) {
    if (localXmlName(key) === wantedName) {
      return value;
    }
  }

  for (const value of Object.values(node)) {
    const found = findXmlNode(value, wantedName);
    if (found) {
      return found;
    }
  }

  return null;
}

function xmlChildren(node, wantedName) {
  if (!node || typeof node !== 'object') {
    return [];
  }

  const items = [];
  for (const [key, value] of Object.entries(node)) {
    if (localXmlName(key) === wantedName) {
      items.push(...(Array.isArray(value) ? value : [value]));
    }
  }

  return items;
}

function xmlAttributes(node) {
  return node?.$ ?? {};
}

function xmlText(node) {
  if (typeof node === 'string') {
    return node;
  }

  if (Array.isArray(node)) {
    return xmlText(node[0]);
  }

  return node?._ ?? '';
}

function localXmlName(name) {
  return String(name).includes(':') ? String(name).split(':').pop() : String(name);
}

function preferredSamlBindingLocation(services) {
  const preferred = services.find(service => String(xmlAttributes(service).Binding ?? '').includes('HTTP-Redirect'))
    ?? services.find(service => String(xmlAttributes(service).Binding ?? '').includes('HTTP-POST'))
    ?? services[0];
  return xmlAttributes(preferred).Location ?? '';
}

function equalsIgnoreCase(left, right) {
  return String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase();
}

function compareText(left, right) {
  return String(left ?? '').localeCompare(String(right ?? ''), undefined, { sensitivity: 'base' });
}

function normalizeToken(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }

  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function stringOrDefault(value, fallback) {
  return isBlank(value) ? fallback : String(value).trim();
}

function cmdbuildTraversalMaxDepth(value) {
  return clampInt(value, 2, 2, 5);
}

function cmdbuildCatalogSyncTimeoutSeconds(value = config?.Cmdbuild?.Catalog?.SyncTimeoutSeconds) {
  return clampInt(value, 300, 60, 1800);
}

function sleep(ms) {
  return new Promise(resolvePromise => {
    setTimeout(resolvePromise, ms);
  });
}

function requireString(object, property, errors) {
  if (isBlank(object?.[property])) {
    errors.push(`${property} is required.`);
  }
}

function requireObject(object, property, errors) {
  if (!isPlainObject(object?.[property])) {
    errors.push(`${property} object is required.`);
  }
}

function requireArray(object, property, errors) {
  if (!Array.isArray(object?.[property]) || object[property].length === 0) {
    errors.push(`${property} array is required.`);
  }
}

function requireArrayProperty(object, property, errors) {
  if (!Array.isArray(object?.[property])) {
    errors.push(`${property} array is required.`);
  }
}

function setPath(target, path, value) {
  let current = target;
  for (const part of path.slice(0, -1)) {
    current[part] ??= {};
    current = current[part];
  }
  current[path.at(-1)] = value;
}

function parseEnvValue(value) {
  if (value === 'true') {
    return true;
  }

  if (value === 'false') {
    return false;
  }

  if (/^\d+$/.test(value)) {
    return Number(value);
  }

  return value;
}

process.on('unhandledRejection', error => {
  logger.error('Unhandled promise rejection', {}, error);
});
