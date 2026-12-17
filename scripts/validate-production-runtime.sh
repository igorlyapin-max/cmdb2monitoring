#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if (( $# )); then
  # Only the explicit production gate reads the effective Compose model from stdin.
  exec node "$ROOT_DIR/scripts/validate-dependencies-runtime.mjs" "$@"
fi
cd "$ROOT_DIR"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

require_file() {
  local path="$1"
  [[ -f "$path" ]] || fail "Missing required file: $path"
}

require_pattern() {
  local pattern="$1"
  local path="$2"
  local message="$3"
  grep -Eq "$pattern" "$path" || fail "$message"
}

reject_pattern() {
  local pattern="$1"
  local path="$2"
  local message="$3"
  if grep -Eq "$pattern" "$path"; then
    fail "$message"
  fi
}

COMPOSE_FILE="deploy/compose.production.yml"
SYSLOG_COMPOSE_FILE="deploy/compose.logging-syslog.yml"
SMOKE_COMPOSE_FILE="deploy/compose.monitoring-ui-smoke.yml"
ENV_EXAMPLE_FILE="deploy/production.env.example"
PRODUCTION_RULES_STARTER="rules/cmdbuild-to-zabbix-host-create.production-empty.json"
require_file "$COMPOSE_FILE"
require_file "$SYSLOG_COMPOSE_FILE"
require_file "$SMOKE_COMPOSE_FILE"
require_file "$ENV_EXAMPLE_FILE"
require_file "$PRODUCTION_RULES_STARTER"

reject_pattern "^[[:space:]]*logging:" "$COMPOSE_FILE" "Base production compose must not force a Docker logging driver."
reject_pattern "syslog-address:|DOCKER_LOG_DRIVER|SYSLOG_ADDRESS" "$COMPOSE_FILE" "Base production compose must not contain syslog logging settings."
require_pattern "^x-syslog-logging:" "$SYSLOG_COMPOSE_FILE" "Syslog overlay must declare its shared logging configuration."
require_pattern "driver: syslog" "$SYSLOG_COMPOSE_FILE" "Syslog overlay must use the syslog Docker logging driver."
require_pattern "syslog-address: \\$\\{SYSLOG_ADDRESS:\\?set SYSLOG_ADDRESS" "$SYSLOG_COMPOSE_FILE" "Syslog overlay must require an explicit syslog address."
require_pattern "tag: \"cmdb2monitoring.\\{\\{.Name\\}\\}\"" "$SYSLOG_COMPOSE_FILE" "Syslog overlay must tag service logs."
[[ "$(grep -Ec '^[[:space:]]+logging: \*syslog_logging$' "$SYSLOG_COMPOSE_FILE")" -eq 7 ]] || fail "Syslog overlay must configure every production service and init job."
require_pattern "DEPENDENCIES_ADMIN_TOKEN:\\?" "$COMPOSE_FILE" "Compose must require a dedicated dependency admin token."
require_pattern "^DEPENDENCIES_ADMIN_TOKEN=$" "$ENV_EXAMPLE_FILE" "Do not ship a usable dependency admin token."
require_file "deploy/dockerfiles/cmdbdependencies2kafka.Dockerfile"
require_file "scripts/validate-dependencies-runtime.mjs"
node --test scripts/dependencies-log-sink.test.mjs
require_pattern "npm ci --omit=dev" "deploy/dockerfiles/cmdbdependencies2kafka.Dockerfile" "Dependency image must install locked production packages."
require_pattern "node:sqlite" "deploy/dockerfiles/cmdbdependencies2kafka.Dockerfile" "Dependency image must verify SQLite support."
require_pattern "^  cmdbdependencies2kafka$" "scripts/build-local-registry-images.sh" "GKM delivery must include the dependency worker."
require_pattern "npm --prefix src/cmdbdependencies2kafka test" "scripts/test-configs.sh" "Repository tests must exercise the dependency worker."
require_pattern "tests/dependencycontracts/dependencycontracts.csproj" "scripts/test-configs.sh" "Repository tests must exercise .NET dependency contracts."
for ci in .github/workflows/ci.yml .gitlab-ci.yml; do
  require_pattern "npm ci --prefix src/cmdbdependencies2kafka" "$ci" "$ci must install the worker before running tests."
  require_pattern "node:sqlite" "$ci" "$ci must check the Node SQLite runtime."
  require_pattern "scripts/test-configs.sh" "$ci" "$ci must run repository tests."
  require_pattern "scripts/validate-dependencies-runtime.mjs" "$ci" "$ci must validate standard dependency deployment."
  require_pattern "SERVICE=cmdbdependencies2kafka .*scripts/smoke-service-image.sh" "$ci" "$ci must smoke the dependency image."
