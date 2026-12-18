# Changelog

## Unreleased

## 00.00.00.24 - 2026-12-18

- Независимые политики при удалении КЕ и потере соответствия: наследование в профилях, отключение с восстановлением и подтверждение удаления через «Контроль правил». Защита ручного статуса, чужих узлов и новых привязок.
- Исправлена передача решений конвертера в Zabbix writer. При удалении КЕ без Host ID и ответе 404 обязательна единственная точная служебная метка. Потеря ответа при удалении отражается как `uncertain`. Заявки со старым отпечатком данных требуют нового пересчёта.
- При обновлении передайте общий `DEPENDENCIES_ADMIN_TOKEN` также в `zabbixrequests2api`. В production Compose это настроено.

## 00.00.00.23 - 2026-12-17

### Changed

- Replace the CMDBuild bulk lookup mutation with admin-only manual CI selection and recalculation, independent of automatic indexing. Roll out the converter before enabling manual runs. Existing bindings and retry history are preserved.
- Pin manual runs to the confirmed rules SHA-256, validate CMDB projections and restore cancelled or interrupted work without blocking other CIs. Manual messages require rulesRevision, entityType and receivedAt.
- Preserve the authorization draft during navigation, scope environment conflicts to the selected provider and require openid for OIDC ID token groups.

### Security

- Remove tracked CMDBuild development passwords. Provision separate .NET User Secrets or process environment values for the converter and writeback before restarting local services.
- Update xmldom to 0.8.15, validate Redis records and outbound CMDBuild writes, bound event timers and request arrays. Pin CI actions and check OpenAPI contracts. Both Node images now ship the same loopback-only probe; update Compose and images together.

## 00.00.00.22 - 2026-12-17

### Changed

- UI authorization uses one active provider and one role mapping. IdP sign-ins no longer query LDAP. External access, including viewer, requires a matching group. Verify administrator access before changing settings; existing sessions expire on change.
- Before upgrading OIDC, configure the group source, issuer and JWKS URL. LDAP and LDAPS now use the selected transport.

### Fixed

- Serialize UI settings writes. Require fresh administrator verification if credentials or secret references change. Block sign-in changes while another section has unsaved edits.
- An incomplete CMDBuild binding lookup no longer implies a missing host. Preview and quick audit normalize template names the same way as the converter.
- Preserve partial failures until retry publication and show blocked retry reasons in the journal. Both services reject PAM references as the dedicated `DEPENDENCIES_ADMIN_TOKEN`.

## 00.00.00.21 - 2026-12-17

### Changed

- Standard Compose now includes `cmdbdependencies2kafka` (Node.js >=22.13 with `node:sqlite`). Set a dedicated `DEPENDENCIES_ADMIN_TOKEN` and move any worker overrides into `production.env`; remove the second env file and profile selector from the command. Keep the existing SQLite volume. Recalculation starts disabled on fresh installs and can be toggled in the UI without restarting services.
- Show an idle Kafka consumer as disabled, and identify missing or inaccessible Kafka routes on activation.
- An eligible CMDBuild `update` can create a missing Zabbix host even with `create` disabled or a name pattern set. Review profiles before upgrading the UI, converter and writer together: the old `createOnUpdateWhenMissing` setting is ignored. A stored but inaccessible Host ID blocks creation.
- Enforce the event, JSON-RPC method, template and fallback contract at publication and execution. Preview update suppression and eligible outcomes.
- Report partial CI failures, reject stale actions and retry failed CIs across all profiles. Recheck related webhook cleanup decisions, preserve headers and track effective dependency values.
- Dependency worker: support Indeed PAM references, require distinct consumer groups and explicit production plaintext opt-in. Check the new failure counters after deployment.

## 00.00.00.20 - 2026-12-12

### Fixed

- Require exact dependency request receipts, durable approval across reconciliation, group-based readiness and independent DLQ retries. Review related webhook changes against the current CMDBuild record and a trusted index.
- Validate profile fields and lookup responses before changes, redact Zabbix diagnostics and check the configured external logging route. Drain in-flight requests and back up worker state before upgrading all components together.

### Added

- Optional related-card monitoring with explicit per-class decisions, separate CMDBuild webhooks, a persistent reverse index, throttled recalculation and end-to-end operation status. Disabled by default. See PROJECT_DOCUMENTATION.md and deploy/dependencies.env.example.

## 00.00.00.19 - 2026-12-12

### Fixed

- Check the exact rules candidate on the converter before writing the shared file. Preserve unsaved edits across reloads and restore naming fields on undo.
- Skip disabled and empty rule results; report empty targets and equal interface priorities. Validate condition operands and class-specific substitutions consistently.
- Export the same webhook dependencies as automatic provisioning, including naming and fallback fields.
- Match Zabbix hosts by confirmed ID or a unique deployment-scoped identity tag. Replay creation without duplicating the host. **Deployment:** set a stable `CMDBUILD_SOURCE_ID` and drain old requests before upgrading the services together.

### Added

