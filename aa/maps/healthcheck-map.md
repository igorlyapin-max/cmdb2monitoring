# Карта HealthCheck

| Health ID | Information flow | Сервис | Endpoint dev | Ожидаемый ответ | Назначение |
| --- | --- | --- | --- | --- | --- |
| HC-001 | H0 | cmdbwebhooks2kafka | `GET http://localhost:5080/health`, из Docker `GET http://cmdbwebhooks2kafka:8080/health` | `{"service":"cmdbwebhooks2kafka-dev","status":"ok"}` | Готовность приема webhook от CMDBuild |
| HC-002 | H0 | cmdbkafka2zabbix | `GET http://localhost:5081/ready` | `{"service":"cmdbkafka2zabbix-dev","status":"ready","checks":[...,{"name":"kafka-consumer","status":"ready"}]}` | Готовность state storage и назначенного Kafka consumer |
| HC-002A | OAPI7 | cmdbkafka2zabbix | `POST http://localhost:5081/admin/reload-rules` + Bearer token | `{"service":"cmdbkafka2zabbix-dev","status":"ok","rules":{...}}` | Ручное перечитывание conversion rules |
| HC-002B | OAPI10 | cmdbkafka2zabbix | `GET http://localhost:5081/admin/rules-status` + Bearer token | `{"service":"cmdbkafka2zabbix-dev","status":"ok","rules":{"contentSha256":"..."}}` | Подтверждение, что converter загрузил тот же rules artifact, что и UI |
| HC-002C | OAPI7, OAPI10 | monitoring-ui-api + cmdbkafka2zabbix + test Kafka | `scripts/smoke-rules-artifact-contract.sh` | publish/reload `applied=true`, одинаковые SHA-256, `/app/rules/...` paths и DLQ с опубликованной `rulesVersion` | Compose regression общего writable/read-only rules mount и consumer reachability |
| HC-003 | H0 | zabbixrequests2api | `GET http://localhost:5082/health` | `{"service":"zabbixrequests2api-dev","status":"ok"}` | Готовность вызова Zabbix API |
| HC-003A | H0 | zabbixbindings2cmdbuild | `GET http://localhost:5083/health` | `{"service":"zabbixbindings2cmdbuild-dev","status":"ok"}` | Готовность обратной записи binding-ов в CMDBuild |
| HC-004 | H0 | monitoring-ui-api | `GET http://localhost:5090/health` | `{"service":"monitoring-ui-api-dev","status":"ok"}` | Готовность frontend/BFF |
| HC-005 | H1 | cmdbdependencies2kafka | `GET http://127.0.0.1:5084/health`, Docker `http://cmdbdependencies2kafka:8080/health` | HTTP 200, `status=ok` и идентичность сборки | Процесс запущен |
| HC-006 | H1 | cmdbdependencies2kafka | `GET http://127.0.0.1:5084/ready`, Docker `http://cmdbdependencies2kafka:8080/ready` | HTTP 200 `ok` при выключенной обработке либо после Kafka GROUP_JOIN с готовым индексом; иначе HTTP 503 `unavailable` | Штатный сервис, проверка без секрета. REBALANCING, CRASH и DISCONNECT сбрасывают `dependency_consumer_ready`. Ошибка DLQ сама по себе не снимает readiness: проверять `dependency_dlq_error` отдельно |

Для Docker healthcheck используется `GET /ready`. Для H0 успешный ответ содержит `status:"ready"`, `startedAt`, `checkedAt` и массив `checks[]`; при неготовности возвращается HTTP `503` и `status:"not_ready"`. У .NET worker-ов readiness проверяет запись в state volume, у `monitoring-ui-api` - runtime/cache/state paths и Redis session store, если он включен. Для H1 действует отдельный контракт HC-006.

`/health` остается lightweight liveness и не проверяет внешние зависимости глубоко. Проверки Kafka/Zabbix выполняются отдельными smoke-тестами или мониторингом.
