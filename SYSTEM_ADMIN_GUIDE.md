# Инструкция администратора системы

Документ описывает подготовку и сопровождение `cmdb2monitoring` со стороны администратора системы: настройки сервисов, CMDBuild, Zabbix, webhooks, reverse binding-ов и контроль типовых ошибок человеческого фактора.

## Обновление после проверки ASPM

1. Проверьте, использовались ли ранее опубликованные dev-данные CMDBuild или Zabbix. Замените действующие
   пароли у владельца систем и обновите отдельно доступы чтения и записи. Удаление строки из Git не отзывает доступ.
2. Для production сохраняются `CMDBUILD_PASSWORD` и `CMDBUILD_WRITEBACK_PASSWORD` либо ссылки Indeed PAM.
   Для разработки см. [настройку .NET User Secrets](PROJECT_DOCUMENTATION.md#обновление-после-проверки-aspm).
3. Установите новые образы BFF и worker вместе с Compose. Старые образы не содержат `/app/scripts/ready.mjs`.
   Проба Node обращается к `127.0.0.1:$PORT/ready` без редиректов, максимум 4 с.
   Межсервисные адреса панели остаются в `Services.HealthEndpoints`. Откатывайте Compose и образы совместно.
4. За один запрос: до 1000 решений по классам, 512 исключаемых полей, 256 групп на роль,
   1000 webhook при синхронизации авторизации, 4096 элементов `changedFields` в событии.
   При превышении лимита запрос отклоняется до записи. Для синхронизации webhook передавайте партии `codes`.

## Зоны ответственности

Штатный Compose запускает `cmdbdependencies2kafka` даже при выключенном пересчёте. Задайте отдельный обязательный `DEPENDENCIES_ADMIN_TOKEN` для BFF и worker до развёртывания. При обновлении перенесите настройки из `dependencies.env` в `production.env` без выбора профиля. Проверьте итоговую модель Compose. Не сохраняйте вывод `config` в журнал: в нём есть секреты.

```bash
docker compose --env-file deploy/production.env \
  -f deploy/compose.production.yml config --format json |
  ./scripts/validate-production-runtime.sh --production
```

Нужен внешний маршрут логов: Kafka (`LOGS_ENABLED=true`, отдельная тема с правом записи), syslog (добавить `-f deploy/compose.logging-syslog.yml` перед `config`) или Vector (добавить `--collector-config /path/to/vector.json` после `--production`; прямой маршрут docker_logs с меткой сервиса в HTTP). Без аргументов проверяются только шаблоны. Проверьте получение `service_started` на стороне приёмника. При обновлении см. [порядок остановки, резервирования и сверки](PROJECT_DOCUMENTATION.md#обновление-и-сверка-результатов).

Для `cmdbdependencies2kafka` используйте отдельный `DEPENDENCIES_GROUP_ID`. В production `Plaintext` и `SaslPlaintext` запрещены без явного `ALLOW_PLAINTEXT_KAFKA=true`. Для прямых значений оставьте `SECRETS_PROVIDER=None`. Для ссылок задайте `SECRETS_PROVIDER=IndeedPamAapm`, `PAMURL` (HTTPS), `PAMTOKEN` либо `PAMUSERNAME` и `PAMPASSWORD`. В `KAFKA_PASSWORD`, `CMDBUILD_TOKEN` и `CMDBUILD_PASSWORD` допустимы `secret://путь.имя` и `aapm://имя` (с `PAMDEFAULTACCOUNTPATH`). Приоритет: `KAFKA_PASSWORD`, `SASLPASSWORD`, `SASLPASSWORDSECRET` (допустим ID без префикса); токен CMDBuild приоритетнее пароля. `DEPENDENCIES_ADMIN_TOKEN` задаётся отдельно, не ссылкой PAM.

При `LOGS_ENABLED=true` доступ к SASL нужен уже при старте, даже если пересчёт выключен. Иначе Kafka подключается при включении обработки. Доступ CMDBuild нужен при чтении каталога или карточек. После ротации успешных значений перезапустите worker. `pam_config_invalid` означает ошибку настройки ссылки или доступа приложения, `pam_unavailable` означает сбой запроса или ответа PAM. Предварительная проверка не подтверждает получение секрета и права записи Kafka. Проверьте доставку тестового события и рост `dependency_pam_failures_total` и `dependency_log_failures_total`.

Администратор системы отвечает за:
- доступность микросервисов, Kafka topics, CMDBuild и Zabbix;
- runtime-настройки UI/BFF и микросервисов;
- учетные записи и минимальные права сервисов;
- подготовку модели CMDBuild для аудита постановки на мониторинг;
- загрузку и контроль CMDBuild webhooks;
- публикацию файла правил в выбранное продуктивное место хранения;
- нажатие `Перечитать правила конвертации` после публикации правил;
- контроль версий правил в Панели.

Разработчик правил отвечает за содержимое rules-файла: source fields, `cmdbPath`, host profiles, selection rules, templates, groups, tags, suppression и T4 payload. Администратор может технически загрузить файл, но не должен принимать смысловые решения по mapping без разработчика правил.

## Начальная подготовка

1. Проверьте совместимость окружения.
   - CMDBuild: `4.2.x` с REST API v4 и плоским webhook JSON.
   - Zabbix: `7.0.x LTS` или совместимая 7.x версия JSON-RPC.
   - Kafka: `3.x`, topics создаются внешней инфраструктурой.
   - Audit storage: PostgreSQL для средних и крупных инсталляций; SQLite допустим для разработки и небольших инсталляций.

2. Подготовьте Kafka topics.
   - CMDBuild events: topic для `cmdbwebhooks2kafka`.
   - Zabbix requests: topic для `cmdbkafka2zabbix -> zabbixrequests2api`.
   - Zabbix responses: topic для `zabbixrequests2api`.
   - Zabbix bindings: topic для `zabbixrequests2api -> zabbixbindings2cmdbuild`.
   - Logs topics для сервисов, если они включены в конфигурации.

3. Настройте микросервисы.
   - `cmdbwebhooks2kafka`: URL webhook, сетевой доступ или reverse proxy auth для входящего webhook, input Kafka.
   - `cmdbkafka2zabbix`: CMDBuild REST URL, rules provider, `HostBindingLookupEnabled`, Kafka input/output.
   - `zabbixrequests2api`: Zabbix API URL/token, validation settings, dynamic host group creation.
   - `zabbixbindings2cmdbuild`: CMDBuild REST URL, service account для записи binding-ов.
   - `monitoring-ui-api`: endpoints, Kafka Event Browser, auth, runtime settings, git settings.
   - Для временной диагностики backend-сервисов, включая `monitoring-ui-api`, включайте `DebugLogging:Enabled=true` и уровень `Basic` или `Verbose`; `Verbose` пишет только размер, SHA-256 fingerprint и имена полей payload, без исходных CMDB/Zabbix значений, и не должен оставаться включенным постоянно.
   - Для production Docker/Compose используйте `deploy/compose.production.yml` и env-шаблон `deploy/production.env.example`; Docker healthcheck должен обращаться к `/ready`, state/cache должны быть вынесены в volumes, а логи должны идти в stdout/stderr и Kafka log topics. Docker logging driver выбирает платформа; для syslog подключайте `deploy/compose.logging-syslog.yml` и явно задавайте `SYSLOG_ADDRESS`.
   - Для Prometheus/Grafana используйте `deploy/observability/prometheus/cmdb2monitoring-alerts.yml` и `deploy/observability/grafana/cmdb2monitoring-dashboard.json`; live create/update/delete smoke запускается через `node scripts/live-smoke.mjs --dry-run` и затем `--execute --confirm`.
   - Сборка Docker images, публикация в локальный registry, Kafka topics, секреты по сервисам и права внешних систем описаны в `DEPLOYMENT_LOCAL_REGISTRY.md`.

4. Настройте роли UI.
   - `viewer`: Панель и События.
   - `editor`: все рабочие разделы правил, каталогов, webhooks и аудита без admin-настроек.
   - `admin`: все меню, включая Авторизацию, Runtime-настройки и Настройку git.
   - Выберите один способ: локальный, MS AD / LDAP или IdP (SAML2, OAuth2/OIDC). При внешнем входе локальные учётные записи не используются.
   - До обновления старой конфигурации IdP настройте передачу групп на стороне провайдера и проверьте `Idp:RoleMapping`, включая `viewer`. Прежний поиск по LDAP для IdP и автоматический доступ на просмотр удалены. Для OIDC заранее задайте `Issuer`, `JwksUrl` и источник групп. Без них активный OIDC не запустится.
   - В «Система → Авторизация» заполните [настройки](PROJECT_DOCUMENTATION.md) выбранного провайдера и группы для каждой роли, по одной на строку. Нажмите «Проверить доступ». Для LDAP или возврата к локальному режиму введите данные администратора; для IdP завершите вход в отдельном окне. Проверьте источник, группы и роли. До получения `admin` настройки не применяются.
   - Перед сменой способа входа сохраните или отмените черновики в перечисленных интерфейсом разделах. Срок действия проверки определяет сервер. При смене данных локального администратора или секрета активного провайдера повторите проверку, в том числе при замене ссылки PAM на другую с тем же значением. Один процесс BFF последовательно записывает настройки Runtime, Git и авторизации.
   - Проверка действует 10 минут по умолчанию, только для текущей сессии и проверенных значений. После «Сохранить авторизацию» потребуется повторный вход всем пользователям. При недоступности IdP администратор развёртывания может временно задать `MONITORING_UI_USE_IDP=false` в окружении BFF, пересоздать BFF и войти локальным администратором. Исправьте конфигурацию провайдера перед снятием override: пока он задан, включение внешнего входа через UI заблокировано.

## Минимальные права

CMDBuild:
- UI catalog sync: read-only к metadata classes/attributes/domains, lookup types/values, карточкам целевых классов, reference/domain связанным классам и relations текущей карточки.
- Webhook Setup, `Загрузить из CMDB`: read к ETL/webhook records.
- Webhook Setup, `Загрузить в CMDB`: create/update/delete или эквивалентные modify-права на ETL/webhook records.
- Audit, `Запустить быстрый аудит`: read-only к metadata classes/attributes, карточкам выбранных классов и `ZabbixHostBinding`; в Zabbix нужен read-only `host.get` с interfaces, groups и parent templates, а также `maintenance.get` для проверки membership по ожидаемым maintenance.
- Audit, `Применить подготовку CMDBuild`: права администратора модели на создание classes и attributes.
- `cmdbkafka2zabbix`: read-only к исходным карточкам и `ZabbixHostBinding`, если включен `Cmdbuild:HostBindingLookupEnabled`.
- `zabbixbindings2cmdbuild`: read/update на карточки участвующих классов для `zabbix_main_hostid`, read/create/update на `ZabbixHostBinding`.

Zabbix:
- UI catalog sync: API access и read-only к host groups, template groups, templates, hosts/tags и расширенным каталогам.
- `zabbixrequests2api`: host create/update/delete, чтение groups/templates, `hostgroup.create` если включено динамическое создание host groups.
- Если используется Zabbix API token, храните его как secret/env. Login/password не сохраняются в runtime state.

## Runtime-настройки

В меню `Runtime-настройки` задаются рабочие endpoints и параметры UI/BFF:
- CMDBuild URL;
- Zabbix API URL и optional API key;
- Kafka Event Browser topics/security;
- AuditStorage provider/connection string/schema;
- динамическое расширение Zabbix из CMDBuild leaf;
- health/reload endpoints сервисов.

AuditStorage:
- `postgresql` - основной вариант для средних и крупных инсталляций.
- `sqlite` - разработка и небольшие инсталляции. Ориентир: до 1000 объектов на мониторинге, допустимо до 2000 при умеренном потоке событий и коротком хранении аудита.
- Для высокой параллельности пользователей, длительного хранения аудита или большего количества объектов используйте PostgreSQL.

Важное разделение:
- настройки UI/BFF в `Runtime-настройках` не меняют автоматически конфигурацию микросервисов;
- настройки `cmdbkafka2zabbix`, `zabbixrequests2api`, `zabbixbindings2cmdbuild` живут в их `appsettings*.json` или env/secret;
- внешняя авторизация UI через MS AD/IdP не используется как credential для CMDBuild/Zabbix API.
- если PAM/AAPM не используется, укажите Secrets:Provider=None, оставьте PAMURL/PAMTOKEN/PAMUSERNAME/PAMPASSWORD и SASLPASSWORDSECRET пустыми, не применяйте secret:// или aapm:// и передайте фактические значения защищенным deployment-слоем;
- для сервисных учеток можно использовать `Secrets:Provider=IndeedPamAapm` и ссылки `secret://id`; фактический секрет будет считан из Indeed PAM/AAPM и не должен храниться в git или Docker image.
- AAPM application token или application login/password является bootstrap-секретом самого приложения и должен передаваться через Docker/Kubernetes secret, защищенный mount, иной механизм deployment-слоя или env aliases `PAMURL`/`PAMUSERNAME`/`PAMPASSWORD`.
- Kafka SASL можно задавать корпоративным форматом `SASLUSERNAME`/`SASLPASSWORD`/`SASLPASSWORDSECRET`; `SASLPASSWORDSECRET=AAA.LOCAL\PROD.contractorProfiles` будет преобразован в `secret://AAA.LOCAL\PROD.contractorProfiles` и прочитан из PAM/AAPM.

## Активный rules-файл и git-копии

В production `RULES_HOST_PATH` указывает на каталог хоста с rules-файлами. Один `CONVERSION_RULES_FILE_PATH` задает одинаковый относительный путь для `cmdbkafka2zabbix` и `monitoring-ui-api`; каталог монтируется как `/app/rules:ro` в converter и как `/app/rules:rw` в UI.

Значение по умолчанию - `rules/cmdbuild-to-zabbix-host-create.production-empty.json`. Это безопасный no-op starter без CMDBuild classes и без event routes с `publish=true`. Demo/e2e файл `rules/cmdbuild-to-zabbix-host-create.json` нельзя назначать active rules-файлом customer deployment.

Подготовьте каталог до запуска Compose:

```bash
install -d -m 0755 /opt/cmdb2monitoring/rules
install -d -m 0755 -o 10001 -g 10001 /opt/cmdb2monitoring/rules/rules
install -m 0644 -o 10001 -g 10001 rules/cmdbuild-to-zabbix-host-create.production-empty.json /opt/cmdb2monitoring/rules/rules/cmdbuild-to-zabbix-host-create.production-empty.json
```

В `production.env` оставьте safe default либо укажите подготовленный customer rules-файл в том же mounted directory:

```bash
CONVERSION_RULES_FILE_PATH=rules/customer-cmdbuild-to-zabbix.json
```

Перед включением `publish=true` синхронизируйте customer CMDBuild/Zabbix catalogs и выполните `Проверить правила`. Если выбранный файл отсутствует или не читается, converter не получает fallback на demo/e2e rules и не должен применяться к customer events.

В разделе `Управление правилами конвертации` роль `Редактирование правил` или `Администрирование` может нажать `Сохранить и применить`. UI валидирует JSON, атомарно заменяет только активный JSON и вызывает reload `cmdbkafka2zabbix`. Webhook-артефакты и git не меняются. Публикация требует revision активного файла, прочитанного редактором: если другой редактор уже сохранил изменения, UI вернет конфликт и сохранит локальный draft без перезаписи. Если reload не подтвержден, новый файл остается на mount; устраните причину и нажмите `Повторить применение`.

Меню `Настройка git` управляет только локальными git working copy. Оно не меняет активный production rules-файл и не выполняет commit/push.

Проверяйте две версии:
- версия правил, загруженная на микросервисе;
- версия активного файла, который читает UI.

`rulesVersion` должен включать дату и время, например `2026.05.05-1530-change-name`, чтобы визуально отличать редакции.

## Подготовка CMDBuild

### Catalog sync

Перед работой с правилами и аудитом выполните синхронизацию CMDBuild catalog в UI. После добавления класса, атрибута, lookup или domain синхронизацию нужно повторить.

### Атрибут основного Zabbix host

Для каждого конкретного CMDBuild class, участвующего в conversion rules, нужен строковый атрибут:

| Атрибут | Назначение |
| --- | --- |
| `zabbix_main_hostid` | `hostid` основного Zabbix host для конкретной карточки CMDBuild |

Рекомендуемый способ создания:
1. Откройте меню `Аудит`.
2. Нажмите `Проверить модель CMDBuild`.
3. Проверьте список участвующих классов.
4. Для администратора: нажмите `Применить подготовку CMDBuild`.

Ручной способ допустим, но хуже контролируется. Тип атрибута: string/text, длина до 64.

### Класс дополнительных профилей

Если одна карточка CMDBuild может создавать несколько Zabbix hosts через дополнительные `hostProfiles[]`, нужен служебный класс `ZabbixHostBinding`. Он применяется не только к объектам с текущими профилями, а как общая инфраструктура расширенной логики. Фактические карточки создаются для дополнительных профилей.

Атрибуты класса:

| Атрибут | Тип | Назначение |
| --- | --- | --- |
| `OwnerClass` | string 100 | CMDBuild class исходной карточки |
| `OwnerCardId` | string 64 | id исходной карточки |
| `OwnerCode` | string 100 | code исходной карточки |
| `HostProfile` | string 128 | имя `hostProfile` из rules |
| `ZabbixHostId` | string 64 | Zabbix `hostid` |
| `ZabbixHostName` | string 255 | техническое имя Zabbix host |
| `BindingStatus` | string 32 | `active` или `deleted` |
| `RulesVersion` | string 128 | версия правил, создавших binding |
| `LastSyncAt` | string 64 | timestamp последней записи |

Рекомендуемый способ создания - меню `Аудит`: администратор выбирает в дереве CMDBuild, где создать `ZabbixHostBinding`, затем применяет подготовку. Это уменьшает риск ошибки в типах и именах атрибутов.

### Быстрый аудит

`Запустить быстрый аудит` выполняет только чтение. Администратор или разработчик правил выбирает класс CMDBuild, включает при необходимости дочерние классы и фильтр только по классам, участвующим в rules. UI читает карточки пакетами через `limit/offset`, рассчитывает ожидаемые host/profile/interface/groups/templates/maintenance/status по текущему файлу правил и сравнивает с Zabbix `host.get` и bulk `maintenance.get`. Поле `Offset карточек` задает начало пакета для каждого выбранного класса; кнопка `Следующий пакет` увеличивает offset на текущий лимит карточек на класс.

Используйте быстрый аудит после изменения rules, webhooks или модели CMDBuild. Расхождения в отчете означают, что объект не создан, binding не записан, host остался на старом имени/адресе, не доехали host groups/templates/maintenance или состояние monitoring status отличается от rules. Быстрый аудит не исправляет данные автоматически.

## Настройка webhooks

Webhooks должны передавать плоский JSON. Reference/lookup/domain значения в webhook обычно остаются id, а путь до leaf хранится в rules как metadata `cmdbPath`.

Рабочий порядок:
1. Синхронизируйте CMDBuild catalog.
2. В меню `Настройка webhooks` нажмите `Загрузить из CMDB`.
3. Нажмите `Проанализировать rules`.
4. Раскройте payload по строкам и проверьте:
   - зеленое - добавляется;
   - красное - удаляется;
   - черное - текущее актуальное состояние.
5. При необходимости отредактируйте конкретный webhook.
6. Примените выбранные операции кнопкой `Загрузить в CMDB`.

Особенности:
- undo/redo в UI не откатывают уже выполненную загрузку в CMDBuild;
- `Save file as` может сохранять рядом с rules файл webhook-инструкций, но token/secret значения маскируются как `XXXXX`;
- `Загрузить в CMDB` изменяет только managed webhooks с префиксом `cmdbwebhooks2kafka-`; для update/delete BFF перед применением перечитывает CMDBuild webhooks и использует запись, найденную по managed `code`, а не `id` из JSON-плана;
- если rule требует новый source field, а webhook не обновлен, converter получит пустое или отсутствующее поле и rule не сработает;
- после изменения правил всегда повторяйте анализ webhooks.

## Подготовка Zabbix

1. Создайте или проверьте host groups, template groups, templates, macros, inventory fields, proxies и другие объекты, которые будут использовать rules.
2. В UI выполните sync Zabbix catalog.
3. Выполните sync `Метаданные Zabbix`.
4. Проверьте template conflicts.

Runtime-защита:
- `zabbixrequests2api` перед `host.create/update` проверяет host groups, templates и template compatibility;
- при `template_conflict` сервис не отправляет запрос в Zabbix и пишет понятную ошибку;
- конфликты исправляются в rules, Zabbix templates или `templateConflictRules`.

## Динамическое расширение Zabbix из CMDBuild leaf

Есть два независимых уровня:
- UI Runtime-настройки: разрешают редактору правил сохранять dynamic target для Tags и Host groups.
- `zabbixrequests2api`: `Zabbix:AllowDynamicHostGroupCreate` разрешает writer создавать отсутствующие host groups.

Поведение:
- Tags не имеют отдельного справочника в Zabbix, tag/value попадает прямо в `params.tags[]`.
- Host group при update/create ищется через `hostgroup.get`; если отсутствует и создание разрешено, вызывается `hostgroup.create`, затем новый `groupid` сразу подставляется в тот же host payload.
- Если UI-галка включена, а writer creation выключен, правило можно сохранить, но выполнение даст ошибку `auto_expand_disabled`.

Используйте dynamic leaf только после анализа разнообразия значений. Неконтролируемый атрибут CMDBuild может создать большое количество host groups или tags.

## Поведение при update и совместных правках

Идентификация Zabbix host при update/delete:
1. explicit `zabbix_hostid` из webhook/source fields;
2. CMDBuild binding:
   - основной host: `zabbix_main_hostid`;
   - дополнительный hostProfile: `ZabbixHostBinding`;
3. При пустом ID: `host.get` по точному значению служебного тега `cmdb2monitoring.identity`. Имя узла не подтверждает принадлежность.

Маршрут `update` обрабатывает изменение КЕ независимо от `create`. Если совпадений по тегу нет, узел может быть создан по подходящему правилу. Это относится и к пересчёту зависимостей. Проверяйте права чтения привязок: при отключённом `HostBindingLookupEnabled` доступны только ID из события и служебный тег.
При `host_binding_not_found` проверьте сохранённый ID и доступ сервисной учётной записи к узлу Zabbix. При `host_binding_lookup_failed` проверьте доступ конвертера к карточке КЕ или `ZabbixHostBinding`. После исправления повторите изменение КЕ.

**Частичная ошибка.** При `host_binding_lookup_failed` не создавайте узел вручную. Сначала проверьте чтение привязки в CMDBuild. Worker ждёт все ответы заявленной попытки или тайм-аут, затем отмечает КЕ как `failed`. `partial=true` означает, что часть изменений уже подтверждена. После исправления выберите «Повторить» в журнале: повторятся только ошибочные КЕ, для каждой заново проверяются **все профили**. Автоповтора такой ошибки нет. При HTTP 409 (`stale_operation`) сверяйте доступные действия по обновлённому журналу.

Если поле Host ID отсутствует в ответе по основной КЕ или активная дополнительная привязка не содержит корректный ID, конвертер возвращает `host_binding_lookup_failed`. Явно пустое поле основной КЕ и отсутствие строки дополнительной привязки означают, что привязки нет. Предпросмотр и быстрый аудит применяют замены и регистр к `hostNameTemplate` без добавления префикса. Конструктор `hostNaming` передаёт имя без такой нормализации.

При недоступном повторе журнал показывает причину: пересчёт отключён, индекс или Kafka не готовы, класс исключён, КЕ отсутствует или версия связей изменилась. Отказ HTTP 409 не увеличивает счётчик повторов. До подтверждения повторной публикации сохраняются исходные причины, признак `partial` и идентификаторы предыдущей попытки.

Для `DEPENDENCIES_ADMIN_TOKEN` передайте один отдельный случайный секрет обоим сервисам. Ссылки `secret://` и `aapm://` в этом параметре не поддерживаются и останавливают запуск. Это не меняет работу PAM для Kafka и CMDBuild.

Слияние с ручными изменениями в Zabbix:
- `groups[]`, `templates[]`, `tags[]`, `macros[]`, `inventory` применяются как merge с текущим состоянием host;
- внешние значения, которых нет в rules payload, сохраняются;
- значения из rules добавляются или переопределяют совпадающие ключи;
- `templates_clear` - явная операция удаления конфликтующих templates;
- `interfaces[]` не работают как свободный merge: их состав считается результатом правил, writer только подставляет существующие `interfaceid` для update.

Практическое следствие:
- если другой администратор добавил дополнительную host group вручную, обычный update из rules ее не удалит;
- если rule меняет тот же tag/value, macro или inventory field, значение из rules станет управляемым и будет переопределяться;
- изменение набора interfaces надо делать через rules, а не вручную в Zabbix.

## Сценарии человеческого фактора

| Сценарий | Что произойдет | Как предотвратить |
| --- | --- | --- |
| Добавлен CMDBuild class/attribute, но catalog не пересинхронизирован | UI не увидит поле или покажет неконсистентность | Sync CMDBuild catalog перед редактированием правил |
| Добавлен Zabbix template/group, но catalog не пересинхронизирован | UI не даст выбрать объект или logical control покажет отсутствие | Sync Zabbix catalog и metadata |
| Rules сохранены в браузере, но не опубликованы туда, откуда читает микросервис | Панель покажет разные версии, converter продолжит старые правила | Проверять версии в Панели и нажимать reload после публикации |
| Rule требует новый webhook field, но webhook не обновлен | Converter не получит значение, mapping не сработает | После изменения rules анализировать и загружать webhooks |
| Изменили связанную карточку или связь без изменения исходной КЕ | Прямое событие КЕ не приходит | По умолчанию измените исходную КЕ. Для автоматического пересчёта подготовьте топики и ACL Kafka, разрешите связанный класс, в «Общее» включите пересчёт и примените «Webhook зависимостей». Для разрыва без webhook дождитесь сверки или синхронизируйте индекс. См. [инструкцию](PROJECT_DOCUMENTATION.md#пересчёт-по-связанным-карточкам). |
| Domain возвращает несколько связанных объектов, а rule пытается писать в скалярное поле Zabbix | UI должен запретить такой mapping; ручной JSON может дать неоднозначный результат | Использовать множественные структуры Zabbix или отдельные hostProfiles |
| Включен dynamic host group без контроля значений leaf | В Zabbix появится много групп | Сначала оценить значения, нормализовать lookup, ограничить regex |
| `zabbixbindings2cmdbuild` остановлен или нет прав | Host создастся, но `zabbix_main_hostid`/binding не запишутся; update пойдет через fallback | Проверять health 5083, logs и права CMDBuild |
| Переименован `hostProfile` | Вычисляемое имя дополнительного Zabbix host изменится; старый host не удалится автоматически | Переименование делать как миграцию: правила, cleanup, проверка bindings |
| Старый узел без привязки и служебного тега | Система не может подтвердить принадлежность по имени | Сверить владельца и записать правильный Host ID в CMDBuild до включения `update` |
| Выбран superclass в правилах | UI должен заменить его ближайшим конкретным class или запретить выбор | Использовать только конкретные CMDBuild classes |
| Template conflict пропущен из-за устаревшей metadata | Runtime все равно заблокирует `host.create/update` | Sync metadata и исправить `templateConflictRules` |

## Операционный чеклист после изменения правил

1. Sync CMDBuild catalog, если менялась модель.
2. Sync Zabbix catalog и metadata, если менялись Zabbix объекты.
3. В `Управление правилами конвертации` проверить hostProfiles, assignments и dynamic targets.
4. В `Логический контроль правил конвертации` убрать критичные ошибки.
5. В `Настройка webhooks` построить план и применить изменения CMDBuild.
6. Сохранить rules JSON, проверить `rulesVersion`.
7. Опубликовать rules в согласованное место хранения.
8. Нажать `Перечитать правила конвертации`.
9. В Панели сверить версию на микросервисе и версию в UI.
10. Проверить Events: CMDBuild event -> Zabbix request -> Zabbix response -> binding event.
11. Для новых классов проверить, что `zabbix_main_hostid` или `ZabbixHostBinding` заполняются после успешного create/update.

### Операции CMDBuild: ручной пересчёт

1. Войдите как `admin`, загрузите каталог и откройте «Операции CMDBuild». Выберите класс с активным профилем и опубликованным маршрутом `update → host.update`. Webhook, индекс связей и включённый автоматический пересчёт не нужны.
2. По умолчанию отбираются только КЕ с пустым основным Host ID. Снимите флажок для обновления существующих узлов. Условия применяются дополнительно: например, статус равен `active` И `Office.IP` входит в `192.0.2.0/24`. Доступны группы И/ИЛИ/НЕ, lookup по коду, поля reference/domain, подстановка `${Code}`, regex и операции IPv4. Без условий и флажка выбирается весь класс.
3. Нажмите «Найти карточки». Поиск выполняется под учётной записью worker, а не оператора. При ошибке чтения проверьте доступ к классам, атрибутам, справочникам и связям: неполная выборка не запускается. Выберите КЕ на страницах или во всём результате. Выборка хранится 30 минут после завершения поиска. Изменение фильтра, источника или правил требует нового поиска.
4. Подтвердите запуск; выше `approvalThreshold` подтвердите дополнительно. Worker повторно читает выбранные КЕ, пропускает удалённые и переставшие соответствовать условиям. Обрабатываются все подходящие профили. Возможны создание узла и штатная запись привязки, но карточка не изменяется для генерации события. Массовое изменение lookup удалено.
5. В истории проверьте прогресс и результаты профилей. `editor` может читать историю и кэш. Пауза и отмена останавливают отправку оставшихся задач, уже отправленные не откатываются. Повтор затрагивает только ошибочные КЕ и проверяет заново все их профили.

**Подтверждение и восстановление.** UI передаёт `expectedRevision`: SHA-256 исходных байтов активного JSON. Worker проверяет ревизию при поиске, запуске и отправке. Конвертер сопоставляет `rulesRevision` с тем же снимком, по которому выполняет преобразование. Даже переформатирование файла меняет ревизию. При `manual_rules_changed` обновите правила в UI и выполните новый поиск. Неотправленная часть останавливается; запросы, уже принятые Zabbix, не откатываются.

При проверке пустого основного Host ID учитывается также явное поле `zabbixHostIdField` основного профиля. Недоступные поля условий и неполные связи не равны пустым значениям. При ошибке чтения проверьте каталог и права worker. Если повтор не состоялся, в деталях остаётся исходная ошибка с результатами профилей, а `retryReason` объясняет причину. После аварийного рестарта сохраняются паузы, неотправленные отменённые задачи освобождают КЕ, отправленные ожидают подтверждения. При общей нагрузке очереди получают доступ к отправке поочерёдно.

Перед обновлением завершите начатые ручные задания. Обновляйте конвертер, затем worker и UI. Старые ручные сообщения без ревизии не поддерживаются. Для групп из ID token в настройках авторизации обязателен scope `openid`. Настройки ENV неактивного провайдера не препятствуют переходу на другой способ входа.

Обновите конвертер до запуска новой версии worker и UI. Сохраните том SQLite: схема расширяется автоматически. При выключенной автоматике на время задания нужны Kafka Write для `CMDB_WEBHOOKS_TOPIC` и `DEPENDENCIES_DLQ_TOPIC`, Read для `DEPENDENCY_RESULTS_TOPIC` и `ZABBIX_RESPONSES_TOPIC`, доступ к группе `DEPENDENCIES_GROUP_ID` и метаданным топиков. BFF обращается к worker через API. Права на запись карточек для ручного запуска не нужны. Защитите том с выборками и журналом; срок хранения завершённых операций задаётся `retentionDays`.
