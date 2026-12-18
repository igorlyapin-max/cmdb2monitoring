# cmdb2monitoring Project Documentation

Documentation version: `0.8.0`.
Last updated: 2026-05-05.

## ASPM update

See the [ASPM disposition register](aa/security/aspm-2026-12-17.md). For Development set
`Cmdbuild__Password` separately for the converter and writeback or supply a JSON object with
the key `Cmdbuild:Password` via stdin to `./scripts/dotnet user-secrets set --project src/cmdbkafka2zabbix`
and separately for `src/zabbixbindings2cmdbuild`. Never use command-line password arguments.
Environment takes precedence. User Secrets are not encrypted; use only for local development.
Production still uses deployment variables or Indeed PAM.

After installing UI devDependencies, run `node --test src/monitoring-ui-api/test/openapi.test.mjs`
or `./scripts/test-configs.sh` for response schemas, references, array limits and public operations.
Invalid Redis records require a new login. Valid v1 sessions are unchanged.

## Purpose

`cmdb2monitoring` is a monorepo for integrating CMDBuild, Kafka, and Zabbix.
The main flow is:

```text
CMDBuild webhook -> Kafka -> rules/T4 conversion -> Kafka -> Zabbix API -> Kafka response
```

After a successful `host.create/update/delete` (except automatic disable), a separate flow writes the reverse `CMDBuild card/profile -> Zabbix hostid` binding back to CMDBuild for audit and future exact identification.

The additional `monitoring-ui-api` component provides an operator frontend/BFF for:

- microservice health dashboard;
- live conversion and Zabbix apply queue thermometers based on Kafka high watermarks and service state files;
- rules JSON load, validation, and dry-run;
- `Monitoring Rules -> Profiles` for creating, editing, and deleting `hostProfiles[]`, followed by Conversion Rules Management for profile-bound rule conditions and Zabbix targets;
- Conversion Rules Management and Logical Control of Conversion Rules with CMDBuild -> rules -> Zabbix highlighting;
- draft rule add/modify/delete, undo/redo, and browser save-as without writing the active backend rules file;
- safe in-memory removal of missing rule references with corrected JSON saved through the browser;
- `Webhook Setup`: load current CMDBuild webhooks, analyze rules, prepare a create/update/delete plan, and apply selected operations to CMDBuild for `editor`/`admin`;
- recent Kafka topic messages in the Events view;
- Zabbix and CMDBuild catalog synchronization;
- `Zabbix Metadata`: templates, item keys, LLD rule keys, inventory bindings, and the template conflict index used by the editor and Logical Control;
- `Runtime Settings` for endpoint/topic parameters;
- `Git Settings` for reading the rules file from disk or from a git working copy;
- `Authorization` for local login, MS AD, and IdP;
- Russian/English UI language selection on the login screen, with menu, Help, and base tooltips following the selected language;
- local login and external login through MS AD (`LDAP/LDAPS`) or IdP provider `SAML2`/`OAuth2/OIDC` with shared group-to-role mapping.

## Repository Contents

| Path | Purpose |
| --- | --- |
| `src/cmdbwebhooks2kafka` | Receives CMDBuild webhooks and publishes normalized events to Kafka |
| `src/cmdbkafka2zabbix` | Reads CMDB events, applies JSON/T4 rules and `hostProfiles[]`, publishes one or more Zabbix JSON-RPC requests |
| `src/zabbixrequests2api` | Reads Zabbix requests, calls Zabbix API, publishes responses |
| `src/zabbixbindings2cmdbuild` | Reads Zabbix binding events and writes `zabbix_main_hostid`/`ZabbixHostBinding` back to CMDBuild |
| `src/monitoring-ui-api` | Node.js frontend/BFF |
| `rules/cmdbuild-to-zabbix-host-create.json` | Demo conversion rules from CMDBuild events to Zabbix JSON-RPC |
| `rules/cmdbuild-to-zabbix-host-create.production-empty.json` | Clean production no-op starter rules |
| `rules/cmdbuild-to-zabbix-host-create.dev-empty.json` | Clean dev no-op starter rules: installation-style base with dev topic and Zabbix API URL |
| `SYSTEM_ADMIN_GUIDE.md` / `SYSTEM_ADMIN_GUIDE.en.md` | Administrator guide for runtime settings, CMDBuild/Zabbix preparation, webhooks, bindings, and operational risks |
| `RULE_DEVELOPER_GUIDE.md` / `RULE_DEVELOPER_GUIDE.en.md` | Rule developer guide for host profiles, leaf paths, dynamic targets, suppression, update behavior, and webhook checks |
| `DEPLOYMENT_LOCAL_REGISTRY.md` / `DEPLOYMENT_LOCAL_REGISTRY.en.md` | Docker image build and local registry publishing guide for microservices/UI |
| `deploy/dockerfiles/` | Dockerfiles for `cmdbwebhooks2kafka`, `cmdbkafka2zabbix`, `zabbixrequests2api`, `zabbixbindings2cmdbuild`, `monitoring-ui-api` |
| `aa/` | Architecture artifacts, diagrams, OpenAPI/AsyncAPI, maps |
| `tests/configvalidation` | Configuration and artifact checks |
| `scripts/test-configs.sh` | Fast repository configuration validator |
| `scripts/build-local-registry-images.sh` | Build and push all Docker images to a local registry |

## Development Endpoints

| Component | URL |
| --- | --- |
| `cmdbwebhooks2kafka` | `http://localhost:5080`, bind `http://0.0.0.0:5080` |
| `cmdbkafka2zabbix` | `http://localhost:5081` |
| `zabbixrequests2api` | `http://localhost:5082` |
| `zabbixbindings2cmdbuild` | `http://localhost:5083` |
| `monitoring-ui-api` | `http://localhost:5090` |
| CMDBuild | `http://localhost:8090/cmdbuild` |
| Zabbix UI/API | `http://localhost:8081`, `http://localhost:8081/api_jsonrpc.php` |
| Kafka host access | `localhost:9092` |
| Kafka Docker-network access | `kafka:29092` |

The current production Compose does not include CMDBuild in its network. After Compose starts, an administrator sets `CMDBuild webhook URL=https://<reachable-fqdn>/webhooks/cmdbuild` in Runtime settings to a receiver URL reachable from CMDBuild. A blank value permits BFF startup but blocks webhook planning, export, and apply. `localhost`, loopback, unspecified hosts, credentials, query parameters, and fragments are not valid production target URL components. Compose DNS `http://cmdbwebhooks2kafka:8080/webhooks/cmdbuild` is valid only in a separate deployment overlay with an explicitly declared shared network and CMDBuild. After a URL change the UI offers to reload managed webhooks and rebuild the plan; applying to CMDBuild remains a separate command.

## Transport Security

All HTTP actors support configurable transport mode:

- `Transport:Mode=Http|Https`;
- `Transport:Certificate:Path`, `Transport:Certificate:KeyPath`, `Transport:Certificate:Password` for HTTPS;
- production startup with `Http` requires explicit `Transport:AllowPlainHttp=true`.

Kafka clients support `Plaintext`, `Ssl`, `SaslPlaintext`, and `SaslSsl`. TLS/SASL fields `SslCaLocation`, `SslCertificateLocation`, `SslKeyLocation`, `SslKeyPassword`, and `SslEndpointIdentificationAlgorithm` are available in service Kafka sections; production startup with `Plaintext`/`SaslPlaintext` requires explicit `AllowPlaintextKafka=true`.

For `monitoring-ui-api`, external CMDBuild, Zabbix, IdP SAML metadata/OAuth2, and enabled PAM/AAPM endpoints use only `https://` in production. `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS` is the exact hostname allowlist for those destinations; `http://`, URL-embedded credentials, an unlisted hostname, and disabled TLS verification are rejected. Development may use local HTTP topology.

For ASP.NET actors, `AllowedHosts="*"` is rejected in production unless `HostSecurity:AllowWildcardAllowedHosts=true` is set explicitly.

All HTTP actors expose `/health` for liveness, `/ready` for readiness after runtime configuration, and `/metrics` in Prometheus text format with basic processing counters. Kafka workers also check that their state volume is writable; `monitoring-ui-api` checks runtime/cache/state paths and the Redis session store when Redis mode is enabled.

`monitoring-ui-api` stores only the session id in the browser cookie with `SameSite=Strict`; HTTPS/Production also adds `Secure`. For HA, enable `Auth:SessionStore:Mode=Redis`; sensitive session payload is encrypted with `Auth:SessionEncryptionKey`/`MONITORING_UI_SESSION_ENCRYPTION_KEY`. In production Redis uses `MONITORING_UI_REDIS_URL=rediss://...` with TLS certificate validation. External CMDBuild, Zabbix, IdP SAML metadata/OAuth2, and enabled PAM destinations belong to deployment configuration: `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS` is the exact allowed-host list, and session credentials cannot override endpoints.

## Production Docker Compose

The production Compose contract is in `deploy/compose.production.yml`; sample variables are in `deploy/production.env.example`. The target topology expects TLS termination or a reverse proxy in front of the containers: services listen on HTTP inside the Docker network with explicit `Transport__AllowPlainHttp=true`. For the BFF, external CMDBuild/Zabbix/IdP/PAM endpoints must use HTTPS and be listed in `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS`; Kafka uses TLS/SASL unless an explicit development override is set.

Compose pins:
- Docker healthchecks to `/ready`, not only `/health`;
- `Worker__ReplicaMode=SingleActive`, `Worker__ExpectedReplicas=1`, and persisted `/app/state` volumes for Kafka workers;
- persisted `/app/state` and `/app/data` for `monitoring-ui-api`;
- structured JSON logs to stdout/stderr and Kafka log topics; the platform selects the Docker logging driver, with syslog available through a separate overlay;
- required production env/secret inputs for webhook token, rules reload token, Kafka, CMDBuild, Zabbix, and audit storage.

