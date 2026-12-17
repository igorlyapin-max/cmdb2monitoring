# Информационная модель

## Информационные потоки

| ID | Источник | Приемник | Канал | Данные |
| --- | --- | --- | --- | --- |
| OAPI0 | CMDBuild `:8090` | cmdbwebhooks2kafka `:5080` | HTTP POST `/webhooks/cmdbuild`, dev URL `http://cmdbwebhooks2kafka:8080/webhooks/cmdbuild` | CMDBuild webhook payload |
| AAPI0 | cmdbwebhooks2kafka `:5080` | Kafka `:9092` | topic `cmdbuild.webhooks.*` | Нормализованный CMDB event envelope |
| AAPI1 | cmdbkafka2zabbix `:5081` | Kafka `:9092` | topic `zabbix.host.requests.*` | Zabbix JSON-RPC request |
| OAPI1 | zabbixrequests2api `:5082` | Zabbix API `:8081` | HTTP POST `/api_jsonrpc.php` | `host.create`, `host.get`, `host.update`, `host.delete` |
| AAPI2 | zabbixrequests2api `:5082` | Kafka `:9092` | topic `zabbix.host.responses.*` | Результат вызова Zabbix API |
| L0 | Микросервисы `:5080/:5081/:5082/:5083` и `monitoring-ui-api` `:5090` | Kafka `:9092` | `*.logs.*` topics | Structured JSON logs для будущего ELK |
| IF0 | cmdbkafka2zabbix `:5081` | Git working copy | файл `rules/cmdbuild-to-zabbix-host-create.json` | Rules и T4 templates |
| IF1 | Микросервисы `:5080/:5081/:5082/:5083` | Local FS | `state/*.json` | Последний обработанный объект |
| OAPI2 | Browser | monitoring-ui-api `:5090` | HTTP UI/API | Session, dashboard, rules actions, catalog actions |
| OAPI3 | monitoring-ui-api `:5090` | IdP/SAML2/OAuth2 или MS AD LDAP/LDAPS `:443/:80/:636/:389` | Redirect/POST SAML2, OAuth2 Authorization Code, LDAP bind/search | AuthnRequest, SAMLResponse, metadata, OAuth2 code/PKCE, UserInfo или ID token, JWKS, LDAP user/groups |
| OAPI4 | monitoring-ui-api `:5090` | CMDBuild REST API `:8090` | HTTP | Classes, attributes, lookup types, optional session credentials |
| OAPI5 | monitoring-ui-api `:5090` | Zabbix API `:8081` | HTTP JSON-RPC | Templates, host groups, template groups, known tags, template item keys/LLD/inventory metadata, existing host templates |
| IF2 | monitoring-ui-api | Git working copy | файл rules JSON | Rules validate, dry-run, upload |
| IF3 | monitoring-ui-api | Local FS | `data/*.json`, `state/ui-settings.json`, `state/users.json` | Catalog cache, persisted UI settings и local users; runtime/state-файлы не попадают в git |
| AAPI3 | monitoring-ui-api `:5090` | Kafka `:9092` | read-only topics `cmdbuild.webhooks.*`, `zabbix.host.requests.*`, `zabbix.host.responses.*`, `zabbix.host.bindings.*`, `*.logs.*` | Просмотр событий в UI Events через BFF |
| H0 | monitoring-ui-api `:5090` и deployment/monitoring platform | .NET services `:5080/:5081/:5082/:5083` и monitoring-ui-api `:5090` | HTTP GET `/health`, `GET /ready` | Dashboard health и platform health/readiness probes |
| IF4 | Browser | Local downloads | rules JSON и `*-webhook-bodies.txt` | `Управление правилами конвертации` / `Save file as`: draft rules и webhook Body/DELETE-инструкции только по изменениям текущей UI-сессии |
| OAPI6 | cmdbkafka2zabbix `:5081` | CMDBuild REST API `:8090` | HTTP GET `/classes/{class}/attributes`, `/classes/{class}/cards/{id}`, `/classes/{class}/cards/{id}/relations`, `/lookup_types/{type}/values` | Подъем reference/lookup/domain leaf-значений по `source.fields[].cmdbPath` |
| OAPI7 | monitoring-ui-api `:5090` | cmdbkafka2zabbix `:5081` | HTTP POST `/admin/rules-validate` и `/admin/reload-rules` с Bearer token | Проверка кандидата до записи и сигнал перечитывания conversion rules через provider abstraction |
| OAPI8 | monitoring-ui-api `:5090` | CMDBuild REST API `:8090` | HTTP GET/POST/PUT/DELETE `/etl/webhook/` | Чтение и применение выбранного плана CMDBuild webhooks в разделе `Настройка webhooks` |
| AAPI4 | zabbixrequests2api `:5082` | Kafka `:9092` | topic `zabbix.host.bindings.*` | Событие связи CMDBuild card/profile -> Zabbix hostid после успешного host.create/update/delete |
| OAPI9 | zabbixbindings2cmdbuild `:5083` | CMDBuild REST API `:8090` | HTTP GET/POST/PUT `/classes/.../cards` | Запись `zabbix_main_hostid` или карточки `ZabbixHostBinding` |
| OAPI10 | monitoring-ui-api `:5090` | cmdbkafka2zabbix `:5081` | HTTP GET `/admin/rules-status` с Bearer token | Фактически загруженные rules: name, schemaVersion, rulesVersion, contentSha256, location |
| M0 | Prometheus | Микросервисы `:5080/:5081/:5082/:5083` и `monitoring-ui-api` `:5090` | HTTP GET `/metrics` | Prometheus text metrics: service uptime, event counters, queue lag/DLQ depth gauges |
| AAPI5 | cmdbwebhooks2kafka `:5080` | Kafka `:9092/:9093` → cmdbdependencies2kafka `:5084/:8080` | `cmdbuild.dependencies` | Изменение связанной КЕ: `triggerType=related`, идентификаторы и тип события, без содержимого карточки |
| AAPI6 | cmdbdependencies2kafka `:5084/:8080` | Kafka `:9092/:9093` → cmdbkafka2zabbix `:5081` | `cmdbuild.webhooks` | Пересчёт корня: `update`, `triggerType=dependency` или `manual`, `recalculationId`, `correlationId` и актуальная проекция. Для `manual` обязателен `rulesRevision` (SHA-256 байтов файла) |
| AAPI7 | cmdbkafka2zabbix `:5081` | Kafka `:9092/:9093` → cmdbdependencies2kafka `:5084/:8080` | `cmdbuild.dependency.results` | Сводка конвертации: опубликовано, пропущено и причины. Не равна подтверждению Zabbix |
| AAPI8 | cmdbdependencies2kafka `:5084/:8080` | Kafka `:9092/:9093` | `cmdbuild.dependencies.dlq` | Исчерпание попыток отправки: ID пересчёта и причина |
| OAPI11 | monitoring-ui-api `:5090` | cmdbdependencies2kafka `:5084/:8080` | HTTP `/admin/*` с Bearer через BFF `/api/dependencies/*` | Статус, решения, параметры и журнал операций |
| OAPI12 | cmdbdependencies2kafka `:5084/:8080` | CMDBuild REST v4 `:8090/:443` | GET классов, атрибутов, доменов, карточек, связей и справочников | Чтение индекса и проекции без записи |
| OAPI13 | cmdbdependencies2kafka `:5084/:8080` | Indeed PAM AAPM `:443` | HTTPS GET `/sc_aapm_ui/rest/aapm/password` | Только при ссылке для активного подключения Kafka, L1 или CMDBuild. Значение остаётся в памяти процесса |
| IF5 | cmdbdependencies2kafka | Общий файл правил и отдельный локальный том | `RULES_PATH` (ro), `STATE_DIR/dependencies.sqlite` (rw, WAL) | План зависимостей, решения, индекс, очередь, результаты и журнал |
| H1 | BFF `:5090`, платформа | cmdbdependencies2kafka `:5084/:8080` | HTTP GET `/health`, `/ready` | Жизнеспособность процесса и готовность пересчёта |
| M1 | Prometheus | cmdbdependencies2kafka `:5084/:8080` | HTTP GET `/metrics` | Метрики `dependency_*` |
| L1 | cmdbdependencies2kafka `:5084/:8080` | stdout/stderr, опционально Kafka `:9092/:9093` | `cmdbdependencies2kafka.logs` | Структурированные события индекса, очереди и ошибок |

