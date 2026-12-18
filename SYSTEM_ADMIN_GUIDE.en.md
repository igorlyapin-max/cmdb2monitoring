# System Administrator Guide

This guide describes how to prepare and operate `cmdb2monitoring` from the system administrator side: service settings, CMDBuild, Zabbix, webhooks, reverse bindings, and common human-factor failure scenarios.

## ASPM rollout

Rotate any previously tracked development credentials still in use at the CMDBuild or Zabbix server.
Production retains separate `CMDBUILD_PASSWORD` and `CMDBUILD_WRITEBACK_PASSWORD` or Indeed PAM references.
Update or roll back Compose together with both Node images: older images lack `/app/scripts/ready.mjs`.
The probe checks `127.0.0.1:$PORT/ready` in four seconds without redirects; dashboard endpoints still use service DNS.
Request limits: 1000 class decisions, 512 excluded fields, 256 groups per role, 1000 authorization sync codes,
4096 changed fields per event. Split large webhook syncs into batches using `codes`.

## Responsibilities

Standard Compose starts `cmdbdependencies2kafka` even when recalculation is off. Supply a separate mandatory `DEPENDENCIES_ADMIN_TOKEN` to the BFF and worker before deployment. On upgrade migrate overrides from `dependencies.env` to `production.env` without the profile selector. Validate the effective deployment. Do not log rendered Compose JSON: it contains secrets.

```bash
docker compose --env-file deploy/production.env \
  -f deploy/compose.production.yml config --format json |
  ./scripts/validate-production-runtime.sh --production
```