- Added global and per-profile rule selection strategies, effective mode hints and non-blocking priority tie diagnostics. Existing rules keep their default selection behavior.
- Rule conditions support literal attribute substitutions and IPv4 set equality, containment and intersection for addresses, ranges, lists and subnets.
- Rule Control can check the saved file or a draft. General administration now contains the shared host renaming policy.

### Changed

- Reorganized the conversion rule form and replaced the hidden diagram with one profile-scoped rule tree. Add and edit use read-only previews; only delete allows selection.
- Zabbix host name fields now suggest class attributes inline, including fallback values, with examples in the profile help dialog.
- Moved event routes to Administration, simplified the controls and clarified pending changes, disabled publication and converter confirmation.

## 00.00.00.18 - 2026-12-11

### Added

- Added profile-based Zabbix host name patterns, with Code as the default and ID-based rename handling.

## 00.00.00.17 - 2026-12-11

### Fixed

- Profile selection is available when modifying or deleting rules, with deletion scoped to the chosen profile.
- Editing an existing profile preserves its configured host and visible name templates.
- Webhook delete preflight, target allowlist validation, partial-result handling, and Kafka consumer readiness safeguards were updated.
- Rules status reports excluded and unreachable profile-scoped rules separately from artifact hash matching.

## 00.00.00.16 - 2026-12-03

### Fixed

- Managed CMDBuild webhook creation now injects the deployment Bearer token server-side after batch preflight, without requiring a separate Authorization sync for new hooks.
- Webhook updates reject redirects and case-mismatched target paths; batch operations validate before writes and report uncertain partial results.
- Kafka recovery uses committed offsets, readiness probes assigned partitions, and event routes distinguish saved and confirmed converter state.

## 00.00.00.15 - 2026-11-27

### Fixed

- Converter stops on processing failures rather than skipping the failed Kafka offset, reports readiness using topic metadata, and returns rules status as an immutable snapshot. Event routes display and confirm the complete shared draft before publishing.

### Added

- Added a monitoring event-routes view with read-only viewer access, shared rules draft, create/update safeguards, and explicit confirmation before enabling delete.

## 00.00.00.14 - 2026-11-26

### Fixed

- The profile editor asks for explicit create/update route activation when the production starter has no usable routes, and rules reload returns a controlled artifact diagnostic on validation failure.
- Publishing validates server-side blocking errors before asking about warnings, preserves the current draft on validation failure, and warns before leaving with unsaved rules.
- Rules cache now checks artifact content instead of file timestamps, Kafka consumer readiness detects repeated transient errors, and rules failure logs omit raw exception payloads.

## 00.00.00.13 - 2026-11-26

### Fixed

- Rules artifact status failures now return an allowlisted diagnostic code to the dashboard and structured converter logs include the failure stage, exception type, configured/resolved path, and rules source mode without exposing internal exceptions through the BFF.

## 00.00.00.12 - 2026-11-25

### Fixed

- Converter readiness now waits for Kafka partition assignment, so the dashboard does not report a healthy conversion service before it can consume its input topic.
- Rules-status checks now fail closed when their token is absent, and the BFF exposes only an allowlisted diagnostic subset instead of converter transport details.
- The rules-artifact contract smoke now verifies active artifact propagation and malformed Kafka input delivery to the converter DLQ.

### Fixed

- Conversion rules now reject duplicate event routes and active profiles without an effective publish-enabled route; dashboard reload/retry no longer reports success until `cmdbkafka2zabbix` confirms the same SHA-256 artifact.
- Dashboard diagnostics now show both UI and converter rules file names/paths and SHA-256 to every role, while reload controls remain editor/admin only.
- CMDBuild webhook Authorization synchronization now uses the deployment webhook token, updates only owned webhook records at the configured receiver URL, reports unconfirmed writes, and never exposes existing Authorization values through the BFF API.
- CMDBuild webhook callback URL is now an admin Runtime setting persisted in `state/ui-settings.json`, not a Compose env variable. A blank value permits BFF startup but blocks webhook plan/export/apply; Production rejects loopback and unspecified targets, and a URL change offers managed-webhook replanning without automatic CMDBuild apply.
- Runtime Settings persistence now uses an atomically replaced state file, production Compose initializes both BFF state and data volumes for UID/GID `10001`, and the image smoke proves settings survive restart. Webhook URLs reject credentials, query parameters, and fragments; generated snippets no longer ship a hardcoded Compose DNS URL.
- Event Browser now returns the latest topic messages across Kafka partitions by timestamp, and Prometheus alerts detect missing base metrics independently for every service.
- Event Browser Kafka read failures now return a safe diagnostic identifier to the localized UI and write the same identifier with the failure stage and cause to structured logs.
- Production Event Browser now inherits `KAFKA_SASL_MECHANISM` and receives the complete deployment-owned pipeline, DLQ, and structured-log topic list; stale Runtime Settings can no longer replace deployed topic names.
- Production Compose now initializes `monitoring-ui-data` for the non-root UI runtime user before starting `monitoring-ui-api`, preventing catalog-cache `EACCES` failures on externally created volumes.
- CMDBuild catalog credentials are validated against REST v4 before saving; rejected credentials and missing CMDBuild permissions now return distinct UI diagnostics.
- CMDBuild catalog synchronization now runs as a single background job with polling and a configurable `60..1800` second Runtime deadline, preventing reverse-proxy `504` errors on large catalogs; gateway HTML diagnostics no longer surface as JSON parse errors.

