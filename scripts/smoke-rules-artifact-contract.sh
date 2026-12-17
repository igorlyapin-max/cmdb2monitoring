#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

project="rules-artifact-contract-$$"
compose_file="deploy/compose.rules-artifact-contract.yml"
rules_dir="$(mktemp -d)"
token="rules-artifact-contract-token"
ui_image="cmdb2monitoring/monitoring-ui-api:rules-artifact-contract"
converter_image="cmdb2monitoring/cmdbkafka2zabbix:rules-artifact-contract"
writer_image="cmdb2monitoring/zabbixrequests2api:rules-artifact-contract"
rules_artifact_path="$rules_dir/cmdbuild-to-zabbix-host-create.json"

phase() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

compose() {
  docker compose --project-name "$project" --file "$compose_file" "$@"
}

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    compose logs --no-color >&2 || true
  fi
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$rules_dir"
  exit "$status"
}
trap cleanup EXIT

cp -a rules/. "$rules_dir/"
cp tests/identity-rules-overlay.json "$rules_dir/"
chmod -R a+rwx "$rules_dir"

export RULES_ARTIFACT_UI_IMAGE="$ui_image"
export RULES_ARTIFACT_CONVERTER_IMAGE="$converter_image"
export RULES_ARTIFACT_WRITER_IMAGE="$writer_image"
export RULES_ARTIFACT_RULES_HOST_PATH="$rules_dir"
export RULES_ARTIFACT_TOKEN="$token"

phase 'build contract images'
docker build --target gkm-runtime -f deploy/dockerfiles/monitoring-ui-api.Dockerfile -t "$ui_image" .
docker build --target gkm-runtime -f deploy/dockerfiles/cmdbkafka2zabbix.Dockerfile -t "$converter_image" .
docker build --target gkm-runtime -f deploy/dockerfiles/zabbixrequests2api.Dockerfile -t "$writer_image" .

phase 'validate contract compose topology'
compose config -q
phase 'start UI and converter with one rules mount'
compose up --detach

phase 'create isolated Kafka topics'
for _ in $(seq 1 30); do
  if compose exec --no-TTY kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --list >/dev/null 2>&1; then
    for topic in rules-artifact-input rules-artifact-output rules-artifact-dlq writer-bindings writer-output; do
      compose exec --no-TTY kafka /opt/kafka/bin/kafka-topics.sh \
        --bootstrap-server kafka:9092 --create --if-not-exists --topic "$topic" --partitions 1 --replication-factor 1
    done
    break
  fi
  sleep 1
done

if ! compose exec --no-TTY kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --describe --topic rules-artifact-input >/dev/null 2>&1; then
  echo 'Kafka broker did not become ready.' >&2
  exit 1
fi

ready=false
for _ in $(seq 1 30); do
  if compose exec --no-TTY monitoring-ui-api node /app/scripts/ready.mjs \
    && compose exec --no-TTY monitoring-ui-api node --input-type=module -e '
      const r = await fetch("http://cmdbkafka2zabbix:8080/ready", {redirect:"error", signal:AbortSignal.timeout(4000)});
      if (!r.ok || (await r.json()).status !== "ready") process.exitCode = 1;
    '; then
    ready=true
    break
  fi
  sleep 1
done

if [[ "$ready" != true ]]; then
  echo 'UI or converter did not become ready.' >&2
  exit 1
fi

