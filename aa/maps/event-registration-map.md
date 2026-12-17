# Карта регистрации событий

| Event ID | Information flows | Компонент | Событие | Уровень | Поля |
| --- | --- | --- | --- | --- | --- |
| EV-001 | OAPI0 | cmdbwebhooks2kafka | Webhook получен | Information | eventType, entityType, entityId |
| EV-002 | OAPI0 | cmdbwebhooks2kafka | Ошибка авторизации webhook | Warning | remote endpoint, reason |
| EV-003 | OAPI0 | cmdbwebhooks2kafka | Ошибка JSON | Warning/Error | route, exception |
| EV-004 | AAPI0 | cmdbwebhooks2kafka | Kafka publish success | Information | topic, partition, offset |
| EV-005 | IF0 | cmdbkafka2zabbix | Rules загружены | Information | rules path, schemaVersion, rulesVersion, contentSha256, git commit |
| EV-006 | AAPI0, AAPI1 | cmdbkafka2zabbix | Событие сконвертировано | Information | eventType, entityId, host, hostProfile, publishedCount |
| EV-007 | AAPI0 | cmdbkafka2zabbix | Событие пропущено | Information/Warning | entityId, hostProfile, skipReason |
| EV-008 | AAPI1, OAPI1 | zabbixrequests2api | Validation error | Warning | method, entityId, errorCode |
| EV-009 | OAPI1 | zabbixrequests2api | Zabbix API call | Information/Error | method, requestId, status |
| EV-010 | AAPI2 | zabbixrequests2api | Response опубликован | Information | topic, partition, offset, success |
| EV-011 | IF1 | Все сервисы | State загружен/записан | Information | entityId, offset, processedAt |
| EV-012 | OAPI2 | monitoring-ui-api | Local login/logout | Information/Warning | authMethod, user, result |
| EV-013 | OAPI3 | monitoring-ui-api | Authorization login/ACS/callback/LDAP bind | Information/Warning/Error | provider, statusCode, roleCount / groupCount |
| EV-014 | OAPI3, IF3 | monitoring-ui-api | Authorization settings updated | Information | provider |
| EV-015 | IF2 | monitoring-ui-api | Rules validate/upload/dry-run | Information/Warning | rules path, valid, user |
| EV-016 | OAPI5, IF3 | monitoring-ui-api | Zabbix catalog sync | Information/Error | endpoint, counts, error |
| EV-017 | OAPI4, IF3 | monitoring-ui-api | CMDBuild catalog sync | Information/Error | endpoint, counts, error |
| EV-018 | IF4 | monitoring-ui-api frontend | Conversion rules save-as draft/webhook instructions | UI status | session change count, validation warnings |
| EV-019 | OAPI6 | cmdbkafka2zabbix | Lookup/reference/domain field resolution | Warning | fieldName, cmdbPath, reason |
| EV-020 | OAPI2 | monitoring-ui-api frontend | Interface language changed | UI state | language, cookie |
| EV-021 | OAPI7, OAPI10 | cmdbkafka2zabbix / monitoring-ui-api | Conversion rules reload/status verification | Information/Warning/Error | service, rules name, schemaVersion, rulesVersion, contentSha256, expectedSha256, result |
| EV-022 | AAPI4 | zabbixrequests2api | Binding event published/skipped | Information/Warning/Error | sourceClass, sourceCardId, hostProfile, zabbixHostId, topic, reason |
| EV-023 | OAPI9 | zabbixbindings2cmdbuild | Binding applied to CMDBuild | Information/Error | sourceClass, sourceCardId, hostProfile, bindingStatus, zabbixHostId |
| EV-024 | L1, IF5 | cmdbdependencies2kafka | service_started, index_synchronized, index_error, index_corrupt_quarantined | Info/Basic/Error | full, cycles, classes, code |
| EV-025 | L1, AAPI5, AAPI6 | cmdbdependencies2kafka | related_event, recalculation_sent, recalculation_failed | Basic/Warn/Verbose/Error | operationId, correlationId, recalculationId, edges, merged |
| EV-026 | L1, OAPI11 | cmdbdependencies2kafka | admin_operation, admin_operation_failed, admin_retry_blocked | Info/Error | operation, operationId; code при отказе в повторе |
| EV-027 | L1 | cmdbdependencies2kafka | connection_failed, log_publish_failed | Error | code для connection_failed, без секретов и исходного payload |
| EV-028 | L1, AAPI8 | cmdbdependencies2kafka | dlq_publish_failed | Error | code=kafka_dlq_failed; запись остаётся в SQLite до успешной отправки |
| EV-029 | L0, AAPI7 | cmdbkafka2zabbix | Published dependency conversion summary | Basic | recalculationId, topic; для сверки с AAPI2 использовать attemptId и requestIds из сводки, requestId из JSON ответа |
| EV-030 | L1, OAPI11, AAPI6 | cmdbdependencies2kafka | manual_search_requested, manual_search_ready, manual_started, manual_action, manual_sent, manual_search_failed, manual_dispatch_failed | Info, Basic, Verbose, Error | operationId, count, action, recalculationId или code; без значений фильтра и содержимого карточек |
| EV-031 | L1, AAPI7 | cmdbdependencies2kafka | queue_recovered, manual_revision_conflict | Info, Error | count либо recalculationId; без содержимого карточек |

Для dependency от `recalculation_sent` перейти по `recalculationId` к сводке AAPI7. Сверять ответы AAPI2 только для её `attemptId` и перечисленных `requestIds`. Идентификатор `requestId` из Kafka headers AAPI1 не равнозначен JSON-RPC id. Поля корреляции сообщений не подразумевают их присутствия в каждой строке лога.

Логи пишутся в JSON. Для L1 обязательны stdout/stderr и внешний сбор платформы или syslog overlay. Дополнительный sink Kafka `:9093` работает при `LOGS_ENABLED=true` и подключённом транспорте. `Verbose` включается временно; идентификаторы операций не используются в метках Prometheus.
