# cmdb2monitoring

Release version is stored in root `VERSION`. Before the first versioned handoff,
the UI displays `0.0.0.0`; release images receive the same `VERSION` value during
the canonical image build.

Local .NET development environment is installed in `.dotnet`.
The repository wrapper also keeps .NET CLI state and NuGet packages inside this workspace, which makes it work without a global SDK installation.

## Usage

Run .NET commands through the repository wrapper:

```bash
./scripts/dotnet --info
./scripts/dotnet build
```

## Services

- `cmdbwebhooks2kafka`: receives CMDBuild webhook payloads on `POST /webhooks/cmdbuild` and publishes normalized events to Kafka.
- `cmdbdependencies2kafka`: deployed by default. Supply a dedicated `DEPENDENCIES_ADMIN_TOKEN` at deployment. Related-card recalculation is initially off and can be enabled in the UI without a restart. See [setup and operation](PROJECT_DOCUMENTATION.en.md#related-card-recalculation).
- `cmdbkafka2zabbix`: reads CMDB events from Kafka, applies JSON/T4 conversion rules including `hostProfiles[]`, and publishes one or more Zabbix JSON-RPC requests.
- `zabbixrequests2api`: reads Zabbix JSON-RPC requests from Kafka, validates them, calls Zabbix API, and publishes responses.
- `zabbixbindings2cmdbuild`: reads Zabbix binding events and writes `zabbix_main_hostid` / `ZabbixHostBinding` back to CMDBuild.
- `monitoring-ui-api`: Node.js frontend/backend-for-frontend for dashboard, live processing-queue thermometers, Events Kafka browser, rules validate/dry-run/browser save-as, Conversion Rules Management edit/delete, [SAML2/OIDC/LDAP authorization with shared group mapping](SYSTEM_ADMIN_GUIDE.en.md), and CMDBuild/Zabbix catalog sync.

[Zabbix host lifecycle](SYSTEM_ADMIN_GUIDE.en.md#zabbix-host-lifecycle): configure CI deletion and lost eligibility separately. Deletion on lost eligibility requires admin approval and a fresh profile check. The writer, dependency worker and UI share a dedicated `DEPENDENCIES_ADMIN_TOKEN`.

Dev HTTP ports:

- `cmdbwebhooks2kafka`: `http://localhost:5080`, bind `0.0.0.0:5080`. Configure the CMDBuild-reachable receiver URL in `monitoring-ui-api` Runtime settings before managing webhooks.
- `cmdbkafka2zabbix`: `http://localhost:5081`.
- `zabbixrequests2api`: `http://localhost:5082`.
- `zabbixbindings2cmdbuild`: `http://localhost:5083`.
- `cmdbdependencies2kafka`: `http://127.0.0.1:5084` (development only).
- `monitoring-ui-api`: `http://localhost:5090`.

Tested dev compatibility:

- CMDBuild `4.2.x` with REST API v4 and flat webhook JSON.
- Zabbix `7.0.25` through JSON-RPC `/api_jsonrpc.php`.
- Apache Kafka `3.9.2`.
- .NET SDK `10.0.203`, target `net10.0`.
- Node.js `>=22` for `monitoring-ui-api`.

Expected compatibility is contract-based: CMDBuild `4.2.x` with REST v4, Zabbix `7.0.x LTS`, and Kafka `3.x` after environment smoke checks. See `TZ_cmdb2monitoring.txt` and `PROJECT_DOCUMENTATION.md` for the compatibility matrix.

Service settings live in each service `appsettings.json` / `appsettings.Development.json`.
For a container running in Docker network `cmdbuild_default`, override Kafka with:

```bash
Kafka__BootstrapServers=kafka:29092
```

Or source the environment once in the current shell:

```bash
source scripts/dotnet-env.sh
dotnet --info
```

## Documentation

- `CHANGELOG.md`: release history and version notes.
- `PROJECT_DOCUMENTATION.md` / `PROJECT_DOCUMENTATION.en.md`: full project operations and configuration guide.
- `SYSTEM_ADMIN_GUIDE.md` / `SYSTEM_ADMIN_GUIDE.en.md`: system administrator checklist for runtime settings, CMDBuild/Zabbix preparation, webhooks, bindings, and operational risks.
- `RULE_DEVELOPER_GUIDE.md` / `RULE_DEVELOPER_GUIDE.en.md`: rule developer workflow for host profiles, leaf paths, dynamic tags/groups, suppression, update behavior, and webhook checks.
- `CMDBUILD_REST_API_INTEGRATION.md` / `CMDBUILD_REST_API_INTEGRATION.en.md`: CMDBuild REST API endpoints, permissions, and integration notes used by the product.
- `DEPLOYMENT_LOCAL_REGISTRY.md` / `DEPLOYMENT_LOCAL_REGISTRY.en.md`: build and deployment guide for publishing microservice/UI images to a local Docker registry.
- `TZ_cmdb2monitoring.txt` / `TZ_cmdb2monitoring.en.txt`: project technical specification.
- `TEST_PLAN_MAPPING_EDITOR.md` / `TEST_PLAN_MAPPING_EDITOR.en.md`: conversion rules editor and demo E2E test plan.
- `must.md` / `must.en.md`: mandatory development agreements.
- `aa/`: architecture artifacts, AsyncAPI/OpenAPI, maps, diagrams, and configuration documentation.
- `aa/configuration-files.md`: what to configure in each microservice and when.
- `.github/workflows/ci.yml` and `.gitlab-ci.yml`: equivalent CI gates for GitHub Actions and GitLab CI.
- `aa/schemas/`: JSON Schema contracts for Kafka messages, DLQ payloads, and conversion rules.

## Production Runtime

Production Docker Compose is defined in `deploy/compose.production.yml`; start from `deploy/production.env.example`, fill real endpoints and secret references, then validate with:

```bash
./scripts/validate-production-runtime.sh
docker compose --env-file deploy/production.env.example -f deploy/compose.production.yml config
```

`monitoring-ui-api` reads dashboard health endpoints from `MONITORING_UI_HEALTH_ENDPOINTS_JSON` before startup. Production requires all four declared internal Compose services on their DNS names and port `8080`; `localhost:5080..5083` is development-only. Paths and token env references remain configurable in the deployment `.env` without source changes.

CMDBuild ETL webhook URL is stored in `monitoring-ui-api` Runtime settings, not in Compose env. An empty value permits BFF startup but blocks webhook plan, export, and apply. Set an HTTP(S) URL reachable from CMDBuild that ends with `/webhooks/cmdbuild`; Production rejects loopback, unspecified hosts, credentials, query parameters, and fragments. After changing it, the UI offers to rebuild the managed-webhook plan and never applies the plan automatically. Compose DNS is valid only in a separately declared shared-network deployment overlay that also contains CMDBuild.

Observability artifacts are under `deploy/observability/`. Validate them with:

```bash
./scripts/validate-observability.sh
node scripts/live-smoke.mjs --dry-run
```

Architecture artifacts under `aa/` are not translated by default. Non-architecture documentation changes must update the English companion file in the same change.

## Checks

Use Node.js >=22.13 for the SQLite-backed dependency worker.

```bash
npm ci --prefix src/monitoring-ui-api
npm ci --prefix src/cmdbdependencies2kafka
./scripts/test-configs.sh
./scripts/dotnet build src/cmdbwebhooks2kafka/cmdbwebhooks2kafka.csproj
./scripts/dotnet build src/cmdbkafka2zabbix/cmdbkafka2zabbix.csproj
./scripts/dotnet build src/zabbixrequests2api/zabbixrequests2api.csproj
./scripts/dotnet build src/zabbixbindings2cmdbuild/zabbixbindings2cmdbuild.csproj
./scripts/dotnet run --project tests/zabbixbindings/zabbixbindings.csproj
npm --prefix src/monitoring-ui-api test
./scripts/validate-production-runtime.sh
node scripts/validate-dependencies-runtime.mjs
./scripts/validate-observability.sh
```

Optional broker test: run `node src/cmdbdependencies2kafka/test/broker.mjs` only inside an isolated test network with a disposable plaintext broker at `127.0.0.1:9092`. It creates temporary topics and groups. Do not point it at a shared broker.

Run the frontend slice:

```bash
cd src/monitoring-ui-api
npm install
npm start
```