done
require_pattern "/ready" "$COMPOSE_FILE" "Production compose healthchecks must call /ready."
require_pattern "Worker__ReplicaMode: SingleActive" "$COMPOSE_FILE" "Production compose must pin workers to SingleActive mode."
require_pattern "ProcessingState__BaseDirectory: /app" "$COMPOSE_FILE" "Production compose must keep worker state inside /app."
require_pattern "cmdbkafka2zabbix-state:/app/state" "$COMPOSE_FILE" "cmdbkafka2zabbix must persist /app/state."
require_pattern "zabbixrequests2api-state:/app/state" "$COMPOSE_FILE" "zabbixrequests2api must persist /app/state."
require_pattern "zabbixbindings2cmdbuild-state:/app/state" "$COMPOSE_FILE" "zabbixbindings2cmdbuild must persist /app/state."
require_pattern "monitoring-ui-state:/app/state" "$COMPOSE_FILE" "monitoring-ui-api must persist /app/state."
require_pattern "monitoring-ui-data:/app/data" "$COMPOSE_FILE" "monitoring-ui-api must persist /app/data."
require_pattern "^  monitoring-ui-storage-init:" "$COMPOSE_FILE" "Production compose must initialize monitoring-ui-api state and data volume ownership."
require_pattern "user: \"0:0\"" "$COMPOSE_FILE" "Data-volume initializer must run as root."
require_pattern "chown -R 10001:10001 /app/data /app/state" "$COMPOSE_FILE" "Storage initializer must assign the monitoring-ui-api runtime UID/GID."
require_pattern "groupadd --system --gid 10001 appgroup" "deploy/dockerfiles/monitoring-ui-api.Dockerfile" "monitoring-ui-api Dockerfile must declare the initializer group ID."
require_pattern "useradd --system --uid 10001 --gid appgroup" "deploy/dockerfiles/monitoring-ui-api.Dockerfile" "monitoring-ui-api Dockerfile must declare the initializer user ID."
require_pattern "monitoring-ui-storage-init:" "$COMPOSE_FILE" "monitoring-ui-api must depend on the storage initializer."
require_pattern "condition: service_completed_successfully" "$COMPOSE_FILE" "monitoring-ui-api must wait for the data-volume initializer."
require_pattern "CMDB_WEBHOOK_BEARER_TOKEN:\\?" "$COMPOSE_FILE" "Production compose must require CMDB webhook bearer token."
require_pattern "CMDBUILD_WEBHOOK_BEARER_TOKEN: .*CMDB_WEBHOOK_BEARER_TOKEN:\\?" "$COMPOSE_FILE" "Production UI must use the same deployment webhook token as the receiver."
require_pattern "RULES_RELOAD_TOKEN:\\?" "$COMPOSE_FILE" "Production compose must require rules reload token."
require_pattern "ConversionRules__RulesFilePath: .*CONVERSION_RULES_FILE_PATH.*production-empty" "$COMPOSE_FILE" "Production converter must use the centralized safe rules-file default."
require_pattern "RULES_FILE_PATH: .*CONVERSION_RULES_FILE_PATH.*production-empty" "$COMPOSE_FILE" "Production UI must use the centralized safe rules-file default."
require_pattern "RULES_ACTIVE_FILE_PATH: .*CONVERSION_RULES_FILE_PATH.*production-empty" "$COMPOSE_FILE" "Production UI active rules must use the centralized safe rules-file default."
require_pattern "MONITORING_UI_HEALTH_ENDPOINTS_JSON:" "$COMPOSE_FILE" "Production compose must configure health endpoints through one JSON environment variable."
require_pattern "MONITORING_UI_OUTBOUND_ALLOWED_HOSTS:" "$COMPOSE_FILE" "Production compose must require an outbound host allowlist."
require_pattern "http://cmdbwebhooks2kafka:8080/health" "$COMPOSE_FILE" "Production health endpoints must use Compose service DNS."
require_pattern "http://cmdbkafka2zabbix:8080/ready" "$COMPOSE_FILE" "Production converter readiness endpoint must use Compose service DNS."
require_pattern "http://zabbixrequests2api:8080/health" "$COMPOSE_FILE" "Production Zabbix request health endpoint must use Compose service DNS."
require_pattern "http://zabbixbindings2cmdbuild:8080/health" "$COMPOSE_FILE" "Production binding health endpoint must use Compose service DNS."
require_pattern "MONITORING_UI_RULES_RELOAD_TOKEN:" "$COMPOSE_FILE" "Production UI must receive its rules reload token through an environment variable."
require_pattern "RulesStatusTokenEnv" "$COMPOSE_FILE" "Production UI must resolve the converter status token through a dedicated environment reference."
require_pattern "MONITORING_UI_KAFKA_SASL_MECHANISM: \\$\\{KAFKA_SASL_MECHANISM:-Plain\\}" "$COMPOSE_FILE" "Production UI must receive the Kafka SASL mechanism."
require_pattern "MONITORING_UI_EVENTS_TOPICS_JSON:" "$COMPOSE_FILE" "Production UI must receive deployment-owned Event Browser topics."
require_pattern "CMDB_WEBHOOKS_DLQ_TOPIC" "$COMPOSE_FILE" "Production Event Browser must include the converter DLQ topic."
require_pattern "ZABBIX_REQUESTS_DLQ_TOPIC" "$COMPOSE_FILE" "Production Event Browser must include the Zabbix request DLQ topic."
require_pattern "ZABBIX_API_TOKEN:\\?" "$COMPOSE_FILE" "Production compose must require Zabbix API token or secret reference."
require_pattern "VERSION:\\?set VERSION from the release VERSION file" "$COMPOSE_FILE" "Production compose must require the release VERSION."
require_pattern "^VERSION=REPLACE_WITH_VERSION_FROM_ROOT_VERSION_FILE$" "$ENV_EXAMPLE_FILE" "Production env example must require the root VERSION value."
reject_pattern "DOCKER_LOG_DRIVER|SYSLOG_ADDRESS" "$ENV_EXAMPLE_FILE" "Production env example must not select a Docker logging driver."
require_pattern "^SECRETS_PROVIDER=None$" "$ENV_EXAMPLE_FILE" "Production env example must disable PAM/AAPM by default."
require_pattern "^CONVERSION_RULES_FILE_PATH=rules/cmdbuild-to-zabbix-host-create.production-empty.json$" "$ENV_EXAMPLE_FILE" "Production env example must default to the safe no-op rules starter."
require_pattern "^PAMURL=$" "$ENV_EXAMPLE_FILE" "Production env example must leave PAMURL empty in no-PAM mode."
require_pattern "^PAMTOKEN=$" "$ENV_EXAMPLE_FILE" "Production env example must leave PAMTOKEN empty in no-PAM mode."
require_pattern "^PAMUSERNAME=$" "$ENV_EXAMPLE_FILE" "Production env example must leave PAMUSERNAME empty in no-PAM mode."
require_pattern "^PAMPASSWORD=$" "$ENV_EXAMPLE_FILE" "Production env example must leave PAMPASSWORD empty in no-PAM mode."
require_pattern "^SASLPASSWORDSECRET=$" "$ENV_EXAMPLE_FILE" "Production env example must leave SASLPASSWORDSECRET empty in no-PAM mode."
require_pattern "^CMDB_WEBHOOKS_TOPIC=cmdbuild\\.webhooks$" "$ENV_EXAMPLE_FILE" "Production env example must declare the Event Browser pipeline topics."
require_pattern "^MONITORING_UI_LOG_TOPIC=monitoring-ui-api\\.logs$" "$ENV_EXAMPLE_FILE" "Production env example must declare the UI log topic."
require_pattern "^CMDB_WEBHOOK_BEARER_TOKEN=REPLACE_" "$ENV_EXAMPLE_FILE" "Production env example must use a safe webhook-token placeholder."
require_pattern "^ZABBIX_API_TOKEN=REPLACE_" "$ENV_EXAMPLE_FILE" "Production env example must use a safe Zabbix-token placeholder."
require_pattern "^MONITORING_UI_OUTBOUND_ALLOWED_HOSTS=cmdbuild\.example\.local,zabbix\.example\.local,idp\.example\.local,webhooks\.example\.local$" "$ENV_EXAMPLE_FILE" "Production env example must document the outbound host allowlist and webhook receiver."
require_pattern "^MONITORING_UI_REDIS_URL=$" "$ENV_EXAMPLE_FILE" "Production env example must not configure an unencrypted Redis URL."
if ! awk '/^[[:space:]]*#/ { next } tolower($0) ~ /(secret|aapm):\/\// { exit 1 }' "$ENV_EXAMPLE_FILE"; then
  fail "Production env example must not contain PAM/AAPM secret references in no-PAM mode."