### Added

- The About view now shows the application version from root `VERSION`; before the first versioned handoff it shows `0.0.0.0`.
- Conversion Rules Management can now publish an active externally mounted rules JSON, reload `cmdbkafka2zabbix`, and explicitly retry reload while preserving a newly saved file after a reload error.
- Production dashboard health endpoints now default to Compose service DNS and can be overridden through `MONITORING_UI_HEALTH_ENDPOINTS_JSON`; loopback URLs are rejected in Production.
- Added configurable HTTP/HTTPS transport settings for all services, Kafka SSL fields, UI Redis session storage option, CSRF protection, webhook rate limiting, and non-root container runtime defaults.
- Added Kafka `correlationId` propagation, DLQ topics for webhook conversion and Zabbix request application, `/ready` and `/metrics` runtime endpoints, single-active worker config guards, Docker `HEALTHCHECK`, and a CI workflow with build/config/secret-scan gates.
- Added GitLab CI with Node config checks, .NET builds, repository validation, whitespace check, and gitleaks secret scan.
- Added JSON Schema contract files for Kafka envelopes, Zabbix requests/responses/bindings, DLQ payloads, and conversion rules under `aa/schemas`.
- Dashboard queue monitoring now supports DLQ topic-depth thermometers in addition to state-file backlog thermometers.
- CMDBuild Catalog now has an editor/admin bulk lookup-change action: select a class and writable lookup attribute, confirm, and the UI sends per-card PUT updates that rotate each card to the next active lookup value.
- Dashboard now shows live conversion and Zabbix apply queue thermometers, refreshed every 5-10 seconds from Kafka topic high watermarks and processing state files.
- Added `scripts/perf-baseline.mjs`, a read-only CMDBuild/Zabbix latency baseline report for comparing stands and validating optimization work.
- Added `DebugLogging` and `ElkLogging` support to `monitoring-ui-api`, including structured JSON stdout/stderr logs and the `monitoring-ui-api.logs*` Kafka log topic.

### Changed

- Production deployment now defaults to SECRETS_PROVIDER=None; the env template uses safe REPLACE_* placeholders, while Indeed PAM/AAPM remains an optional secret-source profile.
- Production startup validation now rejects plain HTTP, plaintext Kafka, weak webhook tokens, and insecure TLS settings unless an explicit insecure override is configured.
- Kafka workers now stop gracefully by draining the current message up to `Worker:ShutdownTimeoutSeconds`, and outbound CMDBuild/Zabbix HTTP clients use configurable retry/backoff/jitter/circuit-breaker settings.
- The UI/BFF now rate-limits auth/API routes, and .NET endpoints emit basic security headers on service responses.
- UI local bootstrap no longer creates known `viewer`/`editor`/`admin` passwords; a one-time admin password is generated when the users file is created.
- UI local bootstrap now writes the one-time admin password to an ignored local state file instead of logging the secret to stdout/stderr or Kafka log topics.
- `zabbixrequests2api` now reuses one singleton Zabbix client, caches positive host group/template validation lookups with configurable TTL, and logs per-message stage durations in `DebugLogging:Basic`.
- `cmdbkafka2zabbix` now uses a precise CMDBuild filter for additional-profile `ZabbixHostBinding` lookup, caches CMDBuild lookup values with configurable TTL, and logs per-message stage durations in `DebugLogging:Basic`.
- `zabbixbindings2cmdbuild` now uses a precise CMDBuild filter for binding-card lookup and logs parse/apply/writeback stage durations in `DebugLogging:Basic`.
- CMDBuild integrations now target CMDBuild 4.2 REST API v4 only; schema/webhook operations use explicit `/administration/...` paths and runtime config requires `Cmdbuild:ApiVersion=v4`.

### Fixed