phase 'publish active rules and verify the loaded converter artifact'
compose exec --no-TTY monitoring-ui-api sh -ec '
  password="$(sed -n "s/^password=//p" /app/state/bootstrap-admin-password.txt)"
  node -e '\''
    const password = process.argv[1];
    const login = await fetch("http://127.0.0.1:5090/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password })
    });
    if (!login.ok) throw new Error(`login failed: ${login.status}`);
    const session = await login.json();
    const cookie = login.headers.get("set-cookie");
    const current = await fetch("http://127.0.0.1:5090/api/rules/current", { headers: { cookie } });
    if (!current.ok) throw new Error(`rules read failed: ${current.status}`);
    const document = await current.json();
    const fs = await import("node:fs");
    document.content = JSON.parse(fs.readFileSync("/app/rules/cmdbuild-to-zabbix-host-create.production-empty.json"));
    Object.assign(document.content, JSON.parse(fs.readFileSync("/app/rules/identity-rules-overlay.json")));
    document.content.source.entityClasses = ["Server"];
    for (const route of document.content.eventRoutingRules) route.publish = route.eventType !== "delete";
    document.content.rulesVersion = "rules-artifact-contract-e2e";
    const publish = await fetch("http://127.0.0.1:5090/api/rules/publish", {
      method: "POST",
      headers: { "content-type": "application/json", cookie, "x-csrf-token": session.csrfToken },
      body: JSON.stringify({ rules: document.content, expectedRevision: document.revision })
    });
    const result = await publish.json();
    if (!publish.ok || result.applied !== true) throw new Error(`publish did not apply: ${JSON.stringify(result)}`);
    if (result.converterStatus?.expectedSha256 !== result.converterStatus?.actualSha256) throw new Error("converter SHA-256 differs from UI artifact");
    if (result.resolvedPath !== "/app/rules/cmdbuild-to-zabbix-host-create.json") throw new Error(`unexpected UI path: ${result.resolvedPath}`);
    if (result.converterStatus?.location !== "/app/rules/cmdbuild-to-zabbix-host-create.json") throw new Error(`unexpected converter path: ${result.converterStatus?.location}`);
  '\'' "$password"
'

phase 'validate candidate authorization and reject invalid input before reload'
compose exec --no-TTY monitoring-ui-api node -e '
  const url = "http://cmdbkafka2zabbix:8080/admin/rules-validate";
  const options = { method: "POST", headers: { "content-type": "application/json" }, body: "{invalid" };
  if ((await fetch(url, options)).status !== 401) throw new Error("expected validation auth");
  options.headers.authorization = "Bearer " + process.argv[1];
  const result = await fetch(url, options);
  if (result.status !== 422 || (await result.json()).stage !== "parse_json") throw new Error("expected invalid JSON");
  const candidate = JSON.parse((await import("node:fs")).readFileSync("/app/rules/cmdbuild-to-zabbix-host-create.json"));
  candidate.defaults.tags.push({ tag: "cmdb2monitoring.identity", value: "override" });
  const schema = await fetch(url, { ...options, body: JSON.stringify(candidate) });
  if (schema.status !== 422 || (await schema.json()).stage !== "validate_schema") throw new Error("reserved tag accepted");
' "$token"

phase 'verify missing rules artifact returns a safe diagnostic code'
compose exec --no-TTY monitoring-ui-api node -e '
  const response = await fetch("http://cmdbkafka2zabbix:8080/admin/rules-status");
  if (response.status !== 401) throw new Error(`expected unauthenticated 401, got ${response.status}`);
'
cp "$rules_artifact_path" "$rules_dir/.rules-artifact-backup.json"
rm "$rules_artifact_path"
compose exec --no-TTY monitoring-ui-api node -e '
  const token = process.argv[1];
  const response = await fetch("http://cmdbkafka2zabbix:8080/admin/rules-status", {
    headers: { authorization: `Bearer ${token}` }
  });
  const body = await response.json();
  if (response.status !== 503) throw new Error(`expected 503, got ${response.status}`);
  if (body.code !== "rules_file_missing") throw new Error(`unexpected diagnostic code: ${body.code}`);
  if (JSON.stringify(body).includes("/app/rules")) throw new Error("rules path leaked through HTTP response");
' "$token"
mv "$rules_dir/.rules-artifact-backup.json" "$rules_artifact_path"

