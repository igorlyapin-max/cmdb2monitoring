# Карта метрик

## Контракт сбора

Prometheus выполняет pull-сбор с `GET /metrics` всех backend-сервисов. Endpoint отвечает в Prometheus text format (`text/plain; version=0.0.4; charset=utf-8`). Период scrape, retention и контурный адрес Prometheus определяет deployment; для текущих dev endpoint значений периода нет, поэтому он обозначен как `Требует согласования`.

| Collection ID | Information flow | Коллектор | Источник | Endpoint dev | Протокол и ожидаемый ответ | Период | Поведение при ошибке | Назначение |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| MC-001 | M0 | Prometheus | cmdbwebhooks2kafka | `GET http://localhost:5080/metrics` | HTTP, Prometheus text format | Требует согласования | target становится недоступен; отдельный `Cmdb2MonitoringServiceMetricsMissing{service="cmdbwebhooks2kafka"}` срабатывает после 3 минут отсутствия базовой метрики | Контроль приема CMDBuild webhook |
| MC-002 | M0 | Prometheus | cmdbkafka2zabbix | `GET http://localhost:5081/metrics` | HTTP, Prometheus text format | Требует согласования | target становится недоступен; отдельный `Cmdb2MonitoringServiceMetricsMissing{service="cmdbkafka2zabbix"}` срабатывает после 3 минут отсутствия базовой метрики | Контроль конвертации и Kafka pipeline |
| MC-003 | M0 | Prometheus | zabbixrequests2api | `GET http://localhost:5082/metrics` | HTTP, Prometheus text format | Требует согласования | target становится недоступен; отдельный `Cmdb2MonitoringServiceMetricsMissing{service="zabbixrequests2api"}` срабатывает после 3 минут отсутствия базовой метрики | Контроль вызовов Zabbix API |
| MC-004 | M0 | Prometheus | zabbixbindings2cmdbuild | `GET http://localhost:5083/metrics` | HTTP, Prometheus text format | Требует согласования | target становится недоступен; отдельный `Cmdb2MonitoringServiceMetricsMissing{service="zabbixbindings2cmdbuild"}` срабатывает после 3 минут отсутствия базовой метрики | Контроль обратной записи Zabbix binding в CMDBuild |
| MC-005 | M0 | Prometheus | monitoring-ui-api | `GET http://localhost:5090/metrics` | HTTP, Prometheus text format | Требует согласования | target становится недоступен; отдельный `Cmdb2MonitoringServiceMetricsMissing{service="monitoring-ui-api"}` срабатывает после 3 минут отсутствия базовой метрики; для queue state error предусмотрен `Cmdb2MonitoringQueueStateError` | Контроль BFF, catalog sync и Kafka queue monitor |

`/metrics` не заменяет `/health` и `/ready`: отсутствие scrape означает недоступность наблюдаемости, но не является проверкой доступности внешних Kafka, CMDBuild или Zabbix. Их ошибки отражаются сервисными метриками и отдельными smoke-проверками.

### MC-006. Пересчёт зависимостей (M1)

Для штатного сервиса добавить job из `deploy/observability/prometheus/dependencies-scrape.yml`. Prometheus читает `GET http://cmdbdependencies2kafka:8080/metrics` (dev `http://127.0.0.1:5084/metrics`). Ответ HTTP 200, Prometheus text 0.0.4. Период и retention: Требует согласования. Через 3 минуты недоступности цели или отсутствия любой из четырёх серий состояния (M-023, M-042, M-043, M-045) срабатывает `Cmdb2MonitoringDependencyMetricsMissing`. Без настроенной цели сбора тревоги нет. Выключение пересчёта не отключает сбор метрик.

При `dependency_processing_enabled=1` проверяются отсутствие членства в группе 3 минуты, неготовность индекса при активном consumer 5 минут, ошибка отправки в DLQ 1 минуту и возраст активной очереди свыше 300 секунд в течение 5 минут. Согласование и пауза не увеличивают возраст активной очереди. Рост числа неуспешных задач проверяется как изменение gauge за 5 минут. `correlationId`, `recalculationId`, `attemptId`, `requestId` не являются метками.

`dependency_*` не добавляют метки приложения; `job` и `instance` назначает Prometheus. Длительность отражает обработку в worker, не полное применение в Zabbix. Вне активного Kafka consumer лаг не подтверждает доступность брокера. Счётчики сбрасываются при старте процесса. Категории ошибок Kafka, длительность HTTP и build-info остаются плановыми, идентичность сборки доступна в H1.

## Правила проектирования

