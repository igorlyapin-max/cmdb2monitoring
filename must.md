# MUST: соглашения разработки cmdb2monitoring

Этот файл фиксирует обязательные правила разработки проекта. Если правило противоречит более старой документации, актуальным считается `must.md`, затем `TZ_cmdb2monitoring.txt`, затем документы в `aa/`.

## Общие принципы

- Проект ведется в одном monorepo.
- Каждый микросервис живет в отдельной папке `src/<service-name>`.
- Основной язык backend-микросервисов: C# / .NET.
- Frontend/BFF допускается на Node.js, если он не обращается из браузера напрямую к Kafka/CMDBuild/Zabbix.
- Все настройки выносятся в конфигурационные файлы и env overrides. Не хардкодить адреса, topics, credentials, токены, пути state-файлов, endpoints.
- В архитектурных артефактах и документации каждый сетевой поток должен указывать порт, если порт известен.
- При изменении неархитектурной документации обновлять и английскую версию рядом с русской. Для текущих документов это `PROJECT_DOCUMENTATION.en.md`, `TZ_cmdb2monitoring.en.txt`, `TEST_PLAN_MAPPING_EDITOR.en.md` и `must.en.md`. Архитектурные артефакты `aa/` переводятся только по отдельному требованию.
- Kafka topics создаются внешней инфраструктурой. Код микросервисов не должен создавать topics при старте.
- Логи проектируются под ELK. Пока ELK отсутствует, structured JSON logs пишутся в Kafka log topics.
- Runtime state хранится в `state/*.json` и не попадает в git.
- Production secrets не хранятся в git. Использовать переменные окружения, secret storage или local config, исключенный из git.
- До отдельного явного распоряжения релизную версию `z.x.y` повышать только по patch-компоненту `y`; `z` и `x` не менять.
- Frontend credentials не хранить в браузере; использовать server-side session.
- Для `monitoring-ui-api` пользовательские тексты общего меню, Help и базовых всплывающих подсказок должны поддерживаться в русской и английской локалях. При добавлении нового пункта меню, Help-текста или selector tooltip обязательно обновлять словари `ru/en`.
- SAML2 реализуется через проверенную библиотеку, с обязательной проверкой IdP signing certificate и InResponseTo; XML-подписи не проверять самописным кодом.

## Микросервисные соглашения

- Каждый сервис должен иметь `GET /health`.
- Каждый сервис должен иметь `appsettings.json` и `appsettings.Development.json`.
- Конфиги должны проходить `scripts/test-configs.sh`.
- Для Kafka должны быть конфигурируемы:
  - `BootstrapServers`;
  - `Topic`;
  - `ClientId`;
  - `GroupId` для consumers;
  - `SecurityProtocol`;
  - `SaslMechanism`;
  - `Username`;
  - `Password`;
  - SSL certificate/CA fields для `Ssl` и `SaslSsl`;
  - `Acks`;
  - `EnableIdempotence`;
  - timeouts.
- Для сервисов с обработкой Kafka offset коммитится только после успешной обработки, публикации результата или осознанного skip/error response.
- Сервисы, которые могут упасть при обработке, должны писать последний обработанный объект и Kafka input offset в state-файл.
- При старте consumer должен читать state-файл и начинать чтение с `lastInputOffset + 1` для соответствующего topic/partition. State-файл не должен быть только диагностическим логом.
- HTTP callback/webhook URL не должен быть hardcoded в приложении, правилах или поставляемой документации. Его задает явная конфигурация; автоматический default допустим только как service DNS известной orchestration network. Для CMDBuild lifecycle webhook URL хранится в admin Runtime-настройках BFF (`state/ui-settings.json`), а не в Compose env; пустое значение разрешает старт BFF, но блокирует plan/export/apply. Внешний CMDBuild требует reachable FQDN/reverse proxy URL, а изменение URL должно предлагать пересборку owned managed webhook plan без автоматического применения.
- HTTP/TLS transport выбирается конфигурацией. Dev может использовать HTTP, production должен использовать HTTPS/TLS или явный insecure override (`AllowPlainHttp`, `AllowPlaintextKafka`, `AllowInsecureHttp`).
- Для `monitoring-ui-api` внешние CMDBuild, Zabbix, IdP SAML/OAuth2 и включенный PAM/AAPM endpoint в production не используют insecure override: требуется HTTPS и точный hostname allowlist deployment-конфигурации; browser session не может изменить endpoint.
- `AllowedHosts="*"` в production запрещен без явного `HostSecurity:AllowWildcardAllowedHosts=true`.
- Runtime state-файлы должны писаться атомарно и не должны выходить за разрешенный base directory.
- Kafka workers с локальным state работают в режиме `Worker:ReplicaMode=SingleActive`; несколько active replicas допустимы только с явным override или внешним state/lock дизайном. При остановке worker должен дожидаться текущей обработки до `Worker:ShutdownTimeoutSeconds`.