- Active profile-bound selection rules now require one known `hostProfile` through root `all`/`equals`; stale global or unknown-profile selections are ignored by the converter and rejected by BFF validate/publish.
- Converter `Verbose` diagnostics now emit only payload byte count, SHA-256 fingerprint, and field names instead of raw CMDB/Zabbix payload values.
- Docker delivery now uses deterministic non-root `groupadd`/`useradd`, image provenance labels and runtime health identity, distinct manual `gkm-runtime` and canonical `gkm-runtime-canonical` targets, plus CI Compose and browser acceptance gates.
- Mobile monitoring UI status/header layout no longer creates horizontal overflow while editing profile-bound nested conditions.
- Monitoring profile administration is now the first `Monitoring Rules -> Profiles` menu item; Conversion Rules Management retains only the mandatory profile selector and rule-condition editor.
- Conversion Rules Management now shows the required monitoring-profile selector and the disabled object-condition editor immediately; selecting a profile in the rule form, rather than the profile-administration list, activates profile-bound rule editing.
- The monitoring UI image now includes its local runtime modules; CI verifies its embedded version, OCI label, `/health`, and `/ready` in Docker before delivery.
- Active conversion-rules publication now uses an optimistic SHA-256 revision and a serialized writer, returning `409` without overwriting a newer mounted file.
- Production health endpoint configuration now requires the complete Compose-DNS topology, including a separately configurable converter rules-status token.
- Administrator deployment commands now create an active-rules mount writable by the UI container user and readable by the converter container user.
- CMDBuild Catalog bulk lookup-change now uses CMDBuild `start` pagination and de-duplicates card ids before PUT, so ignored pagination cannot update the same cards until the 10000-card safety cap.
- CMDBuild Catalog bulk lookup-change now defaults to filtering only cards with empty `zabbix_main_hostid`, with an explicit checkbox to include already monitored cards.
- Rules dry run now writes JSON/API errors into the result panel and returns a `results` array with a summary.
- Conversion Rules Management now treats CMDBuild classes with subclasses as selectable concrete classes unless CMDBuild marks them as prototype/abstract.
- Conversion Rules Management edit mode now keeps monitoring profile buttons on their own row and shows the selected rule context above Regex while modifying rules.
- Conversion Rules Management modify mode now keeps classes that are present only in `hostProfiles[]` or `source.entityClasses` visible in the class filter and no longer replaces a selected concrete parent class with its child class.
- Conversion Rules Management modify mode now keeps the current Zabbix object/payload target visible when it is not found in catalog options.
- CMDBuild webhook management now uses an explicit `managedIdentifier` owner marker and avoids updating/deleting webhooks owned by other microservices.
- `zabbixrequests2api` now blocks lifecycle writes to suppression aggregate resources marked with `cmdb2monitoring:aggregate=true` or the protected aggregate host name, without blocking normal CMDB source hosts used by suppression dependency recalculation.
- CMDBuild lifecycle webhook management now always generates `cmdbwebhooks2kafka-zabbix-host-<class>-<event>` records and treats old owned short-code records as obsolete.
- CMDBuild webhook management now separates normal create/update/delete from Authorization synchronization; regular updates preserve existing `headers.Authorization`, while a dedicated action rotates only owned managed webhook tokens.
- CMDBuild webhook payload generation now keeps reference-root payload keys such as `ipaddress` distinct from literal `ip_address`, while the converter can still resolve old `ip_address=<reference id>` events through `cmdbPath` leaves.
- `hostProfiles[]` marked as main in Conversion Rules Management now publish `isMainProfile=true`, so writeback updates `zabbix_main_hostid` instead of creating only `ZabbixHostBinding` rows.

## 0.8.3 - 2026-05-09

### Added

- Added `DebugLogging` settings for all .NET microservices with `Basic` and `Verbose` levels; extended debug events are emitted through regular `ILogger` at `Information`.
- Added static Bearer-token validation to `cmdbwebhooks2kafka` for inbound CMDBuild webhooks before JSON parsing and Kafka publish.
- Added a Conversion Rules Management payload string builder for dynamic Zabbix objects and scalar payload objects, including `Model.Source(...)` and `Model.Regex(...)` templates over direct, reference, domain, and lookup CMDBuild leaf fields.

### Changed

- `zabbixbindings2cmdbuild` now skips idempotent CMDBuild binding writes when `zabbix_main_hostid` or an existing `ZabbixHostBinding` card already matches the binding event.

## 0.8.2 - 2026-05-05

### Changed

- Renamed the audit placeholder menu to `Аудит` / `Audit` and allowed the `administrator` role alias to resolve to `admin` access.
- Added `cmdbresolver` regression tests for update events that must reread CMDBuild lookup, reference, and domain leaf values, including the dynamic host group JSON-RPC output built from a domain leaf.
- Added a dedicated Conversion Rules Management block for creating, modifying, and deleting monitoring `hostProfiles[]`; normal rule add/modify no longer creates profiles implicitly.
- Webhook Setup now derives desired CMDBuild webhooks from explicit rule-based webhook requirements and shows the rules that require missing payload fields.
- Added unit coverage for webhook requirement generation, including reference leaves, domain leaves, foreign-root paths, virtual fields, and obsolete managed hooks.
- Conversion Rules Management now has an explicit selected-`hostProfile` scope checkbox for add/modify rules, so template/group/tag assignments can keep a normal condition such as `description` while still counting as assignments to an additional profile.
- Runtime Settings now expose `AuditStorage` for the Audit menu: PostgreSQL for production, SQLite for development, connection string, schema, auto-migrate, and command timeout.
- Audit now includes a read-only Quick audit that compares selected CMDBuild cards with Zabbix hosts by binding, host name, interface address, groups, templates, and status.
- Quick audit now includes a Zabbix maintenance column and checks expected maintenance membership in bulk through `maintenance.get`.
- Quick audit can now read CMDBuild cards by offset and provides a `Next batch` action for paged class-card scanning.
- Clarified that SQLite audit storage is supported for development and small installations, with PostgreSQL expected for larger monitored-object counts or longer audit retention.
- Added separate administrator and rule-developer guides covering CMDBuild/Zabbix preparation, webhooks, dynamic leaf behavior, update merge behavior, and human-factor failure scenarios.
- Added Dockerfiles, a local-registry build/push script, and Russian/English deployment instructions for microservices and the UI, including Kafka topics, per-service secrets, and external-system permissions.
- Added `Secrets:Provider=IndeedPamAapm` support for `secret://id` service-account secret references in .NET microservices and `monitoring-ui-api`; secrets are fetched from AAPM into process memory, including the corporate `PAMURL`/`PAMUSERNAME`/`PAMPASSWORD` and `SASLUSERNAME`/`SASLPASSWORDSECRET` env alias format.
- Added `tests/zabbixbindings` regression coverage for the Zabbix host binding loop: binding event parsing, CMDBuild writes, binding lookup fallback, and publisher payload/header contracts.
- Audit now plans CMDBuild model preparation for `zabbix_main_hostid` and `ZabbixHostBinding`, with documentation for why the class and attributes are needed.
- Added `zabbixbindings2cmdbuild`, a Kafka consumer that writes Zabbix host bindings back to CMDBuild as `zabbix_main_hostid` for the main profile and `ZabbixHostBinding` cards for additional profiles.
- `zabbixrequests2api` now publishes `zabbix.host.bindings.*` events after successful `host.create/update/delete`; Dashboard and Events config include the new service, binding topic, and log topic.
- `cmdbkafka2zabbix` now reads stored CMDBuild host bindings before fallback `host.get`: `zabbix_main_hostid` for the main profile and `ZabbixHostBinding` for additional profiles.