Before `monitoring-ui-api` starts, `monitoring-ui-data-init` prepares the shared `/app/data` volume for non-root runtime UID/GID `10001:10001`. It completes before the BFF starts; if `chown` fails, the BFF intentionally does not start. This prevents `EACCES` while writing `data/zabbix-catalog-cache.json` and `data/cmdbuild-catalog-cache.json`. For a bind mount, the operator must permit ownership changes to UID/GID `10001:10001`; a filesystem with root squash is a deployment blocker, not a reason to run the BFF as root. Diagnose with `docker compose -f deploy/compose.production.yml logs monitoring-ui-data-init`; then BFF `GET /ready` must report writable checks for both catalog caches. When `deploy/compose.logging-syslog.yml` is attached, init-service stderr goes to the same syslog sink as runtime services.

When CMDBuild or Zabbix credentials are requested, the BFF displays the deployment-configured endpoint as reference. The user enters only login/password; the endpoint is neither sent by the browser nor allowed to change deployment topology.

For CMDBuild, the BFF uses only Basic login/password from the current server-side session. Before saving credentials it checks REST v4 `GET /classes`: `401` means invalid or revoked credentials and opens the login/password prompt again; `403` means the credentials were accepted but the account has not been granted the required REST permission. Catalog synchronization requires at least read access to `/classes` and to attributes of available classes.

`CMDBuild Catalog` synchronization is one background job: `POST /api/cmdbuild/catalog/sync` returns `202`, the UI polls `GET /api/cmdbuild/catalog/sync/status`, and reads the cache only after `succeeded`. The Runtime setting `CMDBuild catalog sync timeout, sec` is saved in `state/ui-settings.json`, applies to the next job, defaults to `300`, and is constrained to `60..1800`. It is the total operation deadline; an individual CMDBuild REST request remains limited to `10` seconds. A timeout or BFF restart does not publish a partial catalog, and credentials are not stored in job status. Job status is process-local: it returns to `idle` after a BFF restart and the synchronization must be started again.

When the UI is published through a reverse proxy on the same hostname, `/api/cmdbuild/catalog/sync` must go to `monitoring-ui-api`, preserve the `/api/...` path, and use a timeout of at least `300` seconds. For Nginx on the Docker host use `proxy_pass http://127.0.0.1:5090;`; for Nginx in the same Docker network use `proxy_pass http://monitoring-ui-api:5090;`:

```nginx
location = /api/cmdbuild/catalog/sync {
    proxy_pass http://127.0.0.1:5090;
    proxy_connect_timeout 10s;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}

location ^~ /api/ {
    proxy_pass http://127.0.0.1:5090;
}
```

The UI API expects JSON. HTML from a gateway/SSO/WAF is reported by HTTP status and `Content-Type`, without attempting to parse HTML as JSON. A `504` after about 60 seconds is a proxy timeout, not a CMDBuild login/password error.

Static production runtime validation:

```bash
./scripts/validate-production-runtime.sh
node scripts/validate-dependencies-runtime.mjs
```

## Compatibility

Verified development environment on 2026-05-02:

| Component | Version | Notes |
| --- | --- | --- |
| CMDBuild | `4.2.x` | Target customer stand and product contract; REST API v4 and webhook JSON are used |
| Zabbix | `7.0.25` | `apiinfo.version=7.0.25`; `zabbix-*-pgsql:alpine-7.0-latest` containers resolve to `7.0.25` |
| Kafka | `3.9.2` | `apache/kafka:3.9.2`, dev KRaft/PLAINTEXT |
| CMDBuild DB | PostgreSQL `17.9`, PostGIS `3.5.x` | Project services do not connect to this DB directly |
| Zabbix DB | PostgreSQL `16.13` | Project services do not connect to this DB directly |
| Audit storage | PostgreSQL `16/17`, SQLite `3.x` | PostgreSQL is the target store for medium and large installations; SQLite is allowed for development and small installations through the same storage contract |
| .NET | SDK `10.0.203`, target `net10.0` | Repository wrapper `scripts/dotnet` is used |
| Node.js | `>=22` | Required by `monitoring-ui-api` |

Compatibility is contract-based, not Docker-tag-based:

- CMDBuild webhook body remains flat JSON, and catalog/reference/lookup/domain data is readable through REST v4;
- Zabbix exposes JSON-RPC `/api_jsonrpc.php` with methods and payload structures used by rules/T4;
- Kafka topics are created by external infrastructure and the broker is reachable with configured protocol/security.

Expected compatible versions are CMDBuild `4.2.x` with REST v4, Zabbix `7.0.x LTS` and newer 7.x versions that keep `template.get` subselects `selectTemplateGroups`, `selectItems`, and `selectDiscoveryRules`, and Kafka `3.x`. Other major/minor upgrades require a smoke check: health, catalog sync, rules dry-run, and create/update/delete chain.

## Kafka Topics

| Dev topic | Base/prod topic | Producer | Consumer |
| --- | --- | --- | --- |
| `cmdbuild.webhooks.dev` | `cmdbuild.webhooks` | `cmdbwebhooks2kafka` | `cmdbkafka2zabbix` |
| `zabbix.host.requests.dev` | `zabbix.host.requests` | `cmdbkafka2zabbix` | `zabbixrequests2api` |
| `zabbix.host.responses.dev` | `zabbix.host.responses` | `zabbixrequests2api` | future status/UI consumer |
| `zabbix.host.bindings.dev` | `zabbix.host.bindings` | `zabbixrequests2api` | `zabbixbindings2cmdbuild` |
| `cmdbwebhooks2kafka.logs.dev` | `cmdbwebhooks2kafka.logs` | `cmdbwebhooks2kafka` | future ELK shipper |
| `cmdbkafka2zabbix.logs.dev` | `cmdbkafka2zabbix.logs` | `cmdbkafka2zabbix` | future ELK shipper |
| `zabbixrequests2api.logs.dev` | `zabbixrequests2api.logs` | `zabbixrequests2api` | future ELK shipper |
| `zabbixbindings2cmdbuild.logs.dev` | `zabbixbindings2cmdbuild.logs` | `zabbixbindings2cmdbuild` | future ELK shipper |
| `monitoring-ui-api.logs.dev` | `monitoring-ui-api.logs` | `monitoring-ui-api` | future ELK shipper |

Topics are created by external infrastructure. Services must not create Kafka topics at startup.

## Configuration Rules

Base config must not contain production secrets.
Development config may contain local stand values.
Production secrets are provided through environment variables, secret storage, or local config excluded from git.
Indeed PAM/AAPM is optional: for deployment without PAM, use Secrets:Provider=None, empty PAM*/SASLPASSWORDSECRET, actual values from a protected deployment-layer source, and no secret:// or aapm:// references.
The corporate secret-store provider `IndeedPamAapm` is also supported: any sensitive string field can contain `secret://id` or `aapm://id`, and the actual value is requested from `Secrets:References`/`Secrets:IndeedPamAapm` at service startup and substituted only in process memory. The bootstrap secret `Secrets:IndeedPamAapm:ApplicationToken`, `ApplicationTokenFile`, or `ApplicationUsername`/`ApplicationPassword` is provided by the deployment layer through a Docker/Kubernetes secret, protected mount, or `PAMURL`/`PAMUSERNAME`/`PAMPASSWORD` env aliases. Kafka SASL also supports the compatible `SASLUSERNAME`/`SASLPASSWORD`/`SASLPASSWORDSECRET` format; `SASLPASSWORDSECRET=AAA.LOCAL\PROD.contractorProfiles` is parsed as `AccountPath=AAA.LOCAL\PROD`, `AccountName=contractorProfiles`.

.NET services use `__` environment overrides:

```bash
Kafka__Input__BootstrapServers=kafka01:9093,kafka02:9093
Zabbix__AuthMode=Token
Zabbix__ApiToken=<secret>
```

`monitoring-ui-api` uses `config/appsettings*.json` and explicitly supported environment variables.

## cmdbwebhooks2kafka

Configuration files:

- `src/cmdbwebhooks2kafka/appsettings.json`;
- `src/cmdbwebhooks2kafka/appsettings.Development.json`.

Main settings:

| Section | What to configure |
| --- | --- |
| `Service` | Service name and health route |
| `CmdbWebhook:Route` | Webhook receive URL, currently `/webhooks/cmdbuild` |
| `CmdbWebhook:AuthorizationMode`, `CmdbWebhook:BearerToken` | Validates inbound `Authorization: Bearer ...`; in production provide the token through env/secret storage, for example `CmdbWebhook__BearerToken` |
| `CmdbWebhook:*Fields` | Fields used to detect event type, class, and id in webhook body |
| `Kafka` | Bootstrap servers, output topic, client id, auth/security |
| `ElkLogging` | Kafka log sink or future ELK endpoint |
| `Secrets` | `None` or `IndeedPamAapm`; maps `secret://id` to an Indeed PAM/AAPM account path/name |

For local Docker Kafka inside the Docker network:

```bash
Kafka__BootstrapServers=kafka:29092
```

The dev launch profile uses `http://0.0.0.0:5080` so CMDBuild in Docker can call the host service on port `5080`.

## cmdbkafka2zabbix

Configuration files:

- `src/cmdbkafka2zabbix/appsettings.json`;
- `src/cmdbkafka2zabbix/appsettings.Development.json`.

Main settings:

| Section | What to configure |
| --- | --- |
| `Service` | Service name, health route, rules reload route, and Bearer token |
| `Kafka:Input` | `cmdbuild.webhooks.*` topic, group id, consumer auth/security |
| `Kafka:Output` | `zabbix.host.requests.*` topic, producer auth/security, `ProfileHeaderName` |
| `DeadLetter` | `cmdbuild.webhooks.dlq.*` topic for malformed/unprocessable input messages |
| `ConversionRules` | `ReadFromGit`, repository URL/path, rules file path, git pull behavior, reload behavior, template engine |
| `Cmdbuild` | CMDBuild REST base URL, lookup/reference/domain resolver limits, HTTP `Resilience`, `HostBindingLookupEnabled`, `MainHostIdAttributeName`, `BindingClassName`, `BindingLookupLimit` |
| `ProcessingState` | State file for the last processed object |
| `Worker` | `ReplicaMode=SingleActive`, expected replicas, explicit multi-active override, and `ShutdownTimeoutSeconds` for graceful stop |
| `ElkLogging` | Kafka log topic or future ELK |
| `Secrets` | `None` or `IndeedPamAapm`; maps `secret://id` to CMDBuild/Kafka/reload-token service secrets |

The rules file defines:

