# Схема развертывания

Окружение разработки в требованиях не обязательно, но текущие dev-настройки зафиксированы для повторяемости проверки.

## Dev-контур

| Узел | Артефакты | Сетевые адреса |
| --- | --- | --- |
| Workstation/Dev host | `cmdbwebhooks2kafka` | bind `0.0.0.0:5080`, local `http://localhost:5080`; CMDBuild target is deployment-owned and depends on its reachable network |
| Workstation/Dev host | `cmdbkafka2zabbix` | `http://localhost:5081` |
| Workstation/Dev host | `zabbixrequests2api` | `http://localhost:5082` |
| Workstation/Dev host | `zabbixbindings2cmdbuild` | `http://localhost:5083` |
| Workstation/Dev host | `cmdbdependencies2kafka` | `http://127.0.0.1:5084` |
| Workstation/Dev host | Node.js frontend/BFF `monitoring-ui-api` | `http://localhost:5090` |
| Docker host | Kafka | host `localhost:9092`, docker network `kafka:29092` |
| Docker host | CMDBuild | `http://localhost:8090/cmdbuild` |
| Docker host | Zabbix | UI `http://localhost:8081`, API `/api_jsonrpc.php` |
| External/Future | IdP / MS AD | SAML2/OAuth2 over HTTPS `:443`, LDAP `:389` или LDAPS `:636` |
| Future | ELK | Endpoint будет задан через `ElkLogging` |

## Совместимость Dev-контура

| Компонент | Подтвержденная версия | Контракт |
| --- | --- | --- |
| CMDBuild | `4.2.x` | REST API v4, webhook JSON |
| Zabbix | `7.0.25` | JSON-RPC `/api_jsonrpc.php`, host/catalog methods |
| Kafka | `3.9.2` | Kafka protocol, KRaft/PLAINTEXT в dev |
| CMDBuild DB | PostgreSQL `17.9` + PostGIS `3.5.x` | Внутренняя БД CMDBuild; наши сервисы не подключаются напрямую |
| Zabbix DB | PostgreSQL `16.13` | Внутренняя БД Zabbix; наши сервисы не подключаются напрямую |
| .NET | SDK `10.0.203`, target `net10.0` | Сборка и запуск .NET-сервисов |
| Node.js | `>=22` | `monitoring-ui-api` |
| Node.js | Требование `>=22.13`, `node:sqlite` | `cmdbdependencies2kafka`, `node:22-alpine` или подготовленная база |

Для test/prod допускается перенос на другие patch/minor версии только после проверки контрактов: CMDBuild REST v4/webhook, Zabbix JSON-RPC, Kafka protocol/security, catalog sync и smoke create/update/delete.

## Целевые контуры

### Тест ИТ

| Узел | Артефакты | Сетевые адреса |
| --- | --- | --- |
| Application host или Kubernetes namespace | `cmdbwebhooks2kafka` | HTTP `:5080`, внешний URL для CMDBuild `/webhooks/cmdbuild` |
| Application host или Kubernetes namespace | `cmdbkafka2zabbix` | HTTP health `:5081` |
| Application host или Kubernetes namespace | `zabbixrequests2api` | HTTP health `:5082` |
| Application host или Kubernetes namespace | `zabbixbindings2cmdbuild` | HTTP health `:5083` |
| Application host или Kubernetes namespace | `monitoring-ui-api` | HTTP/HTTPS `:5090` или ingress `:443` |
| Kafka cluster | Topics без `.dev` или с суффиксом контура | Kafka bootstrap `:9092` или TLS/SASL listener `:9093` |
| CMDBuild test | CMDBuild UI/API | HTTP/HTTPS `:8090` или ingress `:443` |
| Zabbix test | Zabbix UI/API | HTTP/HTTPS `:8081` или ingress `:443`, API `/api_jsonrpc.php` |
| IdP test | SAML2/OAuth2 IdP или MS AD LDAP/LDAPS | HTTPS `:443`, LDAP `:389`, LDAPS `:636` |
| ELK test | Log storage | HTTPS `:9200` или Kafka shipper по `:9092/:9093` |