### Fixed

- Dashboard `Перечитать правила конвертации` now refreshes the management rules file data, preview, and source indicators after the microservice reload before reporting success.
- Conversion rules save/export actions now refresh `rulesVersion` with the current timestamp while preserving the existing semantic suffix.
- Conversion Rules Management no longer treats a raw CMDBuild reference id such as `ipaddress` as a direct IP/DNS leaf; operators must choose the resolved nested leaf like `ipaddress -> ipAddr`.
- Conversion Rules Management no longer offers CMDBuild 1:N domains that are already represented by reference attributes, preventing duplicate leaf choices such as both `ipaddress -> ipAddr` and `domain IpAddress -> ipAddr`.
- Conversion Rules Management now scopes catalog leaf options by `cmdbPath` root class, so adding an `Application.hostname` monitoring profile no longer reuses an existing `hostname / serveri.hostname` source field.
- Conversion Rules Logical Control now includes the same pre-save IP/DNS and host profile consistency checks as Mapping `Save file as`, so classes left without applicable rules are visible before saving.
- Conversion Rules Logical Control can now fix an existing host profile whose interface address still points to an invalid/raw field by replacing it with a class-scoped IP/DNS leaf.
- Conversion Rules Management now classifies `cmdbPath` address fields by the final leaf instead of the reference root, so `ipaddress.Code` is no longer treated as an IP candidate while `mgmt.ipAddr` remains valid.
- Conversion Rules Management now shows configured `cmdbPath` fields in editor/profile dropdowns as readable paths such as `mgmt -> ipAddr / routeCore`, keeping generated source keys like `routeCoreMgmtIpAddr` only in tooltips/JSON.
- Conversion Rules Management now preselects the rule class from the selected monitoring profile when adding a rule, avoiding a duplicate class choice for profile-scoped assignments.
- Hardened Webhook Setup apply so update/delete operations reload CMDBuild webhooks and resolve the target by managed `code`, preventing a crafted client payload from applying a managed-code operation to an unrelated webhook id.
- Dashboard rules-version rows now show the exact disk/git source path and warn when the converter-loaded rules version differs from the management UI source.
- Conversion Rules Management view now keeps the Zabbix side visible when selecting a CMDBuild attribute, including ordinary payload mappings and dynamic Host group mappings from CMDBuild leaf values.
- Conversion Rules Management now identifies `interfaceAddress` targets by address mode (`ip`/`dns`), so editing a DNS rule that uses a concrete CMDBuild leaf such as `hostname` no longer blocks save because the target option used a different default leaf.
- Renamed interface-related UI terms: `interfaceAddress` is shown as an interface address selection rule, `interfaceSelectionRules` as legacy interface fallback rules, and interface profiles as Zabbix `interfaces[]` profiles.
- Conversion Rules Management add/modify now exposes virtual `hostProfile` and `outputProfile` fields for restricting template/group/tag rules to a specific fan-out profile without adding those fields to `source.fields`.
- `cmdbkafka2zabbix` now scopes runtime CMDBuild card/lookup caches to one resolver event so source-card updates can pick up changed linked lookup/reference/domain leaves.
- Fixed CMDBuild domain leaf resolution so an unresolved relation id is not used as a dynamic Zabbix host group name.
- Stopped caching CMDBuild relation lists in `cmdbkafka2zabbix`, so relations created after the source card create event can be seen by later update events.

## 0.8.0 - 2026-05-03

### Added

