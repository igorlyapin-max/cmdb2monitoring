# Документация проекта cmdb2monitoring

Версия документации: `0.8.0`.
Дата актуализации: 2026-05-05.

## Обновление после проверки ASPM

Реестр замечаний и проверок: [ASPM, 17.12.2026](aa/security/aspm-2026-12-17.md).
Для локального запуска в Development задайте `Cmdbuild__Password` **отдельно** для процессов
`cmdbkafka2zabbix` и `zabbixbindings2cmdbuild` либо используйте их раздельные .NET User Secrets.
Из каталога проекта можно передать JSON вида объекта с ключом `Cmdbuild:Password` через stdin
команде `./scripts/dotnet user-secrets set --project src/cmdbkafka2zabbix` и аналогично для
`src/zabbixbindings2cmdbuild`. Не передавайте значение аргументом командной строки.
Переменная окружения приоритетнее. User Secrets хранятся вне Git без шифрования и предназначены
только для разработки. В production используйте штатные переменные или Indeed PAM.

В CI `./scripts/test-configs.sh` проверяет OpenAPI после установки devDependencies UI.
Для отдельного запуска: `node --test src/monitoring-ui-api/test/openapi.test.mjs`.
Проверки касаются схем ответов, ссылок между файлами, ограничений массивов и явно публичных операций.
Возврат к входу после повреждения Redis-сессии ожидаем; корректные записи формата v1 остаются читаемыми.

## Назначение

`cmdb2monitoring` - monorepo интеграции CMDBuild, Kafka и Zabbix.
Основной поток: CMDBuild webhook -> Kafka -> rules/T4 conversion -> Kafka -> Zabbix API -> Kafka response.
После успешного `host.create/update/delete` (кроме автоматического отключения) отдельный поток пишет в CMDBuild обратную связь `CMDBuild card/profile -> Zabbix hostid` для аудита и будущей точной идентификации.

Дополнительный компонент `monitoring-ui-api` предоставляет frontend/BFF для оператора:
- health dashboard микросервисов;
- онлайн-градусники очередей конвертации и применения в Zabbix по Kafka high watermark и state-файлам сервисов;
- загрузка, валидация и dry-run rules JSON;
- просмотр правил выбранного профиля с группировкой по CMDBuild, Zabbix или типам правил и отдельный раздел «Контроль правил»;
- режим `Управление правилами конвертации`: добавление, модификация и удаление rules в draft JSON, undo/redo, save-as без записи на backend;
- безопасное удаление отсутствующих элементов из rules с сохранением исправленного JSON через браузер;
- раздел `Настройка webhooks`: загрузка текущих CMDBuild webhooks, анализ rules, план create/update/delete и применение выбранных операций в CMDBuild для ролей `editor`/`admin`;
- просмотр последних сообщений Kafka topics на вкладке Events;
- синхронизация справочников Zabbix и CMDBuild;
- раздел `Метаданные Zabbix`: templates, item keys, LLD rule keys, inventory bindings и индекс конфликтов templates для редактора и логического контроля;
- подменю `Runtime-настройки` для endpoint/topic параметров;
- подменю `Настройка git` для параметров чтения файла правил с диска или из git working copy;
- подменю `Авторизация` для локального входа, MS AD и IdP;
- выбор русского или английского языка интерфейса на экране входа; меню, Help и базовые подсказки должны использовать выбранный язык;
- local login;
- внешний вход через MS AD (`LDAP/LDAPS`) или IdP provider `SAML2`/`OAuth2/OIDC` с общей таблицей соответствия групп ролям.

## Состав репозитория

| Путь | Назначение |
| --- | --- |
| `src/cmdbwebhooks2kafka` | Прием CMDBuild webhook и публикация normalized event в Kafka |
| `src/cmdbkafka2zabbix` | Чтение CMDB events, применение JSON/T4 rules и `hostProfiles[]`, публикация одного или нескольких Zabbix JSON-RPC requests |
| `src/zabbixrequests2api` | Чтение Zabbix requests, вызов Zabbix API, публикация responses |
| `src/zabbixbindings2cmdbuild` | Чтение Zabbix binding events и запись `zabbix_main_hostid`/`ZabbixHostBinding` в CMDBuild |
| `src/monitoring-ui-api` | Node.js frontend/BFF |
| `rules/cmdbuild-to-zabbix-host-create.json` | Пример правил конвертации настроенных CMDBuild events в Zabbix JSON-RPC |
| `rules/cmdbuild-to-zabbix-host-create.production-empty.json` | Чистый no-op starter правил для production: без demo-классов и без публикации до заполнения правил оператором |
| `rules/cmdbuild-to-zabbix-host-create.dev-empty.json` | Чистый no-op starter правил для dev: база как при инсталляции, но с dev topic и Zabbix API URL |
| `SYSTEM_ADMIN_GUIDE.md` / `SYSTEM_ADMIN_GUIDE.en.md` | Инструкция администратора: runtime, CMDBuild/Zabbix подготовка, webhooks, bindings и операционные риски |
| `RULE_DEVELOPER_GUIDE.md` / `RULE_DEVELOPER_GUIDE.en.md` | Инструкция разработчика правил: host profiles, leaf paths, dynamic targets, suppression, update и webhook checks |
| `DEPLOYMENT_LOCAL_REGISTRY.md` / `DEPLOYMENT_LOCAL_REGISTRY.en.md` | Инструкция сборки Docker images микросервисов/UI и публикации в локальный registry |
| `deploy/dockerfiles/` | Dockerfile для `cmdbwebhooks2kafka`, `cmdbkafka2zabbix`, `zabbixrequests2api`, `zabbixbindings2cmdbuild`, `monitoring-ui-api` |
| `aa/` | Архитектурные артефакты, диаграммы, OpenAPI/AsyncAPI, карты |
| `tests/configvalidation` | Проверки конфигураций и обязательных артефактов |
| `scripts/test-configs.sh` | Быстрый общий валидатор конфигов |
| `scripts/build-local-registry-images.sh` | Сборка и push всех Docker images в локальный registry |

## Dev endpoints

| Компонент | URL |
| --- | --- |
| `cmdbwebhooks2kafka` | `http://localhost:5080`, bind `http://0.0.0.0:5080` |
| `cmdbkafka2zabbix` | `http://localhost:5081` |
| `zabbixrequests2api` | `http://localhost:5082` |
| `zabbixbindings2cmdbuild` | `http://localhost:5083` |
| `monitoring-ui-api` | `http://localhost:5090` |
| CMDBuild | `http://localhost:8090/cmdbuild` |
| Zabbix UI/API | `http://localhost:8081`, `http://localhost:8081/api_jsonrpc.php` |
| Kafka host access | `localhost:9092` |
| Kafka docker network access | `kafka:29092` |

Текущий production Compose не включает CMDBuild в свою сеть. После запуска Compose администратор задает в `Runtime-настройках` `CMDBuild webhook URL=https://<reachable-fqdn>/webhooks/cmdbuild`: это URL receiver, достижимый из сети CMDBuild. Пустое значение не мешает старту BFF, но блокирует формирование, экспорт и применение webhook plan. `localhost`, loopback и unspecified host не являются production target URL; credentials, query parameters и fragment в URL запрещены. Для локального запуска receiver слушает `0.0.0.0:5080`, а URL выбирается из сети CMDBuild. Compose DNS `http://cmdbwebhooks2kafka:8080/webhooks/cmdbuild` допустим только в отдельном deployment overlay с явно объявленной общей сетью и CMDBuild. После изменения URL UI предлагает загрузить managed webhook и пересобрать plan; применение в CMDBuild остается отдельной командой.

## Transport Security

Все HTTP actor-ы поддерживают конфигурируемый transport mode:

- `Transport:Mode=Http|Https`;
- `Transport:Certificate:Path`, `Transport:Certificate:KeyPath`, `Transport:Certificate:Password` для HTTPS;
- production-запуск с `Http` требует явного `Transport:AllowPlainHttp=true`.

Kafka clients поддерживают `Plaintext`, `Ssl`, `SaslPlaintext`, `SaslSsl`. Для TLS/SASL доступны поля `SslCaLocation`, `SslCertificateLocation`, `SslKeyLocation`, `SslKeyPassword`, `SslEndpointIdentificationAlgorithm` в Kafka-секциях сервисов; production-запуск с `Plaintext`/`SaslPlaintext` требует явного `AllowPlaintextKafka=true`.

Для `monitoring-ui-api` внешние CMDBuild, Zabbix, IdP SAML metadata/OAuth2 и активный PAM/AAPM endpoint в production используют только `https://`. `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS` задает точный allowlist hostname для этих направлений; `http://`, встроенные в URL credentials, неразрешенный hostname и отключение проверки TLS отклоняются. В development допускается локальная HTTP topology.

Для ASP.NET actor-ов `AllowedHosts="*"` в production блокируется, если не задан явный override `HostSecurity:AllowWildcardAllowedHosts=true`.

Все HTTP actor-ы публикуют:
- `/health` - liveness;
- `/ready` - readiness после успешной runtime-конфигурации; у Kafka worker-ов дополнительно проверяется доступность state volume на запись, у `monitoring-ui-api` - runtime/cache/state paths и Redis session store, если он включен;
- `/metrics` - Prometheus text format с базовыми счетчиками обработки.

`monitoring-ui-api` хранит session id в cookie `SameSite=Strict`; при HTTPS/Production добавляется `Secure`. Для HA можно включить `Auth:SessionStore:Mode=Redis`; sensitive session payload шифруется ключом `Auth:SessionEncryptionKey`/`MONITORING_UI_SESSION_ENCRYPTION_KEY`. В production Redis задается только через `MONITORING_UI_REDIS_URL=rediss://...` с проверкой TLS-сертификата. Внешние destination URL CMDBuild, Zabbix, IdP SAML metadata/OAuth2 и активного PAM принадлежат deployment-конфигурации: `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS` содержит точный список допустимых hostname, а session credentials не могут их переопределять.

## Production Docker Compose

Production Compose contract хранится в `deploy/compose.production.yml`, пример переменных - в `deploy/production.env.example`. Контур рассчитан на TLS termination/reverse proxy перед контейнерами: внутри Docker network сервисы слушают HTTP с явным `Transport__AllowPlainHttp=true`. Для BFF CMDBuild/Zabbix/IdP/PAM внешние endpoints должны быть HTTPS и состоять в `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS`; Kafka использует TLS/SASL, кроме явного development override.

Compose закрепляет:
- Docker healthcheck через `/ready`, а не только `/health`;
- `Worker__ReplicaMode=SingleActive`, `Worker__ExpectedReplicas=1` и persisted `/app/state` volumes для Kafka worker-ов;
- persisted `/app/state` и `/app/data` для `monitoring-ui-api`;
- structured JSON logs в stdout/stderr и Kafka log topics; Docker logging driver выбирается платформой, а syslog подключается отдельным overlay;
- обязательные production env/secret inputs для webhook token, rules reload token, Kafka, CMDBuild, Zabbix и audit storage.

Перед запуском `monitoring-ui-api` сервис `monitoring-ui-storage-init` подготавливает shared volume `/app/data` и persistent `/app/state` для non-root runtime UID/GID `10001:10001`. Он завершается до запуска BFF; при ошибке `chown` BFF намеренно не стартует. Это устраняет `EACCES` при записи catalog cache и `state/ui-settings.json`. Для bind mount оператор должен разрешить изменение владельца UID/GID `10001:10001`; на filesystem с root squash это является deployment blocker, а не причиной запускать BFF от root. Диагностика: `docker compose -f deploy/compose.production.yml logs monitoring-ui-storage-init`, затем `GET /ready` у BFF должен показать writable checks для catalog cache и UI settings. При подключении `deploy/compose.logging-syslog.yml` stderr init-сервиса направляется в тот же syslog sink, что и runtime сервисы.

При запросе CMDBuild или Zabbix credentials BFF показывает deployment-configured endpoint справочно. Пользователь вводит только login/password; endpoint в browser request не передается и не может сменить deployment topology.

Для CMDBuild BFF использует только Basic login/password из текущей server-side session. Перед сохранением credentials он проверяет REST v4 `GET /classes`: `401` означает неверные или отозванные credentials и снова открывает ввод login/password; `403` означает, что credentials приняты, но учётной записи не выдано необходимое REST permission. Для синхронизации catalog необходим как минимум read-доступ к `/classes` и к атрибутам доступных классов.

Синхронизация `CMDBuild Catalog` запускается как одна фоновая job: `POST /api/cmdbuild/catalog/sync` возвращает `202`, UI опрашивает `GET /api/cmdbuild/catalog/sync/status` и читает cache только после `succeeded`. Настройка Runtime `Таймаут синхронизации CMDBuild catalog, сек.` сохраняется в `state/ui-settings.json`, действует на следующую job, по умолчанию равна `300` и ограничена диапазоном `60..1800`. Это общий deadline операции; timeout одного REST-запроса CMDBuild остается `10` секунд. При timeout или рестарте BFF частичный catalog не публикуется, credentials не сохраняются в status. Status job хранится только в процессе BFF: после рестарта он возвращается в `idle`, синхронизацию необходимо запустить повторно.

Если UI опубликован через reverse proxy на том же hostname, route `/api/cmdbuild/catalog/sync` должен идти в `monitoring-ui-api`, сохранять исходный `/api/...` path и иметь timeout не менее `300` секунд. Для Nginx на Docker host используйте `proxy_pass http://127.0.0.1:5090;`; для Nginx в той же Docker network используйте `proxy_pass http://monitoring-ui-api:5090;`:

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

UI API ожидает JSON. HTML от gateway/SSO/WAF показывается как HTTP status и `Content-Type`, без попытки разобрать HTML как JSON. `504` примерно через 60 секунд означает timeout proxy, а не ошибку CMDBuild login/password.

Статическая проверка production runtime:

```bash
./scripts/validate-production-runtime.sh
node scripts/validate-dependencies-runtime.mjs
```

## Совместимость

Подтвержденная матрица dev-окружения на 2026-05-02:

| Компонент | Версия | Примечание |
| --- | --- | --- |
| CMDBuild | `4.2.x` | Целевой стенд заказчика и продуктовый контракт; используется REST API v4 и webhook JSON |
| Zabbix | `7.0.25` | `apiinfo.version=7.0.25`; контейнеры `zabbix-*-pgsql:alpine-7.0-latest` фактически собраны как `7.0.25` |
| Kafka | `3.9.2` | Образ `apache/kafka:3.9.2`, dev KRaft/PLAINTEXT |
| CMDBuild DB | PostgreSQL `17.9`, PostGIS `3.5.x` | Наши сервисы напрямую к этой БД не подключаются |
| Zabbix DB | PostgreSQL `16.13` | Наши сервисы напрямую к этой БД не подключаются |
| Audit storage | PostgreSQL `16/17`, SQLite `3.x` | PostgreSQL - целевое хранилище для средних и крупных инсталляций; SQLite допустим для разработки и небольших инсталляций через тот же контракт хранения |
| .NET | SDK `10.0.203`, target `net10.0` | Используется wrapper `scripts/dotnet` |
| Node.js | `>=22` | Требуется для `monitoring-ui-api` |

Поддерживаемым считается не имя Docker tag, а сохранение контрактов:
- CMDBuild webhook body остается плоским JSON, а catalog/reference/lookup/domain чтение доступно через REST v4;
- Zabbix предоставляет JSON-RPC `/api_jsonrpc.php` с методами и payload structures, которые используют rules/T4;
- Kafka topics созданы внешней инфраструктурой, а broker доступен по настроенному protocol/security.

Ожидаемо совместимые версии: CMDBuild `4.2.x` с REST v4, Zabbix `7.0.x LTS` и более новые 7.x версии, сохраняющие `template.get` subselects `selectTemplateGroups`, `selectItems`, `selectDiscoveryRules`, Kafka `3.x`. Все остальные major/minor переходы требуют отдельного smoke: health, catalog sync, rules dry-run и create/update/delete цепочка.

## Kafka topics

| Dev topic | Base/prod topic | Producer | Consumer |
| --- | --- | --- | --- |
| `cmdbuild.webhooks.dev` | `cmdbuild.webhooks` | `cmdbwebhooks2kafka` | `cmdbkafka2zabbix` |
| `zabbix.host.requests.dev` | `zabbix.host.requests` | `cmdbkafka2zabbix` | `zabbixrequests2api` |
| `zabbix.host.responses.dev` | `zabbix.host.responses` | `zabbixrequests2api` | будущий status/UI consumer |
| `zabbix.host.bindings.dev` | `zabbix.host.bindings` | `zabbixrequests2api` | `zabbixbindings2cmdbuild` |
| `cmdbwebhooks2kafka.logs.dev` | `cmdbwebhooks2kafka.logs` | `cmdbwebhooks2kafka` | будущий ELK shipper |
| `cmdbkafka2zabbix.logs.dev` | `cmdbkafka2zabbix.logs` | `cmdbkafka2zabbix` | будущий ELK shipper |
| `zabbixrequests2api.logs.dev` | `zabbixrequests2api.logs` | `zabbixrequests2api` | будущий ELK shipper |
| `zabbixbindings2cmdbuild.logs.dev` | `zabbixbindings2cmdbuild.logs` | `zabbixbindings2cmdbuild` | будущий ELK shipper |
| `monitoring-ui-api.logs.dev` | `monitoring-ui-api.logs` | `monitoring-ui-api` | будущий ELK shipper |

Topics создаются внешней инфраструктурой. Код сервисов не создает topics при старте.

## Конфигурация: общие правила