### Бизнес Тест

| Узел | Артефакты | Сетевые адреса |
| --- | --- | --- |
| Application host или Kubernetes namespace | Микросервисы и `monitoring-ui-api` | Те же порты приложений `:5080/:5081/:5082/:5083/:5090`, внешний доступ через ingress `:443` |
| Kafka cluster | Business-test topics | Kafka `:9092` plaintext только при явном разрешении, иначе TLS/SASL `:9093` |
| CMDBuild business-test | Источник карточек | HTTP/HTTPS endpoint CMDBuild `:8090/:443` |
| Zabbix business-test | Целевая система мониторинга | HTTP/HTTPS API `:8081/:443` |
| IdP business-test | Единая авторизация / MS AD | HTTPS `:443`, LDAP `:389`, LDAPS `:636` |
| ELK business-test | Централизованные логи | HTTPS `:9200` |

### Продуктив

| Узел | Артефакты | Сетевые адреса |
| --- | --- | --- |
| Production application platform | Микросервисы и `monitoring-ui-api` | Внутренние health-порты `:5080/:5081/:5082/:5083`, внешний frontend ingress `:443` |
| Production Kafka | Production topics | Только защищенные listeners, обычно TLS/SASL `:9093`; конкретный порт задается конфигом Kafka |
| Production CMDBuild | Webhook source и catalog API | HTTPS `:443` |
| Production Zabbix | JSON-RPC API | HTTPS `:443` |
| Production IdP / MS AD | SAML2/OAuth2 или LDAP/LDAPS | HTTPS `:443`, LDAP `:389`, LDAPS `:636` |
| Production ELK | Log storage | HTTPS `:9200` или утвержденный порт лог-шиппера |

### Пересчёт зависимостей в Тест ИТ, Бизнес Тест и Продуктиве

