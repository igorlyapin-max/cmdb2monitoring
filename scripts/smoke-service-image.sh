#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="${IMAGE:?set IMAGE}"
service="${SERVICE:?set SERVICE}"
container="cmdb2monitoring-image-smoke-${service}-$$"
port="${PORT:-8080}"

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]] && docker container inspect "$container" >/dev/null 2>&1; then
    docker logs "$container" >&2 || true
  fi
  docker rm -f "$container" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

if [[ "$service" == "cmdbdependencies2kafka" ]]; then
  # Fresh, disabled index: no broker, CMDBuild, token, host port or shared state.
  expected="${EXPECTED_PROVENANCE:-verified}"
  case "$expected" in
    verified) state=clean ;;
    unverified-local) state=dirty-or-unverified ;;
    *) echo "Invalid expected provenance" >&2; exit 1 ;;
  esac
  image_id="$(docker image inspect --format '{{.Id}}' "$image")"
  docker run --detach --network none --name "$container" \
    --mount "type=bind,source=$ROOT_DIR/rules,target=/app/rules,readonly" \
    --env RULES_PATH=/app/rules/cmdbuild-to-zabbix-host-create.production-empty.json \
    --env DEPENDENCIES_ADMIN_TOKEN= "$image" >/dev/null
  [[ "$(docker inspect --format '{{.Image}}' "$container")" == "$image_id" ]]
  docker exec -i "$container" node --input-type=module - "$expected" "$state" <<'NODE'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
const [, , provenance, state] = process.argv;
const get = path => fetch('http://127.0.0.1:8080' + path, {signal:AbortSignal.timeout(2000)});
assert.equal(process.getuid(), 10001);
JSON.parse(fs.readFileSync(process.env.RULES_PATH, 'utf8'));
const version = fs.readFileSync('/app/VERSION', 'utf8').trim();
for (let i = 0; i < 30; i++) {
  if ((await get('/ready').catch(() => null))?.ok) break;
  await wait(500);
}
for (const path of ['/health', '/ready']) {
  const response = await get(path);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.applicationVersion, version);
  assert.equal(body.gitRevision, process.env.GIT_REVISION);
  assert.equal(body.buildProvenance, provenance);
  assert.equal(body.sourceState, state);
}
assert.ok(fs.statSync('/app/state/dependencies.sqlite').isFile());
assert.equal((await get('/admin/status')).status, 401);
const metrics = await get('/metrics');
assert.equal(metrics.status, 200);
const text = await metrics.text();
assert.match(text, /^dependency_index_ready 0$/m);
assert.match(text, /^dependency_queue_depth 0$/m);
NODE
  echo "$service isolated image smoke passed"
  exit 0
fi

run_args=(
  --detach
  --name "$container"
  --publish "127.0.0.1::${port}"
  --env ASPNETCORE_ENVIRONMENT=Development
)
if [[ "$service" == cmdbkafka2zabbix || "$service" == zabbixbindings2cmdbuild ]]; then
  # Image checks never use an operator's CMDBuild credentials.
  Cmdbuild__Password="$(openssl rand -hex 32)"
  export Cmdbuild__Password
  run_args+=(--env Cmdbuild__Password)
fi
if [[ "$service" == "cmdbkafka2zabbix" ]]; then
  run_args+=(
    --mount "type=bind,source=${ROOT_DIR}/rules,target=/app/rules,readonly"
    --env ConversionRules__BaseDirectory=/app
    --env ConversionRules__RepositoryPath=/app
    --env ConversionRules__RulesFilePath=rules/cmdbuild-to-zabbix-host-create.json
  )
elif [[ "$service" == "monitoring-ui-api" ]]; then
  port=5090
  run_args=(
    --detach
    --name "$container"
    --publish "127.0.0.1::${port}"
    --mount "type=bind,source=${ROOT_DIR}/rules,target=/app/rules,readonly"
    --env NODE_ENV=Development
    --env MONITORING_UI_HOST=0.0.0.0
    --env PORT=5090
    --env RULES_ACTIVE_BASE_DIRECTORY=/app
    --env RULES_ACTIVE_FILE_PATH=rules/cmdbuild-to-zabbix-host-create.json
    --env RULES_ACTIVE_WRITE_ENABLED=false
    --env MONITORING_UI_EVENTS_ENABLED=false
    --env MONITORING_UI_LOGS_ENABLED=false
  )
fi

docker run "${run_args[@]}" "$image" >/dev/null
host_port="$(docker port "$container" "${port}/tcp" | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p')"
[[ -n "$host_port" ]] || { echo "Cannot resolve published port for $service" >&2; exit 1; }

for _ in $(seq 1 30); do
  health="$(curl --fail --silent "http://127.0.0.1:${host_port}/health" || true)"
  ready="$(curl --fail --silent "http://127.0.0.1:${host_port}/ready" || true)"
  if [[ "$health" == *'"applicationVersion"'* && "$health" == *'"buildProvenance":"verified"'* && "$health" == *'"sourceState":"clean"'* && "$ready" == *'"status":"ready"'* ]]; then
    echo "$service image smoke passed"
    exit 0
  fi
  sleep 1
done

echo "$service image did not expose verified /health and /ready" >&2
exit 1
