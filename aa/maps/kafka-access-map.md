# Карта доступов Kafka

| Topic dev | Topic base/prod | Information flows | Producer | Consumer | Данные | Auth текущий dev |
| --- | --- | --- | --- | --- | --- | --- |
| `cmdbuild.webhooks.dev` | `cmdbuild.webhooks` | AAPI0, AAPI3, AAPI6 | cmdbwebhooks2kafka, cmdbdependencies2kafka | cmdbkafka2zabbix, cmdbdependencies2kafka, monitoring-ui-api read-only | Прямое событие или update корня с triggerType=dependency, recalculationId и correlationId | Plaintext |
| `zabbix.host.requests.dev` | `zabbix.host.requests` | AAPI1, AAPI3 | cmdbkafka2zabbix | zabbixrequests2api, monitoring-ui-api read-only | Zabbix JSON-RPC; только dependency: Kafka headers recalculationId, attemptId (UUID на конвертацию), requestId (UUID на запрос) | Plaintext |
| `zabbix.host.responses.dev` | `zabbix.host.responses` | AAPI2, AAPI3 | zabbixrequests2api | cmdbdependencies2kafka, monitoring-ui-api read-only | Ответ writer; для dependency в JSON: recalculationId, attemptId, requestId и success | Plaintext |
| `zabbix.host.bindings.dev` | `zabbix.host.bindings` | AAPI4, AAPI3 | zabbixrequests2api | zabbixbindings2cmdbuild, monitoring-ui-api read-only | CMDBuild card/profile -> Zabbix hostid binding event | Plaintext |
| `cmdbwebhooks2kafka.logs.dev` | `cmdbwebhooks2kafka.logs` | L0, AAPI3 | cmdbwebhooks2kafka | monitoring-ui-api read-only, будущий ELK shipper | Structured logs | Plaintext |
| `cmdbkafka2zabbix.logs.dev` | `cmdbkafka2zabbix.logs` | L0, AAPI3 | cmdbkafka2zabbix | monitoring-ui-api read-only, будущий ELK shipper | Structured logs | Plaintext |
| `zabbixrequests2api.logs.dev` | `zabbixrequests2api.logs` | L0, AAPI3 | zabbixrequests2api | monitoring-ui-api read-only, будущий ELK shipper | Structured logs | Plaintext |
| `zabbixbindings2cmdbuild.logs.dev` | `zabbixbindings2cmdbuild.logs` | L0, AAPI3 | zabbixbindings2cmdbuild | monitoring-ui-api read-only, будущий ELK shipper | Structured logs | Plaintext |
| `monitoring-ui-api.logs.dev` | `monitoring-ui-api.logs` | L0, AAPI3 | monitoring-ui-api | monitoring-ui-api read-only, будущий ELK shipper | Structured UI/BFF logs | Plaintext |
| `cmdbuild.dependencies.dev` | `cmdbuild.dependencies` | AAPI5, AAPI3 | cmdbwebhooks2kafka | cmdbdependencies2kafka, monitoring-ui-api read-only | Связанные карточки | Plaintext |
| `cmdbuild.dependency.results.dev` | `cmdbuild.dependency.results` | AAPI7, AAPI3 | cmdbkafka2zabbix | cmdbdependencies2kafka, monitoring-ui-api read-only | Сводка JSON: recalculationId, attemptId, requestIds (массив UUID), published, skipped, reasons, correlationId | Plaintext |
| `cmdbuild.dependencies.dlq.dev` | `cmdbuild.dependencies.dlq` | AAPI8, AAPI3 | cmdbdependencies2kafka | monitoring-ui-api read-only | Ошибки после исчерпания попыток; до подтверждения Kafka запись остаётся в SQLite (dependency_dlq_depth) | Plaintext |
| `cmdbdependencies2kafka.logs.dev` | `cmdbdependencies2kafka.logs` | L1, AAPI3 | cmdbdependencies2kafka | monitoring-ui-api read-only, сборщик | Структурированные логи при `LOGS_ENABLED=true` | Plaintext |