fi

node - "$PRODUCTION_RULES_STARTER" <<'NODE'
const { readFileSync } = require('node:fs');
const rules = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if ((rules.source?.entityClasses ?? []).length !== 0) {
  throw new Error('Production rules starter must not declare CMDBuild classes.');
}
if (!Array.isArray(rules.eventRoutingRules) || rules.eventRoutingRules.some(route => route.publish !== false)) {
  throw new Error('Production rules starter must disable every event route.');
}
NODE

for dockerfile in deploy/dockerfiles/*.Dockerfile; do
  require_pattern "/ready" "$dockerfile" "$dockerfile healthcheck must call /ready."
  require_pattern "^FROM runtime AS gkm-runtime-canonical$" "$dockerfile" "$dockerfile must expose gkm-runtime-canonical for verified CI builds."
  require_pattern "^FROM runtime AS gkm-runtime$" "$dockerfile" "$dockerfile must expose gkm-runtime for unverified manual builds."
  require_pattern "BUILD_PROVENANCE=verified" "$dockerfile" "$dockerfile canonical target must mark verified provenance."
  require_pattern "BUILD_PROVENANCE=unverified-local" "$dockerfile" "$dockerfile manual target must mark unverified-local provenance."
  require_pattern "org\.opencontainers\.image\.version" "$dockerfile" "$dockerfile must publish OCI version identity."
  require_pattern "org\.opencontainers\.image\.revision" "$dockerfile" "$dockerfile must publish OCI revision identity."
  require_pattern "org\.opencontainers\.image\.provenance" "$dockerfile" "$dockerfile must publish OCI provenance identity."
  require_pattern "org\.opencontainers\.image\.source-state" "$dockerfile" "$dockerfile must publish OCI clean-source identity."
  require_pattern "USER appuser" "$dockerfile" "$dockerfile must end in non-root appuser."
  reject_pattern "addgroup --system|adduser --system" "$dockerfile" "$dockerfile must not use distro-specific addgroup/adduser wrappers."
  require_pattern "groupadd --system" "$dockerfile" "$dockerfile must create a deterministic system group."
  require_pattern "useradd --system.*--gid appgroup.*--no-create-home.*--shell /usr/sbin/nologin appuser" "$dockerfile" "$dockerfile must create a non-login system appuser without a home directory."
  reject_pattern "customer-ca|debian\.sources" "$dockerfile" "$dockerfile must not contain customer CA or package-source files."
done

require_pattern 'HEALTHCHECK .* CMD \["node", "/app/scripts/ready\.mjs"\]' "deploy/dockerfiles/monitoring-ui-api.Dockerfile" "Monitoring UI must run the Node readiness probe."
require_pattern 'test: \["CMD", "node", "/app/scripts/ready\.mjs"\]' "$COMPOSE_FILE" "Monitoring UI Compose must use the same Node probe."
require_pattern "const origin = 'http://127\.0\.0\.1:' \+ PORT;" "deploy/dockerfiles/node-ready.mjs" "Node probes must be loopback-only."

require_pattern "ARG NODE_RUNTIME_IMAGE=node:22-alpine" "deploy/dockerfiles/monitoring-ui-api.Dockerfile" "Monitoring UI must keep a configurable Node base image."
for dockerfile in deploy/dockerfiles/cmdbwebhooks2kafka.Dockerfile deploy/dockerfiles/cmdbkafka2zabbix.Dockerfile deploy/dockerfiles/zabbixrequests2api.Dockerfile deploy/dockerfiles/zabbixbindings2cmdbuild.Dockerfile; do
  require_pattern "ARG DOTNET_SDK_IMAGE=mcr.microsoft.com/dotnet/sdk:10.0" "$dockerfile" "$dockerfile must keep a configurable .NET SDK base image."
  require_pattern "ARG DOTNET_RUNTIME_IMAGE=mcr.microsoft.com/dotnet/aspnet:10.0" "$dockerfile" "$dockerfile must keep a configurable .NET runtime base image."
done

require_pattern "BUILD_TARGET" "scripts/build-local-registry-images.sh" "Image build helper must support an explicit target."
require_pattern "DELIVERY_MODE" "scripts/build-local-registry-images.sh" "Image build helper must distinguish manual and canonical delivery modes."
require_pattern "gkm-runtime-canonical" "scripts/build-local-registry-images.sh" "Canonical image helper must use gkm-runtime-canonical."
require_pattern "unverified-local" "scripts/build-local-registry-images.sh" "Manual image helper must mark local images as unverified."
require_file "scripts/smoke-service-image.sh"
require_file "scripts/smoke-rules-artifact-contract.sh"
require_file "scripts/verify-gkm-base-trust.sh"

require_pattern "npm --prefix src/monitoring-ui-api test" ".github/workflows/ci.yml" "GitHub CI must run full monitoring-ui-api tests."
require_pattern "npm --prefix src/monitoring-ui-api test" ".gitlab-ci.yml" "GitLab CI must run full monitoring-ui-api tests."
require_pattern "smoke-monitoring-ui-image.sh" ".gitlab-ci.yml" "GitLab CI must run the monitoring UI image smoke."
require_pattern "DELIVERY_MODE=canonical" ".gitlab-ci.yml" "GitLab GKM delivery must use canonical delivery mode."
require_pattern "docker compose --env-file deploy/production.env.example -f deploy/compose.production.yml config -q" ".github/workflows/ci.yml" "GitHub CI must validate base production Compose."
require_pattern "SYSLOG_ADDRESS=udp://127.0.0.1:514 docker compose" ".github/workflows/ci.yml" "GitHub CI must validate the syslog Compose overlay."
require_pattern "docker compose --env-file deploy/production.env.example -f deploy/compose.production.yml config -q" ".gitlab-ci.yml" "GitLab CI must validate base production Compose."
require_pattern "SYSLOG_ADDRESS=udp://127.0.0.1:514 docker compose" ".gitlab-ci.yml" "GitLab CI must validate the syslog Compose overlay."
require_file "scripts/smoke-monitoring-ui-image.sh"

echo "Production template validation passed. Deployment sink not checked; use --production with Compose JSON."