Проверка шаблонов ниже не подтверждает конфигурацию площадки. Перед вводом в эксплуатацию выполните [проверку маршрута логов](../SYSTEM_ADMIN_GUIDE.md#зоны-ответственности) с итоговой моделью Compose. Обновляйте компоненты одновременно после завершения отправленных запросов, с резервной копией SQLite/WAL, без сброса Kafka offsets.

Базовый Compose запускает одну реплику `cmdbdependencies2kafka` и настраивает маршруты ingress и конвертера. В `production.env` или хранилище секретов обязателен отдельный `DEPENDENCIES_ADMIN_TOKEN`. При обновлении перенесите прежние overrides из `dependencies.env` без выбора профиля. Для удаления при потере соответствия `zabbixrequests2api` обращается к тому же внутреннему API (OAPI11, POST `http://cmdbdependencies2kafka:8080/admin/lifecycle/{command}`, dev `:5084`), использует серверные `DEPENDENCIES_URL` и `DEPENDENCIES_ADMIN_TOKEN`. До включения пересчёта настройте [ACL Kafka](maps/kafka-access-map.md). Проверка без запуска:

Для OAPI13 разрешите исходящий HTTPS от worker к корпоративному PAM при ссылках на секреты. Доверенный CA должен быть доступен Node.js. В журналах прокси исключите query string (там может быть токен). После ротации перезапустите worker. При `LOGS_ENABLED=true` доступ нужен и при выключенном пересчёте.

```bash
docker compose --env-file deploy/production.env -f deploy/compose.production.yml config -q
node scripts/validate-dependencies-runtime.mjs
```

- `deploy/dockerfiles/cmdbdependencies2kafka.Dockerfile`: `gkm-runtime-canonical` для CI, `gkm-runtime` для локальной непроверенной сборки. Для поставки сверять digest, OCI labels и `/health`. На хосте не нужны npm и .NET SDK.
- Для этого worker допустима подготовленная база с Node ≥22.13, npm, `node:sqlite`, `groupadd` и `useradd`, например `docker build --target gkm-runtime --build-arg NODE_RUNTIME_IMAGE=node:22-bookworm-slim -f deploy/dockerfiles/cmdbdependencies2kafka.Dockerfile -t cmdbdependencies2kafka:local .`. На Alpine при отсутствии этих утилит требуется доступ к репозиторию пакетов для установки `shadow`. Healthcheck использует сам Node. Стадии зависимостей нужен доступ к разрешённому npm registry.
- Один процесс UID/GID `10001:10001`. Новый том наследует права `/app/state` из образа. Для существующего тома проверить владельца и доступ на запись. SQLite создаёт схему автоматически; резервировать согласованную копию БД с учётом WAL. Не делить том между репликами. Общий каталог правил `/app/rules` подключён только для чтения.
- Только доверенная сеть: BFF `:5090` → `http://cmdbdependencies2kafka:8080` (H1, OAPI11); Prometheus → `:8080/metrics` (M1). Не публиковать `/admin` через ingress. Для шифрования внутри сети использовать защищённый транспорт платформы. Дополнительного host port нет.
- Доверие Docker daemon к registry `:443` проверяется отдельно от TLS Node. KafkaJS → bootstrap и advertised listeners `:9093`: доверенная база Node либо `KAFKA_SSL_CA_LOCATION` (читаемый PEM в подготовленном образе/защищённом ro-mount). Fetch → CMDBuild REST v4 `:443`: доверенная база Node. Для единого CA задать `NODE_EXTRA_CA_CERTS` в подготовленной базе. Проверка: успешная синхронизация индекса (CMDBuild), готовность consumer и прохождение контрольного события (Kafka).
- Проверьте `GET /health`, `GET /ready`, `GET /metrics` на `:8080` и структурированные логи. Свежая БД: `dependency_processing_enabled 0`, consumer выключен, `/ready` отвечает 200. После включения в UI подтвердите `dependency_index_ready 1` и AAPI5 → AAPI6 → AAPI7/AAPI2 в журнале. Для отключения используйте тот же переключатель без остановки контейнера. При рестарте сохраняйте том SQLite.

## Общие требования для Test/Prod

Для тестового и продуктивного контуров требуется:
- отдельные Kafka topics без `.dev`;
- secrets через переменные окружения или secret storage;
- внешний процесс создания Kafka topics;
- отдельные service accounts для CMDBuild webhook, Kafka и Zabbix API;
- отдельная CMDBuild service account для `cmdbkafka2zabbix` lookup/reference/domain resolver и чтения `zabbix_main_hostid`/`ZabbixHostBinding`, если rules используют `source.fields[].cmdbPath` или stage 2 direct hostid lookup;
- отдельная CMDBuild service account для `zabbixbindings2cmdbuild` с правом записи `zabbix_main_hostid` в участвующие карточки и create/update/read на `ZabbixHostBinding`;
- для `monitoring-ui-api` операторы вводят CMDBuild credentials на сессию; для catalog sync достаточно read-only metadata/card/relation прав, а для применения `Настройка webhooks` нужны read и create/update/delete или эквивалентные modify-права на CMDBuild ETL/webhook records `/etl/webhook/`;
- Bearer token для `cmdbkafka2zabbix` rules reload endpoint задается как secret/env и совпадает с `monitoring-ui-api` `Services:HealthEndpoints[].RulesReloadToken`; при отдельном `RulesStatusToken` UI передает его через `Services:HealthEndpoints[].RulesStatusToken`;
- для `monitoring-ui-api` не задаются постоянные CMDBuild/Zabbix login/password; при необходимости оператор вводит их на сессию, либо задается read-only `ZABBIX_API_TOKEN`;
- публичный URL `monitoring-ui-api` должен совпадать с SAML2 `AcsUrl`/`SloCallbackUrl` и OAuth2 `RedirectUri`, если включены эти провайдеры;
- IdP должен знать SP metadata из `/auth/saml2/metadata` для SAML2 или OAuth2 client redirect URI для OAuth2/OIDC;
- только при режиме `MS AD` должна быть сетевая связность от `monitoring-ui-api` к domain controllers по `:389` или `:636`; bind DN/password задаются через secret/env или меню `Авторизация`;
- для IdP не требуется LDAP. Для OIDC нужны JWKS и token endpoints, для источника UserInfo также UserInfo endpoint. Укажите разрешённые имена хостов в `MONITORING_UI_OUTBOUND_ALLOWED_HOSTS`.
- выделенный ELK endpoint.

## Сетевая связность

| Откуда | Куда | Протокол |
| --- | --- | --- |
| CMDBuild `:8090` | cmdbwebhooks2kafka `:5080` | HTTP POST `/webhooks/cmdbuild` через `http://cmdbwebhooks2kafka:8080` в dev |
| Browser | monitoring-ui-api `:5090` | HTTP |
| monitoring-ui-api `:5090` | IdP/MS AD `:443/:80/:636/:389` | SAML2 Redirect/POST, OAuth2 Authorization Code, LDAP bind/search |
| monitoring-ui-api `:5090` | CMDBuild REST API `:8090` | HTTP |
| monitoring-ui-api `:5090` | Zabbix API `:8081` | HTTP JSON-RPC |
| monitoring-ui-api `:5090` | .NET services health endpoints `http://<compose-service>:8080/health` | HTTP внутри Compose network; localhost ports только dev |
| monitoring-ui-api `:5090` | cmdbkafka2zabbix `http://cmdbkafka2zabbix:8080/admin/rules-validate` | HTTP POST кандидата с токеном reload, проверка схемы и SHA-256 до записи |
| monitoring-ui-api `:5090` | cmdbkafka2zabbix `http://cmdbkafka2zabbix:8080/admin/reload-rules` | HTTP POST с Bearer token внутри Compose network |
| monitoring-ui-api `:5090` | cmdbkafka2zabbix `http://cmdbkafka2zabbix:8080/admin/rules-status` | HTTP GET с Bearer token внутри Compose network; UI сравнивает `contentSha256` с active rules |
| monitoring-ui-api | Kafka `localhost:9092` / `kafka:29092` | Kafka protocol, read-only Events |
| cmdbwebhooks2kafka `:5080` | Kafka `:9092` | Kafka protocol |
| cmdbkafka2zabbix `:5081` | Kafka `:9092` | Kafka protocol |
| cmdbkafka2zabbix `:5081` | CMDBuild REST API `:8090` | HTTP для lookup/reference/domain resolver по `cmdbPath` |
| cmdbkafka2zabbix | Git repository/working copy | local FS или git |
| zabbixrequests2api `:5082` | Kafka `:9092` | Kafka protocol |

`scripts/smoke-rules-artifact-contract.sh` собирает UI, конвертер и writer, запускает изолированный Kafka без публикации портов и HTTP-имитатор Zabbix `mock:8081`. Сценарий проверяет отказ валидации без токена и при ошибках схемы, публикацию с подтверждением SHA-256, выбор первого шаблона при равных приоритетах, диагностику файла и DLQ. Повтор одного запроса создания должен дать один вызов `host.create` и два события одной привязки. Записи в реальные CMDBuild и Zabbix не выполняются.
| zabbixrequests2api `:5082` | Zabbix API `:8081` | HTTP JSON-RPC |
| zabbixbindings2cmdbuild `:5083` | Kafka `:9092` | Kafka protocol |
| zabbixbindings2cmdbuild `:5083` | CMDBuild REST API `:8090` | HTTP для записи binding-ов |
| Микросервисы | ELK `:9200` или Kafka log topics `:9092/:9093` | HTTP/Kafka |