Base config не должен содержать production secrets.
Dev config может содержать локальные значения для стенда.
Production secrets задаются через env, secret storage или local config, исключенный из git.
Indeed PAM/AAPM не является обязательным: для deployment без PAM используйте Secrets:Provider=None, пустые PAM*/SASLPASSWORDSECRET, реальные значения из защищенного deployment-layer source и не используйте secret:// или aapm:// ссылки.
Дополнительно поддержан provider корпоративного хранилища `IndeedPamAapm`: чувствительное строковое поле может содержать `secret://id` или `aapm://id`, а фактическое значение запрашивается из `Secrets:References`/`Secrets:IndeedPamAapm` при старте сервиса и подставляется только в память процесса. Bootstrap-секрет `Secrets:IndeedPamAapm:ApplicationToken`, `ApplicationTokenFile` или `ApplicationUsername`/`ApplicationPassword` передается deployment-слоем через Docker/Kubernetes secret, защищенный mount или env aliases `PAMURL`/`PAMUSERNAME`/`PAMPASSWORD`. Для Kafka SASL поддержан совместимый формат `SASLUSERNAME`/`SASLPASSWORD`/`SASLPASSWORDSECRET`; `SASLPASSWORDSECRET=AAA.LOCAL\PROD.contractorProfiles` разбирается как `AccountPath=AAA.LOCAL\PROD`, `AccountName=contractorProfiles`.

.NET-сервисы используют env override с `__`, например:

```bash
Kafka__Input__BootstrapServers=kafka01:9093,kafka02:9093
Zabbix__AuthMode=Token
Zabbix__ApiToken=<secret>
```

Node.js `monitoring-ui-api` использует `config/appsettings*.json` и поддержанные env vars, перечисленные ниже.

## cmdbwebhooks2kafka

Файлы:
- `src/cmdbwebhooks2kafka/appsettings.json`;
- `src/cmdbwebhooks2kafka/appsettings.Development.json`.

Что вносить:

| Секция | Что задавать |
| --- | --- |
| `Service` | Имя сервиса и health route |
| `CmdbWebhook:Route` | URL приема webhook, сейчас `/webhooks/cmdbuild` |
| `CmdbWebhook:AuthorizationMode`, `CmdbWebhook:BearerToken` | Проверка входящего `Authorization: Bearer ...`; в production token задавать через env/secret storage, например `CmdbWebhook__BearerToken` |
| `CmdbWebhook:*Fields` | Поля, по которым сервис ищет event type, class и id в webhook body |
| `Kafka` | Bootstrap servers, output topic, client id, auth/security |
| `ElkLogging` | Kafka log sink или будущий ELK endpoint |
| `Secrets` | `None` или `IndeedPamAapm`; mapping `secret://id` на Indeed PAM/AAPM account path/name |

`monitoring-ui-api` создает ETL webhooks только с URL из сохраненных `Runtime-настроек` (`Cmdbuild:Webhooks:TargetUrl` в `state/ui-settings.json`). Пустой URL fail-closed блокирует создание plan, экспорт и apply. При применении BFF сверяет URL каждой create/update операции с сохраненным runtime-значением, поэтому браузер не может подменить target. В Production значение должно быть reachable HTTP(S) FQDN/reverse proxy URL и не может использовать loopback, unspecified host, credentials, query parameters или fragment.

Для локального Docker Kafka внутри сети использовать:

```bash
Kafka__BootstrapServers=kafka:29092
```

Dev launch profile сервиса использует:

```text
http://0.0.0.0:5080
```

Это нужно, чтобы CMDBuild в Docker мог обратиться к webhook через host IP и порт `5080`.

## cmdbkafka2zabbix

Файлы:
- `src/cmdbkafka2zabbix/appsettings.json`;
- `src/cmdbkafka2zabbix/appsettings.Development.json`.

Что вносить:

| Секция | Что задавать |
| --- | --- |
| `Service` | Имя сервиса, health route, rules reload route и Bearer token |
| `Kafka:Input` | Topic `cmdbuild.webhooks.*`, group id, consumer auth/security |
| `Kafka:Output` | Topic `zabbix.host.requests.*`, producer auth/security, `ProfileHeaderName` |
| `DeadLetter` | DLQ topic `cmdbuild.webhooks.dlq.*` для malformed webhook events и необрабатываемых входных сообщений |
| `ConversionRules` | `ReadFromGit`, repository URL/path, rules file path, git pull behavior, reload behavior, template engine |
| `Cmdbuild` | CMDBuild REST base URL, lookup/reference/domain resolver limits, `LookupCacheTtlSeconds`, HTTP `Resilience`, `HostBindingLookupEnabled`, `MainHostIdAttributeName`, `BindingClassName`, `BindingLookupLimit` |
| `ProcessingState` | State-файл последнего обработанного объекта |
| `Worker` | `ReplicaMode=SingleActive`, ожидаемое число replicas, явный override для нескольких active workers и `ShutdownTimeoutSeconds` для graceful stop |
| `ElkLogging` | Kafka log topic или будущий ELK |
| `Secrets` | `None` или `IndeedPamAapm`; mapping `secret://id` на сервисные секреты CMDBuild/Kafka/reload-token |

Rules-файл отвечает за:
- `schemaVersion` совместимости формата и `rulesVersion` визуальной редакции конкретного набора правил;
- `create/update/delete` routing;
- regex validation;
- lookup/reference/domain path conversion: `source.fields[].cmdbPath` хранит путь CMDBuild, а `resolve` задает, нужно ли поднять leaf через REST;
- выбор host profiles, host groups/templates/interfaces/tags;
- динамическое расширение только для `tags` и `hostGroups`: rule с `targetMode=dynamicFromLeaf` читает выбранный CMDBuild leaf через `valueField`; для tags формируется `tags[]`, для host groups формируется `groups[]` с name/createIfMissing до этапа Zabbix writer, а после resolve/create текущий host payload получает те же группы уже как `groupid`;
- выбор proxy, proxy group, профилей Zabbix interfaces[], host status, TLS/PSK, host macros, inventory fields, maintenances и value maps;
- `monitoringSuppressionRules` для случаев, когда по атрибутам CMDBuild-карточки объект не должен ставиться на мониторинг;
- T4 templates для JSON-RPC;
- fallback `host.get -> host.update`, если Zabbix hostid не найден во входном событии или в CMDBuild binding-данных;
- при первом подходящем `update` без привязки возможен `host.get -> host.create` для основного и дополнительных профилей, в том числе с конструктором имени.

Идентификация Zabbix host при `update/delete`:

- приоритет 1: `hostProfiles[].zabbixHostIdField`, если указан. Общий `zabbix_hostid` из webhook или `source.fields.zabbixHostId` применим только для основного профиля;
- приоритет 2: сохраненная обратная связь в CMDBuild. Для основного профиля `cmdbkafka2zabbix` читает исходную карточку и берет `Cmdbuild:MainHostIdAttributeName`, default `zabbix_main_hostid`. Для дополнительного профиля читает `Cmdbuild:BindingClassName`, default `ZabbixHostBinding`, и точечно ищет активную карточку по `OwnerClass + OwnerCardId + HostProfile`, без полного чтения binding-класса;
- приоритет 3: `host.get` по точному значению служебного тега `cmdb2monitoring.identity`. Имя и общий тег `source=cmdbuild` не доказывают принадлежность узла;
- перед отключением или удалением сервис `zabbixrequests2api` проверяет единственное точное совпадение тега принадлежности и сверяет известный `hostid`;
- при смене IP основного interface host находится по ID или служебному тегу, затем новый IP применяется как изменение interface. Для первого interface при отсутствии точного совпадения используется первый существующий `interfaceid`, поэтому смена основного IP обновляет существующий Zabbix host. Для дополнительных interfaces надежность зависит от правил профиля и совпадения type/port/address;
- если ID указан, но Zabbix не вернул этот узел, результат `host_binding_not_found`: проверьте права и привязку вручную. Поиск замены и создание запрещены. Ошибка чтения привязки в CMDBuild останавливает обработку профиля (`host_binding_lookup_failed`), а не означает пустой ID;
- при пустом ID единственное точное совпадение тега позволяет обновить узел и восстановить привязку. Если совпадений нет, выбран шаблон мониторинга, имена корректны и свободны и параметры создания прошли проверку, writer создаёт узел. При неоднозначности, конфликте или ошибке поиска запись не выполняется;
- при отключённом переименовании обратная связь содержит фактическое имя Zabbix. Файлы состояния сервисов не заменяют привязки.

**Развертывание и восстановление привязок**

1. Задайте в окружении production `CMDBUILD_SOURCE_ID` (`ConversionRules:SourceId`), например `inventory-prod-01`. Значение уникально для каждого источника, одинаково для его реплик, не зависит от URL. До обновления остановите поступление событий и дождитесь обработки очереди запросов старой версии. Старые сообщения без identity не подходят для создания и восстановления. Обновите writer, конвертер и BFF согласованно.

   Перед обновлением проверьте профили и активные маршруты. Старое поле `hostProfiles[].createOnUpdateWhenMissing` игнорируется даже при `false` и удаляется при следующем сохранении через UI. Первый подходящий `update`, включая пересчёт по связанным объектам, теперь может создать узел. Само обновление версии не запускает массовую постановку на мониторинг.
2. Конвертер передаёт в Kafka `cmdb2monitoring.identity`: `v1:` и SHA-256 в нижнем hex от UTF-8 JSON-массива строк [SourceId, класс, ID карточки, профиль] в сериализации System.Text.Json. Writer добавляет одноимённый тег при создании и сохраняет при обновлении. Не задавайте его через правила. Изменение идентификатора источника или имени профиля требует отдельной сверки привязок.
3. При повторном create одного узла с точным тегом writer повторно публикует привязку без повторного создания. При расхождении тега, нескольких совпадениях или занятом чужом имени изменение отклоняется. Не удаляйте узел и не очищайте Kafka для обхода ошибки.
4. Для старого узла без тега и ID вручную сопоставьте источник, класс, карточку, профиль и фактический hostid в Zabbix. После подтверждения заполните `zabbix_main_hostid` либо активную запись `ZabbixHostBinding` по ключу выше. Если служебный тег уже есть и расходится, сначала разберите расхождение. Повторите событие и проверьте результат и запись связи в CMDBuild.

Rules reload:
- Kafka readiness проверяет metadata входного topic отдельной probe: `KAFKA_READINESS_PROBE_INTERVAL_MS` и `KAFKA_READINESS_PROBE_TIMEOUT_MS` задают интервал и timeout. Успешный пустой poll не доказывает доступность broker. Ошибка обработки останавливает consumer без чтения следующего offset; Kafka commit выполняется до записи локального state. Повторная доставка и повторная публикация возможны, exactly-once не гарантируется.
- Converter сравнивает SHA-256 байтов rules, а не только timestamp; нестабильное содержимое при повторных чтениях не подтверждается. Kafka readiness деградирует после трёх последовательных нефатальных ошибок consume и восстанавливается после успешного poll при сохранённом назначении partition.
- Перед публикацией UI проверяет draft на сервере: блокирующие ошибки не разрешают продолжить и не изменяют active JSON, неблокирующие предупреждения требуют подтверждения. Экспорт в файл не применяет rules. При обновлении страницы браузер предупреждает о несохранённом draft; после подтверждённого обновления draft не восстанавливается.
- Production starter не содержит активных профилей и не публикует события. При создании профиля UI предлагает явно включить маршруты `create` и `update`; отмена сохраняет draft без изменений. `delete` остаётся без изменений. Проверка выполняется до записи active rules; существующие customer files при развёртывании не заменяются автоматически.
- Перед записью BFF отправляет точные байты кандидата на `POST /admin/rules-validate` по origin `RulesReloadUrl` (Compose `:8080`, dev `:5081`) с тем же Bearer-токеном. Конвертер проверяет JSON и схему без записи, изменения кэша и запуска T4. При отказе (422), недоступности, несовпадении SHA-256 или изменении ревизии запись отменяется, черновик остаётся. После записи проверяйте отдельно результат reload и совпадение SHA-256 на панели.
- `POST /admin/reload-rules` в `cmdbkafka2zabbix` перечитывает conversion rules через `IConversionRulesProvider`;
- `GET /admin/rules-status` возвращает текущие `name`, `schemaVersion`, `rulesVersion`, `contentSha256`, location и git/version текущего provider без reload; `contentSha256` вычисляется по байтам JSON, которые converter фактически загрузил. Перед ответом provider подтверждает, что active artifact по-прежнему можно открыть на чтение, даже если JSON уже находится в cache. Если не задан ни `RulesStatusToken`, ни `RulesReloadToken`, endpoint отвечает `503`, а не раскрывает status без bearer token. При невозможности прочитать artifact endpoint также возвращает `503 ProblemDetails` с безопасным `code`: `rules_file_missing`, `rules_file_unreadable`, `rules_invalid`, `rules_path_invalid` или `rules_status_failed`;
- endpoint не содержит Git-логики: текущий provider делает `git pull --ff-only` только если включены `ConversionRules:ReadFromGit=true` и `ConversionRules:PullOnReload=true`;
- авторизация endpoint выполняется через `Authorization: Bearer <Service:RulesReloadToken>`;
- `monitoring-ui-api` вызывает этот endpoint из dashboard-карточки `cmdbkafka2zabbix` кнопкой `Перечитать правила конвертации` для ролей `editor` и `admin`; success показывается только если converter подтвердил тот же SHA-256, иначе retry остается доступен и UI показывает причину;
- dashboard всех ролей получает только allowlisted status: имя, версии, SHA-256, путь rules-файла и allowlisted code ошибки artifact. Карточка converter использует `GET /ready`, поэтому показывает `FAIL`, если consumer Kafka не назначен, status недоступен или SHA-256 отличается, даже когда `rulesVersion` совпадает. HTTP-ответ не раскрывает внутреннее исключение; `cmdbkafka2zabbix` пишет структурированную запись с code, стадией, `exception type`, configured/resolved path и `ReadFromGit` в stdout и настроенный внешний log sink;
- `GET /admin/rules-status` также показывает источник rules, git repository/path, runtime git flags, template engine/name и trusted artifact settings;
- при смене места хранения правил нужно заменить/настроить provider, не меняя HTTP-контракт кнопки и BFF.

Публикация active rules выполняется через `POST /api/rules/publish`: UI передает draft и revision, полученный из `GET /api/rules/current`. При изменении active файла другим редактором backend возвращает `409 rules_revision_conflict` без записи; локальный draft сохраняется для ручного объединения. Публикация атомарно заменяет только active JSON, вызывает reload и сверяет SHA-256 с converter. При расхождении файл сохранен, но результат отмечается как `applied=false`; повторный reload не может сообщить успех без совпадения hashes. `Настройка git` по-прежнему записывает только local git working copy и не выполняет commit/push.
В `Настройка git` UI отображаются `RulesFilePath`, галка `Использовать git как источник данных конвертации`, `RepositoryPath` локальной working copy и `Git repository URL` с примером URL. Для нашей dev/test системы режим по умолчанию - читать с диска, файл `rules/cmdbuild-to-zabbix-host-create.json`. При включении чтения из git внутри repository ожидается файл правил по тому же пути или по пути, явно указанному в `RulesFilePath`; рядом с ним UI может записать согласованный webhook artifact `*.webhooks.json`. Этот artifact строится из текущих rules и CMDBuild catalog/current webhooks, но все token/password/secret/API key/Authorization значения заменяются на `XXXXX`. Эти поля управляют настройками UI/BFF для чтения локального файла правил и проверки `schemaVersion`/`rulesVersion`; приложение не выполняет commit/push. Для converter-сервиса аналогичный переключатель находится в `src/cmdbkafka2zabbix/appsettings*.json` в секции `ConversionRules`; именно эта секция определяет, будет ли микросервис читать локальный файл как есть или перед reload/startup выполнять git pull из уже подготовленной working copy.
`rulesVersion` должен включать дату и время изменения в человекочитаемом виде, например `2026.05.08-142503-serveri-webhook-fix`, чтобы в Панели и git diff было видно не только назначение редакции, но и момент выпуска файла. UI при `Save file as` и `Сохранить в git` формирует новый `rulesVersion`: обновляет префикс времени до секунд и сохраняет смысловой suffix старой версии, например `test15-profile-ip-leaf-fix`.

В `Runtime-настройки` также есть две независимые галки для редактора правил: `Разрешить динамическое расширение Zabbix Tags из CMDBuild leaf` и `Разрешить динамическое создание Zabbix Host groups из CMDBuild leaf`. При выключенной галке редактор требует выбрать существующий Zabbix target. При включенной галке для соответствующей conversion structure появляется явный target `Создавать/расширять из выбранного CMDBuild leaf`; сохраненный rule содержит `targetMode=dynamicFromLeaf`, `valueField` и `createIfMissing`. В форме add/modify для таких targets, а также для scalar payload objects вроде tag value, host macro value и inventory field value, доступен блок `Строка payload`: пустая строка означает прямое значение выбранного leaf, а непустая сохраняется как `nameTemplate` или `valueTemplate`. Шаблон может собираться из любых доступных leaf-полей текущего класса через `Model.Source("field")` и `Model.Regex("field", "pattern")`/`Model.Regex("field", "pattern", "replacement")`; поля, пришедшие через reference/domain/lookup, сохраняют обычный `source.fields[].cmdbPath` и разрешаются converter перед рендерингом шаблона. Этот режим намеренно не распространяется на templates и interfaces. Для host groups это означает не только создание/поиск справочника: при первом появлении leaf-значения writer создает отсутствующую group, подставляет полученный `groupid` в тот же `host.create`/`host.update` payload и тем самым сразу привязывает текущий host к этой group. Динамическое расширение нужно включать только после анализа разнообразия leaf-значений: неконтролируемые изменения атрибутов CMDBuild, по которым выполняется mapping, дадут такой же объем динамических изменений в Zabbix.