## Kafka и контракты

- Dev topics имеют суффикс `.dev`.
- Base/prod topics не имеют суффикса `.dev`.
- Текущая цепочка:
  - `cmdbuild.webhooks.*`;
  - `zabbix.host.requests.*`;
  - `zabbix.host.responses.*`.
- DLQ topics:
  - `cmdbuild.webhooks.dlq.*`;
  - `zabbix.host.requests.dlq.*`.
- Сквозной `correlationId` передается через Kafka header `correlationId` и payload metadata, если сообщение содержит вложенный `cmdb2monitoring` блок.
- Log topics:
  - `cmdbwebhooks2kafka.logs.*`;
  - `cmdbkafka2zabbix.logs.*`;
  - `zabbixrequests2api.logs.*`;
  - `zabbixbindings2cmdbuild.logs.*`;
  - `monitoring-ui-api.logs.*`.
- При изменении структуры Kafka-сообщения обязательно обновлять:
  - `TZ_cmdb2monitoring.txt`;
  - `aa/asyncapi/cmdb2monitoring.asyncapi.yaml`;
  - JSON Schema contracts в `aa/schemas`;
  - config validation tests, если меняются правила связности/обязательные поля;
  - документацию в `aa/`, если меняются информационные потоки.

## Zabbix lifecycle

- `create` должен приводить к `host.create`.
- `update` без `zabbix_hostid` должен начинаться с `host.get`. Несовпадение события, метода и шаблона блокирует изменение. Ошибка чтения привязки не означает отсутствие ID.
- Для любого подходящего профиля при `update` без Host ID writer восстанавливает привязку по единственному точному совпадению тега. При отсутствии совпадений и свободных корректных именах он проверяет `fallbackCreateParams` и выполняет `host.create` независимо от маршрута `create`. При недоступном сохранённом ID, неоднозначности или ошибке чтения создание запрещено.
- При удалении КЕ и потере соответствия независимо применять `hostLifecycle.onEntityDelete` и `onNoMatch` с переопределением в профиле. Отключение и удаление требуют единственного точного совпадения `cmdb2monitoring.identity` и проверки имеющейся привязки. Удаление при потере соответствия требует подтверждения admin и повторной проверки; ошибка чтения не означает потерю соответствия.
- Служебная metadata `cmdb2monitoring` допустима только во внутреннем Kafka request. Перед вызовом Zabbix API она должна удаляться.
- Перед `host.create` и `host.update` проверять наличие:
  - host groups;
  - templates;
  - template groups.
- Zabbix templates не являются JSON-файлами проекта. В JSON передаются только ссылки `templateid` на существующие шаблоны Zabbix.
- Если в Zabbix payload передается объект `inventory`, `inventory_mode` не должен быть `-1`, потому что `-1` отключает inventory и Zabbix отклоняет inventory fields.
- При `host.update` поля `groups[]`, `templates[]`, `tags[]`, `macros[]` и `inventory` должны сохранять внешние значения Zabbix, если rules их явно не заменяют; `interfaces[]` остаются authoritative и задаются rules.
- Dynamic host groups из CMDBuild leaf должны не только создаваться/находиться в Zabbix, но и подставляться как `groupid` в тот же `host.create`/`host.update` payload; dynamic tags сразу передаются в `params.tags[]` текущего host payload.
- `zabbixrequests2api` не должен выполнять `host.create/update/delete` для host payload или найденного host с aggregate marker `cmdb2monitoring:aggregate=true` либо защищенным aggregate host name; это не запрещает lifecycle-изменения обычных CMDB source hosts.