- Added the `Аудит систем` / `Systems Audit` menu placeholder for `editor` and `admin` roles.
- Added explicit Webhook Setup reminders for CMDBuild webhook payload fields that are required by current rules but missing from loaded CMDBuild webhooks.
- Fixed Webhook Setup analysis to reload the current rules file and CMDBuild catalog each time before building the create/update/delete plan, so newly added reference/domain leaf fields are proposed for webhook payload updates without requiring a UI reload.
- Added a Webhook Setup `Удалить выбранные` / `Delete selected` action that applies only selected CMDBuild webhook delete operations.
- Added current `serveri.serialnum` source mapping and `inventory.serialno_a` demo rule so the webhook plan exposes the missing `serialnum` payload field before converter processing.

## 0.7.0 - 2026-05-03

### Added

- Added admin runtime switches for dynamic Zabbix Tags and Host groups from CMDBuild leaf values, with explicit `targetMode=dynamicFromLeaf` rule serialization in Conversion Rules Management.
- Added converter and Zabbix writer support for dynamic host groups: resolve by name, optionally create with `Zabbix:AllowDynamicHostGroupCreate`, and return `auto_expand_disabled` when creation is disabled.
- Added a regression fixture for first-seen dynamic leaf host groups: the writer creates/resolves the group and attaches the returned `groupid` to the same host payload; dynamic tags stay in that payload.
- Extended mapping regression tests and the testing development plan for dynamic target behavior.
- Added pre-send Zabbix template compatibility validation in `zabbixrequests2api`: conflicting item keys, LLD keys, or inventory links return `template_conflict` with `zabbixRequestSent=false` before `host.create/update`.
- Switched Zabbix template metadata reads to the 7+ non-deprecated `template.get` subselects `selectTemplateGroups` and `selectDiscoveryRules`.
- Added `Метаданные Zabbix` for `editor`/`admin`: template item keys, LLD rule keys, inventory links, existing host templates, and a template conflict index used by Mapping and Logical Control.
- Added admin `Настройка git`, separating conversion-rules storage settings from Runtime settings and showing resolved path, `schemaVersion`, and `rulesVersion`.
- Added local git-copy load/export in `Настройка git`: UI can load rules from disk/git working copy and write rules plus a redacted `*.webhooks.json` artifact without commit/push.
- Added converter rules status display on the Dashboard: the `cmdbkafka2zabbix` card now shows the microservice-loaded rules version and the management-system rules version next to reload.

## 0.6.2 - 2026-05-03

### Fixed

- Fixed browser loading of the extracted mapping logic module by serving/importing it as JavaScript, restoring the login screen after the 0.6.1 test refactor.

## 0.6.1 - 2026-05-03

### Changed

- Added a testing development plan with the first automation package, `No Silent Actions` UI regression class, and Webhook visual diff checks.
- Started the first package by extracting reusable mapping/rules logic into a pure UI module and adding Node.js regression tests for host profile creation, IP/DNS target compatibility, and domain collection semantics.

## 0.6.0 - 2026-05-03

### Changed

- Conversion Rules Management now auto-creates a minimal `hostProfiles[]` entry when adding or modifying a rule for a new concrete CMDBuild class with an IP/DNS leaf.
- Conversion Rules Management now blocks unconfirmed address fields for IP/DNS `interfaceAddress` targets until the field has explicit IP/DNS metadata or validation.
- Conversion Rules Logical Control now detects `source.entityClasses` entries without a matching `hostProfiles[]` as `no_host_profile_matched` risks and can create the missing host profile in the in-session draft.
- Config validation now requires every active source entity class to have a matching host profile instead of banning specific historical demo class names.

## 0.5.0 - 2026-05-02

### Changed