При включённом пересчёте worker также читает AAPI0 и AAPI2 отдельной группой `cmdbdependencies2kafka`. AAPI0 актуализирует связи прямых событий. AAPI7 фиксирует `attemptId` и точный список `requestIds` для `recalculationId`. AAPI2 подтверждает каждый запрос этой попытки, включая пришедшие до сводки ответы. Для прямых событий идентификатор JSON-RPC не меняется. Собственные сообщения AAPI6 не запускают новый пересчёт. Список тем AAPI3 всегда включает темы пересчёта. Для их просмотра UI нужны права Kafka. Имена тем в таблице без суффикса соответствуют production, для dev применяются отдельные имена `.dev`. Ручной запуск через OAPI11 не требует изменения исходных данных. IF5 хранит выборки, фильтры, автора и задания. При выключенной автоматике consumer подписан только на AAPI7 и AAPI2 на время работы.

## Срез бизнес-описания

Основной бизнес-срез включает `OAPI0`, `AAPI0`, `AAPI1`, `OAPI1`, `AAPI2`. Он описывает жизненный цикл host в Zabbix по событиям CMDBuild.

## Срез поддержки и ИБ

Срез поддержки и ИБ включает `L0`, `IF0`-`IF4`, `OAPI2`-`OAPI10`, `AAPI3`, `AAPI4`, `H0`, `M0`:
- логи для ELK через Kafka topics;
- state-файлы для восстановления после падения;
- rules из Git;
- frontend/BFF catalog cache;
- read-only просмотр Kafka topics через monitoring-ui-api;
- health dashboard микросервисов через HTTP endpoints;
- локальный save-as draft rules и webhook-инструкций для оператора;
- чтение CMDBuild reference/lookup/domain leaf-значений конвертером по path metadata из rules;
- авторизованный reload сигнал для перечитывания conversion rules;
- настройка managed CMDBuild webhooks из UI через BFF с явным apply и ограничением префикса `cmdbwebhooks2kafka-`;
- обратная запись Zabbix binding-ов в CMDBuild после успешного применения мониторинга;
- Authorization session и settings для локального входа, MS AD LDAP/LDAPS и IdP SAML2/OAuth2/OIDC;
- секреты и credentials через конфиги/переменные окружения.
- Prometheus scrape `/metrics`, alert rules и Grafana dashboard для health/readiness, queue lag, DLQ, auth, catalog sync и rules reload.