phase 'verify unreadable rules artifact returns a safe diagnostic code and structured log'
chmod 000 "$rules_artifact_path"
compose exec --no-TTY monitoring-ui-api node -e '
  const token = process.argv[1];
  const response = await fetch("http://cmdbkafka2zabbix:8080/admin/rules-status", {
    headers: { authorization: `Bearer ${token}` }
  });
  const body = await response.json();
  if (response.status !== 503) throw new Error(`expected 503, got ${response.status}`);
  if (body.code !== "rules_file_unreadable") throw new Error(`unexpected diagnostic code: ${body.code}`);
  if (JSON.stringify(body).includes("/app/rules")) throw new Error("rules path leaked through HTTP response");
' "$token"
compose logs --no-color cmdbkafka2zabbix | grep -F 'rules_file_unreadable' | grep -F 'read_file' | grep -F 'exception type'
chmod a+rwx "$rules_artifact_path"

phase 'prove worker consumed the published artifact through Kafka'
printf '%s\n' '{"source":"cmdbuild","eventType":"create","entityId":"2001","className":"Server","payload":{"id":"2001","className":"Server","code":"srv-01","ip_address":"192.0.2.10"}}' | compose exec --no-TTY kafka /opt/kafka/bin/kafka-console-producer.sh \
  --bootstrap-server kafka:9092 --topic rules-artifact-input
output_payload="$(compose exec --no-TTY kafka /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server kafka:9092 --topic rules-artifact-output --from-beginning --max-messages 1 --timeout-ms 30000)"
printf '%s' "$output_payload" | node -e '
  const message = JSON.parse(require("node:fs").readFileSync(0));
  const key = JSON.stringify(["rules-contract", "Server", "2001", "main"]);
  const identity = "v1:" + require("node:crypto").createHash("sha256").update(key).digest("hex");
  if (message.cmdb2monitoring.identity !== identity || message.params.host !== "srv-01") throw new Error("invalid identity");
  if (message.params.templates.length !== 1 || message.params.templates[0].templateid !== "10001") throw new Error("invalid firstMatch result");
'
printf '%s\n' '{invalid-json' | compose exec --no-TTY kafka /opt/kafka/bin/kafka-console-producer.sh \
  --bootstrap-server kafka:9092 --topic rules-artifact-input
dlq_payload="$(compose exec --no-TTY kafka /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server kafka:9092 --topic rules-artifact-dlq --from-beginning --max-messages 1 --timeout-ms 15000)"
printf '%s' "$dlq_payload" | node -e '
  let payload = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", chunk => { payload += chunk; });
  process.stdin.on("end", () => {
    const message = JSON.parse(payload.trim());
    if (message.service !== "cmdbkafka2zabbix") throw new Error("unexpected DLQ service");
    if (message.errorCode !== "invalid_json") throw new Error("worker did not process invalid Kafka payload");
    if (message.rulesVersion !== "rules-artifact-contract-e2e") throw new Error("worker did not use the published rules artifact");
  });
'

phase 'replay create after missing CMDB binding'
printf '%s\n' "$output_payload" | compose exec --no-TTY kafka /opt/kafka/bin/kafka-console-producer.sh \
  --bootstrap-server kafka:9092 --topic rules-artifact-output
bindings="$(compose exec --no-TTY kafka /opt/kafka/bin/kafka-console-consumer.sh \
  --bootstrap-server kafka:9092 --topic writer-bindings --from-beginning --max-messages 2 --timeout-ms 20000)"
printf '%s' "$bindings" | node -e '
  const rows = require("node:fs").readFileSync(0, "utf8").trim().split("\n").map(line => JSON.parse(line));
  if (rows.length !== 2 || rows.some(row => row.zabbixHostId !== "20001" || row.hostProfile !== "main" || row.sourceCardId !== "2001"))
    throw new Error("Expected two bindings for the same card, profile and host");
'
compose exec --no-TTY monitoring-ui-api node -e '
  if (await (await fetch("http://mock:8081/count")).text() !== "1") throw new Error("Expected exactly one host.create");
'
phase 'rules artifact Kafka consumer contract smoke passed'