## Rules и T4

- Правила конвертации хранятся в Git-managed JSON.
- Текущий файл правил: `rules/cmdbuild-to-zabbix-host-create.json`.
- `monitoring-ui-api` не выполняет commit/push rules. Раздел `Настройка git` может только читать/записывать локальную working copy и соседний `*.webhooks.json`; секреты в webhook artifact должны быть замаскированы как `XXXXX`.
- Regex используется не только для валидации, но и для выбора groups/templates/interfaces/tags.
- Rules должны поддерживать расширенные Zabbix host параметры без правки кода: proxy, proxy group, interface profile, host status, TLS/PSK, host macros, inventory fields, maintenances и value maps.
- Rules должны поддерживать `hostProfiles[]`: один CMDB object может формировать один Zabbix host с несколькими `interfaces[]` или несколько Zabbix hosts через fan-out.
- Количество IP в текущем контракте задается явными named fields rules/webhook; произвольные массивы IP не считаются поддержанными без отдельного изменения модели.
- Имена классов CMDBuild, attributes и source fields не должны считаться встроенными ограничениями продукта. Конкретная модель задается webhook body и rules: `source.entityClasses`, `source.fields`, `source.fields[].source`, `source.fields[].cmdbAttribute`, `source.fields[].cmdbPath`, `hostProfiles[]`, selection rules и T4. Имена вроде `Computer`, `Notebook`, `Server`, `zabbixTag`, `iLo`, `mgmt`, `interface` или `profile` являются примерами dev-модели, если явно не указано иное.
- Webhook payload остается плоским. Reference/lookup metadata хранится в rules: `source.fields[].cmdbPath`, `lookupType` и `resolve`; converter поднимает leaf через CMDBuild REST по пути вида `Server.adr.Ip` или `Server.ref1.ref2.lookup`.
- `Настройка webhooks` может применять в CMDBuild только records с managed-префиксом `cmdbwebhooks2kafka-`; для update/delete backend обязан перечитать CMDBuild `/etl/webhook/?detailed=true` и выбрать целевую запись по managed `code`, а не доверять `current.id` из browser payload.
- Обычное применение webhook-плана не должно менять `headers.Authorization` у существующих CMDBuild webhook. Ротация токена допускается только отдельной операцией синхронизации Authorization и только для owned managed records.
- Для lookup source fields `OS` и `zabbixTag` штатное значение перед regex/T4 должно быть lookup `code`; numeric id допускаются только как fallback, если CMDBuild resolver не настроен.
- Для нескольких Zabbix interfaces одного type в одном host только один interface должен иметь `main=1`, остальные должны иметь `main=0`.
- Несовместимые Zabbix templates должны разрешаться через `templateConflictRules`; для update fallback конфликтующие уже привязанные templates передаются в `templates_clear`.
- Новые T4-шаблоны должны использовать `Model.Interfaces`; `Model.Interface` допускается только как обратная совместимость с первым интерфейсом.
- Итоговый JSON-RPC payload формируется T4-шаблонами из rules-файла.
- При изменении rules-файла нужно прогнать:
  - `./scripts/test-configs.sh`;
  - сборку затронутых `.csproj` через `./scripts/dotnet build <project>.csproj -v minimal`.

## ТЗ и архитектурные артефакты

- Любое изменение поведения, контракта, topics, конфигов, схемы обработки или интеграции должно отражаться в `TZ_cmdb2monitoring.txt`.
- Любое изменение конфигурации, запуска, secrets, runtime state/cache или эксплуатационной процедуры должно отражаться в `PROJECT_DOCUMENTATION.md`.
- Папка `aa/` обязательна для архитектурных артефактов.
- При изменении архитектуры обновлять релевантные файлы:
  - `aa/business-process.md`;
  - `aa/information-model.md`;
  - `aa/deployment.md`;
  - `aa/configuration-files.md`;
  - `aa/asyncapi/cmdb2monitoring.asyncapi.yaml`;
  - `aa/openapi/*.yaml`;
  - `aa/maps/*.md`.