- `monitoring-ui-api` local login now uses local UI users with roles `viewer`, `editor`, and `admin`, stored with hashed passwords in `state/users.json`.
- Settings is split into two admin menu items: `Авторизация` and `Runtime-настройки`; CMDBuild/Zabbix credentials are no longer prefilled from development config.
- Authorization now has three explicit modes: local users, MS AD over LDAP/LDAPS, and IdP over SAML2/OAuth2.
- In IdP mode, SAML2/OAuth2 identifies the user while MS AD LDAP/LDAPS settings remain available for AD group-to-role mapping; the BFF reads AD groups when service bind is configured.
- The local user administration panel is now labeled as local users, shows an active/inactive checkbox, and becomes inactive in MS AD or IdP mode.
- `cmdbkafka2zabbix` now exposes a Bearer-protected rules reload endpoint, and the dashboard shows `Перечитать правила конвертации` for the converter service to trigger it through the BFF.
- CMDBuild/Zabbix login/password are requested only when an API operation first needs them, while Zabbix uses the configured API key when present.
- Runtime settings no longer contain persistent CMDBuild/Zabbix service login/password fields.
- Runtime settings no longer expose CMDBuild/Zabbix `Use IdP` switches; backend access uses Zabbix API key when configured or session-scoped CMDBuild/Zabbix credentials requested on demand.
- Runtime settings now show the conversion rules file path, `Read from git` switch, and git repository URL; `cmdbkafka2zabbix` has the matching `ConversionRules:ReadFromGit` and `RepositoryUrl` config fields.
- Runtime settings help now states the dev/test disk file and the expected rules filename inside the git repository: `rules/cmdbuild-to-zabbix-host-create.json`.
- Conversion Rules Management now warns that reference-attribute changes do not update monitoring unless the source object card itself is modified.
- Conversion Rules Management now supports CMDBuild domain paths such as `Класс.{domain:СвязанныйКласс}.Атрибут`, and blocks potentially multi-value domain fields for scalar Zabbix structures.
- Conversion Rules Management edit mode now hides the lower preview, supports rule modification, and shows CMDBuild class hierarchy while blocking superclass/prototype selection.
- Rule modification now has `Сбросить поля`, dependent field filtering, invalid/stale/valid visual states, and disabled save until the rule chain has an unambiguous leaf/source field and compatible Zabbix target.
- Conversion Rules Management now validates IP/DNS interface target semantics: an IP-looking CMDBuild attribute cannot be added as `interfaces[].dns`, and a DNS/FQDN-looking attribute cannot be added as `interfaces[].ip`.
- `zabbixrequests2api` now merges `groups[]`, `templates[]`, `tags[]`, `macros[]`, and `inventory` on `host.update` so external Zabbix assignments are preserved; `interfaces[]` remain rules-authoritative.
- Rule modification no longer auto-selects the first rule; the operator can start from a rule, CMDBuild class, class attribute field, or conversion structure, with linked lists narrowed and a single matching rule auto-selected.
- `Сбросить поля` in rule modification now clears the selected rule and all modification filters instead of restoring the selected rule.
- Zabbix targets loaded from a rule but missing from the current catalog/options are now treated as inconsistent red blocking errors, not as editable stale values.
- Conversion Rules Management delete mode now provides CMDBuild, Zabbix, and rules trees with group checkboxes for removing all rules tied to a class, CMDBuild attribute, Zabbix payload field, Zabbix object group, or rule collection.
- Conversion Rules Logical Control now has undo/redo for in-session fixes and lets operators select inconsistent conversion rules directly in the middle column.
- Conversion Rules Logical Control now marks rules that reference missing Zabbix targets, missing CMDBuild class conditions, or undeclared class attribute fields.
- Conversion Rules Logical Control no longer offers `eventRoutingRules` as direct delete fixes for catalog mismatches; only rules that contain the concrete inconsistent condition/target become selectable.
- Conversion Rules Logical Control rule deletion checkboxes are now bound to concrete rule identities instead of shared condition tokens, preventing unrelated profile/tag rules from being offered for deletion.
- Conversion Rules Logical Control now treats `hostProfile` and `outputProfile` as known virtual fields, so fan-out profile routing rules are not flagged as missing CMDBuild attributes.
- Conversion Rules Logical Control fixes now stay in the in-session draft with undo/redo and no longer open browser save-as after every delete; a separate `Save file as` button exports the accumulated draft.
- Added `Настройка webhooks` for `editor`/`admin`: load CMDBuild webhooks, analyze current rules into a create/update/delete plan, undo/redo operation selection, export the plan through browser save-as, and explicitly apply selected managed `cmdbwebhooks2kafka-*` operations to CMDBuild.
- `Настройка webhooks` now shows loaded CMDBuild webhooks even before rules analysis, states that the page is optional, and clarifies that undo/redo does not roll back already applied CMDBuild configuration.
- `Настройка webhooks` table rows can now expand payload diffs with green additions, red deletions, and black current values, and each row has an edit action that changes the current webhook plan.
- `Настройка webhooks` now opens row details from the `Действие` column directly under the clicked row, moves the shared details panel below the table, highlights details text, and preserves existing webhook bodies so unrelated records are not mass-marked as `Изменить` when an independent class is added.
- `Настройка webhooks` no longer adds duplicate body keys with different case/aliases, respects nested class filters, and ignores `cmdbPath` roots that belong to another class when deciding which source fields are needed for a class.
- About text now identifies Igor Lyapin as designer/author and states GNU GPLv3 licensing.
- Runtime settings now expose CMDBuild domain/reference/lookup recursion depth, clamped to `2..5` with default `2`; changes take effect after logout and CMDBuild catalog resync.
- `cmdbkafka2zabbix` now supports `monitoringSuppressionRules` so object attributes such as `monitoringPolicy=do_not_monitor` can intentionally skip host create/update without publishing a Zabbix request.
- Documentation now distinguishes object-level "не ставить на мониторинг" suppression from domain leaf `do_not_monitor`, which only excludes a related endpoint and must not "остановить мониторинг объекта".
- Added an abstract CI/КЕ mapping-editor test plan plus CMDBuild demo schema and instance scripts for repeatable rule-editor checks.
- Extended the mapping-editor test plan with Webhook Setup checks: clean managed webhook deletion, UI recreate/apply, event arrival, no unrelated class updates, and class-local payload changes when a new attribute is added.
- Added a CMDBuild demo E2E runner that sends demo webhook events, verifies Zabbix hosts, and writes a markdown report.
- Demo E2E now verifies Zabbix assignment targets on live hosts: host name, visible name, groups, templates, interfaces, tags, macros, inventory, status, and TLS mode.
- Demo E2E now includes DNS-only monitoring through `interfaces[].dns/useip=0` and supports `--code` for running one scenario.
- Mapping editor test plan now records report locations and covers Zabbix host update merge scenarios for groups, templates, tags, macros, inventory, `templates_clear`, direct `host.update`, and authoritative `interfaces[]`.
- Added a clean no-op production starter rules file next to the demo conversion rules.
- Added a clean no-op dev starter rules file with dev topic/API defaults next to the demo and production starter rules.
- Rebuilt the active demo/e2e conversion rules from the clean dev starter around the C2MTest model only, removing the old `Computer`/`Notebook`/`PC`/`Server`/`tk` dev rules and legacy fields from `rules/cmdbuild-to-zabbix-host-create.json`.
- Rules UI now has `Создать пустой`, which generates a no-op production starter from current runtime settings and CMDBuild/Zabbix catalog caches for browser save-as; empty caches now return a clear backend error.
- Conversion rules now carry `rulesVersion`; monitoring-ui-api no longer writes active rules files or performs git commit/push, leaving publication to the operator outside the application.
- Documentation now states minimum permissions by operation, including CMDBuild ETL/webhook read and create/update/delete requirements for Webhook Setup apply.
- Documentation now separates product conversion capabilities from the concrete dev CMDBuild/Zabbix model names such as `Computer`, `Server`, `zabbixTag`, `iLo`, and `mgmt`.
- Documentation now records the tested compatibility matrix for CMDBuild `4.1.0`, Zabbix `7.0.25`, Kafka `3.9.2`, .NET `10.0.203`, and Node.js `>=22`.