Раздел `Метаданные Zabbix` доступен ролям `editor` и `admin`. Он строится из Zabbix catalog sync и хранит templates с `itemKeys`, `discoveryRuleKeys`, `inventoryLinks`, linked parent templates, существующие host templates, версию Zabbix и индекс конфликтов templates. Конфликтом считается совпадающий item key, LLD rule key или `inventory_link` у двух и более templates. `Управление правилами конвертации` использует эти данные до сохранения rule и подсвечивает конфликтующий template target красным. `Логический контроль правил конвертации` показывает существующие rules, итоговый template set которых остается несовместимым после применения `templateConflictRules`. Runtime-проверка в `zabbixrequests2api` остается обязательной и блокирует отправку `host.create/update`, если UI/catalog устарел или rules изменили вне интерфейса.

При наличии блока `inventory` в Zabbix payload `inventory_mode` должен быть `0` или другим разрешенным режимом inventory. Значение `-1` отключает inventory и несовместимо с передачей inventory fields.

`ProcessingState` читается при старте. После назначения Kafka partition сервис стартует чтение с `lastInputOffset + 1`, чтобы после рестарта не переобрабатывать уже обработанные сообщения.

Каждому принятому webhook присваивается `correlationId`. Он передается через Kafka header `correlationId`, добавляется в `cmdb2monitoring.correlationId` внутри Zabbix request payload и затем попадает в response/binding события. Некорректный JSON в `cmdbuild.webhooks.*` публикуется в `cmdbuild.webhooks.dlq.*` с исходным payload, input topic/partition/offset, error code/message, `rulesVersion` и `correlationId`; после DLQ запись считается осознанно обработанной и offset коммитится.

Webhook payload остается плоским. Для reference-полей CMDBuild webhook передает только numeric id первого reference attribute, например `АтрибутReference: 12345`; полный путь хранится в rules как `cmdbPath`, например `Класс.АтрибутReference.АтрибутLeaf`. `cmdbkafka2zabbix` по этому пути итеративно читает карточки CMDBuild REST и подставляет leaf-значение перед применением regex/T4. Для lookup leaf применяется тот же механизм, но результатом по умолчанию становится lookup `code`.

Для CMDBuild domains, включая N:N связи без attribute в карточке, используется специальный сегмент `Класс.{domain:СвязанныйКласс}.АтрибутLeaf`: `Класс` - имя класса текущей карточки, `domain` - ключевое слово, `СвязанныйКласс` - класс второго конца связи, `АтрибутLeaf` - leaf attribute связанной карточки. UI catalog sync читает не только `/domains`, но и detailed `/domains/{domain}`, потому что список domains в CMDBuild может не содержать `source`/`destination`, без которых редактор не может предложить N:N domain path. Converter читает `/classes/{class}/cards/{id}/relations`, проверяет принадлежность связи текущему классу и классу второго конца, затем поднимает leaf тем же reference/lookup resolver. Если найдено несколько связанных карточек, по умолчанию значения склеиваются через `resolve.collectionSeparator` (`; `); для скалярного Zabbix target в UI такие fields не предлагаются, кроме явно настроенного `resolve.collectionMode=first`.
Если domain path не смог поднять leaf, converter не должен использовать id текущей карточки как значение leaf: такое поле считается отсутствующим, чтобы dynamic host group/tag не создавались из технического id. Relations не кэшируются между событиями, потому что связи могут появиться или измениться уже после `card_create_after`, а последующий `card_update_after` должен читать актуальный набор связей.
Runtime cache карточек CMDBuild и domain/reference relations действует только внутри одного события resolver. Поэтому при модификации исходной карточки и поступлении `card_update_after` converter заново читает leaf-значения по reference и domain путям. CMDBuild lookup values дополнительно имеют сервисный TTL-кэш `Cmdbuild:LookupCacheTtlSeconds` (default `300`, `0` отключает), потому что справочники меняются редко, а повторное чтение lookup type на каждом объекте заметно увеличивает задержку. Это позволяет обновить Zabbix по изменившимся связанным значениям, если событие update пришло именно по исходной карточке; изменение самого справочника CMDBuild может потребовать дождаться TTL или перезапустить сервис. По умолчанию одна только модификация связанной карточки или domain-связи без webhook/event исходной карточки не запускает пересчет мониторинга.

### Пересчёт по связанным карточкам

#### Обновление и сверка результатов

KafkaJS требует адреса bootstrap в виде DNS-имя:порт или IPv4:порт. При первом назначении worker фиксирует конец новых партиций без истории, при повторном использует сохранённые позиции. Включайте подписки после готовности consumer. Для worker нужны чтение и описание используемых топиков и собственной группы. Права на создание топиков не нужны.

Позицию `zabbixrequests2api` определяет Kafka, локальный state служит для диагностики. При ошибке отправки подтверждения процесс останавливается до следующего сообщения: устраните проблему доставки и проверьте перезапуск. Если Zabbix уже принял команду до сбоя, возможен повтор. В DLQ writer поле `originalPayload` содержит только признак маскирования, размер и SHA-256. Не отправляйте его как команду: для разбора используйте координаты входного сообщения и сверку фактического состояния узла.

Перед совместным обновлением ingress, конвертера, writer, worker и BFF приостановите поступление новых тестовых событий и дождитесь завершения отправленных заданий. Остановите worker штатно, сделайте согласованную резервную копию SQLite средствами SQLite или сохраните весь остановленный том вместе с WAL. Не очищайте consumer group, журнал, решения и очередь. Схема дополняется транзакционно. При откате восстановите согласованный снимок и комплект прежних версий, предварительно сверив уже применённые операции с Zabbix.

- Одно изменение связи объединяет прежних и новых владельцев. Порог подтверждения применяется к числу разных КЕ в связанной группе. Автоматическая сверка не обходит паузу и отмену; новая версия данных считается новым изменением. Пауза не отзывает уже опубликованный запрос. Прямые события КЕ независимы.
- `recalculationId` обозначает пересчёт, `attemptId` обозначает попытку конвертации. Writer возвращает оба UUID и `requestId` из заголовков Kafka. Для события пересчёта этот ID не является JSON-RPC id. Первая корректная сводка фиксирует список `requestIds`. Дубликаты и ответы чужой попытки не подтверждают применение. Для старого ответа без пары ID автоматическое подтверждение невозможно: проверьте журнал и фактическое состояние в Zabbix перед ручным повтором.
- Обработка выключена по умолчанию. При включении готовность требует успешного вступления consumer в группу и актуального индекса. После подключения ошибка записи в DLQ не останавливает исправные отправки: проверьте права записи, наличие темы и показатели `dependency_dlq_error`, `dependency_dlq_depth`. После восстановления очередь выгружается автоматически.
- Удаление webhook зависимостей разрешено администратору только по актуальному индексу (`ready`) и решению `rejected` или `unused`. Если подписка изменилась после анализа, обновите план. Уровень `Verbose` не выдаёт содержимое запросов, макросов или инвентаризации Zabbix.
- Имя профиля должно быть уникальным. Используйте каноническое `enabled`, поля класса профиля по обе стороны сравнения. Вложенный второй переход domain не поддерживается. Проверяйте затронутые правила перед обновлением.

#### Включение

Пример: класс «Сервер» читает IP из связанного адреса. Если разрешить класс адресов, изменение адреса запустит повторное чтение **всех** использующих его КЕ, включая КЕ других классов. Отдельных разрешений по профилям нет. Изменение обычной карточки «Сервер» продолжает обрабатываться напрямую.