## Основные объекты данных

### CMDB event envelope

Передается в `cmdbuild.webhooks.*`.

Поля:
- `source`;
- `eventType`: `create`, `update`, `delete`;
- `entityType`;
- `entityId`;
- `receivedAt`;
- `payload`.

### Zabbix request

Передается в `zabbix.host.requests.*`.

Поля:
- `jsonrpc`;
- `method`;
- `params`;
- `id`;
- optional metadata `cmdb2monitoring` для внутренних сценариев, binding events и fallback update/delete; содержит `eventType`, `entityId`, `sourceClass`, `sourceCardId`, `sourceCode`, `host`, `hostProfile`, `isMainProfile`, `rulesVersion`, `schemaVersion`.

`params` для `host.create/update` может включать:
- `host`, `name`, `status`;
- `inventory_mode`, `inventory`;
- `interfaces`, `groups`, `templates`, `tags`; `interfaces` может содержать несколько элементов для одного Zabbix host;
- `macros`;
- `proxyid`, `proxy_groupid`;
- TLS/PSK поля `tls_connect`, `tls_accept`, `tls_psk_identity`, `tls_psk`.

Если передается `inventory`, `inventory_mode` не должен быть `-1`.

Для `host.update` поля `groups`, `templates`, `tags`, `macros` и `inventory` являются merge-полями на стороне `zabbixrequests2api`: текущие значения Zabbix host сохраняются, если rules не передают значение с тем же ключом. `templates_clear` явно удаляет конфликтующие linked templates. `interfaces` остаются authoritative по rules, writer только переносит существующие `interfaceid`.

При `update/delete` `cmdbkafka2zabbix` сначала использует explicit `zabbix_hostid` из события/rules, затем сохраненную CMDBuild связь `zabbix_main_hostid` или `ZabbixHostBinding`, и только после этого fallback `host.get` по точному тегу `cmdb2monitoring.identity` (источник, класс, карточка, профиль).

Zabbix template metadata из OAPI5 хранится рядом с catalog cache и содержит `itemKeys`, `discoveryRuleKeys`, `inventoryLinks`, parent templates, existing host templates и индекс конфликтов. UI использует индекс для предупреждений и блокировок в редакторе rules и Logical Control, а `zabbixrequests2api` повторяет проверку непосредственно перед `host.create/update`.

### Zabbix response

Передается в `zabbix.host.responses.*`.

Поля:
- `source`;
- `success`;
- `method`;
- `entityId`;
- `requestId`;
- `host`;
- `errorCode`;
- `errorMessage`;
- `zabbixRequestSent`;
- `processedAt`;
- `input`;
- `missing`;
- `zabbixResponse`.

### Zabbix binding event

Передается в `zabbix.host.bindings.*` после успешного `host.create/update/delete`.