Configure Kafka (`LOGS_ENABLED=true` and a dedicated writable topic), syslog (insert `-f deploy/compose.logging-syslog.yml` before `config`) or Vector (append `--collector-config /path/to/vector.json`, direct service-labelled docker_logs to HTTP). No arguments validate templates only. Confirm actual receipt of `service_started`. See [upgrade and reconciliation](PROJECT_DOCUMENTATION.en.md#upgrade-and-reconcile-results).

Assign `cmdbdependencies2kafka` a distinct `DEPENDENCIES_GROUP_ID`. Production rejects `Plaintext` and `SaslPlaintext` unless `ALLOW_PLAINTEXT_KAFKA=true`. Use `SECRETS_PROVIDER=None` for literal values. For references, set `SECRETS_PROVIDER=IndeedPamAapm`, HTTPS `PAMURL`, and `PAMTOKEN` or `PAMUSERNAME` and `PAMPASSWORD`. `KAFKA_PASSWORD`, `CMDBUILD_TOKEN` and `CMDBUILD_PASSWORD` accept `secret://path.name` and `aapm://name` (with `PAMDEFAULTACCOUNTPATH`). Precedence: `KAFKA_PASSWORD`, `SASLPASSWORD`, `SASLPASSWORDSECRET` (also accepts a bare ID); a CMDBuild token overrides the password. Supply a dedicated literal `DEPENDENCIES_ADMIN_TOKEN`.

With `LOGS_ENABLED=true`, SASL access is needed at startup even while processing is off. Otherwise Kafka connects on activation. CMDBuild credentials are needed when reading the catalog or cards. Restart the worker after rotating resolved values. `pam_config_invalid` indicates invalid application settings or reference; `pam_unavailable` indicates a failed request or invalid response. Preflight does not prove resolution or Kafka write access. Check test message delivery and increases in `dependency_pam_failures_total` and `dependency_log_failures_total`.

The system administrator is responsible for:
- microservice, Kafka topic, CMDBuild, and Zabbix availability;
- UI/BFF and microservice runtime settings;
- service accounts and minimum permissions;
- CMDBuild model preparation for monitoring audit;
- CMDBuild webhook loading and control;
- publishing the rules file to the agreed production storage;
- pressing `Reload conversion rules` after publishing rules;
- checking rules versions on the Dashboard.

The rule developer is responsible for rules-file content: source fields, `cmdbPath`, host profiles, selection rules, templates, groups, tags, suppression, and T4 payload. An administrator can publish the file, but should not make semantic mapping decisions without the rule developer.

## Initial Preparation

1. Check environment compatibility.
   - CMDBuild: `4.2.x` with REST API v4 and flat webhook JSON.
   - Zabbix: `7.0.x LTS` or a compatible 7.x JSON-RPC version.
   - Kafka: `3.x`, topics are created by external infrastructure.
   - Audit storage: PostgreSQL for medium and large installations; SQLite is allowed for development and small installations.

2. Prepare Kafka topics.
   - CMDBuild events: topic for `cmdbwebhooks2kafka`.
   - Zabbix requests: topic for `cmdbkafka2zabbix -> zabbixrequests2api`.
   - Zabbix responses: topic for `zabbixrequests2api`.
   - Zabbix bindings: topic for `zabbixrequests2api -> zabbixbindings2cmdbuild`.
   - Log topics for services when enabled in configuration.

3. Configure microservices.
   - `cmdbwebhooks2kafka`: webhook URL, network access or reverse proxy auth for inbound webhooks, Kafka input.
   - `cmdbkafka2zabbix`: CMDBuild REST URL, rules provider, `HostBindingLookupEnabled`, Kafka input/output.
   - `zabbixrequests2api`: Zabbix API URL/token, validation settings, dynamic host group creation.
   - `zabbixbindings2cmdbuild`: CMDBuild REST URL, service account for writing bindings.
   - `monitoring-ui-api`: endpoints, Kafka Event Browser, auth, runtime settings, git settings.
   - For temporary backend-service diagnostics, including `monitoring-ui-api`, enable `DebugLogging:Enabled=true` with `Basic` or `Verbose`; `Verbose` writes only payload byte size, SHA-256 fingerprint, and field names, never raw CMDB/Zabbix values, and must not remain enabled permanently.
   - For production Docker/Compose, use `deploy/compose.production.yml` and the env template `deploy/production.env.example`; Docker healthchecks must call `/ready`, state/cache must be mounted as volumes, and logs must go to stdout/stderr and Kafka log topics. The platform selects the Docker logging driver; use `deploy/compose.logging-syslog.yml` with an explicit `SYSLOG_ADDRESS` for syslog.
   - For Prometheus/Grafana, use `deploy/observability/prometheus/cmdb2monitoring-alerts.yml` and `deploy/observability/grafana/cmdb2monitoring-dashboard.json`; live create/update/delete smoke starts with `node scripts/live-smoke.mjs --dry-run`, then `--execute --confirm`.
   - Docker image build, local registry publishing, Kafka topics, per-service secrets, and external-system permissions are described in `DEPLOYMENT_LOCAL_REGISTRY.md`.

4. Configure UI roles.
   - `viewer`: Dashboard and Events.
   - `editor`: rule, catalog, webhook, and audit work sections without admin settings.
   - `admin`: all menus, including Authorization, Runtime settings, and Git Settings.
   - Select one method: local, MS AD / LDAP, or IdP (SAML2, OAuth2/OIDC). External sign-in disables local login.
   - Before upgrading IdP deployments, provision groups in the provider and check `Idp:RoleMapping`, including `viewer`. LDAP enrichment and implicit viewer access are removed. Active OIDC requires `Issuer`, `JwksUrl` and a group source before startup.
   - Under System → Authorization, enter the [provider settings](PROJECT_DOCUMENTATION.en.md) and one group per line. Choose Verify access. Supply administrator credentials for LDAP or switching back to local; sign in through the popup for IdP. Check the source, groups and roles. Saving requires a verified `admin` in the same session with unchanged settings (default: ten minutes). All users must sign in again after saving.
   - Before switching sign-in methods, save or discard other drafts listed by the UI. The server controls verification expiry. Verify again after changing the local administrator credentials or the active provider secret, including a different PAM reference with the same value. Runtime, Git and authorization settings are serialized within a single BFF process.
   - For emergency recovery set `MONITORING_UI_USE_IDP=false` in the BFF environment, recreate the BFF and sign in as a local administrator. Remove the override before reactivating external login.

## Minimum Permissions

CMDBuild:
- UI catalog sync: read-only access to metadata classes/attributes/domains, lookup types/values, target class cards, related reference/domain classes, and current-card relations.
- Webhook Setup, `Load from CMDB`: read access to ETL/webhook records.
- Webhook Setup, `Load into CMDB`: create/update/delete or equivalent modify permissions on ETL/webhook records.
- Audit, `Run quick audit`: read-only access to metadata classes/attributes, selected class cards, and `ZabbixHostBinding`; Zabbix needs read-only `host.get` with interfaces, groups, and parent templates, plus `maintenance.get` to check membership for expected maintenances.
- Audit, `Apply CMDBuild preparation`: model administrator permissions to create classes and attributes.
- `cmdbkafka2zabbix`: read-only access to source cards and `ZabbixHostBinding` when `Cmdbuild:HostBindingLookupEnabled` is enabled.
- `zabbixbindings2cmdbuild`: read/update on participating class cards for `zabbix_main_hostid`, read/create/update on `ZabbixHostBinding`.

Zabbix:
- UI catalog sync: API access and read-only access to host groups, template groups, templates, hosts/tags, and extended catalogs.
- `zabbixrequests2api`: host create/update/delete, group/template read access, and `hostgroup.create` when dynamic host group creation is enabled.
- If a Zabbix API token is used, store it as a secret/env value. Login/password values are not persisted in runtime state.

## Runtime Settings

The `Runtime settings` menu configures UI/BFF operational endpoints and parameters:
- CMDBuild URL;
- Zabbix API URL and optional API key;
- Kafka Event Browser topics/security;
- AuditStorage provider/connection string/schema;
- dynamic Zabbix expansion from CMDBuild leaf;
- service health/reload endpoints.

AuditStorage:
- `postgresql` is the main option for medium and large installations.
- `sqlite` is for development and small installations. Estimate: up to 1000 monitored objects, acceptable up to 2000 with moderate event flow and short audit retention.
- Use PostgreSQL for high user concurrency, long audit retention, or larger object counts.

Important separation:
- UI/BFF settings in `Runtime settings` do not automatically change microservice configuration;
- `cmdbkafka2zabbix`, `zabbixrequests2api`, and `zabbixbindings2cmdbuild` settings live in their `appsettings*.json` or env/secret values;
- external UI authentication through MS AD/IdP is not used as CMDBuild/Zabbix API credentials.
- when PAM/AAPM is not used, set Secrets:Provider=None, leave PAMURL/PAMTOKEN/PAMUSERNAME/PAMPASSWORD and SASLPASSWORDSECRET empty, do not use secret:// or aapm://, and supply actual values through the protected deployment layer;
- service accounts can use `Secrets:Provider=IndeedPamAapm` and `secret://id` references; the actual secret is read from Indeed PAM/AAPM and must not be stored in git or Docker images.
- the AAPM application token or application login/password is the application's bootstrap secret and must be provided through a Docker/Kubernetes secret, protected mount, another deployment-layer mechanism, or `PAMURL`/`PAMUSERNAME`/`PAMPASSWORD` env aliases.
- Kafka SASL can use the corporate `SASLUSERNAME`/`SASLPASSWORD`/`SASLPASSWORDSECRET` format; `SASLPASSWORDSECRET=AAA.LOCAL\PROD.contractorProfiles` becomes `secret://AAA.LOCAL\PROD.contractorProfiles` and is read from PAM/AAPM.

## Active Rules File And Git Copies

In production, `RULES_HOST_PATH` points to a host directory with rules files. One `CONVERSION_RULES_FILE_PATH` sets the same relative path for `cmdbkafka2zabbix` and `monitoring-ui-api`; the directory is mounted as `/app/rules:ro` in the converter and as `/app/rules:rw` in the UI.

The default is `rules/cmdbuild-to-zabbix-host-create.production-empty.json`. It is a safe no-op starter with no CMDBuild classes and no event routes with `publish=true`. The demo/e2e file `rules/cmdbuild-to-zabbix-host-create.json` must not be selected as the active rules file in a customer deployment.

Prepare the directory before starting Compose:

```bash
install -d -m 0755 /opt/cmdb2monitoring/rules
install -d -m 0755 -o 10001 -g 10001 /opt/cmdb2monitoring/rules/rules
install -m 0644 -o 10001 -g 10001 rules/cmdbuild-to-zabbix-host-create.production-empty.json /opt/cmdb2monitoring/rules/rules/cmdbuild-to-zabbix-host-create.production-empty.json
```

Keep the safe default in `production.env`, or select a prepared customer rules file in the same mounted directory:

```bash
CONVERSION_RULES_FILE_PATH=rules/customer-cmdbuild-to-zabbix.json
```

Before enabling `publish=true`, synchronize customer CMDBuild/Zabbix catalogs and use `Validate rules`. If the selected file is absent or unreadable, the converter has no fallback to demo/e2e rules and must not be applied to customer events.

On the `Conversion Rules Management` page, `Rules Editing` and `Administration` roles can select `Save and apply`. The UI validates JSON, atomically replaces only the active JSON, then calls `cmdbkafka2zabbix` reload. It does not change webhook artifacts or git. Publication requires the active-file revision read by the editor: if another editor saved changes first, the UI returns a conflict and retains the local draft without overwriting it. If reload is not confirmed, the new file remains on the mount; resolve the cause and select `Retry apply`.

The `Git Settings` page manages only local git working copies. It does not change the active production rules file and does not commit or push.

Compare both versions:
- rules version loaded by the microservice;
- active rules file version read by the UI.

`rulesVersion` should include date and time, for example `2026.05.05-1530-change-name`, so revisions are visually distinguishable.

## CMDBuild Preparation

### Catalog Sync

Run CMDBuild catalog sync in the UI before working with rules or audit. Repeat it after adding a class, attribute, lookup, or domain.

### Main Zabbix Host Attribute

Every concrete CMDBuild class participating in conversion rules needs a string attribute:

| Attribute | Purpose |
| --- | --- |
| `zabbix_main_hostid` | `hostid` of the main Zabbix host for a concrete CMDBuild card |

Recommended creation:
1. Open `Audit`.
2. Press `Check CMDBuild model`.
3. Review participating classes.
4. As administrator, press `Apply CMDBuild preparation`.

Manual creation is possible but less controlled. Attribute type: string/text, length up to 64.

### Additional Profile Class

When one CMDBuild card can create several Zabbix hosts through additional `hostProfiles[]`, the service class `ZabbixHostBinding` is required. It is general infrastructure for extended logic, not only a class for currently populated profiles. Actual cards are created for additional profiles.

Class attributes:

| Attribute | Type | Purpose |
| --- | --- | --- |
| `OwnerClass` | string 100 | Source CMDBuild class |
| `OwnerCardId` | string 64 | Source card id |
| `OwnerCode` | string 100 | Source card code |
| `HostProfile` | string 128 | `hostProfile` name from rules |
| `ZabbixHostId` | string 64 | Zabbix `hostid` |
| `ZabbixHostName` | string 255 | Zabbix technical host name |
| `BindingStatus` | string 32 | `active` or `deleted` |
| `RulesVersion` | string 128 | Rules version that created the binding |
| `LastSyncAt` | string 64 | Last write timestamp |

Recommended creation is through the `Audit` menu: the administrator selects where to create `ZabbixHostBinding` in the CMDBuild tree and applies preparation. This reduces the risk of wrong attribute names or types.

### Quick Audit

`Run quick audit` is read-only. The administrator or rule developer selects a CMDBuild class, enables child classes and the rules-only filter when needed, and the UI reads cards in `limit/offset` batches, calculates expected host/profile/interface/groups/templates/maintenance/status from the current rules file, and compares the result with Zabbix `host.get` and bulk `maintenance.get`. `Cards offset` sets the start of the batch for every selected class; `Next batch` increases offset by the current max-cards-per-class limit.

Use quick audit after changing rules, webhooks, or the CMDBuild model. Reported discrepancies mean the object was not created, binding was not written, the host still has an old name/address, host groups/templates/maintenance did not arrive, or monitoring status differs from rules. Quick audit does not fix data automatically.

## Webhook Setup

Webhooks must send flat JSON. Reference/lookup/domain values normally remain ids in the webhook, while the path to the leaf is stored in rules as `cmdbPath` metadata.

Workflow:
1. Sync CMDBuild catalog.
2. In `Webhook Setup`, press `Load from CMDB`.
3. Press `Analyze rules`.
4. Expand payload rows and check:
   - green - added;
   - red - deleted;
   - black - current actual state.
5. Edit a specific webhook if needed.
6. Apply selected operations with `Load into CMDB`.

Notes:
- UI undo/redo does not roll back changes already loaded into CMDBuild;
- `Save file as` can write a neighboring webhook-instructions file, but token/secret values are masked as `XXXXX`;
- `Load into CMDB` changes only managed webhooks with the `cmdbwebhooks2kafka-` prefix; for update/delete, the BFF reloads CMDBuild webhooks before applying and uses the record found by managed `code`, not the `id` from the JSON plan;
- if a rule requires a new source field and the webhook is not updated, the converter receives an empty or missing field and the rule will not fire;
- analyze webhooks again after each rules change.

## Zabbix Preparation

1. Create or check host groups, template groups, templates, macros, inventory fields, proxies, and other objects used by rules.
2. Run Zabbix catalog sync in the UI.
3. Sync `Zabbix Metadata`.
4. Check template conflicts.

Runtime protection:
- `zabbixrequests2api` validates host groups, templates, and template compatibility before `host.create/update`;
- on `template_conflict`, the service does not send the request to Zabbix and returns a clear error;
- conflicts are fixed in rules, Zabbix templates, or `templateConflictRules`.

## Dynamic Zabbix Expansion From CMDBuild Leaf

There are two independent levels:
- UI Runtime settings allow the rule editor to save dynamic targets for Tags and Host groups.
- `zabbixrequests2api`: `Zabbix:AllowDynamicHostGroupCreate` allows the writer to create missing host groups.

Behavior:
- Tags have no separate Zabbix catalog object in this flow; tag/value is sent directly in `params.tags[]`.
- A Host group is looked up through `hostgroup.get`; if missing and creation is allowed, `hostgroup.create` is called and the new `groupid` is substituted into the same host payload.
- If the UI switch is enabled but writer creation is disabled, the rule can be saved, but execution returns `auto_expand_disabled`.

Use dynamic leaf only after analyzing value variety. An uncontrolled CMDBuild attribute can create many host groups or tags.

## Update Behavior And Concurrent Edits

Zabbix host identification during update/delete:
1. explicit `zabbix_hostid` from webhook/source fields;
2. CMDBuild binding:
   - main host: `zabbix_main_hostid`;
   - additional hostProfile: `ZabbixHostBinding`;
3. When the ID is absent: `host.get` by exact `cmdb2monitoring.identity` tag. A matching name does not prove ownership.

The `update` route handles card changes independently of `create`, including dependency recalculation. No tag matches can allow creation under a matching rule. With `HostBindingLookupEnabled` off, only event IDs and the identity tag are available.
For `host_binding_not_found`, check the stored ID and the service account's access to the Zabbix host. For `host_binding_lookup_failed`, check converter access to the source card or `ZabbixHostBinding`. Update the card again after fixing the issue.

**Partial failure.** For `host_binding_lookup_failed`, check CMDBuild binding read access before taking any action in Zabbix. The worker waits for all declared replies or timeout, then marks the CI `failed`. `partial=true` indicates at least one confirmed success. After fixing the issue, retry from the journal. Only failed CIs are repeated, with **all profiles** evaluated again for each. No automatic retry for this failure. On HTTP 409 (`stale_operation`), review available actions in the refreshed journal.

If the main CI response omits the Host ID field or an active additional binding lacks a valid ID, the converter returns `host_binding_lookup_failed`. An explicitly empty main field or no additional binding row means no binding exists. Preview and quick audit apply replacements and case normalization to `hostNameTemplate` without adding a prefix. The `hostNaming` builder passes the name through unchanged.

When a retry is blocked, the journal explains why: processing disabled, index or Kafka not ready, class disabled, CI missing or dependency revision superseded. HTTP 409 does not increment the retry counter. The previous reasons, `partial` flag and attempt identifiers remain available until the new publication is confirmed.

Inject the same dedicated random secret into `cmdbdependencies2kafka`, `monitoring-ui-api` and `zabbixrequests2api` as `DEPENDENCIES_ADMIN_TOKEN`. A `secret://` or `aapm://` reference here prevents startup. This does not affect PAM support for Kafka and CMDBuild.

Merge with manual Zabbix changes:
- `groups[]`, `templates[]`, `tags[]`, `macros[]`, and `inventory` are applied as a merge with the current host state;
- external values not present in rules payload are preserved;
- values from rules are added or override matching keys;
- `templates_clear` is an explicit operation for removing conflicting templates;
- `interfaces[]` are not a free merge: their set is considered rules-owned, while the writer only substitutes existing `interfaceid` values for update.

Practical consequences:
- if another administrator manually added an extra host group, a normal rules update will not remove it;
- if a rule changes the same tag/value, macro, or inventory field, the rule-owned value will override it;
- interface set changes should be made through rules, not manually in Zabbix.

## Human-Factor Scenarios

| Scenario | What happens | Prevention |
| --- | --- | --- |
| CMDBuild class/attribute was added but catalog was not resynced | UI does not see the field or marks it inconsistent | Sync CMDBuild catalog before editing rules |
| Zabbix template/group was added but catalog was not resynced | UI cannot select it or logical control shows it missing | Sync Zabbix catalog and metadata |
| Rules were saved in the browser but not published to the microservice source | Dashboard shows different versions, converter keeps old rules | Check Dashboard versions and reload after publishing |
| Rule needs a new webhook field but webhook was not updated | Converter receives no value, mapping does not fire | Analyze and load webhooks after rules changes |
| Only the referenced card or relation changed | No source-card webhook | By default, update the source card. For automatic recalculation prepare Kafka topics and ACLs, approve the related class, enable recalculation under General and apply its dependency webhooks. For removals without a webhook wait for reconciliation or sync the index. See [instructions](PROJECT_DOCUMENTATION.en.md#related-card-recalculation). |
| A domain returns several related objects and the rule writes to a scalar Zabbix field | UI should block the mapping; manual JSON can be ambiguous | Use Zabbix multi-value structures or separate hostProfiles |
| Dynamic host group is enabled without value control | Many Zabbix groups can be created | Analyze values first, normalize lookup values, restrict with regex |
| `zabbixbindings2cmdbuild` is stopped or lacks permissions | Host is created, but `zabbix_main_hostid`/binding is not written; update uses fallback | Check health 5083, logs, and CMDBuild permissions |
| `hostProfile` is renamed | Computed additional Zabbix host name changes; old host is not deleted automatically | Treat rename as a migration: rules, cleanup, binding check |
| Old host without a binding or identity tag | Ownership cannot be confirmed by name | Verify ownership and record the correct Host ID in CMDBuild before enabling `update` |
| A superclass is selected in rules | UI should replace it with the nearest concrete class or block selection | Use only concrete CMDBuild classes |
| Template conflict was missed because metadata was stale | Runtime still blocks `host.create/update` | Sync metadata and fix `templateConflictRules` |

## Operational Checklist After Rules Change

1. Sync CMDBuild catalog if the model changed.
2. Sync Zabbix catalog and metadata if Zabbix objects changed.
3. In `Conversion Rules Management`, check hostProfiles, assignments, and dynamic targets.
4. In `Conversion Rules Logical Control`, fix critical errors.
5. In `Webhook Setup`, build the plan and apply CMDBuild changes.
6. Save rules JSON and check `rulesVersion`.
7. Publish rules to the agreed storage location.
8. Press `Reload conversion rules`.
9. On the Dashboard, compare the microservice rules version and the UI source version.
10. Check Events: CMDBuild event -> Zabbix request -> Zabbix response -> binding event.
11. For new classes, verify that `zabbix_main_hostid` or `ZabbixHostBinding` is filled after successful create/update.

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

## Zabbix host lifecycle

Set both actions under **Administration → Event routes**. Under **Monitoring Rules → Profiles**, override or inherit each action independently. Save the profile and then save and apply the shared draft. Publishing requires editor or admin access and `RULES_ACTIVE_WRITE_ENABLED`. Enabling disable or delete requires policy confirmation.

| Situation | Trigger |
| --- | --- |
| CI deletion | The delete webhook arrives. Profile conditions and template matches do not matter. |
| Lost eligibility | On a published update, including manual or dependency recalculation, an active profile of the class fails its condition or none of its template rules match. Groups, tags and macros do not determine eligibility. |

Both actions default to **Do nothing** in new starters. For files without `hostLifecycle`, a published delete route means **Delete** on CI deletion; an unpublished route means **Do nothing**. The next UI publication writes this explicitly. Review the choice and delete webhook before enabling processing. Editing rules or disabling or deleting a profile does not trigger a recalculation.

* **Do nothing** leaves the host unchanged.
* **Disable** sets status 1 and the `cmdb2monitoring.disabled` reason tag, retaining bindings, groups, templates and history. When eligibility returns, the rules restore the status of automatically disabled hosts only. Manually disabled hosts stay disabled.
* **Delete** is irreversible. CI deletion needs no further confirmation. For lost eligibility, check the class, CI ID, profile and host under **Monitoring Rules → Rule Control**. Only an admin can approve or cancel a single request. Refresh to check the outcome: approval does not mean deletion has completed.

For example, disabling an ICMP profile when a CI becomes critical does not affect the other profiles of the CI. Missing data, failed binding reads, empty matched outputs and template conflicts must not trigger deletion. Disable and delete require one exact `cmdb2monitoring.identity` match. Reconcile older untagged hosts manually; neither a name nor an IP address proves ownership.

The worker stores requests in SQLite even when automatic recalculation is off. Approval checks the rules revision and current data, then schedules a targeted profile recheck via Kafka. The writer rechecks the host and request before deletion. For stale or failed requests verify the actual host state before recalculating. Wait for the old binding to clear before recreating a host. Check writeback if the old ID remains.

In Compose, the writer, BFF and worker share a dedicated `DEPENDENCIES_ADMIN_TOKEN`. The writer and BFF use `DEPENDENCIES_URL=http://cmdbdependencies2kafka:8080` (development: `http://127.0.0.1:5084`). Keep /admin internal. The worker needs CMDBuild, the current rules file, Kafka and persistent state storage. Keep `CMDBUILD_SOURCE_ID` stable across upgrades.

### Checks and recovery

* Only a 404 for the main CI during a delete event may stand in for an absent Host ID. The writer still requires one exact identity tag for the source, CI and profile. No match and no binding means no change. Conflicting bindings, multiple matches, permission or connection errors block the action.
* Publishing a new or reactivated profile with an inherited disable/delete action or reopening update processing can require confirmation. Git export does not activate the draft. Manual runs use the current published revision; repeat the search after changing it.
* On upgrade the worker marks pending, approved and sent requests with pre-v2 fingerprints as stale. Recalculate and review them again. The new fingerprint includes fields excluded from automatic indexing.
* After 10 minutes without progress, approved/sent requests fail. An executing request with no confirmed result becomes `uncertain`; a lost Zabbix reply can cause this sooner. Check the host, binding and operation ID in the logs before taking any further action. Never repeat deletion blindly. A matching success receipt may still confirm deletion.