1. Разверните все сервисы одной версии. `cmdbdependencies2kafka` входит в штатный Compose (одна реплика, Node.js ≥ 22.13 с `node:sqlite`). Задайте в защищённом `deploy/production.env` или через хранилище секретов обязательный отдельный `DEPENDENCIES_ADMIN_TOKEN` для BFF и worker. Браузер его не получает. Не используйте токены webhook и правил. При обновлении перенесите индивидуальные настройки из старого `dependencies.env` в основной файл, исключите `COMPOSE_PROFILES=dependencies` и второй `--env-file`. Сохраните имя проекта Compose, том `/app/state`, файл правил и стабильный `CMDBUILD_SOURCE_ID`. Смена источника требует отдельного состояния.
2. После [проверки конфигурации и логирования](SYSTEM_ADMIN_GUIDE.md#зоны-ответственности) запустите `docker compose --env-file deploy/production.env -f deploy/compose.production.yml up -d` (если используется syslog, добавьте его overlay перед `up`). В новой БД пересчёт выключен: `/ready` возвращает 200, consumer не запущен, автоматического чтения карточек нет. Действующие решения и состояние переключателя сохраняются в SQLite. Для REST v4 нужны права чтения классов, атрибутов, карточек, связей и справочников. До включения проверьте публикацию `update`, подготовьте топики и [ACL Kafka](aa/maps/kafka-access-map.md), включая отдельную группу worker. При подключении проверяются метаданные входных топиков и DLQ. При ошибке панель указывает соответствующую переменную; после исправления сервис повторяет подключение. Проверка метаданных не подтверждает право записи.
3. Выполните «Синхронизировать». При выключенной обработке команда только определит классы по активным правилам и каталогу CMDBuild. Проверьте пути, подтвердите нужные классы или отклоните их. Появление класса не означает разрешение. При изменении набора путей или исходных классов решение нужно подтвердить заново. Неиспользуемый класс остаётся в истории.
4. В «Администрирование → Общее» включите «Пересчитывать объекты при изменении связанных карточек». Дождитесь готовности индекса на панели. Первое построение не публикует обновления для всех КЕ. В настройке webhooks откройте «Webhook зависимостей», проверьте и примените выбранные операции. Они используют тот же адрес приёмника, но отдельные коды `cmdbwebhooks2kafka-dependency-*` и `triggerType=related`. Прямые webhooks настраиваются отдельно. Изменение решений само не модифицирует CMDBuild. Включение и выключение не требуют пересборки или перезапуска. Выключение останавливает автоматический пересчёт, сохраняя индекс, решения и ранее применённые webhooks. Для ручных операций и подтверждённых заявок consumer может продолжать работать. Если осталась только очередь DLQ, worker выгружает её отдельным producer без запуска consumer.
5. Измените используемый атрибут связанной тестовой карточки и откройте «Журнал пересчётов». Сверьте класс и ID инициатора, число КЕ и раскрытые пути. `sent` означает запись события в Kafka, `converted` означает ожидание ответов Zabbix, `applied` требует успешных ответов по всем опубликованным профилям. Пропуск и ошибка отличаются от применения. Для разбора используйте `correlationId` и `recalculationId`. Настройки и действия доступны администратору, журнал также редактору.

**Частичная ошибка.** При `host_binding_lookup_failed` не создавайте узел вручную. Сначала проверьте чтение привязки в CMDBuild. Worker ждёт все ответы заявленной попытки или тайм-аут, затем отмечает КЕ как `failed`. `partial=true` означает, что часть изменений уже подтверждена. После исправления выберите «Повторить» в журнале: повторятся только ошибочные КЕ, для каждой заново проверяются **все профили**. Автоповтора такой ошибки нет. При HTTP 409 (`stale_operation`) сверяйте доступные действия по обновлённому журналу.

Если поле Host ID отсутствует в ответе по основной КЕ или активная дополнительная привязка не содержит корректный ID, конвертер возвращает `host_binding_lookup_failed`. Явно пустое поле основной КЕ и отсутствие строки дополнительной привязки означают, что привязки нет. Предпросмотр и быстрый аудит применяют замены и регистр к `hostNameTemplate` без добавления префикса. Конструктор `hostNaming` передаёт имя без такой нормализации.

При недоступном повторе журнал показывает причину: пересчёт отключён, индекс или Kafka не готовы, класс исключён, КЕ отсутствует или версия связей изменилась. Отказ HTTP 409 не увеличивает счётчик повторов. До подтверждения повторной публикации сохраняются исходные причины, признак `partial` и идентификаторы предыдущей попытки.

Для `DEPENDENCIES_ADMIN_TOKEN` передайте один отдельный случайный секрет сервисам `cmdbdependencies2kafka`, `monitoring-ui-api` и `zabbixrequests2api`. Ссылки `secret://` и `aapm://` в этом параметре не поддерживаются и останавливают запуск. Это не меняет работу PAM для Kafka и CMDBuild.

Удалять связанные webhook можно только с готовым индексом. Решение перепроверяется между удалениями. После частичного выполнения обновите список.

**Сверка.** Сервис хранит обратные связи и хеши значимых входов в SQLite, не сохраняет целиком карточки. Изменение карточки обрабатывается по webhook. Добавление, перенос и разрыв связи без webhook обнаруживаются не мгновенно: каждые 15 минут заново читаются карточки и сравниваются связи, раз в 24 часа полностью заменяется индекс. Обе операции читают все участвующие классы; для большой CMDB учитывайте нагрузку. При переносе учитываются и прежние, и новые владельцы. Сбой чтения не заменяет последний успешный снимок. После потери тома восстановите резервную копию с журналом WAL либо заново подтвердите классы и постройте индекс. Новая начальная загрузка не восстанавливает историю пропущенных событий.

**Защита от повторов.** Для одной КЕ действует окно 5 с, максимум ожидания объединения 30 с. Конвертер получает только `update` исходной КЕ с актуальными данными. Удаление связанной карточки не отправляет `delete`; при отсутствии самой КЕ пересчёт пропускается. Автоматические пересчёты не порождают следующие. Пути конечны, циклы отображаются отдельно. Запись ID Zabbix и карточки привязок исключены из сравнения. Без достоверного `changedFields` прямой webhook не отбрасывается по предположению. Не исключайте из сравнения бизнес-поля, которые должны запускать пересчёт.

**Ограничения.** По умолчанию до 100 входных сообщений за проход, 20 КЕ/с, 5 одновременных пересчётов. При отставании потребителя более 1 000 скорость снижается вчетверо. Свыше 1 000 КЕ операция помечается массовой, свыше 10 000 ожидает явного запуска. Пауза и отмена не отзывают уже опубликованные сообщения. Выключение обработки сохраняет очередь и решения. При сбоях отправки до 5 попыток с увеличением интервала от 5 с, далее запись в DLQ. При отсутствии подтверждения за час проверьте результат в Zabbix перед ручным повтором. Доставка допускает повтор после аварии между публикацией и локальной отметкой. Срок хранения завершённых операций по умолчанию 30 дней.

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

Максимальная глубина итеративного раскрытия `domain`/`reference`/`lookup` путей задается в `Runtime-настройки` как `Максимальная глубина рекурсии domains&reference&lookups`, диапазон `2..5`, значение по умолчанию `2`. Изменение параметра применяется к UI после logout и пересинхронизации CMDBuild catalog; новый sync записывает глубину в catalog cache, а новые `cmdbPath` fields получают соответствующий `resolve.maxDepth`.

Состояние `do_not_monitor` у связанной leaf-карточки через domain не равно решению "не ставить на мониторинг" весь исходный объект. Это отдельный сценарий выбора endpoint. Например, исходный объект `Класс` имеет собственный разрешенный адрес `АтрибутPrimaryIp`, а через domain связан объект `СвязанныйКласс` с leaf-полями `АтрибутАдреса` и `АтрибутСостоянияАдреса`. Если путь `Класс.{domain:СвязанныйКласс}.АтрибутСостоянияАдреса` возвращает `do_not_monitor`, rules не должны использовать `Класс.{domain:СвязанныйКласс}.АтрибутАдреса` как Zabbix interface или отдельный hostProfile. При этом исходная карточка продолжает обрабатываться по другим разрешенным адресам, и Zabbix host может быть создан или обновлен. Такой leaf-флаг означает "не использовать связанный адрес/endpoint", а не "остановить мониторинг объекта".

В demo E2E это проверяет карточка `C2M-DEMO-011-DOMAIN-LEAF-DONT-MONITOR`: основной КЕ разрешен к мониторингу и имеет основной IP, связанный через domain address имеет `AddressState=do_not_monitor`, поэтому host присутствует в Zabbix, но interface с leaf IP связанного address отсутствует.

Если атрибуты самой исходной карточки означают, что экземпляр нужно "не ставить на мониторинг", это задается отдельным блоком `monitoringSuppressionRules`. Например, source field `monitoringPolicy` может читать lookup `Класс.АтрибутMonitoringPolicy`; при значении `do_not_monitor` converter для `create/update` возвращает skip reason `monitoring_suppressed:*` и не публикует сообщение в Zabbix request topic. `delete` такими правилами не подавляется: событие удаления может означать требование "остановить мониторинг объекта", поэтому ранее созданный host должен иметь возможность пройти cleanup/fallback обработку.

## zabbixrequests2api

Файлы:
- `src/zabbixrequests2api/appsettings.json`;
- `src/zabbixrequests2api/appsettings.Development.json`.

Что вносить:

| Секция | Что задавать |
| --- | --- |
| `Kafka:Input` | Topic `zabbix.host.requests.*`, group id, consumer auth/security |
| `Kafka:Output` | Topic `zabbix.host.responses.*`, producer auth/security |
| `Kafka:BindingOutput` | Topic `zabbix.host.bindings.*`, producer auth/security, headers `binding-event-type`, `binding-host-profile`, `binding-status` |
| `DeadLetter` | DLQ topic `zabbix.host.requests.dlq.*` для malformed requests и Zabbix API failures после retry |
| `Zabbix:ApiEndpoint` | URL Zabbix JSON-RPC API |
| `Zabbix:AuthMode` | `Token`, `Login`, `LoginOrToken` или `None` |
| `Zabbix:ApiToken` | Token для production, через secret/env |
| `Zabbix:User` / `Zabbix:Password` | Login credentials, только dev или secret/env |
| `Zabbix:Validate*` | Проверки host groups/templates/template groups до API call |
| `Zabbix:AllowDynamicHostGroupCreate` | Разрешение Zabbix writer создавать отсутствующие host groups, пришедшие из dynamic `targetMode=dynamicFromLeaf` rules; в поставляемых конфигах включено |
| `Zabbix:HostGroupCacheTtlSeconds`, `Zabbix:TemplateCacheTtlSeconds` | TTL positive-кэша для validation lookup в Zabbix, default `300`, `0` отключает |
| `Zabbix:Resilience` | HTTP retry/backoff/jitter и circuit breaker для Zabbix API |
| `Processing` | Gentle delay, retries, exponential backoff cap/multiplier/jitter |
| `ProcessingState` | State-файл последнего обработанного объекта |
| `Worker` | `ReplicaMode=SingleActive`, ожидаемое число replicas, явный override для нескольких active workers и `ShutdownTimeoutSeconds` для graceful stop |
| `Secrets` | `None` или `IndeedPamAapm`; mapping `secret://id` на Zabbix/Kafka/ELK секреты |

`Processing:DelayBetweenObjectsMs` по умолчанию 50 мс, чтобы Zabbix writer не делал лишнюю паузу между объектами.

`ProcessingState` работает по тому же правилу, что и во втором сервисе: state-файл хранит последний успешно обработанный input offset, а consumer при старте начинает с `lastInputOffset + 1`.

`zabbixrequests2api` читает `correlationId` из Kafka header или metadata payload и передает его в `zabbix.host.responses.*`, `zabbix.host.bindings.*` и DLQ. Некорректный JSON идет в `zabbix.host.requests.dlq.*`; transient Zabbix API exceptions повторяются по `Processing:MaxRetryAttempts`/`RetryDelayMs`, после исчерпания попыток публикуются в DLQ и затем фиксируются как error response/commit.

`zabbixrequests2api` валидирует не только базовые `host.create/update/delete`, но и расширенные host поля, используемые rules: `status`, `macros`, `inventory`, TLS/PSK параметры. Также зарезервирована обработка Zabbix API methods для следующих задач: `maintenance.*`, `usermacro.*`, `proxy.*`, `valuemap.*`.

Для dynamic host groups writer перед `host.create/host.update` ищет group по имени через `hostgroup.get`. Если group уже существует, в payload подставляется `groupid`. Если group отсутствует и `Zabbix:AllowDynamicHostGroupCreate=true`, writer вызывает `hostgroup.create`, затем подставляет новый `groupid` в тот же запрос, поэтому host сразу попадает в newly created group. Если group отсутствует, но создание выключено, запрос не отправляется в Zabbix и возвращается явная ошибка `auto_expand_disabled`. Для tags отдельного Zabbix-справочника нет: dynamic tag сразу попадает в `params.tags[]` текущего host payload.

Проверки Zabbix host groups и templates используют positive TTL-кэш: найденные host group ids/names и template metadata переиспользуются между объектами до истечения `Zabbix:HostGroupCacheTtlSeconds` и `Zabbix:TemplateCacheTtlSeconds`. Отсутствующие значения не кэшируются, чтобы newly created group/template мог появиться без ожидания TTL. При `hostgroup.create` новый groupid сразу попадает в кэш.

`zabbixrequests2api` защищает ресурсы, которыми владеет suppression aggregate contour. При `Processing:ProtectManagedAggregateHosts=true` сервис не отправляет `host.create/update/delete`, если payload пытается создать/назначить защищенный marker или найденный перед update/delete host уже имеет `cmdb2monitoring:aggregate=true` либо имя из `Processing:ProtectedHostNames` (`cmdb2monitoring-suppression-aggregates` по умолчанию). Это не запрещает менять обычные CMDB source hosts, даже если suppression использует их triggers для пересчета aggregate dependencies.

После успешного и реально отправленного в Zabbix `host.create`, `host.update` (кроме автоматического отключения) или `host.delete` сервис публикует binding event в `Kafka:BindingOutput`. Событие содержит `sourceClass`, `sourceCardId`, `sourceCode`, `hostProfile`, `isMainProfile`, `zabbixHostId`, `zabbixHostName`, `bindingStatus`, `rulesVersion`, `schemaVersion` и input offset. Если не хватает source class/card id или `hostid`, событие не публикуется и пишется warning. Ошибка публикации binding event не откатывает уже выполненную запись в Zabbix и не блокирует response/commit основного offset, чтобы не создавать повторный `host.create/update/delete`.

## zabbixbindings2cmdbuild

Файлы:
- `src/zabbixbindings2cmdbuild/appsettings.json`;
- `src/zabbixbindings2cmdbuild/appsettings.Development.json`.

Что вносить:

| Секция | Что задавать |
| --- | --- |
| `Kafka:Input` | Topic `zabbix.host.bindings.*`, group id, consumer auth/security |
| `Cmdbuild:ApiVersion` | Обязательное значение `v4`; legacy REST v3 не поддерживается |
| `Cmdbuild:BaseUrl` | CMDBuild REST v4 base URL |
| `Cmdbuild:Username` / `Cmdbuild:Password` | Service account для записи audit binding-ов, через secret/env в test/prod |
| `Cmdbuild:MainHostIdAttributeName` | Атрибут основного hostid, default `zabbix_main_hostid` |
| `Cmdbuild:BindingClassName` | Служебный класс дополнительных профилей, default `ZabbixHostBinding` |
| `Cmdbuild:BindingLookupLimit` | Лимит поиска существующих binding-карточек |
| `ProcessingState` | State-файл последнего обработанного binding event |
| `ElkLogging` | Kafka log topic или будущий ELK |
| `Secrets` | `None` или `IndeedPamAapm`; mapping `secret://id` на CMDBuild/Kafka/ELK секреты |

Сервис читает `zabbix.host.bindings.*` и применяет обратную запись:
- для `isMainProfile=true` выполняет `PUT /classes/{sourceClass}/cards/{sourceCardId}` и записывает `zabbix_main_hostid=<hostid>`; при `host.delete` значение очищается, только если всё ещё указывает на удалённый узел;
- для дополнительных `hostProfiles` ищет карточку класса `ZabbixHostBinding` по `OwnerClass + OwnerCardId + HostProfile` и создает или обновляет ее полями `OwnerClass`, `OwnerCardId`, `OwnerCode`, `HostProfile`, `ZabbixHostId`, `ZabbixHostName`, `BindingStatus`, `RulesVersion`, `LastSyncAt`;
- перед записью сервис сравнивает текущее CMDBuild-состояние с binding event и пропускает `PUT`, если `zabbix_main_hostid` или найденная карточка `ZabbixHostBinding` уже совпадает. Это снижает шум от повторных binding events и не создает лишние CMDBuild update webhooks;
- invalid JSON считается poison message: пишется warning, state/offset фиксируются, сообщение пропускается;
- ошибка записи в CMDBuild не коммитит Kafka offset, поэтому событие будет повторено после восстановления сервиса/CMDBuild.

Начиная со второго этапа эти данные используются `cmdbkafka2zabbix` как приоритетный источник `hostid` перед fallback `host.get`: основной профиль читает `zabbix_main_hostid`, дополнительные профили читают `ZabbixHostBinding`.

## monitoring-ui-api

Файлы:
- `src/monitoring-ui-api/config/appsettings.json`;
- `src/monitoring-ui-api/config/appsettings.Development.json`;
- `src/monitoring-ui-api/package.json`;
- `src/monitoring-ui-api/package-lock.json`.

Что вносить:

| Секция | Что задавать |
| --- | --- |
| `Service` | Host, port, health route, public frontend dir |
| `UiSettings` | Путь к runtime settings JSON, который сохраняет UI |
| `Auth` | Режим внешней авторизации, users file, session cookie, session timeout, SAML POST limit |
| `RateLimit` | Fixed-window limit для auth/API routes: окно, auth limit и общий API limit |
| `Idp` | Настройки SAML2/OAuth2 IdP, LDAP/LDAPS/MS AD и маппинг групп в роли |
| `Cmdbuild` | CMDBuild REST base URL, catalog cache и `Webhooks:AuthorizationHeader` для отдельной синхронизации Authorization управляемых CMDBuild webhook |
| `Zabbix` | Zabbix API endpoint, optional API key и catalog cache |
| `Rules` | Rules path, local JSON validate/dry-run policy |
| `AuditStorage` | Provider `postgresql`/`sqlite`, connection string, schema, auto-migrate и timeout для будущего раздела аудита |
| `EventBrowser` | Kafka read-only browser для вкладки Events: bootstrap, auth, topics, limits |
| `QueueMonitor` | Read-only мониторинг backlog/topic depth: topic, optional state file path, интервал опроса `5000..10000` ms, mode `Lag`/`TopicDepth` и пороги warning/critical |
| `Logging` / `DebugLogging` | Structured logs и временный debug/diagnostic режим `Basic`/`Verbose`, выключенный по умолчанию |
| `ElkLogging` | Kafka log sink `monitoring-ui-api.logs*` или будущий ELK endpoint |
| `Services:HealthEndpoints` / `MONITORING_UI_HEALTH_ENDPOINTS_JSON` | Health endpoints микросервисов для dashboard; production Compose использует service DNS, а token references остаются в env |
| `Secrets` | `None` или `IndeedPamAapm`; mapping `secret://id` на Zabbix API token, Kafka Event Browser password, LDAP/OAuth2/Audit DB секреты и rules reload tokens |

SAML2 endpoints:
- `GET /auth/saml2/metadata` - SP metadata для регистрации в IdP;
- `GET /auth/saml2/login` - SP-initiated login;
- `POST /auth/saml2/acs` - ACS endpoint для SAMLResponse;
- `GET /auth/saml2/logout` - local logout и optional SLO.

OAuth2/OIDC endpoints:
- `GET /auth/oauth2/login` - Authorization Code redirect;
- `GET /auth/oauth2/callback` - обмен кода, проверка личности, назначение ролей и создание сессии.

Режимы авторизации UI:
- `Локальная`: `Auth:UseIdp=false` / `Idp:Enabled=false`, вход выполняется по users-файлу;
- `MS AD`: `Auth:UseIdp=true`, `Idp:Provider=LDAP`, login/password проверяются через LDAP/LDAPS bind;
- `IdP`: `Auth:UseIdp=true`, `Idp:Provider=SAML2` или `OAuth2`. BFF не запрашивает LDAP и не объединяет источники групп.

Для SAML2 укажите точное имя атрибута в `Idp:AttributeMapping:Groups` (по умолчанию `groups`). Для OAuth2/OIDC выберите `Idp:OAuth2:GroupsSource` (`userInfo` или `idToken`) и точное имя `GroupsClaim`. Принимаются отдельная строка и массив строк. Если поля нет, поиск по другим именам не выполняется.

Перед сменой способа входа сохраните или отмените черновики в перечисленных интерфейсом разделах. Срок действия проверки определяет сервер. При смене данных локального администратора или секрета активного провайдера повторите проверку, в том числе при замене ссылки PAM на другую с тем же значением. Один процесс BFF последовательно записывает настройки Runtime, Git и авторизации.

Для OIDC нужны scope `openid`, точный `Issuer` и `JwksUrl`. BFF проверяет подпись ID token, издателя, аудиторию, срок и nonce; в режиме `userInfo` дополнительно сверяет `sub` и берёт группы только из UserInfo. Чистый OAuth2 без `openid` работает только с `userInfo` и `UserInfoUrl`. Используйте Authorization Code с PKCE S256. В production разрешите хосты выбранного провайдера, включая JWKS, в `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS`.

Единая таблица `Idp:RoleMapping` задаёт группы для `admin`, `editor`, `viewer`. В интерфейсе одна группа на строку, в JSON массив строк. Сравнивается вся строка без учёта регистра. Например, `{"admin":["ops","CN=Admins,OU=IT,DC=example"],"editor":["writers"],"viewer":["readers"]}`. Все совпавшие роли назначаются вместе, старшая отображается первой. Нет групп или совпадений: HTTP 403, без сессии. Не удалось подтвердить личность: HTTP 401.

IdP/MS AD настройки:
- для SAML2 задать `Idp:MetadataUrl` или вручную `Idp:EntityId`, `Idp:SsoUrl`, `Idp:SloUrl`; `Idp:IdpX509Certificate` или `Idp:IdpX509CertificatePath` обязателен для проверки подписи;
- для OAuth2/OIDC задать authorization/token URL, client id/secret, redirect URI и claim names для login/email/displayName/groups;
- для LDAP/LDAPS/MS AD задать protocol, host/port, Base DN, bind DN/password или user DN template, user/group filters и атрибуты login/email/displayName/groups;
- для Zabbix можно задать `Zabbix:ApiToken`; CMDBuild/Zabbix login/password в runtime config не задаются и при необходимости запрашиваются на сессию.
- для секретов LDAP/OAuth2 можно указать `secret://id` для Indeed PAM/AAPM. В настройках авторизации пароль и client secret не возвращаются, пустое поле при сохранении сохраняет прежнее значение.

Local users and roles:
- при первом старте `monitoring-ui-api` создает `src/monitoring-ui-api/state/users.json` рядом с `ui-settings.json`;
- стартовый пользователь: `admin` с одноразовым bootstrap password в локальном state-файле `bootstrap-admin-password.txt` рядом с users-файлом; пароль не пишется в stdout/stderr или Kafka log topic;
- пароли хранятся только как PBKDF2-SHA256 hash/salt, plaintext в state-файл не пишется;
- роли: `viewer` видит только `Панель` и `События`; `editor` видит все кроме `Авторизация`, `Runtime-настройки` и `Настройка git`; `admin` видит все;
- пользователь может сменить свой пароль в UI, а администратор может сбросить пароль в подменю `Авторизация`.
- при внешнем входе локальная авторизация недоступна. Порядок перехода описан в [руководстве администратора](SYSTEM_ADMIN_GUIDE.md).
- для deployment начальные UI-пароли меняются после первого входа или через заранее подготовленный/mounted `state/users.json`; CMDBuild/Zabbix default passwords не задаются.

Runtime settings:
- подменю `Runtime-настройки` читает текущие значения из merged config и runtime-файла;
- `Save runtime` пишет overrides в `src/monitoring-ui-api/state/ui-settings.json`;
- настройки UI разделены на три admin-подменю: `Авторизация`, `Runtime-настройки` и `Настройка git`;
- `AuditStorage` в Runtime-настройках задает СУБД аудита: `postgresql` для средних и крупных продуктивных инсталляций и `sqlite` для разработки или небольших инсталляций. Ориентир для SQLite: до 1000 объектов на мониторинге, допустимо до 2000 объектов при умеренном потоке событий и коротком сроке хранения аудита; при большем объеме, высокой параллельности пользователей или длительном хранении аудита следует использовать PostgreSQL. Поля: provider, connection string, schema для PostgreSQL, `AutoMigrate`, `CommandTimeoutSeconds`. Код аудита должен работать через общий слой хранения и проверяться на обеих СУБД, без SQL, привязанного только к SQLite или только к PostgreSQL;
- `Настройка git` пишет только настройки `rules` в `src/monitoring-ui-api/state/ui-settings.json`, показывает resolved path, `schemaVersion`, `rulesVersion` текущего файла и при включенном git-режиме может записать rules JSON плюс соседний `*.webhooks.json` в локальную working copy без commit/push;
- runtime-файл и файл пользователей не коммитятся и могут содержать dev secrets;
- dev config не заполняет CMDBuild/Zabbix пароли по умолчанию;
- текущий dev `EventBrowser` смотрит Kafka `localhost:9092` и topics `*.dev`.
- текущий dev `QueueMonitor` включен для очередей `cmdbuild.webhooks.dev` и `zabbix.host.requests.dev`; он читает state-файлы `../cmdbkafka2zabbix/state/cmdbkafka2zabbix-state.dev.json` и `../zabbixrequests2api/state/zabbixrequests2api-state.dev.json`, а также показывает topic-depth для `cmdbuild.webhooks.dlq.dev` и `zabbix.host.requests.dlq.dev`. Dashboard пересчитывает показатели каждые 5 секунд.

Audit model:
- раздел `Аудит` готовит CMDBuild model для обратной связи с Zabbix. Проверка строит план без изменений, а применение от имени администратора создает недостающие элементы в управляемой CMDBuild;
- в карточку каждого класса, участвующего в conversion rules, добавляется атрибут `zabbix_main_hostid`. Он хранит `hostid` основного Zabbix host для конкретной карточки CMDBuild и нужен для прямой диагностики, какая карточка уже поставлена на мониторинг. Этот атрибут относится только к основному host profile и не описывает дополнительные профили;
- для расширенной логики создается служебный класс `ZabbixHostBinding`. Одна карточка этого класса описывает связь `CMDBuild class + card id + hostProfile -> Zabbix host`. Это нужно, когда одна карточка CMDBuild порождает несколько Zabbix hosts через дополнительные `hostProfiles`;
- администратор в дереве CMDBuild выбирает, где создать класс `ZabbixHostBinding`. Базовый набор атрибутов класса: `OwnerClass`, `OwnerCardId`, `OwnerCode`, `HostProfile`, `ZabbixHostId`, `ZabbixHostName`, `BindingStatus`, `RulesVersion`, `LastSyncAt`;
- назначение атрибутов `ZabbixHostBinding`: `OwnerClass`/`OwnerCardId`/`OwnerCode` указывают исходную карточку, `HostProfile` указывает профиль из rules, `ZabbixHostId`/`ZabbixHostName` указывают объект Zabbix, `BindingStatus` хранит состояние связи, `RulesVersion` фиксирует версию правил, `LastSyncAt` фиксирует время последней успешной синхронизации.
- `zabbixbindings2cmdbuild` заполняет эти элементы автоматически после успешной записи в Zabbix: основной профиль пишет `zabbix_main_hostid` в исходную карточку, дополнительные профили пишут отдельные карточки `ZabbixHostBinding`.
- быстрый аудит в разделе `Аудит` выполняет read-only сверку выбранных классов CMDBuild с Zabbix: по текущим conversion rules вычисляет ожидаемые host/profile, binding (`zabbix_main_hostid` или `ZabbixHostBinding`), interface address, host groups, templates, maintenance и status, затем сравнивает их с `host.get` и bulk `maintenance.get`. Он не выполняет автоисправления и предназначен для первого обнаружения расхождений перед полным аудитом. Карточки CMDBuild читаются пакетами через `limit/offset`: `Запустить быстрый аудит` читает текущий offset, `Следующий пакет` увеличивает offset на текущий лимит карточек на класс;

CMDBuild/Zabbix credentials:
- Zabbix catalog sync использует `Zabbix:ApiToken`, если он заполнен;
- если Zabbix API key не заполнен, UI запрашивает Zabbix login/password при первой операции и хранит их только в server-side session;
- CMDBuild всегда запрашивает login/password при первой backend-операции и хранит их только в server-side session;
- внешняя авторизация UI (`Локальная`, `MS AD`, `IdP/SAML2/OAuth2`) не используется как credential для backend-доступа к CMDBuild или Zabbix: технически эти системы не принимают данные авторизации UI/AD/IdP как API credentials в нашем окружении;
- runtime-флаги `Cmdbuild:UseIdp` и `Zabbix:UseIdp` не используются и не отображаются в UI.
- при развертывании продукта CMDBuild/Zabbix пароли по умолчанию не задаются: постоянный секрет допустим только как Zabbix API key, а login/password вводятся пользователем в момент операции и не пишутся в runtime state.

Минимальные права по операциям:
- CMDBuild user для UI/catalog sync должен иметь доступ к REST API и read-only права на metadata classes/attributes/domains, lookup types/values и карточки целевых классов, включая классы, до которых ведут reference-атрибуты и domain-связи; для domain path также нужен read-only доступ к relations текущей карточки. Create/update/delete на карточках CMDBuild для catalog sync не нужны.
- CMDBuild user для `Настройка webhooks` должен иметь read-доступ к ETL/webhook records через REST v4 `/administration/etl/webhook/?detailed=true` для `Загрузить из CMDB` и анализа текущего состояния.
- CMDBuild user, который нажимает `Загрузить в CMDB`, дополнительно должен иметь create/update/delete или эквивалентные modify-права на ETL/webhook records REST v4 `/administration/etl/webhook/`. Эти права нужны только оператору, который реально применяет webhook-план в CMDBuild; они не нужны viewer и не нужны для обычного catalog sync.
- При создании managed webhook BFF сам устанавливает `Authorization: Bearer` из `CMDBUILD_WEBHOOK_BEARER_TOKEN` (в production Compose это `CMDB_WEBHOOK_BEARER_TOKEN` receiver). Создание без токена блокируется; отдельная синхронизация после создания не нужна. При update заголовок сохраняется, для ротации существующих записей используется `Синхронизировать Authorization`. Токен не возвращается браузеру и не входит в export.
- CMDBuild user для быстрого аудита должен иметь read-only доступ к metadata classes/attributes, карточкам выбранных классов и классу `ZabbixHostBinding`; Zabbix user/API token должен иметь read-only `host.get` с groups, parent templates и interfaces, а также `maintenance.get` для проверки membership по ожидаемым maintenance.
- CMDBuild user, который нажимает `Применить подготовку CMDBuild` в разделе `Аудит`, должен иметь права администратора модели CMDBuild на создание класса и атрибутов: `POST /administration/classes` и `POST /administration/classes/{class}/attributes`. Эти права не нужны для обычной проверки плана аудита.
- CMDBuild service account для `cmdbkafka2zabbix` должен иметь read-only права на исходные карточки и `ZabbixHostBinding`, если включено `Cmdbuild:HostBindingLookupEnabled`; эти права дополняют уже нужные права resolver-а на attributes/cards/relations/lookups при `cmdbPath`.
- CMDBuild service account для `zabbixbindings2cmdbuild` должен иметь read/update права на карточки классов, участвующих в conversion rules, чтобы записывать/очищать `zabbix_main_hostid`; а также read/create/update права на служебный класс `ZabbixHostBinding`. Если используются дополнительные профили, сервису нужен read list cards на этот класс для поиска существующей связи.
- Backend ограничивает запись managed-префиксом `cmdbwebhooks2kafka-*` и ownership-маркером `managedIdentifier=cmdb2monitoring-zabbix-host-lifecycle`; для `Изменить`/`Удалить` перед применением заново читает `/etl/webhook/?detailed=true` и выбирает только свой CMDBuild record по managed `code`. Желаемые lifecycle-webhooks всегда используют namespaced code `cmdbwebhooks2kafka-zabbix-host-<class>-<event>`; старые owned short-code records `cmdbwebhooks2kafka-<class>-<event>` считаются obsolete и удаляются только отдельной выбранной delete-операцией. Webhook другого микросервиса с тем же prefix/code не перезаписывается и не удаляется. `current.id` из browser payload не используется как источник истины. Обычный `Загрузить в CMDB` не ротирует `headers.Authorization` у существующих webhook: backend сохраняет текущий заголовок при update. Ротация выполняется отдельной операцией `Синхронизировать Authorization`, которая обновляет только owned managed webhook и берет целевой header из `Cmdbuild:Webhooks:AuthorizationHeader` или `CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER`. Это защитное ограничение приложения, а не замена правам CMDBuild. CMDBuild service account все равно должен быть ограничен на уровне CMDBuild настолько узко, насколько позволяет модель прав.
- Zabbix user/API token для UI/catalog sync должен иметь API access и read-only доступ к используемым host groups, template groups, templates, hosts/tags и справочникам, которые UI читает через `*.get` методы (`hostgroup.get`, `templategroup.get`, `template.get` с subselects item keys/LLD/inventory/template groups, `host.get`, optional `proxy*.get`, `globalmacro.get`, `usermacro.get`, `maintenance.get`, `valuemap.get`); host create/update/delete для чтения каталогов не нужны.
- Отдельный сервис `zabbixrequests2api`, который реально применяет мониторинг, требует уже write-права на host create/update/delete и чтение связанных groups/templates. Так как `Zabbix:AllowDynamicHostGroupCreate` в поставляемых конфигах включен, этому API user также нужно право на `hostgroup.create`.

Events:
- вкладка Events читает Kafka topics только через BFF;
- браузер не имеет прямого доступа к Kafka;
- `monitoring-ui-api` является самостоятельным Kafka-клиентом: deployment должен дать его контейнеру сетевой доступ к каждому `host:port` из `KAFKA_BOOTSTRAP_SERVERS` и ко всем broker endpoints, возвращаемым Kafka в `advertised.listeners`. Доступ только к одному bootstrap broker недостаточен: coordinator consumer group может быть назначен на другом broker;
- для Events UI использует `MONITORING_UI_KAFKA_BOOTSTRAP_SERVERS`, `MONITORING_UI_KAFKA_SECURITY_PROTOCOL`, `MONITORING_UI_KAFKA_SASL_MECHANISM` и учетные данные Kafka. При TLS deployment также передает доверенный CA и, когда это требует Kafka, client certificate/key. Эти параметры должны соответствовать listener-у всех advertised broker-ов;
- Kafka principal UI должен иметь `READ` и `DESCRIBE` на каждый topic из `MONITORING_UI_EVENTS_TOPICS_JSON`, а также `READ` и `DESCRIBE` на consumer groups с префиксом `${EventBrowser.ClientId}-`. Это включает business, DLQ и log topics, доступные для просмотра; права остаются read-only;
- при включенном `MONITORING_UI_LOGS_KAFKA_ENABLED` тому же или выделенному principal дополнительно нужны `WRITE` и `DESCRIBE` только для `MONITORING_UI_LOGS_KAFKA_TOPIC` (`monitoring-ui-api.logs` по умолчанию). `CREATE` не требуется: topics создаются внешней инфраструктурой;
- ошибка `Failed to find group coordinator` обычно означает, что UI не может разрешить, достичь или установить TLS/SASL-соединение с назначенным coordinator broker. До проверки ACL конкретного topic следует проверить `advertised.listeners`, DNS, firewall и доступность всех broker endpoints из network namespace контейнера `monitoring-ui-api`;
- в development список topics берется из `EventBrowser:Topics`; одновременная передача `MONITORING_UI_EVENTS_TOPICS` и `MONITORING_UI_EVENTS_TOPICS_JSON` запрещена;
- в Production список принадлежит deployment: Compose строит `MONITORING_UI_EVENTS_TOPICS_JSON` из переменных pipeline, DLQ и structured-log topics. Runtime-настройки показывают этот список, но не могут заменить его; CSV `MONITORING_UI_EVENTS_TOPICS` в Production запрещен;
- для `SaslSsl` и `SaslPlaintext` обязательны `EventBrowser:SecurityProtocol`, `SaslMechanism`, `Username`, `Password`; допустимые `SaslMechanism`: `Plain`, `ScramSha256`, `ScramSha512`. Проверка выполняется при сохранении Runtime-настроек и перед чтением Kafka, поэтому отключенный Event Browser не блокирует запуск BFF.
- вывод по умолчанию показывает последние сообщения выбранного topic, сортировка выполняется от более новых сообщений к более старым;
- раскрытие topic показывает timestamp, сводку service/partition/offset/key и value.
- при ошибке чтения UI возвращает безопасный `eventReadId`; по нему в structured logs `monitoring-ui-api` ищется первичная Kafka-причина и этап (`admin-offsets`, `consumer-connect`, `consumer-subscribe`, `consumer-run`, `consumer-seek`, `consumer-crash` или `read-timeout`). Ошибка Events не доказывает недоставку webhook: цепочку проверяют по `webhook_accepted`, topic/lag `cmdbuild.webhooks` и `conversion_published` у `cmdbkafka2zabbix`.

Управление правилами конвертации:
- `schemaVersion: "0.2"` использует единый обязательный формат условия `when.expression`. Операторы групп: `all`, `any`, `not`; листовые операторы: `always`, `equals`, `notEquals`, `regex`, `notRegex`, `exists`, `empty` и [операторы IPv4](#условия-объекта-и-ipv4). `not` содержит ровно один элемент, `all`/`any` - один или больше. `equals`/`notEquals` и regex-варианты не срабатывают на пустом значении; для пустоты используется только `empty`.
- Пример вложенной логики: `{ "operator": "any", "items": [{ "operator": "all", "items": [{ "operator": "equals", "field": "criticality", "value": "High" }, { "operator": "notEquals", "field": "lifecycle", "value": "Retired" }] }, { "operator": "regex", "field": "service", "pattern": "(?i)^network$" }] }` означает `(criticality = High И lifecycle != Retired) ИЛИ service regex ^network$`.
- Старые `allRegex`, `anyRegex`, `fieldExists`, `fieldsExist`, `fallback` и `defaults.templates` не поддерживаются: загрузка, проверка и публикация такого файла завершаются ошибкой. Старый customer rules-файл нужно преобразовать до обновления, автоматической совместимости нет.
- Мониторинг выбирается только явными правилами: нет совпавшего `hostProfiles[]` - `no_host_profile_matched`; есть profile, но для `create`/`update` ни один `templateSelectionRules[]` не выбрал template - `no_template_rule_matched`; в обоих случаях запрос в Zabbix не создается. Для `delete` отсутствие template не блокирует cleanup ранее созданного host. `fallbackMethod` маршрута остаётся отдельным механизмом восстановления `hostid` для уже выбранного profile.
- выберите «Действие» и «Профиль мониторинга». Имя класса CMDBuild указано рядом с профилем. До выбора профиля условия неактивны, сохранение заблокировано;
- при добавлении и изменении задайте условия срабатывания, затем структуру конвертации и объект Zabbix, имя правила и приоритет. На узком экране поля располагаются в один столбец;
- reference attributes раскрываются итеративно до читаемых leaf-полей; сам raw reference id не предлагается как IP/DNS leaf, а выбранное leaf-поле сохраняет `source.fields[].cmdbPath`;
- если разные CMDBuild classes имеют leaf с одинаковым именем, редактор сравнивает корень `cmdbPath` с выбранным class и для нового class генерирует отдельный `source.fields` key, чтобы `Application.hostname` не переиспользовал уже настроенный `serveri.hostname`; в выпадающих списках такие fields показываются как читаемый путь `mgmt -> ipAddr / routeCore`, а внутренний key вроде `routeCoreMgmtIpAddr` остается только в JSON/tooltip;
- domains раскрываются как `Класс.{domain:СвязанныйКласс}.Атрибут`; 1:N domains, которые CMDBuild уже показывает как reference attribute текущего class, в списке leaf-полей скрываются, чтобы не дублировать те же attributes через reference и domain; настоящие N:N relations остаются доступными;
- внизу «Правила профиля» показывает правила текущего черновика только для выбранного профиля. Выберите группировку: «Дерево CMDBuild», «Дерево Zabbix» или «Дерево правил». Если профиль ещё не выбран или в нём нет правил, дерево показывает причину;
- при добавлении и модификации дерево служит для просмотра. При модификации выберите правило в списке над условиями: ветка дерева раскроется, выбранное правило будет выделено. Сам ввод в форму не меняет дерево до добавления правила в черновик или сохранения его изменений;
- после изменения черновика, отмены или возврата дерево обновляется. Предупреждение «Черновик не применен» у кнопки «Сохранить и применить» остаётся и после экспорта. Источник и версию проверяемого документа можно посмотреть в разделе «Контроль правил»;
- выпадающий список CMDBuild classes показывает hierarchy с отступами; superclass/prototype классы недоступны для выбора, а уже выбранный superclass заменяется ближайшим конкретным subclass;
- добавление и модификация правила используют визуальный builder пользовательского дерева условий: группы `И`/`ИЛИ`/`НЕ`, строки `Поле | Оператор | Значение`, где доступны `=`, `!=`, `regex`, `not regex`, `заполнено`, `пусто` и сравнения IPv4; `regex` и `not regex` принимают регулярное выражение в значении. Системное условие `hostProfile = ...` добавляется автоматически в корневую ветку `И` без отдельной строки в форме. `Класс CMDBuild` в форме не показывается и однозначно выводится из выбранного `hostProfile`, поэтому доступны только поля этого класса и `eventType`; поле выбора CMDBuild отображается только для `dynamicFromLeaf` target как `Поле для динамического значения`; global rule и выбор класса вне profile отсутствуют;
- модификация начинается без автоматически выбранного правила. Можно сузить список по структуре конвертации и объекту Zabbix. Если фильтру соответствует одно правило, оно загружается в форму;
- при изменении class зависимый leaf field и Zabbix target очищаются до нового однозначного выбора; при изменении field фильтруются совместимые conversion structures, при изменении conversion structure фильтруются fields и Zabbix targets, а несовместимые значения подсвечиваются красной рамкой;
- для `interfaceAddress` редактор проверяет семантику target: IP-looking CMDBuild attribute нельзя сохранить в DNS target `interfaces[].dns/useip=0`, DNS/FQDN-looking attribute нельзя сохранить в IP target `interfaces[].ip/useip=1`, а неподтвержденное адресное поле нужно явно описать именем/source metadata или `validationRegex`; для `cmdbPath` адресность определяется по финальному leaf, а не по имени reference-ветки;
- для `Правило tag` и `Правило host group` редактор может сохранять dynamic target из CMDBuild leaf только если соответствующая runtime-галка включена; в UI это отдельный вариант target, а не пустое поле. Для templates, interfaces, inventory и macros пустой target остается ошибкой;
- для `Правило template` редактор использует `Метаданные Zabbix` и блокирует сохранение, если выбранный template вместе с defaults/выбранными templates после применения `templateConflictRules` оставляет duplicate item key, duplicate LLD rule key или duplicate inventory link;
- кнопка `Сбросить поля` в модификации очищает выбранное rule и все фильтры, возвращая форму к пустому старту, а в добавлении очищает leaf field и target; зеленая рамка означает совместимость, красная - обязательный выбор или конфликт, желтая - значение из rule не подтверждено текущим catalog/filter, но доступно для осознанного редактирования;
- `Current rule target / отсутствует в Zabbix catalog` считается неконсистентной второй стороной цепочки, подсвечивается красным и блокирует сохранение так же, как отсутствующий class/attribute на стороне CMDBuild;
- только в режиме «Удаление правил» дерево позволяет отметить отдельные правила или целые группы. «Выбрать все» действует в пределах профиля. При смене профиля отметки сбрасываются. Проверьте количество и список под деревом, нажмите «Удалить выбранные правила» и подтвердите действие;
- `Дерево CMDBuild` позволяет удалить все rules для конкретного CMDBuild class или class attribute field;
- `Дерево Zabbix` позволяет удалить все rules для конкретного Zabbix payload field, Zabbix object group, отдельного host group/template/tag/расширенного Zabbix object или целой conversion structure;
- удаление меняет только выбранные rules в draft JSON и оставляет classes/source fields без автоматической чистки, чтобы не удалить источник, который может использоваться другими правилами;
- undo/redo работают только с draft текущей browser-сессии;
- `Save file as` сохраняет draft JSON с новым `rulesVersion` и второй текстовый файл с CMDBuild webhook Body/DELETE-инструкциями только по добавленным и удаленным в текущей сессии rules/classes/source fields;
- webhook-инструкции показывают path metadata, но сам CMDBuild Body остается плоским и содержит только source key со значением/id;
- перед сохранением проверяется, что каждый мониторинговый класс из `source.entityClasses` или условия `className` имеет IP или DNS class attribute field, связанный с `interfaceAddressRules` или `hostProfiles[].interfaces`, и применимый `hostProfiles[]`; для фактической постановки на мониторинг также нужен явный `templateSelectionRules[]`, иначе converter пропустит событие с `no_host_profile_matched` или `no_template_rule_matched`;
- `eventRoutingRules[].eventType` уникален без учёта регистра. Для активных `hostProfiles[]` нужен включённый `create` или `update`. Для каждого включённого маршрута `create`, `update`, `delete` метод и шаблон должны соответствовать событию: `host.create` + `hostCreateJsonRpcRequestLines`, `host.update` + `hostUpdateJsonRpcRequestLines`, `host.delete` + `hostDeleteJsonRpcRequestLines`. Для `create` нужен `requiresZabbixHostId=false` без резервного поиска, для остальных `true` и `host.get` с `hostGetByHostJsonRpcRequestLines`. Подмена метода после рендеринга или расхождение с метаданными даёт `event_route_mismatch` до изменения Zabbix. Предпросмотр `update` учитывает исключения и шаблоны, но не читает живые привязки: `possibleMethods` перечисляет варианты, а не выполненные операции.
- блок `Профили мониторинга` отдельно управляет `hostProfiles[]`: оператор выбирает CMDBuild class, тип profile `Основной`/`Дополнительный`, IP/DNS leaf, режим IP/DNS, локальный профиль Zabbix `interfaces[]`. Удаление profile удаляет связанные profile/class-scoped rules, недостижимые `source.fields` и фактически удаляемые `source.entityClasses`; общие поля и поля, явно используемые literal `Model.Source("field")` в T4, сохраняются. Перед подтверждением UI показывает фактическое количество удаляемых элементов;
- [Администрирование → Маршруты событий](#маршруты-событий) управляет глобальными `eventRoutingRules[].publish` в общем черновике с профилями и правилами конвертации;
- добавление/модификация обычного conversion rule больше не создаёт `hostProfiles[]` скрыто и запрещена без выбранного существующего profile; если class не имеет применимого profile, logical control покажет риск `no_host_profile_matched`, а profile нужно создать в отдельном блоке; выбранный profile фиксирует CMDBuild class и отсекает несвязанные class attribute fields;
- дополнительный profile создается как отдельный fan-out profile с suffix `HostProfileName`, условием выбора по заполненному leaf или `delete`, собственным `interfaces[].valueField` и выбранным `interfaceProfileRef`; при update существующего profile UI переименовывает точные условия `hostProfile` в связанных rules;
- удаление profile в меню `Правила мониторинга -> Профили` удаляет `hostProfiles[]` и rules, явно ограниченные этим `hostProfile`; это не удаляет Zabbix host в управляемой системе;
- templates, groups, tags и другие selection rules назначаются только выбранному `hostProfile`: например, после создания profile `класс-профиль` в меню `Правила мониторинга -> Профили` выберите его в форме `Управление правилами конвертации` и добавьте `Правило template` с нужными условиями по полям этого класса (`description`, lookup, domain leaf и т.д.); такой rule обязан содержать ровно одно положительное условие `hostProfile = ...` в корневой ветке `И`, не может содержать `className` и не может читать поле другого CMDBuild class; счетчик `Назначения` считает только такие rules. Существующие selection rules без этого условия или со ссылкой на удалённый profile не мигрируются и не получают fallback: converter игнорирует их, а BFF блокирует validate/publish до исправления.
- имена классов CMDBuild нормализуются для UI: например, `NetworkDevice` и `Network device` считаются одним классом, а отображение предпочитает имя/описание из CMDBuild catalog.

«Правила мониторинга → Контроль правил» доступен редактору и администратору. Выберите сохранённые правила (по умолчанию) или текущий черновик и нажмите «Проверить правила». Черновик доступен после загрузки данных в профилях, правилах, маршрутах или общих настройках. Проверка показывает источник и версию проверенного документа, ошибки и предупреждения. Она не сохраняет файл и не меняет ревизию открытого черновика. Версия черновика до публикации может совпадать с версией файла.

Логический контроль правил конвертации:
- интерактивно не строит цепочки, а подсвечивает только отсутствующие элементы в CMDBuild/Zabbix источниках;
- для отсутствующих элементов выводятся checkbox;
- если класс есть в `source.entityClasses`, но не имеет применимого `hostProfiles[]`, раздел показывает это как ошибку rules и предлагает действие `Создать host profile`;
- если применимый `hostProfiles[]` уже есть, но его `interfaces[].valueField` указывает на raw reference id или другой неподходящий адресный field, раздел предлагает заменить его на class-scoped IP/DNS leaf;
- если template rule оставляет несовместимый набор Zabbix templates после применения `templateConflictRules`, раздел показывает критическую ошибку по этому rule и подсвечивает конфликтующие Zabbix templates;
- если в текущей UI-сессии уже загружены CMDBuild webhooks, раздел строит тот же rule-based webhook plan и показывает warning по отсутствующим managed webhooks или payload-полям, которые нужны rules, но не передаются webhook;
- кнопка `Применить выбранное` формирует исправленный rules JSON в памяти; для удалений используется проверка mixed rule, а создание недостающего `hostProfile` или замена address leaf добавляются в общий undo/redo поток;
- backend rules-файл и git при этом не изменяются.
- этот раздел не предназначен для интерактивной подсветки связей, а только для поиска отсутствующих классов, атрибутов и Zabbix-ссылок.

Настройка webhooks:
- доступна ролям `editor` и `admin`;
- один запрос `Загрузить в CMDB` принимает не более 100 операций; при превышении BFF отклоняет весь batch до обращения к CMDBuild;
- пользоваться этим разделом не обязательно: оператор может самостоятельно настроить webhooks в CMDBuild или использовать webhook-файлы, которые сохраняются при сохранении файла конвертации;
- `Загрузить из CMDB` читает текущие CMDBuild ETL webhooks через BFF и session-scoped CMDBuild credentials;
- после одной только загрузки из CMDB текущие webhooks показываются справочно; план create/update/delete строится отдельной командой `Проанализировать rules`;
- `Проанализировать rules` каждый раз заново читает актуальные conversion rules и CMDBuild catalog cache, считает conversion rules источником правды для webhook payload и строит `webhook requirements` по всем используемым source fields;
- желаемое состояние CMDBuild webhooks является производным артефактом `webhook requirements`: если rules начинают использовать leaf через lookup/reference/domain, в webhook payload добавляется только ближайший нужный CMDBuild placeholder для текущей карточки, а converter потом поднимает leaf по metadata `cmdbPath`;
- новые lifecycle webhook records всегда предлагаются с namespaced code `cmdbwebhooks2kafka-zabbix-host-<class>-<event>` как `Создать`, существующие свои records с отличающимся body/event/target/method/url/неавторизационными headers/active/language - как `Изменить`, свои старые short-code records `cmdbwebhooks2kafka-<class>-<event>` и любые другие owned `cmdbwebhooks2kafka-*`, которые больше не нужны по rules, - как `Удалить`; отличие только `headers.Authorization` в обычный create/update/delete-план не входит;
- если в существующем CMDBuild webhook отсутствуют payload-поля, которые нужны rules этого класса, summary, детали строки и причина операции показывают конкретные ключи payload и правила, из-за которых эти ключи нужны; без применения операции или ручного обновления webhook эти значения не попадут в Kafka event и не будут доступны converter-у;
- каждая строка таблицы может раскрыть payload: зеленым показывается добавляемое значение, красным удаляемое, черным актуальное значение;
- нажатие на значение в столбце `Действие` открывает блок деталей под этой же строкой; общий блок `Детали` находится под таблицей и использует ту же подсветку текста для current/desired/delete;
- кнопка `Редактировать` на строке открывает JSON конкретного webhook; сохранение правки меняет только текущий план, а для строки из загруженного CMDB создает выбранную `update`-операцию;
- при анализе rules для существующего webhook сохраняется уже загруженное body, а новые optional source fields добавляются только если они реально нужны правилам этого класса; это исключает массовые `Изменить` при добавлении независимого класса;
- при анализе существующего webhook UI не должен добавлять duplicate key с другим регистром или alias, например `OS` рядом с уже существующим `os`;
- `cmdbPath` с корневым классом другого класса, например `ДругойКласс.Атрибут1.Атрибут2`, не должен порождать placeholder в webhook текущего класса;
- удаление по умолчанию не выбирается автоматически, чтобы оператор явно подтвердил снятие старых managed webhooks;
- кнопка `Удалить выбранные` применяет только отмеченные операции `Удалить` и не отправляет операции `Создать`/`Изменить`; остальные изменения применяются через общую кнопку `Загрузить в CMDB`;
- `Undo`/`Redo` работают с выбором операций в текущей browser-сессии;
- `Undo`/`Redo` не откатывают уже выполненную команду `Загрузить в CMDB`, потому что она меняет управляемую систему;
- `Сохранить файл как` выгружает JSON-план webhooks через браузер и не меняет CMDBuild, backend rules-файл или git; token/password/secret/API key/Authorization значения в export заменяются на `XXXXX`;
- `Загрузить в CMDB` применяет только выбранные операции и действительно меняет CMDBuild records через REST v4 `/administration/etl/webhook/`, но сохраняет текущий `headers.Authorization` у существующих webhook; для смены токена есть отдельная команда `Синхронизировать Authorization`, которая меняет только этот заголовок у owned managed records и берет целевой header из `Cmdbuild:Webhooks:AuthorizationHeader` или `CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER`; backend ограничивает операции managed-префиксом `cmdbwebhooks2kafka-` и `managedIdentifier=cmdb2monitoring-zabbix-host-lifecycle`, а для `update`/`delete` перечитывает текущие CMDBuild webhooks и применяет действие только к своей найденной записи с тем же `code`.

Поддержанные env vars:

```bash
PORT=5090
MONITORING_UI_HOST=0.0.0.0
MONITORING_UI_SETTINGS_FILE=state/ui-settings.json
MONITORING_UI_USE_IDP=true
IDP_PROVIDER=SAML2
SAML2_METADATA_URL=https://idp.example/metadata
SAML2_ENTITY_ID=https://idp.example/entity
SAML2_SSO_URL=https://idp.example/sso
SAML2_SLO_URL=https://idp.example/slo
SAML2_IDP_CERT_PATH=/run/secrets/idp-signing.crt
SAML2_SP_ENTITY_ID=cmdb2monitoring-monitoring-ui
SAML2_ACS_URL=https://cmdb2monitoring.example/auth/saml2/acs
SAML2_SP_CERT_PATH=/run/secrets/sp.crt
SAML2_SP_PRIVATE_KEY_PATH=/run/secrets/sp.key
OAUTH2_AUTHORIZATION_URL=https://idp.example/oauth2/authorize
OAUTH2_TOKEN_URL=https://idp.example/oauth2/token
OAUTH2_USERINFO_URL=https://idp.example/oauth2/userinfo
OAUTH2_CLIENT_ID=cmdb2monitoring
OAUTH2_CLIENT_SECRET=<secret>
OAUTH2_REDIRECT_URI=https://cmdb2monitoring.example/auth/oauth2/callback
OAUTH2_SCOPES="openid profile email"
OAUTH2_LOGIN_CLAIM=preferred_username
OAUTH2_GROUPS_CLAIM=groups
LDAP_PROTOCOL=ldaps
LDAP_HOST=ad.example.local
LDAP_PORT=636
LDAP_BASE_DN=DC=example,DC=local
LDAP_BIND_DN=CN=cmdb2monitoring,OU=Service Accounts,DC=example,DC=local
LDAP_BIND_PASSWORD=<secret>
LDAP_USER_FILTER="(|(sAMAccountName={login})(userPrincipalName={login}))"
LDAP_GROUP_FILTER="(member={dn})"
CMDBUILD_BASE_URL=https://cmdbuild.example/cmdbuild/services/rest/v4
CMDBUILD_API_VERSION=v4
CMDBUILD_WEBHOOK_AUTHORIZATION_HEADER="Bearer <cmdbwebhooks2kafka-token>"
ZABBIX_API_ENDPOINT=https://zabbix.example/api_jsonrpc.php
ZABBIX_API_TOKEN=<secret>
RULES_FILE_PATH=rules/cmdbuild-to-zabbix-host-create.production-empty.json
MONITORING_UI_EVENTS_ENABLED=true
MONITORING_UI_KAFKA_BOOTSTRAP_SERVERS=kafka:29092
MONITORING_UI_KAFKA_SECURITY_PROTOCOL=SaslSsl
MONITORING_UI_KAFKA_SASL_MECHANISM=ScramSha512
MONITORING_UI_KAFKA_USERNAME=<secret>
MONITORING_UI_KAFKA_PASSWORD=<secret>
MONITORING_UI_DEBUG_LOGGING_ENABLED=false
MONITORING_UI_DEBUG_LOGGING_LEVEL=Basic
MONITORING_UI_LOGS_KAFKA_TOPIC=monitoring-ui-api.logs
# Development-only CSV override; do not use together with MONITORING_UI_EVENTS_TOPICS_JSON.
MONITORING_UI_EVENTS_TOPICS=cmdbuild.webhooks,zabbix.host.requests,zabbix.host.responses,zabbix.host.bindings
```

Runtime cache/state:
- `src/monitoring-ui-api/data/*.json` - catalog cache, не коммитить;
- `src/monitoring-ui-api/state/ui-settings.json` - persisted UI settings, не коммитить;
- `src/monitoring-ui-api/state/users.json` - local UI users с PBKDF2-SHA256 hash/salt, не коммитить;
- `src/monitoring-ui-api/state/bootstrap-*-password.txt` - одноразовые bootstrap password файлы, не коммитить.

### Стратегии обработки правил

В «Администрирование → Общее» выберите стратегию для каждого типа правил. В «Правила мониторинга → Профили» раскройте «Стратегии обработки правил» и оставьте «Наследовать» либо выберите другое поведение для конкретного профиля. Сохраните профиль в черновик. В редакторе рядом с приоритетом показаны действующий режим и его источник. «Сохранить и применить» публикует весь общий черновик. После публикации проверьте применение на панели.

В пределах одного профиля и типа конвертер проверяет правила в порядке возрастания `priority`: 10 раньше 20. Отсутствующий приоритет в JSON равен 1000. При равных числах сохраняется порядок в массиве JSON. При редактировании правила без изменения типа его позиция сохраняется. Для `firstMatch` раздел «Контроль правил» предупреждает об одинаковых приоритетах, но не блокирует сохранение.

`enabled: false` исключает правило из исполнения и проверки равных приоритетов. Если условие совпало, но результата нет (например, `hostStatusRef: "defaults.hostStatus"` без заданного статуса), «Контроль правил» показывает предупреждение, публикация разрешена. Конвертер продолжает поиск до первого непустого результата в `firstMatch` или собирает все непустые результаты в `allMatches`. Статус `0` не пустой.

| Стратегия | Пример: совпали правило 10 с шаблонами A и B и правило 20 с шаблоном C |
|---|---|
| Первое совпадение (`firstMatch`) | Выбраны A и B. Проверка правил шаблонов для этого профиля закончена. |
| Все совпадения (`allMatches`) | Выбраны A, B и C. |

Другие типы и профили обрабатываются независимо. В обоих случаях затем применяются дедупликация и `templateConflictRules`. При объединении одинаковых макросов, полей инвентаризации и однозначных тегов остаётся последнее значение. Отсутствие совпадений по шаблонам по-прежнему означает пропуск создания или обновления узла. Изменение стратегии не вызывает массовое обновление и не снимает шаблоны, уже привязанные к узлу: для снятия при обновлении нужен явный `templates_clear`.

Пример фрагмента JSON (остальные поля профиля опущены):

```json
{
  "selectionStrategies": { "templates": "firstMatch", "tags": "allMatches" },
  "hostProfiles": [
    { "name": "arm-main", "selectionStrategies": { "templates": "allMatches" } }
  ]
}
```

Режим определяется отдельно для каждого ключа: настройка профиля, затем общая, затем поведение по умолчанию. Наследование означает отсутствие ключа, не строку `inherit`. Миграция существующего файла не требуется.

- По умолчанию `allMatches`: `templates`, `hostGroups`, `tags`, `hostMacros`, `inventoryFields`, `maintenances`, `valueMaps`.
- Только `firstMatch`: `proxies`, `proxyGroups`, `interfaceProfiles`, `hostStatuses`, `tlsPskModes`. Выбор профиля интерфейса не ограничивает количество явно заданных `hostProfiles[].interfaces`.

Неизвестные типы, режимы и `allMatches` для однозначных типов не проходят проверку. Для диагностики `cmdbkafka2zabbix` в режиме `Basic` показывает профиль, тип, режим и число выбранных правил, в `Verbose` также индекс в массиве (с нуля), приоритет, результат и решение `continue` или `stop_first_match`. Значения атрибутов и содержимое правил в эти записи не включаются.

### Условия объекта и IPv4

Значения и шаблоны сравнений задаются строками. Подстановка `${Code}` в регулярное выражение экранируется как текст; внутри символьного класса `[...]` она запрещена. Для IPv4 проверяются также фиксированные октеты шаблона. Поля обеих сторон должны принадлежать классу профиля.

«Правила мониторинга → Управление правилами конвертации → Условия объекта → (?)» содержит примеры. Выберите профиль, затем слева атрибут его класса. Справа введите константу или начните с `${` для выбора значения из той же КЕ. Подстановки доступны для равно, не равно, обоих регулярных выражений и всех операций IPv4. У «Всегда», «Пусто» и «Заполнено» нет правой части.

- `DNSName = ${Code}.company.ru`: соединить код и текст, затем сравнить без учёта регистра.
- `${Name|Code}`: взять первое непустое значение. В `${Start}-${End}` нужны оба значения. Сохраняется само выражение, а не текущее содержимое карточки.
- `^${Code}-(DEV|TEST)[0-9]+$`: при `Code = srv.01` подходит `srv.01-DEV1`, но не `srvX01-DEV1`. Символы из атрибута экранируются. Введённый вручную текст остаётся регулярным выражением. Для игнорирования регистра начните с `(?i)`.

**IPv4.** Левое поле и вычисленное значение справа могут представлять один IP, подсеть, диапазон с включёнными границами или их смесь через пробелы и запятые. Примеры: `192.168.1.15`, `10.0.0.1-10.0.0.9`, `10.0.0.0/8, 192.168.1.1 172.16.0.0/16`, `${Network}/${Mask}`. Пробелы вокруг дефиса и косой черты не ставьте. Обычная маска `/255.255.255.0` означает `/24`, обратная `/0.0.0.63` означает `/26`. Маски непрерывные. Для неоднозначных крайних масок используйте только `/0` или `/32`. Адрес с префиксом приводится к сети. IPv6, обратный диапазон и октеты с ведущими нулями недопустимы.

| Оператор JSON | Обратная проверка | Что проверяется |
|---|---|---|
| `ipv4Equals` | `ipv4NotEquals` | Совпадение множеств без учёта повторов и порядка |
| `ipv4In` | `ipv4NotIn` | Все адреса слева входят в набор справа |
| `ipv4Contains` | `ipv4NotContains` | Все адреса справа входят в набор слева |
| `ipv4Intersects` | `ipv4NotIntersects` | Есть хотя бы один общий адрес |

Вложенность включает равенство. Набор `10.1.1.1,172.16.0.1` **не входит** целиком в `10.0.0.0/8`, но **пересекается** с ним. Если запрещён даже один адрес из сети, выбирайте «не пересекается».

Пример `when` в правиле назначения шаблона для профиля `server-main`:

```json
{
  "expression": {
    "operator": "all",
    "items": [
      { "operator": "equals", "field": "hostProfile", "value": "server-main" },
      { "operator": "ipv4In", "field": "ipAddress", "value": "${Network}/${Mask}" },
      { "operator": "regex", "field": "DNSName", "pattern": "^${Code}-(DEV|TEST)[0-9]+$" }
    ]
  }
}
```

В этом примере требуются оба сравнения (`all`). Для любой из альтернатив используйте `any`, для отрицания одного условия или группы — `not`. Ошибка в константе блокирует сохранение правила в редакторе и публикацию. Ошибочный IPv4 из карточки или отсутствующая подстановка дают неопределённый результат, даже под `not`. В `any` может сработать другая истинная ветвь. Если ни одно правило назначения шаблона не сработало, объект не ставится на мониторинг.

Правила используют ключи `source.fields` класса профиля и встроенный `Code`. После изменения атрибутов с любой стороны сравнения проверьте состав webhook в «Администрирование → Настройка webhooks», включая резервные атрибуты. Публикация правил не меняет CMDBuild автоматически. Перед публикацией новых операторов обновите и UI/BFF, и `cmdbkafka2zabbix`.

### Маршруты событий

В «Администрирование → Маршруты событий» включают обработку событий CMDBuild для всех профилей. Для просмотра сообщений Kafka используется другой раздел: «Обзор → События».

| Событие CMDBuild | Метод Zabbix в стартовом файле | Назначение |
|---|---|---|
| Создание (`create`) | `host.create` | Поставить новый объект на мониторинг при выполнении условий профиля и правил. |
| Изменение (`update`) | `host.update` | Обновить параметры связанного узла. |
| Удаление (`delete`) | Политика профиля | Ничего, отключить или удалить после проверки принадлежности. |

Переключение флажка само по себе не отправляет команду в Zabbix. При активных профилях оставьте включённым хотя бы один из маршрутов создания и изменения. Маршруты отбирают входящие события CMDBuild. При выключенном `create` включённый `update` по-прежнему может создать узел. При выключенном `update` изменения карточки не обрабатываются. Для `delete` и потери соответствия заданы [независимые политики](SYSTEM_ADMIN_GUIDE.md#жизненный-цикл-узла-zabbix).

**Сохранить и применить** публикует весь общий черновик. Проверьте список изменённых разделов перед подтверждением. Если вернуть флажки в исходное состояние и других изменений нет, кнопка снова станет неактивной. **Перезагрузить** перечитывает файл с сервера и после подтверждения заменяет весь черновик, включая правки профилей и правил. История правок доступна в редакторе правил конвертации.

При ошибке проверки или конфликте ревизий публикация не выполняется. Черновик остаётся в браузере. Если файл сохранён, но конвертер не подтвердил применение, проверьте диагностику правил на панели и используйте «Повторить применение» в «Управлении правилами конвертации». После подтверждения применения изменённых маршрутов можно перейти к анализу webhooks. Запись в CMDBuild не выполняется автоматически.

#### Почему недоступна публикация

1. **Роль.** `viewer` видит сохранённые маршруты без возможности их менять. `editor` и `admin` могут править общий черновик.
2. **Настройка сервера.** `RULES_ACTIVE_WRITE_ENABLED` задаётся при запуске `monitoring-ui-api` и переопределяет `Rules.ActiveWriteEnabled`. Базовое значение `false` запрещает публикацию и повторное применение даже администратору (HTTP 403, `rules_publish_disabled`). Такой режим подходит, если активные правила поставляются только через Git/CI/CD. В `deploy/compose.production.yml` явно задано `true`. Для локального запуска с записью из каталога `src/monitoring-ui-api` используйте `RULES_ACTIVE_WRITE_ENABLED=true npm run dev`. Изменение флага требует перезапуска UI, но само по себе не публикует правила.
3. **Состояние формы.** При разрешённой записи нужны загруженный черновик и несохранённые изменения. Дождитесь окончания текущей операции. Если не загрузились правила или каталог CMDBuild, устраните ошибку и нажмите «Перезагрузить».
4. **Файловая система.** Разрешение публикации не даёт процессу файловых прав. Для атомарной замены нужны чтение файла, запись в его каталог и доступный для записи mount. При включённой записи `/ready` проверяет создание временного файла в этом каталоге. При ошибке записи проверьте права процесса и настройки mount.

## Rules conversion model

`Model.*` в T4-шаблонах - это промежуточная модель `cmdbkafka2zabbix`, а не прямой объект CMDBuild или Zabbix.

Поддержанные группы данных:
- базовые поля: `EntityId`, `Code`, `ClassName`, `Host`, `VisibleName`, `HostProfileName`, `IpAddress`, `Description`, `OperatingSystem`, `ZabbixTag`, `EventType`;
- dynamic source fields: `Model.Field("fieldName")` читает поле из `source.fields` rules;
- Zabbix interfaces: `Interface` для обратной совместимости и `Interfaces` для нескольких `interfaces[]` в одном host;
- Zabbix host identity: technical `Host` и visible `VisibleName`;
- Zabbix host links: `Groups`, `Templates`, `Tags`;
- расширенные host параметры: `Status`, `ProxyId`, `ProxyGroupId`, `TlsPsk`, `Macros`, `InventoryFields`, `Maintenances`, `ValueMaps`.

Для прямого `host.create`/`host.update` live smoke должен подтверждать назначения technical host name, visible name, `Groups`, `Templates`, `Tags`, `Interfaces`, `Status`, `TlsPsk`, `Macros` и `InventoryFields` на самом Zabbix host. Для TLS/PSK Zabbix `host.get` подтверждает примененный mode (`tls_connect`, `tls_accept`), но не возвращает PSK secret и может не отдавать PSK identity. `Maintenances` и `ValueMaps` считаются отдельными Zabbix-операциями, пока они не добавлены в T4 host payload или отдельный worker.

`hostProfiles[]` в rules управляет двумя сценариями:
- один CMDB object -> один Zabbix host с несколькими `interfaces[]`, если несколько IP относятся к одному объекту мониторинга;
- один CMDB object -> несколько Zabbix hosts, если основной сервер и дополнительный profile object должны иметь разные host names, templates, groups или lifecycle.

Имена классов CMDBuild, attributes и source fields не являются ограничением кода. Оператор задает их в CMDBuild webhook body и rules: `source.fields`, `source.fields[].source`, `source.fields[].cmdbAttribute`, `source.fields[].cmdbPath`, `hostProfiles[].interfaces[].valueField`, selection rules и T4.

Активный demo/e2e файл `rules/cmdbuild-to-zabbix-host-create.json` сейчас собран из чистого dev starter под абстрактную тестовую модель `C2MTestCI`. Старые dev-классы `Computer`, `Notebook`, `PC`, `Server`, `tk` и старые поля `zabbixTag`, `iLo`, `iLo2`, `mgmt`, `mgmt2`, `interface`, `interface2`, `profile`, `profile2` в активный rules-файл больше не входят. Они могут встречаться только в документационных примерах как иллюстрация того, что продукт не привязан к конкретной CMDBuild/Zabbix модели.

Для `C2MTestCI` в demo/e2e rules настроены оба сценария multi-address обработки:
- основной profile `main` создает один Zabbix host: `ip_address` берется из `C2MTestCI.PrimaryIp`, `dns_name` берется из `C2MTestCI.DnsName`;
- `C2MTestCI.ExtraInterface1Ip` и `C2MTestCI.ExtraInterface2Ip` попадают как дополнительные SNMP `interfaces[]` того же Zabbix host;
- `C2MTestCI.AddressRef.AddressValue`, `C2MTestCI.Reference1.Reference2.LeafIp` и `C2MTestCI.{domain:C2MTestAddress}.AddressValue` проверяют reference/domain leaf-пути и тоже могут стать дополнительными interfaces, если selection rules разрешают их использовать;
- `C2MTestCI.SeparateProfile1Ip` и `C2MTestCI.SeparateProfile2Ip` создают отдельные Zabbix hosts с suffix `-separate-profile-1` и `-separate-profile-2`.

Webhook body для этой demo-схемы остается плоским: `ip_address`, `dns_name`, `ExtraInterface1Ip`, `ExtraInterface2Ip`, `SeparateProfile1Ip`, `SeparateProfile2Ip`, `AddressRef`, `Reference1`. Глубокие reference/domain/lookup пути хранятся в `source.fields[].cmdbPath`, а не разворачиваются в вложенный webhook JSON. Если в другой CMDBuild-модели реальные attributes называются иначе, можно либо оставить нейтральные source keys и связать их через `cmdbAttribute`/`cmdbPath`, либо назвать source keys так же, как attributes, и указать эти имена в `source.fields[].source`.
Переименование hostProfile меняет вычисляемое имя Zabbix host. Ранее созданные дополнительные hosts со старыми suffix автоматически не переименовываются; оператор должен удалить, отключить или мигрировать их отдельно.

Дополнительные SNMP interfaces используют порт `:161`; `main` с дополнительными SNMP interfaces получает `HP iLO by SNMP`, а отдельные `separate-profile-1`/`separate-profile-2` получают `Generic by SNMP`. Блок `templateConflictRules` в rules-файле удаляет `ICMP Ping` и agent-шаблоны, если выбран `HP iLO by SNMP` или `Generic by SNMP`, потому что эти SNMP-шаблоны уже содержат item key `icmpping` и заполняют inventory field `Name`.
На update через `host.get` микросервис передает `templates_clear`; `zabbixrequests2api` читает текущие linked templates через `selectParentTemplates` и очищает только реально привязанные конфликтующие templateid.

При `host.update` поля `groups[]`, `templates[]`, `tags[]`, `macros[]` и `inventory` применяются как слияние с текущим состоянием Zabbix host. `zabbixrequests2api` сначала читает текущий host, сохраняет внешние значения, которых нет в rules payload, и добавляет или переопределяет только значения, пришедшие из rules: группы по `groupid`, шаблоны по `templateid`, tags по паре `tag/value`, macros по `macro`, inventory по имени поля. `templates_clear` остается явной операцией удаления конфликтующих шаблонов и отфильтровывается только по реально привязанным templateid. `interfaces[]` специально не переводятся в режим слияния: их состав остается результатом правил, а writer только подставляет существующие `interfaceid` для корректного update.

Совместимость шаблонов Zabbix. Перед `host.create` и перед фактическим `host.update` после merge/fallback `zabbixrequests2api` при `Zabbix:ValidateTemplateCompatibility=true` читает выбранные templates через Zabbix `template.get` с `selectTemplateGroups`, `selectItems` и `selectDiscoveryRules`. Это 7+ контракт без deprecated subselects. Если итоговый набор templates содержит одинаковый item key, одинаковый LLD rule key или одинаковую inventory-привязку `inventory_link` в двух и более шаблонах, сервис возвращает ошибку `template_conflict`, ставит `zabbixRequestSent=false` и не вызывает `host.create/update`. В `errorMessage` перечисляются конфликтующий key или inventory link, имена/templateid шаблонов, действие по исправлению и ссылка на этот раздел: `PROJECT_DOCUMENTATION.md` / `PROJECT_DOCUMENTATION.en.md`, section `Zabbix template compatibility`. Исправление выполняется в rules: выбрать другой набор templates, добавить/исправить `templateConflictRules`, передать конфликтующий template в `templates_clear` для update или изменить сами templates в Zabbix.

Пример несовместимости templates: существующий Zabbix host `cmdb-server-srv13` имел agent-шаблон `Windows by Zabbix agent`, а update добавил `HP iLO by SNMP` для дополнительного SNMP interface. Zabbix отклонил `host.update`, потому что оба шаблона заполняют inventory field `Name` (`system.hostname` и `system.name`). Поэтому rules выбирают SNMP template как целевой и передают agent template в `templates_clear` для update fallback.

Ограничения по количеству IP:
- в коде `cmdbkafka2zabbix` нет отдельного числового лимита на `Model.Interfaces`: сервис рендерит столько interfaces, сколько выбрано правилами `hostProfiles[].interfaces`;
- фактический лимит конкретной поставки задается rules и плоским webhook body; текущая demo-схема как пример дает `main` основной IP/DNS и несколько дополнительных interface source fields, а `separate-profile-1` и `separate-profile-2` являются двумя отдельными дополнительными host profiles по одному IP каждый;
- в одном Zabbix host допустимо несколько interfaces, но для каждого Zabbix interface type должен быть только один основной interface с `main=1`; дополнительные interfaces того же type должны иметь `main=0`, иначе Zabbix может отклонить или некорректно применить payload;
- чтобы добавить еще один фиксированный IP в основной host, нужно добавить CMDBuild attribute, webhook field, `source.fields` и новый элемент `hostProfiles[].interfaces`; если это еще один SNMP interface, его профиль Zabbix interfaces[] должен быть не-main (`main=0`), кроме одного выбранного основного SNMP interface;
- чтобы добавить еще один отдельный monitoring profile, нужно добавить новый named source field и отдельный `hostProfile` с собственным suffix, например `separate-profile-3`; через первое меню `Правила мониторинга -> Профили` создается профиль, затем он выбирается в форме правила, а templates/groups/tags назначаются отдельными profile-bound rules с условиями объекта;
- произвольное или заранее неизвестное количество IP в одном поле webhook сейчас не поддерживается: текущая модель ожидает плоские именованные поля, а не массив адресов. Для безлимитного списка потребуется отдельное расширение контракта webhook/rules/T4, например массив interfaces или profiles с итерацией.

Пример настройки другой модели: если в конкретной CMDBuild-модели класс называется `КлассКЕ`, два дополнительных интерфейса называются `АтрибутИнтерфейс1`/`АтрибутИнтерфейс2`, а два адреса управления `АтрибутПрофиль1`/`АтрибутПрофиль2` нужно вынести в отдельные Zabbix hosts, в rules добавляются source fields для этих четырех attributes; `АтрибутИнтерфейс1`/`АтрибутИнтерфейс2` подключаются как дополнительные `hostProfiles[].interfaces` основного profile, а для `АтрибутПрофиль1`/`АтрибутПрофиль2` создаются два отдельных `hostProfiles[]` с собственными suffix, templates/groups/tags и lifecycle.

Поведение при пустых дополнительных адресах:
- если заполнен только `ip_address`, profile `main` все равно создает или обновляет основной host с одним agent interface;
- пустые `ExtraInterface1Ip` и `ExtraInterface2Ip` просто не попадают в `interfaces[]`; когда они позже появятся в update-событии, `main` сформирует update payload уже с дополнительными SNMP interfaces;
- пустые `SeparateProfile1Ip` и `SeparateProfile2Ip` на create/update не выбирают profiles `separate-profile-1` и `separate-profile-2`, поэтому отдельные hosts не создаются и запросы по ним не публикуются;
- новое значение `SeparateProfile1Ip` или `SeparateProfile2Ip`, появившееся только на update, обрабатывается как upsert: `zabbixrequests2api` выполняет `host.get`, при единственном совпадении служебного тега делает `host.update`, а при отсутствующем host валидирует `fallbackCreateParams` и делает `host.create`;
- если отдельный profile address очищен после того, как дополнительный host уже был создан, автоматического удаления нет: необходимо самостоятельно принять решение по соответствующему объекту мониторинга Zabbix, например оставить, отключить или удалить его отдельным процессом;
- delete-событие рассматривается отдельно для каждого активного профиля класса; отключение и удаление допускаются только по точному тегу принадлежности.

При наличии нескольких host profiles `cmdbkafka2zabbix` публикует несколько сообщений в `zabbix.host.requests.*`. State входного Kafka offset записывается только после успешной публикации всех сообщений по одному CMDB event.

Расширение rules для новых CMDBuild атрибутов возможно без изменения кода, если:
- атрибут уже приходит в webhook body;
- атрибут добавлен в `source.fields`;
- rules/T4 используют существующие механизмы `Model.Field(...)` или `Model.Source(...)`;
- для создания/обновления Zabbix host остается настроен IP или DNS через `interfaceAddressRules` или `hostProfiles[].interfaces`.

Для нового CMDBuild класса дополнительно нужны:
- класс в CMDBuild catalog и webhook-записи на нужные события;
- добавление класса в `source.entityClasses` или rule condition по `className`;
- обязательная связь IP/DNS class attribute field с Zabbix interface structure;
- применимый `hostProfiles[]` с условием на этот класс; без него событие будет пропущено converter как `no_host_profile_matched`;
- актуализированный CMDBuild catalog cache в UI через `CMDBuild Catalog -> Sync`.

Без переписывания микросервисов можно менять JSON rules:
- `source.fields` для уже приходящих CMDBuild атрибутов;
- `source.fields[].cmdbPath` для путей вида `Класс.АтрибутReference.АтрибутScalar`, `Класс.АтрибутReference1.АтрибутReference2.АтрибутScalar`, `Класс.АтрибутReference1.АтрибутReference2.АтрибутLookup` или `Класс.{domain:СвязанныйКласс}.АтрибутScalar`;
- regex validation и selection rules;
- `monitoringSuppressionRules`, когда по атрибутам экземпляра нужно осознанно отказаться от создания/обновления мониторинга;
- ссылки на существующие Zabbix host groups/templates/template groups/tags;
- T4 templates, если итоговый JSON-RPC остается валидным для Zabbix.

Переписывание микросервисов потребуется, если нужно добавить принципиально новый тип Zabbix API operation, новый способ чтения source payload или новую runtime-интеграцию.

## ELK logging

Пока ELK нет, каждый .NET-сервис и `monitoring-ui-api` пишут structured JSON logs в свой Kafka log topic и продолжают писать JSON logs в stdout/stderr.
Когда ELK появится:
- задать `ElkLogging:Mode=Elk` или включить `ElkLogging:Elk:Enabled`;
- заполнить `ElkLogging:Elk:Endpoint`, `Index`, `ApiKey`;
- при необходимости отключить Kafka log sink.

## Observability

Все backend-сервисы публикуют `GET /metrics` в Prometheus text format. Базовые метрики включают `cmdb2monitoring_service_started_at_seconds` и `cmdb2monitoring_events_total{service,name}`; `monitoring-ui-api` дополнительно публикует `cmdb2monitoring_queue_lag`, `cmdb2monitoring_queue_status`, `cmdb2monitoring_queue_threshold` и `cmdb2monitoring_queue_state_error` по текущей конфигурации `QueueMonitor`. Для `mode="Lag"` значение показывает отставание consumer pipeline по Kafka high watermark и worker state, для `mode="TopicDepth"` - глубину DLQ topic.

Операционные артефакты:
- `deploy/observability/prometheus/cmdb2monitoring-alerts.yml` - alert rules для отсутствующих метрик, queue lag/DLQ depth, auth failures, catalog sync failures, rules reload failures, DLQ publication и Zabbix request failures;
- `deploy/observability/grafana/cmdb2monitoring-dashboard.json` - dashboard для состояния сервисов, очередей и событий конвейера;
- `scripts/validate-observability.sh` - статическая проверка dashboard/rules и `scripts/live-smoke.mjs`.

Prometheus должен scrape-ить `/metrics` у `cmdbwebhooks2kafka`, `cmdbkafka2zabbix`, `zabbixrequests2api`, `zabbixbindings2cmdbuild` и `monitoring-ui-api`. Если Kafka недоступна для `monitoring-ui-api`, queue gauges остаются доступными, но `cmdb2monitoring_queue_status` становится `0` и `cmdb2monitoring_queue_state_error` равен `1`.

## Live smoke

Для live create/update/delete проверки используется guarded script:

```bash
node scripts/live-smoke.mjs --dry-run
node scripts/live-smoke.mjs --execute --code C2M-SMOKE-001 --confirm C2M-SMOKE-001
```

По умолчанию скрипт рассчитан на dev-контур: `C2MTestCI`, webhook `http://localhost:5080/webhooks/cmdbuild` и Zabbix `http://localhost:8081/api_jsonrpc.php`. Credentials не имеют встроенных значений: передайте API token или login/password через CLI либо `C2M_SMOKE_*` env. Production-like запуск требует явный `--environment prod`, тестовый `--code` с префиксом `C2M-SMOKE-` и `--confirm` с тем же значением. Скрипт проверяет `/ready`, reload rules, cleanup старого тестового host, `create`, `update`, `delete` webhook и подтверждает итоговое состояние через Zabbix API.

## Extended debug logging

Все backend-сервисы, включая Node.js `monitoring-ui-api`, поддерживают секцию `DebugLogging`:

```json
"DebugLogging": {
  "Enabled": false,
  "Level": "Basic"
}
```

Поддержанные уровни: `Basic` и `Verbose`. События расширенного режима пишутся через основной structured logging pipeline на уровне `Information`, поэтому попадают в Docker stdout/stderr, Kafka log topic при `ElkLogging:Mode=Kafka`, ELK при включенном ELK sink и в syslog, если Docker настроен с syslog logging driver.

`Basic` включает диагностическую трассу прохождения события между webhook, Kafka, converter, Zabbix API, обратной записью binding в CMDBuild и startup/runtime состоянием BFF, включая этапы чтения Event Browser и `eventReadId`. `Verbose` дополнительно пишет только безопасные metadata payload: размер, SHA-256 fingerprint и имена полей; исходные CMDB/Zabbix значения, `Authorization`, tokens, passwords, secrets, API keys, private keys и connection strings в него не попадают. Включать его нужно только на время диагностики.

Для диагностики ошибки вкладки Events временно задать `MONITORING_UI_DEBUG_LOGGING_ENABLED=true` и `MONITORING_UI_DEBUG_LOGGING_LEVEL=Basic`, пересоздать только `monitoring-ui-api`, повторить чтение проблемного topic и найти в stdout/stderr или внешнем log sink запись с `eventReadId` из ответа API. Запись `Event Browser Kafka read failed` содержит первичную Kafka error type/message и этап чтения. После получения данных вернуть `MONITORING_UI_DEBUG_LOGGING_ENABLED=false` и пересоздать `monitoring-ui-api`; worker-сервисы и Kafka ACL эта процедура не изменяет.

## Проверки перед commit/push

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

Для сравнения производительности стендов есть read-only baseline:

```bash
node scripts/perf-baseline.mjs --samples 25
```

Скрипт пишет `reports/perf-baseline-*.json` и измеряет типовые REST/JSON-RPC операции CMDBuild/Zabbix без изменения внешних систем. Baseline имеет смысл хранить как артефакт проверки конкретного стенда; при замене стенда старые числа пригодны только как ориентир, а не как строгий regression gate.

Smoke-проверки цепочки:
- `create`: CMDBuild -> Kafka -> Zabbix `host.create` -> response topic -> host есть в Zabbix;
- `update`: CMDBuild -> Kafka -> fallback `host.get -> host.update` -> response topic -> поля изменились в Zabbix;
- `update` с новым `profile`/`profile2`: CMDBuild -> Kafka -> fallback `host.get -> host.create` -> дополнительный host появился в Zabbix;
- `delete` при `onEntityDelete=delete`: CMDBuild -> Kafka -> проверка принадлежности через `host.get` -> `host.delete` -> response topic -> host удален из Zabbix;
- binding: успешный `host.create/update/delete` -> `zabbix.host.bindings.*` -> `zabbixbindings2cmdbuild` -> `zabbix_main_hostid` или карточка `ZabbixHostBinding` обновлены в CMDBuild.

Fast regression-набор `tests/cmdbresolver` входит в `./scripts/test-configs.sh` и не требует живых CMDBuild/Zabbix/Kafka. Он проверяет, что два последовательных update события с одним экземпляром resolver заново читают reference leaf cards и domain leaf cards, а lookup values перечитываются при `Cmdbuild:LookupCacheTtlSeconds=0` и переиспользуются при включенном TTL. Отдельный сценарий проверяет весь путь до converter output: обновленное domain leaf значение должно попасть в dynamic `groups[]` как host group с `createIfMissing=true`.

Проверка полноты редактора правил описана отдельно в `TEST_PLAN_MAPPING_EDITOR.md`. Для нее подготовлены воспроизводимые scripts:
- `node scripts/cmdbuild-demo-schema.mjs --apply` - создает абстрактную demo-модель под `CI` / `КЕ`;
- `node scripts/cmdbuild-demo-instances.mjs --apply` - создает карточки, каждая из которых описывает проверяемый сценарий.
- `node scripts/cmdbuild-demo-e2e.mjs --apply` - отправляет demo events через локальную цепочку webhook -> Kafka -> converter -> Zabbix API, проверяет Zabbix hosts и пишет отчет в `reports/`. Отчет читает из Zabbix назначенные `host`, `name`, `interfaces`, `groups`, `parentTemplates`, `tags`, `macros`, `inventory`, `status` и TLS mode.

Минимальный порядок демонстрации:
```bash
node scripts/cmdbuild-demo-schema.mjs --apply
node scripts/cmdbuild-demo-instances.mjs --apply
node scripts/cmdbuild-demo-e2e.mjs --apply
```

`--cleanup-zabbix` у E2E опционален и удаляет только старые demo-hosts `cmdb-c2mtestci-*`; если удаление выполняется вручную, флаг не нужен.

Базовый live E2E проверяет host payload, который реально применяется текущим create/update runner. `proxy`/`proxy group` требуют отдельной подготовки proxy objects в Zabbix, а `maintenance` и `value maps` требуют dedicated Zabbix API operations или отдельного catalog setup, поэтому они остаются отдельными тестовыми сценариями.

Файл `rules/cmdbuild-to-zabbix-host-create.json` остается demo/e2e-набором правил только для dev-проверок. Базовый dev-набор построен вокруг абстрактной тестовой модели `C2MTest*`, но в ходе проверки в него можно добавлять любые конкретные классы текущего CMDBuild catalog: это не ограничение продукта и не признак жесткой привязки к именам модели. Для каждого такого класса должны быть заполнены `source.entityClasses`, source field для IP/DNS leaf, применимый `hostProfiles[]` и webhooks. Production Compose принудительно задает `CONVERSION_RULES_FILE_PATH=rules/cmdbuild-to-zabbix-host-create.production-empty.json` для converter и UI; customer deployment должен заменить его только подготовленным customer rules-файлом. Чистый dev starter лежит рядом: `rules/cmdbuild-to-zabbix-host-create.dev-empty.json`; он создан из пустого installation profile, но уже указывает `cmdbuild.webhooks.dev` и `http://localhost:8081/api_jsonrpc.php`. Оба starter-файла безопасны для запуска как no-op: routes имеют `publish=false`, а оператор должен заполнить классы, source fields, host profiles, Zabbix catalog IDs, T4 templates и включить публикацию только после проверки. Чтобы работать именно с пустым dev starter, его нужно загрузить в UI или указать в `Rules.RulesFilePath` через config/env или `Runtime-настройки`.

В UI раздела `Правила` кнопка `Создать пустой` формирует такой starter из текущего окружения: endpoint Zabbix, topic CMDBuild events, справочники Zabbix и компактный снимок CMDBuild metadata берутся из runtime config/catalog cache. Если CMDBuild cache не содержит классы/атрибуты или Zabbix cache не содержит host groups/templates, backend возвращает ошибку и starter не создается. Сгенерированный JSON попадает в область локального файла и сохраняется только через браузер; публикация в git выполняется оператором вне приложения.

## Git и артефакты

В один коммит должны попадать связанные изменения:
- код;
- конфиги;
- `TZ_cmdb2monitoring.txt`;
- английские companion-документы для неархитектурной документации;
- `aa/`;
- проверки/тесты;
- документация.

Не коммитить:
- `bin/`, `obj/`;
- `state/`;
- `.dotnet/`, `.nuget/`;
- `.env*`;
- runtime caches и production secrets.

# Восстановление Kafka и применение правил

`cmdbkafka2zabbix` возобновляет чтение по committed offset consumer group Kafka; локальный state предназначен для диагностики и не переопределяет offset. Если committed offset отсутствует, применяется `Kafka:Input:AutoOffsetReset`. Перед обновлением проверьте committed offsets группы. Обработка at-least-once: сбой после публикации результата и до commit может привести к повтору, поэтому downstream должен обрабатывать повторы идемпотентно.

`Kafka:Input:EnableAutoCommit` должен быть `false`: при включённом auto-commit converter не запустится, поскольку offset подтверждается только после обработки события.

Kafka readiness проверяет metadata и watermark назначенных partition; сбой проверки отражается в readiness и structured log без секретов. Доступность producer и успешную обработку события эта проверка не гарантирует.

Маршруты в интерфейсе отображают сохранённый файл. До подтверждения SHA converter их применение не подтверждено. Явная перезагрузка общего draft предупреждает о потере несохранённых изменений. При частичном выполнении batch webhook ответ содержит уже выполненные операции; перед повтором перечитайте список в CMDBuild. Токены в результат не включаются.

Панель различает совпадение SHA файла и полноту применения правил. `rules_not_fully_applied` означает, что converter исключает правила без обязательного профиля, с неизвестным либо отключённым профилем; исправьте указанные коллекцию и индекс и повторно примените файл. `rules_diagnostics_unavailable` означает, что полнота не подтверждена, например из-за старой версии converter. Исключённые правила не выполняются.

## Имена узлов Zabbix

### Какое имя настраивать

В «Правила мониторинга» → «Профили» выберите класс CMDBuild и откройте «Имя узла Zabbix». Кнопка **(?)** открывает справку с примерами.

- **Техническое имя** (`host`) — уникальное имя узла в Zabbix. Если отчёты ожидают DNS-имя, которое хранится в атрибуте КЕ `brlCIName`, задайте `${brlCIName|Code}`. Конвертер не добавит префикс или имя класса. Источник узла можно обозначить правилом тега.
- **Видимое имя** (`name`) показывается в интерфейсе Zabbix. «Одинаковые имена» копирует уже вычисленное техническое имя. Снимите флажок для отдельного выражения, например `Сервер ${Code}`.
- **Идентификатор** (`hostid`) связывает КЕ с конкретным узлом при обновлении и удалении. Изменение имени не меняет эту связь. **IP/DNS интерфейса** задаёт адрес подключения для мониторинга и настраивается отдельно. Подстановка DNS-имени в `host` не меняет адрес интерфейса и не выполняет DNS-запрос.

### Как составить выражение

В новом профиле по умолчанию оба имени равны значению `${Code}`. Введите `${` в любой позиции строки. Список показывает атрибуты выбранного класса и их описания, если они есть в каталоге. Набор части имени сужает список без учёта регистра. Выберите атрибут мышью или стрелками ↑/↓ и нажмите Enter или Tab. Редактор закроет скобку. Esc закрывает подсказки без вставки. Чтобы добавить резервный атрибут, поставьте курсор **перед** `}` и введите `|`.

При обработке события конвертер получает значения атрибутов КЕ. В каждой подстановке он проверяет их слева направо, убирает пробелы по краям и выбирает первое непустое значение. Если ни одно не найдено, всё имя считается пустым, даже если есть текст вне скобок. Затем конвертер соединяет текст и результаты подстановок, убирает крайние пробелы и проверяет оба имени. Резерв срабатывает на отсутствие или пустоту, а не на недопустимые символы либо конфликт имён.

Примеры для `Code = R4B0354997`, `brlCIName = pc-001`:

| Выражение | Результат |
|---|---|
| `${Code}` | `R4B0354997` |
| `${brlCIName}` | `pc-001` |
| `${brlCIName\|Code}` | `pc-001` |
| `${brlCIName\|Code}`, если `brlCIName` пуст или отсутствует | `R4B0354997` |
| `srv-${Code}` | `srv-R4B0354997` |
| `${brlCIName}.company.ru` | `pc-001.company.ru` |
| `${brlCIName}-${Code}` | `pc-001-R4B0354997` |

Выражение ограничено 512 символами. Внутри скобок используются имена атрибутов из латинских букв, цифр и подчёркиваний, разделённые `|` без пробелов. Результат для каждого имени — от 1 до 128 символов. Техническое имя допускает латинские буквы, цифры, пробел, точку, дефис и подчёркивание. Видимое имя допускает кириллицу, но не управляющие символы.

### Сохранение и обработка событий

1. В существующем профиле прежний шаблон действует до включения конструктора. Проверьте привязку `zabbix_main_hostid` для основного профиля или `ZabbixHostBinding` для дополнительного. Убедитесь, что webhook передаёт используемые атрибуты; при изменении их набора обновите webhook.
   При экспорте через «Сохранить файл как» и автоматической настройке webhook учитываются все атрибуты технического и видимого имён, резервные значения и подстановки в условиях. Одноимённые атрибуты разных классов имеют раздельные ключи в `source.fields`.
2. Нажмите «Создать профиль» или «Сохранить профиль». Это изменит общий черновик. В «Администрирование → Общее» проверьте флажок «Переименовывать существующие узлы» (по умолчанию включён, действует на весь документ правил). Нажмите «Сохранить и применить» и проверьте применение на панели. Публикация сама по себе не переименовывает узлы: нужен следующий подходящий входящий запрос от CMDBuild.
3. При создании всегда используются рассчитанные имена. Если хотя бы одно некорректно, создание пропускается (`invalid_host_name`). При обновлении с отключённым переименованием или некорректным именем оба имени остаются прежними; остальные изменения могут примениться. Без привязки поиск выполняется по служебному тегу, а не по новому имени. При отсутствии совпадения `update` может создать узел независимо от настройки переименования.
4. Для нескольких профилей одной КЕ задайте разные имена. Совпадение технических имён в одном событии может привести к пропуску конфликтующих профилей (`host_name_profile_conflict`). Если при проверке через `host.get` техническое или видимое имя уже принадлежит другому узлу, запись отклоняется (`host_name_conflict`).