- Counter используется для накопленных событий, gauge - для текущего состояния или величины, histogram - для длительности в секундах.
- Разрешены только ограниченные labels из кода или deployment-конфигурации: `service`, `name`, `pipeline`, `topic`, `mode`, `threshold`, а для планируемых метрик - `role`, `category`, `dependency`, `operation`, `result`, `version`, `revision`, `provenance`.
- `topic` допустим только для конечного списка pipeline/topic из `QueueMonitor` deployment-конфигурации. Нельзя добавлять в labels идентификаторы объектов, пользователей, payload, текст ошибок, токены либо динамически обнаруженные topic.
- Поле `name` у `cmdb2monitoring_events_total` - конечное перечисление имен событий, определенное кодом. Новое значение должно быть добавлено в эту карту и проверено на отсутствие роста cardinality.

Prometheus alert rules находятся в `deploy/observability/prometheus/cmdb2monitoring-alerts.yml`, Grafana dashboard - в `deploy/observability/grafana/cmdb2monitoring-dashboard.json`.

## Каталог метрик

| Metric ID | Связанные потоки | Компонент | Метрика, тип, единица | Допустимые labels | Назначение | Alert/dashboard | Статус |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M-001 | OAPI0, AAPI0, M0 | cmdbwebhooks2kafka | `cmdb2monitoring_events_total{name="webhook_accepted"}`, counter, события | `service`, `name` | Количество принятых webhook | Grafana `Service events` | Реализовано |
| M-002 | OAPI0, M0 | cmdbwebhooks2kafka | `cmdb2monitoring_events_total{name=~"webhook_rejected_.*"}`, counter, события | `service`, `name` | Ошибки авторизации, rate limit и JSON | `Cmdb2MonitoringWebhookAuthRejected`; Grafana `Service events` | Реализовано |
| M-003 | AAPI0, AAPI1, M0 | cmdbkafka2zabbix | `cmdb2monitoring_events_total{name="conversion_published"}`, counter, события | `service`, `name` | Успешные публикации Zabbix request | Grafana `Service events` | Реализовано |
| M-004 | AAPI0, M0 | cmdbkafka2zabbix | `cmdb2monitoring_events_total{name="conversion_skipped"}`, counter, события | `service`, `name` | Некорректные или неподдерживаемые события | Grafana `Service events` | Реализовано |
| M-005 | OAPI1, AAPI2, M0 | zabbixrequests2api | `cmdb2monitoring_events_total{name="zabbix_request_success"}`, counter, события | `service`, `name` | Успешные вызовы Zabbix API | Grafana `Service events` | Реализовано |
| M-006 | AAPI1, OAPI1, AAPI2, M0 | zabbixrequests2api | `cmdb2monitoring_events_total{name="zabbix_request_failed"}`, counter, события | `service`, `name` | Ошибки API или валидации | `Cmdb2MonitoringZabbixRequestFailures`; Grafana `Service events` | Реализовано |
| M-007 | AAPI1, OAPI1, AAPI2, M0 | zabbixrequests2api | `cmdb2monitoring_zabbix_request_duration_seconds`, histogram, секунды | `service`, `operation`, `result` | Длительность запросов к Zabbix API | Требует alert/dashboard по SLO | Требуется реализация |
| M-008 | AAPI0, AAPI1, AAPI2, M0 | monitoring-ui-api / Kafka | `cmdb2monitoring_queue_lag{mode="Lag"}`, gauge, сообщения | `service`, `pipeline`, `topic`, `mode` | Отставание consumer pipeline по high watermark и worker state | `Cmdb2MonitoringQueueCritical`, `Cmdb2MonitoringQueueStateError`; Grafana `Kafka queue lag` | Реализовано |
| M-009 | OAPI2, M0 | monitoring-ui-api | `cmdb2monitoring_active_sessions`, gauge, сессии | `service` | Количество активных server-side sessions | Требует dashboard | Требуется реализация |
| M-010 | OAPI3, M0 | monitoring-ui-api | `cmdb2monitoring_events_total{name=~"auth_.*|authorization_failure"}`, counter, события | `service`, `name` | Вход: auth_login_success, auth_failure, auth_login_denied (нет ролей). Проверка черновика: auth_check_admin, auth_check_denied | `Cmdb2MonitoringUiAuthFailures`; Grafana `Authentication failures` | Реализовано |
| M-011 | OAPI4, OAPI5, IF3, M0 | monitoring-ui-api | `cmdb2monitoring_events_total{name=~".*_catalog_sync_.*"}`, counter, события | `service`, `name` | Контроль синхронизации CMDBuild/Zabbix catalog | `Cmdb2MonitoringCatalogSyncFailures`; Grafana `Catalog and rules operations` | Реализовано |
| M-012 | IF2, IF3, OAPI7, M0 | monitoring-ui-api | `cmdb2monitoring_events_total{name=~"rules_reload_.*"}`, counter, события | `service`, `name` | Контроль reload conversion rules через UI/BFF | `Cmdb2MonitoringRulesReloadFailures`; Grafana `Catalog and rules operations` | Реализовано |
| M-013 | OAPI6, M0 | cmdbkafka2zabbix | `cmdb2monitoring_cmdb_resolver_duration_seconds`, histogram, секунды; `cmdb2monitoring_cmdb_resolver_errors_total`, counter, события | `service`, `result` | Контроль чтения CMDBuild reference/lookup/domain leaf-значений | Требует alert/dashboard по SLO и ошибкам | Требуется реализация |
| M-014 | AAPI4, OAPI9, M0 | zabbixbindings2cmdbuild | `cmdb2monitoring_events_total{name=~"binding_.*"}`, counter, события | `service`, `name` | Контроль обратной записи `zabbix_main_hostid` и `ZabbixHostBinding` | Grafana `Service events` | Реализовано |
| M-015 | AAPI0, AAPI1, AAPI2, M0 | cmdbkafka2zabbix / zabbixrequests2api | `cmdb2monitoring_events_total{name="dead_letter_published"}`, counter, события | `service`, `name` | Контроль публикации DLQ сообщений | `Cmdb2MonitoringDeadLetterPublished`; Grafana `DLQ messages` | Реализовано |
| M-016 | AAPI0, AAPI1, AAPI2, M0 | monitoring-ui-api / Kafka | `cmdb2monitoring_queue_lag{mode="TopicDepth"}`, gauge, сообщения | `service`, `pipeline`, `topic`, `mode` | DLQ depth по Kafka low/high watermark | `Cmdb2MonitoringDeadLetterDepth`; Grafana `Kafka queue lag` | Реализовано |
| M-017 | AAPI0, AAPI1, AAPI2, AAPI3, M0 | Kafka consumers/producers | `cmdb2monitoring_kafka_connection_attempts_total`, counter, попытки; `cmdb2monitoring_kafka_connection_errors_total`, counter, ошибки | `service`, `role`, `category`; `category`: `dns`, `timeout`, `tls`, `sasl_auth`, `broker_unavailable` | Диагностика доступности и авторизации Kafka без записи текста ошибки в label | Требует alert/dashboard по категориям | Требуется реализация |
| M-018 | AAPI0, AAPI1, AAPI2, AAPI3, M0 | Kafka consumers/producers | `cmdb2monitoring_kafka_connection_duration_seconds`, histogram, секунды | `service`, `role`, `result` | Длительность установления соединения с Kafka | Требует dashboard по latency | Требуется реализация |
| M-019 | AAPI0, AAPI1, AAPI2, AAPI3, M0 | Kafka consumers | `cmdb2monitoring_queue_oldest_event_age_seconds`, gauge, секунды | `service`, `pipeline` | Возраст самого старого необработанного события в поддерживаемом pipeline | Требует alert по допустимому возрасту | Требуется реализация |
| M-020 | OAPI4, OAPI5, OAPI6, OAPI8, OAPI9, M0 | monitoring-ui-api / cmdbkafka2zabbix / zabbixbindings2cmdbuild | `cmdb2monitoring_external_request_duration_seconds`, histogram, секунды; `cmdb2monitoring_external_requests_total`, counter, запросы | `service`, `dependency`, `operation`, `result` | Длительность и результат вызовов CMDBuild и Zabbix API | Требует alert/dashboard по SLO | Требуется реализация |
| M-021 | M0 | Все сервисы | `cmdb2monitoring_build_info`, gauge, `1` | `service`, `version`, `revision`, `provenance` | Идентификация развернутой сборки и происхождения образа | Требует dashboard release inventory | Требуется реализация |
| M-022 | M0 | Сервисы M0 | `cmdb2monitoring_service_started_at_seconds`, gauge, Unix seconds | `service` | Время старта сервиса и базовый признак доступности метрик | `Cmdb2MonitoringServiceMetricsMissing`; Grafana `Service metrics availability` | Реализовано |
| M-023 | M1 | cmdbdependencies2kafka | `dependency_index_ready`, gauge, 0/1 | Нет | Индекс готов к работе. При отключении 0 | Cmdb2MonitoringDependencyIndexNotReady | Реализовано |
| M-024 | M1 | cmdbdependencies2kafka | `dependency_index_entities`, gauge, КЕ | Нет | Размер индекса корней | Dependency index size | Реализовано |
| M-025 | M1 | cmdbdependencies2kafka | `dependency_index_edges`, gauge, связи | Нет | Размер обратного индекса | Dependency index size | Реализовано |
| M-026 | M1 | cmdbdependencies2kafka | `dependency_index_age_seconds`, gauge, секунды | Нет | Возраст последней синхронизации | Dependency timings | Реализовано |
| M-027 | M1 | cmdbdependencies2kafka | `dependency_events_total`, counter, события | Нет | Прочитанные корневые и связанные события | Dependency activity, 5m | Реализовано |
| M-028 | M1 | cmdbdependencies2kafka | `dependency_events_merged_total`, counter, события | Нет | Объединённые изменения | Dependency activity, 5m | Реализовано |
| M-029 | M1 | cmdbdependencies2kafka | `dependency_events_ignored_total`, counter, события | Нет | Игнорированные события | Dependency activity, 5m | Реализовано |
| M-030 | M1 | cmdbdependencies2kafka | `dependency_cycles_total`, counter, циклы | Нет | Циклы при обходе графа | Dependency activity, 5m | Реализовано |
| M-031 | M1 | cmdbdependencies2kafka | `dependency_queue_depth`, gauge, задачи | Нет | Активная очередь без ожидания согласования, паузы и заблокированных ими КЕ | Dependency work queues | Реализовано |
| M-032 | M1 | cmdbdependencies2kafka | `dependency_queue_oldest_age_seconds`, gauge, секунды | Нет | Возраст старейшей задачи активной очереди, 0 при пустой очереди | Cmdb2MonitoringDependencyBacklog | Реализовано |
| M-033 | M1 | cmdbdependencies2kafka | `dependency_recalculations_total`, counter, пересчёты | Нет | Количество выполнений обработчика | Dependency activity, 5m | Реализовано |
| M-034 | M1 | cmdbdependencies2kafka | `dependency_recalculation_duration_seconds_sum`, counter, секунды | Нет | Суммарная длительность обработки задач | Dependency timings | Реализовано |
| M-035 | M1 | cmdbdependencies2kafka | `dependency_recalculation_duration_seconds_count`, counter, измерения | Нет | Число замеров длительности | Dependency timings | Реализовано |
| M-036 | M1 | cmdbdependencies2kafka | `dependency_bulk_pending`, gauge, операции | Нет | Массовые операции в состоянии pending, не количество задач | Dependency work queues | Реализовано |
| M-037 | M1 | cmdbdependencies2kafka | `dependency_recalculations_failed`, gauge, задачи | Нет | Задачи со статусом failed в журнале | Cmdb2MonitoringDependencyFailures | Реализовано |
| M-038 | M1 | cmdbdependencies2kafka | `dependency_inbox_depth`, gauge, события | Нет | Необработанные записи SQLite | Dependency delivery backlog | Реализовано |
| M-039 | M1 | cmdbdependencies2kafka | `dependency_kafka_lag`, gauge, сообщения | Нет | Сумма последних offsetLag по разделам, сброс при GROUP_JOIN | Dependency delivery backlog | Реализовано |
| M-040 | M1 | cmdbdependencies2kafka | `dependency_queue_waiting`, gauge, задачи | Нет | Задачи операций pending до явного запуска | Dependency work queues | Реализовано |
| M-041 | M1 | cmdbdependencies2kafka | `dependency_queue_paused`, gauge, задачи | Нет | Задачи приостановленных операций paused | Dependency work queues | Реализовано |
| M-042 | M1 | cmdbdependencies2kafka | `dependency_processing_enabled`, gauge, 0/1 | Нет | Включена обработка зависимостей | Dependency readiness and DLQ status | Реализовано |
| M-043 | M1 | cmdbdependencies2kafka | `dependency_consumer_ready`, gauge, 0/1 | Нет | Членство в группе Kafka после GROUP_JOIN; 0 при rebalance, crash и disconnect | Cmdb2MonitoringDependencyConsumerNotReady | Реализовано |
| M-044 | M1 | cmdbdependencies2kafka | `dependency_dlq_depth`, gauge, записи | Нет | Неотправленные записи в SQLite, не глубина Kafka topic | Dependency delivery backlog | Реализовано |
| M-045 | M1 | cmdbdependencies2kafka | `dependency_dlq_error`, gauge, 0/1 | Нет | Ошибка записи в DLQ сохраняется до успешной публикации | Cmdb2MonitoringDependencyDlqUnavailable | Реализовано |
| M-046 | M1 | cmdbdependencies2kafka | `dependency_dlq_failures_total`, counter, ошибки | Нет | Неудачные попытки публикации в DLQ | Dependency activity, 5m | Реализовано |
| M-047 | M1 | cmdbdependencies2kafka | `dependency_retries_total`, counter, попытки | Нет | Повторы чтения входящих событий и ошибки отправки пересчётов | Dependency activity, 5m | Реализовано |
| M-048 | M1 | cmdbdependencies2kafka | `dependency_manual_retries_total`, counter, задачи | Нет | Поставленные в очередь ручные повторы КЕ, без отказов HTTP 409; хранится в SQLite | Журнал пересчётов | Реализовано |
| M-049 | M1 | cmdbdependencies2kafka | `dependency_recalculations_partial`, gauge, задачи | Нет | Частичные ошибки, включая ожидающие повторной публикации | Журнал пересчётов | Реализовано |
| M-050 | M1 | cmdbdependencies2kafka | `dependency_pam_failures_total`, counter, запросы | Нет | Ошибки настройки и получения секрета без идентификаторов | Доступ к PAM | Реализовано |
| M-051 | M1 | cmdbdependencies2kafka | `dependency_log_failures_total`, counter, записи | Нет | Ошибки доставки и пропуски логов Kafka при перегрузке и паузе | Доставка логов | Реализовано |
| M-052 | M1 | cmdbdependencies2kafka | `dependency_manual_queue`, gauge, КЕ | Нет | КЕ в очереди ручных заданий, включая приостановленные | Ручной пересчёт | Реализовано |
| M-053 | M1 | cmdbdependencies2kafka | `dependency_manual_waiting`, gauge, КЕ | Нет | КЕ в обработке или ожидающие подтверждения конвертера или Zabbix | Ручной пересчёт | Реализовано |
| M-054 | M1 | cmdbdependencies2kafka | `dependency_manual_applied`, gauge, КЕ | Нет | Успешно обработанные КЕ в журнале ручных заданий | Ручной пересчёт | Реализовано |
| M-055 | M1 | cmdbdependencies2kafka | `dependency_manual_failed`, gauge, КЕ | Нет | КЕ с ошибками в журнале ручных заданий | Ручной пересчёт | Реализовано |
| M-056 | M1 | cmdbdependencies2kafka | `dependency_manual_skipped`, gauge, КЕ | Нет | Пропущенные КЕ в журнале ручных заданий | Ручной пересчёт | Реализовано |
| M-057 | M1 | cmdbdependencies2kafka | `dependency_manual_last_duration_seconds`, gauge, секунды | Нет | Продолжительность последнего завершённого ручного задания | Ручной пересчёт | Реализовано |
| M-058 | M1 | cmdbdependencies2kafka | `dependency_manual_revision_conflicts_total`, counter | Нет | Ручные задания, остановленные при конфликте ревизий правил | Состояние очереди | Реализовано |
| M-059 | M1 | cmdbdependencies2kafka | `dependency_manual_stopped_total`, counter | Нет | Ручные задания, остановленные администратором или при ошибке подготовки | Состояние очереди | Реализовано |
| M-060 | M1 | cmdbdependencies2kafka | `dependency_manual_read_failures_total`, counter | Нет | Ошибки чтения при ручной выборке и пересчёте | Состояние очереди | Реализовано |
| M-061 | M1 | cmdbdependencies2kafka | `dependency_queue_recovered_total`, counter | Нет | Задачи очереди, восстановленные при запуске | Состояние очереди | Реализовано |
| M-062 | M1 | cmdbdependencies2kafka | `dependency_queue_recovery_errors_total`, counter | Нет | Обнаруженные при восстановлении незавершённые задачи отменённых операций | Состояние очереди | Реализовано |
| M-063 | M1 | cmdbdependencies2kafka | `dependency_lifecycle_pending`, gauge | Нет | Заявки на удаление ждут решения | Контроль правил | Реализовано |
| M-064 | M1 | cmdbdependencies2kafka | `dependency_lifecycle_refused_total`, counter | Нет | Переходы в cancelled, stale, failed и uncertain, включая замену заявки и тайм-аут | Контроль правил | Реализовано |
| M-065 | M0 | zabbixrequests2api | `cmdb2monitoring_events_total`, counter | name=lifecycle_disabled, lifecycle_recovered, lifecycle_deleted, lifecycle_refused | Отключение, возврат мониторинга, удаление и отказ | Жизненный цикл | Реализовано |