- `schemaVersion` for format compatibility and `rulesVersion` for visual revision tracking;
- `create/update/delete` routing;
- regex validation;
- lookup/reference/domain path conversion through `source.fields[].cmdbPath` and `resolve`;
- selection of host profiles, host groups/templates/interfaces/tags;
- dynamic expansion only for `tags` and `hostGroups`: a rule with `targetMode=dynamicFromLeaf` reads the selected CMDBuild leaf through `valueField`; tags become `tags[]`, while host groups become `groups[]` with name/createIfMissing before the Zabbix writer stage, and after resolve/create the same host payload receives those groups as `groupid`;
- selection of proxy, proxy group, Zabbix interfaces[] profiles, host status, TLS/PSK, host macros, inventory fields, maintenances, and value maps;
- `monitoringSuppressionRules` for objects that must not be put on monitoring;
- T4 templates for JSON-RPC;
- fallback `host.get -> host.update` when neither the event nor the stored binding provides an ID;
- [Zabbix host lifecycle](SYSTEM_ADMIN_GUIDE.en.md#zabbix-host-lifecycle): configure ignore, disable or delete independently for CI deletion and lost eligibility in **Administration → Event routes**. Profiles can override each setting. Deletion on lost eligibility requires individual admin approval in **Monitoring Rules → Rule Control**;
- an eligible `update` can create an unbound host for main and additional profiles, including those using the name builder. Routes filter incoming CMDBuild events: disabling `create` does not prevent creation on `update`. An enabled `update` requires `method=host.update`, `fallbackMethod=host.get` and a nonempty `hostGetByHostJsonRpcRequestLines` fallback template.

Zabbix host identity during `update/delete`:

- priority 1: `hostProfiles[].zabbixHostIdField` if configured. Only main profiles can use the shared `zabbix_hostid` from the payload;
- priority 2: stored CMDBuild reverse binding. For the main profile, `cmdbkafka2zabbix` reads the source card and uses `Cmdbuild:MainHostIdAttributeName`, default `zabbix_main_hostid`. For an additional profile, it reads `Cmdbuild:BindingClassName`, default `ZabbixHostBinding`, and looks for an active card by `OwnerClass + OwnerCardId + HostProfile`;
- priority 3: exact match of the writer-managed `cmdb2monitoring.identity` tag. Configure a permanent, unique `CMDBUILD_SOURCE_ID` for each source deployment. The tag hashes the source ID, class, card ID and profile. A matching name is not evidence of ownership;
- a stored ID not returned by Zabbix means `host_binding_not_found`: check access and reconcile manually, never create a replacement. A failed CMDBuild lookup stops that profile (`host_binding_lookup_failed`). Only an absent ID allows tag recovery. A single tag match updates the existing host and restores the binding. No match allows creation only with a matching monitoring template, valid available names and valid create parameters. Ambiguous results and lookup failures block writes;
- before disabling or deleting, the writer requires a unique exact identity tag match and checks any known host ID;
- a replayed create restores the binding only on a single verified tag match. Conflicting tags or an ambiguous result require manual reconciliation. For untagged old hosts verify ownership manually and set the correct main or additional binding in CMDBuild;
- when the primary IP changes, the host is still found by ID or exact identity tag and the new IP is applied as an interface update. For the first interface, if no exact match exists, the first existing `interfaceid` is reused, so a primary IP change updates the existing Zabbix host. Additional interfaces depend on profile rules and type/port/address matching;
- review enabled routes and profiles before upgrading: `hostProfiles[].createOnUpdateWhenMissing` is ignored even when false and removed on the next UI save. The first eligible update, including dependency recalculation, can now create a host.
- drain outstanding requests before upgrading writer, converter and BFF together. Older create and fallback messages lack the required identity.

During `host.update`, `groups[]`, `templates[]`, `tags[]`, `macros[]`, and `inventory` are merged with the current Zabbix host state. `zabbixrequests2api` reads the current host first, preserves external values that are not present in the rules payload, and adds or overrides only values from rules: groups by `groupid`, templates by `templateid`, tags by the `tag/value` pair, macros by `macro`, and inventory by field name. `templates_clear` remains an explicit removal operation for conflicting templates and is filtered to template IDs that are actually linked. `interfaces[]` intentionally keep the previous authoritative behavior: rules define the resulting interface list, while the writer only injects existing `interfaceid` values for a valid update.

Zabbix template compatibility. Before `host.create` and before the actual merged/fallback `host.update`, `zabbixrequests2api` uses Zabbix `template.get` with `selectTemplateGroups`, `selectItems`, and `selectDiscoveryRules` when `Zabbix:ValidateTemplateCompatibility=true`. This is the 7+ contract without deprecated subselects. If the final template set contains the same item key, the same LLD rule key, or the same inventory binding through `inventory_link` in two or more templates, the service returns `template_conflict`, sets `zabbixRequestSent=false`, and does not call `host.create/update`. The `errorMessage` includes the conflicting key or inventory link, template names/templateids, the expected corrective action, and where to read this contract: `PROJECT_DOCUMENTATION.md` / `PROJECT_DOCUMENTATION.en.md`, section `Zabbix template compatibility`. The fix belongs in rules or in Zabbix templates: choose a different template set, add/fix `templateConflictRules`, pass the conflicting template through `templates_clear` for update, or change the Zabbix templates themselves.

Rules reload:

- `POST /admin/rules-validate` on the reload origin uses the reload bearer token. BFF verifies the candidate hash and current revision before writing. Validation failure keeps the old file and draft;
- `POST /admin/reload-rules` in `cmdbkafka2zabbix` reloads conversion rules through `IConversionRulesProvider`;
- `GET /admin/rules-status` returns the current provider `name`, `schemaVersion`, `rulesVersion`, location, and git/version without reloading rules;
- the endpoint has no direct Git logic; the current provider runs `git pull --ff-only` only when both `ConversionRules:ReadFromGit=true` and `ConversionRules:PullOnReload=true`;
- authorization uses `Authorization: Bearer <Service:RulesReloadToken>`;
- `monitoring-ui-api` calls this endpoint from the `cmdbkafka2zabbix` dashboard card through `Перечитать правила конвертации` / reload rules for `editor` and `admin`; next to the button it shows two versions: `rulesVersion/schemaVersion` currently loaded by the microservice from `GET /admin/rules-status`, and `rulesVersion/schemaVersion` of the rules file read by the management system;
- storage location changes require provider/config changes, not HTTP-contract changes.

Active-rules publication uses `POST /api/rules/publish`: the UI sends the draft and the revision returned by `GET /api/rules/current`. If another editor changed the active file, the backend returns `409 rules_revision_conflict` without writing; the local draft remains available for a manual merge. Publication atomically replaces only the active JSON and then calls reload. `Git Settings` still writes only the local git working copy and does not commit or push.
`Git Settings` shows `RulesFilePath`, a `Use git as the conversion data source` checkbox, local working-copy `RepositoryPath`, and `Git repository URL` with an example URL. For the dev/test system, the default mode is read from disk, file `rules/cmdbuild-to-zabbix-host-create.json`. When git reading is enabled, the rules file is expected inside the repository at the same path, or at the path explicitly configured in `RulesFilePath`; the UI can write a matching `*.webhooks.json` artifact next to it. That artifact is generated from current rules plus CMDBuild catalog/current webhooks, but all token/password/secret/API key/Authorization values are replaced with `XXXXX`. These fields control UI/BFF settings for reading the local rules file and checking `schemaVersion`/`rulesVersion`; the application does not commit or push. The converter service has the matching switch in `src/cmdbkafka2zabbix/appsettings*.json` under `ConversionRules`; that service section decides whether the microservice reads the local file as-is or runs git pull from an already prepared working copy on startup/reload.
`rulesVersion` must include both the date and the time of the change in a human-readable form, for example `2026.05.03-2027-serveri-webhook-fix`, so the dashboard and git diff show not only the revision purpose but also the release moment of the file.

Runtime settings also expose two independent rule-editor switches: `Allow dynamic Zabbix Tags expansion from a CMDBuild leaf` and `Allow dynamic Zabbix Host groups creation from a CMDBuild leaf`. With a switch disabled, the editor requires an existing Zabbix target. With a switch enabled, the matching conversion structure shows an explicit `Create/expand from selected CMDBuild leaf` target; the saved rule contains `targetMode=dynamicFromLeaf`, `valueField`, and `createIfMissing`. This mode intentionally does not apply to templates, interfaces, inventory, or macros; macros remain a possible future extension. For host groups, this is not only catalog creation/resolution: when a leaf value appears for the first time, the writer creates the missing group, substitutes the returned `groupid` into the same `host.create`/`host.update` payload, and immediately links the current host to that group. Dynamic expansion should be enabled only after analyzing the variety of leaf values: uncontrolled changes to the mapped CMDBuild attributes will produce the same amount of dynamic change in Zabbix.

`Zabbix Metadata` is available to `editor` and `admin`. It is built from Zabbix catalog sync and stores templates with `itemKeys`, `discoveryRuleKeys`, `inventoryLinks`, linked parent templates, existing host templates, the Zabbix version, and the template conflict index. A conflict means the same item key, LLD rule key, or `inventory_link` is present in two or more templates. Conversion Rules Management uses this data before saving a rule and marks a conflicting template target red. Conversion Rules Logical Control shows existing rules whose final template set remains incompatible after `templateConflictRules` are applied. The runtime check in `zabbixrequests2api` remains mandatory and blocks `host.create/update` if UI/catalog data is stale or rules were changed outside the interface.

Webhook payload remains flat. For CMDBuild reference fields, the webhook sends only the numeric id of the first reference attribute. The full path is stored in rules as `cmdbPath`, for example `Class.ReferenceAttribute.LeafAttribute`; `cmdbkafka2zabbix` iteratively reads cards through CMDBuild REST and substitutes the leaf value before regex/T4. For lookup leaf values, the default result is lookup `code`.

For CMDBuild domains, including N:N relations without a card attribute, the path syntax is `Class.{domain:RelatedClass}.LeafAttribute`. `Class` is the current card class, `domain` is a keyword, `RelatedClass` is the class at the second end, and `LeafAttribute` is the related card attribute. UI catalog sync reads both `/domains` and detailed `/domains/{domain}` because the CMDBuild domain list can omit `source`/`destination`; without those endpoints the editor cannot offer N:N domain paths. The converter reads relations, verifies both ends, and resolves the leaf using the same reference/lookup resolver. Multiple related cards are joined with `resolve.collectionSeparator` by default. The UI blocks such fields for scalar Zabbix targets unless `resolve.collectionMode=first` is explicitly configured.
If a domain path cannot resolve the leaf, the converter must not use the current card id as the leaf value: the field is treated as absent so dynamic host group/tag rules do not create Zabbix objects from a technical id. Relations are not cached across events because links may appear or change after `card_create_after`, and a later `card_update_after` must read the current relation set.
The converter rereads cards and reference/domain leaves for each source event. Lookup values have a separate cache (`Cmdbuild:LookupCacheTtlSeconds`, default 300; 0 disables it). By default, changes to a linked card or relation alone do not initiate monitoring.

### Related card recalculation

#### Upgrade and reconcile results

Use DNS:port or IPv4:port bootstrap addresses for KafkaJS. A new worker group starts at the end of each uncommitted partition; later assignments use committed offsets. Wait for consumer readiness before activating subscriptions. Grant read/describe access to the subscribed topics and worker group. Topic creation is not required.

Kafka owns writer offsets; the local state is diagnostic. On acknowledgment publication failure the writer stops before polling the next record. Fix delivery and verify restart. A mutation already accepted by Zabbix may repeat. In the writer DLQ, `originalPayload` contains only a redaction marker, byte count and SHA-256. Do not replay it as a command. Use source coordinates to reconcile the actual host first.

Before upgrading ingress, converter, writer, worker and BFF together, pause new test inputs and drain sent jobs. Stop the worker cleanly. Take a consistent SQLite backup or copy the stopped volume including its WAL. Preserve offsets, queue, decisions and journal. Schema additions run in a transaction. For rollback, reconcile applied operations against Zabbix before restoring the matching database snapshot and previous service versions.

- A transfer groups old and new owners. Approval applies to distinct CIs in each connected change. Reconciliation respects pause and cancellation; a later input revision is a new change. Pausing does not recall published messages. Direct CI events remain independent.
- `recalculationId` identifies the run and `attemptId` identifies its conversion attempt. The writer returns both IDs and the Kafka header `requestId`, distinct from the JSON-RPC ID for dependency events. The first valid summary fixes the expected `requestIds`. Duplicates and other attempts do not count. An old response without the pair cannot confirm delivery: check Zabbix before retrying manually.
- Processing is off by default. Enabled readiness requires group membership and a current index. After connection, a failed DLQ write does not stop normal delivery. Check topic availability, permissions, `dependency_dlq_error` and `dependency_dlq_depth`. Delivery retries automatically.
- Only an administrator can delete a related webhook, with a ready index and an explicit rejected or unused candidate. Re-analyze a changed subscription before applying. Verbose does not log raw Zabbix payloads, macro values or inventory.
- Profile names must be unique. Use canonical `enabled` and same-class fields on both sides of comparisons. Nested domain traversal is not supported. Validate affected rules before upgrading.

#### Enablement

Approving a related class, for example IP addresses used by servers, covers **all** dependent source CIs, not a single profile. Direct source webhooks continue to work independently.

1. Deploy all services at the same version. Standard Compose includes one `cmdbdependencies2kafka` instance (Node.js ≥ 22.13 with `node:sqlite`). Set a dedicated, mandatory `DEPENDENCIES_ADMIN_TOKEN` for the BFF and worker via protected `deploy/production.env` or a secret store. The browser does not receive it. Do not reuse webhook or rule tokens. On upgrade move any overrides from the former `dependencies.env` into the main file, omitting `COMPOSE_PROFILES=dependencies` and the second `--env-file`. Keep the Compose project name, persistent `/app/state`, read-only rules mount and stable `CMDBUILD_SOURCE_ID`. Never reuse state for another source.
2. After [deployment and log checks](SYSTEM_ADMIN_GUIDE.en.md#responsibilities), run `docker compose --env-file deploy/production.env -f deploy/compose.production.yml up -d` (insert the syslog overlay before `up` if used). With fresh SQLite state, `/ready` returns 200 while processing is off, with no consumer or automatic scans. Existing decisions and the enabled flag persist. Grant REST v4 read access to classes, attributes, cards, relations and lookups. Verify a publish-enabled update route. Provision [topics and group ACLs](aa/maps/kafka-access-map.md) before activation. Connection checks input and DLQ metadata, not write permissions. The dashboard identifies the affected setting; connection retries automatically.
3. Sync the index. While disabled this discovers candidates without reading all source cards. Approve or reject classes after inspecting paths and roots. New dependencies or a changed path/root set never activate automatically. Unused decisions remain visible.
4. Enable recalculation under Administration → General. Wait for a ready index on the dashboard. Initial indexing does not generate a bulk update. Review and explicitly apply the dependency webhook plan under Webhook settings. These triggers use the same receiver, separate `cmdbwebhooks2kafka-dependency-*` codes and `triggerType=related`. A decision alone never modifies CMDBuild. No rebuild or restart is needed. Disabling stops automatic recalculation but keeps the index, decisions and existing webhooks. Manual runs and approved deletions can still require a consumer. With only a DLQ backlog, the worker drains it using a standalone producer without starting a consumer.
5. Change one relevant attribute on a test card. Inspect the journal, affected CIs, paths, `correlationId` and `recalculationId`. Sent means Kafka accepted the update; converted waits for writer responses. Applied requires success for each published profile. Skipped and failed are separate. Editors can read the journal; only administrators can mutate settings and tasks.

**Partial failure.** For `host_binding_lookup_failed`, check CMDBuild binding read access before taking any action in Zabbix. The worker waits for all declared replies or timeout, then marks the CI `failed`. `partial=true` indicates at least one confirmed success. After fixing the issue, retry from the journal. Only failed CIs are repeated, with **all profiles** evaluated again for each. No automatic retry for this failure. On HTTP 409 (`stale_operation`), review available actions in the refreshed journal.

If the main CI response omits the Host ID field or an active additional binding lacks a valid ID, the converter returns `host_binding_lookup_failed`. An explicitly empty main field or no additional binding row means no binding exists. Preview and quick audit apply replacements and case normalization to `hostNameTemplate` without adding a prefix. The `hostNaming` builder passes the name through unchanged.

When a retry is blocked, the journal explains why: processing disabled, index or Kafka not ready, class disabled, CI missing or dependency revision superseded. HTTP 409 does not increment the retry counter. The previous reasons, `partial` flag and attempt identifiers remain available until the new publication is confirmed.

Inject the same dedicated random secret into `cmdbdependencies2kafka`, `monitoring-ui-api` and `zabbixrequests2api` as `DEPENDENCIES_ADMIN_TOKEN`. A `secret://` or `aapm://` reference here prevents startup. This does not affect PAM support for Kafka and CMDBuild.

Only a ready index permits related webhook cleanup. Decisions are checked again between deletions. Reload after a partial batch.

SQLite stores reverse edges, hashes and queue metadata, not full cards. A scan compares both snapshots every 15 minutes, including both owners of a transferred link. A full replacement runs every 24 hours. Both scans read participating classes; changes without a webhook are not immediate. Errors preserve the last successful index. Restore a consistent database backup including WAL or rediscover and approve classes after losing the volume. A fresh index cannot reproduce missed events.

Updates to one CI merge for 5 seconds, up to 30 seconds. The worker emits only fresh root updates; it skips missing roots and ignores its own recalculations. Finite paths bound cycles. Host ID and binding writes do not affect comparisons. Without reliable changedFields, direct events are not suppressed. Do not exclude business fields required to initiate updates.

Defaults: 100 input events per batch, 20 CIs/s, concurrency 5. Above 1,000 messages of lag, rate drops to one quarter. More than 1,000 affected CIs marks a bulk operation; more than 10,000 requires manual approval. Pausing or cancelling cannot recall published updates. Disabling preserves decisions and queue. Dispatch failures retry up to 5 attempts starting at 5 seconds, then go to the DLQ. Check Zabbix before manually retrying a missing result after one hour. A crash after publication can cause duplicate delivery. Completed operations expire after 30 days.

### CMDBuild operations: manual recalculation

1. As admin, load the catalog and choose a class with an active profile and a published `update → host.update` route. No webhook, reverse index or automatic processing required.
2. Only CIs without a primary Host ID are included by default. Clear the checkbox to update existing hosts. Combine AND/OR/NOT, lookup codes, reference/domain fields, `${Code}`, regex and IPv4 operations. For example: status equals `active` AND `Office.IP` belongs to `192.0.2.0/24`. An unrestricted search covers the whole class.
3. Search uses the worker account. Grant read access to cards, attributes, lookups and relations. Read errors block incomplete searches. Select individual CIs or all pages. The preview expires after 30 minutes. Repeat the search after a filter, source or rules change.
4. Confirm the selection, twice above `approvalThreshold`. The worker rechecks the selected CIs and skips missing or no longer matching cards. All matching profiles run. No card is modified to trigger processing; normal host creation and binding writeback still apply. The bulk lookup operation has been removed.
5. Inspect progress and per-profile results in the history. Editors can view history and cache. Pause and cancel do not undo sent requests. Retry rechecks all profiles of failed CIs only.

**Confirmation and recovery.** The UI sends `expectedRevision`, the SHA-256 of the active JSON file bytes. The worker checks the revision at search, start and dispatch. The converter checks `rulesRevision` against the same snapshot it uses for conversion. Even reformatting changes this revision. On `manual_rules_changed`, reload the UI rules and repeat the search. Pending dispatch stops; requests already applied in Zabbix are not rolled back.

The empty main Host ID filter also considers the main profile's explicit `zabbixHostIdField`. Unreadable inputs and incomplete relations are not empty values. Check the catalog and worker permissions on read failure. A retry that did not dispatch retains the original failure and profile results and reports `retryReason`. On restart paused jobs remain paused, cancelled unsent tasks release their CIs and sent tasks await confirmation. When both queues are busy they alternate dispatch batches.

Drain manual runs before upgrading. Update the converter, then the worker and UI. Older manual messages without a revision are unsupported. ID token groups require the `openid` scope. Environment overrides belonging to inactive providers do not block a change of sign-in method.

Upgrade the converter before the worker and UI. Keep the SQLite volume for automatic schema migration. Protect the preview and journal data; completed runs expire according to `retentionDays`. With automatic processing off, manual jobs require Kafka Write on `CMDB_WEBHOOKS_TOPIC` and `DEPENDENCIES_DLQ_TOPIC`, Read on `DEPENDENCY_RESULTS_TOPIC` and `ZABBIX_RESPONSES_TOPIC`, group access to `DEPENDENCIES_GROUP_ID` and topic metadata. The BFF uses the worker API. Card write access is not required to initiate a run.

The maximum iterative traversal depth for `domain`/`reference`/`lookup` paths is configured in Runtime settings as `Max recursion depth for domains&reference&lookups`. The allowed range is `2..5`, and the default is `2`. A changed value takes effect in the UI only after logout and CMDBuild catalog resync; the new sync writes the depth to the catalog cache, and newly created `cmdbPath` fields receive the matching `resolve.maxDepth`.

A `do_not_monitor` state on a related domain leaf is not the same as "do not monitor the whole object". It means "do not use this related endpoint/address". The source card can still be processed through other allowed addresses. The demo case is `C2M-DEMO-011-DOMAIN-LEAF-DONT-MONITOR`: the main CI is monitored, but the related address interface is absent.

When source-card attributes mean the whole instance must not be monitored, use `monitoringSuppressionRules`. For `create/update`, the converter returns a skip reason and publishes no Zabbix request. `delete` is not suppressed so already-created hosts can be cleaned up.

## zabbixrequests2api

Configuration files:

- `src/zabbixrequests2api/appsettings.json`;
- `src/zabbixrequests2api/appsettings.Development.json`.

Main settings:

| Section | What to configure |
| --- | --- |
| `Kafka:Input` | `zabbix.host.requests.*` topic, group id, consumer auth/security |
| `Kafka:Output` | `zabbix.host.responses.*` topic, producer auth/security |
| `Kafka:BindingOutput` | `zabbix.host.bindings.*` topic, producer auth/security, headers `binding-event-type`, `binding-host-profile`, `binding-status` |
| `DeadLetter` | `zabbix.host.requests.dlq.*` topic for malformed requests and exhausted Zabbix API retry failures |
| `Zabbix:ApiEndpoint` | Zabbix JSON-RPC API URL |
| `Zabbix:AuthMode` | `Token`, `Login`, `LoginOrToken`, or `None` |
| `Zabbix:ApiToken` | Production token through secret/env |
| `Zabbix:AllowDynamicHostGroupCreate` | Allows the Zabbix writer to create missing host groups produced by dynamic `targetMode=dynamicFromLeaf` rules; enabled in the shipped configs |
| `Zabbix:User` / `Zabbix:Password` | Login credentials, only dev or secret/env |
| `Zabbix:Validate*` | Host group/template/template group checks before API call |
| `Zabbix:Resilience` | HTTP retry/backoff/jitter and circuit breaker for the Zabbix API |
| `Processing` | Gentle delay, retries, exponential backoff cap/multiplier/jitter |
| `ProcessingState` | State file for the last processed object |
| `Worker` | `ReplicaMode=SingleActive`, expected replicas, explicit multi-active override, and `ShutdownTimeoutSeconds` for graceful stop |
| `Secrets` | `None` or `IndeedPamAapm`; maps `secret://id` to Zabbix/Kafka/ELK secrets |

`Processing:DelayBetweenObjectsMs` defaults to `50` ms so the Zabbix writer does not add an excessive pause between objects.

The state file stores the last successfully processed input offset; startup resumes from `lastInputOffset + 1`.

`correlationId` is propagated through Kafka headers and `cmdb2monitoring.correlationId` metadata. Malformed JSON goes to DLQ; transient Zabbix API exceptions are retried by `Processing:MaxRetryAttempts`/`RetryDelayMs`, then published to DLQ and committed as an error response.

`zabbixrequests2api` validates base `host.create/update/delete` payloads and extended host fields used by rules: `status`, `macros`, `inventory`, TLS/PSK parameters. Future/dedicated operations are reserved for `maintenance.*`, `usermacro.*`, `proxy.*`, and `valuemap.*`.

`zabbixrequests2api` protects resources owned by the suppression aggregate contour. With `Processing:ProtectManagedAggregateHosts=true`, the service does not send `host.create/update/delete` if the payload attempts to create/assign a protected marker, or if the host found before update/delete already has `cmdb2monitoring:aggregate=true` or a name from `Processing:ProtectedHostNames` (`cmdb2monitoring-suppression-aggregates` by default). This does not prevent updates to normal CMDB source hosts, even when suppression uses their triggers to recalculate aggregate dependencies.

After a successful Zabbix write for `host.create`, `host.update` (except automatic disable), or `host.delete`, the service publishes a binding event to `Kafka:BindingOutput`. The event contains `sourceClass`, `sourceCardId`, `sourceCode`, `hostProfile`, `isMainProfile`, `zabbixHostId`, `zabbixHostName`, `bindingStatus`, `rulesVersion`, `schemaVersion`, and the input offset. If source class/card id or `hostid` is missing, no binding event is published and a warning is logged. A binding publish failure does not roll back the already completed Zabbix write and does not block the normal response/offset commit, to avoid duplicate `host.create/update/delete`.

## zabbixbindings2cmdbuild

Configuration files:

- `src/zabbixbindings2cmdbuild/appsettings.json`;
- `src/zabbixbindings2cmdbuild/appsettings.Development.json`.

Main settings:

| Section | What to configure |
| --- | --- |
| `Kafka:Input` | `zabbix.host.bindings.*` topic, group id, consumer auth/security |
| `Cmdbuild:ApiVersion` | Required value `v4`; legacy REST v3 is not supported |
| `Cmdbuild:BaseUrl` | CMDBuild REST v4 base URL |
| `Cmdbuild:Username` / `Cmdbuild:Password` | Service account for writing audit bindings, through secret/env in test/prod |
| `Cmdbuild:MainHostIdAttributeName` | Main hostid attribute, default `zabbix_main_hostid` |
| `Cmdbuild:BindingClassName` | Service class for additional profiles, default `ZabbixHostBinding` |
| `Cmdbuild:BindingLookupLimit` | Existing binding-card lookup limit |
| `ProcessingState` | State file for the last processed binding event |
| `ElkLogging` | Kafka log topic or future ELK |
| `Secrets` | `None` or `IndeedPamAapm`; maps `secret://id` to CMDBuild/Kafka/ELK secrets |

The service consumes `zabbix.host.bindings.*` and applies reverse writes:

- when `isMainProfile=true`, it runs `PUT /classes/{sourceClass}/cards/{sourceCardId}` and writes `zabbix_main_hostid=<hostid>`; for `host.delete` it clears the value only if it still matches the deleted host;
- for additional `hostProfiles`, it finds a `ZabbixHostBinding` card by `OwnerClass + OwnerCardId + HostProfile` and creates or updates `OwnerClass`, `OwnerCardId`, `OwnerCode`, `HostProfile`, `ZabbixHostId`, `ZabbixHostName`, `BindingStatus`, `RulesVersion`, and `LastSyncAt`;
- before writing, the service compares current CMDBuild state with the binding event and skips `PUT` when `zabbix_main_hostid` or the found `ZabbixHostBinding` card already matches. This reduces duplicate binding-event noise and avoids unnecessary CMDBuild update webhooks;
- invalid JSON is treated as a poison message: a warning is logged, state/offset are recorded, and the message is skipped;
- CMDBuild write failures do not commit the Kafka offset, so the event is retried after the service or CMDBuild recovers.

Starting with stage 2, `cmdbkafka2zabbix` uses these values as the preferred `hostid` source before fallback `host.get`: the main profile reads `zabbix_main_hostid`, while additional profiles read `ZabbixHostBinding`.

## monitoring-ui-api

Configuration files:

- `src/monitoring-ui-api/config/appsettings.json`;
- `src/monitoring-ui-api/config/appsettings.Development.json`;
- `src/monitoring-ui-api/package.json`;
- `src/monitoring-ui-api/package-lock.json`.

Main settings:

| Section | What to configure |
| --- | --- |
| `Service` | Host, port, health route, public frontend directory |
| `UiSettings` | Runtime settings JSON saved by UI |
| `Auth` | External auth mode, users file, session cookie, session timeout, SAML POST limit |
| `RateLimit` | Fixed-window limit for auth/API routes: window, auth limit, and general API limit |
| `Idp` | SAML2/OAuth2 IdP, LDAP/LDAPS/MS AD, role-to-group mapping |
| `Cmdbuild` | CMDBuild REST base URL, catalog cache, and `Webhooks:AuthorizationHeader` for the separate Authorization synchronization of managed CMDBuild webhooks |
| `Zabbix` | Zabbix API endpoint, optional API key, catalog cache |
| `Rules` | Rules path and local JSON validate/dry-run policy |
| `AuditStorage` | Provider `postgresql`/`sqlite`, connection string, schema, auto-migrate, and timeout for the future audit section |
| `EventBrowser` | Read-only Kafka browser for Events: bootstrap, auth, topics, limits |
| `QueueMonitor` | Read-only backlog/topic-depth monitoring: topic, optional state file path, polling interval `5000..10000` ms, mode `Lag`/`TopicDepth`, and warning/critical thresholds |
| `Logging` / `DebugLogging` | Structured logs and temporary `Basic`/`Verbose` diagnostic mode, disabled by default |
| `ElkLogging` | Kafka log sink `monitoring-ui-api.logs*` or future ELK endpoint |
| `Services:HealthEndpoints` / `MONITORING_UI_HEALTH_ENDPOINTS_JSON` | Dashboard health endpoints; production Compose uses service DNS while token references remain in environment variables |
| `Secrets` | `None` or `IndeedPamAapm`; maps `secret://id` to the Zabbix API token, Kafka Event Browser password, LDAP/OAuth2/Audit DB secrets, and rules reload tokens |

Authorization modes:

- `Local`: `Auth:UseIdp=false`, login by users file;
- `MS AD`: `Auth:UseIdp=true`, `Idp:Provider=LDAP`, login/password verified through LDAP/LDAPS bind and roles assigned from AD groups;
- `IdP`: `Auth:UseIdp=true`, `Idp:Provider=SAML2` or `OAuth2`. The BFF never queries LDAP for IdP sign-ins.

Set the exact SAML attribute `Idp:AttributeMapping:Groups` (default `groups`) or select `Idp:OAuth2:GroupsSource` (`userInfo` or `idToken`) and set `GroupsClaim`. Only that field is read, as a string or an array of strings. OIDC needs the `openid` scope, exact `Issuer` and `JwksUrl`. The BFF verifies ID token signature, issuer, audience, expiry and nonce. In UserInfo mode, it checks matching `sub` and takes groups only from UserInfo. OAuth2 without `openid` requires `userInfo` and `UserInfoUrl`. Use Authorization Code with PKCE S256. In production include the selected provider hosts, including JWKS, in `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS`.

Before switching sign-in methods, save or discard other drafts listed by the UI. The server controls verification expiry. Verify again after changing the local administrator credentials or the active provider secret, including a different PAM reference with the same value. Runtime, Git and authorization settings are serialized within a single BFF process.

Use the common `Idp:RoleMapping`, e.g. `{"admin":["ops","CN=Admins,OU=IT,DC=example"],"editor":["writers"],"viewer":["readers"]}`. Enter one group per line. Each full value is matched case-insensitively. All matched roles apply, highest first. Missing groups or no match: HTTP 403 without a session, including for viewers. Invalid identity: HTTP 401.

Local UI users are stored in `Auth:UsersFilePath` near `UiSettings:FilePath`. First startup creates a local `admin` user with a one-time bootstrap password written to `bootstrap-admin-password.txt` next to the users file. The password is not written to stdout/stderr or Kafka log topics. Deployment initial passwords must be changed after first login or supplied through a mounted users file.
LDAP/OAuth2 credentials can use Indeed PAM/AAPM `secret://id` references. Blank password and client secret fields preserve configured values. Authorization settings never return them. See [administrator guide](SYSTEM_ADMIN_GUIDE.en.md) for migration.

Roles:

- `viewer`: Dashboard and Events;
- `editor`: all rule/catalog views except Authorization, Runtime Settings, and Git Settings;
- `admin`: all menus, Authorization, Runtime Settings, Git Settings, and user password reset.

CMDBuild/Zabbix backend credentials are separate from UI login. UI authentication through Local/MS AD/IdP is not used as CMDBuild/Zabbix API credentials. Zabbix uses `Zabbix:ApiToken` first; if absent, Zabbix login/password are requested for the server-side session. CMDBuild login/password are requested for the server-side session at the first CMDBuild API operation.

Minimum permissions by operation:

- CMDBuild for UI/catalog sync: REST API login and read-only access to metadata classes/attributes/domains, lookup types/values, current-card relations, and target cards reachable through reference/domain chains used by `source.fields[].cmdbPath`. CMDBuild card create/update/delete permissions are not required for catalog sync.
- CMDBuild for `Webhook Setup` load/analyze: read access to ETL/webhook records through REST v4 `/administration/etl/webhook/?detailed=true`.
- CMDBuild for `Load into CMDB`: create/update/delete, or equivalent modify permissions, on ETL/webhook records through REST v4 `/administration/etl/webhook/`. These permissions are needed only by operators who actually apply webhook plans to CMDBuild; they are not needed by viewers or for ordinary catalog sync.
- CMDBuild for quick audit: read-only access to metadata classes/attributes, selected class cards, and `ZabbixHostBinding`; Zabbix user/API token must have read-only `host.get` access with groups, parent templates, and interfaces, plus `maintenance.get` to check membership for expected maintenances.
- CMDBuild for `Apply CMDBuild preparation` in the `Audit` section: CMDBuild model-administration permissions to create classes and attributes through `POST /administration/classes` and `POST /administration/classes/{class}/attributes`. These permissions are not needed for the audit plan check.
- CMDBuild service account for `cmdbkafka2zabbix`: read-only access to source cards and `ZabbixHostBinding` when `Cmdbuild:HostBindingLookupEnabled` is enabled; these permissions are in addition to the resolver's attributes/cards/relations/lookups access required by `cmdbPath`.
- CMDBuild service account for `zabbixbindings2cmdbuild`: read/update permissions on cards of classes participating in conversion rules to write/clear `zabbix_main_hostid`, plus read/create/update permissions on the `ZabbixHostBinding` service class. If additional profiles are used, the service also needs list/read access to this class to find existing bindings.
- The backend restricts writes to the managed `cmdbwebhooks2kafka-*` prefix, but this is an application guard, not a replacement for CMDBuild permissions. The CMDBuild account should still be restricted as narrowly as the CMDBuild permission model allows.
- Zabbix for UI/catalog sync: API access and read-only access to used host groups, template groups, templates, hosts/tags, and optional catalogs read through `*.get`, including `template.get` subselects for item keys, LLD rules, inventory links, and template groups.
- The separate `zabbixrequests2api` service, which actually applies monitoring, needs host create/update/delete permissions and read access to related groups/templates. Because `Zabbix:AllowDynamicHostGroupCreate` is enabled in the shipped configs, this API user also needs `hostgroup.create`.

For dynamic host groups, the writer runs `hostgroup.get` by name before `host.create/host.update`. If the group exists, `groupid` is substituted into the payload. If it is missing and `Zabbix:AllowDynamicHostGroupCreate=true`, the writer calls `hostgroup.create` and then substitutes the new `groupid` into the same request, so the host is immediately linked to the newly created group. If it is missing and creation is disabled, no Zabbix write is executed and the response contains `auto_expand_disabled`. Tags have no separate Zabbix catalog object in this flow: a dynamic tag is sent directly in `params.tags[]` of the current host payload.

Runtime Settings can edit CMDBuild/Zabbix endpoints, Zabbix API key, audit storage, Kafka Event Browser settings, and health/reload endpoints. In development, Event Browser topics come from `EventBrowser:Topics`; `MONITORING_UI_EVENTS_TOPICS` and `MONITORING_UI_EVENTS_TOPICS_JSON` cannot be used together. In Production, Compose owns the topic list through `MONITORING_UI_EVENTS_TOPICS_JSON`, built from pipeline, DLQ, and structured-log topic variables; Runtime Settings displays but cannot replace that list, and CSV `MONITORING_UI_EVENTS_TOPICS` is rejected. For `SaslSsl` and `SaslPlaintext`, `SecurityProtocol`, `SaslMechanism`, `Username`, and `Password` are required; supported mechanisms are `Plain`, `ScramSha256`, and `ScramSha512`. Validation occurs when Runtime Settings is saved and before Kafka reads, so a disabled Event Browser does not block BFF startup. `AuditStorage` selects `postgresql` for medium and large production installations or `sqlite` for development and small installations. SQLite is intended as an estimate for up to 1000 monitored objects, and can be acceptable up to 2000 objects with moderate event flow and short audit retention; larger scale, high user concurrency, or long audit retention should use PostgreSQL. The setting stores provider, connection string, PostgreSQL schema, `AutoMigrate`, and `CommandTimeoutSeconds`. Audit code must use the shared storage layer and be validated against both DB engines, without SQL tied only to SQLite or only to PostgreSQL. Git Settings edits only rules-file storage/read settings and can write rules JSON plus a neighboring `*.webhooks.json` into a local working copy without commit/push. CMDBuild/Zabbix `Use IdP` flags are not supported and must not be displayed.

Audit model:

- the `Audit` section prepares the CMDBuild model for reverse links to Zabbix. Check builds a plan without changes, while apply creates missing elements in the managed CMDBuild system as an administrator operation;
- every class participating in conversion rules receives the `zabbix_main_hostid` attribute. It stores the `hostid` of the main Zabbix host for a concrete CMDBuild card and makes it directly visible which card is already monitored. This attribute belongs only to the main host profile and does not describe additional profiles;
- the service class `ZabbixHostBinding` supports the extended logic. One card of this class represents the link `CMDBuild class + card id + hostProfile -> Zabbix host`. It is needed when one CMDBuild card creates several Zabbix hosts through additional `hostProfiles`;
- the administrator chooses in the CMDBuild tree where `ZabbixHostBinding` should be created. Its baseline attributes are `OwnerClass`, `OwnerCardId`, `OwnerCode`, `HostProfile`, `ZabbixHostId`, `ZabbixHostName`, `BindingStatus`, `RulesVersion`, and `LastSyncAt`;
- attribute meaning: `OwnerClass`/`OwnerCardId`/`OwnerCode` identify the source card, `HostProfile` identifies the profile from rules, `ZabbixHostId`/`ZabbixHostName` identify the Zabbix object, `BindingStatus` stores binding state, `RulesVersion` stores the rules version, and `LastSyncAt` stores the last successful synchronization time.
- `zabbixbindings2cmdbuild` fills these elements automatically after a successful Zabbix write: the main profile writes `zabbix_main_hostid` to the source card, while additional profiles write separate `ZabbixHostBinding` cards.
- quick audit in the `Audit` section performs a read-only comparison between selected CMDBuild classes and Zabbix: using current conversion rules it calculates the expected host/profile, binding (`zabbix_main_hostid` or `ZabbixHostBinding`), interface address, host groups, templates, maintenance, and status, then compares them with `host.get` and bulk `maintenance.get`. It does not perform auto-fixes and is intended as the first discrepancy check before full audit. CMDBuild cards are read in `limit/offset` batches: `Run quick audit` reads the current offset, while `Next batch` increases offset by the current max-cards-per-class limit;

The Rules view loads current JSON, validates local JSON, performs dry-run, creates an empty production starter, saves JSON through the browser, and can publish a revision-checked draft to the configured active rules mount. `monitoring-ui-api` does not commit or push git.

Rules format `schemaVersion: "0.2"` uses one mandatory `when.expression` tree. Group operators are `all`, `any`, and `not`; leaf operators are `always`, `equals`, `notEquals`, `regex`, `notRegex`, `exists`, and `empty`. `not` has exactly one child, and `all`/`any` have one or more children. Equality and regex operators never match blank input; use `empty` explicitly. The editor provides this tree as `AND`/`OR`/`NOT` groups and `Field | Operator | Value` rows. Legacy `allRegex`, `anyRegex`, `fieldExists`, `fieldsExist`, `fallback`, and `defaults.templates` are rejected by load, validation, and publish; customer rules must be converted before upgrading, with no automatic compatibility layer. Monitoring is explicit: no matching `hostProfiles[]` produces `no_host_profile_matched`; a matching profile with no matching `templateSelectionRules[]` produces `no_template_rule_matched` for `create` and `update`. Neither case emits a Zabbix request. A `delete` keeps running without templates so that it can clean up a previously created host. Route `fallbackMethod` remains only for resolving the Zabbix host id after a profile has already been selected.

Each enabled route must match its event: `host.create` + `hostCreateJsonRpcRequestLines`, `host.update` + `hostUpdateJsonRpcRequestLines`, `host.delete` + `hostDeleteJsonRpcRequestLines`. Create requires `requiresZabbixHostId=false` with no fallback; the other two require `true` and `host.get` with `hostGetByHostJsonRpcRequestLines`. A rendered method or metadata mismatch yields `event_route_mismatch` before any Zabbix mutation. Update preview applies suppression and template conflicts without reading live bindings. `possibleMethods` lists possible outcomes, not executed operations.

`Create empty` generates a no-op starter from runtime settings and CMDBuild/Zabbix catalog caches. CMDBuild cache must contain classes/attributes, and Zabbix cache must contain host groups/templates. The generated JSON is stored in the local file area and saved only through the browser.

Conversion Rules Management supports reference expansion, domain expansion, add/modify/delete rules, undo/redo, and `Save file as`. In edit mode the lower three-column preview is hidden; the CMDBuild class selector shows the class hierarchy with indentation and disables superclass/prototype classes, falling back to the nearest concrete subclass when a superclass was previously selected. Modification starts with no rule selected automatically; the operator can start from a rule, CMDBuild class, class attribute field, or conversion structure. Linked lists are filtered, and when a single matching rule remains it is selected automatically and loaded into the same editor form. The editor filters dependent fields, clears the leaf field and target after class changes, and saves changed class/field/structure/target/priority/regex/name back into draft JSON. Raw CMDBuild reference ids are not offered as IP/DNS leaves; operators choose the resolved nested leaf instead. When two classes have same-named leaves, the editor keeps separate internal source keys but shows configured `cmdbPath` fields in dropdowns as readable paths such as `mgmt -> ipAddr / routeCore`; generated keys like `routeCoreMgmtIpAddr` remain in JSON/tooltips. CMDBuild 1:N domains that are already exposed as reference attributes on the selected class are hidden from leaf choices, so the same related attributes are not offered through both reference and domain paths; real N:N relations remain available. The add/modify editor exposes virtual `hostProfile` and `outputProfile` fields; the converter fills them for each `hostProfiles[]` entry, so they can restrict a template/group/tag rule to a specific fan-out profile. `outputProfile` is not valid in a profile-scoped rule. When `Limit rule to selected hostProfile` is enabled, the `CMDBuild class` selector is hidden, a `hostProfile / class` context is shown instead, the field selector is labelled with that class, `className` is not added to the condition, and the condition builder offers only fields compatible with that profile class plus `eventType` and `hostProfile`; a global rule keeps independent class and field selection. A scoped rule must contain one positive `hostProfile = ...` condition in the mandatory root `all` branch and cannot read a field whose configured `cmdbPath` belongs to another CMDBuild class. For `interfaceAddress`, the editor validates target semantics: an IP-looking CMDBuild attribute cannot be saved as DNS target `interfaces[].dns/useip=0`, a DNS/FQDN-looking attribute cannot be saved as IP target `interfaces[].ip/useip=1`, and an unconfirmed address field must be made explicit through name/source metadata or `validationRegex`; for `cmdbPath`, address semantics are detected from the final leaf, not from the reference-branch name. For `Tag rule` and `Host group rule`, the editor can save a dynamic target from a CMDBuild leaf only when the matching runtime switch is enabled; in the UI this is a separate target option, not an empty field. For templates, interfaces, inventory, and macros, an empty target remains an error. Template targets are additionally checked against `Zabbix Metadata`: if the selected template plus defaults/selected templates after `templateConflictRules` still leaves a duplicate item key, duplicate LLD rule key, or duplicate inventory link, the target is marked red and save is blocked. `Reset fields` clears the selected rule and filters in modify mode and clears leaf/target in add mode. Green borders mean compatible, red borders mean required/conflicting, and yellow borders mean the value came from the rule but is not confirmed by the current catalog/filter. `Current rule target / missing from Zabbix catalog` is inconsistent, shown in red, and blocks saving just like a missing CMDBuild class/attribute. The dedicated `Monitoring profiles` block manages `hostProfiles[]`: the operator selects CMDBuild class, `Main`/`Additional` profile type, IP/DNS leaf, IP/DNS mode, local Zabbix `interfaces[]` profile. Adding or modifying a normal conversion rule no longer creates `hostProfiles[]` implicitly; if a class has no applicable profile, Logical Control reports the `no_host_profile_matched` risk and the profile must be created in the dedicated block. An additional profile is created as a separate fan-out profile with the `HostProfileName` suffix, a filled-leaf-or-`delete` condition, its own `interfaces[].valueField`, and the selected `interfaceProfileRef`; when an existing profile is renamed, exact `hostProfile` conditions in scoped rules are renamed too. Deleting a profile from this block removes `hostProfiles[]` and rules explicitly scoped to that `hostProfile`; it does not delete a Zabbix host in the managed system. The `Assignments` counter counts only rules with an explicit `hostProfile` condition. Logical Control highlights missing CMDBuild/Zabbix elements, also treats a source class without a matching `hostProfiles[]` as a rules error that would become `no_host_profile_matched`, highlights incompatible Zabbix template sets found through `Zabbix Metadata`, and, when CMDBuild webhooks are loaded in the current UI session, shows warnings for missing managed webhooks or payload fields required by rules; the operator saves the corrected JSON through the browser.

### Profile-bound selection rules

The current rule editor has no global selection-rule mode; this contract supersedes the older generic editor description above. Its form always shows the required monitoring-profile list and the object-condition tree. Until the operator selects one existing `hostProfile`, the fixed constraint reads `hostProfile = not selected`, the tree is disabled, and saving is blocked. Once selected, the CMDBuild class is derived from that profile and is not an editable field. The selected profile is displayed separately as the fixed `hostProfile = ...` constraint and is written into the mandatory root `all` branch when the rule is saved. Operators edit a separate object-condition tree using `all`, `any`, `not`, `equals`, `notEquals`, `regex`, `notRegex`, `exists`, and `empty`; the regex operators take a regular expression as their value. Only fields compatible with the profile class and `eventType` may be used in that tree. The CMDBuild field selector is shown only for a `dynamicFromLeaf` target and is labelled as its dynamic value field. Existing selection rules that do not satisfy this contract, or reference a missing profile, remain ignored by the converter and block BFF validation/publish until corrected. No automatic migration or fallback is provided.

If an existing `hostProfiles[]` entry is present but its `interfaces[].valueField` still points to a raw reference id or another invalid address field, Logical Control can replace that field with a class-scoped IP/DNS leaf in the in-session draft.

`Webhook Setup` is available to `editor` and `admin`. Using it is optional: operators can configure webhooks manually in CMDBuild or use the webhook files saved together with the conversion rules file. `Load from CMDB` reads current CMDBuild ETL webhooks through the BFF and session-scoped CMDBuild credentials; after load, current webhooks are shown for reference, and the create/update/delete plan is built separately by `Analyze rules`. `Analyze rules` reloads the current conversion rules and CMDBuild catalog cache every time, treats conversion rules as the source of truth for webhook payload, builds `webhook requirements` for all used source fields, and derives desired webhooks from those requirements. When rules use a lookup/reference/domain leaf, the webhook payload receives only the nearest required CMDBuild placeholder for the current card, while the converter later resolves the leaf by `source.fields[].cmdbPath` metadata. Missing lifecycle webhook records are proposed as `Create` with the namespaced code `cmdbwebhooks2kafka-zabbix-host-<class>-<event>`, records with different body/event/target/method/url/non-Authorization headers/active/language as `Update`, and obsolete owned `cmdbwebhooks2kafka-*` records, including old short-code lifecycle records, as `Delete`. If an existing CMDBuild webhook lacks payload fields required by rules for that class, the summary, row details, and operation reason show the concrete payload keys and the rules that require them; without applying that operation or manually updating the webhook, those values will not reach the Kafka event and will not be available to the converter. Each table row can expand its payload: green marks added values, red marks deleted values, and black marks current values. Clicking the value in the `Action` column opens details under that same row; the shared `Details` panel is below the table and uses the same highlighting for current/desired/delete text. When existing webhooks are analyzed, their loaded body is preserved and optional source fields are added only when rules for that class actually need them; adding an independent class must not turn unrelated hooks into `Update`. The UI must not add a duplicate key with another case or alias, for example `OS` next to an existing `os`. A `cmdbPath` rooted in another class, for example `OtherClass.Attribute1.Attribute2`, must not create a placeholder in the current class webhook. The row `Edit` button opens JSON for that concrete webhook; saving the edit changes only the current plan, and for a loaded CMDB row it creates a selected `update` operation. Delete operations are not selected by default. `Delete selected` applies only selected `Delete` operations and does not send `Create`/`Update` operations; other changes are applied by the general `Load into CMDB` button. Undo/redo works on the in-session operation selection and does not roll back an already executed `Load into CMDB` command, because that command changes the managed system. `Save file as` exports only the JSON plan through the browser and does not change CMDBuild, the backend rules file, or git; token/password/secret/API key/Authorization values in exported webhook JSON are masked as `XXXXX`. `Load into CMDB` applies only selected operations through REST v4 `/administration/etl/webhook/`, but it preserves existing `headers.Authorization` during ordinary updates. Authorization rotation is a separate `Sync Authorization` operation that updates only that header on owned managed webhooks, using `Cmdbuild:Webhooks:AuthorizationHeader` or `CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER`. The backend restricts this workflow to the managed `cmdbwebhooks2kafka-` prefix, and for `update`/`delete` it reloads current CMDBuild webhooks and applies the action only to the found owned managed record with the same `code`; webhooks owned by other microservices are not overwritten or deleted.

One `Load into CMDB` request accepts no more than 100 operations. Above the limit, the BFF rejects the complete batch before contacting CMDBuild.

## Runtime Cache And State

Do not commit:

- `src/monitoring-ui-api/data/*.json` catalog cache;
- `src/monitoring-ui-api/state/ui-settings.json`;
- `src/monitoring-ui-api/state/users.json`;
- `src/monitoring-ui-api/state/bootstrap-*-password.txt`;
- runtime state files under service `state/`;
- production secrets.

## Rules Conversion Model

`Model.*` in T4 templates is the intermediate `cmdbkafka2zabbix` model, not a direct CMDBuild or Zabbix object.

Supported data groups include base fields, dynamic source fields through `Model.Field("fieldName")`, `Interface` for backward compatibility, `Interfaces` for multiple interfaces, host identity, groups/templates/tags, and extended host parameters: `Status`, `ProxyId`, `ProxyGroupId`, `TlsPsk`, `Macros`, `InventoryFields`, `Maintenances`, `ValueMaps`.

`hostProfiles[]` controls two scenarios:

- one CMDB object -> one Zabbix host with several `interfaces[]`;
- one CMDB object -> several Zabbix hosts through fan-out when profiles need different names, templates, groups, or lifecycle.

CMDBuild class names, attributes, and source field names are not built-in product constraints. They are defined by webhook body and rules: `source.fields`, `source.fields[].source`, `source.fields[].cmdbAttribute`, `source.fields[].cmdbPath`, `hostProfiles[].interfaces[].valueField`, selection rules, and T4. When different CMDBuild classes expose a leaf with the same name, the rules UI scopes catalog choices by the `cmdbPath` root class and creates a separate source key for the new class instead of reusing an existing path from another class.

The active demo/e2e file `rules/cmdbuild-to-zabbix-host-create.json` remains a dev verification ruleset. Its base model is the abstract `C2MTest*` test model, but concrete classes from the current CMDBuild catalog can be added during smoke checks. That is not a product constraint or a hard-coded model dependency: each added class must have `source.entityClasses`, an IP/DNS source field, a matching `hostProfiles[]` entry, and webhooks.

For `C2MTestCI`, `main` maps `PrimaryIp`/`DnsName` to `ip_address`/`dns_name`, adds `ExtraInterface1Ip` and `ExtraInterface2Ip` as SNMP interfaces on the same Zabbix host, resolves reference/domain leaf paths through `source.fields[].cmdbPath`, and creates separate hosts from `SeparateProfile1Ip`/`SeparateProfile2Ip` with suffixes `-separate-profile-1` and `-separate-profile-2`.

To add a new fixed IP to the main host, add a CMDBuild attribute, webhook field, `source.fields`, and a `hostProfiles[].interfaces` entry. To add a separate monitoring profile, add a named source field and a separate `hostProfile` with its own suffix; create it through the first `Monitoring Rules -> Profiles` menu item, then choose it in the Conversion Rules Management form before assigning templates/groups/tags with profile-bound object conditions. Arbitrary or unknown-size IP arrays in a single webhook field are not currently supported.

## ELK Logging

Until ELK exists, .NET services and `monitoring-ui-api` write structured JSON logs to their Kafka log topics and continue writing JSON logs to stdout/stderr.
When ELK is available, set `ElkLogging:Mode=Elk` or enable `ElkLogging:Elk:Enabled`, fill endpoint/index/API key, and disable Kafka log sink if needed.

## Observability

All backend services expose `GET /metrics` in Prometheus text format. Baseline metrics include `cmdb2monitoring_service_started_at_seconds` and `cmdb2monitoring_events_total{service,name}`; `monitoring-ui-api` also publishes `cmdb2monitoring_queue_lag`, `cmdb2monitoring_queue_status`, `cmdb2monitoring_queue_threshold`, and `cmdb2monitoring_queue_state_error` from the current `QueueMonitor` configuration. For `mode="Lag"` the value is consumer pipeline lag from Kafka high watermark and worker state; for `mode="TopicDepth"` the value is DLQ topic depth.

Operational artifacts:

- `deploy/observability/prometheus/cmdb2monitoring-alerts.yml` - alert rules for missing metrics, queue lag/DLQ depth, auth failures, catalog sync failures, rules reload failures, DLQ publication, and Zabbix request failures;
- `deploy/observability/grafana/cmdb2monitoring-dashboard.json` - service, queue, and pipeline event dashboard;
- `scripts/validate-observability.sh` - static validation for dashboard/rules and `scripts/live-smoke.mjs`.

Prometheus should scrape `/metrics` from `cmdbwebhooks2kafka`, `cmdbkafka2zabbix`, `zabbixrequests2api`, `zabbixbindings2cmdbuild`, and `monitoring-ui-api`. If Kafka is unavailable to `monitoring-ui-api`, queue gauges remain exposed, but `cmdb2monitoring_queue_status` becomes `0` and `cmdb2monitoring_queue_state_error` is `1`.

## Live Smoke

Use the guarded script for live create/update/delete checks:

```bash
node scripts/live-smoke.mjs --dry-run
node scripts/live-smoke.mjs --execute --code C2M-SMOKE-001 --confirm C2M-SMOKE-001
```

By default it targets the dev environment: `C2MTestCI`, webhook `http://localhost:5080/webhooks/cmdbuild`, and Zabbix `http://localhost:8081/api_jsonrpc.php`. Credentials have no built-in values; provide an API token or login/password through CLI arguments or `C2M_SMOKE_*` environment variables. Production-like execution requires explicit `--environment prod`, a test `--code` with the `C2M-SMOKE-` prefix, and matching `--confirm`. The script checks `/ready`, reloads rules, cleans up an old test host, sends `create`, `update`, and `delete` webhooks, and verifies the final state through the Zabbix API.

## Extended Debug Logging

All backend services, including Node.js `monitoring-ui-api`, support the `DebugLogging` section with `Basic` and `Verbose` levels. Extended debug events are emitted through the main structured logging pipeline at `Information`, so they reach Docker stdout/stderr, Kafka log topics while `ElkLogging:Mode=Kafka`, ELK when the ELK sink is enabled, and syslog if Docker uses a syslog logging driver. `Verbose` emits only safe payload metadata: byte size, SHA-256 fingerprint, and field names. It never emits raw CMDB/Zabbix values, `Authorization`, tokens, passwords, secrets, API keys, private keys, or connection strings.

## Pre-Commit / Pre-Push Checks

```bash
./scripts/test-configs.sh
./scripts/dotnet build src/cmdbwebhooks2kafka/cmdbwebhooks2kafka.csproj -v minimal
./scripts/dotnet build src/cmdbkafka2zabbix/cmdbkafka2zabbix.csproj -v minimal
./scripts/dotnet build src/zabbixrequests2api/zabbixrequests2api.csproj -v minimal
./scripts/dotnet build src/zabbixbindings2cmdbuild/zabbixbindings2cmdbuild.csproj -v minimal
./scripts/dotnet build tests/configvalidation/configvalidation.csproj -v minimal
./scripts/dotnet build tests/cmdbresolver/cmdbresolver.csproj -v minimal
npm --prefix src/monitoring-ui-api test
./scripts/validate-production-runtime.sh
./scripts/validate-observability.sh
git diff --check
```

Smoke checks:

- `create`: CMDBuild -> Kafka -> Zabbix `host.create` -> response topic -> host exists in Zabbix;
- `update`: CMDBuild -> Kafka -> fallback `host.get -> host.update` -> response topic -> fields changed in Zabbix;
- `update` with a new profile: fallback `host.get -> host.create` even with the `create` route disabled;
- `delete` with `onEntityDelete=delete`: identity check via `host.get` -> `host.delete` -> host removed from Zabbix;
- binding: successful `host.create/update/delete` -> `zabbix.host.bindings.*` -> `zabbixbindings2cmdbuild` -> `zabbix_main_hostid` or `ZabbixHostBinding` updated in CMDBuild.

The fast regression suite `tests/cmdbresolver` is included in `./scripts/test-configs.sh` and does not require live CMDBuild/Zabbix/Kafka. It verifies that two consecutive update events using the same resolver instance reread CMDBuild lookup values, reference leaf cards, and domain leaf cards. A separate scenario checks the full path into converter output: the updated domain leaf value must appear in dynamic `groups[]` as a host group with `createIfMissing=true`.

The editor completeness plan is in `TEST_PLAN_MAPPING_EDITOR.md` and `TEST_PLAN_MAPPING_EDITOR.en.md`.

Demo order:

```bash
node scripts/cmdbuild-demo-schema.mjs --apply
node scripts/cmdbuild-demo-instances.mjs --apply
node scripts/cmdbuild-demo-e2e.mjs --apply
```

`--cleanup-zabbix` deletes only old demo hosts `cmdb-c2mtestci-*`. The current live E2E does not include a DNS-only host; all demo cards have `PrimaryIp`. DNS fallback exists in rules and should be covered by a future `C2M-DEMO-013-DNS-ONLY` scenario.

`rules/cmdbuild-to-zabbix-host-create.json` remains the populated demo/e2e rules file for dev verification only. It is populated only for the `C2MTestCI` test model and related reference/domain leaf paths. Production Compose forces `CONVERSION_RULES_FILE_PATH=rules/cmdbuild-to-zabbix-host-create.production-empty.json` for both converter and UI; a customer deployment may replace it only with a prepared customer rules file. `rules/cmdbuild-to-zabbix-host-create.dev-empty.json` is the clean dev no-op starter generated from the empty installation profile; it already points to `cmdbuild.webhooks.dev` and `http://localhost:8081/api_jsonrpc.php`. Both starter files keep routes at `publish=false` until the operator fills classes, source fields, host profiles, Zabbix catalog IDs, T4 templates, and enables publication after verification. To work with the empty dev starter, load it in the UI or point `Rules.RulesFilePath` to it through config/env or Runtime settings.

## Git And Artifacts

One commit should contain related code, configs, `TZ_cmdb2monitoring.txt`, non-architecture documentation and English companions, relevant `aa/` artifacts when architecture changes, checks/tests, and documentation.

Do not commit `bin/`, `obj/`, `state/`, `.dotnet/`, `.nuget/`, `.env*`, runtime caches, or production secrets.