Поля:
- `eventType`: `zabbix.host.binding.created`, `zabbix.host.binding.updated` или `zabbix.host.binding.deleted`;
- `operation`;
- `sourceClass`, `sourceCardId`, `sourceCode`;
- `hostProfile`, `isMainProfile`;
- `zabbixHostId`, `zabbixHostName`;
- `bindingStatus`: `active` или `deleted`;
- `rulesVersion`, `schemaVersion`, `requestId`, `occurredAt`;
- `input.topic`, `input.partition`, `input.offset`, `input.key`.

`zabbixbindings2cmdbuild` использует это событие для записи `zabbix_main_hostid` в исходную карточку основного профиля или карточки `ZabbixHostBinding` для дополнительного профиля.

### Monitoring UI session

Хранится в памяти процесса `monitoring-ui-api`.

Поля:
- `authMethod`: `local`, `saml2`, `oauth2` или `ldap`;
- `roles`: `admin`, `editor`, `viewer`;
- `authRevision`: версия настроек входа. Изменение провайдера или маппинга требует повторного входа. Внешний пользователь без сопоставленных групп сессию не получает;
- `identity`: login/email/displayName/groups для IdP или local user;
- optional `oauth2`: token metadata без записи в state-файл;
- `cmdbuild`: base URL и session-only credentials, если они уже запрошены;
- `zabbix`: API endpoint и session-only credentials/token, если они уже заданы;
- `createdAt`, `lastSeenAt`.

### Monitoring UI users

Хранится в `src/monitoring-ui-api/state/users.json` рядом с `ui-settings.json` и не попадает в git.

Поля:
- `username`;
- `displayName`;
- `role`: `viewer`, `editor`, `admin`;
- `password`: PBKDF2-SHA256 settings, salt и hash;
- `mustChangePassword`;
- `createdAt`, `updatedAt`.

### Catalog cache

Хранится в `src/monitoring-ui-api/data/*.json` и не попадает в git.

Zabbix cache:
- templates;
- hostGroups;
- templateGroups;
- tags;
- proxies;
- proxyGroups;
- macros;
- inventoryFields;
- interfaceProfiles;
- hostStatuses;
- maintenances;
- tlsPskModes;
- valueMaps.

CMDBuild cache:
- classes;
- attributes;
- domains;
- lookups;
- lookup values, если `Cmdbuild:Catalog:IncludeLookupValues=true`.

Conversion rules могут содержать `source.fields[].cmdbPath`. Webhook payload при этом остается плоским: значение source key является scalar или numeric id первого reference/lookup, а converter поднимает leaf через CMDBuild REST по path metadata из rules. Для N:N CMDBuild domains используется path `Class.{domain:TargetClass}.Attribute`; converter читает relations текущей карточки и обрабатывает найденные target cards тем же leaf resolver.

### Conversion rules draft session

Хранится в памяти браузера текущей вкладки `monitoring-ui-api`.

Содержит:
- draft rules JSON;
- undo/redo history текущей UI-сессии;
- выбранное действие edit mode: добавление или удаление rule;
- diff между начальным rules JSON и draft для генерации `*-webhook-bodies.txt`.

`Save file as` не пишет draft на backend. Пользователь сохраняет два локальных файла:
- draft rules JSON с новым `rulesVersion`;
- текстовый файл с CMDBuild webhook Body snippets для добавлений и DELETE-инструкциями для удалений.

### CMDBuild webhook plan

Хранится в памяти браузера текущей вкладки `monitoring-ui-api` и может быть выгружен через `Save file as`.

Содержит:
- текущие managed/unmanaged CMDBuild webhook records, загруженные через BFF;
- желаемые managed records, построенные из conversion rules;
- операции `create`, `update`, `delete` с checkbox выбора;
- current/desired JSON для проверки оператором.

`Save file as` сохраняет только JSON-план локально. `Загрузить в CMDB` отправляет выбранные операции на BFF, а BFF применяет их к CMDBuild REST `/etl/webhook/`. Backend принимает к apply только records с префиксом `cmdbwebhooks2kafka-`, чтобы не менять чужие CMDBuild webhooks. Для `update` и `delete` BFF перед записью перечитывает `/etl/webhook/?detailed=true` и выбирает целевой CMDBuild record по managed `code`; `current.id` из browser plan не считается доверенным идентификатором.

### Interface language preference

Хранится в cookie браузера `c2m_lang`.

Значения:
- `ru`;
- `en`.

Выбор языка применяется к меню, заголовкам разделов, разделу Help и всплывающим подсказкам. Серверные API и Kafka contracts от выбора языка не зависят.