## ACL пересчёта зависимостей

Kafka dev `:9092` и production SASL/TLS `:9093`. Имена `.dev` задаются явно. Привязка principal и число партиций: Требует согласования. До включения создать темы и выдать права на конкретные ресурсы, без `CREATE`:

| Сервис | Ресурс | Права |
| --- | --- | --- |
| cmdbwebhooks2kafka | `cmdbuild.dependencies` (AAPI5) | WRITE, DESCRIBE |
| cmdbkafka2zabbix | `cmdbuild.dependency.results` (AAPI7) | WRITE, DESCRIBE |
| cmdbdependencies2kafka | `cmdbuild.webhooks`, `cmdbuild.dependencies`, `cmdbuild.dependency.results`, `zabbix.host.responses` (AAPI0, AAPI5, AAPI7, AAPI2) | READ, DESCRIBE |
| cmdbdependencies2kafka | группа `cmdbdependencies2kafka` (`DEPENDENCIES_GROUP_ID`), не группа конвертера | READ, DESCRIBE |
| cmdbdependencies2kafka | `cmdbuild.webhooks` (AAPI6), `cmdbuild.dependencies.dlq` (AAPI8) | WRITE, DESCRIBE |
| cmdbdependencies2kafka | `cmdbdependencies2kafka.logs` (L1), только для Kafka sink | WRITE, DESCRIBE |
| monitoring-ui-api | Дополнительные темы AAPI5, AAPI7, AAPI8 и L1 в Events (AAPI3) | READ, DESCRIBE |

Для AAPI6 повторная конвертация сохраняет `recalculationId`, но получает новый общий `attemptId` для публикаций этой попытки. AAPI7 перечисляет уникальные `requestIds`, их число равно `published`. Ответы AAPI2 сопоставляются с первой принятой сводкой по тройке `recalculationId`, `attemptId`, `requestId` независимо от порядка доставки. Дубли и чужие попытки не закрывают пересчёт. Контракт direct не меняется.

Задайте отдельную `DEPENDENCIES_GROUP_ID`, не совпадающую с потребителями конвертации, запросов и привязок. Для L1 требуется отдельный топик, отличный от бизнес-топиков. Даже при выключенной обработке `LOGS_ENABLED=true` включает отправку логов. Ссылки на пароль разрешаются через OAPI13. Проверка метаданных не подтверждает право публикации.

Членство в группе подтверждает GROUP_JOIN, а не подключение producer и не нулевой lag. Доступность записи AAPI8 проверяется отдельно по `dependency_dlq_error` и `dependency_dlq_failures_total`.

Kafka topics создаются внешней инфраструктурой. Микросервисы не создают topics при старте.

Браузер не подключается к Kafka напрямую; все чтение выполняется BFF-адаптером `monitoring-ui-api` по настройкам `EventBrowser`. Для вкладки Events Kafka principal BFF требует `READ` и `DESCRIBE` на каждый topic из deployment-owned списка `MONITORING_UI_EVENTS_TOPICS_JSON`, а также `READ` и `DESCRIBE` на временные consumer groups `${EventBrowser.ClientId}-*`. Это read-only доступ к business, DLQ и log topics.

При включенном Kafka log sink `monitoring-ui-api` отдельно требует `WRITE` и `DESCRIBE` только на `monitoring-ui-api.logs`; права `CREATE` не требуются, поскольку topics создает внешняя инфраструктура. Контейнер BFF должен иметь сетевой TLS/SASL-доступ не только к `MONITORING_UI_KAFKA_BOOTSTRAP_SERVERS`, но и ко всем endpoints из Kafka `advertised.listeners`, иначе поиск group coordinator завершается ошибкой до проверки ACL topic.

Для SASL/TLS должны быть заполнены соответствующие параметры `SecurityProtocol`, `SaslMechanism`, `Username`, `Password` во всех Kafka-секциях.