## 0.4.0 - 2026-05-01

### Added

- `cmdbkafka2zabbix` resolves CMDBuild lookup ids and iterative reference paths from `source.fields[].cmdbPath`.
- Mapping edit mode can expand reference attributes to readable leaf fields and store the selected path in rules.
- `monitoring-ui-api` has an About menu item and a login-screen language selector for Russian/English menu, Help, and interface tooltip text.
- Architecture artifacts document the CMDBuild resolver flow, UI localization, and updated conversion rules menu names.

### Changed

- Current `OS` and `zabbixTag` lookup source fields now declare lookup resolution metadata while keeping numeric-id regex fallback.
- CMDBuild catalog sync in `monitoring-ui-api` stores lookup values under lookup types when enabled.

## 0.3.0 - 2026-05-01

### Added

- `hostProfiles[]` conversion model for one CMDB object -> multiple Zabbix hosts and one host -> multiple `interfaces[]`.
- `Model.Interfaces` T4 model field with `Model.Interface` retained as backward-compatible first interface.
- Mapping/Help documentation for host profiles and interface profile/valueField behavior.
- Server multi-address rules: the main Server Zabbix host now uses `ip_address`, `interface` and `interface2` as three interfaces, while `profile` and `profile2` create separate additional monitoring hosts.
- `createOnUpdateWhenMissing` host profile policy for Server `profile`/`profile2`: update fallback can create the additional Zabbix host when it does not exist yet.
- Documentation for IP-count limits in `hostProfiles[].interfaces` and Server additional profiles.
- Config-driven `templateConflictRules` for removing conflicting Zabbix templates such as `ICMP Ping` and agent templates when SNMP templates already provide `icmpping` or the same inventory field.
- Dev Server webhook/rules naming uses `interface/interface2/profile/profile2` for additional interfaces and profiles, but product behavior is driven by rules-defined source fields.
- Mapping metadata `source.fields[].cmdbAttribute` links Server webhook keys `interface/interface2/profile/profile2` to real CMDBuild attributes `iLo/iLo2/mgmt/mgmt2` without restoring legacy input aliases.

### Changed

- `cmdbkafka2zabbix` can publish multiple Zabbix request messages for one CMDB event and writes state only after all messages are published.
- `zabbixrequests2api` update fallback now matches existing interfaces by type/ip/dns/port when several interfaces are present.
- `zabbixrequests2api` filters `templates_clear` against currently linked Zabbix templates before host.update fallback calls.

## 0.2.0 - 2026-04-30

### Added

- `monitoring-ui-api` Mapping edit mode with add/delete rule workflows, undo/redo session history, and `Save file as`.
- Session-scoped webhook body text generation for Mapping changes: only added/deleted classes, fields, and rules are emitted; deletions are marked explicitly.
- Mapping save validation for required IP/DNS binding to Zabbix interface rules.
- Lazy-loaded Zabbix catalog sections for Mapping, including proxies, proxy groups, host macros, inventory fields, interface profiles, host statuses, maintenances, TLS/PSK modes, and value maps.
- Extended CMDBuild-to-Zabbix rules/model support for additional Zabbix host payload structures.

### Changed

- Mapping and Validate rules mapping now normalize CMDBuild class names such as `NetworkDevice` and `Network device` as the same class and prefer the CMDBuild catalog display name.
- Event browser and Mapping UI documentation now describe topic browsing, timestamp sorting, collapsed sections, lookup-specific highlighting, and edit/delete behavior.
- Version metadata for `monitoring-ui-api` moved from `0.1.0` to `0.2.0`.

### Notes

- Kafka topics remain externally managed; microservices still do not create topics at startup.
- ELK remains a planned target; current structured logs continue to use Kafka log topics.