- Диаграммы хранить как diagram-as-code (`.mmd`) или другой текстовый формат, пригодный для git diff. Экспорт в картинки/VSDX допустим как производный артефакт, но исходник должен быть текстовым.
- При изменении версии или major/minor compatibility CMDBuild, Zabbix, Kafka, .NET SDK или Node.js обновлять compatibility matrix в `TZ_cmdb2monitoring.txt`, `PROJECT_DOCUMENTATION.md` и релевантных `aa/` artifacts. Docker tag `latest` не считать зафиксированной версией без проверки runtime/API версии.

## Тестирование

Перед commit/push обязательно выполнить:

```bash
./scripts/test-configs.sh
./scripts/dotnet build src/cmdbwebhooks2kafka/cmdbwebhooks2kafka.csproj -v minimal
./scripts/dotnet build src/cmdbkafka2zabbix/cmdbkafka2zabbix.csproj -v minimal
./scripts/dotnet build src/zabbixrequests2api/zabbixrequests2api.csproj -v minimal
./scripts/dotnet build tests/configvalidation/configvalidation.csproj -v minimal
node src/monitoring-ui-api/scripts/validate-config.mjs
git diff --check
```

Для изменений бизнес-логики дополнительно провести smoke-проверку соответствующего сценария:

- `create`: CMDBuild -> Kafka -> Zabbix `host.create` -> response topic -> host есть в Zabbix.
- `update`: CMDBuild -> Kafka -> fallback `host.get -> host.update` -> response topic -> поля реально изменились в Zabbix.
- `update` с новым дополнительным profile при отключённом маршруте `create`: CMDBuild -> Kafka -> fallback `host.get -> host.create` -> response topic -> дополнительный host есть в Zabbix.
- `delete` при `onEntityDelete=delete`: CMDBuild -> Kafka -> проверка принадлежности через `host.get` -> `host.delete` -> response topic -> host отсутствует в Zabbix.

Для конфигов:

- добавлять или обновлять проверки в `tests/configvalidation`;
- `scripts/test-configs.sh` должен оставаться быстрым и не требовать живых Kafka/Zabbix/CMDBuild;
- интеграционные проверки с живыми сервисами выполняются отдельно и фиксируются в ТЗ при значимом изменении поведения.

## Git

- Работать в `main`, если не оговорено иное.
- Версии фиксировать как SemVer. Minor-релиз (`0.2.0`, `0.3.0`) используется для новых возможностей UI/микросервисов или расширения контрактов; patch-релиз (`0.2.1`) - только для исправлений без расширения поведения.
- При релизном коммите обновлять `CHANGELOG.md`, версию в `TZ_cmdb2monitoring.txt`, `README.md` и package/version metadata затронутых компонентов.
- Коммит должен включать код, ТЗ, документацию и тесты, относящиеся к одному изменению.
- Не коммитить:
  - `bin/`;
  - `obj/`;
  - `state/`;
  - `.dotnet/`;
  - `.nuget/`;
  - `.env*`;
  - local secrets.
  - `rules/.backup/`;
- Перед commit проверить `git status --short`.
- Перед push проверить, что build и config tests прошли.
- После push проверить, что рабочее дерево чистое.

## Минимальный Definition of Done

Изменение считается завершенным, если:

- код реализован;
- конфиги обновлены;
- `TZ_cmdb2monitoring.txt` обновлен;
- `aa/` обновлена, если затронута архитектура/интеграции/контракты;
- `PROJECT_DOCUMENTATION.md` обновлен, если меняются конфиги, запуск, интеграции, secrets, runtime state/cache или эксплуатационные процедуры;
- автотесты/скрипты проверки обновлены;
- `scripts/test-configs.sh` проходит;
- сборка затронутых `.csproj` проходит;
- изменения закоммичены и отправлены в GitHub;
- рабочее дерево после push чистое.
