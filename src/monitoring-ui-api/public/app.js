import { createManualUi } from './lib/manual.js';
import {
  canonicalSourceField,
  classHasHostProfile,
  disambiguateSourceFieldKey,
  dynamicTargetForField,
  dynamicZabbixTargetAllowed,
  ensureMinimalHostProfileForClass,
  escapeRegex,
  hostProfileAppliesToClass,
  interfaceAddressCompatibilityIssue,
  interfaceAddressTargetForForm,
  isDynamicFromLeafTarget,
  eventRouteErrors,
  lifecycleKeys, lifecycleActions, resolveLifecycle, lifecycleRiskChanged,
  removeObsoleteProfileOptions,
  nextRulesVersion,
  normalizeRuleName,
  normalizeToken,
  regexLiteralValues,
  removeHostProfileAndDependentConfiguration,
  replaceHostProfileAddressFieldForClass,
  ruleClassConditions,
  sameNormalized,
  sourceFieldAddressKind,
  sourceFieldCanUseCatalogAttribute,
  sourceFieldLabelForCmdbPath,
  sourceFieldMayReturnMultiple,
  sourceFieldTemplate,
  sourceFieldRulesShareCmdbPath,
  uniqueTokens
} from './lib/mapping-logic.js';
import {
  buildCmdbuildWebhookOperations as buildCmdbuildWebhookOperationsFromRequirements,
  buildDesiredCmdbuildWebhooks as buildDesiredCmdbuildWebhooksFromRequirements,
  buildWebhookRequirements,
  isDependencyWebhook,
  sourceFieldsForRule,
  webhookEventsForRules
} from './lib/webhook-logic.js';
import {
  conditionExactValues,
  conditionFields,
  conditionLeaf,
  conditionSummary,
  isProfileScopedRule,
  profileBoundCondition,
  requiredHostProfileName,
  validateRulesConditions,
  validateCondition
} from './lib/condition-expression.js';
import { resolveStrategy, strategyErrors, strategyTies, strategyTypes, strategyWarnings } from './lib/selection-strategies.js';
import { ipv4Operators, isIPv4Operator } from './lib/ipv4-set.js';
import { defaultHostNamePattern, hostNameFields } from './lib/host-naming.js';
import { bindAttributeEditor, mapAttributeTokens } from './lib/host-name-editor.js';
import { createDependenciesUi, dependencyLabels } from './lib/dependencies.js';

const state = {
  currentRules: null,
  runtimeSettings: null,
  mappingMode: 'edit',
  mappingEditAction: 'add',
  mappingDeleteView: 'cmdbuild',
  mappingReloadPending: false,
  rulesActionPending: false,
  activeEventRoutes: null,
  mappingDraftRules: null,
  mappingHistory: [],
  mappingHistoryIndex: -1,
  mappingCmdbuildCatalog: null,
  mappingZabbixCatalog: null,
  mappingZabbixMetadata: null,
  mappingEditorFieldOptions: new Map(),
  mappingEditorFieldOptionStates: new Map(),
  mappingEditorTargetOptionStates: new Map(),
  mappingEditorCondition: null,
  mappingEditorConditionAuto: true,
  mappingProfileFieldOptions: new Map(),
  mappingProfileClassName: '',
  mappingProfileSelectedName: '',
  mappingRuleProfileName: '',
  mappingLoaded: false,
  webhooksLoaded: false,
  webhooksCurrent: [],
  webhooksOperations: [],
  webhooksRequirements: [],
  webhooksHistory: [],
  webhooksHistoryIndex: -1,
  webhooksCmdbuildCatalog: null,
  webhooksSelectedIndex: -1,
  webhooksExpandedRows: {
    operations: {},
    current: {}
  },
  webhooksDetailRow: {
    kind: '',
    index: -1
  },
  webhookEditDialog: null,
  language: 'ru',
  authenticated: false,
  user: null,
  csrfToken: '',
  users: [],
  credentialPrompt: null,
  runtimeSettingsSnapshot: '',
  runtimeSettingsDirty: false,
  runtimeSettingsStatus: null,
  gitSettingsSnapshot: '',
  gitSettingsDirty: false,
  gitSettingsStatus: null,
  gitSettings: null,
  zabbixCatalog: null,
  cmdbuildCatalog: null,
  zabbixMetadata: null,
  auditModelPlan: null,
  auditCmdbuildCatalog: null,
  auditQuickReport: null,
  queueMonitor: null,
  queueMonitorLoading: false,
  sessionIndicators: {
    webhooks: { status: 'idle', textKey: 'sessionTraffic.notLoaded' },
    zabbixCatalog: { status: 'idle', textKey: 'sessionTraffic.notLoaded' },
    cmdbuildCatalog: { status: 'idle', textKey: 'sessionTraffic.notLoaded' },
    gitRules: { status: 'idle', textKey: 'sessionTraffic.notRead' },
    zabbixMetadata: { status: 'idle', textKey: 'sessionTraffic.notLoaded' }
  }
};

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const languageCookieName = 'c2m_lang';
const defaultEventMaxMessages = 5;
const defaultQueueMonitorRefreshMs = 5000;
const defaultConversionRulesFilePath = 'rules/cmdbuild-to-zabbix-host-create.json';
const helpShowDelayMs = 900;
const largeMappingSectionLimit = 500;
const roleViews = {
  viewer: ['dashboard', 'events', 'eventRoutes', 'about', 'help'],
  editor: ['dashboard', 'events', 'dependencies', 'systemAudit', 'profiles', 'mapping', 'ruleControl', 'general', 'eventRoutes', 'webhooks', 'cmdbuild', 'about', 'help'],
  admin: ['dashboard', 'events', 'dependencies', 'systemAudit', 'profiles', 'mapping', 'ruleControl', 'general', 'eventRoutes', 'webhooks', 'cmdbuild', 'authSettings', 'runtimeSettings', 'gitSettings', 'about', 'help'],
  administrator: ['dashboard', 'events', 'dependencies', 'systemAudit', 'profiles', 'mapping', 'ruleControl', 'general', 'eventRoutes', 'webhooks', 'cmdbuild', 'authSettings', 'runtimeSettings', 'gitSettings', 'about', 'help']
};
const managedWebhookPrefix = 'cmdbwebhooks2kafka-';
const sessionIndicatorDefinitions = [
  { key: 'webhooks', labelKey: 'sessionTraffic.webhooks' },
  { key: 'zabbixCatalog', labelKey: 'sessionTraffic.zabbixCatalog' },
  { key: 'cmdbuildCatalog', labelKey: 'sessionTraffic.cmdbuildCatalog' },
  { key: 'gitRules', labelKey: 'sessionTraffic.gitRules' },
  { key: 'zabbixMetadata', labelKey: 'sessionTraffic.zabbixMetadata' }
];
let helpShowTimer = null;
let pendingHelpTarget = null;
let queueMonitorTimer = null;
const mappingEditorFormControlSelectors = [
  '#mappingModifyRule',
  '#mappingRuleProfile',
  '#mappingEditClass',
  '#mappingEditField',
  '#mappingEditTargetType',
  '#mappingEditZabbixObject',
  '#mappingEditPriority',
  '#mappingEditStringTemplate',
  '#mappingEditRuleName'
];
const mappingEditorVirtualSourceFields = [
  {
    value: 'hostProfile',
    labelKey: 'mapping.option.virtualHostProfile',
    metaKey: 'mapping.option.virtualProfileMeta',
    fieldRule: {
      source: 'hostProfile',
      sources: ['hostProfile'],
      type: 'virtual',
      required: false
    }
  },
  {
    value: 'outputProfile',
    labelKey: 'mapping.option.virtualOutputProfile',
    metaKey: 'mapping.option.virtualProfileMeta',
    fieldRule: {
      source: 'outputProfile',
      sources: ['outputProfile'],
      type: 'virtual',
      required: false
    }
  }
];
const zabbixExtensionDefinitions = [
  {
    title: 'Proxies',
    rulesKey: 'proxies',
    selectionRulesKey: 'proxySelectionRules',
    catalogKey: 'proxies',
    idField: 'proxyid',
    lazyCatalogPath: 'proxies',
    label: item => item.name || item.proxyid,
    meta: item => `proxyid ${item.proxyid ?? '-'}${item.operating_mode !== undefined ? ` | mode ${item.operating_mode}` : ''}`,
    help: 'Zabbix proxy можно использовать как будущий результат правил выбора proxy для host.create/host.update. Объект должен существовать в Zabbix; правила должны только выбирать proxy.'
  },
  {
    title: 'Proxy groups',
    rulesKey: 'proxyGroups',
    selectionRulesKey: 'proxyGroupSelectionRules',
    catalogKey: 'proxyGroups',
    idField: 'proxy_groupid',
    lazyCatalogPath: 'proxy-groups',
    label: item => item.name || item.proxy_groupid,
    meta: item => `proxy_groupid ${item.proxy_groupid ?? '-'}`,
    help: 'Zabbix proxy group можно использовать как будущую зону failover для proxy. Это справочник Zabbix; правила выбирают существующую группу.'
  },
  {
    title: 'Global macros',
    rulesKey: 'globalMacros',
    selectionRulesKey: 'globalMacroSelectionRules',
    catalogKey: 'globalMacros',
    idField: 'globalmacroid',
    lazyCatalogPath: 'global-macros',
    label: item => item.macro || item.name || item.globalmacroid,
    meta: item => item.description || item.value || '',
    help: 'Global macro - существующий macro в Zabbix. В rules его целесообразно использовать как ссылку или значение для host macros, не как замену class attribute fields.'
  },
  {
    title: 'Host macros',
    rulesKey: 'hostMacros',
    selectionRulesKey: 'hostMacroSelectionRules',
    catalogKey: 'hostMacros',
    idField: 'hostmacroid',
    requiresCatalog: false,
    lazyCatalogPath: 'host-macros',
    label: item => item.macro || item.name || item.hostmacroid,
    meta: item => hostMacroHost(item) || item.value || '',
    help: 'Host macro может формироваться из CMDB данных и попадать в macros[] payload. Это полезно для параметров templates: thresholds, SNMP community, ports, environment.'
  },
  {
    title: 'Inventory fields',
    rulesKey: 'inventoryFields',
    selectionRulesKey: 'inventorySelectionRules',
    catalogKey: 'inventoryFields',
    idField: 'name',
    lazyCatalogPath: 'inventory-fields',
    label: item => item.name || item.field || item.inventoryField,
    meta: () => 'host inventory',
    help: 'Inventory field - стандартное поле Zabbix host inventory. Хорошая зона для CMDB данных: owner, location, serial, asset tag, OS.'
  },
  {
    title: 'Interface profiles',
    titleKey: 'zabbix.interfaceProfiles.title',
    ruleTitleKey: 'zabbix.interfaceProfiles.ruleTitle',
    rulesTitleKey: 'zabbix.interfaceProfiles.rulesTitle',
    helpKey: 'zabbix.interfaceProfiles.help',
    rulesKey: 'interfaceProfiles',
    selectionRulesKey: 'interfaceProfileSelectionRules',
    catalogKey: 'interfaceProfiles',
    idField: 'name',
    lazyCatalogPath: 'interface-profiles',
    label: item => item.name,
    meta: item => `type ${item.type ?? '-'} | port ${item.defaultPort ?? item.port ?? '-'}`,
    help: 'Zabbix interfaces[] profile describes the monitoring interface type: agent, SNMP, IPMI, or JMX. It is not a separate Zabbix object; it is a local rules profile for interfaces[].'
  },
  {
    title: 'Host status',
    rulesKey: 'hostStatuses',
    selectionRulesKey: 'hostStatusSelectionRules',
    catalogKey: 'hostStatuses',
    idField: 'status',
    lazyCatalogPath: 'host-statuses',
    label: item => item.name || item.status,
    meta: item => `status ${item.status}`,
    help: 'Host status управляет monitored/unmonitored. Его можно выбирать правилами по CMDB статусу, но payload должен оставаться совместимым с host.create/host.update.'
  },
  {
    title: 'Maintenances',
    rulesKey: 'maintenances',
    selectionRulesKey: 'maintenanceSelectionRules',
    catalogKey: 'maintenances',
    idField: 'maintenanceid',
    lazyCatalogPath: 'maintenances',
    label: item => item.name || item.maintenanceid,
    meta: item => `maintenanceid ${item.maintenanceid ?? '-'}`,
    help: 'Maintenance - отдельная сущность Zabbix. Использовать ее из CMDB можно, но это обычно отдельная API-операция, а не только host.create/update payload.'
  },
  {
    title: 'TLS/PSK modes',
    rulesKey: 'tlsPskModes',
    selectionRulesKey: 'tlsPskSelectionRules',
    catalogKey: 'tlsPskModes',
    idField: 'name',
    lazyCatalogPath: 'tls-psk-modes',
    label: item => item.name,
    meta: item => `connect ${item.tls_connect ?? '-'} | accept ${item.tls_accept ?? '-'}`,
    help: 'TLS/PSK mode описывает параметры безопасного подключения агента. Для реальной отправки нужны поля tls_connect, tls_accept, tls_psk_identity и tls_psk в payload.'
  },
  {
    title: 'Value maps',
    rulesKey: 'valueMaps',
    selectionRulesKey: 'valueMapSelectionRules',
    catalogKey: 'valueMaps',
    idField: 'valuemapid',
    lazyCatalogPath: 'value-maps',
    label: item => item.name || item.valuemapid,
    meta: item => `${item.mappings?.length ?? 0} mappings`,
    help: 'Value map - объект Zabbix для отображения значений items. В CMDB->host conversion обычно справочный, применять его напрямую к host payload нужно осторожно.'
  }
];
const translations = {
  ru: {
    ...dependencyLabels('ru'),
    'login.title': 'Вход',
    'login.language': 'Язык интерфейса',
    'login.idp': 'Войти через IdP',
    'login.username': 'Пользователь',
    'login.password': 'Пароль',
    'login.cmdbuildLogin': 'CMDBuild логин',
    'login.cmdbuildPassword': 'CMDBuild пароль',
    'login.zabbixLogin': 'Zabbix логин',
    'login.zabbixPassword': 'Zabbix пароль',
    'login.submit': 'Войти',
    'dashboard.reloadRules': 'Перечитать правила конвертации',
    'dashboard.rulesVersionMicroservice': 'Файл микросервиса',
    'dashboard.rulesVersionManagement': 'Файл системы управления',
    'dashboard.rulesVersionUnavailable': 'версия недоступна',
    'dashboard.rulesVersionSchema': 'schema',
    'dashboard.rulesSourceActive': 'активный mount',
    'dashboard.rulesSourceDisk': 'диск',
    'dashboard.rulesSourceGit': 'git-копия',
    'dashboard.rulesSourcePath': 'Источник: {source}; файл: {fileName}; путь: {path}',
    'dashboard.rulesVersionMismatch': 'Версии отличаются. Проверьте активный rules-файл и путь, который использует микросервис.',
    'dashboard.rulesContentMismatch': 'Содержимое rules отличается. Файл UI не применен в converter.',
    'dashboard.rulesStatusUnavailable': 'Не удалось подтвердить rules artifact на микросервисе.',
    'dashboard.rulesVerificationTitle': 'Причина rules FAIL',
    'dashboard.rulesReason.healthcheck_failed': 'Healthcheck микросервиса неуспешен.',
    'dashboard.rulesReason.rules_status_unavailable': 'Микросервис недоступен для проверки загруженного rules artifact.',
    'dashboard.rulesReason.management_rules_unavailable': 'Система управления не смогла прочитать активный rules-файл.',
    'dashboard.rulesReason.content_sha256_mismatch': 'UI и микросервис используют rules с разным содержимым.',
    'dashboard.rulesReason.converter_does_not_report_sha256': 'Микросервис не возвращает contentSha256. Требуется обновление образа converter.',
    'dashboard.rulesReason.rules_not_fully_applied': 'Файл совпадает, но часть правил не применяется.',
    'dashboard.rulesReason.rules_diagnostics_unavailable': 'Диагностика полноты применения правил недоступна.',
    'dashboard.rulesArtifactError.rules_file_missing': 'Файл правил не найден.',
    'dashboard.rulesArtifactError.rules_file_unreadable': 'Файл правил недоступен для чтения.',
    'dashboard.rulesArtifactError.rules_invalid': 'Файл правил имеет недопустимое содержимое.',
    'dashboard.rulesArtifactError.rules_path_invalid': 'Путь к файлу правил недопустим.',
    'dashboard.rulesArtifactError.rules_status_failed': 'Статус файла правил не удалось определить.',
    'dashboard.rulesVerification.health': 'health',
    'dashboard.rulesVerification.status': 'rules status',
    'dashboard.rulesVerification.uiArtifact': 'UI',
    'dashboard.rulesVerification.converterArtifact': 'converter',
    'dashboard.rulesVerification.error': 'ошибка',
    'dashboard.serviceHelp': 'Проверка сервиса "{name}". Показывает HTTP-статус, задержку, проверяемый URL и версии rules, если сервис их отдает.',
    'dashboard.queueTitle': 'Очереди обработки',
    'dashboard.queueDisabled': 'Мониторинг очереди выключен',
    'dashboard.queueEmpty': 'Очереди не настроены',
    'dashboard.queueLag': 'в очереди',
    'dashboard.queueStatusOk': 'норма',
    'dashboard.queueStatusWarn': 'рост',
    'dashboard.queueStatusCritical': 'критично',
    'dashboard.queueStatusUnknown': 'нет данных',
    'dashboard.queueTopic': 'topic',
    'dashboard.queueOffsets': 'offset {processed} / {high}',
    'dashboard.queueUpdated': 'обновлено {time}',
    'dashboard.queueLastProcessed': 'последняя обработка {time}',
    'dashboard.queueLastOperation': 'последняя операция {operation}',
    'dashboard.queueTrendDown': 'снижается на {rate}/с, ETA {eta}',
    'dashboard.queueTrendUp': 'рост +{delta}',
    'dashboard.queueTrendFlat': 'без изменения',
    'dashboard.queueHelp': 'Онлайн-размер очереди: Kafka high watermark минус последний offset, зафиксированный обрабатывающим сервисом в state-файле.',
    'dashboard.queueHelpDepth': 'Онлайн-размер DLQ: Kafka high watermark минус low watermark topic без state-файла.',
    'account.changePassword': 'Сменить пароль',
    'account.currentPassword': 'Текущий пароль',
    'account.newPassword': 'Новый пароль',
    'account.confirmPassword': 'Повтор нового пароля',
    'account.savePassword': 'Сохранить пароль',
    'credentials.title': 'Нужны учетные данные',
    'credentials.baseUrl': 'CMDBuild URL',
    'credentials.apiEndpoint': 'Zabbix API',
    'credentials.username': 'Логин',
    'credentials.password': 'Пароль',
    'credentials.save': 'Запомнить на сессию',
    'mapping.referenceWarning': 'По умолчанию атрибуты reference/domain перечитываются при изменении исходной карточки. Для автоматического пересчёта по связанной карточке нужны включённый пересчёт, индекс зависимостей и webhook одобренного класса.',
    'help.dependencies.1': 'Пересчёт зависимостей выключен по умолчанию. Администратор может синхронизировать список связанных классов на панели без построения индекса.',
    'help.dependencies.2': 'В разделе «Настройка webhooks» проверьте пути и корневые классы. Новый или изменённый класс требует решения администратора.',
    'help.dependencies.3': 'Включите пересчёт в разделе «Общее». На вкладке «Webhook зависимостей» сравните план с CMDBuild и подтвердите применение. Удаление подтверждается отдельно.',
    'help.dependencies.4': 'Состояние индекса, циклы и предупреждения об исключениях видны на панели. Журнал пересчётов доступен редактору и администратору. Только администратор управляет операциями и сохраняет параметры пересчёта в Runtime-настройках.',
    'mapping.loadingData': 'загрузка данных',
    'mapping.loadingLightZabbix': 'Загрузка легкого Zabbix catalog',
    'mapping.loadingLightZabbixMeta': 'CMDBuild и Conversion Rules уже доступны; полный Zabbix catalog не загружается в управление правилами конвертации',
    'mapping.lazyLoadingMeta': 'данные раздела загружаются по требованию',
    'mapping.loadErrorTitle': 'Ошибка загрузки управления правилами конвертации',
    'mapping.loadErrorHelp': 'Ошибка показана здесь, чтобы не искать ее в console браузера.',
    'validation.deleteFromRules': 'Удалить из правил',
    'validation.deleteFromRulesHelp': 'Отметьте, чтобы удалить эту отсутствующую ссылку из JSON правил.',
    'validation.createHostProfile': 'Создать host profile',
    'validation.createHostProfileHelp': 'Отметьте, чтобы автоматически добавить минимальный host profile для этого класса в draft JSON.',
    'validation.replaceAddressField': 'Заменить address leaf',
    'validation.replaceAddressFieldHelp': 'Отметьте, чтобы заменить адресное поле host profile на найденный IP/DNS leaf этого класса.',
    'validation.applySelected': 'Применить выбранное',
    'validation.confirmDeleteSelected': 'Удалить выбранные элементы из JSON правил ({count}) и сохранить исправленный файл через браузер? Backend rules-файл не изменится.',
    'validation.review.title': 'Проверка удаления правила',
    'validation.review.message': 'Правило "{name}" содержит одновременно консистентные и неконсистентные части. Проверьте JSON: можно сохранить правку, удалить правило целиком или отказаться.',
    'validation.review.applyEdit': 'Сохранить правку',
    'validation.review.deleteAnyway': 'Удалить все равно',
    'validation.review.cancel': 'Отказаться',
    'validation.review.invalidJson': 'JSON правила не разобран: {message}',
    'validation.review.cancelled': 'Удаление правил отменено.',
    'validation.review.noRules': 'Для выбранных расхождений не найдено rules, которые можно удалить целиком.',
    'webhooks.analyze': 'Проанализировать rules',
    'webhooks.loadFromCmdb': 'Загрузить из CMDB',
    'webhooks.applyToCmdb': 'Загрузить в CMDB',
    'webhooks.syncAuthorization': 'Синхронизировать Authorization',
    'webhooks.deleteSelected': 'Удалить выбранные',
    'webhooks.operations': 'Операции',
    'webhooks.details': 'Детали',
    'webhooks.selected': 'Выбрано',
    'webhooks.action': 'Действие',
    'webhooks.code': 'Code',
    'webhooks.target': 'Класс',
    'webhooks.event': 'Событие',
    'webhooks.reason': 'Причина',
    'webhooks.noOperations': 'Операций нет. Текущие webhooks соответствуют rules.',
    'webhooks.noData': 'Загрузите webhooks из CMDB и выполните анализ rules.',
    'webhooks.summary': 'CMDB webhooks: {current}. План операций: создать {create}, изменить {update}, удалить {delete}. Выбрано: {selected}.',
    'webhooks.summaryEmpty': 'План операций пуст. Загружено CMDB webhooks: {current}.',
    'webhooks.requirementsSummary': 'Требования webhooks по rules: классов {classes}, payload-полей {fields}.',
    'webhooks.planDetails': 'Раскройте payload строки, чтобы увидеть добавляемые, удаляемые и актуальные значения.',
    'webhooks.missingPayloadFields': 'В текущих CMDBuild webhooks отсутствуют поля payload, которые нужны rules: {items}. Загрузите выбранные операции в CMDB или обновите webhooks вручную.',
    'webhooks.missingPayloadFieldsMore': 'Еще записей: {count}.',
    'webhooks.statusLoaded': 'Webhooks загружены из CMDB: {count}.',
    'webhooks.statusAnalyzed': 'Анализ rules выполнен. Операций: {count}.',
    'webhooks.statusSelectionChanged': 'Выбор операций изменен.',
    'webhooks.statusApplied': 'Операции применены в CMDB: {count}.',
    'webhooks.statusDeleted': 'Удаление применено в CMDB: {count}.',
    'webhooks.statusAuthorizationSynced': 'Синхронизация Authorization завершена: изменено {count}, пропущено {skipped}.',
    'webhooks.statusAuthorizationIncomplete': 'Синхронизация Authorization не завершена: изменено {count}, пропущено {skipped}, не подтверждено {failed}.',
    'webhooks.authorizationNotConfigured': 'Не настроен Bearer token для создания webhook или синхронизации Authorization. Проверьте конфигурацию monitoring-ui-api.',
    'webhooks.authorizationInvalid': 'В конфигурации webhook Authorization задан некорректный Bearer token.',
    'webhooks.authorizationConflict': 'В настройках webhook Authorization указаны два разных токена. Проверьте конфигурацию monitoring-ui-api.',
    'webhooks.authorizationTargetNotConfigured': 'Укажите разрешённый адрес получателя webhook в настройках среды выполнения.',
    'webhooks.confirmApply': 'Применить выбранные операции к CMDBuild webhooks? Это изменит управляемую систему. Операций: {count}.',
    'webhooks.confirmSyncAuthorization': 'Синхронизировать Authorization у всех наших CMDBuild webhooks? Это отдельная операция: payload/rules не меняются. Загружено записей: {count}.',
    'webhooks.confirmNoSelection': 'Выберите хотя бы одну операцию.',
    'webhooks.confirmDeleteSelected': 'Удалить выбранные CMDBuild webhooks? Это изменит управляемую систему. Операций удаления: {count}.',
    'webhooks.confirmNoDeleteSelection': 'Выберите хотя бы одну операцию удаления.',
    'webhooks.reasonMissing': 'webhook отсутствует в CMDB',
    'webhooks.reasonChanged': 'конфигурация отличается: {fields}',
    'webhooks.reasonChangedMissingPayload': 'конфигурация отличается: {fields}; отсутствуют payload поля: {missing}',
    'webhooks.reasonObsolete': 'управляемый webhook больше не нужен по rules',
    'webhooks.actionCreate': 'Создать',
    'webhooks.actionUpdate': 'Изменить',
    'webhooks.actionDelete': 'Удалить',
    'webhooks.actionCurrent': 'Текущий',
    'webhooks.reasonCurrent': 'загружен из CMDB',
    'webhooks.payload': 'Payload',
    'webhooks.edit': 'Редактировать',
    'webhooks.expandPayload': 'Раскрыть',
    'webhooks.collapsePayload': 'Свернуть',
    'webhooks.editTitle': 'Редактирование webhook',
    'webhooks.editHelp': 'Измените JSON конкретного webhook. Для строки текущего CMDB webhook будет создана update-операция в плане; загрузка в CMDB выполняется только кнопкой "Загрузить в CMDB".',
    'webhooks.saveEdit': 'Сохранить правку',
    'webhooks.invalidJson': 'JSON webhook не разобран: {message}',
    'webhooks.statusEdited': 'Webhook изменен в текущем плане.',
    'webhooks.payloadEmpty': 'Payload пустой.',
    'webhooks.payloadCurrent': 'актуальное',
    'webhooks.payloadAdded': 'добавляется',
    'webhooks.payloadDeleted': 'удаляется',
    'webhooks.detailsHint': 'Нажмите значение в столбце "Действие", чтобы открыть детали под строкой; общий блок деталей находится под таблицей.',
    'webhooks.currentDetailsHint': 'Загруженные из CMDB webhooks показаны ниже. Нажмите "Проанализировать rules", чтобы построить план операций.',
    'webhooks.summaryLoaded': 'CMDB webhooks загружены: {current}. План операций еще не построен.',
    'webhooks.ownershipNote': 'Операции create/update/delete применяются только к owned managed webhooks cmdb2monitoring; чужие webhooks остаются вне плана.',
    'webhooks.targetNotConfigured': 'URL получателя CMDBuild webhook не задан. Укажите его в Runtime-настройках.',
    'events.readFailed': 'Не удалось прочитать события Kafka. Идентификатор диагностики: {eventReadId}.',
    'audit.storageIntro': 'Аудит будет использовать хранилище, выбранное в Runtime-настройках. PostgreSQL предназначен для средних и крупных инсталляций, SQLite - для разработки и небольших инсталляций.',
    'audit.quickTitle': 'Быстрый аудит',
    'audit.quickIntro': 'Быстрый аудит читает CMDBuild и Zabbix, сравнивает основные параметры постановки на мониторинг и не меняет управляемые системы.',
    'audit.quickClass': 'Класс CMDBuild',
    'audit.quickMaxCards': 'Максимум карточек на класс',
    'audit.quickOffset': 'Offset карточек',
    'audit.quickIncludeDescendants': 'Включить дочерние классы',
    'audit.quickOnlyRulesClasses': 'Только классы из правил',
    'audit.quickRun': 'Запустить быстрый аудит',
    'audit.quickNext': 'Следующий пакет',
    'audit.quickStatusNotRun': 'Быстрый аудит еще не запускался.',
    'audit.quickStatusDone': 'Быстрый аудит выполнен. Ошибок: {error}, предупреждений: {warning}, OK: {ok}.',
    'audit.quickSeverity': 'Статус',
    'audit.quickObject': 'Объект',
    'audit.quickProfile': 'Профиль',
    'audit.quickBinding': 'Binding',
    'audit.quickHost': 'Host',
    'audit.quickAddress': 'Адрес',
    'audit.quickGroupsTemplates': 'Groups/Templates',
    'audit.quickMaintenance': 'Maintenance',
    'audit.quickNotes': 'Замечания',
    'audit.quickNoResults': 'Результатов быстрого аудита нет.',
    'audit.quickExpected': 'ожидается',
    'audit.quickActual': 'факт',
    'audit.quickSummaryAt': 'Время аудита',
    'audit.quickSummaryScope': 'Область',
    'audit.quickSummaryOffset': 'Offset',
    'audit.quickSummaryClasses': 'Классов',
    'audit.quickSummaryCards': 'Карточек',
    'audit.quickSummaryProfiles': 'Профилей',
    'audit.quickSummaryOk': 'OK',
    'audit.quickSummaryWarning': 'Предупреждений',
    'audit.quickSummaryError': 'Ошибок',
    'audit.quickBindingEmpty': 'пусто',
    'audit.modelIntro': 'Подготовка CMDBuild добавляет zabbix_main_hostid в классы, участвующие в правилах конвертации, и создает класс ZabbixHostBinding для дополнительных hostProfiles.',
    'audit.analyzeModel': 'Проверить модель CMDBuild',
    'audit.applyModel': 'Применить подготовку CMDBuild',
    'audit.bindingParentClass': 'Где создать ZabbixHostBinding',
    'audit.bindingParentRoot': 'Корень CMDBuild / Class',
    'audit.participatingClasses': 'Участвующие классы',
    'audit.className': 'Класс',
    'audit.mainHostId': 'zabbix_main_hostid',
    'audit.action': 'Действие',
    'audit.bindingClass': 'ZabbixHostBinding',
    'audit.attribute': 'Атрибут',
    'audit.status': 'Статус',
    'audit.statusNotAnalyzed': 'Нажмите "Проверить модель CMDBuild".',
    'audit.statusAnalyzed': 'План CMDBuild построен. Операций: {count}.',
    'audit.statusApplied': 'Подготовка CMDBuild выполнена. Операций: {count}.',
    'audit.statusFailed': 'Операция аудита не выполнена: {message}',
    'audit.confirmApply': 'Применить подготовку CMDBuild? Будут созданы недостающие атрибуты и класс ZabbixHostBinding. Операций: {count}.',
    'audit.onlyAdmin': 'Применение доступно только администратору.',
    'audit.exists': 'есть',
    'audit.missing': 'отсутствует',
    'audit.create': 'создать',
    'audit.none': 'не требуется',
    'audit.classMissing': 'класс отсутствует',
    'audit.inherited': 'наследуется',
    'audit.bindingParent': 'Parent',
    'audit.operations': 'Операций',
    'audit.ready': 'Модель CMDBuild уже подготовлена.',
    'audit.noClasses': 'Участвующие классы не найдены.',
    'audit.summaryClass': 'Класс',
    'audit.summaryState': 'Состояние',
    'audit.summaryRulesVersion': 'Rules version',
    'audit.summarySchemaVersion': 'Schema version',
    'audit.summaryParent': 'Родительский класс',
    'audit.summaryCatalogSynced': 'CMDBuild catalog',
    'nav.group.overview': 'Обзор',
    'nav.group.rules': 'Правила мониторинга',
    'nav.group.admin': 'Администрирование',
    'nav.group.system': 'Система',
    'nav.dashboard': 'Панель',
    'nav.events': 'События',
    'nav.systemAudit': 'Аудит',
    'nav.profiles': 'Профили',
    'nav.eventRoutes': 'Маршруты событий',
    'nav.general': 'Общее',
    'general.hosts': 'Управление узлами Zabbix',
    'general.scope': 'Общая настройка всех профилей мониторинга. При создании узел всегда получает имена из профиля. Сохранение настройки не запускает массовое переименование.',
    'general.rename': 'Включено: при следующем подходящем событии обновления конвертер передаёт техническое и видимое имя, рассчитанные по профилю. Например, при шаблоне ${Code} изменение кода КЕ с pc-01 на pc-02 может переименовать связанный узел.',
    'general.keep': 'Выключено: существующие имена сохраняются, остальные параметры узла обновляются по правилам.',
    'general.risk': 'Перед включением проверьте отчёты и интеграции, которые ищут узлы по имени. Связь по hostid и адрес IP/DNS интерфейса не зависят от переименования.',
    'control.saved': 'Сохранённые правила',
    'control.draft': 'Текущий черновик',
    'control.version': '{source} · Версия: {version}',
    'conditions.scope': 'Профиль задаёт класс КЕ. Условие проверяется для каждой карточки этого класса при обработке события. «Всегда» не добавляет ограничений к профилю.',
    'conditions.values': 'Атрибуты и значения',
    'conditions.text': 'Слева выберите поле. Справа введите текст или начните с ${ для выбора атрибута той же КЕ. Например, DNSName = ${Code}.company.ru. В ${Name|Code} берётся первое непустое значение. «Равно» и «не равно» сравнивают текст без учёта регистра. «Пусто» и «заполнено» проверяют только левое поле.',
    'conditions.regex': 'Регулярное выражение ищет совпадение, отрицательный вариант требует его отсутствия. Для всей строки используйте ^ и $, для игнорирования регистра добавьте (?i) в начало. Атрибут вставляется как текст: при Code = srv.01 пример совпадёт с srv.01-DEV1, но не с srvX01-DEV1.',
    'conditions.ip': 'Наборы адресов IPv4',
    'conditions.formats': 'Обе стороны: IP, диапазон 10.0.0.1-10.0.0.9, подсеть 10.0.0.0/24 или список через пробел либо запятую. Допустимы ${Start}-${End} и ${Network}/${Mask}. Маски /255.255.255.0 и /0.0.0.63 означают /24 и /26 соответственно. Крайние маски пишите как /0 и /32.',
    'conditions.sets': '«Равно» сравнивает все адреса независимо от порядка и повторов. «Входит в» требует, чтобы все адреса слева были справа. «Содержит» проверяет обратное. «Пересекается» требует хотя бы один общий адрес. «Не» отрицает выбранную проверку.',
    'conditions.difference': 'Пример: 10.0.0.1,172.16.0.1 пересекается с 10.0.0.0/8, но не входит целиком. Чтобы исключить даже частичное совпадение, выберите «не пересекается».',
    'conditions.invalid': 'Если значение подстановки отсутствует или адрес некорректен, результат сравнения неизвестен. Отрицание не делает его истинным.',
    'conditions.groups': 'Группы условий: ICMP Ping',
    'conditions.logic': 'И требует выполнения всех условий, ИЛИ — хотя бы одного. НЕ меняет результат одного условия или группы на обратный.',
    'conditions.example': '(Criticality != Критический И\n IPAddress входит в 10.0.0.0/8 И\n IPAddress не входит в 10.10.0.0/16)\nИЛИ\n(IPAddress входит в ${MonitoringNetwork} И\n MonitoringEnabled = 1)',
    'conditions.result': 'Для ICMP Ping достаточно любой из двух групп. Если не сработало ни одно правило назначения шаблона, объект не ставится на мониторинг.',
    'mapping.conditionOperator.ipv4Equals': 'IPv4: равно',
    'mapping.conditionOperator.ipv4NotEquals': 'IPv4: не равно',
    'mapping.conditionOperator.ipv4In': 'IPv4: входит в',
    'mapping.conditionOperator.ipv4NotIn': 'IPv4: не входит в',
    'mapping.conditionOperator.ipv4Contains': 'IPv4: содержит',
    'mapping.conditionOperator.ipv4NotContains': 'IPv4: не содержит',
    'mapping.conditionOperator.ipv4Intersects': 'IPv4: пересекается',
    'mapping.conditionOperator.ipv4NotIntersects': 'IPv4: не пересекается',
    'eventRoutes.create': 'Создание',
    'eventRoutes.update': 'Изменение',
    'eventRoutes.delete': 'Удаление',
    'eventRoutes.reload': 'Перезагрузить',
    'eventRoutes.reloadConfirm': 'Перезагрузить правила? Все несохранённые изменения общего черновика будут потеряны.',
    'eventRoutes.readOnly': 'Публикация правил запрещена настройками сервера. Изменения доступны только в черновике.',
    'eventRoutes.unconfirmed': 'Применение сохранённых маршрутов не подтверждено: {reason}.',
    'eventRoutes.savedNotApplied': 'Правила сохранены, но применение не подтверждено. {details}',
    'eventRoutes.enabled': 'Включено',
    'lifecycle.title': 'Жизненный цикл узла Zabbix',
    'lifecycle.onEntityDelete': 'При удалении КЕ',
    'lifecycle.onNoMatch': 'При потере соответствия правилам',
    'lifecycle.ignore': 'Ничего не делать',
    'lifecycle.disable': 'Отключить',
    'lifecycle.delete': 'Удалить',
    'lifecycle.scope': 'Для каждого активного профиля класса выбираются два независимых действия. При изменении КЕ и пересчёте соответствие теряется, если не выполнено условие профиля или ни одно правило назначения шаблона не совпало. Группы, теги и макросы не определяют соответствие.',
    'lifecycle.disableHelp': 'Отключение сохраняет узел, историю и привязку. При восстановлении соответствия статус по правилам возвращается только узлам, отключённым автоматически. Ручное отключение сохраняется.',
    'lifecycle.deleteHelp': 'Удаление узла необратимо. При удалении КЕ оно выполняется автоматически, при потере соответствия требуется подтверждение администратора в «Контроле правил». Без подтверждённой принадлежности узел не изменяется.',
    'lifecycle.example': 'Пример: для всех узлов при потере соответствия выбрано «Отключить». Профиль сервера может переопределить только это действие на «Ничего не делать». Изменение настроек само по себе пересчёт не запускает.',
    'lifecycle.confirm': 'Изменённые политики могут отключить узлы или необратимо удалить их из Zabbix. При удалении КЕ подтверждение отдельного узла не запрашивается. Применить?',
    'lifecycle.queue': 'Заявки на удаление узлов',
    'lifecycle.empty': 'Заявок нет.',
    'lifecycle.approve': 'Подтвердить удаление',
    'lifecycle.confirmHost': 'Повторно проверить и необратимо удалить узел {host} из Zabbix?',
    'lifecycle.cancel': 'Отменить',
    'lifecycle.pending': 'Ожидает подтверждения',
    'lifecycle.approved': 'Подтверждено',
    'lifecycle.sent': 'Проверка',
    'lifecycle.executing': 'Удаляется',
    'lifecycle.done': 'Удалён',
    'lifecycle.cancelled': 'Отменено',
    'lifecycle.stale': 'Устарело',
    'lifecycle.failed': 'Ошибка',
    'lifecycle.uncertain': 'Требуется сверка с Zabbix',
    'lifecycle.profile_condition_failed': 'Условие профиля не выполнено',
    'lifecycle.no_template_rule_matched': 'Нет совпадения по шаблонам',
    'lifecycle.profile': 'Профиль',
    'lifecycle.reason': 'Причина',
    'lifecycle.status': 'Состояние',
    'lifecycle.ci': 'КЕ',
    'lifecycle.matches': 'Условие и шаблон совпали',
    'lifecycle.noTemplates': 'Нет активных правил назначения шаблона',
    'lifecycle.noUpdate': 'Маршрут update выключен',
    'lifecycle.apply': 'Создать или обновить',
    'lifecycle.inactive': 'Профиль выключен',
    'lifecycle.approval': 'с подтверждением',
    'lifecycle.pendingCount': 'Ожидают подтверждения: {count}',
    'eventRoutes.helpTitle': 'Как события CMDBuild влияют на узлы Zabbix',
    'eventRoutes.scope': 'Маршруты выбирают входящие события CMDBuild: создание (create), изменение (update) и удаление (delete) карточки. Отключение create не запрещает создание узла при update.',
    'eventRoutes.onUpdate': 'При update без Host ID система ищет узел по служебному тегу источника, класса, КЕ и профиля. Если совпадений нет, правило назначило шаблон, а имена корректны и свободны, узел создаётся. Переименование существующих узлов регулируется отдельно.',
    'eventRoutes.binding': 'При одном совпадении узел обновляется и привязка восстанавливается. Если записанный Host ID не найден, поиск завершился ошибкой или совпадений несколько, новый узел не создаётся.',
    'eventRoutes.example': 'Пример: КЕ уже была в CMDBuild до подключения мониторинга. После добавления IP-адреса изменение карточки может впервые поставить её на мониторинг. Это относится и к пересчёту зависимостей.',
    'eventRoutes.routeRequired': 'Активным профилям нужен хотя бы один маршрут create или update.',
    'eventRoutes.missing': 'Маршрут отсутствует или задан неоднократно. Исправьте JSON правил.',
    'eventRoutes.draftChanged': 'В общем черновике правил есть несохранённые изменения.',
    'eventRoutes.webhooksConfirm': 'Маршруты применены. Перейти к анализу webhooks CMDBuild? Изменения в CMDBuild не будут применены автоматически.',
    'eventRoutes.draftConfirm': 'Будут опубликованы все изменения общего черновика. Изменённые разделы: {sections}. Продолжить?',
    'eventRoutes.loadFailed': 'Не удалось загрузить черновик и каталог. Показаны только активные маршруты: {error}',
    'eventRoutes.cancelled': 'Публикация отменена. Изменения остались в черновике.',
    'nav.mapping': 'Управление правилами конвертации',
    'nav.webhooks': 'Настройка webhooks',
    'nav.cmdbuildAdmin': 'Операции CMDBuild',
    'nav.settings': 'Настройки',
    'nav.authSettings': 'Авторизация',
    'nav.runtimeSettings': 'Runtime-настройки',
    'nav.gitSettings': 'Настройка git',
    'nav.about': 'About',
    'nav.help': 'Справка',
    'nav.logout': 'Выйти',
    'settings.runtimeConnections': 'Runtime-настройки подключений',
    'settings.settingsFile': 'Файл настроек',
    'settings.usersFile': 'Файл пользователей',
    'settings.cmdbuildUrl': 'CMDBuild URL',
    'settings.cmdbuildWebhookTargetUrl': 'CMDBuild webhook URL',
    'settings.cmdbuildWebhookTargetUrlNote': 'URL должен быть достижим из CMDBuild и заканчиваться на /webhooks/cmdbuild. После изменения можно пересобрать план управляемых webhook; применение в CMDBuild выполняется отдельной командой.',
    'settings.maxTraversalDepth': 'Максимальная глубина рекурсии domains&reference&lookups',
    'settings.catalogSyncTimeout': 'Таймаут синхронизации CMDBuild catalog, сек.',
    'settings.maxTraversalDepthNote': 'Изменение заработает только после logout и пересинхронизации CMDBuild catalog.',
    'settings.zabbixApi': 'Zabbix API',
    'settings.zabbixApiKey': 'Zabbix API key',
    'settings.auditStorage': 'Хранилище аудита',
    'settings.auditStorageProvider': 'СУБД хранилища',
    'settings.auditStorageSchema': 'Схема',
    'settings.auditStorageConnectionString': 'Строка подключения',
    'settings.auditStorageConnectionStringPlaceholder': 'Data Source=state/audit-dev.sqlite',
    'settings.auditStorageCommandTimeout': 'Таймаут команды, сек',
    'settings.auditStorageAutoMigrate': 'Автоматически применять миграции аудита',
    'settings.auditStorageNote': 'SQLite используется для разработки и небольших инсталляций: ориентир до 1000 объектов на мониторинге, допустимо до 2000 при умеренном потоке событий и коротком хранении аудита. Для большего объема, высокой параллельности или длительного хранения используйте PostgreSQL. Production connection string не храните в git.',
    'settings.zabbixDynamicTargets': 'Динамическое расширение Zabbix из CMDBuild leaf',
    'settings.allowDynamicTagsFromCmdbLeaf': 'Разрешить динамическое расширение Zabbix Tags из CMDBuild leaf',
    'settings.allowDynamicHostGroupsFromCmdbLeaf': 'Разрешить динамическое создание Zabbix Host groups из CMDBuild leaf',
    'settings.dynamicTargetsNote': 'Галки разрешают редактору правил сохранять targetMode=dynamicFromLeaf только для Tags и Host groups. Для Host groups Zabbix writer при разрешенном создании подставит созданный groupid в тот же host payload. Используйте функцию после анализа разнообразия leaf-значений: неконтролируемые изменения этих атрибутов в CMDBuild приведут к такому же объему динамических изменений в Zabbix.',
    'settings.rulesStorage': 'Файл правил конвертации',
    'settings.rulesFilePath': 'Путь к файлу правил',
    'settings.rulesFilePathPlaceholder': 'rules/cmdbuild-to-zabbix-host-create.json',
    'settings.rulesReadFromGit': 'Использовать git как источник данных конвертации',
    'settings.rulesRepositoryUrl': 'Git repository URL',
    'settings.rulesRepositoryUrlPlaceholder': 'https://git.example.org/cmdb2monitoring/conversion-rules.git',
    'settings.rulesRepositoryPath': 'Путь к локальной git working copy',
    'settings.rulesRepositoryPathPlaceholder': 'rules-git-working-copy',
    'settings.rulesReadModeDisk': 'Для нашей тестовой системы: читать с диска, файл {path}.',
    'settings.rulesReadModeGit': 'Режим git: URL указывает на repository, внутри него ожидается файл {path}.',
    'settings.rulesGitFileNote': 'При включении git внутри repository ожидается файл правил по пути, указанному выше.',
    'settings.rulesStorageNote': 'UI сохраняет rules через браузер; публикация в git выполняется оператором вне приложения.',
    'gitSettings.rulesStorage': 'Хранение файла правил конвертации',
    'gitSettings.currentState': 'Текущее состояние',
    'gitSettings.check': 'Проверить доступ',
    'gitSettings.loadSettings': 'Загрузить настройки',
    'gitSettings.loadFromDisk': 'Загрузить с диска',
    'gitSettings.loadFromGit': 'Загрузить с git',
    'gitSettings.saveToGit': 'Сохранить в git',
    'gitSettings.saveSettings': 'Сохранить настройки',
    'gitSettings.save': 'Сохранить настройки',
    'gitSettings.scopeNote': 'Настройка микросервиса по конвертации, который использует файл конвертации, не зависит от настроек ниже, здесь управляется только копиями, размещение которых в продуктивных местах хранение лежит в области ответственности администратора системы.',
    'gitSettings.resolvedPath': 'Resolved path',
    'gitSettings.readMode': 'Режим чтения',
    'gitSettings.schemaVersion': 'schemaVersion',
    'gitSettings.rulesVersion': 'rulesVersion',
    'gitSettings.loaded': 'Git-настройки загружены.',
    'gitSettings.saved': 'Git-настройки сохранены.',
    'gitSettings.dirty': 'Есть несохраненные git-настройки.',
    'gitSettings.checkOk': 'Загрузка выполнена: {message}',
    'gitSettings.checkFailed': 'Загрузка завершилась ошибкой: {message}',
    'gitSettings.exported': 'Файлы записаны в git-копию: {rulesPath}; webhook artifact: {webhooksPath}. Commit/push не выполнялись.',
    'zabbixMetadata.synced': 'Метаданные Zabbix синхронизированы.',
    'zabbixMetadata.conflictRuleHelp': 'Назначение конфликтующих templates заблокировано метаданными Zabbix. Добавьте или исправьте templateConflictRules, чтобы явно очистить несовместимый template перед отправкой в Zabbix.',
    'zabbixMetadata.conflictEditor': 'Несовместимые Zabbix templates: {message}',
    'catalog.cmdbuildSummary': 'Получено: {syncedAt}. Classes: {classes}. Attributes: {attributes}. Domains: {domains}. Lookups: {lookups}.',
    'catalog.diagnosticsDetails': 'Диагностика cache CMDBuild',
    'catalog.notLoaded': 'Каталог еще не загружен.',
    'settings.kafkaEvents': 'Kafka Events',
    'settings.idp': 'IdP/SAML2/OAuth2/LDAP',
    'settings.authModeTitle': 'Режим авторизации',
    'settings.authMode': 'Режим авторизации',
    'settings.authModeLocal': 'Локальная',
    'settings.authModeMsad': 'MS AD / LDAP',
    'settings.authModeIdp': 'IdP',
    'settings.saveAuth': 'Сохранить авторизацию',
    'settings.saveRuntime': 'Сохранить runtime',
    'settings.idpProvider': 'Протокол IdP',
    'settings.roleMapping': 'Соответствие ролей группам',
    'settings.groupsColumn': 'Группы (по одной на строку)',
    'settings.groupsSource': 'Источник групп',
    'settings.idToken': 'Проверенный ID token',
    'settings.samlGroups': 'Атрибут групп SAML',
    'settings.testIdp': 'Проверить доступ',
    'settings.checkLogin': 'Логин администратора',
    'settings.checkPassword': 'Пароль',
    'settings.checkRequired': 'Для сохранения подтвердите доступ администратора. После применения потребуется повторный вход.',
    'settings.unsavedSections': 'Сначала сохраните или отмените изменения: {sections}.',
    'settings.checkResult': 'Источник: {source}. Пользователь: {login}. Группы: {groups}. Роли: {roles}.',
    'settings.noAdmin': 'Нет роли admin. Сохранение недоступно.',
    'settings.noWindow': 'Разрешите открытие окна входа.',
    'settings.checkFailed': 'Не удалось подтвердить вход. Повторите проверку.',
    'settings.users': 'Локальные пользователи и роли',
    'settings.localUsersActive': 'Локальные пользователи активны',
    'settings.resetUser': 'Пользователь',
    'settings.resetPassword': 'Новый пароль',
    'settings.mustChangePassword': 'Потребовать смену при входе',
    'settings.loadUsers': 'Загрузить пользователей',
    'settings.resetUserPassword': 'Сбросить пароль',
    'settings.userColumn': 'Пользователь',
    'settings.roleColumn': 'Роль',
    'settings.mustChangeColumn': 'Смена пароля',
    'toast.runtimeSaved': 'Runtime-настройки сохранены',
    'toast.runtimeSavedResyncRequired': 'Runtime-настройки сохранены. Новая глубина заработает только после logout и пересинхронизации CMDBuild catalog.',
    'toast.maxTraversalDepthChanged': 'Новая глубина заработает только после logout и пересинхронизации CMDBuild catalog.',
    'toast.idpSaved': 'Настройки авторизации сохранены',
    'toast.rulesReloaded': 'Правила конвертации перечитаны',
    'toast.rulesFileSaved': 'Файл rules сохранен: {name}',
    'rules.sourceStatus': 'Источник правил: {mode}; версия: {version}',
    'rules.sourceStatusHelp': 'Источник правил: {mode}; версия: {version}; файл: {path}; resolved path: {resolvedPath}',
    'rules.draftNotApplied': 'Черновик не применен: активный файл и конвертер продолжают использовать опубликованную версию.',
    'rules.sourceActive': 'активный файл',
    'rules.sourceDisk': 'диск',
    'rules.sourceGit': 'git',
    'rules.sourceUnknown': 'не определен',
    'common.running': 'Выполняется...',
    'action.status.running': 'Выполняется: {label}',
    'action.status.done': 'Готово: {label}',
    'action.status.cancelled': 'Отменено: {label}',
    'action.status.failed': 'Не выполнено: {label}. {message}',
    'settings.runtimeStatusLoaded': 'Runtime-настройки загружены. Несохраненных изменений нет.',
    'settings.runtimeStatusSaved': 'Runtime-настройки сохранены. Изменения применены в UI/API.',
    'settings.runtimeStatusSavedResyncRequired': 'Runtime-настройки сохранены. Изменения применены в UI/API; новая глубина заработает после logout и пересинхронизации CMDBuild catalog.',
    'settings.runtimeStatusDirty': 'Есть несохраненные Runtime-настройки. Нажмите "Сохранить runtime", чтобы применить изменения, или "Загрузить", чтобы вернуть значения из файла.',
    'settings.runtimeStatusSaveFailed': 'Runtime-настройки не сохранены: {message}',
    'settings.runtimeStatusLoadFailed': 'Runtime-настройки не загружены: {message}',
    'settings.webhookTargetRebuildConfirm': 'CMDBuild webhook URL изменен. Загрузить управляемые webhooks и пересобрать план обновления? Изменения в CMDBuild не будут применены автоматически.',
    'settings.webhookTargetRebuildSkipped': 'URL сохранен. План CMDBuild webhook не пересобран.',
    'settings.runtimeUnsavedConfirm': 'Есть несохраненные Runtime-настройки. Покинуть страницу без сохранения?',
    'settings.runtimeDiscardConfirm': 'Есть несохраненные Runtime-настройки. Загрузить значения из файла и сбросить текущие изменения?',
    'about.title': 'About',
    'about.text': 'Спроектировано и овеществлено Игорем Ляпиным email:igor.lyapin@gmail.com 2026\nПод лицензией GNU GPLv3.',
    'about.version': 'Версия приложения',
    'common.clearSelection': 'Снять выделение',
    'common.close': 'Закрыть',
    'common.load': 'Загрузить',
    'common.undo': 'Отменить',
    'common.redo': 'Вернуть',
    'common.saveFileAs': 'Сохранить файл как',
    'common.selectAll': 'Выбрать все',
    'common.clear': 'Очистить',
    'common.refresh': 'Обновить',
    'common.validate': 'Проверить',
    'common.sync': 'Синхронизировать',
    'common.delete': 'Удалить',
    'common.saveFileNamePrompt': 'Имя файла для сохранения {description}',
    'common.loading': 'Загрузка',
    'mapping.mode': 'Режим',
    'mapping.modeView': 'Режим просмотра',
    'mapping.modeEdit': 'Режим редактирования',
    'mapping.action': 'Действие',
    'mapping.actionAdd': 'Добавление правила',
    'mapping.actionModify': 'Модификация правила',
    'mapping.actionDelete': 'Удаление правил',
    'mapping.modifyRule': 'Правило для изменения',
    'mapping.ruleProfile': 'Профиль мониторинга',
    'mapping.hostNaming': 'Имя узла Zabbix',
    'mapping.hostNamingEnabled': 'Использовать конструктор имени',
    'mapping.hostNamingHost': 'Техническое имя',
    'mapping.hostNamingSame': 'Одинаковые имена',
    'mapping.hostNamingVisible': 'Видимое имя',
    'mapping.namingHelpTitle': 'Как формируется имя узла Zabbix',
    'mapping.namingTechnical': 'Техническое имя (host) должно быть уникальным в Zabbix. Оно не заменяет идентификатор узла (hostid) и не задаёт адрес подключения IP/DNS.',
    'mapping.namingVisible': 'Видимое имя (name) отображается в интерфейсе Zabbix. При включённом параметре «Одинаковые имена» оно повторяет техническое имя.',
    'mapping.namingOrder': 'Порядок подстановки',
    'mapping.namingSource': 'Введите ${ и выберите атрибут класса. При обработке события конвертер подставит его значение из КЕ. По умолчанию используется ${Code}.',
    'mapping.namingFallback': 'Для резервного значения введите | перед закрывающей скобкой. Внутри каждой подстановки берётся первое непустое значение слева направо. Если все пусты, имя не сформируется.',
    'mapping.namingResult': 'Обычный текст и подстановки объединяются. Каждое имя должно содержать от 1 до 128 символов. Для технического допустимы латинские буквы, цифры, пробел, точка, дефис и подчёркивание.',
    'mapping.namingExamples': 'Примеры',
    'mapping.namingPattern': 'Выражение',
    'mapping.namingOutput': 'Результат',
    'mapping.namingEmpty': 'если brlCIName пуст',
    'mapping.renameHosts': 'Переименовывать существующие узлы',
    'mapping.hostNamingInvalid': 'Проверьте выражение имени и доступность его атрибутов.',
    'mapping.cmdbClass': 'Класс CMDBuild',
    'mapping.classField': 'Атрибут класса',
    'mapping.dynamicValueField': 'Поле для динамического значения',
    'mapping.structure': 'Структура конвертации',
    'mapping.zabbixTarget': 'Объект/payload Zabbix',
    'mapping.stringTemplate': 'Строка payload',
    'mapping.stringTemplatePlaceholder': 'если пустая, используется выбранный атрибут',
    'mapping.stringTemplateHelp': 'Если строка пустая, в payload будет использоваться выбранный атрибут класса без преобразования.',
    'mapping.stringSourceField': 'Атрибут',
    'mapping.stringRegexField': 'Regex field',
    'mapping.stringRegexPattern': 'Regex pattern',
    'mapping.stringRegexReplacement': 'Replacement',
    'mapping.insertField': 'Вставить field',
    'mapping.insertRegex': 'Вставить regex',
    'mapping.priority': 'Приоритет',
    'strategy.title': 'Стратегии обработки правил',
    'strategy.label': 'Стратегия обработки',
    'strategy.firstMatch': 'Первое совпадение',
    'strategy.allMatches': 'Все совпадения',
    'strategy.inherit': 'Наследовать: {mode}',
    'strategy.count': 'Переопределено: {count}',
    'strategy.global': 'Общая настройка',
    'strategy.profile': 'Настройка профиля',
    'strategy.fixed': 'Только один результат',
    'strategy.pending': 'Выберите тип правила',
    'strategy.invalid': 'Недопустимое значение',
    'strategy.templates': 'Шаблоны Zabbix',
    'strategy.hostGroups': 'Группы узлов',
    'strategy.tags': 'Теги',
    'strategy.hostMacros': 'Макросы узла',
    'strategy.inventoryFields': 'Инвентаризация',
    'strategy.maintenances': 'Обслуживание',
    'strategy.valueMaps': 'Карты значений',
    'strategy.proxies': 'Прокси',
    'strategy.proxyGroups': 'Группа прокси',
    'strategy.interfaceProfiles': 'Профиль интерфейса',
    'strategy.hostStatuses': 'Статус узла',
    'strategy.tlsPskModes': 'Режим TLS PSK',
    'strategy.scope': 'В «Администрирование → Общее» задаётся стратегия для каждого типа правил. Профиль может переопределить её. Для настроек с единственным результатом, например статуса узла, доступно только первое совпадение.',
    'strategy.order': 'Меньшее число проверяется раньше: 10, затем 20. При равных приоритетах действует порядок правил в файле. Остановка касается только текущего типа и профиля.',
    'strategy.example': 'Пример: совпали правила с приоритетом 10 (шаблоны A и B) и 20 (шаблон C). «Первое совпадение» выберет A и B, «Все совпадения» выберет A, B и C. Если нет совпадений по шаблонам, узел не создаётся и не обновляется.',
    'strategy.merge': 'После выбора шаблонов применяются правила конфликтов. При объединении значений одного макроса, поля инвентаризации или однозначного тега используется последнее значение.',
    'strategy.tie': 'Профиль «{profile}», {type}, приоритет {priority}: {names}. При одновременном совпадении сработает первое подходящее правило в порядке файла.',
    'mapping.regex': 'Regex',
    'mapping.conditions': 'Условия срабатывания',
    'mapping.conditionReset': 'Сбросить условие',
    'mapping.conditionWhen': 'Когда',
    'mapping.conditionObject': 'Условия объекта',
    'mapping.conditionGroup': 'Группа',
    'mapping.conditionDelete': 'Удалить',
    'mapping.conditionAddLeaf': '+ Условие',
    'mapping.conditionAddGroup': '+ Группа',
    'mapping.conditionAddNot': '+ НЕ',
    'mapping.conditionValue': 'значение',
    'mapping.conditionAlways': 'всегда',
    'mapping.conditionOperator': 'Оператор условия',
    'mapping.conditionField': 'Поле условия',
    'mapping.conditionPattern': 'Регулярное выражение',
    'mapping.conditionOperator.all': 'И',
    'mapping.conditionOperator.any': 'ИЛИ',
    'mapping.conditionOperator.not': 'НЕ',
    'mapping.conditionOperator.equals': '=',
    'mapping.conditionOperator.notEquals': '!=',
    'mapping.conditionOperator.regex': 'регулярное выражение',
    'mapping.conditionOperator.notRegex': 'не соответствует регулярному выражению',
    'mapping.conditionOperator.exists': 'заполнено',
    'mapping.conditionOperator.empty': 'пусто',
    'mapping.ruleName': 'Имя правила',
    'mapping.ruleNameAuto': 'автоматически',
    'mapping.profilesTitle': 'Профили мониторинга',
    'mapping.profilesHelp': 'Профиль создает отдельный Zabbix host lifecycle для выбранного CMDBuild-класса. Создайте профиль, затем выберите его в форме правила и назначайте templates/groups/tags условиями объекта.',
    'mapping.profileClass': 'Класс CMDBuild',
    'mapping.profileKind': 'Тип профиля',
    'mapping.profileKindMain': 'Основной',
    'mapping.profileKindAdditional': 'Дополнительный',
    'mapping.profileName': 'Имя hostProfile',
    'mapping.profileNamePlaceholder': 'class-main',
    'mapping.profileAddressField': 'Адресный leaf',
    'mapping.profileRecognizedOnly': 'Предлагать распознанные IP/DNS',
    'mapping.profileAddressMode': 'Режим адреса',
    'mapping.profileAddressModeIp': 'IP',
    'mapping.profileAddressModeDns': 'DNS',
    'mapping.profileInterfaceProfile': 'Профиль interfaces[]',
    'mapping.profileCreate': 'Создать профиль',
    'mapping.profileSave': 'Сохранить профиль',
    'mapping.profileDelete': 'Удалить профиль',
    'mapping.profileDeleteShort': 'Удалить',
    'mapping.profileReset': 'Очистить профиль',
    'mapping.profileSelect': 'Выбрать',
    'mapping.profileAssignments': 'Назначения',
    'mapping.additionalProfileCreate': 'Создать отдельный hostProfile для этого leaf',
    'mapping.additionalProfileName': 'Имя hostProfile',
    'mapping.additionalProfileNamePlaceholder': 'serveri-mgmt',
    'mapping.additionalProfileNote': 'Используйте этот режим, если у класса уже есть основной profile, а выбранный IP/DNS leaf должен создать отдельный Zabbix host.',
    'mapping.resetFields': 'Сбросить поля',
    'mapping.addRule': 'Добавить правило конвертации',
    'mapping.saveRuleChanges': 'Сохранить изменения правила',
    'mapping.draftWarning': 'Черновик не применен',
    'mapping.profileRules': 'Правила профиля',
    'mapping.toggleRuleGroup': 'Развернуть или свернуть группу «{group}»',
    'mapping.selectRuleForDelete': 'Выбрать правило «{name}» для удаления из черновика.',
    'mapping.grouping': 'Группировка',
    'mapping.deleteTreeCmdbuild': 'Дерево CMDBuild',
    'mapping.deleteTreeZabbix': 'Дерево Zabbix',
    'mapping.deleteTreeRules': 'Дерево правил',
    'mapping.deleteSelectedRules': 'Удалить выбранные правила',
    'mapping.deleteIntro': 'Удаление меняет только черновик. Классы, поля и объекты CMDBuild и Zabbix не удаляются.',
    'mapping.deleteSelectionNone': 'Правила для удаления не выбраны.',
    'mapping.deleteSelectionSummary': 'Выбрано правил: {count}.',
    'mapping.deleteSelectionMore': 'Еще правил: {count}.',
    'mapping.delete.noRulesInDraft': 'В draft JSON нет правил, которые можно удалить через этот режим.',
    'mapping.delete.chooseProfile': 'Выберите профиль мониторинга, чтобы увидеть правила.',
    'mapping.delete.noProfileRules': 'Для выбранного профиля нет правил.',
    'mapping.confirm.deleteRulesTitle': 'Удалить выбранные правила из draft JSON ({count})?',
    'mapping.confirm.deleteRulesKeepSources': 'Классы и class attribute fields останутся в rules, чтобы не удалить источник, который может использоваться другими правилами.',
    'mapping.confirm.deleteRulesUndo': 'Действие можно отменить через Undo.',
    'mapping.confirm.deleteProfile': 'Удалить hostProfile "{profile}", назначения ({rules}), source fields ({fields}) и классы ({classes}) из draft JSON? Это не удаляет Zabbix host в управляемой системе.',
    'mapping.routes.confirm': 'Для активного профиля нужны маршруты событий. Включить create и update? Это разрешит обработку создания и изменения объектов. Маршрут delete останется без изменений.',
    'mapping.routes.missing': 'В правилах отсутствуют маршруты create или update. Сначала добавьте их в конфигурацию.',
    'mapping.routes.cancelled': 'Профиль не сохранён: настройка маршрутов отменена.',
    'mapping.publish.validationBlocked': 'Правила не применены. Исправьте ошибки и повторите сохранение.',
    'mapping.publish.warningTitle': 'Обнаружены предупреждения. Продолжить публикацию?',
    'mapping.publish.routeRequired': 'Активным профилям нужен включённый маршрут create или update.',
    'mapping.confirm.saveIpDnsTitle': 'В rules найдены проблемы связи IP/DNS class attribute field с Zabbix interface structure.',
    'mapping.confirm.saveIpDnsMore': '... еще {count}',
    'mapping.confirm.saveAnyway': 'Сохранить файлы несмотря на ошибки?',
    'mapping.publish': 'Сохранить и применить',
    'mapping.retryReload': 'Повторить применение',
    'mapping.status.modifyStart': 'Выберите профиль мониторинга и правило для изменения.',
    'mapping.status.beforeSave': 'Перед сохранением проверьте логический контроль правил конвертации: для создания/обновления host должен приходить ipAddress или dnsName.',
    'mapping.status.actionDelete': 'Выберите правила для удаления.',
    'mapping.status.actionModify': 'Список правил ограничен выбранным профилем.',
    'mapping.status.actionAdd': 'Добавьте новое правило конвертации. После добавления будет сразу выполнена проверка IP/DNS для host binding.',
    'mapping.status.defaultAction': 'Добавьте или измените правило конвертации.',
    'mapping.status.profileLoadRulesFirst': 'Сначала загрузите правила конвертации.',
    'mapping.status.profileClassRequired': 'Выберите CMDBuild-класс для профиля.',
    'mapping.status.profileFieldRequired': 'Выберите адресный IP/DNS leaf для профиля.',
    'mapping.status.profileNameRequired': 'Укажите имя hostProfile.',
    'mapping.status.profileFieldNotAddress': 'Поле "{field}" не распознано как IP/DNS leaf.',
    'mapping.status.profileNameExists': 'hostProfile "{profile}" уже есть в rules.',
    'mapping.status.profileMainExists': 'Для класса уже есть применимый hostProfile. Создайте дополнительный профиль или измените существующий.',
    'mapping.status.profileAdditionalNeedsMain': 'Дополнительный профиль создается после основного профиля класса.',
    'mapping.status.profileReadyToCreate': 'Профиль можно создать.',
    'mapping.status.profileReadyToSave': 'Изменения профиля можно сохранить.',
    'mapping.status.profileNoSelection': 'Выберите профиль в списке.',
    'mapping.status.profileNoProfilesForClass': 'Для выбранного класса профилей нет.',
    'mapping.status.profileChooseClass': 'Выберите класс, чтобы увидеть его профили.',
    'mapping.status.profileLoaded': 'Профиль "{profile}" загружен в форму.',
    'mapping.status.profileCreated': 'Создан hostProfile "{profile}" для класса "{className}".',
    'mapping.status.profileUpdated': 'Профиль "{profile}" сохранен. Обновлено ссылок hostProfile в правилах: {refs}.',
    'mapping.status.profileDeleted': 'Профиль "{profile}" удален. Связанных назначений удалено: {count}.',
    'mapping.status.profileReset': 'Поля профиля очищены.',
    'mapping.status.profileNotCreated': 'Профиль не создан: проверьте класс, leaf и имя.',
    'mapping.status.profileRequired': 'Выберите профиль мониторинга в форме правила. Правило без профиля не создается.',
    'mapping.status.profileClassInvalid': 'Выбранный hostProfile должен однозначно определять класс CMDBuild.',
    'mapping.status.profileScopeConditionField': 'Поле условия "{field}" не относится к классу выбранного hostProfile.',
    'mapping.status.profileScopeConditionRequired': 'Правило должно быть связано с выбранным hostProfile.',
    'mapping.status.autoSelected': 'Правило выбрано автоматически: {name}.',
    'mapping.status.resetModify': 'Поля модификации сброшены. Начните с правила, класса, атрибута или структуры конвертации.',
    'mapping.status.resetAdd': 'Поля формы очищены. Выберите leaf field и Zabbix target.',
    'mapping.status.noModifyRule': 'Выберите правило для модификации.',
    'mapping.status.noModifyRuleContext': 'Выберите правило для изменения.',
    'mapping.status.modifyRuleContext': 'Редактируется: {collection} -> {rule}. {meta}',
    'mapping.status.ruleResetNeeded': 'Форма совпадает с выбранным правилом: измените поле или нажмите "Сбросить поля".',
    'mapping.status.noRuleChanges': 'Изменений для сохранения нет: правило совпадает с текущим draft JSON.',
    'mapping.status.canModify': 'Можно редактировать: цепочка однозначна, target совместим, изменения готовы к сохранению.',
    'mapping.status.canAdd': 'Можно добавить правило: цепочка однозначна и target совместим.',
    'mapping.status.undoDone': 'Отмена выполнена.',
    'mapping.status.redoDone': 'Возврат выполнен.',
    'mapping.status.loadMappingFirst': 'Сначала загрузите управление правилами конвертации.',
    'mapping.status.selectRulesForDelete': 'Выберите хотя бы одно правило для удаления.',
    'mapping.status.deletedRulesMissing': 'Выбранные правила уже не найдены в текущем draft JSON.',
    'mapping.status.deletedRules': 'Удалено правил: {count}. Классы и class attribute fields не удалялись автоматически.',
    'mapping.status.chooseCompatibleFieldAdd': 'Выберите совместимое CMDBuild field для нового правила.',
    'mapping.status.chooseCompatibleFieldModify': 'Выберите совместимое CMDBuild field для изменения правила.',
    'mapping.status.classFieldMissing': 'В классе "{className}" нет атрибута для "{field}". Добавьте атрибут в CMDBuild или выберите существующий class attribute field.',
    'mapping.status.multiValueScalarNotAllowed': 'Поле "{field}" может вернуть несколько значений через CMDBuild domain path. Для скалярной Zabbix structure "{target}" выберите обычный scalar/reference leaf или настройте source field с resolve.collectionMode=first.',
    'mapping.status.addedRuleScopedProfile': 'Добавлено правило "{name}" для hostProfile "{profile}".',
    'mapping.status.addedRuleWithProfile': 'Добавлено правило "{name}". Автоматически создан host profile "{profile}" для класса "{className}".',
    'mapping.status.addedRuleWithAdditionalProfile': 'Добавлено правило "{name}". Создан дополнительный host profile "{profile}" для класса "{className}".',
    'mapping.status.modifiedRuleScopedProfile': 'Изменено правило "{name}" для hostProfile "{profile}".',
    'mapping.status.modifiedRuleWithProfile': 'Изменено правило "{name}". Автоматически создан host profile "{profile}" для класса "{className}".',
    'mapping.status.modifyRuleMissing': 'Выбранное правило больше не найдено в draft JSON.',
    'mapping.status.readyButStale': 'Можно редактировать, но {details}',
    'mapping.status.ruleForModifySelected': 'Правило для модификации выбрано.',
    'mapping.status.classSelected': 'Класс CMDBuild получен из профиля.',
    'mapping.status.noClassRestriction': 'Класс CMDBuild определяется выбранным профилем.',
    'mapping.status.leafSelected': 'Поле для динамического значения выбрано.',
    'mapping.status.structureCompatible': 'Conversion structure совместима с выбранным field.',
    'mapping.status.targetSelected': 'Zabbix target выбран.',
    'mapping.status.dynamicTargetSelected': 'Dynamic target из CMDBuild leaf выбран.',
    'mapping.status.prioritySet': 'Priority задан.',
    'mapping.status.regexSaved': 'Regex будет сохранен в rule condition.',
    'mapping.status.ruleNameSetOrAuto': 'Rule name задан или будет сгенерирован автоматически.',
    'mapping.status.additionalProfileOff': 'Дополнительный hostProfile не создается.',
    'mapping.status.additionalProfileOn': 'Будет создан отдельный hostProfile для выбранного leaf.',
    'mapping.status.additionalProfileNameReady': 'Имя дополнительного hostProfile задано.',
    'mapping.status.additionalProfileNameRequired': 'Укажите имя дополнительного hostProfile.',
    'mapping.status.additionalProfileNameInvalid': 'Имя hostProfile после нормализации пустое. Используйте буквы, цифры, точку, дефис или подчеркивание.',
    'mapping.status.additionalProfileNameExists': 'hostProfile "{profile}" уже есть в rules. Выберите другое имя.',
    'mapping.status.additionalProfileUnavailable': 'Отдельный hostProfile можно создать только для IP/DNS interface address rule у класса с уже существующим profile.',
    'mapping.status.modifyNeedsRule': 'Модификация начинается без выбранного rule; выберите rule явно.',
    'mapping.status.selectConcreteClass': 'Выберите конкретный subclass вместо superclass/prototype class.',
    'mapping.status.superclassNotAllowed': 'Superclass/prototype class нельзя использовать как class правила.',
    'mapping.status.chooseLeafField': 'Выберите конечный leaf/source field.',
    'mapping.status.fieldMissingInClass': 'Field "{field}" не найден в выбранном CMDBuild class/path.',
    'mapping.status.fieldMultiValueIncompatible': 'Field "{field}" может вернуть несколько значений и несовместим с "{target}".',
    'mapping.status.chooseStructureForField': 'Выберите structure, допускающую выбранный field, или выберите другой field.',
    'mapping.status.fieldIncompatible': 'Field "{field}" несовместим с "{target}".',
    'mapping.status.ipFieldForDnsTarget': 'Атрибут "{field}" выглядит как IP-адрес, поэтому его нельзя использовать для DNS interface (interfaces[].dns/useip=0). Выберите IP target или DNS/FQDN атрибут.',
    'mapping.status.dnsFieldForIpTarget': 'Атрибут "{field}" выглядит как DNS/FQDN, поэтому его нельзя использовать для IP interface (interfaces[].ip/useip=1). Выберите DNS target или IP атрибут.',
    'mapping.status.lookupFieldForInterfaceTarget': 'Lookup/reference value "{field}" нельзя напрямую использовать как адрес Zabbix interface. Выберите scalar IP/DNS leaf field или другую structure.',
    'mapping.status.unknownFieldForInterfaceTarget': 'Не удалось подтвердить, что "{field}" является адресом типа {target}. Для Zabbix interface выберите IP/DNS leaf field с явным именем, типом или validationRegex.',
    'mapping.status.fieldStale': 'Field "{field}" загружен из rule, но не подтвержден текущим catalog/filter.',
    'mapping.status.fieldStaleShort': 'Field "{field}" не подтвержден текущим catalog/filter.',
    'mapping.status.chooseStructure': 'Выберите структуру конвертации.',
    'mapping.status.chooseTarget': 'Выберите Zabbix object / payload.',
    'mapping.status.targetMissing': 'Target загружен из rule, но не найден в Zabbix catalog/options.',
    'mapping.status.targetMissingSummary': 'Zabbix target не найден в catalog/options: это неконсистентная вторая сторона цепочки.',
    'mapping.status.targetStale': 'Target загружен из rule, но не подтвержден текущим Zabbix catalog/options.',
    'mapping.status.targetStaleShort': 'Zabbix target не подтвержден текущим catalog/options.',
    'mapping.status.priorityPositive': 'Priority должен быть положительным числом.',
    'mapping.status.saveIpDnsInconsistent': 'Save file as: найдена неконсистентность IP/DNS binding. Изменений для webhook-файла: {count}.',
    'mapping.status.saveReady': 'Save file as: rules JSON и webhook-файл будут сохранены. Изменений для webhook-файла: {count}.',
    'mapping.status.saveCancelledFixIpDns': 'Сохранение отменено: сначала исправьте связь IP/DNS с Zabbix interface structure.',
    'mapping.status.saveCancelled': 'Сохранение отменено.',
    'mapping.status.rulesFileSavedWebhookNotSaved': 'Файл rules сохранен: {name}. Второй файл webhook bodies не сохранен.',
    'mapping.status.filesSaved': 'Файлы сохранены: {rulesName}, {webhookName}.{warning}',
    'mapping.status.saveWarnings': ' Есть предупреждения: {count}.',
    'mapping.status.publishApplied': 'Активный файл правил сохранен. Конвертер применил версию {version}.',
    'mapping.status.publishReloadPending': 'Активный файл правил сохранен, но reload конвертера не подтвержден: {message}. Повторите применение после устранения причины.',
    'mapping.status.publishArtifactMismatch': 'Конвертер читает другой rules-файл: UI {uiPath} (sha256 {expectedSha256}), converter {converterPath} (sha256 {actualSha256}).',
    'mapping.status.reloadNotApplied': 'Конвертер не подтвердил применение rules: {message}.',
    'mapping.status.publishConflict': 'Активный rules-файл изменен другим редактором. Draft сохранен локально; перечитайте правила и объедините изменения перед публикацией.',
    'mapping.option.anyClass': 'Любой класс',
    'mapping.option.chooseClass': 'Выберите класс',
    'mapping.option.chooseClassFirst': 'Сначала выберите класс',
    'mapping.option.chooseRule': 'Выберите правило для модификации',
    'mapping.option.chooseRuleProfile': 'Выберите профиль мониторинга',
    'mapping.option.noRuleProfiles': 'Нет доступных профилей мониторинга',
    'mapping.option.noRulesToModify': 'Нет правил, доступных для модификации',
    'mapping.option.noRulesForModifyScope': 'Для выбранного класса/профиля нет правил для изменения',
    'mapping.option.chooseClassFilter': 'Выберите класс CMDBuild или оставьте фильтр пустым',
    'mapping.option.chooseFieldFilter': 'Выберите атрибут класса или оставьте фильтр пустым',
    'mapping.option.chooseStructureFilter': 'Выберите структуру конвертации или оставьте фильтр пустым',
    'mapping.option.chooseTargetFilter': 'Выберите объект/payload Zabbix или оставьте фильтр пустым',
    'mapping.option.profileOnlyClassSuffix': 'только profile',
    'mapping.option.sourceOnlyClassSuffix': 'только source',
    'mapping.option.noEditableRulesForClass': 'Для этого класса нет rules, доступных в "Модификация правила"; hostProfiles меняются в блоке "Профили мониторинга".',
    'mapping.option.chooseLeaf': 'Выберите leaf/source field',
    'mapping.option.chooseProfileAddressField': 'Выберите IP/DNS leaf для профиля',
    'mapping.option.chooseStructure': 'Выберите структуру конвертации',
    'mapping.option.chooseTarget': 'Выберите объект/payload Zabbix',
    'mapping.option.noProfileAddressFields': 'Нет IP/DNS leaf fields для профиля',
    'mapping.option.noCompatibleFields': 'Нет совместимых CMDBuild fields для {target}',
    'mapping.option.noFields': 'Нет доступных CMDBuild fields',
    'mapping.option.currentFieldMissing': 'Текущее поле rule: {field} / не подтверждено catalog',
    'mapping.option.currentTargetMissing': 'Текущий target rule / отсутствует в Zabbix catalog',
    'mapping.option.currentTargetMissingValue': 'Текущий target rule: {target} / отсутствует в Zabbix catalog/options',
    'mapping.option.currentTargetMissingChooseNew': 'Текущий target rule отсутствует в Zabbix catalog: выберите новый target',
    'mapping.option.currentFieldMissingMeta': 'Значение загружено из существующего rule, но не найдено в текущих совместимых CMDBuild fields.',
    'mapping.option.currentTargetMissingMeta': 'Target загружен из существующего rule, но не найден в текущем Zabbix catalog/options. Он показан как текущий target, чтобы его можно было проверить или заменить.',
    'mapping.option.chooseLeafMeta': 'Сохранение доступно после выбора конечного leaf/source field.',
    'mapping.option.chooseStructureMeta': 'Сохранение доступно после выбора conversion structure.',
    'mapping.option.chooseTargetMeta': 'Сохранение доступно после выбора совместимого Zabbix target.',
    'mapping.option.modifyStartsWithoutRuleMeta': 'Модификация начинается без выбранного rule.',
    'mapping.option.loadingZabbix': 'Загрузка Zabbix catalog...',
    'mapping.option.loadError': 'Ошибка загрузки: {message}',
    'mapping.option.ipAddress': 'IP-адрес -> interfaces[].ip / useip=1',
    'mapping.option.dnsName': 'DNS-имя -> interfaces[].dns / useip=0',
    'mapping.option.agentInterface': 'Agent interface',
    'mapping.option.snmpInterface': 'SNMP interface',
    'mapping.option.monitoringSuppression': 'Пропустить create/update при совпадении атрибута',
    'mapping.option.profilePrefix': 'Профиль: {name}',
    'mapping.option.virtualHostProfile': 'hostProfile / виртуальное поле текущего host profile',
    'mapping.option.virtualOutputProfile': 'outputProfile / виртуальное поле текущего output profile',
    'mapping.option.virtualProfileMeta': 'Заполняется converter при обработке hostProfiles[]; не приходит из CMDBuild webhook.',
    'mapping.option.newHostMacro': 'Новый host macro из class attribute field',
    'mapping.option.inventoryFromField': 'Inventory field из class attribute field',
    'mapping.option.dynamicHostGroupFromLeaf': 'Создавать/расширять host group из выбранного CMDBuild leaf',
    'mapping.option.dynamicTagFromLeaf': 'Расширять tag из выбранного CMDBuild leaf',
    'mapping.target.hostGroups': 'Правило host group',
    'mapping.target.templates': 'Правило template',
    'mapping.target.tags': 'Правило tag',
    'mapping.target.interfaceAddress': 'Правило выбора адреса интерфейса',
    'mapping.target.interface': 'Fallback-правило интерфейса',
    'mapping.rules.interfaceAddress': 'Правила выбора адреса интерфейса',
    'mapping.rules.interface': 'Fallback-правила интерфейса',
    'mapping.validationTitle': 'Контроль правил',
    'mapping.validationNotRun': 'Проверка еще не запускалась.',
    'mapping.validationRun': 'Проверить правила',
    'mapping.validationRunning': 'Проверка правил выполняется...',
    'mapping.validationOk': 'Критичных расхождений нет. Предупреждений: {warning}.',
    'mapping.validationErrors': 'Ошибок: {error}. Предупреждений: {warning}.',
    'mapping.validationMore': 'Еще замечаний: {count}.',
    'zabbix.interfaceProfiles.title': 'Профили Zabbix interfaces[]',
    'zabbix.interfaceProfiles.ruleTitle': 'Правило выбора профиля интерфейса',
    'zabbix.interfaceProfiles.rulesTitle': 'Правила выбора профиля интерфейса',
    'zabbix.interfaceProfiles.help': 'Профиль Zabbix interfaces[] задает тип интерфейса мониторинга agent/SNMP/IPMI/JMX, порт, main/useip и SNMP details. Это не отдельный объект Zabbix, а локальный профиль rules для формирования interfaces[].',
    'mapping.target.monitoringSuppression': 'Правило исключения из мониторинга',
    'sessionTraffic.webhooks': 'Webhooks',
    'sessionTraffic.zabbixCatalog': 'Zabbix',
    'sessionTraffic.cmdbuildCatalog': 'CMDBuild',
    'sessionTraffic.gitRules': 'Правила',
    'sessionTraffic.zabbixMetadata': 'Метаданные',
    'sessionTraffic.notLoaded': 'Не загружено',
    'sessionTraffic.notRead': 'Не прочитано',
    'sessionTraffic.loaded': 'Загружено',
    'sessionTraffic.synced': 'Sync',
    'sessionTraffic.readActive': 'Прочитано из активного mount',
    'sessionTraffic.readDisk': 'Прочитано с диска',
    'sessionTraffic.readGit': 'Прочитано из git',
    'sessionTraffic.savedGit': 'Записано в git-копию',
    'sessionTraffic.error': 'Ошибка',
    'sessionTraffic.webhookCount': 'Webhook в CMDB: {count}',
    'sessionTraffic.clickLoad': 'Нажмите, чтобы загрузить данные через BFF.',
    'sessionTraffic.clickSync': 'Нажмите, чтобы синхронизировать кэш через BFF.',
    'sessionTraffic.autoLoadFailed': 'Часть кэшей не загрузилась автоматически; проверьте светофоры.',
    'session.notAuthenticated': 'не авторизован',
    'help.general.title': 'Общий принцип',
    'help.general.1': 'Браузер работает только с monitoring-ui-api; прямых подключений из браузера к CMDBuild, Zabbix или Kafka нет.',
    'help.general.2': 'Адреса, Zabbix API key, Kafka topics, параметры чтения Events и хранилище аудита настраиваются во внешних конфигурационных файлах или через Runtime-настройки. Авторизация настраивается отдельно: локальная, MS AD или IdP с группами из ответа провайдера.',
    'help.general.3': 'Всплывающие подсказки показываются при наведении или фокусе на элементе интерфейса.',
    'help.dashboard.title': 'Панель и события',
    'help.dashboard.1': 'Панель показывает доступность cmdbwebhooks2kafka, cmdbkafka2zabbix, zabbixrequests2api и самого BFF.',
    'help.dashboard.2': 'События читают последние сообщения из настроенных Kafka topics через backend-адаптер.',
    'help.dashboard.3': 'Количество в событиях означает последние N сообщений; по умолчанию выводятся 5 последних.',
    'help.mapping.title': 'Управление правилами конвертации',
    'help.mapping.1': 'Выберите действие и профиль мониторинга. Рядом с именем профиля указан класс CMDBuild.',
    'help.mapping.2': 'Дерево «Правила профиля» показывает правила выбранного профиля из текущего черновика.',
    'help.mapping.3': 'Группировка меняет представление дерева: по классам и полям CMDBuild, объектам Zabbix или типам правил.',
    'help.mapping.4': 'При добавлении и изменении дерево доступно только для просмотра. Форма над ним изменяет черновик текущей сессии.',
    'help.mapping.5': 'Выберите правило для изменения. Его ветка раскроется, а само правило будет выделено. Кнопка «Сбросить поля» снимает выбор. Если объекта нет в каталоге Zabbix, сохранение недоступно.',
    'help.mapping.6': 'В режиме «Удаление правил» отметьте правила или целые группы. Под деревом проверьте список и подтвердите удаление. Классы и объекты CMDBuild и Zabbix не удаляются.',
    'help.mapping.7': 'Undo и Redo работают с историей изменений текущей сессии, а Save file as сохраняет draft в отдельный JSON-файл с новым rulesVersion без отправки на backend.',
    'help.mapping.8': 'Save file as дополнительно проверяет, что каждый настроенный класс имеет IP или DNS class attribute field, связанный с Zabbix interface rules или hostProfiles[].interfaces.',
    'help.mapping.9': 'Предупреждение «Черновик не применен» означает, что конвертер продолжает использовать опубликованные правила.',
    'help.mapping.10': 'Правила выбора адреса интерфейса выбирают, чем заполнить Zabbix interfaces[]: IP target пишет в interfaces[].ip/useip=1, DNS target пишет в interfaces[].dns/useip=0. Редактор блокирует явное использование IP-атрибута как DNS и DNS/FQDN-атрибута как IP.',
    'help.mapping.11': 'Host profiles описывают два режима: несколько interfaces[] внутри одного Zabbix host или несколько Zabbix hosts из одного CMDB object.',
    'help.mapping.12': 'Внутри host profile профиль Zabbix interfaces[] выбирает тип мониторинга agent/SNMP/IPMI/JMX и параметры interfaces[], а valueField указывает, какой CMDB атрибут станет IP или DNS.',
    'help.mapping.13': 'Source keys webhook могут отличаться от имен CMDBuild attributes; связь задается через cmdbAttribute или cmdbPath и не добавляет скрытые alias в обработку payload.',
    'help.mapping.14': 'После смены профиля дерево обновляется и отметки удаления сбрасываются.',
    'help.mapping.15': 'Regex в правилах показывает, по каким class attribute fields выбираются группы, шаблоны, tags и расширенные Zabbix-объекты.',
    'help.mapping.16': 'Domain path вида Класс.{domain:СвязанныйКласс}.Атрибут читает связанные карточки через CMDBuild relations; поля, которые могут вернуть несколько значений, недоступны для скалярных Zabbix structures.',
    'help.mapping.17': 'monitoringSuppressionRules используется, когда атрибуты экземпляра означают осознанный отказ от постановки на мониторинг; create/update пропускаются, delete не блокируется.',
    'help.mapping.18': 'Правило template проверяется по Метаданные Zabbix: конфликт item key, LLD rule key или inventory link подсвечивается красным и блокирует сохранение до исправления templateConflictRules или выбора совместимого template set.',
    'help.mapping.19': 'При сохранении правило автоматически получает условие hostProfile. Вручную редактируются только условия объекта.',
    'help.mapping.20': 'Профили мониторинга создаются, изменяются и удаляются в Правила мониторинга -> Профили. После создания выберите профиль в форме правила и назначайте templates/groups/tags отдельными правилами с условиями объекта по полям класса профиля.',
    'help.webhooks.title': 'Настройка webhooks',
    'help.webhooks.1': 'Страница доступна ролям Редактирование правил и Администрирование.',
    'help.webhooks.2': 'Загрузить из CMDB читает текущие CMDBuild webhooks через backend; браузер не подключается к CMDBuild напрямую.',
    'help.webhooks.3': 'Проанализировать rules каждый раз перечитывает актуальные conversion rules и CMDBuild catalog, считает rules источником правды, строит webhook requirements и уже из них желаемые webhooks: новые предлагаются к созданию, отличающиеся к изменению, управляемые лишние к удалению.',
    'help.webhooks.4': 'Сохранить файл как выгружает только JSON-план через браузер и не меняет CMDBuild, backend rules-файл или git.',
    'help.webhooks.5': 'Загрузить в CMDB применяет только выбранные операции и действительно меняет webhooks в управляемой системе.',
    'help.webhooks.6': 'Пользоваться этим пунктом не обязательно: webhooks можно настроить вручную в CMDBuild или использовать webhook-файлы, которые сохраняются вместе с файлом правил конвертации.',
    'help.webhooks.7': 'Undo/Redo отменяют только выбор операций в текущем плане и не откатывают уже выполненную загрузку конфигурации в CMDBuild.',
    'help.webhooks.8': 'В таблице можно раскрыть payload каждой строки: зеленым показано добавление, красным удаление, черным актуальное значение. Нажатие на значение в столбце "Действие" открывает детали под этой строкой, а общий блок деталей находится под таблицей и использует ту же подсветку. Редактировать меняет JSON конкретного webhook в текущем плане.',
    'help.webhooks.9': 'Если текущий CMDBuild webhook не передает payload-поля, которые нужны rules, summary, детали и причина операции показывают конкретные отсутствующие ключи и правила, из-за которых они нужны. Без загрузки операции в CMDB или ручной правки webhook converter не получит эти значения.',
    'help.webhooks.10': '`Удалить выбранные` применяет только отмеченные операции удаления CMDBuild webhooks и не отправляет create/update операции. Остальные изменения применяются отдельной командой `Загрузить в CMDB`.',
    'help.webhooks.11': '`Загрузить в CMDB` не ротирует Authorization у существующих webhook: backend сохраняет текущий Authorization при обычном update. Для смены токена используется отдельная кнопка `Синхронизировать Authorization`, которая меняет только этот заголовок у owned managed webhooks.',
    'help.audit.title': 'Аудит',
    'help.audit.1': 'Раздел аудита готовит CMDBuild model для обратной связи с Zabbix: проверяет классы, участвующие в conversion rules, и строит план добавления управляемого атрибута и служебного класса.',
    'help.audit.2': 'Атрибут zabbix_main_hostid создается в карточке каждого участвующего класса. Он нужен для хранения Zabbix hostid основного host объекта и прямой диагностики, какая карточка CMDBuild уже поставлена на мониторинг.',
    'help.audit.3': 'zabbix_main_hostid относится только к основному host profile. Если одна карточка CMDBuild создает несколько Zabbix hosts через дополнительные hostProfiles, их связи хранятся отдельно.',
    'help.audit.4': 'Класс ZabbixHostBinding нужен для расширенной логики: одна карточка класса описывает связь CMDBuild object + hostProfile -> конкретный Zabbix host. Администратор выбирает в дереве CMDBuild, где создать этот класс.',
    'help.audit.5': 'Атрибуты ZabbixHostBinding: OwnerClass, OwnerCardId и OwnerCode указывают исходную карточку; HostProfile указывает profile из rules; ZabbixHostId и ZabbixHostName указывают созданный host; BindingStatus, RulesVersion и LastSyncAt фиксируют состояние, версию rules и время последней синхронизации.',
    'help.audit.6': 'Кнопка Проверить модель CMDBuild только строит план. Кнопка Применить подготовку CMDBuild доступна администратору и создает отсутствующие атрибуты/класс в управляемой CMDBuild.',
    'help.audit.7': 'Быстрый аудит читает выбранные карточки CMDBuild и Zabbix hosts, сравнивает binding, host name, interface address, host groups, templates, maintenance и status. Он не выполняет автоисправления.',
    'help.catalogs.title': 'Каталоги и настройки',
    'help.catalogs.1': 'Zabbix Catalog загружает templates, host groups, template groups, tags и расширенные справочники Zabbix.',
    'help.catalogs.2': 'CMDBuild Catalog загружает классы, атрибуты, domains и lookup-значения.',
    'help.catalogs.3': 'Runtime-настройки сохраняют подключения, параметры хранилища аудита и Events Kafka browser; Настройка git сохраняет параметры файла правил; Авторизация сохраняет локальный режим, MS AD, IdP/SAML2/OAuth2 и привязку групп выбранного провайдера к ролям.',
    'help.catalogs.4': 'Справочники источников лучше менять в CMDBuild/Zabbix, а правила конвертации менять в JSON rules.',
    'help.catalogs.5': 'Для тестовой системы rules читаются с диска из rules/cmdbuild-to-zabbix-host-create.json; если включено чтение из git, этот файл ожидается внутри repository по тому же пути.',
    'help.catalogs.6': 'Галки Динамическое расширение Zabbix из CMDBuild leaf разрешают создавать или расширять только Tags и Host groups по значениям выбранного leaf. Эту функцию нужно применять ответственно: перед включением проанализируйте разнообразие содержимого атрибутов, по которым выполняется mapping, потому что неконтролируемые изменения этих атрибутов в CMDBuild дадут такой же объем динамических изменений в Zabbix. Для Host groups микросервис Zabbix writer дополнительно должен разрешать создание групп в своей конфигурации; созданный или найденный groupid подставляется в тот же host.create/host.update payload.',
    'help.catalogs.7': 'Метаданные Zabbix строятся из catalog sync и показывают template item keys, LLD rule keys, inventory links, existing host templates и конфликты templates.',
    'help.catalogs.8': 'Настройка git отделена от Runtime-настроек: UI показывает путь файла правил, локальную repository path, режим чтения, repository URL, schemaVersion и rulesVersion. UI может записать rules с новым rulesVersion и соседний webhook artifact в локальную working copy, но не выполняет commit/push; секреты в webhook artifact заменяются на XXXXX.',
    'tooltip.brand': 'Название приложения cmdb2monitoring.',
    'tooltip.sessionSummary': 'Текущий пользователь и способ авторизации.',
    'tooltip.sessionTrafficHelp': 'Открывает страницу справки. Светофоры рядом остаются кликабельными: наведите на них, чтобы увидеть версию или дату синхронизации, нажмите для загрузки или синхронизации.',
    'tooltip.idpLoginButton': 'Запускает вход через выбранный внешний IdP.',
    'tooltip.logoutButton': 'Завершает текущую пользовательскую сессию.',
    'tooltip.changePasswordOpen': 'Открывает смену пароля текущего локального пользователя.',
    'tooltip.refreshDashboard': 'Повторно проверяет доступность сервисов.',
    'tooltip.eventsMaxMessages': 'Количество последних сообщений Kafka, которое будет выведено снизу.',
    'tooltip.refreshEvents': 'Загружает список топиков и последние сообщения выбранного топика.',
    'tooltip.rulesFilePath': 'Для тестовой системы: rules/cmdbuild-to-zabbix-host-create.json. При чтении из git этот же путь ожидается внутри repository checkout.',
    'tooltip.rulesReadFromGit': 'Переключает источник рабочей копии правил: выключено - читать с диска проекта, включено - читать из локальной git working copy.',
    'tooltip.rulesRepositoryUrl': 'URL repository с правилами. Внутри ожидается файл rules/cmdbuild-to-zabbix-host-create.json или путь, указанный в поле "Путь к файлу правил".',
    'tooltip.rulesRepositoryPath': 'Локальный путь к working copy repository, куда UI может записать rules и согласованный webhook artifact без commit/push.',
    'tooltip.loadMapping': 'Загружает визуальную карту связей Zabbix, правил и CMDBuild.',
    'tooltip.mappingMode': 'Технический переключатель режима управления правилами.',
    'tooltip.mappingRunValidation': 'Запускает логический контроль текущих правил против кэшей CMDBuild и Zabbix и показывает компактную сводку.',
    'tooltip.mappingEditAction': 'Переключает действие редактора: добавление, модификация или удаление rules из draft JSON.',
    'tooltip.mappingUndo': 'Отменяет последнее изменение draft-правил текущей сессии.',
    'tooltip.mappingRedo': 'Возвращает отмененное изменение draft-правил.',
    'tooltip.mappingSaveAs': 'Сохраняет текущий draft JSON правил с новым rulesVersion без отправки на backend. Вторым файлом формируются только webhook Body/DELETE-инструкции по добавленным и удаленным правилам текущей сессии.',
    'tooltip.mappingPublish': 'Проверяет и атомарно записывает текущий draft JSON в активный внешний файл, затем вызывает reload конвертера. Webhook-файлы и git не изменяются.',
    'tooltip.mappingRetryReload': 'Повторно вызывает reload конвертера для уже сохраненного активного файла без записи JSON.',
    'tooltip.mappingAddRule': 'Добавляет новое правило или сохраняет изменения выбранного правила в draft JSON.',
    'tooltip.mappingResetForm': 'В режиме модификации очищает выбранное rule и фильтры; в режиме добавления очищает leaf field и target.',
    'tooltip.mappingEditStringTemplate': 'Шаблон строки для создаваемого Zabbix payload/object. Пустое значение означает прямое чтение выбранного CMDBuild leaf.',
    'tooltip.mappingStringSourceField': 'CMDBuild leaf для вставки в строку. В списке есть прямые, reference, domain и lookup-поля текущего класса.',
    'tooltip.mappingStringRegexField': 'CMDBuild leaf, из которого regex извлекает или заменяет фрагмент строки.',
    'tooltip.mappingStringRegexPattern': 'Regex pattern. При двух аргументах берется первая группа, при replacement выполняется regex replace.',
    'tooltip.mappingStringRegexReplacement': 'Replacement для regex replace, например $1. Если очистить, вставляется extraction по первой группе.',
    'tooltip.mappingInsertStringField': 'Вставляет Model.Source(...) выбранного поля в шаблон строки.',
    'tooltip.mappingInsertRegex': 'Вставляет Model.Regex(...) по выбранному полю, pattern и replacement.',
    'tooltip.mappingProfileClass': 'Класс, события которого будут создавать или обновлять Zabbix host по этому hostProfile.',
    'tooltip.mappingProfileKind': 'Основной profile формирует базовый Zabbix host. Дополнительный profile добавляет suffix HostProfileName и используется для отдельного host lifecycle.',
    'tooltip.mappingProfileName': 'Имя hostProfile. Система использует его для обязательной связи rules назначения templates/groups/tags с выбранным profile.',
    'tooltip.mappingProfileField': 'IP/DNS leaf, который попадет в interfaces[].ip или interfaces[].dns выбранного profile.',
    'tooltip.mappingProfileRecognizedOnly': 'Когда включено, список адресного leaf показывает только поля, распознанные как IP или DNS. Когда выключено, доступны все совместимые leaf/source fields класса; выбранный режим IP/DNS применяется вручную.',
    'tooltip.mappingProfileMode': 'Определяет, будет ли leaf записан как IP с useip=1 или DNS с useip=0.',
    'tooltip.mappingProfileInterfaceProfile': 'Локальный профиль Zabbix interfaces[]: agent, SNMP, IPMI или JMX параметры.',
    'tooltip.mappingProfileCreate': 'Создает hostProfiles[] в draft JSON. Zabbix host появится только после публикации rules, reload микросервиса и события CMDBuild.',
    'tooltip.mappingProfileSave': 'Сохраняет изменения выбранного hostProfile и переименовывает точные условия hostProfile в связанных правилах.',
    'tooltip.mappingProfileDelete': 'Удаляет hostProfile из draft JSON вместе с правилами, которые явно ограничены этим hostProfile.',
    'tooltip.mappingProfileReset': 'Очищает выбор profile и форму создания.',
    'tooltip.mappingProfileRow': 'hostProfile "{profile}". Связанных назначений: {count}.',
    'tooltip.mappingDeleteSelectAll': 'Отмечает все rules в режиме удаления.',
    'tooltip.mappingDeleteClear': 'Снимает отметки со всех rules в режиме удаления.',
    'tooltip.mappingDeleteSelected': 'Удаляет отмеченные rules из draft JSON после подтверждения. Классы и class attribute fields остаются на месте.',
    'tooltip.mappingDeleteView': 'Группировка правил профиля по CMDBuild, Zabbix или типу правила.',
    'tooltip.webhooksUndo': 'Отменяет последнее изменение выбора операций webhooks в текущей сессии.',
    'tooltip.webhooksRedo': 'Возвращает отмененное изменение выбора операций webhooks.',
    'tooltip.webhooksAnalyze': 'Строит план CMDBuild webhooks по текущим conversion rules и загруженному каталогу CMDBuild.',
    'tooltip.webhooksLoadCmdb': 'Загружает текущие CMDBuild webhooks из управляемой системы.',
    'tooltip.webhooksSaveAs': 'Сохраняет JSON-план webhooks через браузер. CMDBuild, backend rules-файл и git не изменяются.',
    'tooltip.webhooksSyncAuthorization': 'Отдельно синхронизирует только Authorization у наших managed webhooks. Payload, rules и create/update/delete-план не меняются.',
    'tooltip.webhooksDeleteSelected': 'Применяет только выбранные операции удаления CMDBuild webhooks. Это изменяет управляемую систему.',
    'tooltip.webhooksApplyCmdb': 'Применяет выбранные операции create/update/delete к CMDBuild webhooks. Это изменяет управляемую систему.',
    'tooltip.webhooksSelectAll': 'Выбирает все операции плана webhooks.',
    'tooltip.webhooksClear': 'Снимает выбор со всех операций плана webhooks.',
    'tooltip.auditAnalyzeModel': 'Синхронизирует CMDBuild catalog и строит план подготовки audit model без изменений в CMDBuild.',
    'tooltip.auditApplyModel': 'Создает недостающий zabbix_main_hostid и класс ZabbixHostBinding в CMDBuild. Доступно только администратору.',
    'tooltip.auditBindingParentClass': 'Родительский класс CMDBuild, под которым будет создан служебный класс ZabbixHostBinding.',
    'tooltip.auditRunQuick': 'Читает выбранные карточки CMDBuild и Zabbix host, сравнивает binding, host, интерфейсы, groups, templates, maintenance и status без записи в системы.',
    'tooltip.auditQuickClass': 'Корень Class означает все доступные классы, обычно с фильтром "только классы из правил".',
    'tooltip.auditQuickMaxCards': 'Ограничивает количество карточек, читаемых из каждого выбранного класса за один запуск быстрого аудита.',
    'tooltip.auditQuickOffset': 'С какой позиции читать карточки каждого выбранного CMDBuild class. Первый пакет начинается с offset 0.',
    'tooltip.auditRunQuickNext': 'Увеличивает offset на текущий лимит карточек на класс и запускает следующий пакет быстрого аудита.',
    'tooltip.syncCmdbuild': 'Обновляет каталог CMDBuild через API CMDBuild.',
    'tooltip.loadCmdbuild': 'Загружает сохраненный каталог CMDBuild.',
    'tooltip.loadRuntimeSettings': 'Загружает runtime-настройки из внешнего файла.',
    'tooltip.loadGitSettings': 'Загружает git-настройки файла правил из внешнего файла UI.',
    'tooltip.checkGitSettings': 'Загружает файл правил из выбранного источника и показывает schemaVersion/rulesVersion.',
    'tooltip.saveGitWorkingCopy': 'Записывает текущие rules с новым rulesVersion и согласованный webhook artifact в локальную git working copy. Commit и push не выполняются.',
    'tooltip.saveGitSettings': 'Сохраняет настройки чтения rules с диска или из git working copy.',
    'tooltip.loadAuthSettings': 'Загружает настройки авторизации и локальных пользователей.',
    'tooltip.saveRuntimeSettings': 'Сохраняет runtime-настройки во внешний файл.',
    'tooltip.saveIdp': 'Сохраняет режим авторизации, IdP/MS AD параметры и соответствие ролей группам.',
    'tooltip.loadUsers': 'Загружает список локальных пользователей и ролей.',
    'tooltip.resetUserPassword': 'Сбрасывает пароль выбранного пользователя. Хэш сохраняется в файле пользователей.',
    'tooltip.helpPopoverClose': 'Закрывает открытую подсказку.',
    'tooltip.field': 'Поле "{label}". Значение используется соответствующим разделом интерфейса или сохраняется во внешний конфигурационный файл.',
    'tooltip.tableColumn': 'Колонка таблицы "{label}".'
  },
  en: {
    ...dependencyLabels('en'),
    'login.title': 'Login',
    'login.language': 'Interface language',
    'login.idp': 'Sign in with IdP',
    'login.username': 'User',
    'login.password': 'Password',
    'login.cmdbuildLogin': 'CMDBuild login',
    'login.cmdbuildPassword': 'CMDBuild password',
    'login.zabbixLogin': 'Zabbix login',
    'login.zabbixPassword': 'Zabbix password',
    'login.submit': 'Login',
    'dashboard.reloadRules': 'Reload conversion rules',
    'dashboard.rulesVersionMicroservice': 'Microservice file',
    'dashboard.rulesVersionManagement': 'Management file',
    'dashboard.rulesVersionUnavailable': 'version unavailable',
    'dashboard.rulesVersionSchema': 'schema',
    'dashboard.rulesSourceActive': 'active mount',
    'dashboard.rulesSourceDisk': 'disk',
    'dashboard.rulesSourceGit': 'git copy',
    'dashboard.rulesSourcePath': 'Source: {source}; file: {fileName}; path: {path}',
    'dashboard.rulesVersionMismatch': 'Versions differ. Check the active rules file and the path used by the microservice.',
    'dashboard.rulesContentMismatch': 'Rules content differs. The UI file is not applied in the converter.',
    'dashboard.rulesStatusUnavailable': 'The rules artifact could not be confirmed on the microservice.',
    'dashboard.rulesVerificationTitle': 'Rules FAIL reason',
    'dashboard.rulesReason.healthcheck_failed': 'The microservice healthcheck is unsuccessful.',
    'dashboard.rulesReason.rules_status_unavailable': 'The microservice cannot be reached to verify its loaded rules artifact.',
    'dashboard.rulesReason.management_rules_unavailable': 'The management service could not read the active rules file.',
    'dashboard.rulesReason.content_sha256_mismatch': 'The UI and microservice use rules with different content.',
    'dashboard.rulesReason.converter_does_not_report_sha256': 'The microservice does not return contentSha256. Update the converter image.',
    'dashboard.rulesReason.rules_not_fully_applied': 'The file matches, but some rules are not applied.',
    'dashboard.rulesReason.rules_diagnostics_unavailable': 'Rules reachability diagnostics are unavailable.',
    'dashboard.rulesArtifactError.rules_file_missing': 'The rules file is missing.',
    'dashboard.rulesArtifactError.rules_file_unreadable': 'The rules file cannot be read.',
    'dashboard.rulesArtifactError.rules_invalid': 'The rules file has invalid content.',
    'dashboard.rulesArtifactError.rules_path_invalid': 'The rules file path is invalid.',
    'dashboard.rulesArtifactError.rules_status_failed': 'The rules file status could not be determined.',
    'dashboard.rulesVerification.health': 'health',
    'dashboard.rulesVerification.status': 'rules status',
    'dashboard.rulesVerification.uiArtifact': 'UI',
    'dashboard.rulesVerification.converterArtifact': 'converter',
    'dashboard.rulesVerification.error': 'error',
    'dashboard.serviceHelp': 'Service "{name}" probe. Shows HTTP status, latency, checked URL, and rules versions when the service exposes them.',
    'dashboard.queueTitle': 'Processing Queues',
    'dashboard.queueDisabled': 'Queue monitoring is disabled',
    'dashboard.queueEmpty': 'No queues configured',
    'dashboard.queueLag': 'queued',
    'dashboard.queueStatusOk': 'normal',
    'dashboard.queueStatusWarn': 'growing',
    'dashboard.queueStatusCritical': 'critical',
    'dashboard.queueStatusUnknown': 'no data',
    'dashboard.queueTopic': 'topic',
    'dashboard.queueOffsets': 'offset {processed} / {high}',
    'dashboard.queueUpdated': 'updated {time}',
    'dashboard.queueLastProcessed': 'last processed {time}',
    'dashboard.queueLastOperation': 'last operation {operation}',
    'dashboard.queueTrendDown': 'draining at {rate}/s, ETA {eta}',
    'dashboard.queueTrendUp': 'growth +{delta}',
    'dashboard.queueTrendFlat': 'no change',
    'dashboard.queueHelp': 'Live queue size: Kafka high watermark minus the last offset recorded by the processing service in its state file.',
    'dashboard.queueHelpDepth': 'Live DLQ size: Kafka high watermark minus the topic low watermark without a state file.',
    'account.changePassword': 'Change password',
    'account.currentPassword': 'Current password',
    'account.newPassword': 'New password',
    'account.confirmPassword': 'Confirm new password',
    'account.savePassword': 'Save password',
    'credentials.title': 'Credentials required',
    'credentials.baseUrl': 'CMDBuild URL',
    'credentials.apiEndpoint': 'Zabbix API',
    'credentials.username': 'Login',
    'credentials.password': 'Password',
    'credentials.save': 'Remember for session',
    'mapping.referenceWarning': 'By default, reference and domain attributes are read again when the source card changes. Automatic recalculation on related card changes requires recalculation to be enabled, a dependency index and a webhook for the approved class.',
    'help.dependencies.1': 'Dependency recalculation is off by default. An administrator can sync related classes from the dashboard without building the index.',
    'help.dependencies.2': 'Review paths and root classes under Webhook settings. Each new or changed class needs an administrator decision.',
    'help.dependencies.3': 'Enable recalculation in General. On the Dependency webhooks tab, compare the plan with CMDBuild and confirm the changes. Confirm deletions separately.',
    'help.dependencies.4': 'The dashboard shows index status, cycles and exclusion warnings. Editors and administrators can view the recalculation journal. Only administrators can manage operations or save recalculation parameters in Runtime settings.',
    'mapping.loadingData': 'loading data',
    'mapping.loadingLightZabbix': 'Loading lightweight Zabbix catalog',
    'mapping.loadingLightZabbixMeta': 'CMDBuild and Conversion Rules are already available; the full Zabbix catalog is not loaded in Conversion Rules Management',
    'mapping.lazyLoadingMeta': 'section data is loaded on demand',
    'mapping.loadErrorTitle': 'Conversion Rules Management load error',
    'mapping.loadErrorHelp': 'The error is shown here so you do not have to look for it in the browser console.',
    'validation.deleteFromRules': 'Remove from rules',
    'validation.deleteFromRulesHelp': 'Check this to remove the missing reference from the rules JSON.',
    'validation.createHostProfile': 'Create host profile',
    'validation.createHostProfileHelp': 'Check this to automatically add a minimal host profile for this class to the draft JSON.',
    'validation.replaceAddressField': 'Replace address leaf',
    'validation.replaceAddressFieldHelp': 'Check this to replace the host profile address field with a found IP/DNS leaf for this class.',
    'validation.applySelected': 'Apply selected',
    'validation.confirmDeleteSelected': 'Remove selected items from rules JSON ({count}) and save the fixed file through the browser? The backend rules file will not change.',
    'validation.review.title': 'Rule Deletion Review',
    'validation.review.message': 'Rule "{name}" contains both consistent and inconsistent parts. Review the JSON: you can save an edit, delete the whole rule anyway, or cancel.',
    'validation.review.applyEdit': 'Save edit',
    'validation.review.deleteAnyway': 'Delete anyway',
    'validation.review.cancel': 'Cancel',
    'validation.review.invalidJson': 'Rule JSON could not be parsed: {message}',
    'validation.review.cancelled': 'Rule deletion was cancelled.',
    'validation.review.noRules': 'No rules that can be deleted whole were found for the selected mismatches.',
    'webhooks.analyze': 'Analyze rules',
    'webhooks.loadFromCmdb': 'Load from CMDB',
    'webhooks.applyToCmdb': 'Load into CMDB',
    'webhooks.syncAuthorization': 'Sync Authorization',
    'webhooks.deleteSelected': 'Delete selected',
    'webhooks.operations': 'Operations',
    'webhooks.details': 'Details',
    'webhooks.selected': 'Selected',
    'webhooks.action': 'Action',
    'webhooks.code': 'Code',
    'webhooks.target': 'Class',
    'webhooks.event': 'Event',
    'webhooks.reason': 'Reason',
    'webhooks.noOperations': 'No operations. Current webhooks match the rules.',
    'webhooks.noData': 'Load webhooks from CMDB and analyze rules.',
    'webhooks.summary': 'CMDB webhooks: {current}. Operation plan: create {create}, update {update}, delete {delete}. Selected: {selected}.',
    'webhooks.summaryEmpty': 'Operation plan is empty. Loaded CMDB webhooks: {current}.',
    'webhooks.requirementsSummary': 'Webhook requirements from rules: classes {classes}, payload fields {fields}.',
    'webhooks.planDetails': 'Expand a row payload to see added, deleted, and current values.',
    'webhooks.missingPayloadFields': 'Current CMDBuild webhooks do not contain payload fields required by rules: {items}. Load selected operations into CMDB or update the webhooks manually.',
    'webhooks.missingPayloadFieldsMore': 'More entries: {count}.',
    'webhooks.statusLoaded': 'Webhooks loaded from CMDB: {count}.',
    'webhooks.statusAnalyzed': 'Rules analysis completed. Operations: {count}.',
    'webhooks.statusSelectionChanged': 'Operation selection changed.',
    'webhooks.statusApplied': 'Operations applied to CMDB: {count}.',
    'webhooks.statusDeleted': 'Delete operations applied to CMDB: {count}.',
    'webhooks.statusAuthorizationSynced': 'Authorization sync complete: changed {count}, skipped {skipped}.',
    'webhooks.statusAuthorizationIncomplete': 'Authorization sync incomplete: changed {count}, skipped {skipped}, not confirmed {failed}.',
    'webhooks.authorizationNotConfigured': 'The Bearer token for webhook creation or Authorization sync is not configured. Check monitoring-ui-api configuration.',
    'webhooks.authorizationInvalid': 'The configured webhook Authorization Bearer token is invalid.',
    'webhooks.authorizationConflict': 'Two different webhook Authorization tokens are configured. Check monitoring-ui-api configuration.',
    'webhooks.authorizationTargetNotConfigured': 'Configure an allowed webhook receiver URL in Runtime Settings.',
    'webhooks.confirmApply': 'Apply selected operations to CMDBuild webhooks? This changes the managed system. Operations: {count}.',
    'webhooks.confirmSyncAuthorization': 'Synchronize Authorization on all owned CMDBuild webhooks? This is a separate operation: payload/rules are not changed. Loaded records: {count}.',
    'webhooks.confirmNoSelection': 'Select at least one operation.',
    'webhooks.confirmDeleteSelected': 'Delete selected CMDBuild webhooks? This changes the managed system. Delete operations: {count}.',
    'webhooks.confirmNoDeleteSelection': 'Select at least one delete operation.',
    'webhooks.reasonMissing': 'webhook is missing in CMDB',
    'webhooks.reasonChanged': 'configuration differs: {fields}',
    'webhooks.reasonChangedMissingPayload': 'configuration differs: {fields}; missing payload fields: {missing}',
    'webhooks.reasonObsolete': 'managed webhook is no longer required by rules',
    'webhooks.actionCreate': 'Create',
    'webhooks.actionUpdate': 'Update',
    'webhooks.actionDelete': 'Delete',
    'webhooks.actionCurrent': 'Current',
    'webhooks.reasonCurrent': 'loaded from CMDB',
    'webhooks.payload': 'Payload',
    'webhooks.edit': 'Edit',
    'webhooks.expandPayload': 'Expand',
    'webhooks.collapsePayload': 'Collapse',
    'webhooks.editTitle': 'Edit webhook',
    'webhooks.editHelp': 'Edit JSON for this webhook. For a current CMDB webhook row, the UI will create an update operation in the plan; CMDB changes happen only through "Load into CMDB".',
    'webhooks.saveEdit': 'Save edit',
    'webhooks.invalidJson': 'Webhook JSON cannot be parsed: {message}',
    'webhooks.statusEdited': 'Webhook changed in the current plan.',
    'webhooks.payloadEmpty': 'Payload is empty.',
    'webhooks.payloadCurrent': 'current',
    'webhooks.payloadAdded': 'added',
    'webhooks.payloadDeleted': 'deleted',
    'webhooks.detailsHint': 'Click the Action value to open details under that row; the shared details panel is below the table.',
    'webhooks.currentDetailsHint': 'Loaded CMDB webhooks are shown below. Click "Analyze rules" to build the operation plan.',
    'webhooks.summaryLoaded': 'CMDB webhooks loaded: {current}. The operation plan has not been built yet.',
    'webhooks.ownershipNote': 'Create/update/delete operations apply only to owned managed cmdb2monitoring webhooks; foreign webhooks stay outside the plan.',
    'webhooks.targetNotConfigured': 'CMDBuild webhook receiver URL is not configured. Set it in Runtime settings.',
    'events.readFailed': 'Kafka events could not be read. Diagnostic ID: {eventReadId}.',
    'audit.storageIntro': 'Audit will use the storage selected in Runtime settings. PostgreSQL targets medium and large installations; SQLite is for development and small installations.',
    'audit.quickTitle': 'Quick audit',
    'audit.quickIntro': 'Quick audit reads CMDBuild and Zabbix, compares the main monitoring placement parameters, and does not modify managed systems.',
    'audit.quickClass': 'CMDBuild class',
    'audit.quickMaxCards': 'Max cards per class',
    'audit.quickOffset': 'Cards offset',
    'audit.quickIncludeDescendants': 'Include child classes',
    'audit.quickOnlyRulesClasses': 'Only classes from rules',
    'audit.quickRun': 'Run quick audit',
    'audit.quickNext': 'Next batch',
    'audit.quickStatusNotRun': 'Quick audit has not been run yet.',
    'audit.quickStatusDone': 'Quick audit completed. Errors: {error}, warnings: {warning}, OK: {ok}.',
    'audit.quickSeverity': 'Status',
    'audit.quickObject': 'Object',
    'audit.quickProfile': 'Profile',
    'audit.quickBinding': 'Binding',
    'audit.quickHost': 'Host',
    'audit.quickAddress': 'Address',
    'audit.quickGroupsTemplates': 'Groups/Templates',
    'audit.quickMaintenance': 'Maintenance',
    'audit.quickNotes': 'Notes',
    'audit.quickNoResults': 'No quick audit results.',
    'audit.quickExpected': 'expected',
    'audit.quickActual': 'actual',
    'audit.quickSummaryAt': 'Audited at',
    'audit.quickSummaryScope': 'Scope',
    'audit.quickSummaryOffset': 'Offset',
    'audit.quickSummaryClasses': 'Classes',
    'audit.quickSummaryCards': 'Cards',
    'audit.quickSummaryProfiles': 'Profiles',
    'audit.quickSummaryOk': 'OK',
    'audit.quickSummaryWarning': 'Warnings',
    'audit.quickSummaryError': 'Errors',
    'audit.quickBindingEmpty': 'empty',
    'audit.modelIntro': 'CMDBuild preparation adds zabbix_main_hostid to classes participating in conversion rules and creates ZabbixHostBinding for additional hostProfiles.',
    'audit.analyzeModel': 'Check CMDBuild model',
    'audit.applyModel': 'Apply CMDBuild preparation',
    'audit.bindingParentClass': 'Where to create ZabbixHostBinding',
    'audit.bindingParentRoot': 'CMDBuild root / Class',
    'audit.participatingClasses': 'Participating classes',
    'audit.className': 'Class',
    'audit.mainHostId': 'zabbix_main_hostid',
    'audit.action': 'Action',
    'audit.bindingClass': 'ZabbixHostBinding',
    'audit.attribute': 'Attribute',
    'audit.status': 'Status',
    'audit.statusNotAnalyzed': 'Click "Check CMDBuild model".',
    'audit.statusAnalyzed': 'CMDBuild plan built. Operations: {count}.',
    'audit.statusApplied': 'CMDBuild preparation applied. Operations: {count}.',
    'audit.statusFailed': 'Audit operation failed: {message}',
    'audit.confirmApply': 'Apply CMDBuild preparation? Missing attributes and ZabbixHostBinding will be created. Operations: {count}.',
    'audit.onlyAdmin': 'Apply is available only to administrators.',
    'audit.exists': 'exists',
    'audit.missing': 'missing',
    'audit.create': 'create',
    'audit.none': 'not required',
    'audit.classMissing': 'class missing',
    'audit.inherited': 'inherited',
    'audit.bindingParent': 'Parent',
    'audit.operations': 'Operations',
    'audit.ready': 'The CMDBuild model is already prepared.',
    'audit.noClasses': 'No participating classes were found.',
    'audit.summaryClass': 'Class',
    'audit.summaryState': 'State',
    'audit.summaryRulesVersion': 'Rules version',
    'audit.summarySchemaVersion': 'Schema version',
    'audit.summaryParent': 'Parent class',
    'audit.summaryCatalogSynced': 'CMDBuild catalog',
    'nav.group.overview': 'Overview',
    'nav.group.rules': 'Monitoring Rules',
    'nav.group.admin': 'Administration',
    'nav.group.system': 'System',
    'nav.dashboard': 'Dashboard',
    'nav.events': 'Events',
    'nav.systemAudit': 'Audit',
    'nav.profiles': 'Profiles',
    'nav.eventRoutes': 'Event routes',
    'nav.general': 'General',
    'general.hosts': 'Zabbix host management',
    'general.scope': 'This setting applies to every monitoring profile. New hosts always use the profile names. Saving does not trigger a bulk rename.',
    'general.rename': 'On: the next matching update sends the technical and visible names computed by the profile. With ${Code}, changing a CI code from pc-01 to pc-02 can rename the linked host.',
    'general.keep': 'Off: existing names are preserved. Other host properties are updated according to the rules.',
    'general.risk': 'Before enabling, check reports and integrations that use host names. Renaming does not change the hostid binding or interface IP/DNS address.',
    'control.saved': 'Saved rules',
    'control.draft': 'Current draft',
    'control.version': '{source} · Version: {version}',
    'conditions.scope': 'The profile determines the CI class. Each event is evaluated against the current card. Always adds no further restriction.',
    'conditions.values': 'Fields and values',
    'conditions.text': 'Select a field on the left. Type text or ${ on the right to insert an attribute of the same CI. Example: DNSName = ${Code}.company.ru. ${Name|Code} takes the first non-empty value. Equals and not equals ignore case. Empty and filled check only the left field.',
    'conditions.regex': 'Regex searches for a match; its negative requires no match. Use ^ and $ for a full string and start with (?i) to ignore case. Attribute values are literal: with Code = srv.01 this matches srv.01-DEV1 but not srvX01-DEV1.',
    'conditions.ip': 'IPv4 address sets',
    'conditions.formats': 'Either side can be an IP, a range 10.0.0.1-10.0.0.9, a subnet 10.0.0.0/24 or a space/comma-separated list. Use ${Start}-${End} or ${Network}/${Mask}. Masks /255.255.255.0 and /0.0.0.63 mean /24 and /26. Use /0 and /32 for the extremes.',
    'conditions.sets': 'Equals compares entire sets, ignoring order and duplicates. In requires every address on the left to be on the right. Contains reverses this test. Intersects requires at least one shared address. Not negates the selected test.',
    'conditions.difference': 'Example: 10.0.0.1,172.16.0.1 intersects 10.0.0.0/8 but is not fully inside it. To exclude even a partial match, use does not intersect.',
    'conditions.invalid': 'Missing substitutions and invalid addresses yield an unknown result. Negation does not make it true.',
    'conditions.groups': 'Condition groups: ICMP Ping',
    'conditions.logic': 'AND requires every condition, OR needs at least one. NOT negates a single condition or group.',
    'conditions.example': '(Criticality != Critical AND\n IPAddress in 10.0.0.0/8 AND\n IPAddress not in 10.10.0.0/16)\nOR\n(IPAddress in ${MonitoringNetwork} AND\n MonitoringEnabled = 1)',
    'conditions.result': 'Either group is enough for ICMP Ping. Without any matching template rule the object is not put under monitoring.',
    'mapping.conditionOperator.ipv4Equals': 'IPv4: equals',
    'mapping.conditionOperator.ipv4NotEquals': 'IPv4: not equal',
    'mapping.conditionOperator.ipv4In': 'IPv4: in',
    'mapping.conditionOperator.ipv4NotIn': 'IPv4: not in',
    'mapping.conditionOperator.ipv4Contains': 'IPv4: contains',
    'mapping.conditionOperator.ipv4NotContains': 'IPv4: does not contain',
    'mapping.conditionOperator.ipv4Intersects': 'IPv4: intersects',
    'mapping.conditionOperator.ipv4NotIntersects': 'IPv4: does not intersect',
    'eventRoutes.create': 'Creation',
    'eventRoutes.update': 'Update',
    'eventRoutes.delete': 'Deletion',
    'eventRoutes.reload': 'Reload',
    'eventRoutes.reloadConfirm': 'Reload rules? All unsaved changes in the shared draft will be lost.',
    'eventRoutes.readOnly': 'Server settings prevent rule publication. Changes are available only in the draft.',
    'eventRoutes.unconfirmed': 'Application of the saved routes has not been confirmed: {reason}.',
    'eventRoutes.savedNotApplied': 'Rules were saved, but application was not confirmed. {details}',
    'eventRoutes.enabled': 'Enabled',
    'lifecycle.title': 'Zabbix host lifecycle',
    'lifecycle.onEntityDelete': 'When the CI is deleted',
    'lifecycle.onNoMatch': 'When rules no longer match',
    'lifecycle.ignore': 'Do nothing',
    'lifecycle.disable': 'Disable',
    'lifecycle.delete': 'Delete',
    'lifecycle.scope': 'Each active profile has two independent actions. A CI update or recalculation loses eligibility when the profile condition fails or no template rule matches. Groups, tags and macros do not determine eligibility.',
    'lifecycle.disableHelp': 'Disabling keeps the host, history and binding. When eligibility returns, only automatically disabled hosts recover their configured status. Manual disables are preserved.',
    'lifecycle.deleteHelp': 'Deleting a host is irreversible. CI deletion triggers automatic removal. Lost eligibility requires administrator approval in Rule control. Unverified hosts are not changed.',
    'lifecycle.example': 'Example: the global action disables ineligible hosts. A server profile can override only this action with Do nothing. Editing settings alone does not trigger a recalculation.',
    'lifecycle.confirm': 'These policies may disable or permanently delete hosts. CI deletion does not prompt for individual approval. Apply?',
    'lifecycle.queue': 'Host deletion requests',
    'lifecycle.empty': 'No requests.',
    'lifecycle.approve': 'Approve deletion',
    'lifecycle.confirmHost': 'Recheck and permanently delete {host} from Zabbix?',
    'lifecycle.cancel': 'Cancel',
    'lifecycle.pending': 'Pending approval',
    'lifecycle.approved': 'Approved',
    'lifecycle.sent': 'Rechecking',
    'lifecycle.executing': 'Deleting',
    'lifecycle.done': 'Deleted',
    'lifecycle.cancelled': 'Cancelled',
    'lifecycle.stale': 'Stale',
    'lifecycle.failed': 'Failed',
    'lifecycle.uncertain': 'Verify in Zabbix',
    'lifecycle.profile_condition_failed': 'Profile condition failed',
    'lifecycle.no_template_rule_matched': 'No matching template rule',
    'lifecycle.profile': 'Profile',
    'lifecycle.reason': 'Reason',
    'lifecycle.status': 'Status',
    'lifecycle.ci': 'CI',
    'lifecycle.matches': 'Profile and template match',
    'lifecycle.noTemplates': 'No active template rules',
    'lifecycle.noUpdate': 'Update route disabled',
    'lifecycle.apply': 'Create or update',
    'lifecycle.inactive': 'Profile disabled',
    'lifecycle.approval': 'with approval',
    'lifecycle.pendingCount': 'Awaiting approval: {count}',
    'eventRoutes.helpTitle': 'How CMDBuild events affect Zabbix hosts',
    'eventRoutes.scope': 'Routes select incoming CMDBuild card events: create, update and delete. Disabling create does not prevent host creation on update.',
    'eventRoutes.onUpdate': 'On update without a Host ID, the system looks up the source, class, CI and profile identity tag. If there is no match, a template rule matches and both names are valid and available, it creates a host. Renaming existing hosts is a separate setting.',
    'eventRoutes.binding': 'One match updates the host and restores the binding. A missing stored Host ID target, a lookup error or multiple matches prevent creation.',
    'eventRoutes.example': 'Example: a CI already existed before monitoring started. Adding an IP address can enroll it on its first update. This also applies to dependency recalculations.',
    'eventRoutes.routeRequired': 'Active profiles require at least one create or update route.',
    'eventRoutes.missing': 'The route is missing or duplicated. Correct the rules JSON.',
    'eventRoutes.draftChanged': 'The shared rules draft contains unsaved changes.',
    'eventRoutes.webhooksConfirm': 'Routes were applied. Open the CMDBuild webhook analysis? Changes will not be applied automatically.',
    'eventRoutes.draftConfirm': 'All changes in the shared draft will be published. Changed sections: {sections}. Continue?',
    'eventRoutes.loadFailed': 'Could not load the draft and catalog. Only active routes are shown: {error}',
    'eventRoutes.cancelled': 'Publication cancelled. The draft was not applied.',
    'nav.mapping': 'Conversion Rules Management',
    'nav.webhooks': 'Webhook Setup',
    'nav.cmdbuildAdmin': 'CMDBuild Operations',
    'nav.settings': 'Settings',
    'nav.authSettings': 'Authorization',
    'nav.runtimeSettings': 'Runtime settings',
    'nav.gitSettings': 'Git Settings',
    'nav.about': 'About',
    'nav.help': 'Help',
    'nav.logout': 'Logout',
    'settings.runtimeConnections': 'Runtime connection settings',
    'settings.settingsFile': 'Settings file',
    'settings.usersFile': 'Users file',
    'settings.cmdbuildUrl': 'CMDBuild URL',
    'settings.cmdbuildWebhookTargetUrl': 'CMDBuild webhook URL',
    'settings.cmdbuildWebhookTargetUrlNote': 'The URL must be reachable from CMDBuild and end with /webhooks/cmdbuild. After a change, you can rebuild the managed webhook plan; applying it to CMDBuild remains a separate command.',
    'settings.maxTraversalDepth': 'Max recursion depth for domains&reference&lookups',
    'settings.catalogSyncTimeout': 'CMDBuild catalog sync timeout, sec',
    'settings.maxTraversalDepthNote': 'The change takes effect only after logout and CMDBuild catalog resync.',
    'settings.zabbixApi': 'Zabbix API',
    'settings.zabbixApiKey': 'Zabbix API key',
    'settings.auditStorage': 'Audit storage',
    'settings.auditStorageProvider': 'Storage database',
    'settings.auditStorageSchema': 'Schema',
    'settings.auditStorageConnectionString': 'Connection string',
    'settings.auditStorageConnectionStringPlaceholder': 'Host=localhost;Port=5432;Database=cmdb2monitoring;Username=cmdb2monitoring;Password=...',
    'settings.auditStorageCommandTimeout': 'Command timeout, sec',
    'settings.auditStorageAutoMigrate': 'Apply audit migrations automatically',
    'settings.auditStorageNote': 'SQLite is used for development and small installations: estimate up to 1000 monitored objects, acceptable up to 2000 with moderate event flow and short audit retention. Use PostgreSQL for larger scale, high concurrency, or long retention. Do not store production connection strings in git.',
    'settings.zabbixDynamicTargets': 'Dynamic Zabbix expansion from CMDBuild leaf',
    'settings.allowDynamicTagsFromCmdbLeaf': 'Allow dynamic Zabbix Tags expansion from a CMDBuild leaf',
    'settings.allowDynamicHostGroupsFromCmdbLeaf': 'Allow dynamic Zabbix Host groups creation from a CMDBuild leaf',
    'settings.dynamicTargetsNote': 'The switches let the rule editor save targetMode=dynamicFromLeaf only for Tags and Host groups. For Host groups, when creation is allowed, the Zabbix writer substitutes the created groupid into the same host payload. Use this only after analyzing leaf-value variety: uncontrolled CMDBuild changes will produce the same amount of dynamic change in Zabbix.',
    'settings.rulesStorage': 'Conversion rules file',
    'settings.rulesFilePath': 'Rules file path',
    'settings.rulesFilePathPlaceholder': 'rules/cmdbuild-to-zabbix-host-create.json',
    'settings.rulesReadFromGit': 'Use git as the conversion data source',
    'settings.rulesRepositoryUrl': 'Git repository URL',
    'settings.rulesRepositoryUrlPlaceholder': 'https://git.example.org/cmdb2monitoring/conversion-rules.git',
    'settings.rulesRepositoryPath': 'Local git working copy path',
    'settings.rulesRepositoryPathPlaceholder': 'rules-git-working-copy',
    'settings.rulesReadModeDisk': 'For the test system: read from disk, file {path}.',
    'settings.rulesReadModeGit': 'Git mode: the URL points to the repository, and file {path} is expected inside it.',
    'settings.rulesGitFileNote': 'When git is enabled, the rules file is expected inside the repository at the path shown above.',
    'settings.rulesStorageNote': 'The UI saves rules through the browser; publishing to git is done by the operator outside the application.',
    'gitSettings.rulesStorage': 'Conversion rules file storage',
    'gitSettings.currentState': 'Current state',
    'gitSettings.loadSettings': 'Load settings',
    'gitSettings.loadFromDisk': 'Load from disk',
    'gitSettings.loadFromGit': 'Load from git',
    'gitSettings.saveToGit': 'Save to git',
    'gitSettings.saveSettings': 'Save settings',
    'gitSettings.save': 'Save settings',
    'gitSettings.scopeNote': 'Converter microservice settings, which use the conversion file, do not depend on the settings below; this page only manages copies, and production placement of those copies is the system administrator responsibility.',
    'gitSettings.resolvedPath': 'Resolved path',
    'gitSettings.readMode': 'Read mode',
    'gitSettings.schemaVersion': 'schemaVersion',
    'gitSettings.rulesVersion': 'rulesVersion',
    'gitSettings.loaded': 'Git settings loaded.',
    'gitSettings.saved': 'Git settings saved.',
    'gitSettings.dirty': 'Git settings have unsaved changes.',
    'gitSettings.checkOk': 'Rules load completed: {message}',
    'gitSettings.checkFailed': 'Rules load failed: {message}',
    'gitSettings.exported': 'Files were written to the git copy: {rulesPath}; webhook artifact: {webhooksPath}. Commit/push were not performed.',
    'zabbixMetadata.synced': 'Zabbix metadata synced.',
    'zabbixMetadata.conflictRuleHelp': 'The Zabbix metadata blocks assignment of conflicting templates. Add or fix templateConflictRules so the incompatible template is cleared before sending data to Zabbix.',
    'zabbixMetadata.conflictEditor': 'Incompatible Zabbix templates: {message}',
    'catalog.cmdbuildSummary': 'Obtained: {syncedAt}. Classes: {classes}. Attributes: {attributes}. Domains: {domains}. Lookups: {lookups}.',
    'catalog.diagnosticsDetails': 'CMDBuild cache diagnostics',
    'catalog.notLoaded': 'Catalog is not loaded yet.',
    'settings.kafkaEvents': 'Kafka Events',
    'settings.idp': 'IdP/SAML2/OAuth2/LDAP',
    'settings.authModeTitle': 'Authorization mode',
    'settings.authMode': 'Authorization mode',
    'settings.authModeLocal': 'Local',
    'settings.authModeMsad': 'MS AD / LDAP',
    'settings.authModeIdp': 'IdP',
    'settings.saveAuth': 'Save authorization',
    'settings.saveRuntime': 'Save runtime',
    'settings.idpProvider': 'IdP protocol',
    'settings.roleMapping': 'Role to groups mapping',
    'settings.groupsColumn': 'Groups (one per line)',
    'settings.groupsSource': 'Groups source',
    'settings.idToken': 'Verified ID token',
    'settings.samlGroups': 'SAML groups attribute',
    'settings.testIdp': 'Verify access',
    'settings.checkLogin': 'Administrator login',
    'settings.checkPassword': 'Password',
    'settings.checkRequired': 'Verify administrator access to save. You will need to sign in again.',
    'settings.unsavedSections': 'Save or discard changes first: {sections}.',
    'settings.checkResult': 'Source: {source}. User: {login}. Groups: {groups}. Roles: {roles}.',
    'settings.noAdmin': 'No admin role. Cannot save.',
    'settings.noWindow': 'Allow the sign-in popup.',
    'settings.checkFailed': 'Could not verify sign-in. Please try again.',
    'settings.users': 'Local users and roles',
    'settings.localUsersActive': 'Local users active',
    'settings.resetUser': 'User',
    'settings.resetPassword': 'New password',
    'settings.mustChangePassword': 'Require change at login',
    'settings.loadUsers': 'Load users',
    'settings.resetUserPassword': 'Reset password',
    'settings.userColumn': 'User',
    'settings.roleColumn': 'Role',
    'settings.mustChangeColumn': 'Password change',
    'toast.runtimeSaved': 'Runtime settings saved',
    'toast.runtimeSavedResyncRequired': 'Runtime settings saved. The new depth takes effect only after logout and CMDBuild catalog resync.',
    'toast.maxTraversalDepthChanged': 'The new depth takes effect only after logout and CMDBuild catalog resync.',
    'toast.idpSaved': 'Authorization settings saved',
    'toast.rulesReloaded': 'Conversion rules reloaded',
    'toast.rulesFileSaved': 'Rules file saved: {name}',
    'rules.sourceStatus': 'Rules source: {mode}; version: {version}',
    'rules.sourceStatusHelp': 'Rules source: {mode}; version: {version}; file: {path}; resolved path: {resolvedPath}',
    'rules.draftNotApplied': 'Draft not applied: the active file and converter continue to use the published version.',
    'rules.sourceActive': 'active file',
    'rules.sourceDisk': 'disk',
    'rules.sourceGit': 'git',
    'rules.sourceUnknown': 'unknown',
    'common.running': 'Running...',
    'action.status.running': 'Running: {label}',
    'action.status.done': 'Done: {label}',
    'action.status.cancelled': 'Cancelled: {label}',
    'action.status.failed': 'Failed: {label}. {message}',
    'settings.runtimeStatusLoaded': 'Runtime settings loaded. There are no unsaved changes.',
    'settings.runtimeStatusSaved': 'Runtime settings saved. Changes are applied in the UI/API.',
    'settings.runtimeStatusSavedResyncRequired': 'Runtime settings saved. Changes are applied in the UI/API; the new depth takes effect after logout and CMDBuild catalog resync.',
    'settings.runtimeStatusDirty': 'There are unsaved Runtime settings. Click "Save runtime" to apply changes, or "Load" to restore values from the file.',
    'settings.runtimeStatusSaveFailed': 'Runtime settings were not saved: {message}',
    'settings.runtimeStatusLoadFailed': 'Runtime settings were not loaded: {message}',
    'settings.webhookTargetRebuildConfirm': 'The CMDBuild webhook URL changed. Load managed webhooks and rebuild the update plan? Changes will not be applied to CMDBuild automatically.',
    'settings.webhookTargetRebuildSkipped': 'URL saved. The CMDBuild webhook plan was not rebuilt.',
    'settings.runtimeUnsavedConfirm': 'There are unsaved Runtime settings. Leave this page without saving?',
    'settings.runtimeDiscardConfirm': 'There are unsaved Runtime settings. Load values from the file and discard current changes?',
    'about.title': 'About',
    'about.text': 'Designed and materialized by Igor Lyapin email:igor.lyapin@gmail.com 2026\nLicensed under GNU GPLv3.',
    'about.version': 'Application version',
    'common.clearSelection': 'Clear selection',
    'common.close': 'Close',
    'common.load': 'Load',
    'common.undo': 'Undo',
    'common.redo': 'Redo',
    'common.saveFileAs': 'Save file as',
    'common.selectAll': 'Select all',
    'common.clear': 'Clear',
    'common.refresh': 'Refresh',
    'common.validate': 'Validate',
    'common.sync': 'Sync',
    'common.delete': 'Delete',
    'common.saveFileNamePrompt': 'File name for saving {description}',
    'common.loading': 'Loading',
    'mapping.mode': 'Mode',
    'mapping.modeView': 'View mode',
    'mapping.modeEdit': 'Edit mode',
    'mapping.action': 'Action',
    'mapping.actionAdd': 'Add rule',
    'mapping.actionModify': 'Modify rule',
    'mapping.actionDelete': 'Delete rules',
    'mapping.modifyRule': 'Rule to modify',
    'mapping.ruleProfile': 'Monitoring profile',
    'mapping.hostNaming': 'Zabbix host naming',
    'mapping.hostNamingEnabled': 'Use the name builder',
    'mapping.hostNamingHost': 'Technical name',
    'mapping.hostNamingSame': 'Use the same names',
    'mapping.hostNamingVisible': 'Visible name',
    'mapping.namingHelpTitle': 'How Zabbix host names are built',
    'mapping.namingTechnical': 'The technical name (host) must be unique in Zabbix. It does not replace the host ID (hostid) or set the IP/DNS connection address.',
    'mapping.namingVisible': 'The visible name (name) appears in the Zabbix interface. “Use the same names” copies the computed technical name.',
    'mapping.namingOrder': 'Substitution order',
    'mapping.namingSource': 'Type ${ and select a class attribute. When processing an event, the converter inserts its value from the configuration item. The default is ${Code}.',
    'mapping.namingFallback': 'Type | before the closing brace for a fallback. Each placeholder takes the first non-empty value from left to right. If none is available, the entire name is invalid.',
    'mapping.namingResult': 'Text and substitutions are combined. Each name must contain 1 to 128 characters. The technical name allows English letters, digits, spaces, periods, hyphens and underscores.',
    'mapping.namingExamples': 'Examples',
    'mapping.namingPattern': 'Pattern',
    'mapping.namingOutput': 'Result',
    'mapping.namingEmpty': 'if brlCIName is empty',
    'mapping.renameHosts': 'Rename existing hosts',
    'mapping.hostNamingInvalid': 'Check the name expression and whether its attributes are available.',
    'mapping.cmdbClass': 'CMDBuild class',
    'mapping.classField': 'Class attribute field',
    'mapping.dynamicValueField': 'Field for dynamic value',
    'mapping.structure': 'Conversion structure',
    'mapping.zabbixTarget': 'Zabbix object / payload',
    'mapping.stringTemplate': 'Payload string',
    'mapping.stringTemplatePlaceholder': 'empty uses the selected attribute',
    'mapping.stringTemplateHelp': 'When empty, the payload uses the selected class attribute without transformation.',
    'mapping.stringSourceField': 'Field',
    'mapping.stringRegexField': 'Regex field',
    'mapping.stringRegexPattern': 'Regex pattern',
    'mapping.stringRegexReplacement': 'Replacement',
    'mapping.insertField': 'Insert field',
    'mapping.insertRegex': 'Insert regex',
    'mapping.priority': 'Priority',
    'strategy.title': 'Rule selection strategies',
    'strategy.label': 'Selection strategy',
    'strategy.firstMatch': 'First match',
    'strategy.allMatches': 'All matches',
    'strategy.inherit': 'Inherit: {mode}',
    'strategy.count': 'Overrides: {count}',
    'strategy.global': 'Global setting',
    'strategy.profile': 'Profile override',
    'strategy.fixed': 'Single result only',
    'strategy.pending': 'Select a rule type',
    'strategy.invalid': 'Invalid value',
    'strategy.templates': 'Zabbix templates',
    'strategy.hostGroups': 'Host groups',
    'strategy.tags': 'Tags',
    'strategy.hostMacros': 'Host macros',
    'strategy.inventoryFields': 'Inventory',
    'strategy.maintenances': 'Maintenance',
    'strategy.valueMaps': 'Value maps',
    'strategy.proxies': 'Proxy',
    'strategy.proxyGroups': 'Proxy group',
    'strategy.interfaceProfiles': 'Interface profile',
    'strategy.hostStatuses': 'Host status',
    'strategy.tlsPskModes': 'TLS PSK mode',
    'strategy.scope': 'Administration → General sets the strategy per rule type. A profile can override it. Single-result types such as host status only allow the first match.',
    'strategy.order': 'Lower numbers run first: 10 before 20. Ties use file order. Selection stops only for this type and profile.',
    'strategy.example': 'Example: rules 10 (templates A and B) and 20 (template C) both match. First match selects A and B. All matches selects A, B and C. With no matching templates the host is not created or updated.',
    'strategy.merge': 'Template conflict rules apply after selection. For duplicate macros, inventory fields and single-value tags, the last value wins.',
    'strategy.tie': 'Profile “{profile}”, {type}, priority {priority}: {names}. If several match, the first matching rule in file order wins.',
    'mapping.regex': 'Regex',
    'mapping.conditions': 'Match conditions',
    'mapping.conditionReset': 'Reset condition',
    'mapping.conditionWhen': 'When',
    'mapping.conditionObject': 'Object conditions',
    'mapping.conditionGroup': 'Group',
    'mapping.conditionDelete': 'Remove',
    'mapping.conditionAddLeaf': '+ Condition',
    'mapping.conditionAddGroup': '+ Group',
    'mapping.conditionAddNot': '+ NOT',
    'mapping.conditionValue': 'value',
    'mapping.conditionAlways': 'always',
    'mapping.conditionOperator': 'Condition operator',
    'mapping.conditionField': 'Condition field',
    'mapping.conditionPattern': 'Regular expression',
    'mapping.conditionOperator.all': 'AND',
    'mapping.conditionOperator.any': 'OR',
    'mapping.conditionOperator.not': 'NOT',
    'mapping.conditionOperator.equals': '=',
    'mapping.conditionOperator.notEquals': '!=',
    'mapping.conditionOperator.regex': 'regular expression',
    'mapping.conditionOperator.notRegex': 'does not match regular expression',
    'mapping.conditionOperator.exists': 'has a value',
    'mapping.conditionOperator.empty': 'is empty',
    'mapping.ruleName': 'Rule name',
    'mapping.ruleNameAuto': 'auto-generated',
    'mapping.profilesTitle': 'Monitoring profiles',
    'mapping.profilesHelp': 'A profile creates a separate Zabbix host lifecycle for the selected CMDBuild class. Create it, then select it in the rule form before assigning templates, groups, or tags.',
    'mapping.profileClass': 'CMDBuild class',
    'mapping.profileKind': 'Profile type',
    'mapping.profileKindMain': 'Main',
    'mapping.profileKindAdditional': 'Additional',
    'mapping.profileName': 'hostProfile name',
    'mapping.profileNamePlaceholder': 'class-main',
    'mapping.profileAddressField': 'Address leaf',
    'mapping.profileRecognizedOnly': 'Suggest recognized IP/DNS',
    'mapping.profileAddressMode': 'Address mode',
    'mapping.profileAddressModeIp': 'IP',
    'mapping.profileAddressModeDns': 'DNS',
    'mapping.profileInterfaceProfile': 'interfaces[] profile',
    'mapping.profileCreate': 'Create profile',
    'mapping.profileSave': 'Save profile',
    'mapping.profileDelete': 'Delete profile',
    'mapping.profileDeleteShort': 'Delete',
    'mapping.profileReset': 'Clear profile',
    'mapping.profileSelect': 'Select',
    'mapping.profileAssignments': 'Assignments',
    'mapping.additionalProfileCreate': 'Create a separate hostProfile for this leaf',
    'mapping.additionalProfileName': 'hostProfile name',
    'mapping.additionalProfileNamePlaceholder': 'serveri-mgmt',
    'mapping.additionalProfileNote': 'Use this mode when the class already has a main profile and the selected IP/DNS leaf must create a separate Zabbix host.',
    'mapping.resetFields': 'Reset fields',
    'mapping.addRule': 'Add conversion rule',
    'mapping.saveRuleChanges': 'Save rule changes',
    'mapping.draftWarning': 'Draft not applied',
    'mapping.profileRules': 'Profile rules',
    'mapping.toggleRuleGroup': 'Expand or collapse {group}',
    'mapping.selectRuleForDelete': 'Select {name} for deletion from the draft.',
    'mapping.grouping': 'Grouping',
    'mapping.deleteTreeCmdbuild': 'CMDBuild tree',
    'mapping.deleteTreeZabbix': 'Zabbix tree',
    'mapping.deleteTreeRules': 'Rules tree',
    'mapping.deleteSelectedRules': 'Delete selected rules',
    'mapping.deleteIntro': 'Only the draft changes. Classes, fields and objects in CMDBuild and Zabbix are not deleted.',
    'mapping.deleteSelectionNone': 'No rules selected for deletion.',
    'mapping.deleteSelectionSummary': 'Selected rules: {count}.',
    'mapping.deleteSelectionMore': 'More rules: {count}.',
    'mapping.delete.noRulesInDraft': 'The draft JSON has no rules that can be deleted in this mode.',
    'mapping.delete.chooseProfile': 'Select a monitoring profile to see its rules.',
    'mapping.delete.noProfileRules': 'No rules for this profile.',
    'mapping.confirm.deleteRulesTitle': 'Delete selected rules from draft JSON ({count})?',
    'mapping.confirm.deleteRulesKeepSources': 'Classes and class attribute fields will remain in rules so a source used by other rules is not removed.',
    'mapping.confirm.deleteRulesUndo': 'This action can be undone through Undo.',
    'mapping.confirm.deleteProfile': 'Delete hostProfile "{profile}", assignments ({rules}), source fields ({fields}), and classes ({classes}) from draft JSON? This does not delete a Zabbix host in the managed system.',
    'mapping.routes.confirm': 'An active profile needs event routes. Enable create and update? Object creation and updates will be processed. The delete route will remain unchanged.',
    'mapping.routes.missing': 'The create or update route is missing. Add both routes to the configuration first.',
    'mapping.routes.cancelled': 'The profile was not saved because route configuration was cancelled.',
    'mapping.publish.validationBlocked': 'Rules were not applied. Fix the errors and retry saving.',
    'mapping.publish.warningTitle': 'Warnings were found. Continue publication?',
    'mapping.publish.routeRequired': 'Active profiles require an enabled create or update route.',
    'mapping.confirm.saveIpDnsTitle': 'Rules contain IP/DNS class attribute field links with Zabbix interface structure problems.',
    'mapping.confirm.saveIpDnsMore': '... {count} more',
    'mapping.confirm.saveAnyway': 'Save files despite the errors?',
    'mapping.publish': 'Save and apply',
    'mapping.retryReload': 'Retry apply',
    'mapping.status.modifyStart': 'Select a monitoring profile and a rule to edit.',
    'mapping.status.beforeSave': 'Before saving, run logical control of conversion rules: create/update host must receive ipAddress or dnsName.',
    'mapping.status.actionDelete': 'Select rules to delete.',
    'mapping.status.actionModify': 'Only rules for the selected profile are listed.',
    'mapping.status.actionAdd': 'Add a new conversion rule. IP/DNS host binding validation runs immediately after adding.',
    'mapping.status.defaultAction': 'Add or modify a conversion rule.',
    'mapping.status.profileLoadRulesFirst': 'Load conversion rules first.',
    'mapping.status.profileClassRequired': 'Choose a CMDBuild class for the profile.',
    'mapping.status.profileFieldRequired': 'Choose an address IP/DNS leaf for the profile.',
    'mapping.status.profileNameRequired': 'Enter a hostProfile name.',
    'mapping.status.profileFieldNotAddress': 'Field "{field}" is not recognized as an IP/DNS leaf.',
    'mapping.status.profileNameExists': 'hostProfile "{profile}" already exists in rules.',
    'mapping.status.profileMainExists': 'The class already has an applicable hostProfile. Create an additional profile or edit the existing one.',
    'mapping.status.profileAdditionalNeedsMain': 'Create the class main profile before an additional profile.',
    'mapping.status.profileReadyToCreate': 'The profile can be created.',
    'mapping.status.profileReadyToSave': 'Profile changes can be saved.',
    'mapping.status.profileNoSelection': 'Select a profile from the list.',
    'mapping.status.profileNoProfilesForClass': 'The selected class has no profiles.',
    'mapping.status.profileChooseClass': 'Choose a class to see its profiles.',
    'mapping.status.profileLoaded': 'Profile "{profile}" loaded into the form.',
    'mapping.status.profileCreated': 'Created hostProfile "{profile}" for class "{className}".',
    'mapping.status.profileUpdated': 'Profile "{profile}" saved. Updated hostProfile references in rules: {refs}.',
    'mapping.status.profileDeleted': 'Profile "{profile}" deleted. Scoped assignments deleted: {count}.',
    'mapping.status.profileReset': 'Profile fields were cleared.',
    'mapping.status.profileNotCreated': 'Profile was not created: check class, leaf, and name.',
    'mapping.status.profileRequired': 'Select a monitoring profile in the rule form. A rule cannot be created without a profile.',
    'mapping.status.profileClassInvalid': 'The selected hostProfile must determine exactly one CMDBuild class.',
    'mapping.status.profileScopeConditionField': 'Condition field "{field}" does not belong to the selected hostProfile class.',
    'mapping.status.profileScopeConditionRequired': 'The rule must be linked to the selected hostProfile.',
    'mapping.status.autoSelected': 'Rule selected automatically: {name}.',
    'mapping.status.resetModify': 'Modification fields were reset. Start from a rule, class, attribute, or conversion structure.',
    'mapping.status.resetAdd': 'Form fields were cleared. Choose a leaf field and Zabbix target.',
    'mapping.status.noModifyRule': 'Choose a rule to modify.',
    'mapping.status.noModifyRuleContext': 'Choose a rule to edit.',
    'mapping.status.modifyRuleContext': 'Editing: {collection} -> {rule}. {meta}',
    'mapping.status.ruleResetNeeded': 'The form matches the selected rule: change a field or press "Reset fields".',
    'mapping.status.noRuleChanges': 'There are no changes to save: the rule matches the current draft JSON.',
    'mapping.status.canModify': 'Ready to edit: the chain is unambiguous, the target is compatible, and changes can be saved.',
    'mapping.status.canAdd': 'Ready to add a rule: the chain is unambiguous and the target is compatible.',
    'mapping.status.undoDone': 'Undo completed.',
    'mapping.status.redoDone': 'Redo completed.',
    'mapping.status.loadMappingFirst': 'Load Conversion Rules Management first.',
    'mapping.status.selectRulesForDelete': 'Select at least one rule to delete.',
    'mapping.status.deletedRulesMissing': 'The selected rules are no longer found in the current draft JSON.',
    'mapping.status.deletedRules': 'Deleted rules: {count}. Classes and class attribute fields were not removed automatically.',
    'mapping.status.chooseCompatibleFieldAdd': 'Choose a compatible CMDBuild field for the new rule.',
    'mapping.status.chooseCompatibleFieldModify': 'Choose a compatible CMDBuild field for changing the rule.',
    'mapping.status.classFieldMissing': 'Class "{className}" has no attribute for "{field}". Add the attribute in CMDBuild or choose an existing class attribute field.',
    'mapping.status.multiValueScalarNotAllowed': 'Field "{field}" can return multiple values through a CMDBuild domain path. For scalar Zabbix structure "{target}", choose a regular scalar/reference leaf or configure the source field with resolve.collectionMode=first.',
    'mapping.status.addedRuleScopedProfile': 'Added rule "{name}" for hostProfile "{profile}".',
    'mapping.status.addedRuleWithProfile': 'Added rule "{name}". Automatically created host profile "{profile}" for class "{className}".',
    'mapping.status.addedRuleWithAdditionalProfile': 'Added rule "{name}". Created additional host profile "{profile}" for class "{className}".',
    'mapping.status.modifiedRuleScopedProfile': 'Modified rule "{name}" for hostProfile "{profile}".',
    'mapping.status.modifiedRuleWithProfile': 'Modified rule "{name}". Automatically created host profile "{profile}" for class "{className}".',
    'mapping.status.modifyRuleMissing': 'The selected rule is no longer found in the draft JSON.',
    'mapping.status.readyButStale': 'Ready to edit, but {details}',
    'mapping.status.ruleForModifySelected': 'Rule to modify is selected.',
    'mapping.status.classSelected': 'CMDBuild class is obtained from the profile.',
    'mapping.status.noClassRestriction': 'CMDBuild class is determined by the selected profile.',
    'mapping.status.leafSelected': 'Leaf/source field is selected.',
    'mapping.status.structureCompatible': 'Conversion structure is compatible with the selected field.',
    'mapping.status.targetSelected': 'Zabbix target is selected.',
    'mapping.status.dynamicTargetSelected': 'Dynamic target from CMDBuild leaf is selected.',
    'mapping.status.prioritySet': 'Priority is set.',
    'mapping.status.regexSaved': 'Regex will be saved in the rule condition.',
    'mapping.status.ruleNameSetOrAuto': 'Rule name is set or will be generated automatically.',
    'mapping.status.additionalProfileOff': 'No additional hostProfile will be created.',
    'mapping.status.additionalProfileOn': 'A separate hostProfile will be created for the selected leaf.',
    'mapping.status.additionalProfileNameReady': 'Additional hostProfile name is set.',
    'mapping.status.additionalProfileNameRequired': 'Enter an additional hostProfile name.',
    'mapping.status.additionalProfileNameInvalid': 'The hostProfile name becomes empty after normalization. Use letters, digits, dots, hyphens, or underscores.',
    'mapping.status.additionalProfileNameExists': 'hostProfile "{profile}" already exists in rules. Choose another name.',
    'mapping.status.additionalProfileUnavailable': 'A separate hostProfile can be created only for an IP/DNS interface address rule on a class that already has a profile.',
    'mapping.status.modifyNeedsRule': 'Modification starts without a selected rule; choose a rule explicitly.',
    'mapping.status.selectConcreteClass': 'Choose a concrete subclass instead of a superclass/prototype class.',
    'mapping.status.superclassNotAllowed': 'Superclass/prototype class cannot be used as a rule class.',
    'mapping.status.chooseLeafField': 'Choose the final leaf/source field.',
    'mapping.status.fieldMissingInClass': 'Field "{field}" was not found in the selected CMDBuild class/path.',
    'mapping.status.fieldMultiValueIncompatible': 'Field "{field}" can return multiple values and is incompatible with "{target}".',
    'mapping.status.chooseStructureForField': 'Choose a structure that allows the selected field, or choose another field.',
    'mapping.status.fieldIncompatible': 'Field "{field}" is incompatible with "{target}".',
    'mapping.status.ipFieldForDnsTarget': 'Attribute "{field}" looks like an IP address, so it cannot be used for a DNS interface (interfaces[].dns/useip=0). Choose the IP target or a DNS/FQDN attribute.',
    'mapping.status.dnsFieldForIpTarget': 'Attribute "{field}" looks like DNS/FQDN, so it cannot be used for an IP interface (interfaces[].ip/useip=1). Choose the DNS target or an IP attribute.',
    'mapping.status.lookupFieldForInterfaceTarget': 'Lookup/reference value "{field}" cannot be used directly as a Zabbix interface address. Choose a scalar IP/DNS leaf field or another structure.',
    'mapping.status.unknownFieldForInterfaceTarget': 'Could not confirm that "{field}" is a {target} address. For a Zabbix interface, choose an IP/DNS leaf field with an explicit name, type, or validationRegex.',
    'mapping.status.fieldStale': 'Field "{field}" was loaded from the rule but is not confirmed by the current catalog/filter.',
    'mapping.status.fieldStaleShort': 'Field "{field}" is not confirmed by the current catalog/filter.',
    'mapping.status.chooseStructure': 'Choose a conversion structure.',
    'mapping.status.chooseTarget': 'Choose a Zabbix object / payload.',
    'mapping.status.targetMissing': 'Target was loaded from the rule but was not found in the Zabbix catalog/options.',
    'mapping.status.targetMissingSummary': 'Zabbix target was not found in catalog/options: the second side of the chain is inconsistent.',
    'mapping.status.targetStale': 'Target was loaded from the rule but is not confirmed by the current Zabbix catalog/options.',
    'mapping.status.targetStaleShort': 'Zabbix target is not confirmed by the current catalog/options.',
    'mapping.status.priorityPositive': 'Priority must be a positive number.',
    'mapping.status.saveIpDnsInconsistent': 'Save file as: inconsistent IP/DNS binding found. Changes for the webhook file: {count}.',
    'mapping.status.saveReady': 'Save file as: rules JSON and webhook file will be saved. Changes for the webhook file: {count}.',
    'mapping.status.saveCancelledFixIpDns': 'Save cancelled: fix the IP/DNS link to the Zabbix interface structure first.',
    'mapping.status.saveCancelled': 'Save cancelled.',
    'mapping.status.rulesFileSavedWebhookNotSaved': 'Rules file saved: {name}. The second webhook bodies file was not saved.',
    'mapping.status.filesSaved': 'Files saved: {rulesName}, {webhookName}.{warning}',
    'mapping.status.saveWarnings': ' Warnings: {count}.',
    'mapping.status.publishApplied': 'The active rules file was saved. The converter applied version {version}.',
    'mapping.status.publishReloadPending': 'The active rules file was saved, but converter reload was not confirmed: {message}. Retry apply after resolving the cause.',
    'mapping.status.publishArtifactMismatch': 'The converter reads another rules file: UI {uiPath} (sha256 {expectedSha256}), converter {converterPath} (sha256 {actualSha256}).',
    'mapping.status.reloadNotApplied': 'The converter did not confirm rules application: {message}.',
    'mapping.status.publishConflict': 'The active rules file changed in another editor. The draft is kept locally; reload rules and merge changes before publishing.',
    'mapping.option.anyClass': 'Any class',
    'mapping.option.chooseClass': 'Choose class',
    'mapping.option.chooseClassFirst': 'Choose a class first',
    'mapping.option.chooseRule': 'Choose a rule to modify',
    'mapping.option.chooseRuleProfile': 'Choose a monitoring profile',
    'mapping.option.noRuleProfiles': 'No monitoring profiles available',
    'mapping.option.noRulesToModify': 'No rules available for modification',
    'mapping.option.noRulesForModifyScope': 'No rules to modify for the selected class/profile',
    'mapping.option.chooseClassFilter': 'Choose CMDBuild class or leave the filter empty',
    'mapping.option.chooseFieldFilter': 'Choose class attribute field or leave the filter empty',
    'mapping.option.chooseStructureFilter': 'Choose conversion structure or leave the filter empty',
    'mapping.option.chooseTargetFilter': 'Choose Zabbix object / payload or leave the filter empty',
    'mapping.option.profileOnlyClassSuffix': 'profile only',
    'mapping.option.sourceOnlyClassSuffix': 'source only',
    'mapping.option.noEditableRulesForClass': 'This class has no rules available in "Modify rule"; edit hostProfiles in the "Monitoring profiles" block.',
    'mapping.option.chooseLeaf': 'Choose leaf / source field',
    'mapping.option.chooseProfileAddressField': 'Choose an IP/DNS leaf for the profile',
    'mapping.option.chooseStructure': 'Choose conversion structure',
    'mapping.option.chooseTarget': 'Choose Zabbix object / payload',
    'mapping.option.noProfileAddressFields': 'No IP/DNS leaf fields for a profile',
    'mapping.option.noCompatibleFields': 'No compatible CMDBuild fields for {target}',
    'mapping.option.noFields': 'No available CMDBuild fields',
    'mapping.option.currentFieldMissing': 'Current rule field: {field} / not confirmed by catalog',
    'mapping.option.currentTargetMissing': 'Current rule target / missing from Zabbix catalog',
    'mapping.option.currentTargetMissingValue': 'Current rule target: {target} / missing from Zabbix catalog/options',
    'mapping.option.currentTargetMissingChooseNew': 'Current rule target is missing from the Zabbix catalog: choose a new target',
    'mapping.option.currentFieldMissingMeta': 'The value was loaded from an existing rule but was not found in the current compatible CMDBuild fields.',
    'mapping.option.currentTargetMissingMeta': 'Target was loaded from an existing rule but was not found in the current Zabbix catalog/options. It is shown as the current target so it can be reviewed or replaced.',
    'mapping.option.chooseLeafMeta': 'Saving is available after choosing the final leaf/source field.',
    'mapping.option.chooseStructureMeta': 'Saving is available after choosing a conversion structure.',
    'mapping.option.chooseTargetMeta': 'Saving is available after choosing a compatible Zabbix target.',
    'mapping.option.modifyStartsWithoutRuleMeta': 'Modification starts without a selected rule.',
    'mapping.option.loadingZabbix': 'Loading Zabbix catalog...',
    'mapping.option.loadError': 'Load error: {message}',
    'mapping.option.ipAddress': 'IP address -> interfaces[].ip / useip=1',
    'mapping.option.dnsName': 'DNS name -> interfaces[].dns / useip=0',
    'mapping.option.agentInterface': 'Agent interface',
    'mapping.option.snmpInterface': 'SNMP interface',
    'mapping.option.monitoringSuppression': 'Skip create/update when attribute matches',
    'mapping.option.profilePrefix': 'Profile: {name}',
    'mapping.option.virtualHostProfile': 'hostProfile / virtual current host profile field',
    'mapping.option.virtualOutputProfile': 'outputProfile / virtual current output profile field',
    'mapping.option.virtualProfileMeta': 'Filled by the converter while processing hostProfiles[]; it does not come from the CMDBuild webhook.',
    'mapping.option.newHostMacro': 'New host macro from class attribute field',
    'mapping.option.inventoryFromField': 'Inventory field from class attribute field',
    'mapping.option.dynamicHostGroupFromLeaf': 'Create/expand host group from selected CMDBuild leaf',
    'mapping.option.dynamicTagFromLeaf': 'Expand tag from selected CMDBuild leaf',
    'mapping.target.hostGroups': 'Host group rule',
    'mapping.target.templates': 'Template rule',
    'mapping.target.tags': 'Tag rule',
    'mapping.target.interfaceAddress': 'Interface address selection rule',
    'mapping.target.interface': 'Legacy interface fallback rule',
    'mapping.rules.interfaceAddress': 'Interface address selection rules',
    'mapping.rules.interface': 'Legacy interface fallback rules',
    'mapping.validationTitle': 'Rule Control',
    'mapping.validationNotRun': 'Validation has not run yet.',
    'mapping.validationRun': 'Validate rules',
    'mapping.validationRunning': 'Rule validation is running...',
    'mapping.validationOk': 'No critical mismatches. Warnings: {warning}.',
    'mapping.validationErrors': 'Errors: {error}. Warnings: {warning}.',
    'mapping.validationMore': 'More issues: {count}.',
    'zabbix.interfaceProfiles.title': 'Zabbix interfaces[] profiles',
    'zabbix.interfaceProfiles.ruleTitle': 'Interface profile selection rule',
    'zabbix.interfaceProfiles.rulesTitle': 'Interface profile selection rules',
    'zabbix.interfaceProfiles.help': 'A Zabbix interfaces[] profile defines the monitoring interface type agent/SNMP/IPMI/JMX, port, main/useip, and SNMP details. It is not a separate Zabbix object; it is a local rules profile used to build interfaces[].',
    'mapping.target.monitoringSuppression': 'Monitoring suppression rule',
    'sessionTraffic.webhooks': 'Webhooks',
    'sessionTraffic.zabbixCatalog': 'Zabbix',
    'sessionTraffic.cmdbuildCatalog': 'CMDBuild',
    'sessionTraffic.gitRules': 'Rules',
    'sessionTraffic.zabbixMetadata': 'Metadata',
    'sessionTraffic.notLoaded': 'Not loaded',
    'sessionTraffic.notRead': 'Not read',
    'sessionTraffic.loaded': 'Loaded',
    'sessionTraffic.synced': 'Sync',
    'sessionTraffic.readActive': 'Read from active mount',
    'sessionTraffic.readDisk': 'Read from disk',
    'sessionTraffic.readGit': 'Read from git',
    'sessionTraffic.savedGit': 'Saved to git copy',
    'sessionTraffic.error': 'Error',
    'sessionTraffic.webhookCount': 'CMDB webhooks: {count}',
    'sessionTraffic.clickLoad': 'Click to load data through the BFF.',
    'sessionTraffic.clickSync': 'Click to sync the cache through the BFF.',
    'sessionTraffic.autoLoadFailed': 'Some caches were not loaded automatically; check the traffic lights.',
    'session.notAuthenticated': 'not authenticated',
    'help.general.title': 'General Principle',
    'help.general.1': 'The browser works only with monitoring-ui-api; it does not connect directly to CMDBuild, Zabbix, or Kafka.',
    'help.general.2': 'Addresses, Zabbix API key, Kafka topics, Events read settings, and audit storage are configured externally or through Runtime settings. Authorization is configured separately: local, MS AD, or IdP with provider groups mapped to roles.',
    'help.general.3': 'Tooltips are shown when you hover or focus interface elements.',
    'help.dashboard.title': 'Dashboard And Events',
    'help.dashboard.1': 'Dashboard shows availability for cmdbwebhooks2kafka, cmdbkafka2zabbix, zabbixrequests2api, and the BFF itself.',
    'help.dashboard.2': 'Events reads the latest messages from configured Kafka topics through the backend adapter.',
    'help.dashboard.3': 'The Events count means the last N messages; by default, the last 5 messages are shown.',
    'help.mapping.title': 'Conversion Rules Management',
    'help.mapping.1': 'Select an action and a monitoring profile. The CMDBuild class appears next to the profile name.',
    'help.mapping.2': 'The Profile rules tree shows the selected profile’s rules from the current draft.',
    'help.mapping.3': 'Group the tree by CMDBuild classes and fields, Zabbix objects or rule types.',
    'help.mapping.4': 'When adding or editing a rule, the tree is read-only. The form above it updates the session draft.',
    'help.mapping.5': 'Choose a rule to edit. Its branch opens and the rule is highlighted. Reset fields clears the selection. A target missing from the Zabbix catalog blocks saving.',
    'help.mapping.6': 'In Delete rules, select individual rules or whole groups. Review the list below the tree and confirm deletion. This does not delete classes or objects in CMDBuild or Zabbix.',
    'help.mapping.7': 'Undo and Redo work with the current session history, and Save file as saves the draft to a separate JSON file with a new rulesVersion without sending it to the backend.',
    'help.mapping.8': 'Save file as also checks that every configured class has an IP or DNS class attribute field linked to Zabbix interface rules or hostProfiles[].interfaces.',
    'help.mapping.9': 'Draft not applied means the converter still uses the published rules.',
    'help.mapping.10': 'Interface address selection rules choose how to fill Zabbix interfaces[]: the IP target writes interfaces[].ip/useip=1, and the DNS target writes interfaces[].dns/useip=0. The editor blocks explicit IP attributes as DNS and DNS/FQDN attributes as IP.',
    'help.mapping.11': 'Host profiles describe two modes: multiple interfaces[] inside one Zabbix host, or several Zabbix hosts from one CMDB object.',
    'help.mapping.12': 'Inside a host profile, the Zabbix interfaces[] profile selects agent/SNMP/IPMI/JMX monitoring type and interfaces[] parameters, while valueField points to the CMDB attribute used as IP or DNS.',
    'help.mapping.13': 'Webhook source keys may differ from CMDBuild attribute names; the link is declared through cmdbAttribute or cmdbPath and does not add hidden aliases to payload processing.',
    'help.mapping.14': 'Changing the profile refreshes the tree and clears the deletion selection.',
    'help.mapping.15': 'Regex rules show which class attribute fields select groups, templates, tags, and extended Zabbix objects.',
    'help.mapping.16': 'A domain path such as Class.{domain:RelatedClass}.Attribute reads related cards through CMDBuild relations; fields that may return multiple values are unavailable for scalar Zabbix structures.',
    'help.mapping.17': 'monitoringSuppressionRules is used when instance attributes intentionally block monitoring; create/update are skipped, while delete is not blocked.',
    'help.mapping.18': 'Template rules are checked against Zabbix Metadata: an item key, LLD rule key, or inventory link conflict is marked red and blocks saving until templateConflictRules are fixed or a compatible template set is selected.',
    'help.mapping.19': 'Saving a rule adds the hostProfile condition automatically. Only object conditions are editable.',
    'help.mapping.20': 'Monitoring profiles are created, changed, and deleted in Monitoring rules -> Profiles. After creating a profile, select it in the rule form and assign templates, groups, and tags through separate rules with object conditions on fields of the profile class.',
    'help.webhooks.title': 'Webhook Setup',
    'help.webhooks.1': 'The page is available to the Editor and Administrator roles.',
    'help.webhooks.2': 'Load from CMDB reads current CMDBuild webhooks through the backend; the browser does not connect to CMDBuild directly.',
    'help.webhooks.3': 'Analyze rules reloads the current conversion rules and CMDBuild catalog each time, treats rules as the source of truth, builds webhook requirements, and derives desired webhooks from them: missing webhooks are proposed for creation, changed ones for update, and obsolete managed ones for deletion.',
    'help.webhooks.4': 'Save file as exports only the JSON plan through the browser and does not change CMDBuild, the backend rules file, or git.',
    'help.webhooks.5': 'Load into CMDB applies only selected operations and really changes webhooks in the managed system.',
    'help.webhooks.6': 'Using this page is optional: webhooks can be configured manually in CMDBuild, or operators can use the webhook files saved together with the conversion rules file.',
    'help.webhooks.7': 'Undo/Redo only changes the current plan selection and does not roll back configuration already loaded into CMDBuild.',
    'help.webhooks.8': 'Each table row can expand its payload: green means added, red means deleted, and black means current value. Clicking the Action value opens details under that row, while the shared details panel is below the table and uses the same highlighting. Edit changes JSON for that concrete webhook in the current plan.',
    'help.webhooks.9': 'If a current CMDBuild webhook does not send payload fields required by rules, the summary, details, and operation reason show the concrete missing keys and the rules that require them. Until the operation is loaded into CMDB or the webhook is updated manually, the converter will not receive those values.',
    'help.webhooks.10': '`Delete selected` applies only selected CMDBuild webhook delete operations and does not send create/update operations. Other changes are applied separately with `Load into CMDB`.',
    'help.webhooks.11': '`Load into CMDB` does not rotate Authorization on existing webhooks: the backend preserves the current Authorization during a normal update. Token changes use the separate `Sync Authorization` button, which changes only that header on owned managed webhooks.',
    'help.audit.title': 'Audit',
    'help.audit.1': 'The Audit section prepares the CMDBuild model for reverse links to Zabbix: it checks classes participating in conversion rules and builds a plan for adding a managed attribute and service class.',
    'help.audit.2': 'The zabbix_main_hostid attribute is created on each participating class card. It stores the Zabbix hostid of the main host object and makes it clear which CMDBuild card is already monitored.',
    'help.audit.3': 'zabbix_main_hostid belongs only to the main host profile. If one CMDBuild card creates several Zabbix hosts through additional hostProfiles, those links are stored separately.',
    'help.audit.4': 'The ZabbixHostBinding class supports the extended logic: one class card represents the CMDBuild object + hostProfile -> concrete Zabbix host link. The administrator chooses in the CMDBuild tree where this class should be created.',
    'help.audit.5': 'ZabbixHostBinding attributes: OwnerClass, OwnerCardId, and OwnerCode identify the source card; HostProfile identifies the rules profile; ZabbixHostId and ZabbixHostName identify the created host; BindingStatus, RulesVersion, and LastSyncAt store state, rules version, and last sync time.',
    'help.audit.6': 'Check CMDBuild model only builds the plan. Apply CMDBuild preparation is administrator-only and creates missing attributes/class in the managed CMDBuild system.',
    'help.audit.7': 'Quick audit reads selected CMDBuild cards and Zabbix hosts, then compares binding, host name, interface address, host groups, templates, maintenance, and status. It does not run auto-fixes.',
    'help.catalogs.title': 'Catalogs And Settings',
    'help.catalogs.1': 'Zabbix Catalog loads templates, host groups, template groups, tags, and extended Zabbix catalogs.',
    'help.catalogs.2': 'CMDBuild Catalog loads classes, attributes, domains, and lookup values.',
    'help.catalogs.3': 'Runtime settings saves connections, audit storage settings, and the Events Kafka browser; Git Settings saves rules-file parameters; Authorization saves local mode, MS AD, IdP/SAML2/OAuth2, and provider group-to-role mapping.',
    'help.catalogs.4': 'Source catalogs should usually be changed in CMDBuild/Zabbix, while conversion behavior is changed in JSON rules.',
    'help.catalogs.5': 'For the test system, rules are read from disk at rules/cmdbuild-to-zabbix-host-create.json; when git reading is enabled, the same file is expected inside the repository at that path.',
    'help.catalogs.6': 'The Dynamic Zabbix expansion from CMDBuild leaf switches allow creating or expanding only Tags and Host groups from selected leaf values. Use this function responsibly: before enabling it, analyze the variety of attribute contents used for mapping, because uncontrolled CMDBuild changes will produce the same amount of dynamic change in Zabbix. For Host groups, the Zabbix writer microservice must also allow group creation in its own configuration; the created or resolved groupid is substituted into the same host.create/host.update payload.',
    'help.catalogs.7': 'Zabbix Metadata is built from catalog sync and shows template item keys, LLD rule keys, inventory links, existing host templates, and template conflicts.',
    'help.catalogs.8': 'Git Settings is separate from Runtime Settings: the UI shows the rules file path, local repository path, read mode, repository URL, schemaVersion, and rulesVersion. It can write rules with a new rulesVersion and a neighboring webhook artifact to a local working copy, but it does not commit or push; secrets in the webhook artifact are replaced with XXXXX.',
    'tooltip.brand': 'Application name: cmdb2monitoring.',
    'tooltip.sessionSummary': 'Current user and authentication method.',
    'tooltip.sessionTrafficHelp': 'Opens the Help page. The nearby traffic lights remain clickable: hover them to see version or sync date, click to load or sync data.',
    'tooltip.idpLoginButton': 'Starts login through the selected external IdP.',
    'tooltip.logoutButton': 'Ends the current user session.',
    'tooltip.changePasswordOpen': 'Opens password change for the current local user.',
    'tooltip.refreshDashboard': 'Checks service availability again.',
    'tooltip.eventsMaxMessages': 'Number of latest Kafka messages shown below.',
    'tooltip.refreshEvents': 'Loads the topic list and latest messages for the selected topic.',
    'tooltip.rulesFilePath': 'For the test system: rules/cmdbuild-to-zabbix-host-create.json. When reading from git, the same path is expected inside the repository checkout.',
    'tooltip.rulesReadFromGit': 'Switches the rules copy source: off means read from the project disk, on means read from a local git working copy.',
    'tooltip.rulesRepositoryUrl': 'Repository URL with rules. The expected file inside it is rules/cmdbuild-to-zabbix-host-create.json, or the path configured in Rules file path.',
    'tooltip.rulesRepositoryPath': 'Local repository working copy where the UI can write rules and a consistent webhook artifact without commit/push.',
    'tooltip.loadMapping': 'Loads the visual map of Zabbix, rules, and CMDBuild links.',
    'tooltip.mappingMode': 'Technical conversion rule mode switch.',
    'tooltip.mappingRunValidation': 'Runs logical control for current rules against CMDBuild and Zabbix caches and shows a compact summary.',
    'tooltip.mappingEditAction': 'Switches the editor action: add, modify, or delete rules from draft JSON.',
    'tooltip.mappingUndo': 'Undoes the latest draft-rules change in the current session.',
    'tooltip.mappingRedo': 'Restores the reverted draft-rules change.',
    'tooltip.mappingSaveAs': 'Saves the current draft rules JSON with a new rulesVersion without sending it to the backend. A second file contains only webhook Body/DELETE instructions for rules added or removed in the current session.',
    'tooltip.mappingPublish': 'Validates and atomically writes the current draft JSON to the active external file, then calls converter reload. Webhook files and git are unchanged.',
    'tooltip.mappingRetryReload': 'Calls converter reload again for the already saved active rules file without writing JSON.',
    'tooltip.mappingAddRule': 'Adds a new rule or saves changes to the selected rule in draft JSON.',
    'tooltip.mappingResetForm': 'In modify mode, clears the selected rule and filters; in add mode, clears the leaf field and target.',
    'tooltip.mappingEditStringTemplate': 'String template for the created Zabbix payload/object. Empty means direct read from the selected CMDBuild leaf.',
    'tooltip.mappingStringSourceField': 'CMDBuild leaf to insert into the string. The list includes direct, reference, domain, and lookup fields for the current class.',
    'tooltip.mappingStringRegexField': 'CMDBuild leaf used by regex extraction or replacement.',
    'tooltip.mappingStringRegexPattern': 'Regex pattern. With two arguments the first group is returned; with replacement it runs regex replace.',
    'tooltip.mappingStringRegexReplacement': 'Regex replacement, for example $1. Clear it to insert first-group extraction.',
    'tooltip.mappingInsertStringField': 'Inserts Model.Source(...) for the selected field into the string template.',
    'tooltip.mappingInsertRegex': 'Inserts Model.Regex(...) using the selected field, pattern, and replacement.',
    'tooltip.mappingProfileClass': 'Class whose events will create or update a Zabbix host through this hostProfile.',
    'tooltip.mappingProfileKind': 'The main profile builds the base Zabbix host. An additional profile adds the HostProfileName suffix and is used for a separate host lifecycle.',
    'tooltip.mappingProfileName': 'hostProfile name. The system uses it for the mandatory link between template/group/tag assignment rules and the selected profile.',
    'tooltip.mappingProfileField': 'IP/DNS leaf that will be written to interfaces[].ip or interfaces[].dns for the selected profile.',
    'tooltip.mappingProfileRecognizedOnly': 'When enabled, the address leaf list shows only fields recognized as IP or DNS. When disabled, all compatible class leaf/source fields are available; the selected IP/DNS mode is applied manually.',
    'tooltip.mappingProfileMode': 'Defines whether the leaf is sent as IP with useip=1 or DNS with useip=0.',
    'tooltip.mappingProfileInterfaceProfile': 'Local Zabbix interfaces[] profile: agent, SNMP, IPMI, or JMX parameters.',
    'tooltip.mappingProfileCreate': 'Creates hostProfiles[] in draft JSON. The Zabbix host appears only after rules publication, microservice reload, and a CMDBuild event.',
    'tooltip.mappingProfileSave': 'Saves the selected hostProfile and renames exact hostProfile conditions in scoped rules.',
    'tooltip.mappingProfileDelete': 'Deletes the hostProfile from draft JSON together with rules explicitly scoped to that hostProfile.',
    'tooltip.mappingProfileReset': 'Clears the selected profile and creation form.',
    'tooltip.mappingProfileRow': 'hostProfile "{profile}". Scoped assignments: {count}.',
    'tooltip.mappingDeleteSelectAll': 'Checks all rules in delete mode.',
    'tooltip.mappingDeleteClear': 'Clears all rule checks in delete mode.',
    'tooltip.mappingDeleteSelected': 'Deletes checked rules from draft JSON after confirmation. Classes and class attribute fields remain in place.',
    'tooltip.mappingDeleteView': 'Group profile rules by CMDBuild, Zabbix or rule type.',
    'tooltip.webhooksUndo': 'Undoes the latest webhook operation selection change in the current session.',
    'tooltip.webhooksRedo': 'Restores the reverted webhook operation selection change.',
    'tooltip.webhooksAnalyze': 'Builds the CMDBuild webhook plan from current conversion rules and the loaded CMDBuild catalog.',
    'tooltip.webhooksLoadCmdb': 'Loads current CMDBuild webhooks from the managed system.',
    'tooltip.webhooksSaveAs': 'Saves the webhook JSON plan through the browser. CMDBuild, backend rules file, and git are not changed.',
    'tooltip.webhooksSyncAuthorization': 'Separately synchronizes only Authorization on owned managed webhooks. Payload, rules, and the create/update/delete plan are not changed.',
    'tooltip.webhooksDeleteSelected': 'Applies only selected CMDBuild webhook delete operations. This changes the managed system.',
    'tooltip.webhooksApplyCmdb': 'Applies selected create/update/delete operations to CMDBuild webhooks. This changes the managed system.',
    'tooltip.webhooksSelectAll': 'Selects all webhook plan operations.',
    'tooltip.webhooksClear': 'Clears all webhook plan operation selections.',
    'tooltip.auditAnalyzeModel': 'Syncs the CMDBuild catalog and builds an audit model preparation plan without changing CMDBuild.',
    'tooltip.auditApplyModel': 'Creates missing zabbix_main_hostid attributes and the ZabbixHostBinding class in CMDBuild. Administrator-only.',
    'tooltip.auditBindingParentClass': 'CMDBuild parent class under which the service ZabbixHostBinding class will be created.',
    'tooltip.auditRunQuick': 'Reads selected CMDBuild cards and Zabbix hosts, then compares binding, host, interfaces, groups, templates, maintenance, and status without writing to either system.',
    'tooltip.auditQuickClass': 'Root Class means all available classes, normally filtered to classes used by rules.',
    'tooltip.auditQuickMaxCards': 'Limits how many cards are read from each selected class in one quick audit run.',
    'tooltip.auditQuickOffset': 'Position from which cards are read in every selected CMDBuild class. The first batch starts with offset 0.',
    'tooltip.auditRunQuickNext': 'Increases offset by the current max-cards-per-class value and runs the next quick audit batch.',
    'tooltip.syncCmdbuild': 'Refreshes the CMDBuild catalog through the CMDBuild API.',
    'tooltip.loadCmdbuild': 'Loads the saved CMDBuild catalog.',
    'tooltip.loadRuntimeSettings': 'Loads runtime settings from the external file.',
    'tooltip.loadGitSettings': 'Loads conversion-rules git settings from the external UI settings file.',
    'tooltip.checkGitSettings': 'Loads the rules file from the selected source and shows schemaVersion/rulesVersion.',
    'tooltip.saveGitWorkingCopy': 'Writes current rules with a new rulesVersion and a consistent webhook artifact to the local git working copy. Commit and push are not performed.',
    'tooltip.saveGitSettings': 'Saves settings for reading rules from disk or from a git working copy.',
    'tooltip.loadAuthSettings': 'Loads authorization settings and local users.',
    'tooltip.saveRuntimeSettings': 'Saves runtime settings to the external file.',
    'tooltip.saveIdp': 'Saves authorization mode, IdP/MS AD parameters, and role-to-group mapping.',
    'tooltip.loadUsers': 'Loads local users and roles.',
    'tooltip.resetUserPassword': 'Resets the selected user password. The hash is stored in the users file.',
    'tooltip.helpPopoverClose': 'Closes the open tooltip.',
    'tooltip.field': 'Field "{label}". The value is used by the relevant interface section or saved to an external configuration file.',
    'tooltip.tableColumn': 'Table column "{label}".'
  }
};

const viewDescriptions = {
  ru: {
    dashboard: 'Показывает состояние доступности сервисов и быстрые проверки текущего окружения.',
    events: 'Показывает используемые Kafka-топики и последние сообщения выбранного топика.',
    systemAudit: 'Готовит CMDBuild model для аудита постановки на мониторинг и запускает быстрый read-only аудит расхождений CMDBuild/Zabbix.',
    profiles: 'Создает, изменяет и удаляет monitoring profiles. Профиль задает CMDBuild-класс и адресный leaf для отдельного жизненного цикла Zabbix host.',
    webhooks: 'Webhook объектов мониторинга и связанных карточек применяются в CMDBuild раздельно. Отмена в редакторе не откатывает применённые изменения.',
    cmdbuild: 'Ручной пересчёт мониторинга и диагностика кэша CMDBuild.',
    authSettings: 'Один способ входа: локальный, MS AD / LDAP или IdP. Роли определяются группами выбранного провайдера.',
    runtimeSettings: 'Содержит runtime-настройки подключений, хранилище аудита, Zabbix API key и Kafka Events.',
    gitSettings: 'Настройка микросервиса по конвертации, который использует файл конвертации, не зависит от настроек ниже, здесь управляется только копиями, размещение которых в продуктивных местах хранение лежит в области ответственности администратора системы.',
    about: 'Информация об авторстве и свободном использовании.',
    help: 'Содержит справку по разделам интерфейса, управлению правилами конвертации и настройкам.'
  },
  en: {
    dashboard: 'Shows service availability and quick checks for the current environment.',
    events: 'Shows configured Kafka topics and the latest messages from the selected topic.',
    systemAudit: 'Prepares the CMDBuild model for monitoring audit and runs read-only quick discrepancy checks between CMDBuild and Zabbix.',
    profiles: 'Creates, edits, and deletes monitoring profiles. A profile defines the CMDBuild class and address leaf for a separate Zabbix host lifecycle.',
    webhooks: 'Monitored object and related card webhooks are applied separately in CMDBuild. Undo in the editor does not reverse applied changes.',
    cmdbuild: 'Manual recalculation and CMDBuild cache diagnostics.',
    authSettings: 'One sign-in method: local, MS AD / LDAP or IdP. External roles use only the selected provider’s groups.',
    runtimeSettings: 'Contains runtime connection settings, audit storage, Zabbix API key, and Kafka Events.',
    gitSettings: 'Converter microservice settings, which use the conversion file, do not depend on the settings below; this page only manages copies, and production placement of those copies is the system administrator responsibility.',
    about: 'Authorship and free-use information.',
    help: 'Contains help for UI sections, Conversion Rules Management, and settings.'
  }
};

let authCheckVersion = 0;
let verifiedCheckId = '';
let authCheckExpiry;
let authDraftDirty = false;

let lifecycleOffset = 0;
let lifecycleLoad = 0;
const manual = createManualUi({
  api, el, t, currentRole, setActionStatus, state, ruleClassConditions,
  fieldsFor: name => mappingEditorCatalogFieldOptions(name, {}),
  renderTree: renderMappingConditionNode,
  changeTree: handleMappingConditionBuilderChange,
  clickTree: handleMappingConditionBuilderClick,
  inputTree: handleMappingConditionBuilderInput
});

const dependencies = createDependenciesUi({
  api, el, t, tf, setActionStatus, currentRole, canView,
  navigate: view => {
    if (canView(view) && canLeaveCurrentView(view)) showView(view);
  },
  loadLifecycle: async () => {
    if (!state.webhooksLoaded) await loadCmdbuildWebhooks();
  },
  webhookTarget: async () => {
    await loadRuntimeCapabilities();
    return configuredCmdbuildWebhookTargetUrl();
  }
});

initializeLanguage();
applyLanguage();

await initialize();

async function initialize() {
  bindNavigation();
  bindForms();
  bindHelp();
  applyViewDescriptions();
  applyHelpText();
  const status = await api('/api/auth/status');
  renderAuth(status);
  if (status.authenticated) {
    await loadDashboard();
    if (canUseRules()) {
      await loadRuntimeCapabilities();
      await loadRules();
      await loadSessionCaches();
    }
    if (currentRole() === 'admin') {
      await loadRuntimeSettings();
    }
  }
}

function bindNavigation() {
  $$('.nav-item[data-view]').forEach(button => {
    button.addEventListener('click', async () => {
      if (!canView(button.dataset.view)) {
        return;
      }

      if (!canLeaveCurrentView(button.dataset.view)) {
        return;
      }

      showView(button.dataset.view);
      if (button.dataset.view === 'webhooks') {
        await dependencies.loadLifecycleTab();
      }
      if (['profiles', 'mapping'].includes(button.dataset.view) && !state.mappingLoaded) {
        await requestMappingLoad(button.dataset.view);
      }
      if (button.dataset.view === 'eventRoutes') {
        await runRulesAction('#eventRoutesReload', loadEventRoutes, '#eventRoutesStatus');
      }
      if (button.dataset.view === 'general') {
        await runRulesAction('#generalReload', loadGeneralRules, '#generalStatus');
      }
      if (button.dataset.view === 'ruleControl') {
        void loadLifecycleRequests(0);
        $('#controlSource').value = 'saved';
        $('#controlSource option[value="draft"]').disabled = !state.mappingLoaded || !state.mappingDraftRules;
        resetRuleControl();
      }
      if (button.dataset.view === 'runtimeSettings' && !state.runtimeSettingsDirty) {
        await loadRuntimeSettings();
      }
      if (button.dataset.view === 'gitSettings' && !state.gitSettingsDirty) {
        await loadGitSettings();
      }
      if (button.dataset.view === 'authSettings') {
        if (authDraftDirty) updateAuthSaveGate();
        else await loadAuthSettings();
      }
    });
  });
  $('#sessionTrafficHelp')?.addEventListener('click', () => {
    if (!state.authenticated || !canView('help') || !canLeaveCurrentView('help')) {
      return;
    }
    showView('help');
  });

  window.addEventListener('beforeunload', event => {
    if (!unsavedSections().length) {
      return;
    }
    event.preventDefault();
    event.returnValue = '';
  });
}

function bindAction(selector, action, options = {}) {
  const button = $(selector);
  if (!button) {
    return;
  }

  button.addEventListener('click', event => {
    event.preventDefault();
    runUiAction(button, () => action(event), options);
  });
}

async function runUiAction(button, action, options = {}) {
  const label = actionButtonLabel(button);
  const statusNode = actionStatusNode(button, options.statusSelector);
  const originalText = button.textContent;
  const originalDisabled = button.disabled;
  const i18nKey = button.dataset.i18n;

  button.disabled = true;
  button.classList.add('is-busy');
  button.setAttribute('aria-busy', 'true');
  button.textContent = t('common.running');
  setActionStatus(statusNode, tf('action.status.running', { label }), 'running');
  let failed = false;
  let cancelled = false;

  try {
    const result = await action();
    if (isActionCancelled(result)) {
      cancelled = true;
      setActionStatus(statusNode, tf('action.status.cancelled', { label }), 'warning');
      return result;
    }

    if (options.success !== false) {
      setActionStatus(statusNode, actionSuccessMessage(label, result, options), 'success');
    }
    return result;
  } catch (error) {
    failed = true;
    const message = tf('action.status.failed', { label, message: error.message ?? String(error) });
    setActionStatus(statusNode, message, 'error');
    toast(message);
    return null;
  } finally {
    button.classList.remove('is-busy');
    button.removeAttribute('aria-busy');
    if (button.id === 'saveIdp') {
      updateAuthSaveGate();
    } else if (options.restoreDisabled !== false || failed || cancelled) {
      button.disabled = originalDisabled;
    }
    button.textContent = i18nKey ? t(i18nKey) : originalText;
  }
}

function actionButtonLabel(button) {
  const i18nKey = button.dataset.i18n;
  return (i18nKey ? t(i18nKey) : button.textContent).trim();
}

function actionSuccessMessage(label, result, options) {
  if (typeof options.successMessage === 'function') {
    return options.successMessage(result, label);
  }
  if (typeof options.successMessage === 'string') {
    return options.successMessage;
  }
  if (options.successKey) {
    return tf(options.successKey, { label });
  }
  return tf('action.status.done', { label });
}

function isActionCancelled(result) {
  return result === false || result?.cancelled === true;
}

function actionStatusNode(button, explicitSelector = '') {
  if (explicitSelector) {
    return $(explicitSelector);
  }

  const viewId = button.closest('.view')?.id ?? '';
  const selectors = {
    dashboard: '#dashboardActionStatus',
    events: '#eventsActionStatus',
    systemAudit: '#auditModelStatus',
    mapping: '#mappingActionStatus',
    webhooks: '#webhooksStatus',
    cmdbuild: '#cmdbuildActionStatus',
    runtimeSettings: '#runtimeSettingsStatus',
    gitSettings: '#gitSettingsStatus',
    authSettings: '#authSettingsStatus'
  };
  return selectors[viewId] ? $(selectors[viewId]) : null;
}

function setActionStatus(node, message, level = 'info') {
  if (!node) {
    if (level === 'error' || level === 'success') {
      toast(message);
    }
    return;
  }

  node.textContent = message;
  node.classList.toggle('is-running', level === 'running');
  node.classList.toggle('is-warning', level === 'warning');
  node.classList.toggle('is-error', level === 'error');
  node.classList.toggle('is-success', level === 'success');
}

function showView(viewId) {
  const targetView = canView(viewId) ? viewId : defaultViewForRole();
  $$('.nav-item[data-view]').forEach(item => item.classList.toggle('active', item.dataset.view === targetView));
  $$('.view').forEach(view => view.classList.toggle('active', view.id === targetView));
  updateViewDescription(targetView);
  dependencies.onView(targetView);
  manual.onView(targetView);
  syncQueueMonitorPolling();
}

function canLeaveCurrentView(nextView) {
  const activeView = $('.view.active')?.id ?? '';
  const guards = {
    runtimeSettings: {
      dirty: state.runtimeSettingsDirty || dependencies.dirty(),
      confirmKey: 'settings.runtimeUnsavedConfirm',
      status: () => setRuntimeSettingsStatus('settings.runtimeStatusDirty', 'warning'),
      toastKey: 'settings.runtimeStatusDirty'
    },
    gitSettings: {
      dirty: state.gitSettingsDirty,
      confirmKey: 'settings.runtimeUnsavedConfirm',
      status: () => setGitSettingsStatus('gitSettings.dirty', 'warning'),
      toastKey: 'gitSettings.dirty'
    }
  };
  const guard = guards[activeView];
  if (!guard || nextView === activeView || !guard.dirty) {
    return true;
  }

  if (window.confirm(t(guard.confirmKey))) {
    return true;
  }

  guard.status();
  toast(t(guard.toastKey));
  return false;
}

function applyRoleAccess() {
  $$('.nav-item[data-view]').forEach(button => {
    button.classList.toggle('hidden', state.authenticated && !canView(button.dataset.view));
  });
  $$('.nav-section').forEach(section => {
    const items = $$('.nav-item[data-view]', section);
    if (items.length === 0) {
      return;
    }
    section.classList.toggle('hidden', state.authenticated && items.every(item => item.classList.contains('hidden')));
  });

  const activeView = $('.view.active')?.id ?? 'dashboard';
  if (state.authenticated && !canView(activeView)) {
    showView(defaultViewForRole());
  }
}

function currentRole() {
  return state.user?.role ?? state.user?.roles?.[0] ?? 'viewer';
}

function canView(viewId) {
  return (roleViews[currentRole()] ?? roleViews.viewer).includes(viewId);
}

function defaultViewForRole() {
  return (roleViews[currentRole()] ?? roleViews.viewer)[0] ?? 'dashboard';
}

function canUseRules() {
  return ['editor', 'admin'].includes(currentRole());
}

function currentAuthMode() {
  const provider = currentIdpProvider();
  if (!state.auth?.useIdp && !state.idp?.enabled) {
    return 'local';
  }

  return provider === 'ldap' ? 'msad' : 'idp';
}

function currentIdpProvider() {
  return normalizeIdpProvider(state.idp?.provider ?? state.auth?.provider ?? 'saml2');
}

function normalizeIdpProvider(value) {
  const provider = String(value ?? 'saml2').trim().toLowerCase();
  if (['oauth2', 'oauth', 'oidc', 'openidconnect'].includes(provider)) {
    return 'oauth2';
  }
  if (['ldap', 'ldaps', 'msad', 'ad', 'active-directory', 'activedirectory'].includes(provider)) {
    return 'ldap';
  }
  return 'saml2';
}

function normalizeAuditStorageProvider(value) {
  const provider = String(value ?? 'sqlite').trim().toLowerCase();
  if (['postgres', 'postgresql', 'pgsql'].includes(provider)) {
    return 'postgresql';
  }

  return 'sqlite';
}

function isRedirectIdp() {
  return currentAuthMode() === 'idp' && ['saml2', 'oauth2'].includes(currentIdpProvider());
}

function idpLoginRoute() {
  return currentIdpProvider() === 'oauth2' ? '/auth/oauth2/login' : '/auth/saml2/login';
}

function applyViewDescriptions() {
  for (const view of $$('.view')) {
    ensureViewDescription(view);
  }
  updateViewDescription($('.view.active')?.id ?? 'dashboard');
}

function ensureViewDescription(view) {
  const header = view.querySelector('.view-header');
  const title = header?.querySelector('h1');
  if (!header || !title) {
    return null;
  }

  let titleBlock = header.querySelector('.view-title-block');
  if (!titleBlock) {
    titleBlock = el('div', 'view-title-block', '');
    header.insertBefore(titleBlock, title);
    titleBlock.append(title);
  }

  let description = titleBlock.querySelector('.view-description');
  if (!description) {
    description = el('p', 'view-description', '');
    titleBlock.append(description);
  }

  description.textContent = viewDescription(view.id);
  return description;
}

function updateViewDescription(viewId) {
  const view = document.getElementById(viewId);
  if (!view) {
    return;
  }
  ensureViewDescription(view);
}

function initializeLanguage() {
  state.language = normalizeLanguage(readCookie(languageCookieName));
  document.documentElement.lang = state.language;
  const selector = $('#interfaceLanguage');
  if (selector) {
    selector.value = state.language;
  }
}

function setLanguage(value) {
  state.language = normalizeLanguage(value);
  writeCookie(languageCookieName, state.language, 365);
  hideHelp();
  applyLanguage();
}

function applyLanguage() {
  document.documentElement.lang = state.language;
  manual.language();
  const selector = $('#interfaceLanguage');
  if (selector && selector.value !== state.language) {
    selector.value = state.language;
  }

  $$('[data-i18n]').forEach(node => {
    node.textContent = t(node.dataset.i18n);
  });
  $$('[data-i18n-placeholder]').forEach(node => {
    node.placeholder = t(node.dataset.i18nPlaceholder);
  });
  $$('[data-i18n-aria]').forEach(node => node.setAttribute('aria-label', t(node.dataset.i18nAria)));
  dependencies.localize();
  $$('[data-help-key]').forEach(node => {
    setHelp(node, t(node.dataset.helpKey));
  });
  $$('.view').forEach(ensureViewDescription);
  updateSessionSummary();
  renderSessionTraffic();
  updateLocalizedDynamicUi();
  renderRuntimeSettingsStatus();
  applyHelpText();
}

function t(key) {
  return translations[state.language]?.[key] ?? translations.ru[key] ?? key;
}

function tf(key, values = {}) {
  return Object.entries(values).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, value ?? ''),
    t(key));
}

function updateLocalizedDynamicUi() {
  updateMappingEditorControls();
  updateGitRulesUiState();
  renderGitSettingsStatus();
  renderRulesSourceStatuses();
  if (state.cmdbuildCatalog) {
    renderCmdbuildCatalogSummary(state.cmdbuildCatalog);
  }
  if (state.mappingLoaded && state.mappingMode === 'edit') {
    refreshMappingEditorLocalizedControls();
    renderMappingRuleTree();
    setMappingEditorStatusForDraft(mappingEditorActionStatus());
  }
  if (state.webhooksLoaded) {
    renderWebhooks();
  }
  if (state.queueMonitor) {
    renderQueueMonitor(state.queueMonitor);
  }
  renderAuditModel();
}

function viewDescription(viewId) {
  return viewDescriptions[state.language]?.[viewId]
    ?? viewDescriptions.ru[viewId]
    ?? '';
}

function normalizeLanguage(value) {
  return ['ru', 'en'].includes(value) ? value : 'ru';
}

function readCookie(name) {
  const prefix = `${encodeURIComponent(name)}=`;
  return document.cookie
    .split(';')
    .map(item => item.trim())
    .find(item => item.startsWith(prefix))
    ?.slice(prefix.length) ?? '';
}

function writeCookie(name, value, maxAgeDays) {
  const maxAge = Math.max(1, Number(maxAgeDays) || 365) * 24 * 60 * 60;
  document.cookie = `${encodeURIComponent(name)}=${encodeURIComponent(value)}; Max-Age=${maxAge}; Path=/; SameSite=Lax`;
}

function updateSessionSummary() {
  const summary = $('#sessionSummary');
  if (!summary) {
    return;
  }

  summary.textContent = state.authenticated
    ? `${state.user?.identity?.displayName ?? state.user?.identity?.login ?? 'user'} | ${state.user?.roleLabel ?? currentRole()} | ${state.user?.authMethod ?? 'local'}`
    : t('session.notAuthenticated');

  $('#changePasswordOpen')?.classList.toggle('hidden', !state.authenticated || state.user?.authMethod !== 'local');
  renderSessionTraffic();
}

function setSessionIndicator(key, status, textKey, detail = '') {
  if (!state.sessionIndicators[key]) {
    return;
  }

  state.sessionIndicators[key] = { status, textKey, detail };
  renderSessionTraffic();
}

function renderSessionTraffic() {
  const container = $('#sessionTraffic');
  if (!container) {
    return;
  }

  if (!state.authenticated) {
    container.replaceChildren();
    return;
  }

  const items = sessionIndicatorDefinitions.map(definition => {
    const indicator = state.sessionIndicators[definition.key] ?? {};
    const label = t(definition.labelKey);
    const text = t(indicator.textKey ?? 'sessionTraffic.notLoaded');
    const detail = indicator.detail || sessionIndicatorDetail(definition.key);
    const actionText = sessionIndicatorActionType(definition.key) === 'sync'
      ? t('sessionTraffic.clickSync')
      : t('sessionTraffic.clickLoad');
    const helpText = [label, text, detail, actionText].filter(Boolean).join('. ');
    const node = document.createElement('button');
    node.type = 'button';
    node.className = `session-light session-light-${indicator.status ?? 'idle'}`;
    node.dataset.sessionIndicator = definition.key;
    node.textContent = `${label}: ${text}`;
    node.setAttribute('aria-label', helpText);
    setHelp(node, helpText);
    return node;
  });
  container.replaceChildren(...items);
}

function sessionIndicatorDetail(key) {
  if (key === 'zabbixCatalog') {
    return state.zabbixCatalog?.syncedAt ?? '';
  }
  if (key === 'cmdbuildCatalog') {
    return state.cmdbuildCatalog?.syncedAt ?? '';
  }
  if (key === 'zabbixMetadata') {
    return state.zabbixMetadata?.syncedAt ?? '';
  }
  if (key === 'gitRules') {
    return state.currentRules ? rulesVersionLabel(state.currentRules) : '';
  }
  if (key === 'webhooks' && state.webhooksLoaded) {
    return tf('sessionTraffic.webhookCount', { count: state.webhooksCurrent.length });
  }
  return '';
}

function sessionIndicatorActionType(key) {
  return ['zabbixCatalog', 'cmdbuildCatalog', 'zabbixMetadata'].includes(key) ? 'sync' : 'load';
}

function sessionIndicatorAction(key) {
  const actions = {
    webhooks: loadCmdbuildWebhooks,
    zabbixCatalog: syncZabbix,
    cmdbuildCatalog: syncCmdbuild,
    gitRules: loadRules,
    zabbixMetadata: syncZabbixMetadata
  };
  return actions[key] ?? null;
}

async function runSessionIndicatorAction(button) {
  const key = button.dataset.sessionIndicator;
  const action = sessionIndicatorAction(key);
  if (!action || button.disabled) {
    return;
  }

  button.disabled = true;
  button.classList.add('is-busy');
  try {
    await action();
  } catch (error) {
    setSessionIndicator(key, 'error', 'sessionTraffic.error', error.message ?? String(error));
    toast(error.message ?? String(error));
  } finally {
    button.disabled = false;
    button.classList.remove('is-busy');
  }
}

function bindForms() {
  $('#interfaceLanguage')?.addEventListener('change', event => {
    setLanguage(event.target.value);
  });

  $('#loginForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (isRedirectIdp()) {
      location.href = idpLoginRoute();
      return;
    }

    $('#loginError').textContent = '';
    const form = new FormData(event.currentTarget);
    try {
      const result = await api('/api/auth/login', {
        method: 'POST',
        body: {
          username: form.get('username'),
          password: form.get('password')
        }
      });
      renderAuth({ authenticated: true, user: result.user, csrfToken: result.csrfToken });
      await loadDashboard();
      if (canUseRules()) {
        await loadRuntimeCapabilities();
        await loadRules();
        await loadSessionCaches();
      }
    } catch (error) {
      $('#loginError').textContent = error.message;
    }
  });

  $('#idpLoginButton').addEventListener('click', () => {
    location.href = idpLoginRoute();
  });

  $('#logoutButton').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST', body: {} });
    location.reload();
  });
  $('#sessionTraffic')?.addEventListener('click', event => {
    const button = event.target.closest('[data-session-indicator]');
    if (button) {
      runSessionIndicatorAction(button);
    }
  });

  bindAction('#refreshDashboard', loadDashboard);
  bindAction('#refreshEvents', loadEvents);
  $('#eventsTopic').addEventListener('change', loadEvents);
  $('#loadMapping').addEventListener('click', () => requestMappingLoad('mapping'));
  $('#loadProfiles').addEventListener('click', () => requestMappingLoad('profiles'));
  $('#mappingMode').addEventListener('change', updateMappingMode);
  $('#mappingEditAction').addEventListener('change', updateMappingEditorAction);
  $('#mappingModifyRule')?.addEventListener('change', () => {
    if ($('#mappingModifyRule').value) {
      loadSelectedMappingRuleIntoEditor();
      refreshMappingEditorDependentControls();
      return;
    }

    clearMappingEditorRuleForm();
    populateMappingModifyFilterControls({ autoSelect: false });
    setMappingEditorStatus(t('mapping.status.noModifyRule'));
  });
  $('#mappingUndo').addEventListener('click', undoMappingEdit);
  $('#mappingRedo').addEventListener('click', redoMappingEdit);
  $('#lifecycleRefresh').addEventListener('click', () => loadLifecycleRequests(0));
  $('#lifecyclePrev').addEventListener('click', () => loadLifecycleRequests(lifecycleOffset - 50));
  $('#lifecycleNext').addEventListener('click', () => loadLifecycleRequests(lifecycleOffset + 50));
  $('#eventRoutesPublish').addEventListener('click', () => runRulesAction('#eventRoutesPublish', () => publishSharedRules('#eventRoutesStatus'), '#eventRoutesStatus'));
  $('#eventRoutesReload').addEventListener('click', () => runRulesAction('#eventRoutesReload', () => loadEventRoutes({ reload: true }), '#eventRoutesStatus', true));
  bindAction('#mappingSaveAs', saveMappingDraftAsFile, { statusSelector: '#mappingActionStatus' });
  $('#mappingPublish').addEventListener('click', () => runRulesAction('#mappingPublish', publishMappingDraft, '#mappingActionStatus'));
  $('#mappingRetryReload').addEventListener('click', () => runRulesAction('#mappingRetryReload', retryMappingRulesReload, '#mappingActionStatus'));
  $('#mappingEditTargetType').addEventListener('change', handleMappingEditorStructureChange);
  $('#mappingRuleProfile')?.addEventListener('change', handleMappingRuleProfileChange);
  $('#mappingEditClass').addEventListener('change', handleMappingEditorClassChange);
  $('#mappingEditField').addEventListener('change', handleMappingEditorFieldChange);
  $('#mappingEditZabbixObject').addEventListener('change', handleMappingEditorTargetChange);
  $('#mappingConditionBuilder')?.addEventListener('click', handleMappingConditionBuilderClick);
  $('#mappingConditionBuilder')?.addEventListener('change', handleMappingConditionBuilderChange);
  $('#mappingConditionBuilder')?.addEventListener('input', handleMappingConditionBuilderInput);
  $('#mappingResetCondition')?.addEventListener('click', resetMappingCondition);
  $('#mappingEditPriority').addEventListener('input', handleMappingEditorLeafChange);
  $('#mappingEditRuleName').addEventListener('input', handleMappingEditorLeafChange);
  $('#mappingEditStringTemplate')?.addEventListener('input', handleMappingEditorLeafChange);
  $('#mappingStringSourceField')?.addEventListener('change', updateMappingEditorFormState);
  $('#mappingStringRegexField')?.addEventListener('change', updateMappingEditorFormState);
  $('#mappingStringRegexPattern')?.addEventListener('input', updateMappingEditorFormState);
  $('#mappingStringRegexReplacement')?.addEventListener('input', updateMappingEditorFormState);
  $('#mappingInsertStringField')?.addEventListener('click', insertMappingStringFieldTemplate);
  $('#mappingInsertRegex')?.addEventListener('click', insertMappingRegexTemplate);
  $('#mappingProfileClass')?.addEventListener('change', handleMappingProfileClassChange);
  $('#mappingProfileKind')?.addEventListener('change', handleMappingProfileKindChange);
  $('#mappingProfileName')?.addEventListener('input', updateMappingProfilesPanel);
  $('#mappingProfileField')?.addEventListener('change', handleMappingProfileFieldChange);
  $('#mappingProfileRecognizedOnly')?.addEventListener('change', handleMappingProfileRecognizedOnlyChange);
  $('#mappingProfileMode')?.addEventListener('change', () => {
    $('#mappingProfileMode').dataset.userTouched = '1';
    updateMappingProfilesPanel();
  });
  $('#mappingProfileInterfaceProfile')?.addEventListener('change', updateMappingProfilesPanel);
  for (const id of ['mappingHostNamingEnabled', 'mappingHostNamingSame', 'mappingHostNamingHost', 'mappingHostNamingVisible']) {
    $(`#${id}`).addEventListener('input', updateMappingProfileControls);
  }
  for (const button of $$('.session-help-button[aria-controls]')) {
    button.addEventListener('click', () => {
      hideHelp();
      const guide = document.getElementById(button.getAttribute('aria-controls'));
      guide.showModal();
      guide.scrollTop = 0;
    });
  }
  for (const id of ['mappingHostNamingHost', 'mappingHostNamingVisible']) {
    bindAttributeEditor($(`#${id}`), () => mappingHostNamingAttributes(selectedMappingProfileClassName()));
  }
  $('#generalReload').addEventListener('click', () => runRulesAction('#generalReload', () => loadGeneralRules(true), '#generalStatus', true));
  $('#generalPublish').addEventListener('click', () => runRulesAction('#generalPublish', () => publishSharedRules('#generalStatus'), '#generalStatus'));
  $('#generalStrategies').addEventListener('change', changeGeneralStrategy);
  $('#profileStrategies').addEventListener('change', updateProfileStrategyCount);
  $('#mappingRenameHosts').addEventListener('change', event => {
    if (!canUseRules() || !state.mappingLoaded || !state.mappingDraftRules) return;
    const rules = cloneJson(state.mappingDraftRules);
    if (event.target.checked && !Object.hasOwn(state.currentRules.content, 'renameExistingHosts')) delete rules.renameExistingHosts;
    else rules.renameExistingHosts = event.target.checked;
    pushMappingHistory(rules);
    rerenderMappingDraft();
    showGeneralStatus();
  });
  $('#mappingProfileCreate')?.addEventListener('click', createMappingHostProfile);
  $('#mappingProfileSave')?.addEventListener('click', saveMappingHostProfile);
  $('#mappingProfileDelete')?.addEventListener('click', deleteMappingHostProfile);
  $('#mappingProfileReset')?.addEventListener('click', resetMappingProfileForm);
  $('#mappingProfilesList')?.addEventListener('click', handleMappingProfileListClick);
  $('#mappingResetForm').addEventListener('click', resetMappingEditorForm);
  $('#mappingAddRule').addEventListener('click', applyMappingEditorRule);
  $('#mappingDeleteView')?.addEventListener('change', () => {
    state.mappingDeleteView = $('#mappingDeleteView').value;
    renderMappingRuleTree();
  });
  $('#mappingDeleteSelectAll').addEventListener('click', () => setMappingDeleteSelection(true));
  $('#mappingDeleteClear').addEventListener('click', () => setMappingDeleteSelection(false));
  $('#mappingDeleteSelected').addEventListener('click', deleteSelectedMappingRules);
  $('#mappingDeleteRules').addEventListener('change', event => {
    if (event.target.matches('.mapping-delete-checkbox')) {
      updateMappingDeleteControls();
    } else if (event.target.matches('.mapping-delete-group-checkbox')) {
      setMappingDeleteGroupSelection(event.target);
    }
  });
  $('#controlSource').addEventListener('change', resetRuleControl);
  bindAction('#mappingRunValidation', runMappingValidation, { statusSelector: '#mappingValidationStatus', success: false });
  $('#webhooksUndo')?.addEventListener('click', undoWebhooksEdit);
  $('#webhooksRedo')?.addEventListener('click', redoWebhooksEdit);
  bindAction('#webhooksAnalyze', analyzeCmdbuildWebhooks);
  bindAction('#webhooksLoadCmdb', loadCmdbuildWebhooks);
  bindAction('#webhooksSaveAs', saveWebhooksAsFile);
  bindAction('#webhooksSyncAuthorization', syncCmdbuildWebhookAuthorization, { restoreDisabled: false });
  bindAction('#webhooksDeleteSelected', deleteSelectedCmdbuildWebhooks, { restoreDisabled: false });
  bindAction('#webhooksApplyCmdb', applyCmdbuildWebhooks, { restoreDisabled: false });
  bindAction('#auditAnalyzeModel', analyzeAuditModel, { success: false });
  bindAction('#auditApplyModel', applyAuditModel, { restoreDisabled: false, success: false });
  bindAction('#auditRunQuick', runQuickAudit, { statusSelector: '#auditQuickStatus', success: false });
  bindAction('#auditRunQuickNext', runNextQuickAuditBatch, { statusSelector: '#auditQuickStatus', success: false });
  $('#auditBindingParentClass')?.addEventListener('change', () => renderAuditModel());
  ['#auditQuickClass', '#auditQuickIncludeDescendants', '#auditQuickOnlyRulesClasses'].forEach(selector => {
    $(selector)?.addEventListener('change', () => setAuditQuickOffset(0));
  });
  $('#webhooksSelectAll')?.addEventListener('click', () => setWebhookOperationsSelection(true));
  $('#webhooksClear')?.addEventListener('click', () => setWebhookOperationsSelection(false));
  bindAction('#syncCmdbuild', syncCmdbuild);
  bindAction('#loadCmdbuild', loadCmdbuild);
  manual.bind();
  bindAction('#loadRuntimeSettings', loadRuntimeSettingsFromButton, { success: false });
  bindAction('#loadAuthSettings', loadAuthSettings);
  bindAction('#saveRuntimeSettings', saveRuntimeSettings, { success: false });
  bindAction('#checkGitSettings', checkGitSettingsFromButton, { success: false });
  bindAction('#saveGitWorkingCopy', saveGitWorkingCopy, { success: false });
  bindAction('#saveGitSettings', saveGitSettings, { success: false });
  bindAction('#saveIdp', saveIdp, { restoreDisabled: false });
  bindAction('#testIdp', testIdp);
  $('#idpForm')?.addEventListener('input', () => {
    authDraftDirty = true;
    resetAuthCheck();
  });
  $('#idpForm')?.addEventListener('submit', event => event.preventDefault());
  $('#idpForm')?.addEventListener('change', event => {
    authDraftDirty = true;
    resetAuthCheck();
    if (event.target.matches('select')) {
      updateIdpUiState();
    }
  });
  $('#runtimeSettingsForm')?.addEventListener('change', handleRuntimeSettingsChange);
  $('#runtimeSettingsForm')?.addEventListener('input', handleRuntimeSettingsInput);
  $('#gitSettingsForm')?.addEventListener('change', handleGitSettingsChange);
  $('#gitSettingsForm')?.addEventListener('input', handleGitSettingsInput);
  $('#changePasswordOpen')?.addEventListener('click', openPasswordDialog);
  $('#passwordCancel')?.addEventListener('click', closePasswordDialog);
  $('#passwordForm')?.addEventListener('submit', changeOwnPassword);
  $('#credentialsCancel')?.addEventListener('click', cancelCredentialPrompt);
  $('#credentialsForm')?.addEventListener('submit', submitSessionCredentials);
  $('#webhookEditApply')?.addEventListener('click', applyWebhookEditDialog);
  $('#webhookEditCancel')?.addEventListener('click', closeWebhookEditDialog);
  bindAction('#loadUsers', loadUsers);
  bindAction('#resetUserPassword', resetUserPassword);
  $('#webhooks')?.addEventListener('change', event => {
    if (event.target.matches('.webhook-operation-checkbox')) {
      updateWebhookOperationSelection(event.target);
    }
  });
  $('#webhooks')?.addEventListener('click', event => {
    const detailCell = event.target.closest('[data-webhook-detail-kind]');
    if (detailCell) {
      toggleWebhookDetails(detailCell.dataset.webhookDetailKind, Number(detailCell.dataset.webhookIndex));
      return;
    }

    const expandButton = event.target.closest('[data-webhook-expand-kind]');
    if (expandButton) {
      toggleWebhookPayload(expandButton.dataset.webhookExpandKind, Number(expandButton.dataset.webhookIndex));
      return;
    }

    const editButton = event.target.closest('[data-webhook-edit-kind]');
    if (editButton) {
      openWebhookEditDialog(editButton.dataset.webhookEditKind, Number(editButton.dataset.webhookIndex));
      return;
    }

    const row = event.target.closest('[data-webhook-operation-index]');
    if (row) {
      renderWebhookOperationDetails(Number(row.dataset.webhookOperationIndex));
      return;
    }

    const currentRow = event.target.closest('[data-current-webhook-index]');
    if (currentRow) {
      renderCurrentWebhookDetails(Number(currentRow.dataset.currentWebhookIndex));
    }
  });
  $$('[data-validation-select]').forEach(button => {
    button.addEventListener('click', () => setValidationColumnSelection(button.dataset.validationSelect, true));
  });
  $$('[data-validation-clear]').forEach(button => {
    button.addEventListener('click', () => setValidationColumnSelection(button.dataset.validationClear, false));
  });
  $('#helpPopoverClose').addEventListener('click', hideHelp);
}

function renderAuth(status) {
  state.auth = status.auth ?? {};
  state.idp = status.idp ?? null;
  state.csrfToken = status.csrfToken ?? state.csrfToken ?? '';
  $('#applicationVersion').textContent = String(status.applicationVersion ?? $('#applicationVersion').textContent ?? '0.0.0.0');
  if (status.runtime) {
    state.runtimeSettings = mergeRuntimeSettings(state.runtimeSettings, status.runtime);
  }
  state.authenticated = Boolean(status.authenticated);
  state.user = status.user ?? null;
  $('#loginView').classList.toggle('hidden', status.authenticated);
  $('#appView').classList.toggle('hidden', !status.authenticated);
  $('#idpLoginBlock').classList.toggle('hidden', !isRedirectIdp() || status.authenticated);
  $('#localCredentials').classList.toggle('hidden', isRedirectIdp());
  $('#localLoginActions').classList.toggle('hidden', isRedirectIdp());
  updateSessionSummary();
  applyRoleAccess();
  if (status.authenticated) {
    if (status.idp) {
      fillIdpForm(status.idp);
    }
    updateIdpUiState();
  }
  if (status.authenticated && status.user?.passwordChangeRequired) {
    openPasswordDialog();
  }
  syncQueueMonitorPolling();
}

async function loadDashboard() {
  void dependencies.refresh();
  const [health] = await Promise.all([
    api('/api/services/health'),
    loadQueueMonitor({ allowStaleOnError: true })
  ]);
  const grid = $('#healthGrid');
  clear(grid);
  for (const item of health.items) {
    const rulesApplied = !item.rulesStatusSupported
      || item.rulesVerification?.ok === true
      || (!item.rulesVerification && rulesArtifactsMatch(item.rulesStatus, health.managementRules));
    const displayOk = item.ok && rulesApplied;
    const node = document.createElement('div');
    node.className = 'metric';
    node.append(
      el('div', 'metric-title', item.name),
      el('div', `metric-value ${displayOk ? 'status-ok' : 'status-bad'}`, displayOk ? 'OK' : 'FAIL'),
      el('div', 'metric-detail', `${item.statusCode ?? '-'} | ${item.latencyMs} ms | ${item.url}`)
    );
    if (item.rulesStatusSupported) {
      const actions = el('div', 'metric-actions rules-actions', '');
      if (item.rulesReloadSupported && canUseRules()) {
        const reloadButton = el('button', 'secondary', t('dashboard.reloadRules'));
        reloadButton.type = 'button';
        reloadButton.addEventListener('click', () => reloadConversionRules(item.name, reloadButton));
        actions.append(reloadButton);
      }
      actions.append(renderDashboardRulesVersions(item.rulesStatus, health.managementRules, item.rulesVerification));
      node.append(actions);
    }
    setHelp(node, tf('dashboard.serviceHelp', { name: item.name }));
    grid.append(node);
  }
  return health;
}

async function loadQueueMonitor(options = {}) {
  if (state.queueMonitorLoading) {
    return state.queueMonitor;
  }

  state.queueMonitorLoading = true;
  try {
    const result = await api('/api/queue/status');
    state.queueMonitor = result;
    renderQueueMonitor(result);
    syncQueueMonitorPolling(result.refreshIntervalMs);
    return result;
  } catch (error) {
    if (!options.allowStaleOnError || !state.queueMonitor) {
      renderQueueMonitorError(error);
    }
    return state.queueMonitor;
  } finally {
    state.queueMonitorLoading = false;
  }
}

function renderQueueMonitor(status) {
  const container = $('#queueMonitor');
  if (!container) {
    return;
  }

  if (!status?.enabled) {
    container.className = 'queue-monitor queue-monitor-muted';
    container.replaceChildren(
      el('div', 'queue-monitor-title', t('dashboard.queueTitle')),
      el('div', 'queue-monitor-empty', t('dashboard.queueDisabled'))
    );
    return;
  }

  const items = status.items ?? [];
  if (items.length === 0) {
    container.className = 'queue-monitor queue-monitor-muted';
    container.replaceChildren(
      el('div', 'queue-monitor-title', t('dashboard.queueTitle')),
      el('div', 'queue-monitor-empty', t('dashboard.queueEmpty'))
    );
    return;
  }

  container.className = 'queue-monitor';
  const title = el('div', 'queue-monitor-title', t('dashboard.queueTitle'));
  const updated = el('div', 'queue-monitor-updated', tf('dashboard.queueUpdated', {
    time: formatShortDateTime(status.collectedAt)
  }));
  const header = el('div', 'queue-monitor-header', '');
  header.append(title, updated);

  const cards = el('div', 'queue-monitor-grid', '');
  cards.append(...items.map(renderQueueMonitorItem));
  container.replaceChildren(header, cards);
}

function renderQueueMonitorItem(item) {
  const status = item.status ?? 'unknown';
  const lag = Number.isFinite(item.lag) ? item.lag : null;
  const critical = Math.max(1, Number(item.criticalThreshold) || 1);
  const fillPercent = lag === null ? 0 : Math.max(2, Math.min(100, (lag / critical) * 100));
  const card = el('div', `queue-card queue-card-${status}`, '');
  const fill = el('div', 'queue-thermometer-fill', '');
  fill.style.width = `${fillPercent}%`;

  const gauge = el('div', 'queue-thermometer', '');
  gauge.append(fill);
  const value = el('div', 'queue-card-value', lag === null ? '-' : formatInteger(lag));
  const unit = el('div', 'queue-card-unit', t('dashboard.queueLag'));
  const statusLabel = el('div', `queue-card-status status-${queueStatusClass(status)}`, queueStatusText(status));
  const main = el('div', 'queue-card-main', '');
  main.append(value, unit, statusLabel);

  const meta = el('div', 'queue-card-meta', '');
  meta.append(
    el('div', '', `${item.name ?? '-'}`),
    el('div', '', `${t('dashboard.queueTopic')}: ${item.topic ?? '-'}`),
    el('div', '', tf('dashboard.queueOffsets', {
      processed: formatNullableInteger(item.processedNextOffset),
      high: formatNullableInteger(item.highOffset)
    }))
  );
  if (item.lastProcessedAt) {
    meta.append(el('div', '', tf('dashboard.queueLastProcessed', { time: formatShortDateTime(item.lastProcessedAt) })));
  }
  if (item.lastOperation) {
    meta.append(el('div', '', tf('dashboard.queueLastOperation', { operation: item.lastOperation })));
  }
  const trend = queueTrendText(item);
  if (trend) {
    meta.append(el('div', 'queue-card-trend', trend));
  }
  if (item.stateError) {
    meta.append(el('div', 'queue-card-error', item.stateError));
  }

  card.append(main, gauge, meta);
  setHelp(card, item.mode === 'TopicDepth' ? t('dashboard.queueHelpDepth') : t('dashboard.queueHelp'));
  return card;
}

function renderQueueMonitorError(error) {
  const container = $('#queueMonitor');
  if (!container) {
    return;
  }

  container.className = 'queue-monitor queue-monitor-muted';
  container.replaceChildren(
    el('div', 'queue-monitor-title', t('dashboard.queueTitle')),
    el('div', 'queue-monitor-empty status-bad', error.message ?? String(error))
  );
}

function queueStatusText(status) {
  return {
    ok: t('dashboard.queueStatusOk'),
    warn: t('dashboard.queueStatusWarn'),
    critical: t('dashboard.queueStatusCritical'),
    unknown: t('dashboard.queueStatusUnknown')
  }[status] ?? t('dashboard.queueStatusUnknown');
}

function queueStatusClass(status) {
  return {
    ok: 'ok',
    warn: 'warn',
    critical: 'bad',
    unknown: 'warn'
  }[status] ?? 'warn';
}

function queueTrendText(item) {
  if (!Number.isFinite(item.lagDelta)) {
    return '';
  }
  if (item.lagDelta < 0 && Number.isFinite(item.drainRatePerSecond) && item.drainRatePerSecond > 0) {
    return tf('dashboard.queueTrendDown', {
      rate: formatRate(item.drainRatePerSecond),
      eta: formatDuration(item.etaSeconds)
    });
  }
  if (item.lagDelta > 0) {
    return tf('dashboard.queueTrendUp', { delta: formatInteger(item.lagDelta) });
  }
  return t('dashboard.queueTrendFlat');
}

function syncQueueMonitorPolling(refreshIntervalMs = state.queueMonitor?.refreshIntervalMs) {
  const shouldPoll = state.authenticated && $('.view.active')?.id === 'dashboard';
  if (!shouldPoll) {
    if (queueMonitorTimer) {
      clearInterval(queueMonitorTimer);
      queueMonitorTimer = null;
    }
    return;
  }

  if (queueMonitorTimer) {
    return;
  }

  const interval = clampNumber(refreshIntervalMs, defaultQueueMonitorRefreshMs, 5000, 10000);
  queueMonitorTimer = setInterval(() => {
    if ($('.view.active')?.id !== 'dashboard') {
      syncQueueMonitorPolling();
      return;
    }

    loadQueueMonitor({ allowStaleOnError: true });
  }, interval);
}

function formatInteger(value) {
  return new Intl.NumberFormat(state.language).format(Number(value) || 0);
}

function formatNullableInteger(value) {
  return Number.isFinite(value) ? formatInteger(value) : '-';
}

function formatRate(value) {
  return Number(value).toLocaleString(state.language, {
    maximumFractionDigits: value >= 10 ? 0 : 1
  });
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '-';
  }

  const rounded = Math.round(seconds);
  if (rounded < 60) {
    return `${rounded}s`;
  }
  const minutes = Math.floor(rounded / 60);
  const restSeconds = rounded % 60;
  if (minutes < 60) {
    return restSeconds ? `${minutes}m ${restSeconds}s` : `${minutes}m`;
  }

  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`;
}

function formatShortDateTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '-';
  }

  return date.toLocaleTimeString(state.language, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

async function reloadConversionRules(serviceName, button) {
  return runUiAction(button, async () => {
    const result = await api(`/api/services/${encodeURIComponent(serviceName)}/reload-rules`, {
      method: 'POST',
      body: {}
    });
    await loadRules({ syncLoadedRuleEditors: true });
    const message = result.applied === false
      ? rulesApplicationFailureMessage(result)
      : t('toast.rulesReloaded');
    setActionStatus($('#dashboardActionStatus'), message, result.applied === false ? 'warning' : 'success');
    toast(message);
    await loadDashboard();
    return result;
  }, { statusSelector: '#dashboardActionStatus' });
}

function renderDashboardRulesVersions(serviceRulesStatus, managementRules, verification = null) {
  const container = el('div', 'rules-version-summary', '');
  container.append(
    renderDashboardRulesVersionRow(t('dashboard.rulesVersionMicroservice'), serviceRulesStatus?.rules, serviceRulesStatus),
    renderDashboardRulesVersionRow(t('dashboard.rulesVersionManagement'), managementRules, managementRules)
  );
  const serviceVersion = serviceRulesStatus?.rules?.rulesVersion ?? '';
  const managementVersion = managementRules?.rulesVersion ?? '';
  const serviceSha256 = serviceRulesStatus?.rules?.contentSha256 ?? '';
  const managementSha256 = managementRules?.contentSha256 ?? managementRules?.revision ?? '';
  const mismatch = (serviceVersion && managementVersion && serviceVersion !== managementVersion)
    || (serviceSha256 && managementSha256 && serviceSha256 !== managementSha256);
  if (verification && verification.ok === false) {
    container.append(renderRulesVerification(verification));
  } else if (mismatch) {
    const contentMismatch = serviceSha256 && managementSha256 && serviceSha256 !== managementSha256;
    const message = contentMismatch ? t('dashboard.rulesContentMismatch') : t('dashboard.rulesVersionMismatch');
    const warning = el('div', 'rules-version-warning status-bad', message);
    warning.title = message;
    container.append(warning);
  } else if (serviceRulesStatus?.ok === false) {
    const warning = el('div', 'rules-version-warning status-bad', t('dashboard.rulesStatusUnavailable'));
    warning.title = serviceRulesStatus.error || t('dashboard.rulesStatusUnavailable');
    container.append(warning);
  }
  return container;
}

function renderRulesVerification(verification) {
  const reason = String(verification?.reason ?? 'rules_status_unavailable');
  const message = t(`dashboard.rulesReason.${reason}`);
  const parts = [`[${reason}] ${message}`];
  if (Array.isArray(verification.reachabilityIssues) && verification.reachabilityIssues.length) {
    parts.push(`Rules: ${verification.reachabilityIssues.length}; ${verification.reachabilityIssues.map(issue => `${issue.collection}[${issue.index}]: ${issue.reason}`).join(', ')}`);
  }
  if (verification.healthUrl || verification.healthStatusCode !== null) {
    parts.push(`${t('dashboard.rulesVerification.health')}: ${verification.healthStatusCode ?? '-'} ${verification.healthUrl ?? ''}`.trim());
  }
  if (verification.rulesStatusUrl || verification.rulesStatusCode !== null) {
    parts.push(`${t('dashboard.rulesVerification.status')}: ${verification.rulesStatusCode ?? '-'} ${verification.rulesStatusUrl ?? ''}`.trim());
  }
  if (verification.managementError) {
    parts.push(`${t('dashboard.rulesVerification.uiArtifact')} ${t('dashboard.rulesVerification.error')}: ${verification.managementError}`);
  }
  if (verification.healthError) {
    parts.push(`${t('dashboard.rulesVerification.health')} ${t('dashboard.rulesVerification.error')}: ${verification.healthError}`);
  }
  if (verification.rulesStatusError) {
    parts.push(`${t('dashboard.rulesVerification.status')} ${t('dashboard.rulesVerification.error')}: ${verification.rulesStatusError}`);
  }
  if (verification.rulesStatusErrorCode) {
    parts.push(`${t('dashboard.rulesVerification.status')} ${t('dashboard.rulesVerification.error')}: [${verification.rulesStatusErrorCode}] ${t(`dashboard.rulesArtifactError.${verification.rulesStatusErrorCode}`)}`);
  }
  if (verification.managementPath || verification.managementSha256) {
    parts.push(`${t('dashboard.rulesVerification.uiArtifact')}: ${verification.managementPath || '-'}; sha256 ${shortDiagnosticHash(verification.managementSha256)}`);
  }
  if (verification.converterPath || verification.converterSha256) {
    parts.push(`${t('dashboard.rulesVerification.converterArtifact')}: ${verification.converterPath || '-'}; sha256 ${shortDiagnosticHash(verification.converterSha256)}`);
  }
  const warning = el('div', 'rules-version-warning status-bad', `${t('dashboard.rulesVerificationTitle')}: ${parts.join(' | ')}`);
  warning.title = warning.textContent;
  return warning;
}

function shortDiagnosticHash(value) {
  const normalized = String(value ?? '');
  return normalized ? normalized.slice(0, 12) : '-';
}

function rulesArtifactsMatch(serviceRulesStatus, managementRules) {
  if (serviceRulesStatus?.ok === false || managementRules?.ok === false) {
    return false;
  }
  const serviceSha256 = serviceRulesStatus?.rules?.contentSha256 ?? '';
  const managementSha256 = managementRules?.contentSha256 ?? managementRules?.revision ?? '';
  return Boolean(serviceSha256) && Boolean(managementSha256) && serviceSha256 === managementSha256;
}

function renderDashboardRulesVersionRow(label, rules, status) {
  const row = el('div', 'rules-version-row', '');
  const value = formatDashboardRulesVersion(rules, status);
  const valueNode = el('strong', status?.ok === false ? 'rules-version-value status-bad' : 'rules-version-value', value);
  valueNode.title = value;
  row.append(
    el('span', 'rules-version-label', label),
    valueNode
  );
  const source = formatDashboardRulesSource(rules, status);
  if (source) {
    const sourceNode = el('span', 'rules-version-source', source);
    sourceNode.title = source;
    row.append(sourceNode);
  }
  return row;
}

function formatDashboardRulesVersion(rules, status) {
  const rulesVersion = rules?.rulesVersion ?? '';
  const schemaVersion = rules?.schemaVersion ?? '';
  const contentSha256 = rules?.contentSha256 ?? '';
  if (!rulesVersion && !schemaVersion) {
    return status?.error ? t('dashboard.rulesVersionUnavailable') : '-';
  }

  const versionText = rulesVersion || '-';
  const version = schemaVersion
    ? versionText + ' / ' + t('dashboard.rulesVersionSchema') + ' ' + schemaVersion
    : versionText;
  return contentSha256 ? `${version} / sha256 ${String(contentSha256).slice(0, 12)}` : version;
}

function formatDashboardRulesSource(rules, status) {
  const source = status?.source === 'active'
    ? t('dashboard.rulesSourceActive')
    : rules?.readFromGit === true || status?.source === 'git'
      ? t('dashboard.rulesSourceGit')
      : rules?.readFromGit === false || status?.source === 'disk'
        ? t('dashboard.rulesSourceDisk')
        : '';
  const path = rules?.location ?? status?.resolvedPath ?? status?.path ?? '';
  if (!source && !path) {
    return '';
  }

  return tf('dashboard.rulesSourcePath', {
    source: source || '-',
    fileName: rulesFileName(path),
    path: path || '-'
  });
}

function rulesFileName(path) {
  const normalized = String(path ?? '').trim();
  if (!normalized) {
    return '-';
  }
  return normalized.split(/[\\/]/).filter(Boolean).at(-1) || normalized;
}

async function loadEvents() {
  const params = new URLSearchParams();
  const selectedTopic = $('#eventsTopic').value;
  const maxMessages = $('#eventsMaxMessages').value || String(defaultEventMaxMessages);
  if (selectedTopic) {
    params.set('topic', selectedTopic);
  }
  if (maxMessages) {
    params.set('maxMessages', maxMessages);
  }

  const events = await api(`/api/events${params.size ? `?${params}` : ''}`);
  renderEventTopics(events.topics ?? [], events.selectedTopic);
  const eventItems = events.items.length ? [...events.items].sort(compareEventsByNewestTimestamp) : [{
    topic: events.selectedTopic ?? events.source,
    service: '',
    partition: '',
    offset: '',
    timestamp: '',
    key: '',
    value: events.message || 'empty'
  }];
  renderRows($('#eventsTable'), eventItems, item => [
    item.timestamp,
    eventDetailsNode(item),
    eventValueNode(item.value)
  ]);
  return events;
}

function compareEventsByNewestTimestamp(left, right) {
  const leftTime = Date.parse(left.timestamp ?? '') || 0;
  const rightTime = Date.parse(right.timestamp ?? '') || 0;
  if (leftTime !== rightTime) {
    return rightTime - leftTime;
  }

  const offsetDelta = eventOffset(right.offset) - eventOffset(left.offset);
  return offsetDelta > 0n ? 1 : offsetDelta < 0n ? -1 : 0;
}

function eventOffset(value) {
  try {
    return BigInt(value ?? 0);
  } catch {
    return 0n;
  }
}

function renderEventTopics(topics, selectedTopic) {
  const select = $('#eventsTopic');
  const current = selectedTopic || select.value;
  clear(select);
  for (const topic of topics) {
    const option = document.createElement('option');
    option.value = topic.name;
    option.textContent = topic.name;
    option.selected = topic.name === current;
    select.append(option);
  }

  renderRows($('#eventsTopicsTable'), topics, item => [
    topicLink(item.name),
    item.service,
    item.direction,
    item.description
  ]);
}

function topicLink(topicName) {
  if (!topicName) {
    return '';
  }

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'link-button';
  button.textContent = topicName;
  setHelp(button, `Открыть последние сообщения Kafka-топика "${topicName}".`);
  button.addEventListener('click', async () => {
    const selector = $('#eventsTopic');
    if (![...selector.options].some(option => option.value === topicName)) {
      const option = document.createElement('option');
      option.value = topicName;
      option.textContent = topicName;
      selector.append(option);
    }

    selector.value = topicName;
    $('#eventsMaxMessages').value ||= String(defaultEventMaxMessages);
    await loadEvents();
    $('#eventsTable').closest('.surface')?.scrollIntoView({ block: 'start' });
  });
  return button;
}

function eventDetailsNode(item) {
  const node = el('div', 'event-details', '');
  setHelp(node, 'Сводная информация о Kafka-сообщении: сервис, partition, offset и key.');
  node.replaceChildren(...[
    ['Service', item.service],
    ['Partition', item.partition],
    ['Offset', item.offset],
    ['Key', item.key]
  ].map(([name, value]) => {
    const row = el('div', 'event-detail-row', '');
    row.append(el('span', 'event-detail-name', name), el('span', 'event-detail-value', value ?? ''));
    return row;
  }));
  return node;
}

function eventValueNode(value) {
  return setHelp(el('pre', 'event-value', formatEventValue(value)), 'Value Kafka-сообщения. JSON форматируется для чтения, если его удалось разобрать.');
}

function formatEventValue(value) {
  if (typeof value !== 'string') {
    return value ?? '';
  }

  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

async function loadRules(options = {}) {
  const draft = state.mappingDraftRules;
  const rulesDocument = await api('/api/rules/current');
  // A background read must never advance the revision of an open draft.
  if (draft !== state.mappingDraftRules || (state.mappingLoaded && (!options.syncLoadedRuleEditors || mappingDraftDiffersFromActiveRules()))) {
    return rulesDocument;
  }
  state.currentRules = rulesDocument;
  renderRulesSourceStatuses(rulesDocument);
  setSessionIndicator(
    'gitRules',
    'read',
    rulesDocument.source === 'active' ? 'sessionTraffic.readActive' : rulesDocument.source === 'git' ? 'sessionTraffic.readGit' : 'sessionTraffic.readDisk',
    rulesVersionLabel(rulesDocument)
  );
  if (options.syncLoadedRuleEditors) {
    syncLoadedRuleEditorsFromRulesDocument(rulesDocument);
  }
  return state.currentRules;
}

async function loadSessionCaches() {
  const tasks = [
    ['zabbixCatalog', loadZabbix],
    ['zabbixMetadata', loadZabbixMetadata],
    ['cmdbuildCatalog', loadCmdbuild]
  ];
  const results = await Promise.allSettled(tasks.map(async ([key, action]) => {
    try {
      await action();
    } catch (error) {
      setSessionIndicator(key, 'error', 'sessionTraffic.error', error.message ?? String(error));
      throw error;
    }
  }));
  if (results.some(result => result.status === 'rejected')) {
    toast(t('sessionTraffic.autoLoadFailed'));
  }
}

function renderRulesSourceStatuses(rulesDocument = state.currentRules) {
  const source = state.mappingLoaded ? rulesDocument : null;
  $('#mappingDraftWarning').classList.toggle('hidden', !mappingDraftDiffersFromActiveRules());
  renderRulesSourceStatus('#profilesRulesSourceStatus', source);
}

function renderRulesSourceStatus(selector, rulesDocument) {
  const node = typeof selector === 'string' ? $(selector) : selector;
  if (!node) {
    return;
  }

  if (!rulesDocument) {
    node.textContent = '';
    node.classList.remove('is-warning');
    return;
  }

  const values = {
    mode: rulesSourceModeLabel(rulesDocument),
    version: rulesVersionLabel(rulesDocument),
    path: rulesDocument.path ?? '',
    resolvedPath: rulesDocument.resolvedPath ?? rulesDocument.path ?? ''
  };
  const text = tf('rules.sourceStatus', {
    mode: values.mode,
    version: values.version
  });
  const hasUnappliedDraft = mappingDraftDiffersFromActiveRules();
  node.textContent = hasUnappliedDraft ? `${text}. ${t('rules.draftNotApplied')}` : text;
  node.classList.toggle('is-warning', hasUnappliedDraft);
  setHelp(node, `${tf('rules.sourceStatusHelp', values)}${hasUnappliedDraft ? ` ${t('rules.draftNotApplied')}` : ''}`);
}

function rulesVersionLabel(rulesDocument) {
  return rulesDocument?.rulesVersion
    ?? rulesDocument?.content?.rulesVersion
    ?? rulesDocument?.fileName
    ?? rulesDocument?.path
    ?? '-';
}

function rulesSourceModeLabel(rulesDocument) {
  if (rulesDocument?.source === 'git') {
    return t('rules.sourceGit');
  }
  if (rulesDocument?.source === 'active') {
    return t('rules.sourceActive');
  }
  if (rulesDocument?.source === 'disk') {
    return t('rules.sourceDisk');
  }
  return t('rules.sourceUnknown');
}

function rulesWithNextRulesVersionForSave(rules) {
  const next = cloneJson(rules);
  removeObsoleteProfileOptions(next);
  next.rulesVersion = nextRulesVersion(next.rulesVersion, next.name);
  return next;
}

function rememberSavedRulesContent(rules, options = {}) {
  const savedRules = cloneJson(rules);
  if (options.updateCurrent !== false && state.currentRules) {
    state.currentRules = {
      ...state.currentRules,
      name: savedRules.name ?? state.currentRules.name,
      schemaVersion: savedRules.schemaVersion ?? state.currentRules.schemaVersion,
      rulesVersion: savedRules.rulesVersion ?? state.currentRules.rulesVersion,
      content: savedRules
    };
  }

  if (options.updateMapping && state.mappingDraftRules) {
    state.mappingDraftRules = cloneJson(savedRules);
    replaceHistoryEntry(state.mappingHistory, state.mappingHistoryIndex, savedRules);
  }

  renderRulesSourceStatuses();
}

function replaceHistoryEntry(history, index, value) {
  if (!Array.isArray(history) || index < 0 || index >= history.length) {
    return;
  }

  history[index] = cloneJson(value);
}

function syncLoadedRuleEditorsFromRulesDocument(rulesDocument) {
  if (state.mappingLoaded && isMappingDraftClean()) {
    initializeMappingDraft(rulesDocument.content ?? {});
    updateMappingEditor();
  }

}

function isMappingDraftClean() {
  return !mappingDraftDiffersFromActiveRules();
}

function mappingDraftDiffersFromActiveRules() {
  return Boolean(state.mappingLoaded
    && state.mappingDraftRules
    && state.currentRules?.content
    && !jsonEqual(state.mappingDraftRules, state.currentRules.content));
}

function jsonEqual(left, right) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

async function syncZabbix() {
  const result = await api('/api/zabbix/catalog/sync', { method: 'POST', body: {} });
  state.zabbixCatalog = result;
  setSessionIndicator('zabbixCatalog', 'synced', 'sessionTraffic.synced');
  toast('Zabbix catalog synced');
  return result;
}

async function loadZabbix() {
  const catalog = await api('/api/zabbix/catalog');
  state.zabbixCatalog = catalog;
  setSessionIndicator('zabbixCatalog', 'loaded', 'sessionTraffic.loaded');
  return catalog;
}

async function syncZabbixMetadata() {
  const metadata = await api('/api/zabbix/metadata/sync', { method: 'POST', body: {} });
  state.zabbixMetadata = metadata;
  setSessionIndicator('zabbixMetadata', 'synced', 'sessionTraffic.synced');
  toast(t('zabbixMetadata.synced'));
  return metadata;
}

async function loadZabbixMetadata() {
  const metadata = await api('/api/zabbix/metadata');
  state.zabbixMetadata = metadata;
  setSessionIndicator('zabbixMetadata', 'loaded', 'sessionTraffic.loaded');
  return metadata;
}

function hostMacroHost(item) {
  const host = item.hosts?.[0];
  return host?.name ?? host?.host ?? item.hostid ?? '';
}

async function syncCmdbuild(options = {}) {
  let job = await api('/api/cmdbuild/catalog/sync', { method: 'POST', body: {} });
  const statusNode = $('#cmdbuildActionStatus');
  while (job.status === 'running') {
    setActionStatus(statusNode, cmdbuildCatalogSyncProgressText(job), 'info');
    await delay(1000);
    job = await api('/api/cmdbuild/catalog/sync/status', { retryCredentials: false });
  }
  if (job.status !== 'succeeded') {
    if (job.error?.code === 'credentials_required' && !options.credentialsPrompted) {
      await promptSessionCredentials({
        service: 'cmdbuild',
        baseUrl: state.user?.cmdbuild?.baseUrl ?? ''
      });
      return syncCmdbuild({ credentialsPrompted: true });
    }
    const error = new Error(job.error?.message ?? 'CMDBuild catalog synchronization failed.');
    error.status = job.error?.statusCode ?? 500;
    error.payload = job;
    throw error;
  }

  const result = await api('/api/cmdbuild/catalog');
  renderCmdbuild(result);
  setSessionIndicator('cmdbuildCatalog', 'synced', 'sessionTraffic.synced');
  toast('CMDBuild catalog synced');
  return result;
}

function cmdbuildCatalogSyncProgressText(job) {
  const progress = job.progress ?? {};
  const phase = job.phase ?? 'starting';
  const [completed, total] = phase === 'lookup-values'
    ? [progress.lookupTypesCompleted ?? 0, progress.lookupTypesTotal ?? 0]
    : phase === 'domains'
      ? [progress.domainsCompleted ?? 0, progress.domainsTotal ?? 0]
      : [progress.classesCompleted ?? 0, progress.classesTotal ?? 0];
  return total > 0
    ? `CMDBuild catalog sync: ${phase} (${completed}/${total})`
    : `CMDBuild catalog sync: ${phase}`;
}

function delay(ms) {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

async function loadCmdbuild() {
  const catalog = await api('/api/cmdbuild/catalog');
  renderCmdbuild(catalog);
  setSessionIndicator('cmdbuildCatalog', 'loaded', 'sessionTraffic.loaded');
  return catalog;
}

function renderCmdbuild(catalog) {
  state.cmdbuildCatalog = catalog;
  renderCmdbuildCatalogSummary(catalog);
  state.mappingCmdbuildCatalog = catalog;
  manual.refreshClasses();
  renderRows($('#cmdbClasses'), catalog.classes ?? [], item => [
    item.name,
    item.active === false ? 'false' : 'true',
    item.description
  ]);
  renderRows($('#cmdbAttributes'), catalog.attributes ?? [], item => [
    item.className,
    String(item.items?.length ?? 0),
    item.error ?? 'ok'
  ]);
  renderRows($('#cmdbDomains'), catalog.domains ?? [], item => [
    item.name,
    cmdbDomainEndpointClass(item, 'source'),
    cmdbDomainEndpointClass(item, 'destination')
  ]);
}

function renderCmdbuildCatalogSummary(catalog = {}) {
  const container = $('#cmdbuildCatalogSummary');
  if (!container) {
    return;
  }

  clear(container);
  if (catalog.exists === false) {
    container.append(el('div', 'validation-summary-line', t('catalog.notLoaded')));
    return;
  }

  const attributeCount = (catalog.attributes ?? [])
    .reduce((sum, item) => sum + (item.items?.length ?? 0), 0);
  const text = tf('catalog.cmdbuildSummary', {
    syncedAt: catalog.syncedAt || '-',
    classes: catalog.classes?.length ?? 0,
    attributes: attributeCount,
    domains: catalog.domains?.length ?? 0,
    lookups: catalog.lookups?.length ?? 0
  });
  container.append(el('div', 'validation-summary-line', text));
  setHelp(container, text);
}

async function analyzeAuditModel() {
  const plan = await api('/api/cmdbuild/audit-model/plan', {
    method: 'POST',
    body: { parentClass: selectedAuditBindingParentClass() }
  });
  state.auditModelPlan = plan;
  state.auditCmdbuildCatalog = { classes: plan.classes ?? [] };
  renderAuditModel(plan);
  const count = String(plan.operations?.length ?? 0);
  setActionStatus(
    $('#auditModelStatus'),
    plan.ready ? t('audit.ready') : tf('audit.statusAnalyzed', { count }),
    'success'
  );
  return { count: plan.operations?.length ?? 0 };
}

async function applyAuditModel() {
  if (!['admin', 'administrator'].includes(currentRole())) {
    setActionStatus($('#auditModelStatus'), t('audit.onlyAdmin'), 'error');
    return false;
  }

  if (!state.auditModelPlan) {
    await analyzeAuditModel();
  }
  const plan = state.auditModelPlan;
  const count = plan.operations?.length ?? 0;
  if (count === 0) {
    setActionStatus($('#auditModelStatus'), t('audit.ready'), 'success');
    return { count: 0 };
  }

  if (!window.confirm(tf('audit.confirmApply', { count: String(count) }))) {
    return { cancelled: true };
  }

  const result = await api('/api/cmdbuild/audit-model/apply', {
    method: 'POST',
    body: { parentClass: selectedAuditBindingParentClass(plan) }
  });
  state.auditModelPlan = result;
  state.auditCmdbuildCatalog = { classes: result.classes ?? [] };
  renderAuditModel(result);
  setActionStatus($('#auditModelStatus'), tf('audit.statusApplied', {
    count: String(result.count ?? 0)
  }), 'success');
  return { count: result.count ?? 0 };
}

async function runQuickAudit() {
  return runQuickAuditWithOffset(auditQuickOffsetValue());
}

async function runNextQuickAuditBatch() {
  const nextOffset = auditQuickOffsetValue() + auditQuickLimitValue();
  setAuditQuickOffset(nextOffset);
  return runQuickAuditWithOffset(nextOffset);
}

async function runQuickAuditWithOffset(offset) {
  const result = await api('/api/audit/quick', {
    method: 'POST',
    body: {
      className: selectedAuditQuickClass(),
      includeDescendants: $('#auditQuickIncludeDescendants')?.checked !== false,
      onlyRulesClasses: $('#auditQuickOnlyRulesClasses')?.checked !== false,
      maxCards: auditQuickLimitValue(),
      offset
    }
  });
  state.auditQuickReport = result;
  state.auditCmdbuildCatalog = { classes: result.classes ?? [] };
  setAuditQuickOffset(result.scope?.offset ?? offset);
  renderAuditQuickControls(result);
  renderAuditQuickReport(result);
  setActionStatus($('#auditQuickStatus'), tf('audit.quickStatusDone', {
    error: String(result.summary?.error ?? 0),
    warning: String(result.summary?.warning ?? 0),
    ok: String(result.summary?.ok ?? 0)
  }), (result.summary?.error ?? 0) > 0 ? 'error' : (result.summary?.warning ?? 0) > 0 ? 'warning' : 'success');
  return result.summary ?? {};
}

function auditQuickLimitValue() {
  return clampNumber($('#auditQuickMaxCards')?.value, 100, 1, 500);
}

function auditQuickOffsetValue() {
  return clampNumber($('#auditQuickOffset')?.value, 0, 0, 1000000000);
}

function setAuditQuickOffset(value) {
  const input = $('#auditQuickOffset');
  if (input) {
    input.value = String(clampNumber(value, 0, 0, 1000000000));
  }
}

function selectedAuditBindingParentClass(plan = state.auditModelPlan) {
  return $('#auditBindingParentClass')?.value || plan?.parentClass || 'Class';
}

function selectedAuditQuickClass(report = state.auditQuickReport) {
  return $('#auditQuickClass')?.value || report?.scope?.className || 'Class';
}

function renderAuditModel(plan = state.auditModelPlan) {
  renderAuditBindingParentSelector(plan);
  renderAuditQuickControls(state.auditQuickReport ?? plan);
  renderAuditQuickReport(state.auditQuickReport);
  const operationsCount = plan?.operations?.length ?? 0;
  const canApply = ['admin', 'administrator'].includes(currentRole()) && Boolean(plan) && operationsCount > 0;
  const applyButton = $('#auditApplyModel');
  if (applyButton) {
    applyButton.disabled = !canApply;
  }

  if (!plan) {
    renderEmptyAuditTables();
    const status = $('#auditModelStatus');
    if (status && !status.textContent.trim()) {
      setActionStatus(status, t('audit.statusNotAnalyzed'), 'info');
    }
    return;
  }

  renderAuditClassChecks(plan);
  renderAuditBindingSummary(plan);
  renderAuditBindingAttributes(plan);
}

function renderAuditBindingParentSelector(plan = state.auditModelPlan) {
  const select = $('#auditBindingParentClass');
  if (!select) {
    return;
  }

  const classes = plan?.classes
    ?? state.auditCmdbuildCatalog?.classes
    ?? state.cmdbuildCatalog?.classes
    ?? [];
  setSelectOptions(select, auditBindingParentOptions(classes), selectedAuditBindingParentClass(plan));
}

function renderAuditQuickControls(source = state.auditQuickReport ?? state.auditModelPlan) {
  const select = $('#auditQuickClass');
  if (!select) {
    return;
  }
  const classes = source?.classes
    ?? state.auditCmdbuildCatalog?.classes
    ?? state.cmdbuildCatalog?.classes
    ?? [];
  setSelectOptions(select, auditBindingParentOptions(classes), selectedAuditQuickClass(source));
}

function auditBindingParentOptions(classes = []) {
  const result = [{ value: 'Class', label: t('audit.bindingParentRoot') }];
  const byName = new Map();
  for (const item of classes.filter(item => item?.name)) {
    const key = normalizeClassName(item.name);
    if (!byName.has(key)) {
      byName.set(key, item);
    }
  }

  const childrenByParent = cmdbChildrenByParent({ classes: [...byName.values()] });
  const visited = new Set();
  const appendClass = (item, depth) => {
    const key = normalizeClassName(item.name);
    if (visited.has(key)) {
      return;
    }
    visited.add(key);
    const description = item.description && item.description !== item.name ? ` - ${item.description}` : '';
    result.push({
      value: item.name,
      label: `${'  '.repeat(depth)}${item.name}${description}`
    });
    for (const child of childrenByParent.get(key) ?? []) {
      appendClass(child, depth + 1);
    }
  };

  [...byName.values()]
    .filter(item => {
      const parent = cmdbParentClassName(item);
      return !parent || !byName.has(parent);
    })
    .sort(compareCmdbClasses)
    .forEach(item => appendClass(item, 0));

  return result;
}

function renderEmptyAuditTables() {
  renderAuditEmptyRow($('#auditClassChecks'), t('audit.statusNotAnalyzed'));
  renderAuditEmptyRow($('#auditBindingAttributes'), t('audit.statusNotAnalyzed'));
  renderAuditQuickReport(state.auditQuickReport);
  const summary = $('#auditBindingSummary');
  if (summary) {
    clear(summary);
  }
}

function renderAuditQuickReport(report = state.auditQuickReport) {
  const summary = $('#auditQuickSummary');
  const tbody = $('#auditQuickResults');
  if (!summary || !tbody) {
    return;
  }
  clear(summary);
  clear(tbody);

  if (!report) {
    renderAuditEmptyRow(tbody, t('audit.quickStatusNotRun'));
    return;
  }

  const scope = report.scope ?? {};
  renderDefinitionList(summary, {
    [t('audit.quickSummaryAt')]: report.auditedAt || '-',
    [t('audit.quickSummaryScope')]: [
      scope.className || 'Class',
      scope.includeDescendants ? t('audit.quickIncludeDescendants') : '',
      scope.onlyRulesClasses ? t('audit.quickOnlyRulesClasses') : ''
    ].filter(Boolean).join(' / '),
    [t('audit.quickSummaryOffset')]: `${scope.offset ?? 0} / ${scope.maxCardsPerClass ?? '-'}`,
    [t('audit.summaryRulesVersion')]: report.rulesVersion || '-',
    [t('audit.summarySchemaVersion')]: report.schemaVersion || '-',
    [t('audit.quickSummaryClasses')]: report.summary?.classes ?? 0,
    [t('audit.quickSummaryCards')]: report.summary?.cards ?? 0,
    [t('audit.quickSummaryProfiles')]: report.summary?.profiles ?? 0,
    [t('audit.quickSummaryOk')]: report.summary?.ok ?? 0,
    [t('audit.quickSummaryWarning')]: report.summary?.warning ?? 0,
    [t('audit.quickSummaryError')]: report.summary?.error ?? 0
  });

  const items = report.items ?? [];
  if (items.length === 0) {
    renderAuditEmptyRow(tbody, t('audit.quickNoResults'));
    return;
  }

  for (const item of items) {
    const row = document.createElement('tr');
    const severityClass = item.severity === 'error'
      ? 'status-bad'
      : item.severity === 'warning'
        ? 'status-warn'
        : 'status-ok';
    row.append(
      el('td', severityClass, item.severity || '-'),
      el('td', '', auditQuickObjectLabel(item)),
      el('td', '', auditQuickProfileLabel(item)),
      el('td', '', auditQuickBindingLabel(item)),
      el('td', '', auditQuickHostLabel(item)),
      el('td', '', auditQuickAddressLabel(item)),
      el('td', '', auditQuickGroupTemplateLabel(item)),
      el('td', '', auditQuickMaintenanceLabel(item)),
      el('td', '', auditQuickNotesLabel(item))
    );
    tbody.append(row);
  }
}

function renderAuditClassChecks(plan = {}) {
  const tbody = $('#auditClassChecks');
  if (!tbody) {
    return;
  }
  clear(tbody);
  const checks = plan.classChecks ?? [];
  if (checks.length === 0) {
    renderAuditEmptyRow(tbody, t('audit.noClasses'));
    return;
  }

  for (const item of checks) {
    const row = document.createElement('tr');
    row.append(
      el('td', '', auditClassTitle(item)),
      auditStatusCell(auditMainHostIdStatus(item), item.exists && item.hasMainHostId),
      auditStatusCell(auditActionLabel(item.action), item.action === 'none')
    );
    tbody.append(row);
  }
}

function renderAuditBindingSummary(plan = {}) {
  const summary = $('#auditBindingSummary');
  if (!summary) {
    return;
  }

  renderDefinitionList(summary, {
    [t('audit.summaryClass')]: plan.bindingClassName ?? plan.bindingClass?.name ?? 'ZabbixHostBinding',
    [t('audit.summaryParent')]: plan.bindingClass?.exists
      ? plan.bindingClass?.parentClass ?? ''
      : selectedAuditBindingParentClass(plan),
    [t('audit.summaryState')]: plan.bindingClass?.exists ? t('audit.exists') : t('audit.missing'),
    [t('audit.summaryRulesVersion')]: plan.rulesVersion || '-',
    [t('audit.summarySchemaVersion')]: plan.schemaVersion || '-',
    [t('audit.summaryCatalogSynced')]: plan.catalogSyncedAt || '-',
    [t('audit.operations')]: plan.operations?.length ?? 0
  });
}

function renderAuditBindingAttributes(plan = {}) {
  const tbody = $('#auditBindingAttributes');
  if (!tbody) {
    return;
  }
  clear(tbody);
  const attributes = plan.bindingAttributes ?? [];
  if (attributes.length === 0) {
    renderAuditEmptyRow(tbody, t('audit.statusNotAnalyzed'));
    return;
  }

  for (const attribute of attributes) {
    const row = document.createElement('tr');
    row.append(
      el('td', '', attribute.name),
      auditStatusCell(auditBindingAttributeStatus(attribute), attribute.exists)
    );
    tbody.append(row);
  }
}

function auditQuickObjectLabel(item = {}) {
  return [item.className, item.code || item.cardId].filter(Boolean).join(' / ') || '-';
}

function auditQuickProfileLabel(item = {}) {
  return [item.profileName, item.profileRole].filter(Boolean).join(' / ') || '-';
}

function auditQuickBindingLabel(item = {}) {
  const source = item.expected?.bindingSource ?? '';
  const hostid = item.expected?.bindingHostId ?? '';
  const actual = item.actual?.hostid ? `Zabbix ${item.actual.hostid}` : '';
  return [
    source,
    hostid || t('audit.quickBindingEmpty'),
    actual
  ].filter(Boolean).join(' -> ');
}

function auditQuickHostLabel(item = {}) {
  const expected = item.expected?.host ? `${t('audit.quickExpected')} ${item.expected.host}` : '';
  const actual = item.actual?.host ? `${t('audit.quickActual')} ${item.actual.host}` : '';
  return [expected, actual].filter(Boolean).join(' | ') || '-';
}

function auditQuickAddressLabel(item = {}) {
  const expected = (item.expected?.interfaces ?? []).map(auditQuickInterfaceLabel).filter(Boolean).join(', ');
  const actual = (item.actual?.interfaces ?? []).map(auditQuickInterfaceLabel).filter(Boolean).join(', ');
  return [
    expected ? `${t('audit.quickExpected')} ${expected}` : '',
    actual ? `${t('audit.quickActual')} ${actual}` : ''
  ].filter(Boolean).join(' | ') || '-';
}

function auditQuickInterfaceLabel(item = {}) {
  const address = Number(item.useip ?? 1) === 1 ? item.ip : item.dns;
  return [item.name, item.type ? `type=${item.type}` : '', address].filter(Boolean).join(' ');
}

function auditQuickGroupTemplateLabel(item = {}) {
  const groups = (item.expected?.groups ?? []).map(auditQuickLookupLabel).filter(Boolean);
  const templates = (item.expected?.templates ?? []).map(auditQuickLookupLabel).filter(Boolean);
  return [
    groups.length ? `groups: ${groups.join(', ')}` : '',
    templates.length ? `templates: ${templates.join(', ')}` : ''
  ].filter(Boolean).join(' | ') || '-';
}

function auditQuickMaintenanceLabel(item = {}) {
  const expected = (item.expected?.maintenances ?? []).map(auditQuickLookupLabel).filter(Boolean);
  const actual = (item.actual?.maintenances ?? []).map(auditQuickLookupLabel).filter(Boolean);
  return [
    expected.length ? `${t('audit.quickExpected')} ${expected.join(', ')}` : '',
    actual.length ? `${t('audit.quickActual')} ${actual.join(', ')}` : ''
  ].filter(Boolean).join(' | ') || '-';
}

function auditQuickLookupLabel(item = {}) {
  return item.name || item.host || item.value || item.groupid || item.templateid || item.maintenanceid || item.maintenanceId || '';
}

function auditQuickNotesLabel(item = {}) {
  return (item.notes ?? []).join(' ');
}

function auditClassTitle(item = {}) {
  return item.description && item.description !== item.className
    ? `${item.className} - ${item.description}`
    : item.className;
}

function auditMainHostIdStatus(item = {}) {
  if (!item.exists) {
    return t('audit.classMissing');
  }
  if (!item.hasMainHostId) {
    return t('audit.missing');
  }
  return item.inherited ? `${t('audit.exists')} (${t('audit.inherited')})` : t('audit.exists');
}

function auditBindingAttributeStatus(attribute = {}) {
  return attribute.exists ? t('audit.exists') : t('audit.missing');
}

function auditActionLabel(action = '') {
  if (action === 'none') {
    return t('audit.none');
  }
  if (action === 'class_missing') {
    return t('audit.classMissing');
  }
  if (action === 'create_attribute' || action === 'create_binding_class' || action === 'create_binding_attribute') {
    return t('audit.create');
  }
  return action || t('audit.none');
}

function auditStatusCell(text, ok) {
  const cell = el('td', ok ? 'status-ok' : 'status-bad', text);
  setHelp(cell, text);
  return cell;
}

function renderAuditEmptyRow(tbody, text) {
  if (!tbody) {
    return;
  }
  clear(tbody);
  const row = document.createElement('tr');
  const cell = el('td', '', text);
  cell.colSpan = 10;
  row.append(cell);
  tbody.append(row);
}

function requestMappingLoad(view) {
  const button = view === 'profiles' ? '#loadProfiles' : '#loadMapping';
  return runRulesAction(button, async () => {
    await loadMapping({ throwOnError: true });
    setActionStatus($(`#${view}ActionStatus`), '');
  }, `#${view}ActionStatus`, true);
}

async function loadMapping(options = {}) {
  const draft = state.mappingDraftRules;
  setActionStatus($('#mappingLoadStatus'), t('common.loading'), 'running');
  let rulesDocument;
  let cmdbuildCatalog;
  try {
    const result = await Promise.all([
      loadRuntimeCapabilities(),
      api('/api/rules/current'),
      api('/api/cmdbuild/catalog')
    ]);
    rulesDocument = result[1];
    cmdbuildCatalog = result[2];
  } catch (error) {
    setActionStatus($('#mappingLoadStatus'), `${t('mapping.loadErrorTitle')}: ${error.message}`, 'error');
    if (options.throwOnError) {
      throw error;
    }
    return false;
  }

  setActionStatus($('#mappingLoadStatus'), '');
  if (draft !== state.mappingDraftRules) return false;
  state.currentRules = rulesDocument;
  setSessionIndicator(
    'gitRules',
    'read',
    rulesDocument.source === 'active' ? 'sessionTraffic.readActive' : rulesDocument.source === 'git' ? 'sessionTraffic.readGit' : 'sessionTraffic.readDisk',
    rulesVersionLabel(rulesDocument)
  );
  state.mappingCmdbuildCatalog = cmdbuildCatalog;
  state.mappingZabbixCatalog = null;
  state.mappingZabbixMetadata = null;
  initializeMappingDraft(rulesDocument.content);
  state.mappingLoaded = true;
  renderRulesSourceStatuses(rulesDocument);
  updateMappingEditor();
  window.setTimeout(() => loadMappingZabbix(rulesDocument), 200);
  return { rulesDocument, cmdbuildCatalog };
}

async function loadMappingZabbix(document) {
  if (state.currentRules !== document) return;
  try {
    const [zabbixCatalog, zabbixMetadata] = await Promise.all([
      api('/api/zabbix/catalog/mapping'),
      api('/api/zabbix/metadata')
    ]);
    if (state.currentRules !== document) return;
    zabbixCatalog.templateCompatibility ??= { conflicts: zabbixMetadata.conflicts ?? [] };
    state.mappingZabbixCatalog = zabbixCatalog;
    state.mappingZabbixMetadata = zabbixMetadata;
    // Only refresh catalog-dependent choices, not a rule already being edited.
    populateMappingEditorStructures();
    populateMappingEditorTargets();
    populateMappingProfileInterfaceProfiles();
    updateMappingEditorFormState();
  } catch (error) {
    if (state.currentRules !== document) return;
    setActionStatus($('#mappingLoadStatus'), `Zabbix: ${error.message}`, 'error');
  }
}

function initializeMappingDraft(rules) {
  state.mappingDraftRules = cloneJson(rules);
  state.mappingHistory = [cloneJson(state.mappingDraftRules)];
  state.mappingHistoryIndex = 0;
  resetMappingEditorTransientState();
  updateMappingEditorControls();
}

function resetMappingEditorTransientState() {
  state.mappingEditAction = 'add';
  state.mappingProfileClassName = '';
  state.mappingProfileSelectedName = '';
  state.mappingRuleProfileName = '';
  if ($('#mappingEditAction')) {
    $('#mappingEditAction').value = 'add';
  }
  if ($('#mappingModifyRule')) {
    $('#mappingModifyRule').value = '';
  }
  if ($('#mappingRuleProfile')) {
    $('#mappingRuleProfile').value = '';
  }
  if ($('#mappingEditClass')) {
    $('#mappingEditClass').dataset.userTouched = '';
  }
  clearMappingEditorRuleForm();
  resetMappingProfileForm({ silent: true, clearClass: true, clearStatus: true });
  scheduleMappingProfileClassEnforcement();
}

function currentMappingRules() {
  return state.mappingDraftRules ?? state.currentRules?.content ?? {};
}

function pushMappingHistory(nextRules) {
  state.mappingDraftRules = cloneJson(nextRules);
  state.mappingHistory = state.mappingHistory.slice(0, state.mappingHistoryIndex + 1);
  state.mappingHistory.push(cloneJson(state.mappingDraftRules));
  state.mappingHistoryIndex = state.mappingHistory.length - 1;
  updateMappingEditorControls();
}

function undoMappingEdit() {
  if (state.mappingHistoryIndex <= 0) {
    return;
  }

  restoreMappingHistory(-1, t('mapping.status.undoDone'));
}

function redoMappingEdit() {
  if (state.mappingHistoryIndex >= state.mappingHistory.length - 1) {
    return;
  }

  restoreMappingHistory(1, t('mapping.status.redoDone'));
}

function restoreMappingHistory(delta, message) {
  const previous = selectedMappingHostProfile();
  state.mappingHistoryIndex += delta;
  state.mappingDraftRules = cloneJson(state.mappingHistory[state.mappingHistoryIndex]);
  const profile = selectedMappingHostProfile();
  if (state.mappingProfileSelectedName && !jsonEqual(previous, profile)) {
    if (profile) loadMappingHostProfileIntoForm(profile.name);
    else resetMappingProfileForm({ silent: true });
  }
  rerenderMappingDraft(message);
}

function rerenderMappingDraft(message = '') {
  renderRulesSourceStatuses();
  updateMappingEditor(message);
}

// Both screens publish the same draft. Recompute availability after runUiAction
// restores the button, since saving or reloading can make the draft clean.
async function runRulesAction(selector, action, statusSelector, reload = false) {
  if (state.rulesActionPending) return;
  if (reload && mappingDraftDiffersFromActiveRules() && !window.confirm(t('eventRoutes.reloadConfirm'))) return;
  state.rulesActionPending = true;
  try {
    updateRulesActions();
    await runUiAction($(selector), action, { statusSelector, success: false });
  } finally {
    state.rulesActionPending = false;
    updateRulesActions();
    if (statusSelector !== '#generalStatus') showGeneralStatus();
    if (statusSelector !== '#eventRoutesStatus') showEventRoutesStatus();
  }
}

function updateRulesActions() {
  const editable = canUseRules();
  const hasDraft = editable && state.mappingLoaded && Boolean(state.mappingDraftRules);
  const publishEnabled = state.currentRules?.publishEnabled === true;
  const busy = state.rulesActionPending;
  $('#loadMapping').disabled = busy;
  $('#loadProfiles').disabled = busy;
  $('#mappingUndo').disabled = busy || !hasDraft || state.mappingHistoryIndex <= 0;
  $('#mappingRedo').disabled = busy || !hasDraft || state.mappingHistoryIndex >= state.mappingHistory.length - 1;
  $('#mappingProfilesPanel').inert = busy;
  $('#mappingEditor').inert = busy;
  $('#controlSource option[value="draft"]').disabled = !hasDraft;
  $('#mappingPublish').disabled = busy || !hasDraft || !publishEnabled;
  $('#mappingRetryReload').disabled = busy || !state.mappingReloadPending || !publishEnabled;
  $('#eventRoutesPublish').hidden = !editable;
  const cannotPublish = busy || !hasDraft || !publishEnabled || !mappingDraftDiffersFromActiveRules();
  for (const view of ['general', 'eventRoutes']) {
    $(`#${view}Publish`).disabled = cannotPublish;
    $(`#${view}WriteNotice`).hidden = !hasDraft || publishEnabled;
    $(`#${view}Reload`).disabled = busy;
  }
  $('#mappingRenameHosts').checked = state.mappingDraftRules?.renameExistingHosts !== false;
  $('#mappingRenameHosts').disabled = busy || !hasDraft;
  renderGeneralStrategies(busy || !hasDraft);
  renderEventRoutes();
}

function strategyLabel(mode) {
  return t('strategy.' + (['firstMatch', 'allMatches'].includes(mode) ? mode : 'invalid'));
}

function strategyControl(container, type, value, inherited) {
  let select = container.querySelector(`[data-strategy="${type.key}"]`);
  if (!select) {
    const label = document.createElement('label');
    select = document.createElement('select');
    select.dataset.strategy = type.key;
    label.append(el('span', '', ''), select);
    container.append(label);
  }
  select.previousElementSibling.textContent = t('strategy.' + type.key);
  const choices = type.single ? ['firstMatch'] : ['allMatches', 'firstMatch'];
  if (inherited && !type.single) choices.unshift('');
  if (!choices.includes(value)) choices.push(value);
  select.replaceChildren(...choices.map(mode => new Option(
    mode === '' ? tf('strategy.inherit', { mode: inherited }) : strategyLabel(mode), mode
  )));
  select.value = value;
  return select;
}

function renderGeneralStrategies(disabled) {
  const rules = currentMappingRules();
  for (const type of strategyTypes) {
    const mode = resolveStrategy(rules, null, type.key);
    strategyControl($('#generalStrategies'), type, mode).disabled = disabled || type.single;
  }
}

function changeGeneralStrategy(event) {
  const select = event.target;
  if (select.disabled || !canUseRules() || !state.mappingDraftRules) return;
  const key = select.dataset.strategy;
  const rules = cloneJson(state.mappingDraftRules);
  rules.selectionStrategies ??= {};
  const original = state.currentRules?.content?.selectionStrategies;
  if (select.value === 'allMatches' && !Object.hasOwn(original ?? {}, key)) {
    delete rules.selectionStrategies[key];
    if (!Object.keys(rules.selectionStrategies).length && !original) delete rules.selectionStrategies;
  } else {
    rules.selectionStrategies[key] = select.value;
  }
  pushMappingHistory(rules);
  rerenderMappingDraft();
  showGeneralStatus();
}

function renderProfileStrategies(reset = false) {
  const profile = selectedMappingHostProfile();
  const rules = currentMappingRules();
  const container = $('#profileStrategies');
  const snapshot = JSON.stringify([profile?.name, profile?.selectionStrategies, profile?.hostLifecycle]);
  // Keep unsaved overrides when another profile form control refreshes the options.
  const keep = !reset && container.dataset.snapshot === snapshot;
  const previous = keep ? readProfileStrategies() : profile?.selectionStrategies;
  const renderKey = JSON.stringify([snapshot, rules.selectionStrategies, resolveLifecycle(rules), state.language, Boolean(state.mappingDraftRules)]);
  if (keep && container.dataset.renderKey === renderKey) return;
  renderLifecycle($('#profileLifecycle'), rules, keep ? readProfileLifecycle() : profile?.hostLifecycle ?? {}, true);
  container.dataset.snapshot = snapshot;
  container.dataset.renderKey = renderKey;
  for (const type of strategyTypes) {
    if (type.single) continue;
    const inherited = strategyLabel(resolveStrategy(rules, null, type.key));
    const select = strategyControl(container, type, previous?.[type.key] ?? '', inherited);
    select.disabled = !state.mappingDraftRules;
  }
  updateProfileStrategyCount();
}

function readProfileStrategies() {
  return Object.fromEntries($$('#profileStrategies select').filter(select => select.value)
    .map(select => [select.dataset.strategy, select.value]));
}

function updateProfileStrategyCount() {
  $('#profileStrategyCount').textContent = tf('strategy.count', { count: Object.keys(readProfileStrategies()).length });
}

function saveProfileStrategies(profile) {
  const lifecycle = readProfileLifecycle();
  if (Object.keys(lifecycle).length) profile.hostLifecycle = lifecycle;
  else delete profile.hostLifecycle;
  const overrides = readProfileStrategies();
  for (const type of strategyTypes) {
    if (!type.single && profile.selectionStrategies) delete profile.selectionStrategies[type.key];
  }
  const values = { ...profile.selectionStrategies, ...overrides };
  if (Object.keys(values).length) profile.selectionStrategies = values;
  else delete profile.selectionStrategies;
}

function updateRuleStrategy() {
  const output = $('#ruleStrategy');
  const type = strategyTypes.find(type => type.key === $('#mappingEditTargetType').value);
  const profile = selectedMappingRuleProfile();
  if (!type || !profile) {
    output.textContent = type ? t('mapping.option.chooseRuleProfile') : t('strategy.pending');
    return;
  }
  const origin = type.single ? 'fixed' : profile.selectionStrategies?.[type.key] ? 'profile' : 'global';
  const mode = resolveStrategy(currentMappingRules(), profile, type.key);
  output.replaceChildren(el('strong', '', strategyLabel(mode)), el('small', '', t('strategy.' + origin)));
}

function showGeneralStatus() {
  setActionStatus($('#generalStatus'), mappingDraftDiffersFromActiveRules() ? t('eventRoutes.draftChanged') : '');
}

async function loadGeneralRules(reload = false) {
  if (reload || !state.mappingLoaded) await loadMapping({ throwOnError: true });
  showGeneralStatus();
}

function readProfileLifecycle() {
  return Object.fromEntries($$('#profileLifecycle select').filter(control => control.value)
    .map(control => [control.dataset.lifecycle, control.value]));
}

function renderLifecycle(container, rules, values, profile, disabled = !state.mappingDraftRules) {
  const global = resolveLifecycle(rules);
  container.replaceChildren(...lifecycleKeys.map(key => {
    const label = document.createElement('label');
    const select = document.createElement('select');
    select.dataset.lifecycle = key;
    select.disabled = disabled;
    if (profile) select.add(new Option(tf('strategy.inherit', { mode: t('lifecycle.' + global[key]) }), ''));
    for (const action of lifecycleActions) select.add(new Option(t('lifecycle.' + action), action));
    select.value = values[key] ?? '';
    if (!profile) select.addEventListener('change', () => {
      const draft = cloneJson(state.mappingDraftRules);
      draft.hostLifecycle = { ...resolveLifecycle(draft), [key]: select.value };
      if (!state.currentRules?.content?.hostLifecycle && jsonEqual(draft.hostLifecycle, resolveLifecycle(state.currentRules?.content)))
        delete draft.hostLifecycle;
      pushMappingHistory(draft);
      rerenderMappingDraft();
      showEventRoutesStatus();
    });
    label.append(el('span', '', t('lifecycle.' + key)), select);
    return label;
  }));
}

function lifecycleTable(container, headers) {
  const table = document.createElement('table');
  const row = table.createTHead().insertRow();
  for (const title of headers) row.append(el('th', '', title));
  container.replaceChildren(table);
  return table.createTBody();
}

function renderLifecyclePolicies(rules) {
  const body = lifecycleTable($('#lifecyclePolicies'), ['profile', 'matches', ...lifecycleKeys].map(key => t('lifecycle.' + key)));
  for (const profile of rules.hostProfiles ?? []) {
    const policy = resolveLifecycle(rules, profile);
    const row = body.insertRow();
    row.insertCell().textContent = profile.name;
    if (profile.enabled === false) {
      const cell = row.insertCell();
      cell.colSpan = 3;
      cell.textContent = t('lifecycle.inactive');
      continue;
    }
    const templates = (rules.templateSelectionRules ?? []).some(rule => rule.enabled !== false
      && sameNormalized(requiredHostProfileName(rule), profile.name));
    const update = rules.eventRoutingRules?.some(route => route.eventType?.toLowerCase() === 'update' && route.publish !== false);
    row.insertCell().textContent = t(templates ? 'lifecycle.apply' : 'lifecycle.noTemplates');
    for (const key of lifecycleKeys) {
      if (key === 'onNoMatch' && !update) {
        row.insertCell().textContent = t('lifecycle.noUpdate');
        continue;
      }
      const action = t('lifecycle.' + policy[key]);
      const inherit = profile.hostLifecycle?.[key] ? action : tf('strategy.inherit', { mode: action });
      row.insertCell().textContent = inherit + (key === 'onNoMatch' && policy[key] === 'delete' ? ' (' + t('lifecycle.approval') + ')' : '');
    }
  }
}

async function loadLifecycleRequests(offset) {
  const generation = ++lifecycleLoad;
  const status = $('#lifecycleStatus');
  const container = $('#lifecycleRequests');
  clear(container);
  $('#lifecyclePrev').hidden = $('#lifecycleNext').hidden = true;
  try {
    const data = await api('/api/dependencies/lifecycle?offset=' + offset);
    if (generation !== lifecycleLoad) return;
    lifecycleOffset = offset;
    $('#lifecyclePrev').hidden = !offset;
    $('#lifecycleNext').hidden = !data.more;
    setActionStatus(status, data.items?.length ? tf('lifecycle.pendingCount', { count: data.pending }) : t('lifecycle.empty'));
    if (!data.items?.length) return;
    const body = lifecycleTable(container, [t('lifecycle.ci'), t('lifecycle.profile'), 'Zabbix', t('lifecycle.reason'), t('lifecycle.status'), '']);
    for (const item of data.items) {
      const row = body.insertRow();
      const host = item.host + ' (#' + item.hostId + ')';
      for (const text of [item.className + ' #' + item.card, item.profile, host, t('lifecycle.' + item.reason), t('lifecycle.' + item.status)])
        row.insertCell().textContent = text;
      const actions = row.insertCell();
      if (item.status !== 'pending' || !['admin','administrator'].includes(currentRole())) continue;
      for (const command of ['approve', 'cancel']) {
        const button = el('button', command === 'approve' ? 'danger' : 'secondary', t('lifecycle.' + command));
        button.type = 'button';
        button.onclick = async () => {
          if (command === 'approve' && !window.confirm(tf('lifecycle.confirmHost', { host }))) return;
          actions.inert = true;
          try {
            await api('/api/dependencies/lifecycle/' + command, { method: 'POST', body: { operationId: item.operationId } });
            await loadLifecycleRequests(offset);
          } catch (error) {
            actions.inert = false;
            setActionStatus(status, error.message, 'error');
          }
        };
        actions.append(button);
      }
    }
  } catch (error) {
    if (generation === lifecycleLoad) setActionStatus(status, error.message, 'warning');
  }
}

function renderEventRoutes() {
  const container = $('#eventRoutesList');
  if (!container) return;
  const rules = canUseRules() && state.mappingLoaded ? state.mappingDraftRules : null;
  const routes = !rules ? state.activeEventRoutes?.routes ?? [] : ['create', 'update', 'delete'].map(eventType => {
    const matches = (rules?.eventRoutingRules ?? []).filter(route => String(route.eventType ?? '').toLowerCase() === eventType);
    return { eventType, present: matches.length === 1, enabled: matches.length === 1 && matches[0].publish !== false, method: matches[0]?.method ?? '' };
  });
  const current = rules ?? state.activeEventRoutes;
  renderLifecycle($('#globalLifecycle'), current, resolveLifecycle(current), false, !rules || state.rulesActionPending);
  container.replaceChildren(...routes.filter(route => route.eventType !== 'delete').map(route => {
    const row = document.createElement('tr');
    const eventCell = document.createElement('td');
    const methodCell = document.createElement('td');
    const controlCell = document.createElement('td');
    eventCell.textContent = t(`eventRoutes.${route.eventType}`);
    methodCell.textContent = route.eventType === 'update' && route.method === 'host.update'
      ? 'host.update / host.create' : route.method || '-';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = route.enabled;
    checkbox.disabled = state.rulesActionPending || !rules || !route.present;
    checkbox.setAttribute('aria-label', `${route.eventType} -> ${route.method || '-'}`);
    checkbox.addEventListener('change', () => changeEventRoute(route.eventType, checkbox.checked));
    controlCell.append(checkbox);
    if (!route.present) controlCell.append(document.createTextNode(` ${t('eventRoutes.missing')}`));
    row.append(eventCell, methodCell, controlCell);
    return row;
  }));
}

function showEventRoutesStatus() {
  const application = state.activeEventRoutes?.application;
  const messages = [];
  if (canUseRules() && mappingDraftDiffersFromActiveRules()) messages.push(t('eventRoutes.draftChanged'));
  if (application && !application.applied) {
    messages.push(tf('eventRoutes.unconfirmed', { reason: application.reason || 'rules_status_unavailable' }));
  }
  setActionStatus($('#eventRoutesStatus'), messages.join(' '), application && !application.applied ? 'warning' : 'info');
}

async function loadEventRoutes({ reload = false } = {}) {
  state.activeEventRoutes = await api('/api/rules/event-routes');
  if (canUseRules() && (reload || !state.mappingLoaded) && !await loadMapping()) {
    setActionStatus($('#eventRoutesStatus'), tf('eventRoutes.loadFailed', { error: $('#mappingLoadStatus')?.textContent ?? '' }), 'error');
    return;
  }
  showEventRoutesStatus();
}

function changeEventRoute(eventType, enabled) {
  if (!canUseRules() || !state.mappingDraftRules) return;
  const rules = cloneJson(state.mappingDraftRules);
  const matches = (rules.eventRoutingRules ?? []).filter(route => String(route.eventType ?? '').toLowerCase() === eventType);
  if (matches.length !== 1) { renderEventRoutes(); return; }

  // An omitted publish flag means enabled. Toggling back must not add a JSON change.
  const original = state.currentRules?.content?.eventRoutingRules?.find(route => String(route.eventType).toLowerCase() === eventType);
  if (enabled && original && !Object.hasOwn(original, 'publish')) delete matches[0].publish;
  else matches[0].publish = enabled;
  const activeProfiles = (rules.hostProfiles ?? []).filter(profile => profile.enabled !== false);
  const routeEnabled = name => (rules.eventRoutingRules ?? []).some(route => String(route.eventType ?? '').toLowerCase() === name && route.publish !== false);
  let error = '';
  if (activeProfiles.length && !routeEnabled('create') && !routeEnabled('update')) error = t('eventRoutes.routeRequired');
  if (error) {
    setActionStatus($('#eventRoutesStatus'), error, 'warning');
    renderEventRoutes();
    return;
  }
  pushMappingHistory(rules);
  rerenderMappingDraft();
  showEventRoutesStatus();
}

async function publishSharedRules(statusSelector) {
  const status = $(statusSelector);
  const before = JSON.stringify(state.currentRules?.content?.eventRoutingRules ?? []);
  const current = state.currentRules?.content ?? {};
  const draft = state.mappingDraftRules ?? {};
  const sections = [...new Set([...Object.keys(current), ...Object.keys(draft)])].filter(key => !jsonEqual(current[key], draft[key]));
  if (sections.length && !window.confirm(tf('eventRoutes.draftConfirm', { sections: sections.join(', ') }))) {
    setActionStatus(status, t('eventRoutes.cancelled'), 'warning');
    return null;
  }
  const result = await publishMappingDraft();
  if (result?.cancelled) {
    setActionStatus(status, t('eventRoutes.cancelled'), 'warning');
    return null;
  }
  const message = $('#mappingActionStatus').textContent;
  if (!result) {
    if (state.currentRules?.publishEnabled) setActionStatus(status, message, 'error');
    else setActionStatus(status, t('eventRoutes.draftChanged'));
    return null;
  }
  state.activeEventRoutes = { application: { applied: result.applied, reason: result.converterStatus?.reason } };
  setActionStatus(status, result.applied ? message : tf('eventRoutes.savedNotApplied', { details: message }),
    result.applied ? 'success' : 'warning');
  if (result?.applied && before !== JSON.stringify(state.currentRules?.content?.eventRoutingRules ?? [])
      && window.confirm(t('eventRoutes.webhooksConfirm'))) {
    showView('webhooks');
    await analyzeCmdbuildWebhooks();
  }
  return result;
}

async function readCmdbuildWebhookSnapshot() {
  const result = await api('/api/cmdbuild/webhooks');
  // Planning needs all occupied codes, but lifecycle rows must never expose related hooks.
  state.webhooksSnapshot = result.items ?? [];
  state.webhooksCurrent = state.webhooksSnapshot.filter(hook => !isDependencyWebhook(hook));
  state.webhooksLoaded = true;
  setSessionIndicator('webhooks', 'loaded', 'sessionTraffic.loaded');
  return result;
}

async function loadCmdbuildWebhooks() {
  const result = await readCmdbuildWebhookSnapshot();
  state.webhooksOperations = [];
  state.webhooksRequirements = [];
  state.webhooksHistory = [];
  state.webhooksHistoryIndex = -1;
  state.webhooksSelectedIndex = -1;
  state.webhooksDetailRow = { kind: '', index: -1 };
  renderWebhooks(tf('webhooks.statusLoaded', { count: state.webhooksCurrent.length }));
  return result;
}

async function analyzeCmdbuildWebhooks() {
  await loadRuntimeCapabilities();
  const saved = await api('/api/rules/current');
  setSessionIndicator(
    'gitRules',
    'read',
    saved.source === 'active' ? 'sessionTraffic.readActive' : saved.source === 'git' ? 'sessionTraffic.readGit' : 'sessionTraffic.readDisk',
    rulesVersionLabel(saved)
  );
  if (!state.webhooksLoaded) await readCmdbuildWebhookSnapshot();
  state.webhooksCmdbuildCatalog = await api('/api/cmdbuild/catalog');

  state.webhooksRequirements = buildWebhookRequirements(
    saved.content ?? {},
    state.webhooksCmdbuildCatalog ?? {}
  );
  let operations;
  try {
    operations = buildCmdbuildWebhookOperations(
      saved.content ?? {},
      state.webhooksCmdbuildCatalog ?? {},
      state.webhooksSnapshot
    );
  } catch (error) {
    if (error.message !== 'dependency_code_conflict') throw error;
    clearCmdbuildWebhookPlan();
    state.webhooksLoaded = false;
    throw new Error(t('dep.collision'));
  }
  initializeWebhooksHistory(operations);
  renderWebhooks(tf('webhooks.statusAnalyzed', { count: operations.length }));
  return operations;
}

function initializeWebhooksHistory(operations) {
  state.webhooksOperations = cloneJson(operations);
  state.webhooksHistory = [cloneJson(state.webhooksOperations)];
  state.webhooksHistoryIndex = 0;
  state.webhooksSelectedIndex = operations.length > 0 ? 0 : -1;
  state.webhooksDetailRow = operations.length > 0 ? { kind: 'operation', index: 0 } : { kind: '', index: -1 };
  updateWebhooksHistoryControls();
}

function pushWebhooksHistory(operations, message = '') {
  state.webhooksOperations = cloneJson(operations);
  state.webhooksHistory = state.webhooksHistory.slice(0, state.webhooksHistoryIndex + 1);
  state.webhooksHistory.push(cloneJson(state.webhooksOperations));
  state.webhooksHistoryIndex = state.webhooksHistory.length - 1;
  renderWebhooks(message);
}

function undoWebhooksEdit() {
  if (state.webhooksHistoryIndex <= 0) {
    return;
  }

  state.webhooksHistoryIndex -= 1;
  state.webhooksOperations = cloneJson(state.webhooksHistory[state.webhooksHistoryIndex]);
  renderWebhooks(t('mapping.status.undoDone'));
}

function redoWebhooksEdit() {
  if (state.webhooksHistoryIndex >= state.webhooksHistory.length - 1) {
    return;
  }

  state.webhooksHistoryIndex += 1;
  state.webhooksOperations = cloneJson(state.webhooksHistory[state.webhooksHistoryIndex]);
  renderWebhooks(t('mapping.status.redoDone'));
}

function updateWebhookOperationSelection(checkbox) {
  const index = Number(checkbox.dataset.webhookOperationIndex);
  if (!Number.isInteger(index) || !state.webhooksOperations[index]) {
    return;
  }

  const operations = cloneJson(state.webhooksOperations);
  operations[index].selected = checkbox.checked;
  state.webhooksSelectedIndex = index;
  pushWebhooksHistory(operations, t('webhooks.statusSelectionChanged'));
}

function setWebhookOperationsSelection(selected) {
  if (state.webhooksOperations.length === 0) {
    return;
  }

  const operations = state.webhooksOperations.map(operation => ({
    ...operation,
    selected
  }));
  pushWebhooksHistory(operations, t('webhooks.statusSelectionChanged'));
}

function updateWebhooksHistoryControls() {
  const hasPlan = state.webhooksHistoryIndex >= 0;
  const selectedCount = selectedWebhookOperations().length;
  const selectedDeleteCount = selectedWebhookDeleteOperations().length;
  $('#webhooksUndo').disabled = !hasPlan || state.webhooksHistoryIndex <= 0;
  $('#webhooksRedo').disabled = !hasPlan || state.webhooksHistoryIndex >= state.webhooksHistory.length - 1;
  $('#webhooksSaveAs').disabled = !hasPlan;
  $('#webhooksSyncAuthorization').disabled = !state.webhooksLoaded || state.webhooksCurrent.length === 0;
  $('#webhooksDeleteSelected').disabled = selectedDeleteCount === 0;
  $('#webhooksApplyCmdb').disabled = selectedCount === 0;
  $('#webhooksSelectAll').disabled = state.webhooksOperations.length === 0;
  $('#webhooksClear').disabled = state.webhooksOperations.length === 0;
}

function selectedWebhookOperations() {
  return state.webhooksOperations.filter(operation => operation.selected !== false);
}

function selectedWebhookDeleteOperations() {
  return selectedWebhookOperations().filter(operation => operation.action === 'delete');
}

function renderWebhooks(message = '') {
  renderWebhooksSummary();
  renderWebhooksOperations();
  renderSelectedWebhookDetails();
  updateWebhooksHistoryControls();
  const status = $('#webhooksStatus');
  if (status && message) {
    status.textContent = message;
  }
}

function renderWebhooksSummary() {
  const container = $('#webhooksSummary');
  clear(container);
  const counts = webhookOperationCounts(state.webhooksOperations);
  const selectedCount = selectedWebhookOperations().length;
  const hasPlan = state.webhooksHistoryIndex >= 0;
  const summaryText = state.webhooksOperations.length > 0
    ? tf('webhooks.summary', {
      current: state.webhooksCurrent.length,
      create: counts.create,
      update: counts.update,
      delete: counts.delete,
      selected: selectedCount
    })
    : hasPlan
      ? tf('webhooks.summaryEmpty', { current: state.webhooksCurrent.length })
      : state.webhooksCurrent.length > 0
        ? tf('webhooks.summaryLoaded', { current: state.webhooksCurrent.length })
        : t('webhooks.noData');
  container.append(el('div', 'validation-summary-line', summaryText));
  if (state.webhooksRequirements.length > 0) {
    container.append(el('div', 'validation-summary-detail', tf('webhooks.requirementsSummary', {
      classes: state.webhooksRequirements.length,
      fields: state.webhooksRequirements.reduce((total, item) => total + (item.fields?.length ?? 0), 0)
    })));
  }
  const missingPayloadFields = webhookMissingPayloadFields(state.webhooksOperations);
  if (missingPayloadFields.length > 0) {
    container.append(el('div', 'validation-summary-detail validation-issue-warning', tf('webhooks.missingPayloadFields', {
      items: formatWebhookMissingPayloadFields(missingPayloadFields)
    })));
  }
  container.append(el('div', 'validation-summary-detail', hasPlan
    ? state.webhooksOperations.length > 0
      ? t('webhooks.planDetails')
      : t('webhooks.noOperations')
    : state.webhooksCurrent.length > 0
      ? t('webhooks.currentDetailsHint')
      : t('webhooks.noData')));
}

function webhookOperationCounts(operations) {
  return operations.reduce((counts, operation) => {
    counts[operation.action] = (counts[operation.action] ?? 0) + 1;
    return counts;
  }, { create: 0, update: 0, delete: 0 });
}

function renderWebhooksOperations() {
  const tbody = $('#webhooksOperationsTable');
  clear(tbody);

  if (state.webhooksOperations.length === 0) {
    if (state.webhooksCurrent.length > 0) {
      state.webhooksCurrent.forEach((hook, index) => {
        const row = document.createElement('tr');
        row.dataset.currentWebhookIndex = String(index);
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.disabled = true;
        const selectedCell = el('td', 'webhook-check-cell', '');
        selectedCell.append(checkbox);
        row.append(
          selectedCell,
          webhookActionTableCell('current', index, t('webhooks.actionCurrent'), 'webhook-action'),
          el('td', '', hook.code ?? ''),
          el('td', '', hook.target ?? ''),
          el('td', '', `${zabbixEventTypeFromCmdbEvent(hook.event) || ''} / ${hook.event ?? ''}`),
          el('td', '', t('webhooks.reasonCurrent')),
          webhookPayloadButtonCell('current', index),
          webhookEditButtonCell('current', index)
        );
        tbody.append(row);
        if (isWebhookDetailRow('current', index)) {
          tbody.append(webhookDetailsTableRow('current', hook));
        }
        if (isWebhookPayloadExpanded('current', index)) {
          tbody.append(webhookPayloadRow('current', hook));
        }
      });
      return;
    }

    const row = document.createElement('tr');
    const cell = el('td', '', state.webhooksHistoryIndex >= 0 ? t('webhooks.noOperations') : t('webhooks.noData'));
    cell.colSpan = 8;
    row.append(cell);
    tbody.append(row);
    return;
  }

  state.webhooksOperations.forEach((operation, index) => {
    const row = document.createElement('tr');
    row.dataset.webhookOperationIndex = String(index);
    row.classList.toggle('webhook-operation-selected', index === state.webhooksSelectedIndex);

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'webhook-operation-checkbox';
    checkbox.checked = operation.selected !== false;
    checkbox.dataset.webhookOperationIndex = String(index);

    const selectedCell = el('td', 'webhook-check-cell', '');
    selectedCell.append(checkbox);
    row.append(
      selectedCell,
      webhookActionTableCell('operation', index, webhookActionLabel(operation.action), `webhook-action webhook-action-${operation.action}`),
      el('td', '', operation.code ?? ''),
      el('td', '', operation.target ?? ''),
      el('td', '', `${operation.eventType ?? ''} / ${operation.event ?? ''}`),
      el('td', '', webhookOperationReason(operation)),
      webhookPayloadButtonCell('operation', index),
      webhookEditButtonCell('operation', index)
    );
    tbody.append(row);
    if (isWebhookDetailRow('operation', index)) {
      tbody.append(webhookDetailsTableRow('operation', operation));
    }
    if (isWebhookPayloadExpanded('operation', index)) {
      tbody.append(webhookPayloadRow('operation', operation));
    }
  });
}

function renderWebhookOperationDetails(index) {
  const details = $('#webhooksDetails');
  if (!details) {
    return;
  }
  clear(details);

  if (!Number.isInteger(index) || !state.webhooksOperations[index]) {
    state.webhooksSelectedIndex = -1;
    if (state.webhooksCurrent.length > 0) {
      details.append(webhookDetailsNode('summary', {
        note: t('webhooks.currentDetailsHint'),
        currentWebhooks: state.webhooksCurrent
      }));
      return;
    }
    details.textContent = t('webhooks.detailsHint');
    return;
  }

  state.webhooksSelectedIndex = index;
  $$('#webhooksOperationsTable tr[data-webhook-operation-index]').forEach(row => {
    row.classList.toggle('webhook-operation-selected', Number(row.dataset.webhookOperationIndex) === index);
  });
  const operation = state.webhooksOperations[index];
  details.append(webhookDetailsNode('operation', operation));
}

function renderSelectedWebhookDetails() {
  if (state.webhooksDetailRow.kind === 'current') {
    renderCurrentWebhookDetails(state.webhooksDetailRow.index);
    return;
  }
  renderWebhookOperationDetails(
    state.webhooksDetailRow.kind === 'operation'
      ? state.webhooksDetailRow.index
      : state.webhooksSelectedIndex
  );
}

function webhookActionTableCell(kind, index, text, className) {
  const cell = el('td', className, text);
  cell.dataset.webhookDetailKind = kind;
  cell.dataset.webhookIndex = String(index);
  return cell;
}

function toggleWebhookDetails(kind, index) {
  const same = state.webhooksDetailRow.kind === kind && state.webhooksDetailRow.index === index;
  state.webhooksDetailRow = same ? { kind: '', index: -1 } : { kind, index };
  if (!same && kind === 'operation') {
    state.webhooksSelectedIndex = index;
  }
  renderWebhooks();
}

function isWebhookDetailRow(kind, index) {
  return state.webhooksDetailRow.kind === kind && state.webhooksDetailRow.index === index;
}

function webhookDetailsTableRow(kind, item) {
  const row = document.createElement('tr');
  row.className = 'webhook-details-row';
  const cell = el('td', '', '');
  cell.colSpan = 8;
  cell.append(webhookDetailsNode(kind, item));
  row.append(cell);
  return row;
}

function webhookDetailsNode(kind, item) {
  const wrapper = el('div', 'webhook-details-inline', '');
  if (kind === 'operation') {
    const operation = item ?? {};
    const nodes = [
      webhookDetailLine('current', `${webhookActionLabel(operation.action)} | ${operation.code ?? ''} | ${webhookOperationReason(operation)}`),
      webhookDetailLine('current', `diff: ${(operation.diff ?? []).join(', ') || '-'}`),
      webhookPayloadNode('operation', operation)
    ];
    if (operation.current) {
      nodes.push(webhookJsonSection(operation.action === 'delete' ? 'deleted' : 'current', 'current', operation.current));
    }
    if (operation.desired) {
      nodes.push(webhookJsonSection('added', 'desired', operation.desired));
    }
    if (operation.webhookRequirements?.length) {
      nodes.push(webhookJsonSection('current', 'webhook requirements from rules', operation.webhookRequirements));
    }
    if (operation.missingPayloadRequirements?.length) {
      nodes.push(webhookJsonSection('added', 'missing payload requirements', operation.missingPayloadRequirements));
    }
    wrapper.append(...nodes);
    return wrapper;
  }

  if (kind === 'current') {
    wrapper.append(
      webhookDetailLine('current', `${item?.code ?? ''} | ${item?.target ?? ''} | ${item?.event ?? ''}`),
      webhookPayloadNode('current', item),
      webhookJsonSection('current', 'current', item)
    );
    return wrapper;
  }

  wrapper.append(webhookJsonSection('current', 'details', item));
  return wrapper;
}

function webhookJsonSection(status, title, value) {
  const section = el('div', `webhook-details-json webhook-payload-${status}`, '');
  section.append(
    el('div', 'webhook-details-json-title', title),
    el('pre', '', JSON.stringify(value ?? null, null, 2))
  );
  return section;
}

function webhookDetailLine(status, text) {
  return el('div', `webhook-detail-line webhook-payload-${status}`, text);
}

function webhookPayloadButtonCell(kind, index) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary webhook-row-button';
  button.dataset.webhookExpandKind = kind;
  button.dataset.webhookIndex = String(index);
  button.textContent = isWebhookPayloadExpanded(kind, index)
    ? t('webhooks.collapsePayload')
    : t('webhooks.expandPayload');
  const cell = el('td', '', '');
  cell.append(button);
  return cell;
}

function webhookEditButtonCell(kind, index) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary webhook-row-button';
  button.dataset.webhookEditKind = kind;
  button.dataset.webhookIndex = String(index);
  button.textContent = t('webhooks.edit');
  const cell = el('td', '', '');
  cell.append(button);
  return cell;
}

function isWebhookPayloadExpanded(kind, index) {
  return Boolean(state.webhooksExpandedRows?.[webhookExpandedBucket(kind)]?.[String(index)]);
}

function toggleWebhookPayload(kind, index) {
  const bucket = webhookExpandedBucket(kind);
  state.webhooksExpandedRows[bucket] = {
    ...(state.webhooksExpandedRows[bucket] ?? {}),
    [String(index)]: !isWebhookPayloadExpanded(kind, index)
  };
  renderWebhooks();
}

function webhookExpandedBucket(kind) {
  return kind === 'current' ? 'current' : 'operations';
}

function webhookPayloadRow(kind, item) {
  const row = document.createElement('tr');
  row.className = 'webhook-payload-row';
  const cell = el('td', '', '');
  cell.colSpan = 8;
  cell.append(webhookPayloadNode(kind, item));
  row.append(cell);
  return row;
}

function webhookPayloadNode(kind, item) {
  const wrapper = el('div', 'webhook-payload-box', '');
  const title = el('div', 'webhook-payload-title', t('webhooks.payload'));
  const lines = el('div', 'webhook-payload-lines', '');
  const payloadLines = kind === 'current'
    ? currentWebhookPayloadLines(item)
    : operationWebhookPayloadLines(item);
  if (payloadLines.length === 0) {
    lines.append(el('div', 'webhook-payload-line webhook-payload-current', t('webhooks.payloadEmpty')));
  } else {
    for (const line of payloadLines) {
      lines.append(webhookPayloadLineNode(line));
    }
  }
  wrapper.append(title, lines);
  return wrapper;
}

function currentWebhookPayloadLines(hook) {
  const body = plainObjectOrEmpty(hook?.body);
  return Object.keys(body)
    .sort(compareText)
    .map(key => ({ status: 'current', key, value: body[key] }));
}

function operationWebhookPayloadLines(operation) {
  if (operation.action === 'create') {
    return Object.keys(plainObjectOrEmpty(operation.desired?.body))
      .sort(compareText)
      .map(key => ({ status: 'added', key, value: operation.desired.body[key] }));
  }
  if (operation.action === 'delete') {
    return Object.keys(plainObjectOrEmpty(operation.current?.body))
      .sort(compareText)
      .map(key => ({ status: 'deleted', key, value: operation.current.body[key] }));
  }

  const currentBody = plainObjectOrEmpty(operation.current?.body);
  const desiredBody = plainObjectOrEmpty(operation.desired?.body);
  const lines = [];
  for (const key of uniqueTokens([...Object.keys(currentBody), ...Object.keys(desiredBody)]).sort(compareText)) {
    const hasCurrent = Object.prototype.hasOwnProperty.call(currentBody, key);
    const hasDesired = Object.prototype.hasOwnProperty.call(desiredBody, key);
    if (hasCurrent && !hasDesired) {
      lines.push({ status: 'deleted', key, value: currentBody[key] });
    } else if (!hasCurrent && hasDesired) {
      lines.push({ status: 'added', key, value: desiredBody[key] });
    } else if (stableJson(currentBody[key]) !== stableJson(desiredBody[key])) {
      lines.push({ status: 'deleted', key, value: currentBody[key] });
      lines.push({ status: 'added', key, value: desiredBody[key] });
    } else {
      lines.push({ status: 'current', key, value: currentBody[key] });
    }
  }
  return lines;
}

function webhookPayloadLineNode(line) {
  const node = el('div', `webhook-payload-line webhook-payload-${line.status}`, '');
  const marker = {
    added: '+',
    deleted: '-',
    current: ' '
  }[line.status] ?? ' ';
  const label = {
    added: t('webhooks.payloadAdded'),
    deleted: t('webhooks.payloadDeleted'),
    current: t('webhooks.payloadCurrent')
  }[line.status] ?? '';
  node.textContent = `${marker} ${line.key}: ${formatWebhookPayloadValue(line.value)}  ${label}`;
  return node;
}

function formatWebhookPayloadValue(value) {
  return value && typeof value === 'object'
    ? stableJson(value)
    : JSON.stringify(value);
}

function renderCurrentWebhookDetails(index) {
  const details = $('#webhooksDetails');
  if (!details) {
    return;
  }
  clear(details);

  $$('#webhooksOperationsTable tr[data-current-webhook-index]').forEach(row => {
    row.classList.toggle('webhook-operation-selected', Number(row.dataset.currentWebhookIndex) === index);
  });

  const hook = state.webhooksCurrent[index];
  details.append(hook
    ? webhookDetailsNode('current', hook)
    : webhookDetailsNode('summary', {
      note: t('webhooks.currentDetailsHint'),
      currentWebhooks: state.webhooksCurrent
    }));
}

function openWebhookEditDialog(kind, index) {
  const item = webhookEditableItem(kind, index);
  if (!item) {
    return;
  }

  state.webhookEditDialog = { kind, index };
  $('#webhookEditJson').value = JSON.stringify(item, null, 2);
  $('#webhookEditError').textContent = '';
  $('#webhookEditDialog').classList.remove('hidden');
}

function webhookEditableItem(kind, index) {
  if (kind === 'current') {
    return cloneJson(state.webhooksCurrent[index]);
  }

  const operation = state.webhooksOperations[index];
  if (!operation) {
    return null;
  }

  return cloneJson(operation.desired ?? operation.current ?? {});
}

function closeWebhookEditDialog() {
  state.webhookEditDialog = null;
  $('#webhookEditDialog')?.classList.add('hidden');
  $('#webhookEditError').textContent = '';
}

function applyWebhookEditDialog() {
  const dialog = state.webhookEditDialog;
  if (!dialog) {
    return;
  }

  let edited;
  try {
    edited = normalizeWebhookItem(JSON.parse($('#webhookEditJson').value));
  } catch (error) {
    $('#webhookEditError').textContent = tf('webhooks.invalidJson', {
      message: error instanceof Error ? error.message : 'invalid JSON'
    });
    return;
  }

  if (isDependencyWebhook(edited)) {
    $('#webhookEditError').textContent = t('dep.reserved');
    return;
  }
  if (!edited.code) {
    $('#webhookEditError').textContent = tf('webhooks.invalidJson', {
      message: 'code is required'
    });
    return;
  }

  const operations = cloneJson(state.webhooksOperations);
  if (dialog.kind === 'current') {
    const current = normalizeWebhookItem(state.webhooksCurrent[dialog.index] ?? {});
    upsertWebhookEditOperation(operations, current, edited);
  } else {
    const operation = operations[dialog.index];
    if (!operation) {
      closeWebhookEditDialog();
      return;
    }

    operations[dialog.index] = editedWebhookOperation(operation, edited);
    state.webhooksSelectedIndex = dialog.index;
  }

  closeWebhookEditDialog();
  pushWebhooksHistory(operations, t('webhooks.statusEdited'));
}

function upsertWebhookEditOperation(operations, current, desired) {
  const operation = editedWebhookOperation({
    action: 'update',
    selected: true,
    current,
    desired
  }, desired);
  const existingIndex = operations.findIndex(item => normalizeWebhookCode(item.code) === normalizeWebhookCode(operation.code));
  if (existingIndex >= 0) {
    operations[existingIndex] = operation;
    state.webhooksSelectedIndex = existingIndex;
  } else {
    operations.push(operation);
    state.webhooksSelectedIndex = operations.length - 1;
  }
}

function editedWebhookOperation(operation, desired) {
  const current = normalizeWebhookItem(operation.current ?? desired);
  const action = operation.action === 'create' ? 'create' : 'update';
  return {
    ...operation,
    action,
    selected: true,
    code: desired.code,
    target: desired.target,
    event: desired.event,
    eventType: desired.eventType ?? zabbixEventTypeFromCmdbEvent(desired.event),
    reasonKey: action === 'create' ? 'webhooks.reasonMissing' : 'webhooks.reasonChanged',
    diff: action === 'create' ? [] : webhookDiffFields(current, desired),
    current: action === 'create' ? null : current,
    desired
  };
}

function webhookActionLabel(action) {
  return {
    create: t('webhooks.actionCreate'),
    update: t('webhooks.actionUpdate'),
    delete: t('webhooks.actionDelete')
  }[action] ?? action;
}

function webhookOperationReason(operation) {
  if (operation.reasonKey === 'webhooks.reasonChanged') {
    const missingPayloadFields = operationMissingWebhookPayloadFields(operation);
    if (missingPayloadFields.length > 0) {
      return tf('webhooks.reasonChangedMissingPayload', {
        fields: (operation.diff ?? []).join(', '),
        missing: missingPayloadFields.join(', ')
      });
    }
    return tf(operation.reasonKey, { fields: (operation.diff ?? []).join(', ') });
  }
  return t(operation.reasonKey ?? 'webhooks.reasonChanged');
}

function operationMissingWebhookPayloadFields(operation) {
  if (operation?.action !== 'update') {
    return [];
  }

  if (Array.isArray(operation.missingPayloadRequirements)) {
    return operation.missingPayloadRequirements
      .map(item => formatWebhookMissingPayloadRequirement(item))
      .sort(compareText);
  }

  const currentBody = plainObjectOrEmpty(operation.current?.body);
  const desiredBody = plainObjectOrEmpty(operation.desired?.body);
  return Object.keys(desiredBody)
    .filter(key => !Object.prototype.hasOwnProperty.call(currentBody, key))
    .sort(compareText);
}

function formatWebhookMissingPayloadRequirement(requirement) {
  const key = requirement?.payloadKey ?? '';
  const reasons = (requirement?.requiredByRules ?? []).filter(Boolean);
  return reasons.length > 0
    ? `${key} (${reasons.join(', ')})`
    : key;
}

function webhookMissingPayloadFields(operations) {
  return operations
    .map(operation => ({
      target: operation.target ?? '',
      eventType: operation.eventType ?? zabbixEventTypeFromCmdbEvent(operation.event),
      fields: operationMissingWebhookPayloadFields(operation)
    }))
    .filter(item => item.fields.length > 0);
}

function formatWebhookMissingPayloadFields(items) {
  const maxItems = 6;
  const visible = items.slice(0, maxItems).map(item =>
    `${item.target}/${item.eventType}: ${item.fields.join(', ')}`);
  if (items.length > maxItems) {
    visible.push(tf('webhooks.missingPayloadFieldsMore', { count: items.length - maxItems }));
  }
  return visible.join('; ');
}

async function saveWebhooksAsFile() {
  const plan = {
    generatedAt: new Date().toISOString(),
    rules: {
      name: state.currentRules?.name ?? state.currentRules?.content?.name ?? '',
      schemaVersion: state.currentRules?.schemaVersion ?? state.currentRules?.content?.schemaVersion ?? '',
      rulesVersion: state.currentRules?.rulesVersion ?? state.currentRules?.content?.rulesVersion ?? ''
    },
    managedPrefix: managedWebhookPrefix,
    note: 'This file is exported by the browser only. Apply to CMDBuild from the UI or review and apply manually.',
    operations: state.webhooksOperations
  };
  const content = `${JSON.stringify(redactWebhookSecrets(plan), null, 2)}\n`;
  const result = await saveTextAsFile(content, 'cmdbuild-webhooks-plan.json', 'CMDBuild webhooks plan', {
    'application/json': ['.json']
  });
  if (!result.cancelled) {
    toast(tf('toast.rulesFileSaved', { name: result.name }));
  }
  return result;
}

async function applyCmdbuildWebhooks() {
  const operations = selectedWebhookOperations();
  if (operations.length === 0) {
    toast(t('webhooks.confirmNoSelection'));
    return false;
  }

  if (!window.confirm(tf('webhooks.confirmApply', { count: operations.length }))) {
    return false;
  }

  let result;
  try {
    result = await api('/api/cmdbuild/webhooks/apply', { method: 'POST', body: { operations } });
  } catch (error) {
    if (error.payload?.error === 'webhook_operations_partial') {
      const completed = error.payload.results ?? [];
      state.webhooksOperations = [];
      state.webhooksHistory = [];
      state.webhooksHistoryIndex = -1;
      state.webhooksLoaded = false;
      renderWebhooks();
      const summary = completed.map(item => `${item.action}: ${item.code}`).join(', ') || '0';
      try { await loadCmdbuildWebhooks(); } catch { /* The old plan remains cleared. */ }
      error.message = `Частичное выполнение. Подтверждено: ${summary}. Проверьте список и повторно выполните анализ; результат следующей операции неизвестен.`;
    }
    throw error;
  }
  toast(tf('webhooks.statusApplied', { count: result.count ?? operations.length }));
  await loadCmdbuildWebhooks();
  await analyzeCmdbuildWebhooks();
  return result;
}

async function syncCmdbuildWebhookAuthorization() {
  if (!state.webhooksLoaded) {
    await loadCmdbuildWebhooks();
  }

  const ownedCount = state.webhooksCurrent.filter(isManagedWebhook).length;
  if (!window.confirm(tf('webhooks.confirmSyncAuthorization', { count: ownedCount }))) {
    return false;
  }

  const hadPlan = state.webhooksHistoryIndex >= 0;
  const result = await api('/api/cmdbuild/webhooks/sync-authorization', {
    method: 'POST',
    body: {}
  });
  toast(tf(result.failed > 0 ? 'webhooks.statusAuthorizationIncomplete' : 'webhooks.statusAuthorizationSynced', {
    count: result.count ?? 0,
    skipped: result.skipped ?? 0,
    failed: result.failed ?? 0
  }));
  await loadCmdbuildWebhooks();
  if (hadPlan) {
    await analyzeCmdbuildWebhooks();
  }
  return result;
}

async function deleteSelectedCmdbuildWebhooks() {
  const operations = selectedWebhookDeleteOperations();
  if (operations.length === 0) {
    toast(t('webhooks.confirmNoDeleteSelection'));
    return false;
  }

  if (!window.confirm(tf('webhooks.confirmDeleteSelected', { count: operations.length }))) {
    return false;
  }

  const result = await api('/api/cmdbuild/webhooks/apply', {
    method: 'POST',
    body: { operations }
  });
  toast(tf('webhooks.statusDeleted', { count: result.count ?? operations.length }));
  await loadCmdbuildWebhooks();
  await analyzeCmdbuildWebhooks();
  return result;
}

function buildCmdbuildWebhookOperations(rules, cmdbuildCatalog, currentHooks) {
  return buildCmdbuildWebhookOperationsFromRequirements(rules, cmdbuildCatalog, currentHooks, {
    managedPrefix: managedWebhookPrefix,
    defaultUrl: configuredCmdbuildWebhookTargetUrl()
  });
}

function buildDesiredCmdbuildWebhooks(rules, cmdbuildCatalog, currentHooks) {
  return buildDesiredCmdbuildWebhooksFromRequirements(rules, cmdbuildCatalog, currentHooks, {
    managedPrefix: managedWebhookPrefix,
    defaultUrl: configuredCmdbuildWebhookTargetUrl()
  });
}

function configuredCmdbuildWebhookTargetUrl() {
  const targetUrl = String(state.runtimeSettings?.cmdbuild?.webhookTargetUrl ?? '').trim();
  if (!targetUrl) {
    throw new Error(t('webhooks.targetNotConfigured'));
  }
  return targetUrl;
}

function normalizeWebhookTargetUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

function clearCmdbuildWebhookPlan() {
  state.webhooksOperations = [];
  state.webhooksRequirements = [];
  state.webhooksHistory = [];
  state.webhooksHistoryIndex = -1;
  state.webhooksSelectedIndex = -1;
  state.webhooksDetailRow = { kind: '', index: -1 };
  if (state.webhooksLoaded) {
    renderWebhooks(t('webhooks.summaryLoaded'));
  }
}

function normalizeWebhookItem(item = {}) {
  return {
    _id: item._id ?? item.id ?? item.code ?? '',
    id: item.id ?? item._id ?? item.code ?? '',
    code: item.code ?? item._id ?? item.id ?? '',
    description: item.description ?? '',
    event: item.event ?? '',
    eventType: item.eventType ?? zabbixEventTypeFromCmdbEvent(item.event),
    target: item.target ?? '',
    method: String(item.method ?? 'post').toLowerCase(),
    url: item.url ?? '',
    headers: plainObjectOrEmpty(item.headers),
    body: plainObjectOrEmpty(item.body),
    language: item.language ?? '',
    active: item.active !== false,
    raw: item.raw ?? undefined
  };
}

function plainObjectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeWebhookCode(code) {
  return normalizeRuleName(code);
}

function isManagedWebhook(hook) {
  return String(hook?.code ?? '').startsWith(managedWebhookPrefix);
}

function webhookDiffFields(current, desired) {
  const currentComparable = webhookComparable(current);
  const desiredComparable = webhookComparable(desired);
  return Object.keys(desiredComparable).filter(key => stableJson(currentComparable[key]) !== stableJson(desiredComparable[key]));
}

function webhookComparable(hook) {
  const normalized = normalizeWebhookItem(hook);
  return {
    description: normalized.description,
    event: normalized.event,
    target: normalized.target,
    method: normalized.method,
    url: normalized.url,
    headers: webhookComparableHeaders(normalized.headers),
    body: normalized.body,
    language: normalized.language,
    active: normalized.active
  };
}

function webhookComparableHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers)
    .filter(([key]) => String(key).toLowerCase() !== 'authorization'));
}

function currentWebhookPlaceholderPrefix(hook) {
  const values = [];
  collectWebhookBodyValues(hook?.body, values);
  for (const value of values) {
    const match = String(value).match(/^\{([^}:]+):[^}]+\}$/);
    if (match?.[1]) {
      return match[1];
    }
  }
  return '';
}

function collectWebhookBodyValues(value, result) {
  if (Array.isArray(value)) {
    value.forEach(item => collectWebhookBodyValues(item, result));
    return;
  }
  if (value && typeof value === 'object') {
    Object.values(value).forEach(item => collectWebhookBodyValues(item, result));
    return;
  }
  result.push(value);
}

function zabbixEventTypeFromCmdbEvent(eventName) {
  const text = String(eventName ?? '').toLowerCase();
  if (text.includes('create')) {
    return 'create';
  }
  if (text.includes('update')) {
    return 'update';
  }
  if (text.includes('delete')) {
    return 'delete';
  }
  return text.replace(/^card_/, '').replace(/_after$/, '') || '';
}

function updateMappingEditorControls() {
  const hasDraft = Boolean(state.mappingDraftRules);
  const editMode = state.mappingMode === 'edit';
  const action = $('#mappingEditAction')?.value ?? state.mappingEditAction ?? 'add';
  state.mappingEditAction = action;
  updateRulesActions();
  $('#mappingSaveAs').disabled = !hasDraft;
  $('#mappingRetryReload').classList.toggle('hidden', !state.mappingReloadPending);
  $('#mapping')?.classList.toggle('mapping-edit-mode', editMode);
  $('#mappingEditor')?.classList.toggle('hidden', !editMode);
  $('#mappingAddPanel')?.classList.toggle('hidden', !editMode || !['add', 'modify'].includes(action));
  $('#mappingModifyRuleField')?.classList.toggle('hidden', !editMode || action !== 'modify');
  $$('#mappingRuleTree .mapping-delete-only').forEach(node => node.classList.toggle('hidden', action !== 'delete'));
  $('#mappingResetForm')?.classList.toggle('hidden', !editMode || !['add', 'modify'].includes(action));
  if ($('#mappingAddRule')) {
    $('#mappingAddRule').textContent = action === 'modify'
      ? t('mapping.saveRuleChanges')
      : t('mapping.addRule');
  }
  if ($('#mappingDeleteView') && $('#mappingDeleteView').value !== state.mappingDeleteView) {
    $('#mappingDeleteView').value = state.mappingDeleteView;
  }
  updateMappingDeleteControls();
  updateMappingEditorFormState();
}

function updateMappingEditor(message = '') {
  updateMappingEditorControls();
  if (state.mappingMode !== 'edit') {
    return;
  }

  updateMappingProfilesPanel();
  populateMappingRuleProfiles();
  populateMappingEditorClasses();
  populateMappingEditorStructures();
  if (state.mappingEditAction === 'modify') {
    populateMappingModifyRules();
    if ($('#mappingModifyRule').value) {
      loadSelectedMappingRuleIntoEditor({ silent: true });
      populateMappingEditorStructures({
        selectedValue: $('#mappingEditTargetType').value,
        fieldValue: state.mappingModifyFieldValue || $('#mappingEditField').value
      });
    } else {
      clearMappingEditorRuleForm();
      populateMappingModifyFilterControls({ autoSelect: false });
      renderMappingRuleTree();
      updateMappingEditorSuggestedName();
      setMappingEditorStatusForDraft(message || t('mapping.status.modifyStart'));
      updateMappingEditorFormState();
      return;
    }
  }
  populateMappingEditorFields();
  populateMappingEditorTargets();
  updateMappingStringTemplateControls();
  renderMappingRuleTree();
  updateMappingEditorSuggestedName();
  setMappingEditorStatusForDraft(message || t('mapping.status.beforeSave'));
  updateMappingEditorFormState();
}

function refreshMappingEditorLocalizedControls() {
  const selectedRule = $('#mappingModifyRule')?.value ?? '';
  const selectedField = $('#mappingEditField')?.value ?? '';
  const selectedType = $('#mappingEditTargetType')?.value ?? '';
  const selectedTarget = $('#mappingEditZabbixObject')?.value ?? '';

  if (state.mappingEditAction === 'delete') {
    updateMappingProfilesPanel();
    return;
  }

  if (state.mappingEditAction === 'modify' && !selectedRule) {
    updateMappingProfilesPanel();
    populateMappingModifyFilterControls({ autoSelect: false });
    return;
  }

  if (state.mappingEditAction === 'modify') {
    populateMappingModifyRules({ selectedValue: selectedRule });
  }

  populateMappingRuleProfiles();
  populateMappingEditorClasses();
  populateMappingEditorStructures({ selectedValue: selectedType, fieldValue: selectedField });
  populateMappingEditorFields({ selectedValue: selectedField });
  populateMappingEditorTargets({ selectedValue: selectedTarget });
  updateMappingStringTemplateControls();
  updateMappingProfilesPanel();
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function mappingEditorActionStatus() {
  return {
    delete: t('mapping.status.actionDelete'),
    modify: t('mapping.status.actionModify'),
    add: t('mapping.status.actionAdd')
  }[state.mappingEditAction] ?? t('mapping.status.defaultAction');
}

function updateMappingEditorAction() {
  state.mappingEditAction = $('#mappingEditAction')?.value ?? 'add';
  updateMappingEditorControls();
  populateMappingRuleProfiles();
  if (state.mappingEditAction === 'modify') {
    $('#mappingModifyRule').value = '';
    clearMappingEditorRuleForm();
    populateMappingModifyFilterControls({ autoSelect: false });
  } else if (state.mappingEditAction === 'add') {
    clearMappingEditorRuleForm();
    applyMappingProfileScopeContext();
  }
  renderMappingRuleTree();
  updateMappingProfilesPanel();
  setMappingEditorStatusForDraft(mappingEditorActionStatus());
  updateMappingEditorFormState();
}

function handleMappingEditorClassChange() {
  if ($('#mappingEditClass')) {
    $('#mappingEditClass').dataset.userTouched = '1';
  }
  if (isMappingModifyFilterMode()) {
    populateMappingModifyFilterControls({ autoSelect: true, changed: 'className' });
    return;
  }

  $('#mappingEditField').value = '';
  $('#mappingEditZabbixObject').value = '';
  clearMappingAdditionalProfileControls();
  state.mappingModifyFieldValue = '';
  state.mappingModifyTargetValue = '';
  refreshMappingEditorDependentControls({ selectedField: '', selectedTarget: '' });
  resetMappingConditionIfAutomatic();
}

function handleMappingEditorFieldChange() {
  if (isMappingModifyFilterMode()) {
    populateMappingModifyFilterControls({ autoSelect: true, changed: 'field' });
    return;
  }

  const previousType = $('#mappingEditTargetType').value;
  clearMappingAdditionalProfileControls();
  populateMappingEditorStructures({ selectedValue: previousType });
  const targetValue = $('#mappingEditTargetType').value === previousType
    ? $('#mappingEditZabbixObject').value
    : '';
  populateMappingEditorTargets({ selectedValue: targetValue });
  updateMappingStringTemplateControls();
  updateMappingProfileScopePresentation();
  resetMappingConditionIfAutomatic();
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function handleMappingEditorStructureChange() {
  if (isMappingModifyFilterMode()) {
    populateMappingModifyFilterControls({ autoSelect: true, changed: 'type' });
    return;
  }

  if (mappingProfileScopeContext()) {
    applyMappingProfileScopeContext();
    resetMappingConditionIfAutomatic();
    updateMappingEditorFormState();
    return;
  }

  $('#mappingEditZabbixObject').value = '';
  clearMappingAdditionalProfileControls();
  state.mappingModifyTargetValue = '';
  populateMappingEditorFields({ selectedValue: $('#mappingEditField').value });
  populateMappingEditorTargets({ selectedValue: '' });
  updateMappingStringTemplateControls({ reset: true });
  resetMappingConditionIfAutomatic();
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function handleMappingEditorTargetChange() {
  if (isMappingModifyFilterMode()) {
    populateMappingModifyFilterControls({ autoSelect: true, changed: 'target' });
    return;
  }

  const target = readMappingEditorTarget({ applyStringTemplate: false });
  if (isDynamicFromLeafTarget(target) && !$('#mappingEditField').value) {
    $('#mappingEditField').value = target.valueField || mappingEditorDefaultSourceField();
  }
  clearMappingAdditionalProfileControls();
  updateMappingStringTemplateControls();
  updateMappingProfileScopePresentation();
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function handleMappingEditorLeafChange() {
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function resetMappingCondition() {
  state.mappingEditorConditionAuto = true;
  state.mappingEditorCondition = defaultMappingCondition();
  renderMappingConditionBuilder();
  updateMappingEditorFormState();
}

function resetMappingConditionIfAutomatic() {
  if (!state.mappingEditorConditionAuto) {
    return;
  }
  state.mappingEditorCondition = defaultMappingCondition();
  renderMappingConditionBuilder();
}

function defaultMappingCondition() {
  return { operator: 'always' };
}

function mappingConditionExpression() {
  if (!state.mappingEditorCondition) {
    state.mappingEditorCondition = defaultMappingCondition();
    state.mappingEditorConditionAuto = true;
  }
  return state.mappingEditorCondition;
}

function renderMappingConditionBuilder() {
  const container = $('#mappingConditionBuilder');
  if (!container) {
    return;
  }
  clear(container);
  container.append(renderMappingConditionNode(mappingConditionExpression(), 'root', true));
}

function renderMappingConditionNode(node, path, isRoot = false, editorContext) {
  const operator = String(node?.operator ?? 'always').toLowerCase();
  const group = ['all', 'any', 'not'].includes(operator);
  const wrapper = document.createElement('div');
  wrapper.className = group ? 'mapping-condition-group' : 'mapping-condition-leaf';
  wrapper.dataset.conditionPath = path;

  if (group) {
    const header = document.createElement('div');
    header.className = 'mapping-condition-group-header';
    const label = document.createElement('span');
    label.textContent = isRoot ? t('mapping.conditionWhen') : t('mapping.conditionGroup');
    const operatorSelect = conditionSelect(['all', 'any', 'not'], operator, path, 'operator');
    header.append(label, operatorSelect);
    if (!isRoot) {
      header.append(conditionButton(t('mapping.conditionDelete'), 'remove', path));
    }
    wrapper.append(header);

    const children = document.createElement('div');
    children.className = 'mapping-condition-children';
    (node.items ?? []).forEach((item, index) => children.append(renderMappingConditionNode(item, `${path}/${index}`, false, editorContext)));
    wrapper.append(children);

    if (operator !== 'not') {
      const actions = document.createElement('div');
      actions.className = 'mapping-condition-actions';
      actions.append(
        conditionButton(t('mapping.conditionAddLeaf'), 'add-leaf', path),
        conditionButton(t('mapping.conditionAddGroup'), 'add-group', path),
        conditionButton(t('mapping.conditionAddNot'), 'add-not', path)
      );
      wrapper.append(actions);
    }
    return wrapper;
  }

  const line = document.createElement('div');
  line.className = 'mapping-condition-leaf-row';
  const operatorSelect = conditionSelect(['all', 'any', 'not', 'always', 'equals', 'notEquals', 'regex', 'notRegex', 'exists', 'empty', ...ipv4Operators], node.operator, path, 'operator');
  line.append(operatorSelect);
  if (operator !== 'always') {
    const field = document.createElement('select');
    field.dataset.conditionPath = path;
    field.dataset.conditionProperty = 'field';
    field.setAttribute('aria-label', t('mapping.conditionField'));
    const fields = editorContext?.fields ?? mappingConditionFields(node.field);
    for (const item of fields) {
      const option = document.createElement('option');
      option.value = item.value;
      option.textContent = item.label;
      option.selected = item.value === node.field;
      field.append(option);
    }
    line.insertBefore(field, line.firstChild);
  }
  if (!['always', 'exists', 'empty'].includes(operator)) {
    const value = document.createElement('input');
    value.type = 'text';
    value.dataset.conditionPath = path;
    value.dataset.conditionProperty = operator.includes('regex') ? 'pattern' : 'value';
    value.value = mapAttributeTokens(String(node[value.dataset.conditionProperty] ?? ''), editorContext ? key => key : mappingAttributeName);
    value.placeholder = isIPv4Operator(operator) ? 'IPv4 / CIDR' : operator.includes('regex') ? 'regex' : t('mapping.conditionValue');
    value.setAttribute('aria-label', operator.includes('regex')
      ? t('mapping.conditionPattern')
      : t('mapping.conditionValue'));
    const editor = el('div', 'host-name-editor', '');
    const list = el('div', 'host-name-options hidden', '');
    list.id = (editorContext ? 'manual-options-' : 'condition-options-') + path.replaceAll('/', '-');
    list.setAttribute('role', 'listbox');
    value.autocomplete = 'off';
    value.setAttribute('role', 'combobox');
    value.setAttribute('aria-autocomplete', 'list');
    value.setAttribute('aria-expanded', 'false');
    value.setAttribute('aria-controls', list.id);
    editor.append(value, list);
    bindAttributeEditor(value, editorContext?.attributes ?? mappingConditionAttributes, list);
    line.append(editor);
  }
  line.append(conditionButton(t('mapping.conditionDelete'), 'remove', path));
  wrapper.append(line);
  return wrapper;
}

function conditionSelect(values, selected, path, property) {
  const select = document.createElement('select');
  select.dataset.conditionPath = path;
  select.dataset.conditionProperty = property;
  select.setAttribute('aria-label', t('mapping.conditionOperator'));
  const labels = {
    all: t('mapping.conditionOperator.all'),
    any: t('mapping.conditionOperator.any'),
    not: t('mapping.conditionOperator.not'),
    always: t('mapping.conditionAlways'),
    equals: t('mapping.conditionOperator.equals'),
    notEquals: t('mapping.conditionOperator.notEquals'),
    regex: t('mapping.conditionOperator.regex'),
    notRegex: t('mapping.conditionOperator.notRegex'),
    exists: t('mapping.conditionOperator.exists'),
    empty: t('mapping.conditionOperator.empty')
  };
  const networks = document.createElement('optgroup');
  networks.label = 'IPv4';
  for (const value of values) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = labels[value] ?? t('mapping.conditionOperator.' + value);
    option.selected = value.toLowerCase() === String(selected ?? '').toLowerCase();
    if (isIPv4Operator(value)) networks.append(option);
    else select.append(option);
  }
  if (networks.childElementCount) select.append(networks);
  return select;
}

function conditionButton(label, action, path) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = action === 'remove' ? 'danger secondary' : 'secondary';
  button.textContent = label;
  button.setAttribute('aria-label', label);
  button.dataset.conditionAction = action;
  button.dataset.conditionPath = path;
  return button;
}

function mappingAttributeName(key) {
  const field = currentMappingRules().source?.fields?.[key] ?? state.mappingEditorFieldOptions.get(key)?.fieldRule;
  const path = field?.cmdbPath?.split('.');
  return path?.length === 2 ? path[1] : key;
}

function mappingConditionAttributes() {
  const scope = mappingProfileScopeContext();
  if (!scope) return [];
  const descriptions = new Map(mappingEditorClassAttributes(scope.className).map(item => [item.name, item.description]));
  const attributes = [{ name: 'Code', description: descriptions.get('Code') }];
  for (const [key, option] of state.mappingEditorFieldOptions) {
    const name = mappingAttributeName(key);
    if (!/^[a-z0-9_]+$/i.test(name) || ['code', 'eventType', 'entityId'].includes(canonicalSourceField(key))
        || !isMappingConditionFieldAllowedForCurrentContext(key)) continue;
    attributes.push({ name, key, description: descriptions.get(name) || option.label });
  }
  return attributes;
}

function mappingConditionInput(control) {
  if (control.dataset.conditionProperty === 'field' || !control.value.includes('${')) return control.value;
  const keys = new Map(mappingConditionAttributes().map(item => [item.name, item.key ?? item.name]));
  return mapAttributeTokens(control.value, name => keys.get(name));
}

function mappingConditionFields(selected = '') {
  const values = new Map();
  for (const [field, option] of state.mappingEditorFieldOptions ?? []) {
    const name = mappingAttributeName(field);
    values.set(field, name !== field ? name : option?.label ? `${field} - ${option.label}` : field);
  }
  for (const virtualField of mappingEditorVirtualSourceFields.filter(item => canonicalSourceField(item.value) !== 'hostProfile')) {
    values.set(virtualField.value, t(virtualField.labelKey));
  }
  for (const field of conditionFields({ expression: mappingConditionExpression() })) {
    values.set(field, values.get(field) ?? field);
  }
  if (selected) {
    values.set(selected, values.get(selected) ?? selected);
  }
  return [...values.entries()]
    .filter(([field]) => isMappingConditionFieldAllowedForCurrentContext(field))
    .sort(([left], [right]) => compareText(left, right))
    .map(([value, label]) => ({ value, label }));
}

function mappingConditionDefaultField() {
  const selected = $('#mappingEditField')?.value ?? '';
  if (selected && isMappingConditionFieldAllowedForCurrentContext(selected)) {
    return selected;
  }
  return mappingEditorDefaultSourceField() || 'eventType';
}

function mappingEditorDefaultSourceField() {
  return [...(state.mappingEditorFieldOptions?.keys?.() ?? [])]
    .find(field => canonicalSourceField(field) !== 'hostProfile'
      && canonicalSourceField(field) !== 'outputProfile'
      && isMappingConditionFieldAllowedForCurrentContext(field)) ?? '';
}

function isMappingConditionFieldAllowedForCurrentContext(field) {
  const scope = mappingProfileScopeContext();
  if (!scope) {
    return false;
  }

  const canonical = canonicalSourceField(field);
  if (canonical === 'eventType' || field.toLowerCase() === 'code') {
    return true;
  }
  if (canonical === 'className' || canonical === 'hostProfile' || canonical === 'outputProfile') {
    return false;
  }

  const fieldRule = currentMappingRules().source?.fields?.[field]
    ?? state.mappingEditorFieldOptions?.get(field)?.fieldRule;
  return Boolean(fieldRule)
    && isMappingSourceFieldCompatibleWithClass(scope.className, field, fieldRule, currentMappingRules());
}

function conditionNodeByPath(path, context) {
  let node = context?.expression ?? mappingConditionExpression();
  for (const segment of String(path).split('/').slice(1)) {
    node = node?.items?.[Number(segment)];
  }
  return node;
}

function conditionParentByPath(path, context) {
  const parts = String(path).split('/');
  if (parts.length <= 1) {
    return null;
  }
  const index = Number(parts.pop());
  return { parent: conditionNodeByPath(parts.join('/'), context), index };
}

function handleMappingConditionBuilderClick(event, context) {
  const button = event.target.closest('[data-condition-action]');
  if (!button) {
    return;
  }
  const action = button.dataset.conditionAction;
  const path = button.dataset.conditionPath;
  const node = conditionNodeByPath(path, context);
  if (action === 'remove') {
    const parent = conditionParentByPath(path, context);
    if (parent?.parent?.items) {
      parent.parent.items.splice(parent.index, 1);
      if (parent.parent.operator === 'not' && parent.parent.items.length === 0) {
        parent.parent.items.push(conditionLeaf((context?.fields[0]?.value ?? mappingConditionDefaultField()), 'exists'));
      }
    }
  } else if (node && ['all', 'any'].includes(String(node.operator).toLowerCase())) {
    const field = (context?.fields[0]?.value ?? mappingConditionDefaultField());
    node.items ??= [];
    if (action === 'add-leaf') {
      node.items.push(conditionLeaf(field, 'exists'));
    } else if (action === 'add-group') {
      node.items.push({ operator: 'all', items: [conditionLeaf(field, 'exists')] });
    } else if (action === 'add-not') {
      node.items.push({ operator: 'not', items: [conditionLeaf(field, 'exists')] });
    }
  }
  if (context) return context.changed(event.type === 'click' || event.target.dataset.conditionProperty === 'operator');
  state.mappingEditorConditionAuto = false;
  if (!context) renderMappingConditionBuilder();
  handleMappingEditorLeafChange();
}

function handleMappingConditionBuilderChange(event, context) {
  const control = event.target;
  const property = control.dataset.conditionProperty;
  if (!property) {
    return;
  }
  const node = conditionNodeByPath(control.dataset.conditionPath, context);
  if (!node) {
    return;
  }
  if (property === 'operator') {
    const next = control.value;
    if (['all', 'any', 'not'].includes(next)) {
      const first = node.items?.[0] ?? conditionLeaf((context?.fields[0]?.value ?? mappingConditionDefaultField()), 'exists');
      node.operator = next;
      node.items = next === 'not' ? [first] : (node.items?.length ? node.items : [first]);
      delete node.field;
      delete node.value;
      delete node.pattern;
    } else if (next === 'always') {
      node.operator = next;
      node.items = undefined;
      delete node.field;
      delete node.value;
      delete node.pattern;
      if (!context) renderMappingConditionBuilder();
    } else {
      node.operator = next;
      node.items = undefined;
      if (!node.field) {
        node.field = (context?.fields[0]?.value ?? mappingConditionDefaultField());
      }
      delete node.value;
      delete node.pattern;
    }
    if (!context) renderMappingConditionBuilder();
  } else {
    node[property] = context ? control.value : mappingConditionInput(control);
  }
  if (context) return context.changed(event.type === 'click' || event.target.dataset.conditionProperty === 'operator');
  state.mappingEditorConditionAuto = false;
  handleMappingEditorLeafChange();
}

function handleMappingConditionBuilderInput(event, context) {
  const control = event.target;
  const property = control.dataset.conditionProperty;
  if (!property || property === 'operator') {
    return;
  }
  const node = conditionNodeByPath(control.dataset.conditionPath, context);
  if (!node) {
    return;
  }
  node[property] = context ? control.value : mappingConditionInput(control);
  if (context) return context.changed(event.type === 'click' || event.target.dataset.conditionProperty === 'operator');
  state.mappingEditorConditionAuto = false;
  handleMappingEditorLeafChange();
}

function isMappingModifyFilterMode() {
  return state.mappingEditAction === 'modify' && !($('#mappingModifyRule')?.value);
}

function refreshMappingEditorDependentControls(options = {}) {
  const selectedField = options.selectedField ?? state.mappingModifyFieldValue ?? $('#mappingEditField').value;
  populateMappingEditorStructures({
    selectedValue: options.selectedType ?? $('#mappingEditTargetType').value,
    fieldValue: selectedField
  });
  populateMappingEditorFields({ selectedValue: selectedField });
  populateMappingEditorTargets({ selectedValue: options.selectedTarget ?? $('#mappingEditZabbixObject').value });
  updateMappingStringTemplateControls();
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function clearMappingEditorRuleForm() {
  $('#mappingEditClass').value = '';
  $('#mappingEditClass').dataset.userTouched = '';
  $('#mappingEditField').value = '';
  $('#mappingEditTargetType').value = '';
  $('#mappingEditZabbixObject').value = '';
  $('#mappingEditPriority').value = '100';
  if ($('#mappingEditStringTemplate')) {
    $('#mappingEditStringTemplate').value = '';
  }
  $('#mappingEditRuleName').value = '';
  clearMappingAdditionalProfileControls();
  state.mappingModifyFieldValue = '';
  state.mappingModifyTargetValue = '';
  state.mappingEditorCondition = null;
  state.mappingEditorConditionAuto = true;
  renderMappingConditionBuilder();
}

function resetMappingEditorForm() {
  if (state.mappingEditAction === 'modify') {
    if ($('#mappingModifyRule')) {
      $('#mappingModifyRule').value = '';
    }
    clearMappingEditorRuleForm();
    populateMappingModifyFilterControls({ autoSelect: false });
    setMappingEditorStatus(t('mapping.status.resetModify'));
    return;
  }

  $('#mappingEditField').value = '';
  $('#mappingEditZabbixObject').value = '';
  $('#mappingEditPriority').value = '100';
  if ($('#mappingEditStringTemplate')) {
    $('#mappingEditStringTemplate').value = '';
  }
  $('#mappingEditRuleName').value = '';
  clearMappingAdditionalProfileControls();
  state.mappingModifyFieldValue = '';
  state.mappingModifyTargetValue = '';
  refreshMappingEditorDependentControls({ selectedField: '', selectedTarget: '' });
  state.mappingEditorCondition = null;
  state.mappingEditorConditionAuto = true;
  renderMappingConditionBuilder();
  setMappingEditorStatus(t('mapping.status.resetAdd'));
}

function renderMappingRuleTree() {
  const container = $('#mappingDeleteRules');
  if (!container) {
    return;
  }

  clear(container);
  const selectable = state.mappingEditAction === 'delete';
  container.classList.toggle('is-readonly', !selectable);
  delete container.dataset.currentRule;
  const rules = currentMappingRules();
  const profileName = selectedMappingRuleProfile()?.name ?? '';
  const items = profileName ? mappingDeleteRuleItems(rules).filter(item => ruleMatchesHostProfile(item.rule, profileName)) : [];
  const view = $('#mappingDeleteView')?.value || state.mappingDeleteView || 'cmdbuild';
  state.mappingDeleteView = view;
  if (!state.mappingDraftRules) {
    container.append(mappingDeleteEmptyNode(t('mapping.status.loadMappingFirst')));
    updateMappingDeleteControls();
    return;
  }
  if (items.length === 0) {
    const noProfiles = !$('#mappingRuleProfile') || $('#mappingRuleProfile').options.length <= 1;
    container.append(mappingDeleteEmptyNode(t(profileName ? 'mapping.delete.noProfileRules' : noProfiles ? 'mapping.option.noRuleProfiles' : 'mapping.delete.chooseProfile')));
    updateMappingDeleteControls();
    return;
  }

  const groups = mappingDeleteTreeGroups(items, rules, view);
  for (const group of groups) {
    container.append(mappingRuleGroupNode(group, rules, selectable));
  }
  highlightMappingRule();
  updateMappingDeleteControls();
}

function highlightMappingRule() {
  const tree = $('#mappingDeleteRules');
  const key = state.mappingEditAction === 'modify' ? $('#mappingModifyRule').value : '';
  if (tree.dataset.currentRule === key) return;
  tree.dataset.currentRule = key;
  tree.querySelectorAll('[aria-current]').forEach(node => node.removeAttribute('aria-current'));
  if (!key) return;
  for (const row of tree.querySelectorAll('[data-rule-key]')) {
    if (row.dataset.ruleKey !== key) continue;
    row.setAttribute('aria-current', 'true');
    for (let group = row.closest('.mapping-delete-group'); group; group = group.parentElement.closest('.mapping-delete-group')) {
      setMappingDeleteGroupExpanded(group, true);
    }
  }
}

function mappingDeleteTreeGroups(items, rules, view) {
  if (view === 'zabbix') {
    return mappingDeleteZabbixGroups(items, rules);
  }
  if (view === 'rules') {
    return mappingDeleteRulesGroups(items);
  }
  return mappingDeleteCmdbuildGroups(items, rules);
}

function mappingDeleteRulesGroups(items) {
  return mappingDeleteFlatGroups(items, item => ({
    key: item.collection.key,
    label: item.collection.label,
    meta: 'rules collection'
  }));
}

function mappingDeleteFlatGroups(items, selector) {
  const groups = new Map();
  for (const item of items) {
    const selected = selector(item);
    const group = ensureMappingDeleteGroup(groups, selected.key, selected.label, selected.meta);
    group.items.push(item);
  }
  return [...groups.values()];
}

function mappingDeleteCmdbuildGroups(items, rules) {
  const groups = new Map();
  for (const item of items) {
    const classes = mappingDeleteClassesForItem(item, rules);
    const fields = mappingDeleteSourceFieldsForItem(item.rule)
      .filter(field => !['eventType', 'zabbixHostId', 'hostProfile'].includes(canonicalSourceField(field)));
    const fieldKeys = fields.length > 0 ? fields : ['__no_cmdb_field'];

    for (const className of classes) {
      const classKey = normalizeToken(className);
      const classGroup = ensureMappingDeleteGroup(
        groups,
        `cmdb-class:${classKey}`,
        className === '__any_class' ? 'Любой класс / без условия className' : catalogClassDisplayName(state.mappingCmdbuildCatalog ?? {}, className),
        className === '__any_class' ? 'rules без явного ограничения по CMDBuild class' : 'CMDBuild class'
      );

      for (const field of fieldKeys) {
        const fieldGroup = ensureMappingDeleteChildGroup(
          classGroup,
          `cmdb-field:${classKey}:${canonicalSourceField(field)}`,
          field === '__no_cmdb_field' ? 'Без CMDBuild attribute field' : mappingDeleteSourceFieldLabel(rules, field),
          field === '__no_cmdb_field' ? 'rule не привязано к конкретному source field' : mappingDeleteSourceFieldMeta(rules, field)
        );
        fieldGroup.items.push(item);
      }
    }
  }

  return [...groups.values()];
}

function mappingDeleteClassesForItem(item, rules) {
  const profileName = hostProfileScopeNameForRule(item.rule);
  const profile = (rules.hostProfiles ?? []).find(candidate => sameNormalized(candidate.name, profileName));
  const profileClasses = ruleClassConditions(profile ?? {});
  if (profileClasses.length > 0) {
    return profileClasses;
  }

  const explicit = ruleClassConditions(item.rule);
  if (explicit.length > 0) {
    return explicit;
  }

  const fields = mappingDeleteSourceFieldsForItem(item.rule);
  const classesFromPaths = uniqueTokens(fields
    .map(field => rules.source?.fields?.[canonicalSourceField(field)]?.cmdbPath)
    .filter(Boolean)
    .map(path => String(path).split('.')[0])
    .filter(Boolean));

  return classesFromPaths.length > 0 ? classesFromPaths : ['__any_class'];
}

function mappingDeleteSourceFieldsForItem(rule = {}) {
  const fields = new Set(sourceFieldsForRule(rule));
  collectMappingDeleteSourceFields(rule, fields);
  return uniqueTokens([...fields].map(canonicalSourceField));
}

function collectMappingDeleteSourceFields(value, fields) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectMappingDeleteSourceFields(item, fields);
    }
    return;
  }

  if (!value || typeof value !== 'object') {
    return;
  }

  for (const [key, raw] of Object.entries(value)) {
    if (key === 'when') {
      mappingDeleteConditionFields(raw).forEach(field => fields.add(field));
    } else if (key === 'valueField' && raw) {
      fields.add(raw);
    }
    collectMappingDeleteSourceFields(raw, fields);
  }
}

function mappingDeleteConditionFields(condition = {}) {
  return conditionFields(condition);
}

function mappingDeleteSourceFieldLabel(rules, field) {
  const name = mappingAttributeName(field);
  if (name !== field) return name;
  const sourceField = rules.source?.fields?.[canonicalSourceField(field)];
  const sourceNames = sourceField ? sourceFieldSources(sourceField) : [];
  const sourceName = sourceNames.find(name => !equalsIgnoreCase(name, field));
  return sourceName ? `${field} / ${sourceName}` : field;
}

function mappingDeleteSourceFieldMeta(rules, field) {
  const sourceField = rules.source?.fields?.[canonicalSourceField(field)];
  if (!sourceField) {
    return 'source field from rule condition';
  }

  return sourceFieldMeta(sourceField) || 'source field';
}

function mappingDeleteZabbixGroups(items, rules) {
  const roots = new Map();
  const payloadRoot = ensureMappingDeleteGroup(roots, 'zabbix-payload', 'Zabbix payload fields', 'groups of JSON-RPC attributes');
  const objectRoot = ensureMappingDeleteGroup(roots, 'zabbix-objects', 'Zabbix objects and references', 'host groups, templates, tags and extended catalogs');
  const structureRoot = ensureMappingDeleteGroup(roots, 'zabbix-structures', 'Conversion structures', 'rules grouped by conversion block');

  for (const item of items) {
    for (const payload of mappingDeletePayloadFieldsForItem(item)) {
      ensureMappingDeleteChildGroup(
        payloadRoot,
        `payload:${normalizeToken(payload)}`,
        payload,
        'Zabbix payload field or field group'
      ).items.push(item);
    }

    const structure = ensureMappingDeleteChildGroup(
      structureRoot,
      `structure:${item.collection.type}`,
      mappingDeleteZabbixTypeLabel(item.collection.type, item.collection.label),
      item.collection.label
    );
    structure.items.push(item);

    const targets = mappingDeleteTargetsForItem(item, rules);
    if (targets.length === 0) {
      ensureMappingDeleteChildGroup(
        objectRoot,
        `object:${item.collection.type}:__none`,
        mappingDeleteZabbixTypeLabel(item.collection.type, item.collection.label),
        'нет конкретного Zabbix object, правило влияет на structure/payload'
      ).items.push(item);
      continue;
    }

    const typeGroup = ensureMappingDeleteChildGroup(
      objectRoot,
      `object-type:${item.collection.type}`,
      mappingDeleteZabbixTypeLabel(item.collection.type, item.collection.label),
      'Zabbix object group'
    );
    for (const target of targets) {
      ensureMappingDeleteChildGroup(
        typeGroup,
        `object:${item.collection.type}:${normalizeToken(target)}`,
        target,
        'Zabbix object / reference'
      ).items.push(item);
    }
  }

  return [...roots.values()].filter(group => mappingDeleteGroupOperationKeys(group).length > 0);
}

function mappingDeleteTargetsForItem(item, rules) {
  const targets = selectionItemsForRule(rules, item.rule, item.collection.type)
    .map(target => mappingDeleteTargetLabel(item.collection.type, target))
    .filter(Boolean);
  if (item.collection.type === 'interface' && item.rule.interfaceRef) {
    targets.push(item.rule.interfaceRef);
  }
  if (item.collection.type === 'interfaceProfiles' && item.rule.interfaceProfileRef) {
    targets.push(item.rule.interfaceProfileRef);
  }
  return uniqueTokens(targets);
}

function mappingDeletePayloadFieldsForItem(item) {
  const type = item.collection.type;
  const rule = item.rule;
  const fields = {
    eventRouting: ['method', 'hostid', 'host'],
    hostProfiles: ['host', 'name', 'interfaces[]'],
    hostGroups: ['groups[].groupid'],
    templates: ['templates[].templateid'],
    templateGroups: ['templateGroups[].groupid'],
    interfaceAddress: [rule.mode === 'dns' ? 'interfaces[].dns' : 'interfaces[].ip', 'interfaces[].useip'],
    interface: ['interfaces[]'],
    tags: ['tags[].tag', 'tags[].value'],
    monitoringSuppression: ['suppression/no Zabbix request'],
    proxies: ['proxyid'],
    proxyGroups: ['proxy_groupid'],
    globalMacros: ['macros[]'],
    hostMacros: ['macros[].macro', 'macros[].value'],
    inventoryFields: ['inventory'],
    interfaceProfiles: ['interfaces[].type', 'interfaces[].port'],
    hostStatuses: ['status'],
    maintenances: ['maintenances'],
    tlsPskModes: ['tls_connect', 'tls_accept', 'tls_psk_identity', 'tls_psk'],
    valueMaps: ['valueMaps']
  }[type] ?? [`target:${type}`];

  return uniqueTokens(fields.filter(Boolean));
}

function mappingDeleteZabbixTypeLabel(type, fallback) {
  const builtInLabel = {
    eventRouting: 'Event routing',
    hostProfiles: 'Host profiles / interfaces',
    hostGroups: 'Host groups',
    templates: 'Templates',
    templateGroups: 'Template groups',
    interfaceAddress: 'Interface address',
    interface: 'Interface structure',
    tags: 'Tags',
    monitoringSuppression: 'Monitoring suppression'
  }[type];

  return builtInLabel
    || zabbixExtensionTitle(zabbixExtensionDefinitions.find(definition => definition.rulesKey === type))
    || fallback
    || type;
}

function mappingRuleGroupNode(group, rules, selectable, level = 0) {
  const groupNode = el('div', 'mapping-delete-group is-collapsed', '');
  groupNode.dataset.deleteRuleGroup = group.key;
  groupNode.dataset.deleteRuleLevel = String(level);

  const header = el('div', 'mapping-delete-group-header', '');
  const keys = mappingDeleteGroupOperationKeys(group);
  if (selectable) {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'mapping-delete-group-checkbox';
    checkbox.dataset.operationKeys = JSON.stringify(keys);
    checkbox.setAttribute('aria-label', group.label);
    header.append(checkbox);
  }
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'mapping-delete-group-toggle secondary';
  toggle.setAttribute('aria-label', group.label);
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = '+';
  const title = el('h3', '', '');
  title.append(el('span', '', group.label));
  if (group.meta) {
    title.append(el('span', 'mapping-delete-group-meta', group.meta));
  }
  const count = el('span', 'mapping-delete-group-count', String(keys.length));
  header.append(toggle, title, count);

  const body = el('div', 'mapping-delete-group-body', '');
  body.replaceChildren(
    ...asArray(group.children).map(child => mappingRuleGroupNode(child, rules, selectable, level + 1)),
    ...group.items.map(item => mappingRuleTreeItem(item, rules, selectable))
  );
  groupNode.append(header, body);
  setHelp(toggle, tf('mapping.toggleRuleGroup', { group: group.label }));
  toggle.addEventListener('click', event => {
    event.stopPropagation();
    setMappingDeleteGroupExpanded(groupNode, groupNode.classList.contains('is-collapsed'));
  });
  header.addEventListener('click', event => {
    if (event.target.matches('input, button')) {
      return;
    }
    setMappingDeleteGroupExpanded(groupNode, groupNode.classList.contains('is-collapsed'));
  });
  return groupNode;
}

function ensureMappingDeleteGroup(groups, key, label, meta = '') {
  if (!groups.has(key)) {
    groups.set(key, {
      key,
      label,
      meta,
      items: [],
      children: [],
      childGroups: new Map()
    });
  }

  return groups.get(key);
}

function ensureMappingDeleteChildGroup(parent, key, label, meta = '') {
  const group = ensureMappingDeleteGroup(parent.childGroups, key, label, meta);
  if (!parent.children.includes(group)) {
    parent.children.push(group);
  }
  return group;
}

function mappingDeleteGroupOperationKeys(group) {
  return uniqueTokens([
    ...asArray(group.items).map(item => item.operationKey),
    ...asArray(group.children).flatMap(mappingDeleteGroupOperationKeys)
  ]);
}

function setMappingDeleteGroupExpanded(groupNode, expanded) {
  groupNode.classList.toggle('is-collapsed', !expanded);
  const toggle = groupNode.querySelector('.mapping-delete-group-toggle');
  if (toggle) {
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded ? '-' : '+';
  }
}

function mappingDeleteEmptyNode(message) {
  return el('div', 'mapping-delete-empty', message);
}

function mappingDeleteRuleItems(rules) {
  return mappingRuleCollections().flatMap(collection => asArray(rules[collection.key])
    .map((rule, index) => ({
      collection,
      rule,
      index,
      operationKey: mappingDeleteOperationKey(collection.key, index, rule)
    }))
    .filter(item => item.collection.key !== 'hostProfiles')
    .filter(item => isProfileScopedRule(item.rule, rules)));
}

function mappingRuleTreeItem(item, rules, selectable) {
  const label = el(selectable ? 'label' : 'div', 'mapping-delete-item', '');
  if (selectable) {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'mapping-delete-checkbox';
    checkbox.dataset.operationKey = item.operationKey;
    checkbox.dataset.ruleCollection = item.collection.key;
    checkbox.dataset.ruleIndex = String(item.index);
    label.append(checkbox);
    setHelp(label, tf('mapping.selectRuleForDelete', { name: ruleDisplayName(item.rule) }));
  } else {
    label.dataset.ruleKey = item.operationKey;
  }

  const text = el('span', 'mapping-delete-text', '');
  text.append(
    el('span', 'mapping-delete-rule-name', ruleDisplayName(item.rule)),
    el('span', 'mapping-delete-rule-meta', mappingDeleteRuleMeta(item.rule, item.collection.type, rules))
  );
  label.append(text);
  return label;
}

function mappingDeleteRuleMeta(rule, type, rules) {
  const parts = [];
  if (rule.eventType || rule.method) {
    parts.push([rule.eventType, rule.method].filter(Boolean).join(' -> '));
  }
  if (Number.isFinite(Number(rule.priority))) {
    parts.push(`priority ${rule.priority}`);
  }
  const classNames = ruleClassConditions(rule);
  if (classNames.length > 0) {
    parts.push(`classes ${classNames.join(', ')}`);
  }
  const fields = sourceFieldsForRule(rule).filter(field => !['className', 'hostProfile'].includes(canonicalSourceField(field)));
  if (fields.length > 0) {
    parts.push(`fields ${fields.map(mappingAttributeName).join(', ')}`);
  }
  const targets = selectionItemsForRule(rules, rule, type)
    .map(item => mappingDeleteTargetLabel(type, item))
    .filter(Boolean);
  if (targets.length > 0) {
    parts.push(`target ${uniqueTokens(targets).slice(0, 3).join(', ')}`);
  }
  if (rule.interfaceRef || rule.interfaceProfileRef) {
    parts.push(`interface ${rule.interfaceRef || rule.interfaceProfileRef}`);
  }
  if (rule.valueField || rule.mode) {
    parts.push(`address ${rule.mode ?? 'auto'}:${rule.valueField ?? ''}`);
  }
  return parts.join(' | ') || 'no details';
}

function mappingDeleteTargetLabel(type, item) {
  if (type === 'hostGroups') {
    return item.name || item.groupid;
  }
  if (type === 'templates') {
    return item.name || item.host || item.templateid;
  }
  if (type === 'templateGroups') {
    return item.name || item.groupid;
  }
  if (type === 'tags') {
    return [item.tag, item.value].filter(Boolean).join('=');
  }
  const definition = zabbixExtensionDefinitions.find(value => value.rulesKey === type);
  return definition ? mappingEditorTargetLabel(definition, item) : '';
}

function mappingDeleteOperationKey(collectionKey, index, rule) {
  return `${collectionKey}:${index}:${ruleIdentity(rule)}`;
}

function selectedMappingRuleDeletions() {
  const operations = new Map();
  for (const checkbox of $$('.mapping-delete-checkbox:checked')) {
    if (!checkbox.dataset.operationKey) {
      continue;
    }
    operations.set(checkbox.dataset.operationKey, {
      operationKey: checkbox.dataset.operationKey,
      collection: checkbox.dataset.ruleCollection
    });
  }
  return [...operations.values()];
}

function updateMappingDeleteControls() {
  const deletePanel = $('#mappingRuleTree');
  const selectedCount = selectedMappingRuleDeletions().length;
  const hasRules = $$('.mapping-delete-checkbox').length > 0;
  const enabled = state.mappingMode === 'edit' && state.mappingEditAction === 'delete' && Boolean(state.mappingDraftRules);
  $('#mappingDeleteSelectAll').disabled = !enabled || !hasRules;
  $('#mappingDeleteClear').disabled = !enabled || !hasRules || selectedCount === 0;
  const deleteButton = $('#mappingDeleteSelected');
  deleteButton.disabled = !enabled || selectedCount === 0;
  deleteButton.textContent = selectedCount > 0
    ? `${t('mapping.deleteSelectedRules')} (${selectedCount})`
    : t('mapping.deleteSelectedRules');
  deletePanel?.classList.toggle('has-selection', selectedCount > 0);
  renderMappingDeleteSelectionSummary();
  updateMappingDeleteGroupCheckboxes();
}

function renderMappingDeleteSelectionSummary() {
  const container = $('#mappingDeleteSummary');
  if (!container) {
    return;
  }

  clear(container);
  const selected = selectedMappingRuleDeletionItems();
  if (selected.length === 0) {
    container.append(el('p', 'mapping-delete-summary-empty', t('mapping.deleteSelectionNone')));
    return;
  }

  container.append(el('p', 'mapping-delete-summary-title', tf('mapping.deleteSelectionSummary', { count: selected.length })));
  const list = el('ul', 'mapping-delete-summary-list', '');
  for (const item of selected.slice(0, 6)) {
    const entry = el('li', '', '');
    entry.append(
      el('span', 'mapping-delete-summary-name', ruleDisplayName(item.rule)),
      el('span', 'mapping-delete-summary-meta', mappingDeleteRuleMeta(item.rule, item.collection.type, currentMappingRules()))
    );
    list.append(entry);
  }
  container.append(list);
  if (selected.length > 6) {
    container.append(el('p', 'mapping-delete-summary-more', tf('mapping.deleteSelectionMore', { count: selected.length - 6 })));
  }
}

function selectedMappingRuleDeletionItems() {
  const selectedKeys = new Set(selectedMappingRuleDeletions().map(operation => operation.operationKey));
  if (selectedKeys.size === 0) {
    return [];
  }
  return mappingDeleteRuleItems(currentMappingRules()).filter(item => selectedKeys.has(item.operationKey));
}

function setMappingDeleteSelection(checked) {
  $$('.mapping-delete-checkbox').forEach(checkbox => {
    checkbox.checked = checked;
  });
  updateMappingDeleteControls();
}

function setMappingDeleteGroupSelection(groupCheckbox) {
  const keys = new Set(mappingDeleteGroupKeysFromCheckbox(groupCheckbox));
  $$('.mapping-delete-checkbox').forEach(checkbox => {
    if (keys.has(checkbox.dataset.operationKey)) {
      checkbox.checked = groupCheckbox.checked;
    }
  });
  updateMappingDeleteControls();
}

function updateMappingDeleteGroupCheckboxes() {
  const selectedKeys = new Set(selectedMappingRuleDeletions().map(operation => operation.operationKey));
  $$('.mapping-delete-group-checkbox').forEach(checkbox => {
    const keys = mappingDeleteGroupKeysFromCheckbox(checkbox);
    const selectedCount = keys.filter(key => selectedKeys.has(key)).length;
    checkbox.checked = keys.length > 0 && selectedCount === keys.length;
    checkbox.indeterminate = selectedCount > 0 && selectedCount < keys.length;
  });
}

function mappingDeleteGroupKeysFromCheckbox(checkbox) {
  try {
    const keys = JSON.parse(checkbox.dataset.operationKeys ?? '[]');
    return Array.isArray(keys) ? keys : [];
  } catch {
    return [];
  }
}

function deleteSelectedMappingRules() {
  if (state.mappingEditAction !== 'delete') return;
  if (!state.mappingDraftRules) {
    setMappingEditorStatus(t('mapping.status.loadMappingFirst'));
    return;
  }

  const operations = selectedMappingRuleDeletions();
  if (operations.length === 0) {
    setMappingEditorStatus(t('mapping.status.selectRulesForDelete'));
    return;
  }

  const confirmed = window.confirm([
    tf('mapping.confirm.deleteRulesTitle', { count: operations.length }),
    ...selectedMappingRuleDeletionItems().slice(0, 6).map(item => `- ${ruleDisplayName(item.rule)} / ${item.collection.label}`),
    t('mapping.confirm.deleteRulesKeepSources'),
    t('mapping.confirm.deleteRulesUndo')
  ].join('\n'));
  if (!confirmed) {
    return;
  }

  const selectedKeys = new Set(operations.map(operation => operation.operationKey));
  const rules = cloneJson(state.mappingDraftRules);
  let removed = 0;
  for (const collection of mappingRuleCollections()) {
    const items = asArray(rules[collection.key]);
    if (items.length === 0) {
      continue;
    }
    rules[collection.key] = items.filter((rule, index) => {
      const remove = selectedKeys.has(mappingDeleteOperationKey(collection.key, index, rule));
      if (remove) {
        removed += 1;
      }
      return !remove;
    });
  }

  if (removed === 0) {
    setMappingEditorStatus(t('mapping.status.deletedRulesMissing'));
    renderMappingRuleTree();
    return;
  }

  pushMappingHistory(rules);
  rerenderMappingDraft(tf('mapping.status.deletedRules', { count: removed }));
}

function populateMappingEditorClasses() {
  const select = $('#mappingEditClass');
  const profileClass = mappingEditorProfileClassForCurrentContext();
  const previous = profileClass || (select.dataset.userTouched ? select.value : '');
  const rules = currentMappingRules();
  const classes = mappingEditorClassOptions(rules, state.mappingCmdbuildCatalog ?? {});

  setClassSelectOptions(select, [
    { value: '', label: t('mapping.option.anyClass') },
    ...classes
  ], previous, state.mappingCmdbuildCatalog ?? {});
  select.disabled = Boolean(profileClass);
  select.closest('label')?.classList.toggle('mapping-editor-control-locked', Boolean(profileClass));
}

function mappingEditorProfileClassForCurrentContext() {
  return mappingProfileEditorContext()?.className ?? '';
}

function mappingEditorShouldFollowProfileClass() {
  return Boolean(mappingProfileEditorContext());
}

function syncMappingEditorClassToProfileClass(className) {
  const normalizedClass = catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, className ?? '');
  const select = $('#mappingEditClass');
  if (!normalizedClass || !select || !mappingEditorShouldFollowProfileClass()) {
    return false;
  }

  const options = [...select.options].map(option => ({
    value: option.value,
    disabled: option.disabled
  }));
  const exact = options.find(option => !option.disabled && normalizeClassName(option.value) === normalizeClassName(normalizedClass));
  const nearest = exact ?? nearestConcreteClassOption(options, state.mappingCmdbuildCatalog ?? {}, normalizedClass);
  const nextValue = nearest?.value ?? normalizedClass;
  if (normalizeClassName(select.value) === normalizeClassName(nextValue)) {
    select.dataset.userTouched = '';
    if (isMappingModifyFilterMode()) {
      populateMappingModifyFilterControls({ autoSelect: false });
    }
    return false;
  }

  select.value = nextValue;
  select.dataset.userTouched = '';
  if (isMappingModifyFilterMode()) {
    populateMappingModifyFilterControls({ autoSelect: false });
  } else {
    refreshMappingEditorDependentControls({
      selectedField: '',
      selectedTarget: ''
    });
  }
  return true;
}

function setClassSelectOptions(select, options, selectedValue = '', catalog = {}) {
  let nextValue = selectedValue;
  if (selectedValue) {
    const selectedOption = options.find(option => normalizeClassName(option.value) === normalizeClassName(selectedValue));
    if (!selectedOption || selectedOption.disabled) {
      const nearest = nearestConcreteClassOption(options, catalog, selectedValue);
      nextValue = nearest?.value ?? selectedValue;
    }
  }

  setSelectOptions(select, options, nextValue);
  if (!select || !selectedValue || select.value === selectedValue) {
    return;
  }

  const normalizedSelected = normalizeClassName(selectedValue);
  const normalizedOption = options.find(option => !option.disabled && normalizeClassName(option.value) === normalizedSelected);
  if (normalizedOption) {
    select.value = normalizedOption.value;
  }
}

function mappingEditorClassOptions(rules, catalog) {
  const byClass = new Map();
  const putClass = (className, override = {}) => {
    if (!className) {
      return;
    }
    const key = normalizeClassName(className);
    if (!key || byClass.has(key)) {
      return;
    }
    byClass.set(key, {
      value: catalogClassRuleName(catalog, className),
      label: catalogClassDisplayName(catalog, className),
      ...override
    });
  };

  const configured = new Set((rules.source?.entityClasses ?? []).map(normalizeClassName));
  const hierarchyOptions = cmdbClassHierarchySelectOptions(catalog, configured);
  hierarchyOptions.forEach(option => putClass(option.value, option));
  (rules.source?.entityClasses ?? [])
    .filter(className => !byClass.has(normalizeClassName(className)))
    .forEach(className => putClass(className, { label: `${className} / rules only` }));

  if (hierarchyOptions.length > 0) {
    return [...byClass.values()];
  }

  return [...byClass.values()].sort((left, right) => compareText(left.label, right.label));
}

function cmdbClassHierarchySelectOptions(catalog = {}, configured = new Set()) {
  const classes = (catalog.classes ?? []).filter(item => item?.name);
  if (classes.length === 0) {
    return [];
  }

  const byName = new Map(classes.map(item => [normalizeClassName(item.name), item]));
  const childrenByParent = cmdbChildrenByParent(catalog);
  const roots = classes
    .filter(item => {
      const parentName = cmdbParentClassName(item);
      return !parentName || !byName.has(parentName);
    })
    .sort(compareCmdbClasses);

  return roots.flatMap(item => cmdbClassHierarchySelectBranch(item, 0, childrenByParent, configured));
}

function cmdbClassHierarchySelectBranch(item, depth, childrenByParent, configured) {
  const children = childrenByParent.get(normalizeClassName(item.name)) ?? [];
  const superclass = isCmdbSuperclass(item, children);
  const displayName = catalogClassDisplayName(state.mappingCmdbuildCatalog ?? {}, item);
  const prefix = depth > 0 ? `${'  '.repeat(depth)}↳ ` : '';
  const markers = [
    superclass ? 'superclass' : '',
    configured.has(normalizeClassName(item.name)) ? 'rules' : ''
  ].filter(Boolean);
  const option = {
    value: item.name,
    label: `${prefix}${displayName}${displayName !== item.name ? ` / ${item.name}` : ''}${markers.length ? ` (${markers.join(', ')})` : ''}`,
    disabled: superclass,
    className: superclass ? 'mapping-class-option-super' : ''
  };

  return [
    option,
    ...children.flatMap(child => cmdbClassHierarchySelectBranch(child, depth + 1, childrenByParent, configured))
  ];
}

function nearestConcreteClassOption(options, catalog, className) {
  const candidates = nearestConcreteClassNames(catalog, className).map(normalizeClassName);
  if (candidates.length === 0) {
    return null;
  }
  return options.find(option => !option.disabled && candidates.includes(normalizeClassName(option.value))) ?? null;
}

function nearestConcreteClassNames(catalog = {}, className = '') {
  const start = findCatalogClass(catalog, className);
  if (!start) {
    return [];
  }

  const childrenByParent = cmdbChildrenByParent(catalog);
  const queue = [...(childrenByParent.get(normalizeClassName(start.name)) ?? [])].sort(compareCmdbClasses);
  const result = [];
  while (queue.length > 0) {
    const item = queue.shift();
    const children = childrenByParent.get(normalizeClassName(item.name)) ?? [];
    if (!isCmdbSuperclass(item, children)) {
      result.push(item.name);
      continue;
    }
    queue.push(...children.sort(compareCmdbClasses));
  }
  return result;
}

function cmdbChildrenByParent(catalog = {}) {
  const classes = (catalog.classes ?? []).filter(item => item?.name);
  const byName = new Map(classes.map(item => [normalizeClassName(item.name), item]));
  const childrenByParent = new Map();
  for (const item of classes) {
    const parentName = cmdbParentClassName(item);
    if (!parentName || !byName.has(parentName)) {
      continue;
    }

    const children = childrenByParent.get(parentName) ?? [];
    children.push(item);
    childrenByParent.set(parentName, children);
  }

  for (const children of childrenByParent.values()) {
    children.sort(compareCmdbClasses);
  }
  return childrenByParent;
}

function populateMappingEditorFields(options = {}) {
  const select = $('#mappingEditField');
  const previous = options.selectedValue !== undefined ? options.selectedValue : select.value;
  const rules = currentMappingRules();
  const sourceFields = rules.source?.fields ?? {};
  const selectedClass = $('#mappingEditClass').value;
  const targetType = $('#mappingEditTargetType')?.value ?? '';
  const configuredFields = Object.entries(sourceFields)
    .filter(([fieldKey, field]) => isMappingSourceFieldCompatibleWithClass(selectedClass, fieldKey, field, rules))
    .sort(([left], [right]) => compareText(left, right))
    .map(([fieldKey, field]) => ({
      value: fieldKey,
      fieldRule: field,
      label: mappingEditorSourceFieldLabel(fieldKey, field),
      meta: mappingSourceFieldPathMeta(fieldKey, field)
    }));
  const configuredOptions = configuredFields.filter(option => isMappingFieldAllowedForTarget(option.value, option.fieldRule, targetType));
  const allCatalogOptions = mappingEditorCatalogFieldOptions(selectedClass, sourceFields);
  const allVirtualOptions = mappingEditorVirtualFieldOptions();
  const catalogOptions = allCatalogOptions
    .filter(option => isMappingFieldAllowedForTarget(option.value, option.fieldRule, targetType));
  const virtualOptions = allVirtualOptions
    .filter(option => isMappingFieldAllowedForTarget(option.value, option.fieldRule, targetType));
  state.mappingEditorFieldOptions = new Map([...configuredFields, ...allCatalogOptions, ...allVirtualOptions]
    .filter(option => option.fieldRule)
    .map(option => [option.value, option]));
  let fieldOptions = selectedClass
    ? uniqueMappingEditorFieldOptions([...configuredOptions, ...catalogOptions, ...virtualOptions])
    : uniqueMappingEditorFieldOptions([...configuredOptions, ...virtualOptions]);
  const selectedField = state.mappingModifyFieldValue || previous || '';
  if (selectedField && !fieldOptions.some(option => option.value === selectedField)) {
    fieldOptions = [{
      value: selectedField,
      label: tf('mapping.option.currentFieldMissing', { field: selectedField }),
      status: 'stale',
      meta: t('mapping.option.currentFieldMissingMeta')
    }, ...fieldOptions];
  }
  if (fieldOptions.length === 0) {
    fieldOptions = [{
      value: '',
      label: targetType
        ? tf('mapping.option.noCompatibleFields', { target: mappingTargetTypeLabel(targetType) })
        : t('mapping.option.noFields'),
      status: 'invalid'
    }];
  }
  fieldOptions = [
    {
      value: '',
      label: t('mapping.option.chooseLeaf'),
      status: 'invalid',
      meta: t('mapping.option.chooseLeafMeta')
    },
    ...fieldOptions.filter(option => option.value !== '')
  ];
  state.mappingEditorFieldOptionStates = new Map(fieldOptions.map(option => [option.value, option.status ?? 'valid']));
  state.mappingModifyFieldValue = '';
  setSelectOptions(select, fieldOptions, selectedField);
}

function populateMappingEditorStructures(options = {}) {
  const select = $('#mappingEditTargetType');
  const previous = options.selectedValue !== undefined ? options.selectedValue : select.value;
  const field = options.fieldValue !== undefined ? options.fieldValue : $('#mappingEditField')?.value ?? '';
  const fieldRule = field
    ? currentMappingRules().source?.fields?.[field] ?? state.mappingEditorFieldOptions?.get(field)?.fieldRule ?? {}
    : null;
  let structureOptions = mappingEditorEditableTargetTypes()
    .map(type => ({
      value: type,
      label: mappingEditorExtensionDefinition(type)
        ? zabbixExtensionRuleTitle(mappingEditorExtensionDefinition(type))
        : mappingTargetTypeLabel(type)
    }));
  if (fieldRule) {
    structureOptions = structureOptions
      .filter(option => isMappingFieldAllowedForTarget(field, fieldRule, option.value));
  }
  structureOptions = [
    {
      value: '',
      label: t('mapping.option.chooseStructure'),
      status: 'invalid',
      meta: t('mapping.option.chooseStructureMeta')
    },
    ...structureOptions
  ];
  setSelectOptions(select, structureOptions, previous);
}

async function populateMappingEditorTargets(options = {}) {
  const select = $('#mappingEditZabbixObject');
  const previous = options.selectedValue !== undefined ? options.selectedValue : select.value;
  const type = $('#mappingEditTargetType').value;
  const extension = mappingEditorExtensionDefinition(type);
  if (shouldLoadMappingEditorExtensionCatalog(extension)) {
    const catalog = state.mappingZabbixCatalog;
    setSelectOptions(select, [{ value: '', label: t('mapping.option.loadingZabbix') }], '');
    try {
      const response = await api(`/api/zabbix/catalog/${extension.lazyCatalogPath}`);
      if (catalog !== state.mappingZabbixCatalog || $('#mappingEditTargetType').value !== type) {
        return;
      }
      state.mappingZabbixCatalog[extension.catalogKey] = response.items ?? [];
    } catch (error) {
      if (catalog !== state.mappingZabbixCatalog || $('#mappingEditTargetType').value !== type) {
        return;
      }
      setSelectOptions(select, [{ value: '', label: tf('mapping.option.loadError', { message: error.message }) }], '');
      return;
    }
  }

  let items = mappingEditorTargetOptions(type, currentMappingRules());
  let selectedTarget = state.mappingModifyTargetValue || previous;
  let missingRuleTargetOption = null;
  if (selectedTarget && !items.some(item => item.value === selectedTarget)) {
    const selectedKey = mappingTargetSelectionKey(type, selectedTarget);
    const matchingOption = selectedKey
      ? items.find(item => mappingTargetSelectionKey(type, item.value) === selectedKey)
      : null;
    if (matchingOption) {
      selectedTarget = matchingOption.value;
    } else {
      missingRuleTargetOption = mappingEditorStaleTargetOption(type, selectedTarget);
    }
  }
  items = [
    {
      value: '',
      label: t('mapping.option.chooseTarget'),
      status: 'invalid',
      meta: t('mapping.option.chooseTargetMeta')
    },
    ...(missingRuleTargetOption ? [missingRuleTargetOption] : []),
    ...items.filter(item => item.value !== '')
  ];
  state.mappingEditorTargetOptionStates = new Map(items.map(option => [option.value, option.status ?? 'valid']));
  state.mappingModifyTargetValue = '';
  setSelectOptions(select, items, selectedTarget);
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function mappingEditorTargetOptions(type, rules) {
  const dynamicOption = mappingEditorDynamicTargetOption(type);
  if (type === 'hostGroups') {
    return [
      ...dynamicOption,
      ...uniqueMappingObjects(state.mappingZabbixCatalog?.hostGroups ?? [], item => item.groupid || item.name)
        .map(item => optionFromPayload(item.name || item.groupid, item))
    ];
  }

  if (type === 'templates') {
    return uniqueMappingObjects(state.mappingZabbixCatalog?.templates ?? [], item => item.templateid || item.name || item.host)
      .map(item => optionFromPayload(item.name || item.host || item.templateid, item));
  }

  if (type === 'tags') {
    return [
      ...dynamicOption,
      ...uniqueMappingObjects([
        ...(state.mappingZabbixCatalog?.tags ?? []),
        ...(rules.defaults?.tags ?? []),
        ...(rules.tagSelectionRules ?? []).flatMap(rule => rule.tags ?? [])
      ], item => `${item.tag}:${item.value ?? ''}`)
        .map(item => optionFromPayload(`${item.tag}${item.value ? `=${item.value}` : ''}`, item))
    ];
  }

  if (type === 'interfaceAddress') {
    return [
      optionFromPayload(t('mapping.option.ipAddress'), interfaceAddressTargetForForm({ mode: 'ip' })),
      optionFromPayload(t('mapping.option.dnsName'), interfaceAddressTargetForForm({ mode: 'dns' }))
    ];
  }

  if (type === 'interface') {
    return [
      optionFromPayload(t('mapping.option.agentInterface'), { interfaceRef: 'agentInterface' }),
      optionFromPayload(t('mapping.option.snmpInterface'), { interfaceRef: 'snmpInterface' })
    ];
  }

  if (type === 'monitoringSuppression') {
    return [
      optionFromPayload(t('mapping.option.monitoringSuppression'), {
        reason: 'object_policy_do_not_monitor'
      })
    ];
  }

  const extension = mappingEditorExtensionDefinition(type);
  if (extension) {
    return mappingEditorExtensionTargetOptions(extension, rules);
  }

  return [];
}

function mappingEditorDynamicTargetOption(type) {
  if (!dynamicZabbixTargetAllowed(type, state.runtimeSettings)) {
    return [];
  }

  const field = $('#mappingEditField')?.value || mappingEditorDefaultSourceField();
  if (!field || !['hostGroups', 'tags'].includes(type)) {
    return [];
  }

  return [optionFromPayload(
    type === 'hostGroups'
      ? t('mapping.option.dynamicHostGroupFromLeaf')
      : t('mapping.option.dynamicTagFromLeaf'),
    dynamicTargetForField(type, field)
  )];
}

function mappingEditorEditableExtensionDefinitions() {
  return zabbixExtensionDefinitions.filter(definition => [
    'proxies',
    'proxyGroups',
    'hostMacros',
    'inventoryFields',
    'interfaceProfiles',
    'hostStatuses',
    'maintenances',
    'tlsPskModes',
    'valueMaps'
  ].includes(definition.rulesKey));
}

function mappingEditorExtensionDefinition(type) {
  return mappingEditorEditableExtensionDefinitions().find(definition => definition.rulesKey === type);
}

function zabbixExtensionTitle(definition) {
  return definition?.titleKey ? t(definition.titleKey) : definition?.title ?? '';
}

function zabbixExtensionRuleTitle(definition) {
  return definition?.ruleTitleKey ? t(definition.ruleTitleKey) : `${zabbixExtensionTitle(definition)} rule`;
}

function zabbixExtensionRulesTitle(definition) {
  return definition?.rulesTitleKey ? t(definition.rulesTitleKey) : `${zabbixExtensionTitle(definition)} rules`;
}

function zabbixExtensionHelp(definition) {
  return definition?.helpKey ? t(definition.helpKey) : definition?.help ?? '';
}

function shouldLoadMappingEditorExtensionCatalog(definition) {
  if (!definition?.lazyCatalogPath || !state.mappingZabbixCatalog) {
    return false;
  }

  const currentItems = state.mappingZabbixCatalog[definition.catalogKey];
  const knownCount = state.mappingZabbixCatalog.counts?.[definition.catalogKey] ?? 0;
  return (!Array.isArray(currentItems) || currentItems.length === 0) && knownCount > 0;
}

function mappingEditorExtensionTargetOptions(definition, rules) {
  if (definition.rulesKey === 'interfaceProfiles') {
    return Object.keys(rules.defaults?.interfaceProfiles ?? {})
      .sort(compareText)
      .map(name => optionFromPayload(tf('mapping.option.profilePrefix', { name }), { interfaceProfileRef: name }));
  }

  const items = zabbixExtensionItems(rules, state.mappingZabbixCatalog ?? {}, definition);
  const options = items
    .map(item => mappingEditorExtensionTarget(definition, item))
    .filter(Boolean)
    .map(target => optionFromPayload(mappingEditorTargetLabel(definition, target), target));

  if (definition.rulesKey === 'hostMacros') {
    options.unshift(optionFromPayload(t('mapping.option.newHostMacro'), {
      macro: '{$CMDB.VALUE}',
      valueTemplate: ''
    }));
  }
  if (definition.rulesKey === 'inventoryFields' && options.length === 0) {
    options.push(optionFromPayload(t('mapping.option.inventoryFromField'), {
      field: 'asset_tag',
      valueTemplate: ''
    }));
  }

  return options;
}

function optionFromPayload(label, payload) {
  return { value: JSON.stringify(payload), label };
}

function mappingEditorStaleTargetOption(type, value) {
  const target = parseMappingTargetValue(value);
  const label = target
    ? mappingEditorTargetDisplayLabel(type, target)
    : '';
  return {
    value,
    label: label
      ? tf('mapping.option.currentTargetMissingValue', { target: label })
      : t('mapping.option.currentTargetMissing'),
    status: 'stale',
    meta: t('mapping.option.currentTargetMissingMeta')
  };
}

function parseMappingTargetValue(value) {
  try {
    const target = typeof value === 'string' ? JSON.parse(value) : value;
    return target && typeof target === 'object' ? target : null;
  } catch {
    return null;
  }
}

function mappingTargetSelectionKey(type, value) {
  try {
    const target = parseMappingTargetValue(value);
    if (!target || typeof target !== 'object') {
      return '';
    }
    if (type === 'templates') {
      const templateId = normalizeToken(target.templateid);
      if (templateId) {
        return `templateid:${templateId}`;
      }
      const templateName = normalizeToken(target.name || target.host);
      return templateName ? `template:${templateName}` : '';
    }
    return stableJson(stripMappingTargetStringTemplate(type, target));
  } catch {
    return '';
  }
}

function stripMappingTargetStringTemplate(type, target = {}) {
  const copy = cloneJson(target);
  if (mappingEditorStringTemplateSupported(type, copy)) {
    delete copy.nameTemplate;
    delete copy.valueTemplate;
    delete copy.value;
  }
  return copy;
}

function uniqueMappingObjects(items, keySelector) {
  const result = new Map();
  for (const item of items.filter(Boolean)) {
    const key = normalizeToken(keySelector(item));
    if (key && !result.has(key)) {
      result.set(key, item);
    }
  }
  return [...result.values()];
}

function mappingEditorClassAttributes(className) {
  if (!className) {
    return [];
  }

  const catalogClass = findCatalogClass(state.mappingCmdbuildCatalog ?? {}, className);
  if (!catalogClass || isCmdbCatalogSuperclass(state.mappingCmdbuildCatalog ?? {}, catalogClass)) {
    return [];
  }

  return catalogAttributesForClass(state.mappingCmdbuildCatalog ?? {}, catalogClass);
}

function mappingEditorExtensionTarget(definition, item) {
  if (!item) {
    return null;
  }

  if (definition.rulesKey === 'proxies') {
    return { name: item.name ?? '', proxyId: item.proxyId ?? item.proxyid ?? '' };
  }
  if (definition.rulesKey === 'proxyGroups') {
    return { name: item.name ?? '', proxy_groupid: item.proxy_groupid ?? item.proxyGroupId ?? '' };
  }
  if (definition.rulesKey === 'hostMacros') {
    return {
      macro: item.macro ?? '{$CMDB.VALUE}',
      value: item.value ?? '',
      valueTemplate: item.valueTemplate ?? '',
      description: item.description ?? '',
      type: Number(item.type ?? 0)
    };
  }
  if (definition.rulesKey === 'inventoryFields') {
    return {
      field: item.field ?? item.name ?? '',
      name: item.name ?? item.field ?? '',
      value: item.value ?? '',
      valueTemplate: item.valueTemplate ?? ''
    };
  }
  if (definition.rulesKey === 'hostStatuses') {
    return { status: Number(item.status ?? 0), name: item.name ?? '' };
  }
  if (definition.rulesKey === 'maintenances') {
    return { name: item.name ?? '', maintenanceId: item.maintenanceId ?? item.maintenanceid ?? '' };
  }
  if (definition.rulesKey === 'tlsPskModes') {
    return {
      name: item.name ?? '',
      tls_connect: item.tls_connect ?? item.tlsConnect ?? 1,
      tls_accept: item.tls_accept ?? item.tlsAccept ?? 1,
      tls_psk_identity: item.tls_psk_identity ?? item.tlsPskIdentity ?? '',
      tls_psk: item.tls_psk ?? item.tlsPsk ?? ''
    };
  }
  if (definition.rulesKey === 'valueMaps') {
    return { name: item.name ?? '', valueMapId: item.valueMapId ?? item.valuemapid ?? '' };
  }

  return item;
}

function mappingEditorTargetLabel(definition, target) {
  if (definition.rulesKey === 'hostMacros') {
    return target.macro || 'host macro';
  }
  if (definition.rulesKey === 'inventoryFields') {
    return target.field || target.name || 'inventory field';
  }
  if (definition.rulesKey === 'hostStatuses') {
    return target.name || `status ${target.status}`;
  }
  if (definition.rulesKey === 'tlsPskModes') {
    return target.name || `TLS ${target.tls_connect}/${target.tls_accept}`;
  }

  return target.name
    || target.proxyId
    || target.proxy_groupid
    || target.maintenanceId
    || target.valueMapId
    || 'target';
}

function mappingEditorTargetDisplayLabel(type, target = {}) {
  if (type === 'hostGroups') {
    return target.name || target.groupid || target.nameTemplate || 'host group';
  }
  if (type === 'templates') {
    return target.name || target.host || target.templateid || 'template';
  }
  if (type === 'tags') {
    return [target.tag, target.value ?? target.valueTemplate].filter(Boolean).join('=')
      || target.tag
      || 'tag';
  }
  if (type === 'interfaceAddress') {
    return target.mode === 'dns' ? t('mapping.option.dnsName') : t('mapping.option.ipAddress');
  }
  if (type === 'interface') {
    return target.interfaceProfileRef || target.interfaceRef || 'interface';
  }
  if (type === 'monitoringSuppression') {
    return target.reason || 'monitoring suppression';
  }

  const definition = mappingEditorExtensionDefinition(type);
  return definition ? mappingEditorTargetLabel(definition, target) : '';
}

function setSelectOptions(select, options, selectedValue = '') {
  if (!select) {
    return;
  }

  select.replaceChildren(...options.map(option => {
    const node = document.createElement('option');
    node.value = option.value;
    node.textContent = option.label;
    node.disabled = Boolean(option.disabled);
    if (option.className) {
      node.className = option.className;
    }
    if (option.title || option.meta) {
      node.title = option.title ?? option.meta;
    }
    return node;
  }));

  if (options.some(option => option.value === selectedValue && !option.disabled)) {
    select.value = selectedValue;
    return;
  }

  const firstEnabled = options.find(option => !option.disabled);
  if (firstEnabled) {
    select.value = firstEnabled.value;
  }
}

function updateMappingStringTemplateControls(options = {}) {
  const container = $('#mappingStringBuilder');
  if (!container) {
    return;
  }

  const type = $('#mappingEditTargetType')?.value ?? '';
  const target = readMappingEditorTarget({ applyStringTemplate: false });
  const supported = mappingEditorStringTemplateSupported(type, target);
  container.classList.toggle('hidden', !supported);
  populateMappingStringSourceFields();
  if (!supported) {
    if (options.reset && $('#mappingEditStringTemplate')) {
      $('#mappingEditStringTemplate').value = '';
    }
    return;
  }

  if (options.reset && $('#mappingEditStringTemplate')) {
    $('#mappingEditStringTemplate').value = '';
  }
}

function populateMappingStringSourceFields() {
  const options = mappingEditorStringSourceOptions();
  const selected = $('#mappingEditField')?.value ?? '';
  const selectOptions = options.length > 0
    ? options
    : [{ value: '', label: t('mapping.option.noFields'), status: 'invalid' }];
  setSelectOptions($('#mappingStringSourceField'), selectOptions, selected);
  setSelectOptions($('#mappingStringRegexField'), selectOptions, selected);
}

function mappingEditorStringSourceOptions() {
  const rules = currentMappingRules();
  const sourceFields = rules.source?.fields ?? {};
  const selectedClass = $('#mappingEditClass')?.value ?? '';
  const configuredOptions = Object.entries(sourceFields)
    .filter(([fieldKey, field]) => isMappingSourceFieldCompatibleWithClass(selectedClass, fieldKey, field, rules))
    .sort(([left], [right]) => compareText(left, right))
    .map(([fieldKey, field]) => ({
      value: fieldKey,
      label: mappingEditorSourceFieldLabel(fieldKey, field),
      meta: mappingSourceFieldPathMeta(fieldKey, field)
    }));
  const catalogOptions = selectedClass
    ? mappingEditorCatalogFieldOptions(selectedClass, sourceFields)
    : [];
  const virtualOptions = mappingEditorVirtualFieldOptions();
  return uniqueMappingEditorFieldOptions([...configuredOptions, ...catalogOptions, ...virtualOptions])
    .filter(option => option.value);
}

function mappingEditorStringTemplateSupported(type, target = {}) {
  if (type === 'tags') {
    return true;
  }
  if (type === 'hostGroups') {
    return isDynamicFromLeafTarget(target);
  }
  return ['hostMacros', 'inventoryFields'].includes(type);
}

function mappingEditorStringTemplateValue() {
  return $('#mappingEditStringTemplate')?.value.trim() ?? '';
}

function mappingEditorTargetStringTemplate(type, target = {}) {
  if (type === 'hostGroups') {
    return target.nameTemplate ?? '';
  }
  if (['tags', 'hostMacros', 'inventoryFields'].includes(type)) {
    return target.valueTemplate ?? target.value ?? '';
  }
  return '';
}

function mappingEditorStringTemplateForRule(type, field, target = {}) {
  if (!mappingEditorStringTemplateSupported(type, target)) {
    return '';
  }
  return mappingEditorTargetStringTemplate(type, target)
    || (isDynamicFromLeafTarget(target) && field ? sourceFieldTemplate(field) : '');
}

function applyMappingEditorStringTemplateToTarget(type, field, target = {}) {
  if (!mappingEditorStringTemplateSupported(type, target)) {
    return target;
  }

  const template = mappingEditorStringTemplateValue()
    || (isDynamicFromLeafTarget(target) && field ? sourceFieldTemplate(field) : '');
  if (!template) {
    return target;
  }
  if (type === 'hostGroups') {
    target.nameTemplate = template;
    return target;
  }

  target.valueTemplate = template;
  return target;
}

function insertMappingStringFieldTemplate() {
  const field = $('#mappingStringSourceField')?.value ?? '';
  if (!field) {
    return;
  }
  insertIntoMappingStringTemplate(sourceFieldTemplate(field));
}

function insertMappingRegexTemplate() {
  const field = $('#mappingStringRegexField')?.value ?? '';
  if (!field) {
    return;
  }
  const pattern = $('#mappingStringRegexPattern')?.value ?? '';
  const replacement = $('#mappingStringRegexReplacement')?.value ?? '$1';
  const expression = replacement
    ? `<#= Model.Regex("${escapeTemplateArgument(field)}", "${escapeTemplateArgument(pattern)}", "${escapeTemplateArgument(replacement)}") #>`
    : `<#= Model.Regex("${escapeTemplateArgument(field)}", "${escapeTemplateArgument(pattern)}") #>`;
  insertIntoMappingStringTemplate(expression);
}

function insertIntoMappingStringTemplate(text) {
  const textarea = $('#mappingEditStringTemplate');
  if (!textarea || !text) {
    return;
  }
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.value = `${textarea.value.slice(0, start)}${text}${textarea.value.slice(end)}`;
  const cursor = start + text.length;
  textarea.focus();
  textarea.setSelectionRange(cursor, cursor);
  handleMappingEditorLeafChange();
}

function escapeTemplateArgument(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}

function mappingStringTemplateSourceFields(template) {
  const fields = [];
  const sourceRegex = /Model\.(?:Field|Source)\(\s*["']([^"']+)["']\s*\)/g;
  const regexRegex = /Model\.Regex(?:Replace)?\(\s*["']([^"']+)["']/g;
  for (const regex of [sourceRegex, regexRegex]) {
    for (const match of String(template ?? '').matchAll(regex)) {
      if (match[1]) {
        fields.push(match[1]);
      }
    }
  }
  return uniqueTokens(fields);
}

function ensureMappingEditorTemplateSourceFields(rules, template) {
  for (const field of mappingStringTemplateSourceFields(template)) {
    ensureMappingEditorSourceField(rules, field);
  }
}

function mappingEditorSourceFieldLabel(fieldKey, field) {
  const virtualField = mappingEditorVirtualFieldDefinition(fieldKey);
  if (virtualField) {
    return t(virtualField.labelKey);
  }

  const attribute = findCatalogAttributeForField(mappingEditorClassAttributes($('#mappingEditClass').value), field, fieldKey);
  const compatibleAttribute = sourceFieldCanUseCatalogAttribute(attribute, field) ? attribute : null;
  return field.cmdbPath
    ? mappingSourceFieldPathLabel(fieldKey, field)
    : compatibleAttribute?.name ?? fieldKey;
}

function mappingSourceFieldPathLabel(fieldKey, field = {}) {
  return sourceFieldLabelForCmdbPath(field.cmdbPath) || fieldKey;
}

function mappingSourceFieldPathMeta(fieldKey, field = {}) {
  return field.cmdbPath
    ? `source field ${fieldKey}; CMDB path ${field.cmdbPath}`
    : '';
}

function mappingEditorAttributeForField(className, fieldKey, rules = currentMappingRules()) {
  if (!className || !fieldKey) {
    return null;
  }

  const attributes = mappingEditorClassAttributes(className);
  const field = rules.source?.fields?.[fieldKey] ?? { source: fieldKey };
  const attribute = findCatalogAttributeForField(attributes, field, fieldKey);
  return sourceFieldCanUseCatalogAttribute(attribute, field) ? attribute : null;
}

function isMappingEditorFieldValidForClass(className, fieldKey) {
  if (!className || !fieldKey) {
    return true;
  }

  if (state.mappingEditorFieldOptions?.has(fieldKey)) {
    return true;
  }

  const field = currentMappingRules().source?.fields?.[fieldKey] ?? { source: fieldKey };
  return isMappingSourceFieldCompatibleWithClass(className, fieldKey, field);
}

function isMappingSourceFieldCompatibleWithClass(className, fieldKey, field, rules = currentMappingRules()) {
  if (!className) {
    return true;
  }
  if (isVirtualSourceFieldRule(fieldKey, field)) {
    return true;
  }
  if (field?.cmdbPath) {
    return sourceFieldPathStartsWithClass(className, field);
  }

  return Boolean(mappingEditorAttributeForField(className, fieldKey, rules));
}

function sourceFieldCompatibleWithClassCatalog(rules, cmdbuildCatalog, className, fieldKey, field = {}) {
  if (!className) {
    return true;
  }
  if (isVirtualSourceFieldRule(fieldKey, field)) {
    return true;
  }
  if (field?.cmdbPath) {
    return sourceFieldPathStartsWithClassCatalog(className, field, cmdbuildCatalog);
  }

  const catalogClass = findCatalogClass(cmdbuildCatalog ?? {}, className);
  if (!catalogClass || isCmdbCatalogSuperclass(cmdbuildCatalog ?? {}, catalogClass)) {
    return false;
  }

  const attributes = catalogAttributesForClass(cmdbuildCatalog ?? {}, catalogClass);
  const attribute = findCatalogAttributeForField(attributes, field, fieldKey);
  return sourceFieldCanUseCatalogAttribute(attribute, field);
}

function sourceFieldPathStartsWithClass(className, field = {}) {
  return sourceFieldPathStartsWithClassCatalog(className, field, state.mappingCmdbuildCatalog ?? {});
}

function sourceFieldPathStartsWithClassCatalog(className, field = {}, catalog = {}) {
  if (!className || !field?.cmdbPath) {
    return false;
  }

  const rootClass = String(field.cmdbPath).split('.')[0] ?? '';
  const selectedRuleName = catalogClassRuleName(catalog, className);
  const rootRuleName = catalogClassRuleName(catalog, rootClass);
  return normalizeClassName(selectedRuleName) === normalizeClassName(rootRuleName);
}

function clearMappingAdditionalProfileControls() {
  // Kept as a compatibility no-op for reset paths after profile creation moved
  // into the dedicated "Monitoring profiles" block.
}

function suggestedAdditionalHostProfileName(className, field, fieldRule = {}) {
  const pathSegments = String(fieldRule.cmdbPath ?? '')
    .split('.')
    .map(segment => segment.trim())
    .filter(segment => segment && !segment.toLowerCase().startsWith('{domain:'));
  let suffix = '';
  if (pathSegments.length >= 3) {
    suffix = pathSegments[pathSegments.length - 2];
  }
  if (!suffix) {
    suffix = String(field ?? '')
      .replace(/(?:IpAddr|IpAddress|AddressValue|Address|DnsName|Hostname)$/i, '')
      .trim();
  }
  const classPart = normalizeRuleName(className);
  const suffixPart = normalizeRuleName(suffix || field || 'profile');
  return normalizeRuleName([classPart, suffixPart].filter(Boolean).join('-')) || 'additional-profile';
}

function hostProfileNameExists(rules, profileName) {
  const normalized = normalizeToken(normalizeRuleName(profileName));
  return (rules?.hostProfiles ?? []).some(profile => normalizeToken(normalizeRuleName(profile.name)) === normalized);
}

function updateMappingProfilesPanel() {
  renderProfileStrategies();
  populateMappingProfileClasses();
  populateMappingProfileFields();
  populateMappingProfileInterfaceProfiles();
  syncMappingProfileSuggestedValues();
  renderMappingProfilesList();
  updateMappingProfileControls();
}

function populateMappingProfileClasses() {
  const select = $('#mappingProfileClass');
  if (!select) {
    return;
  }

  const rules = currentMappingRules();
  const previous = selectedMappingProfileClassName();
  setClassSelectOptions(select, [
    { value: '', label: t('mapping.option.chooseClass') },
    ...mappingEditorClassOptions(rules, state.mappingCmdbuildCatalog ?? {})
  ], previous, state.mappingCmdbuildCatalog ?? {});
  enforceMappingProfileClassSelection();
}

function selectedMappingProfileClassName() {
  return catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, state.mappingProfileClassName || '');
}

function setMappingProfileClassName(className) {
  state.mappingProfileClassName = catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, className || '');
  enforceMappingProfileClassSelection();
}

function enforceMappingProfileClassSelection() {
  const select = $('#mappingProfileClass');
  if (!select) {
    return;
  }

  const className = selectedMappingProfileClassName();
  const exactOption = [...select.options]
    .find(option => normalizeClassName(option.value) === normalizeClassName(className));
  select.value = exactOption?.value ?? '';
}

function scheduleMappingProfileClassEnforcement() {
  if (typeof window === 'undefined') {
    return;
  }

  for (const delay of [0, 50, 250]) {
    window.setTimeout(() => {
      if (!state.mappingProfileClassName) {
        enforceMappingProfileClassSelection();
        updateMappingProfilesPanel();
      }
    }, delay);
  }
}

function populateMappingProfileFields(options = {}) {
  const select = $('#mappingProfileField');
  if (!select) {
    return;
  }

  const className = selectedMappingProfileClassName();
  const selected = options.selectedValue !== undefined ? options.selectedValue : select.value;
  const optionsList = mappingProfileAddressFieldOptions(className);
  const fieldOptions = optionsList.length > 0
    ? [
      { value: '', label: t('mapping.option.chooseProfileAddressField') },
      ...optionsList
    ]
    : [{ value: '', label: className ? t('mapping.option.noProfileAddressFields') : t('mapping.option.chooseClassFirst'), disabled: true }];
  state.mappingProfileFieldOptions = new Map(optionsList
    .filter(option => option.fieldRule)
    .map(option => [option.value, option]));
  setSelectOptions(select, fieldOptions, selected);
}

function mappingProfileAddressFieldOptions(className) {
  if (!className) {
    return [];
  }

  const rules = currentMappingRules();
  const sourceFields = rules.source?.fields ?? {};
  const recognizedOnly = mappingProfileRecognizedOnly();
  const configured = Object.entries(sourceFields)
    .filter(([fieldKey, field]) => isMappingSourceFieldCompatibleWithClass(className, fieldKey, field, rules))
    .map(([fieldKey, field]) => ({
      value: fieldKey,
      label: field.cmdbPath ? mappingSourceFieldPathLabel(fieldKey, field) : fieldKey,
      meta: mappingSourceFieldPathMeta(fieldKey, field),
      fieldRule: field
    }));
  const catalog = mappingEditorCatalogFieldOptions(className, sourceFields);
  return uniqueMappingEditorFieldOptions([...configured, ...catalog])
    .filter(option => !recognizedOnly || ['ip', 'dns'].includes(sourceFieldAddressKind(option.value, option.fieldRule ?? {})))
    .sort((left, right) => compareText(left.label, right.label));
}

function mappingProfileRecognizedOnly() {
  return $('#mappingProfileRecognizedOnly')?.checked !== false;
}

function populateMappingProfileInterfaceProfiles(options = {}) {
  const select = $('#mappingProfileInterfaceProfile');
  if (!select) {
    return;
  }

  const rules = currentMappingRules();
  const previous = options.selectedValue !== undefined ? options.selectedValue : select.value;
  const names = Object.keys(rules.defaults?.interfaceProfiles ?? {}).sort(compareText);
  const values = names.length > 0 ? names : ['agent'];
  setSelectOptions(select, values.map(name => ({
    value: name,
    label: tf('mapping.option.profilePrefix', { name })
  })), previous || 'agent');
}

function syncMappingProfileSuggestedValues() {
  const className = selectedMappingProfileClassName();
  const field = $('#mappingProfileField')?.value ?? '';
  const fieldRule = mappingProfileFieldRule(field);
  const kind = $('#mappingProfileKind')?.value ?? 'main';
  const nameInput = $('#mappingProfileName');
  if (nameInput && !nameInput.value.trim()) {
    nameInput.placeholder = mappingProfileSuggestedName(className, field, fieldRule, kind);
  }

  const modeSelect = $('#mappingProfileMode');
  const detectedMode = sourceFieldAddressKind(field, fieldRule);
  if (modeSelect && ['ip', 'dns'].includes(detectedMode) && !modeSelect.dataset.userTouched) {
    modeSelect.value = detectedMode;
  }
}

function mappingProfileSuggestedName(className, field, fieldRule, kind) {
  if (!className) {
    return t('mapping.profileNamePlaceholder');
  }
  if (kind === 'additional') {
    return suggestedAdditionalHostProfileName(className, field, fieldRule);
  }
  return `${normalizeRuleName(className)}-main`;
}

function mappingProfileFieldRule(field) {
  if (!field) {
    return {};
  }
  const rules = currentMappingRules();
  const className = selectedMappingProfileClassName();
  const configured = rules.source?.fields?.[field];
  if (configured && isMappingSourceFieldCompatibleWithClass(className, field, configured, rules)) {
    return configured;
  }

  return state.mappingProfileFieldOptions?.get(field)?.fieldRule
    ?? configured
    ?? {};
}

function mappingProfileFormValues() {
  const className = selectedMappingProfileClassName();
  const field = $('#mappingProfileField')?.value ?? '';
  const fieldRule = mappingProfileFieldRule(field);
  const kind = $('#mappingProfileKind')?.value === 'additional' ? 'additional' : 'main';
  const rawName = $('#mappingProfileName')?.value.trim() ?? '';
  const suggestedName = mappingProfileSuggestedName(className, field, fieldRule, kind);
  const profileName = normalizeRuleName(rawName || suggestedName);
  const mode = $('#mappingProfileMode')?.value === 'dns' ? 'dns' : 'ip';
  const interfaceProfileRef = $('#mappingProfileInterfaceProfile')?.value || 'agent';
  return {
    hostNaming: $('#mappingHostNamingEnabled').checked ? {
      host: $('#mappingHostNamingHost').value,
      ...($('#mappingHostNamingSame').checked ? {} : { name: $('#mappingHostNamingVisible').value })
    } : null,
    className,
    field,
    fieldRule,
    kind,
    rawName,
    suggestedName,
    profileName,
    mode,
    interfaceProfileRef
  };
}

function mappingHostNamingAttributes(className) {
  const attributes = mappingEditorClassAttributes(className);
  const code = attributes.find(item => sameNormalized(item.name, 'Code'));
  return [{ name: 'Code', description: code?.description }, ...attributes.filter(({ name }) =>
    name && /^[a-z0-9_]+$/i.test(name) && !sameNormalized(name, 'Code'))];
}

function renderMappingHostNaming() {
  const enabled = $('#mappingHostNamingEnabled');
  enabled.disabled = !selectedMappingHostProfile() || Boolean(selectedMappingHostProfile()?.hostNaming);
  $('#mappingHostNamingFields').classList.toggle('hidden', !enabled.checked);
  $('#mappingHostNamingVisibleField').classList.toggle('hidden', $('#mappingHostNamingSame').checked);
}

function loadMappingHostNaming(profile) {
  $('#mappingHostNamingEnabled').checked = !profile || Boolean(profile.hostNaming);
  $('#mappingHostNamingHost').value = mapAttributeTokens(profile?.hostNaming?.host ?? defaultHostNamePattern, mappingAttributeName);
  $('#mappingHostNamingSame').checked = profile?.hostNaming?.name == null;
  $('#mappingHostNamingVisible').value = mapAttributeTokens(profile?.hostNaming?.name ?? defaultHostNamePattern, mappingAttributeName);
}

function ensureMappingHostNamingFields(fields, className, naming) {
  if (!naming) return;
  const attributes = mappingHostNamingAttributes(className);
  function bind(name) {
    if (sameNormalized(name, 'Code')) return 'Code';
    const attribute = attributes.find(item => item.name === name);
    const field = sourceFieldRuleForDirectAttribute(className, attribute, name);
    const known = Object.entries(fields).find(([, existing]) => sourceFieldRulesShareCmdbPath(existing, field));
    if (known) return known[0];
    const key = disambiguateSourceFieldKey(name, field, fields);
    fields[key] ??= field;
    return key;
  }
  for (const key of ['host', 'name']) {
    if (naming[key] != null) naming[key] = mapAttributeTokens(naming[key], bind);
  }
}

function validateMappingProfileForm(options = {}) {
  if (!state.mappingDraftRules) {
    return { valid: false, message: t('mapping.status.profileLoadRulesFirst') };
  }

  const values = mappingProfileFormValues();
  if (values.hostNaming) {
    const attributes = mappingHostNamingAttributes(values.className).map(item => item.name);
    for (const pattern of [values.hostNaming.host, ...(values.hostNaming.name == null ? [] : [values.hostNaming.name])]) {
      const fields = hostNameFields(pattern);
      if (!fields || fields.some(field => !attributes.includes(field) && !sameNormalized(field, 'Code'))) {
        return { valid: false, message: t('mapping.hostNamingInvalid') };
      }
    }
    const preview = { ...values.hostNaming };
    ensureMappingHostNamingFields({ ...state.mappingDraftRules.source?.fields }, values.className, preview);
    if (Object.values(preview).some(pattern => !hostNameFields(pattern))) {
      return { valid: false, message: t('mapping.hostNamingInvalid') };
    }
  }
  if (!values.className) {
    return { valid: false, message: t('mapping.status.profileClassRequired') };
  }
  if (!values.field) {
    return { valid: false, message: t('mapping.status.profileFieldRequired') };
  }
  if (!values.profileName) {
    return { valid: false, message: t('mapping.status.profileNameRequired') };
  }
  const detectedKind = sourceFieldAddressKind(values.field, values.fieldRule);
  const recognizedOnly = mappingProfileRecognizedOnly();
  if (recognizedOnly && !['ip', 'dns'].includes(detectedKind)) {
    return { valid: false, message: tf('mapping.status.profileFieldNotAddress', { field: values.field }) };
  }
  const compatibility = interfaceAddressCompatibilityIssue(values.field, values.fieldRule, 'interfaceAddress', { mode: values.mode });
  if (compatibility && (recognizedOnly || compatibility.code !== 'unknownFieldForInterfaceTarget')) {
    return { valid: false, message: mappingFieldTargetCompatibilityMessage(values.field, values.fieldRule, 'interfaceAddress', { mode: values.mode }) };
  }
  if (options.action === 'create' && hostProfileNameExists(currentMappingRules(), values.profileName)) {
    return { valid: false, message: tf('mapping.status.profileNameExists', { profile: values.profileName }) };
  }
  if (options.action === 'create' && values.kind === 'main' && classHasHostProfile(currentMappingRules(), values.className)) {
    return { valid: false, message: t('mapping.status.profileMainExists') };
  }
  if (options.action === 'create' && values.kind === 'additional' && !classHasHostProfile(currentMappingRules(), values.className)) {
    return { valid: false, message: t('mapping.status.profileAdditionalNeedsMain') };
  }
  if (options.action === 'save') {
    const selected = selectedMappingHostProfile();
    if (!selected) {
      return { valid: false, message: t('mapping.status.profileNoSelection') };
    }
    const oldKind = typeof selected.isMainProfile === 'boolean' ? (selected.isMainProfile ? 'main' : 'additional') : String(selected.hostNameTemplate ?? '').includes('HostProfileName') ? 'additional' : 'main';
    const oldClass = mappingProfileContext(selected)?.className;
    const oldInterface = mappingProfilePrimaryInterface(selected);
    const defaultInterfaceCondition = { expression: conditionLeaf(oldInterface.valueField, 'exists') };
    if (oldKind !== values.kind || !sameNormalized(oldClass, values.className)
      || (oldInterface.valueField !== values.field && (oldKind === 'additional' || (oldInterface.when && JSON.stringify(oldInterface.when) !== JSON.stringify(defaultInterfaceCondition))))) {
      return { valid: false, message: 'Изменение типа, класса или поля с пользовательским условием требует отдельной настройки профиля.' };
    }
    const normalizedSelected = normalizeToken(normalizeRuleName(selected.name));
    const duplicate = (currentMappingRules().hostProfiles ?? []).some(profile =>
      normalizeToken(normalizeRuleName(profile.name)) === normalizeToken(values.profileName)
      && normalizeToken(normalizeRuleName(profile.name)) !== normalizedSelected);
    if (duplicate) {
      return { valid: false, message: tf('mapping.status.profileNameExists', { profile: values.profileName }) };
    }
  }

  return { valid: true, values };
}

function renderMappingProfilesList() {
  const container = $('#mappingProfilesList');
  if (!container) {
    return;
  }

  clear(container);
  const className = selectedMappingProfileClassName();
  if (!state.mappingDraftRules) {
    container.append(el('div', 'mapping-delete-empty', t('mapping.status.profileLoadRulesFirst')));
    return;
  }
  if (!className) {
    container.append(el('div', 'mapping-delete-empty', t('mapping.status.profileChooseClass')));
    return;
  }

  const profiles = mappingHostProfilesForClass(currentMappingRules(), className);
  if (profiles.length === 0) {
    container.append(el('div', 'mapping-delete-empty', t('mapping.status.profileNoProfilesForClass')));
    return;
  }

  container.replaceChildren(...profiles.map(profile => mappingProfileRow(profile)));
}

function mappingProfileRow(profile) {
  const name = profile.name || 'default';
  const firstInterface = mappingProfilePrimaryInterface(profile);
  const classNames = ruleClassConditions(profile);
  const assignmentCount = countHostProfileScopedRules(currentMappingRules(), name);
  const row = el('div', 'mapping-profile-row', '');
  row.classList.toggle('is-selected', normalizeToken(name) === normalizeToken(state.mappingProfileSelectedName));
  row.append(
    profileRowCell(name, mappingProfileKindLabel(profile)),
    profileRowCell(classNames.join(', ') || t('mapping.option.anyClass'), t('mapping.cmdbClass')),
    profileRowCell(firstInterface.valueField || profile.valueField || '-', `${firstInterface.mode || profile.mode || 'auto'} / ${firstInterface.interfaceProfileRef || firstInterface.interfaceRef || profile.interfaceProfileRef || profile.interfaceRef || 'agent'}`),
    profileRowCell(String(assignmentCount), t('mapping.profileAssignments'))
  );
  const actions = el('div', 'mapping-profile-row-actions', '');
  const selectButton = el('button', 'secondary', t('mapping.profileSelect'));
  selectButton.type = 'button';
  selectButton.dataset.profileAction = 'select';
  selectButton.dataset.profileName = name;
  const deleteButton = el('button', 'danger', t('mapping.profileDeleteShort'));
  deleteButton.type = 'button';
  deleteButton.dataset.profileAction = 'delete';
  deleteButton.dataset.profileName = name;
  actions.append(selectButton, deleteButton);
  row.append(actions);
  setHelp(row, tf('tooltip.mappingProfileRow', { profile: name, count: String(assignmentCount) }));
  return row;
}

function profileRowCell(title, meta) {
  const cell = el('div', '', '');
  cell.append(el('div', 'mapping-profile-title', title), el('div', 'mapping-profile-meta', meta));
  return cell;
}

function mappingProfileKindLabel(profile) {
  return String(profile.hostNameTemplate ?? '').includes('HostProfileName')
    ? t('mapping.profileKindAdditional')
    : t('mapping.profileKindMain');
}

function mappingProfilePrimaryInterface(profile) {
  return (profile.interfaces ?? [])[0] ?? {};
}

function mappingHostProfilesForClass(rules, className) {
  return (rules.hostProfiles ?? [])
    .filter(profile => hostProfileAppliesToClass(profile, className))
    .sort((left, right) => (Number(left.priority) || 0) - (Number(right.priority) || 0) || compareText(left.name, right.name));
}

function selectedMappingHostProfile(rules = currentMappingRules()) {
  const selectedName = normalizeToken(state.mappingProfileSelectedName);
  if (!selectedName) {
    return null;
  }
  return (rules.hostProfiles ?? []).find(profile => normalizeToken(profile.name) === selectedName) ?? null;
}

function selectedMappingRuleProfile(rules = currentMappingRules()) {
  const selectedName = normalizeToken($('#mappingRuleProfile')?.value || state.mappingRuleProfileName);
  if (!selectedName) {
    return null;
  }
  return (rules.hostProfiles ?? []).find(profile => normalizeToken(profile.name) === selectedName) ?? null;
}

function mappingProfileContext(profile) {
  if (!profile) {
    return null;
  }

  const classes = ruleClassConditions(profile)
    .map(className => catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, className))
    .filter(Boolean);
  const uniqueClasses = [...new Map(classes.map(className => [normalizeClassName(className), className])).values()];
  return uniqueClasses.length === 1 ? { profile, className: uniqueClasses[0] } : null;
}

function populateMappingRuleProfiles(options = {}) {
  const select = $('#mappingRuleProfile');
  if (!select) {
    return;
  }

  const requested = options.selectedValue !== undefined
    ? options.selectedValue
    : state.mappingRuleProfileName || select.value;
  const profiles = (currentMappingRules().hostProfiles ?? [])
    .map(profile => mappingProfileContext(profile))
    .filter(Boolean)
    .sort((left, right) => compareText(left.profile.name, right.profile.name));
  const profileOptions = profiles.map(({ profile, className }) => ({
    value: profile.name,
    label: `${profile.name} / ${className}`
  }));
  setSelectOptions(select, [
    { value: '', label: t(profileOptions.length ? 'mapping.option.chooseRuleProfile' : 'mapping.option.noRuleProfiles') },
    ...profileOptions
  ], requested);
  select.disabled = !state.mappingDraftRules || profileOptions.length === 0;
  state.mappingRuleProfileName = select.value;
}

function handleMappingRuleProfileChange() {
  state.mappingRuleProfileName = $('#mappingRuleProfile')?.value ?? '';
  renderMappingRuleTree();
  setMappingEditorStatusForDraft(mappingEditorActionStatus());
  if (state.mappingEditAction === 'delete') {
    return;
  }
  if (state.mappingEditAction === 'modify') {
    if ($('#mappingModifyRule')) {
      $('#mappingModifyRule').value = '';
    }
    clearMappingEditorRuleForm();
    populateMappingModifyFilterControls({ autoSelect: false });
    return;
  }

  applyMappingProfileScopeContext();
  resetMappingConditionIfAutomatic();
  renderMappingConditionBuilder();
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function updateMappingProfileControls() {
  renderMappingHostNaming();
  const hasDraft = Boolean(state.mappingDraftRules);
  const selected = Boolean(selectedMappingHostProfile());
  const validation = validateMappingProfileForm({ action: selected ? 'save' : 'create' });
  const status = $('#mappingProfileStatus');
  if (status) {
    status.textContent = validation.valid
      ? (selected ? t('mapping.status.profileReadyToSave') : t('mapping.status.profileReadyToCreate'))
      : validation.message;
    status.classList.toggle('is-valid', validation.valid);
    status.classList.toggle('is-invalid', !validation.valid && hasDraft);
  }
  if ($('#mappingProfileCreate')) {
    $('#mappingProfileCreate').disabled = !hasDraft || !validateMappingProfileForm({ action: 'create' }).valid;
  }
  if ($('#mappingProfileSave')) {
    $('#mappingProfileSave').disabled = !hasDraft || !selected || !validateMappingProfileForm({ action: 'save' }).valid;
  }
  if ($('#mappingProfileDelete')) {
    $('#mappingProfileDelete').disabled = !hasDraft || !selected;
  }
}

function handleMappingProfileClassChange() {
  loadMappingHostNaming(null);
  setMappingProfileClassName($('#mappingProfileClass')?.value ?? '');
  state.mappingProfileSelectedName = '';
  renderProfileStrategies(true);
  $('#mappingProfileName').value = '';
  $('#mappingProfileMode').dataset.userTouched = '';
  populateMappingProfileFields({ selectedValue: '' });
  syncMappingProfileKindDefault();
  updateMappingProfilesPanel();
}

function handleMappingProfileKindChange() {
  $('#mappingProfileName').value = '';
  updateMappingProfilesPanel();
}

function handleMappingProfileFieldChange() {
  $('#mappingProfileName').value = '';
  $('#mappingProfileMode').dataset.userTouched = '';
  updateMappingProfilesPanel();
}

function handleMappingProfileRecognizedOnlyChange() {
  populateMappingProfileFields();
  syncMappingProfileSuggestedValues();
  updateMappingProfileControls();
}

function syncMappingProfileKindDefault() {
  const className = selectedMappingProfileClassName();
  const kind = $('#mappingProfileKind');
  if (kind && className) {
    kind.value = classHasHostProfile(currentMappingRules(), className) ? 'additional' : 'main';
  }
}

function handleMappingProfileListClick(event) {
  const button = event.target.closest('button[data-profile-action]');
  if (!button) {
    return;
  }

  const action = button.dataset.profileAction;
  state.mappingProfileSelectedName = button.dataset.profileName ?? '';
  if (action === 'select') {
    loadMappingHostProfileIntoForm(state.mappingProfileSelectedName);
    return;
  }
  if (action === 'delete') {
    loadMappingHostProfileIntoForm(state.mappingProfileSelectedName);
    deleteMappingHostProfile();
  }
}

function loadMappingHostProfileIntoForm(profileName) {
  const profile = (currentMappingRules().hostProfiles ?? []).find(item => normalizeToken(item.name) === normalizeToken(profileName));
  if (!profile) {
    setMappingProfileStatus(t('mapping.status.profileNoSelection'), 'warning');
    return;
  }

  const className = ruleClassConditions(profile)[0] ?? selectedMappingProfileClassName();
  loadMappingHostNaming(profile);
  const item = mappingProfilePrimaryInterface(profile);
  const field = item.valueField || profile.valueField || '';
  setMappingProfileClassName(className);
  if ($('#mappingProfileClass')) {
    $('#mappingProfileClass').value = className;
  }
  if (field && mappingProfileRecognizedOnly()) {
    const fieldRule = currentMappingRules().source?.fields?.[field] ?? {};
    if (!['ip', 'dns'].includes(sourceFieldAddressKind(field, fieldRule)) && $('#mappingProfileRecognizedOnly')) {
      $('#mappingProfileRecognizedOnly').checked = false;
    }
  }
  populateMappingProfileFields({ selectedValue: field });
  if ($('#mappingProfileField')) {
    $('#mappingProfileField').value = field;
  }
  if ($('#mappingProfileKind')) {
    $('#mappingProfileKind').value = typeof profile.isMainProfile === 'boolean'
      ? (profile.isMainProfile ? 'main' : 'additional')
      : String(profile.hostNameTemplate ?? '').includes('HostProfileName') ? 'additional' : 'main';
  }
  if ($('#mappingProfileName')) {
    $('#mappingProfileName').value = profile.name || '';
  }
  if ($('#mappingProfileMode')) {
    $('#mappingProfileMode').value = item.mode || profile.mode || 'ip';
    $('#mappingProfileMode').dataset.userTouched = '1';
  }
  populateMappingProfileInterfaceProfiles({ selectedValue: item.interfaceProfileRef || item.interfaceRef || profile.interfaceProfileRef || profile.interfaceRef || 'agent' });
  state.mappingProfileSelectedName = profile.name || '';
  renderProfileStrategies(true);
  renderMappingProfilesList();
  updateMappingProfileControls();
  updateMappingEditorFormState();
  setMappingProfileStatus(tf('mapping.status.profileLoaded', { profile: profile.name || 'default' }), 'success');
}

function createMappingHostProfile() {
  const validation = validateMappingProfileForm({ action: 'create' });
  if (!validation.valid) {
    setMappingProfileStatus(validation.message, 'warning');
    updateMappingProfileControls();
    return;
  }

  const rules = cloneJson(state.mappingDraftRules);
  const values = validation.values;
  if (!ensureProfileEventRoutes(rules)) {
    return;
  }
  ensureMappingEditorClass(rules, values.className);
  ensureMappingProfileSourceField(rules, values.className, values.field);
  const hostNaming = values.hostNaming ?? { host: defaultHostNamePattern };
  ensureMappingHostNamingFields(rules.source.fields, values.className, hostNaming);
  const fieldRule = rules.source?.fields?.[values.field] ?? values.fieldRule;
  const result = ensureMinimalHostProfileForClass(
    rules,
    values.className,
    values.field,
    fieldRule,
    { mode: values.mode },
    {
      forceAdditional: values.kind === 'additional',
      profileName: values.profileName,
      hostNaming,
      interfaceProfileRef: values.interfaceProfileRef
    });
  if (!result.created) {
    setMappingProfileStatus(t('mapping.status.profileNotCreated'), 'warning');
    return;
  }

  saveProfileStrategies(result.profile);
  pushMappingHistory(rules);
  state.mappingProfileSelectedName = result.profileName;
  rerenderMappingDraft(tf('mapping.status.profileCreated', { profile: result.profileName, className: values.className }));
  loadMappingHostProfileIntoForm(result.profileName);
}

function saveMappingHostProfile() {
  const validation = validateMappingProfileForm({ action: 'save' });
  if (!validation.valid) {
    setMappingProfileStatus(validation.message, 'warning');
    updateMappingProfileControls();
    return;
  }

  const rules = cloneJson(state.mappingDraftRules);
  const oldName = state.mappingProfileSelectedName;
  const index = (rules.hostProfiles ?? []).findIndex(profile => normalizeToken(profile.name) === normalizeToken(oldName));
  if (index < 0) {
    setMappingProfileStatus(t('mapping.status.profileNoSelection'), 'warning');
    return;
  }

  const values = validation.values;
  if (rules.hostProfiles[index].enabled !== false && !ensureProfileEventRoutes(rules)) {
    return;
  }
  ensureMappingEditorClass(rules, values.className);
  ensureMappingProfileSourceField(rules, values.className, values.field);
  ensureMappingHostNamingFields(rules.source.fields, values.className, values.hostNaming);
  rules.hostProfiles[index] = buildUpdatedHostProfile(rules.hostProfiles[index], values);
  saveProfileStrategies(rules.hostProfiles[index]);
  const renamedRefs = oldName && oldName !== values.profileName
    ? renameHostProfileReferences(rules, oldName, values.profileName)
    : 0;
  pushMappingHistory(rules);
  state.mappingProfileSelectedName = values.profileName;
  if (sameNormalized(state.mappingRuleProfileName, oldName)) {
    state.mappingRuleProfileName = values.profileName;
  }
  rerenderMappingDraft(tf('mapping.status.profileUpdated', {
    profile: values.profileName,
    refs: String(renamedRefs)
  }));
  loadMappingHostProfileIntoForm(values.profileName);
}

function ensureProfileEventRoutes(rules) {
  const routes = rules.eventRoutingRules ?? [];
  const create = routes.find(route => String(route.eventType ?? '').toLowerCase() === 'create');
  const update = routes.find(route => String(route.eventType ?? '').toLowerCase() === 'update');
  const enabled = route => Boolean(route && route.publish !== false);
  if (enabled(create) || enabled(update)) return true;
  if (!create || !update) {
    setMappingProfileStatus(t('mapping.routes.missing'), 'warning');
    return false;
  }
  if (!window.confirm(t('mapping.routes.confirm'))) {
    setMappingProfileStatus(t('mapping.routes.cancelled'), 'warning');
    return false;
  }
  create.publish = true;
  update.publish = true;
  return true;
}

function deleteMappingHostProfile() {
  const profile = selectedMappingHostProfile();
  if (!profile) {
    setMappingProfileStatus(t('mapping.status.profileNoSelection'), 'warning');
    return;
  }

  const previewRules = cloneJson(state.mappingDraftRules);
  const preview = removeHostProfileAndDependentConfiguration(previewRules, profile.name || '');
  if (!confirm(tf('mapping.confirm.deleteProfile', {
    profile: profile.name || 'default',
    rules: String(preview.removedRules),
    fields: String(preview.removedFields.length),
    classes: String(preview.removedClasses.length)
  }))) {
    return;
  }

  const rules = cloneJson(state.mappingDraftRules);
  const removed = removeHostProfileAndDependentConfiguration(rules, profile.name || '');
  pushMappingHistory(rules);
  const profileName = profile.name || 'default';
  state.mappingProfileSelectedName = '';
  if (sameNormalized(state.mappingRuleProfileName, profileName)) {
    state.mappingRuleProfileName = '';
  }
  resetMappingProfileForm({ silent: true });
  rerenderMappingDraft(tf('mapping.status.profileDeleted', { profile: profileName, count: String(removed.removedRules) }));
}

function resetMappingProfileForm(options = {}) {
  loadMappingHostNaming(null);
  state.mappingProfileSelectedName = '';
  renderProfileStrategies(true);
  if (options.clearClass) {
    state.mappingProfileClassName = '';
    if ($('#mappingProfileClass')) {
      $('#mappingProfileClass').value = '';
    }
  }
  if ($('#mappingProfileName')) {
    $('#mappingProfileName').value = '';
  }
  if ($('#mappingProfileField')) {
    $('#mappingProfileField').value = '';
  }
  if ($('#mappingProfileMode')) {
    $('#mappingProfileMode').value = 'ip';
    $('#mappingProfileMode').dataset.userTouched = '';
  }
  if ($('#mappingProfileInterfaceProfile')) {
    $('#mappingProfileInterfaceProfile').value = 'agent';
  }
  syncMappingProfileKindDefault();
  updateMappingProfilesPanel();
  updateMappingEditorFormState();
  if (options.clearStatus) {
    setMappingProfileStatus('', '');
  }
  if (!options.silent) {
    setMappingProfileStatus(t('mapping.status.profileReset'), 'success');
  }
}

function ensureMappingProfileSourceField(rules, className, field) {
  rules.source ??= {};
  rules.source.fields ??= {};
  if (rules.source.fields[field]) {
    return;
  }

  const generatedOption = state.mappingProfileFieldOptions?.get(field);
  if (generatedOption?.fieldRule) {
    rules.source.fields[field] = cloneJson(generatedOption.fieldRule);
    return;
  }

  const attribute = mappingEditorClassAttributes(className)
    .find(item => equalsIgnoreCase(item.name, field));
  rules.source.fields[field] = sourceFieldRuleForDirectAttribute(className, attribute, field);
}

function buildUpdatedHostProfile(existing, values) {
  const profile = cloneJson(existing);
  if (values.hostNaming) profile.hostNaming = values.hostNaming;
  profile.name = values.profileName;
  profile.isMainProfile = values.kind !== 'additional';
  const currentInterfaces = Array.isArray(profile.interfaces) ? profile.interfaces : [];
  const first = cloneJson(currentInterfaces[0] ?? {});
  const previousField = first.valueField || profile.valueField || '';
  const defaultCondition = { expression: conditionLeaf(previousField, 'exists') };
  first.name = `${values.profileName}-${normalizeRuleName(values.interfaceProfileRef) || 'interface'}-${values.mode}`;
  first.priority = Number(first.priority ?? 10);
  delete first.interfaceRef;
  first.interfaceProfileRef = values.interfaceProfileRef;
  first.mode = values.mode;
  first.valueField = values.field;
  if (previousField !== values.field && JSON.stringify(first.when) === JSON.stringify(defaultCondition)) first.when = { expression: conditionLeaf(values.field, 'exists') };
  profile.interfaces = [first, ...currentInterfaces.slice(1)];
  return profile;
}

function renameHostProfileReferences(rules, oldName, newName) {
  let changed = 0;
  for (const collection of mappingRuleCollections().filter(item => item.key !== 'hostProfiles')) {
    for (const rule of asArray(rules[collection.key])) {
      changed += replaceConditionExactValue(rule.when?.expression, 'hostProfile', oldName, newName);
    }
  }
  return changed;
}

function countHostProfileScopedRules(rules, profileName) {
  return mappingRuleCollections()
    .filter(item => item.key !== 'hostProfiles')
    .reduce((count, collection) => count + asArray(rules[collection.key])
      .filter(rule => ruleMatchesHostProfile(rule, profileName)).length, 0);
}

function ruleMatchesHostProfile(rule, profileName) {
  return sameNormalized(requiredHostProfileName(rule), profileName);
}

function hostProfileConditionValues(rule) {
  return conditionExactValues(rule?.when, 'hostProfile');
}

function setMappingProfileStatus(message, level = '') {
  const status = $('#mappingProfileStatus');
  if (!status) {
    return;
  }
  status.textContent = message;
  status.classList.toggle('is-valid', level === 'success');
  status.classList.toggle('is-invalid', level === 'warning' || level === 'error');
}

function mappingProfileSelectionContext() {
  return mappingProfileContext(selectedMappingHostProfile());
}

function mappingProfileEditorContext() {
  return mappingProfileContext(selectedMappingRuleProfile());
}

function mappingProfileScopeContext() {
  return mappingProfileEditorContext();
}

function selectedMappingProfileScopeName() {
  const scope = mappingProfileScopeContext();
  return scope?.profile.name || '';
}

function updateMappingProfileScopeControls() {
  updateMappingProfileScopePresentation();
}

function updateMappingProfileScopePresentation() {
  const scope = mappingProfileEditorContext();
  const classRow = $('#mappingEditClassRow');
  const fieldRow = $('#mappingEditFieldRow');
  const fieldLabel = $('#mappingEditFieldLabel');
  const conditionEditor = $('#mappingConditionEditor');
  const target = readMappingEditorTarget({ applyStringTemplate: false });
  const dynamicValueField = isDynamicFromLeafTarget(target);
  classRow?.classList.add('hidden');
  fieldRow?.classList.toggle('hidden', !scope || !dynamicValueField);
  conditionEditor?.classList.toggle('is-disabled', !scope);
  $('#mappingConditionBuilder').setAttribute('aria-disabled', String(!scope));
  conditionEditor?.querySelectorAll('button:not(#conditionHelp), select, input').forEach(control => {
    control.disabled = !scope;
  });
  if (fieldLabel) {
    fieldLabel.textContent = t('mapping.dynamicValueField');
  }
}

function isMappingEditorDynamicValueTarget() {
  return isDynamicFromLeafTarget(readMappingEditorTarget({ applyStringTemplate: false }));
}

function applyMappingProfileScopeContext() {
  const classSelect = $('#mappingEditClass');
  const fieldSelect = $('#mappingEditField');
  const targetSelect = $('#mappingEditZabbixObject');
  if (!classSelect || !fieldSelect || !targetSelect) {
    return;
  }

  const scope = mappingProfileScopeContext();
  const previousField = fieldSelect.value;
  const previousTarget = targetSelect.value;
  populateMappingEditorClasses();
  const fieldRule = previousField
    ? currentMappingRules().source?.fields?.[previousField] ?? state.mappingEditorFieldOptions?.get(previousField)?.fieldRule
    : null;
  const fieldCompatible = !scope || !previousField
    || (fieldRule && isMappingSourceFieldCompatibleWithClass(scope.className, previousField, fieldRule, currentMappingRules()));
  const selectedField = fieldCompatible ? previousField : '';
  refreshMappingEditorDependentControls({
    selectedField,
    selectedTarget: selectedField ? previousTarget : ''
  });
}

function updateMappingModifyRuleContext() {
  highlightMappingRule();
  const node = $('#mappingModifyRuleContext');
  if (!node) {
    return;
  }

  const visible = state.mappingMode === 'edit' && state.mappingEditAction === 'modify';
  node.classList.toggle('hidden', !visible);
  if (!visible) {
    node.textContent = '';
    return;
  }

  const item = selectedMappingModifyItem(currentMappingRules());
  if (!item) {
    node.textContent = t('mapping.status.noModifyRuleContext');
    return;
  }

  const meta = mappingDeleteRuleMeta(item.rule, item.collection.type, currentMappingRules());
  node.textContent = tf('mapping.status.modifyRuleContext', {
    collection: item.collection.label,
    rule: ruleDisplayName(item.rule),
    meta
  });
}

function updateMappingEditorFormState() {
  updateRuleStrategy();
  updateMappingModifyRuleContext();
  updateMappingProfileScopeControls();
  const formState = mappingEditorFormValidation();
  for (const selector of mappingEditorFormControlSelectors) {
    setMappingEditorControlState(selector, 'normal', '');
  }
  for (const [selector, status] of Object.entries(formState.controls)) {
    setMappingEditorControlState(selector, status.level, status.message);
  }

  const formStateNode = $('#mappingEditorFormState');
  if (formStateNode) {
    formStateNode.textContent = formState.summary;
    formStateNode.classList.toggle('is-valid', formState.level === 'valid');
    formStateNode.classList.toggle('is-invalid', formState.level === 'invalid');
    formStateNode.classList.toggle('is-stale', formState.level === 'stale');
  }

  const saveButton = $('#mappingAddRule');
  if (saveButton && ['add', 'modify'].includes(state.mappingEditAction)) {
    saveButton.disabled = !formState.canSave;
  }
  const resetButton = $('#mappingResetForm');
  if (resetButton) {
    resetButton.disabled = !state.mappingDraftRules;
  }
}

function setMappingEditorControlState(selector, level = 'normal', message = '') {
  const control = $(selector);
  const wrapper = control?.closest('label');
  if (!wrapper) {
    return;
  }

  wrapper.classList.toggle('mapping-editor-control-valid', level === 'valid');
  wrapper.classList.toggle('mapping-editor-control-invalid', level === 'invalid');
  wrapper.classList.toggle('mapping-editor-control-stale', level === 'stale');
  wrapper.title = message || '';
}

function mappingEditorFormValidation() {
  if (state.mappingMode !== 'edit' || !['add', 'modify'].includes(state.mappingEditAction)) {
    return {
      canSave: false,
      level: 'normal',
      summary: '',
      controls: {}
    };
  }
  if (!state.mappingDraftRules) {
    return {
      canSave: false,
      level: 'invalid',
      summary: t('mapping.status.loadMappingFirst'),
      controls: {}
    };
  }

  const className = $('#mappingEditClass')?.value ?? '';
  const field = $('#mappingEditField')?.value ?? '';
  const type = $('#mappingEditTargetType')?.value ?? '';
  const targetValue = $('#mappingEditZabbixObject')?.value ?? '';
  const priority = Number($('#mappingEditPriority')?.value || 0);
  const selectedModifyRule = selectedMappingModifyItem(state.mappingDraftRules);
  const fieldRule = field
    ? currentMappingRules().source?.fields?.[field] ?? state.mappingEditorFieldOptions?.get(field)?.fieldRule ?? {}
    : {};
  const target = targetValue ? readMappingEditorTarget() : {};
  const requiresValueField = isDynamicFromLeafTarget(target);
  const classOption = [...($('#mappingEditClass')?.options ?? [])]
    .find(option => normalizeClassName(option.value) === normalizeClassName(className));
  const controls = {
    '#mappingModifyRule': { level: 'valid', message: t('mapping.status.ruleForModifySelected') },
    '#mappingRuleProfile': { level: 'valid', message: t('mapping.status.profileScopeConditionRequired') },
    '#mappingEditClass': { level: 'valid', message: className ? t('mapping.status.classSelected') : t('mapping.status.noClassRestriction') },
    '#mappingEditField': { level: 'valid', message: t('mapping.status.leafSelected') },
    '#mappingEditTargetType': { level: 'valid', message: t('mapping.status.structureCompatible') },
    '#mappingEditZabbixObject': { level: 'valid', message: t('mapping.status.targetSelected') },
    '#mappingEditPriority': { level: 'valid', message: t('mapping.status.prioritySet') },
    '#mappingEditRuleName': { level: 'valid', message: t('mapping.status.ruleNameSetOrAuto') }
  };
  const messages = [];
  const staleMessages = [];

  if (state.mappingEditAction === 'modify' && !selectedModifyRule) {
    return {
      canSave: false,
      level: 'invalid',
      summary: t('mapping.status.noModifyRule'),
      controls: {
        '#mappingModifyRule': { level: 'invalid', message: t('mapping.status.modifyNeedsRule') }
      }
    };
  }

  if (classOption?.disabled) {
    controls['#mappingEditClass'] = { level: 'invalid', message: t('mapping.status.superclassNotAllowed') };
    messages.push(t('mapping.status.selectConcreteClass'));
  }

  const profileScope = mappingProfileScopeContext();
  if (!profileScope) {
    const message = selectedMappingRuleProfile()
      ? t('mapping.status.profileClassInvalid')
      : t('mapping.status.profileRequired');
    controls['#mappingRuleProfile'] = { level: 'invalid', message };
    controls['#mappingEditClass'] = { level: 'invalid', message };
    messages.push(message);
  } else if (profileScope && normalizeClassName(className) !== normalizeClassName(profileScope.className)) {
    const message = t('mapping.status.profileClassInvalid');
    controls['#mappingEditClass'] = { level: 'invalid', message };
    messages.push(message);
  }

  if (profileScope) {
    const foreignConditionField = conditionFields({ expression: mappingConditionExpression() })
      .find(conditionField => !isMappingConditionFieldAllowedForCurrentContext(conditionField));
    if (foreignConditionField) {
      const message = tf('mapping.status.profileScopeConditionField', { field: foreignConditionField });
      controls['#mappingEditField'] = { level: 'invalid', message };
      messages.push(message);
    }
  }

  if (requiresValueField && !field) {
    controls['#mappingEditField'] = { level: 'invalid', message: t('mapping.status.chooseLeafField') };
    messages.push(t('mapping.status.chooseLeafField'));
  } else if (requiresValueField && !isMappingEditorFieldValidForClass(className, field)) {
    const message = tf('mapping.status.fieldMissingInClass', { field });
    controls['#mappingEditField'] = { level: 'invalid', message };
    messages.push(message);
  } else if (requiresValueField && !isMappingFieldAllowedForTarget(field, fieldRule, type)) {
    controls['#mappingEditField'] = { level: 'invalid', message: tf('mapping.status.fieldMultiValueIncompatible', { field, target: mappingTargetTypeLabel(type) }) };
    controls['#mappingEditTargetType'] = { level: 'invalid', message: t('mapping.status.chooseStructureForField') };
    messages.push(tf('mapping.status.fieldIncompatible', { field, target: mappingTargetTypeLabel(type) }));
  } else if (requiresValueField) {
    const compatibilityMessage = mappingFieldTargetCompatibilityMessage(field, fieldRule, type, target);
    if (compatibilityMessage) {
      controls['#mappingEditField'] = { level: 'invalid', message: compatibilityMessage };
      controls['#mappingEditZabbixObject'] = { level: 'invalid', message: compatibilityMessage };
      messages.push(compatibilityMessage);
    } else if (state.mappingEditorFieldOptionStates?.get(field) === 'stale') {
      controls['#mappingEditField'] = { level: 'stale', message: tf('mapping.status.fieldStale', { field }) };
      staleMessages.push(tf('mapping.status.fieldStaleShort', { field }));
    }
  }

  if (!type) {
    controls['#mappingEditTargetType'] = { level: 'invalid', message: t('mapping.status.chooseStructure') };
    messages.push(t('mapping.status.chooseStructure'));
  }

  if (!targetValue) {
    controls['#mappingEditZabbixObject'] = { level: 'invalid', message: t('mapping.status.chooseTarget') };
    messages.push(t('mapping.status.chooseTarget'));
  } else if (state.mappingEditorTargetOptionStates?.get(targetValue) === 'invalid') {
    controls['#mappingEditZabbixObject'] = { level: 'invalid', message: t('mapping.status.targetMissing') };
    messages.push(t('mapping.status.targetMissingSummary'));
  } else if (state.mappingEditorTargetOptionStates?.get(targetValue) === 'stale') {
    controls['#mappingEditZabbixObject'] = { level: 'stale', message: t('mapping.status.targetStale') };
    staleMessages.push(t('mapping.status.targetStaleShort'));
  } else if (isDynamicFromLeafTarget(target)) {
    controls['#mappingEditZabbixObject'] = { level: 'valid', message: t('mapping.status.dynamicTargetSelected') };
  } else {
    const templateConflicts = mappingEditorTemplateConflicts(type, target);
    if (templateConflicts.length > 0) {
      const message = tf('zabbixMetadata.conflictEditor', { message: templateConflictDisplay(templateConflicts[0]) });
      controls['#mappingEditZabbixObject'] = { level: 'invalid', message };
      messages.push(message);
    }
  }

  if (!Number.isFinite(priority) || priority < 1) {
    controls['#mappingEditPriority'] = { level: 'invalid', message: t('mapping.status.priorityPositive') };
    messages.push(t('mapping.status.priorityPositive'));
  }

  const conditionErrors = validateCondition({ expression: mappingConditionExpression() });
  if (conditionErrors.length > 0) {
    messages.push(conditionErrors[0]);
  }

  const changed = state.mappingEditAction === 'add' || mappingEditorFormHasChanges();
  if (state.mappingEditAction === 'modify' && !changed && messages.length === 0) {
    messages.push(t('mapping.status.ruleResetNeeded'));
  }

  if (messages.length > 0) {
    return {
      canSave: false,
      level: 'invalid',
      summary: messages[0],
      controls
    };
  }

  if (staleMessages.length > 0) {
    return {
      canSave: changed,
      level: 'stale',
      summary: tf('mapping.status.readyButStale', { details: staleMessages.join(' ') }),
      controls
    };
  }

  return {
    canSave: changed,
    level: 'valid',
    summary: state.mappingEditAction === 'modify'
      ? t('mapping.status.canModify')
      : t('mapping.status.canAdd'),
    controls
  };
}

function mappingEditorFormHasChanges() {
  const selected = selectedMappingModifyItem(state.mappingDraftRules);
  const candidate = mappingEditorRuleCandidate();
  if (!selected || !candidate) {
    return false;
  }

  if (selected.collection.key !== candidate.rulesKey || stableJson(selected.rule) !== stableJson(candidate.rule)) {
    return true;
  }

  return false;
}

function mappingEditorRuleCandidate() {
  const type = $('#mappingEditTargetType')?.value ?? '';
  const className = catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, $('#mappingEditClass')?.value ?? '');
  const field = $('#mappingEditField')?.value ?? '';
  const priority = Number($('#mappingEditPriority')?.value || 100);
  const targetValue = $('#mappingEditZabbixObject')?.value ?? '';
  const target = readMappingEditorTarget();
  if (!type || !targetValue || (isDynamicFromLeafTarget(target) && !field)) {
    return null;
  }

  const ruleName = ($('#mappingEditRuleName')?.value.trim() || buildMappingRuleName(type, className, field, target)).trim();
  const profileName = selectedMappingProfileScopeName();
  return {
    rulesKey: mappingRulesKey(type, target),
    rule: buildMappingEditorRule({ type, className, field, priority, target, ruleName, profileName })
  };
}

function applyMappingEditorRule() {
  if (state.mappingEditAction === 'modify') {
    modifyMappingConversionRule();
    return;
  }

  addMappingConversionRule();
}

function addMappingConversionRule() {
  if (!state.mappingDraftRules) {
    setMappingEditorStatus(t('mapping.status.loadMappingFirst'));
    return;
  }

  const formState = mappingEditorFormValidation();
  if (!formState.canSave) {
    updateMappingEditorFormState();
    setMappingEditorStatus(formState.summary, 'warning');
    return;
  }

  const rules = cloneJson(state.mappingDraftRules);
  const type = $('#mappingEditTargetType').value;
  const className = catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, $('#mappingEditClass').value);
  const field = $('#mappingEditField').value;
  const priority = Number($('#mappingEditPriority').value || 100);
  const target = readMappingEditorTarget();
  const profileName = selectedMappingProfileScopeName();
  if (isDynamicFromLeafTarget(target) && !field) {
    setMappingEditorStatus(t('mapping.status.chooseCompatibleFieldAdd'), 'warning');
    return;
  }

  if (isDynamicFromLeafTarget(target) && !isMappingEditorFieldValidForClass(className, field)) {
    setMappingEditorStatus(tf('mapping.status.classFieldMissing', { className, field }));
    return;
  }

  const selectedFieldRule = rules.source?.fields?.[field] ?? state.mappingEditorFieldOptions?.get(field)?.fieldRule ?? {};
  if (isDynamicFromLeafTarget(target) && !isMappingFieldAllowedForTarget(field, selectedFieldRule, type)) {
    setMappingEditorStatus(
      tf('mapping.status.multiValueScalarNotAllowed', { field, target: mappingTargetTypeLabel(type) }),
      'warning');
    return;
  }

  const ruleName = ($('#mappingEditRuleName').value.trim() || buildMappingRuleName(type, className, field, target)).trim();
  const rule = buildMappingEditorRule({ type, className, field, priority, target, ruleName, profileName });

  ensureMappingEditorClass(rules, className);
  ensureConditionSourceFields(rules, rule);
  if (isDynamicFromLeafTarget(target)) {
    ensureMappingEditorSourceField(rules, field);
  }
  ensureMappingEditorTemplateSourceFields(rules, mappingEditorStringTemplateForRule(type, field, target));
  const rulesKey = mappingRulesKey(type, target);
  rules[rulesKey] = Array.isArray(rules[rulesKey]) ? rules[rulesKey] : [];
  rules[rulesKey].push(rule);
  pushMappingHistory(rules);
  $('#mappingEditRuleName').value = '';
  clearMappingAdditionalProfileControls();
  rerenderMappingDraft(tf('mapping.status.addedRuleScopedProfile', { name: ruleName, profile: profileName }));
}

function populateMappingModifyRules(options = {}) {
  const select = $('#mappingModifyRule');
  if (!select) {
    return;
  }

  const rules = currentMappingRules();
  const previous = options.selectedValue !== undefined ? options.selectedValue : select.value;
  const scope = mappingModifyRuleScopeFilters();
  const items = options.items ?? mappingModifyScopedRuleItems(mappingModifyRuleItems(rules), scope, rules);
  const ruleOptions = items.map(item => ({
    value: item.operationKey,
    label: `${item.collection.label}: ${ruleDisplayName(item.rule)}`,
    meta: mappingDeleteRuleMeta(item.rule, item.collection.type, rules)
  }));
  const noRulesLabel = !scope.profileName
    ? t($('#mappingRuleProfile')?.options.length > 1 ? 'mapping.option.chooseRuleProfile' : 'mapping.option.noRuleProfiles')
    : mappingModifyScopeIsActive(scope)
    ? t('mapping.option.noRulesForModifyScope')
    : t('mapping.option.noRulesToModify');

  setSelectOptions(select, ruleOptions.length > 0
    ? [
      {
        value: '',
        label: t('mapping.option.chooseRule'),
        status: 'invalid',
        meta: t('mapping.option.modifyStartsWithoutRuleMeta')
      },
      ...ruleOptions
    ]
    : [{ value: '', label: noRulesLabel, disabled: true }], previous);
}

function populateMappingModifyFilterControls(options = {}) {
  const rules = currentMappingRules();
  const scope = mappingModifyRuleScopeFilters();
  const allItems = mappingModifyScopedRuleItems(mappingModifyRuleItems(rules), scope, rules);
  const filters = normalizedMappingModifyFilters(mappingModifyFilterValues());
  if (!filters.className && scope.className) {
    filters.className = scope.className;
  }
  if (options.autoSelect) {
    autoFillMappingModifyFilters(filters, allItems, options.changed);
  }

  const filteredItems = mappingModifyRuleItemsMatching(allItems, filters, rules);
  if (options.autoSelect && filteredItems.length === 1) {
    $('#mappingModifyRule').value = filteredItems[0].operationKey;
    populateMappingModifyRules({ items: filteredItems, selectedValue: filteredItems[0].operationKey });
    loadSelectedMappingRuleIntoEditor({ silent: true });
    refreshMappingEditorDependentControls();
    setMappingEditorStatus(tf('mapping.status.autoSelected', { name: ruleDisplayName(filteredItems[0].rule) }));
    return;
  }

  populateMappingModifyRules({ items: filteredItems, selectedValue: '' });
  populateMappingModifyClassFilter(filteredItems, filters.className);
  populateMappingModifyFieldFilter(filteredItems, filters.field, rules);
  populateMappingModifyStructureFilter(filteredItems, filters.type);
  populateMappingModifyTargetFilter(filteredItems, filters.targetValue, rules);
  updateMappingEditorSuggestedName();
  updateMappingEditorFormState();
}

function mappingModifyFilterValues() {
  return {
    className: $('#mappingEditClass')?.value ?? '',
    field: $('#mappingEditField')?.value ?? '',
    type: $('#mappingEditTargetType')?.value ?? '',
    targetValue: $('#mappingEditZabbixObject')?.value ?? ''
  };
}

function normalizedMappingModifyFilters(filters = {}) {
  return {
    className: filters.className ?? '',
    field: filters.field ?? '',
    type: filters.type ?? '',
    targetValue: filters.targetValue ?? ''
  };
}

function autoFillMappingModifyFilters(filters, allItems, changed) {
  const keys = ['className', 'field', 'type', 'targetValue'].filter(key => key !== changed);
  for (const key of keys) {
    if (filters[key]) {
      continue;
    }

    const candidates = mappingModifyRuleItemsMatching(allItems, filters, currentMappingRules());
    const values = uniqueMappingModifyFilterValues(candidates, key);
    if (values.length === 1) {
      filters[key] = values[0];
    }
  }
}

function uniqueMappingModifyFilterValues(items, key) {
  const values = new Map();
  for (const item of items) {
    const itemValues = {
      className: mappingModifyItemClasses(item),
      field: mappingModifyItemFields(item),
      type: [item.collection.type],
      targetValue: [mappingModifyItemTargetValue(item)]
    }[key] ?? [];
    for (const value of itemValues.filter(Boolean)) {
      values.set(normalizeToken(value), value);
    }
  }
  return [...values.values()];
}

function mappingModifyRuleItemsMatching(items, filters, rules) {
  return items.filter(item => mappingModifyRuleItemMatches(item, filters, rules));
}

function mappingModifyScopedRuleItems(items, scope, rules) {
  if (!scope.profileName) {
    return [];
  }
  return items.filter(item => mappingModifyRuleItemMatchesScope(item, scope, rules));
}

function mappingModifyRuleScopeFilters() {
  const profile = selectedMappingRuleProfile();
  return {
    className: mappingModifyScopeClassName(profile),
    profileName: profile?.name ?? ''
  };
}

function mappingModifyScopeClassName(profile = selectedMappingRuleProfile()) {
  return mappingProfileContext(profile)?.className ?? '';
}

function mappingModifyScopeIsActive(scope = {}) {
  return Boolean(scope.className || scope.profileName);
}

function mappingModifyRuleItemMatchesScope(item, scope = {}, rules) {
  if (scope.profileName) {
    if (!ruleMatchesHostProfile(item.rule, scope.profileName)) {
      return false;
    }
  }

  if (scope.className && !mappingModifyItemClasses(item, rules)
    .some(className => normalizeClassName(className) === normalizeClassName(scope.className))) {
    return false;
  }

  return true;
}

function mappingModifyRuleItemMatches(item, filters, rules) {
  if (filters.className && !mappingModifyItemClasses(item, rules)
    .some(className => normalizeClassName(className) === normalizeClassName(filters.className))) {
    return false;
  }
  if (filters.field && !mappingModifyItemFields(item)
    .some(field => canonicalSourceField(field) === canonicalSourceField(filters.field))) {
    return false;
  }
  if (filters.type && item.collection.type !== filters.type) {
    return false;
  }
  if (filters.targetValue && mappingModifyItemTargetValue(item) !== filters.targetValue) {
    return false;
  }
  return true;
}

function mappingModifyItemClasses(item, rules = currentMappingRules()) {
  return mappingDeleteClassesForItem(item, rules)
    .filter(className => className !== '__any_class');
}

function mappingModifyItemFields(item) {
  return mappingDeleteSourceFieldsForItem(item.rule)
    .filter(field => !['className', 'eventType', 'zabbixHostId'].includes(canonicalSourceField(field)));
}

function mappingModifyItemTargetValue(item) {
  return JSON.stringify(mappingRuleTargetForForm(item));
}

function populateMappingModifyClassFilter(items, selectedValue) {
  const classes = uniqueTokens([
    selectedValue,
    ...items.flatMap(item => mappingModifyItemClasses(item))
  ].filter(Boolean))
    .sort(compareText);
  const options = mappingModifyClassOptions(classes, currentMappingRules());
  setClassSelectOptions($('#mappingEditClass'), [
    { value: '', label: t('mapping.option.chooseClassFilter') },
    ...options
  ], selectedValue, state.mappingCmdbuildCatalog ?? {});
}

function mappingModifyClassOptions(classNames, rules = currentMappingRules()) {
  const editable = new Set(classNames.map(normalizeClassName));
  const profileOnly = new Set((rules.hostProfiles ?? [])
    .flatMap(profile => ruleClassConditions(profile))
    .map(normalizeClassName));
  const sourceOnly = new Set((rules.source?.entityClasses ?? []).map(normalizeClassName));
  const visibleClassNames = uniqueTokens([
    ...classNames,
    ...(rules.hostProfiles ?? []).flatMap(profile => ruleClassConditions(profile)),
    ...(rules.source?.entityClasses ?? [])
  ]);
  const visible = new Set(visibleClassNames.map(normalizeClassName));
  const hierarchy = cmdbClassHierarchyFilteredSelectOptions(state.mappingCmdbuildCatalog ?? {}, visible);
  const known = new Set(hierarchy.map(option => normalizeClassName(option.value)));
  const rulesOnly = visibleClassNames
    .filter(className => !known.has(normalizeClassName(className)))
    .map(className => markMappingModifyClassOption({
      value: className,
      label: editable.has(normalizeClassName(className)) ? `${className} / rules only` : className
    }, editable, profileOnly, sourceOnly));
  return [
    ...hierarchy.map(option => markMappingModifyClassOption(option, editable, profileOnly, sourceOnly)),
    ...rulesOnly
  ];
}

function markMappingModifyClassOption(option, editable, profileOnly, sourceOnly) {
  const normalized = normalizeClassName(option.value);
  if (!normalized || editable.has(normalized) || option.disabled) {
    return option;
  }

  const suffix = profileOnly.has(normalized)
    ? t('mapping.option.profileOnlyClassSuffix')
    : sourceOnly.has(normalized)
      ? t('mapping.option.sourceOnlyClassSuffix')
      : '';
  return suffix
    ? {
      ...option,
      label: `${option.label} (${suffix})`,
      meta: option.meta ?? t('mapping.option.noEditableRulesForClass')
    }
    : option;
}

function cmdbClassHierarchyFilteredSelectOptions(catalog = {}, allowed = new Set()) {
  const classes = (catalog.classes ?? []).filter(item => item?.name);
  if (classes.length === 0) {
    return [];
  }

  const byName = new Map(classes.map(item => [normalizeClassName(item.name), item]));
  const childrenByParent = cmdbChildrenByParent(catalog);
  const roots = classes
    .filter(item => {
      const parentName = cmdbParentClassName(item);
      return !parentName || !byName.has(parentName);
    })
    .sort(compareCmdbClasses);

  return roots.flatMap(item => cmdbClassHierarchyFilteredBranch(item, 0, childrenByParent, allowed));
}

function cmdbClassHierarchyFilteredBranch(item, depth, childrenByParent, allowed) {
  const children = childrenByParent.get(normalizeClassName(item.name)) ?? [];
  const childOptions = children.flatMap(child => cmdbClassHierarchyFilteredBranch(child, depth + 1, childrenByParent, allowed));
  const selfAllowed = allowed.has(normalizeClassName(item.name));
  if (!selfAllowed && childOptions.length === 0) {
    return [];
  }

  const superclass = isCmdbSuperclass(item, children);
  const displayName = catalogClassDisplayName(state.mappingCmdbuildCatalog ?? {}, item);
  const prefix = depth > 0 ? `${'  '.repeat(depth)}↳ ` : '';
  const option = {
    value: item.name,
    label: `${prefix}${displayName}${displayName !== item.name ? ` / ${item.name}` : ''}${superclass ? ' (superclass)' : ''}`,
    disabled: superclass || !selfAllowed,
    className: superclass || !selfAllowed ? 'mapping-class-option-super' : ''
  };
  return [option, ...childOptions];
}

function populateMappingModifyFieldFilter(items, selectedValue, rules) {
  const fields = uniqueTokens(items.flatMap(item => mappingModifyItemFields(item)))
    .sort(compareText);
  const options = fields.map(field => ({
    value: field,
    label: mappingDeleteSourceFieldLabel(rules, field),
    meta: mappingDeleteSourceFieldMeta(rules, field)
  }));
  setSelectOptions($('#mappingEditField'), [
    {
      value: '',
      label: t('mapping.option.chooseFieldFilter'),
      status: 'invalid'
    },
    ...options
  ], selectedValue);
}

function populateMappingModifyStructureFilter(items, selectedValue) {
  const types = uniqueTokens(items.map(item => item.collection.type))
    .sort(compareText);
  const options = types.map(type => ({
    value: type,
    label: mappingTargetTypeLabel(type)
  }));
  setSelectOptions($('#mappingEditTargetType'), [
    {
      value: '',
      label: t('mapping.option.chooseStructureFilter'),
      status: 'invalid'
    },
    ...options
  ], selectedValue);
}

function populateMappingModifyTargetFilter(items, selectedValue, rules) {
  const targets = new Map();
  for (const item of items) {
    const value = mappingModifyItemTargetValue(item);
    const label = mappingDeleteTargetsForItem(item, rules)[0]
      || ruleDisplayName(item.rule)
      || item.collection.label;
    if (!targets.has(value)) {
      targets.set(value, {
        value,
        label: `${mappingTargetTypeLabel(item.collection.type)}: ${label}`
      });
    }
  }

  setSelectOptions($('#mappingEditZabbixObject'), [
    {
      value: '',
      label: t('mapping.option.chooseTargetFilter'),
      status: 'invalid'
    },
    ...[...targets.values()].sort((left, right) => compareText(left.label, right.label))
  ], selectedValue);
}

function mappingModifyRuleItems(rules) {
  const editableTypes = new Set(mappingEditorEditableTargetTypes());
  return mappingDeleteRuleItems(rules)
    .filter(item => editableTypes.has(item.collection.type))
    .filter(item => isProfileScopedRule(item.rule, rules))
    .filter(item => {
      const profileName = requiredHostProfileName(item.rule);
      const profile = (rules.hostProfiles ?? [])
        .find(candidate => sameNormalized(candidate.name, profileName));
      return Boolean(mappingProfileContext(profile));
    });
}

function mappingEditorEditableTargetTypes() {
  return [
    'hostGroups',
    'templates',
    'tags',
    ...mappingEditorEditableExtensionDefinitions().map(definition => definition.rulesKey)
  ];
}

function selectedMappingModifyItem(rules = currentMappingRules()) {
  const operationKey = $('#mappingModifyRule')?.value ?? '';
  if (!operationKey) {
    return null;
  }
  return mappingModifyRuleItems(rules).find(item => item.operationKey === operationKey) ?? null;
}

function loadSelectedMappingRuleIntoEditor(options = {}) {
  const item = selectedMappingModifyItem();
  if (!item) {
    if (!options.silent) {
      setMappingEditorStatus(t('mapping.status.noModifyRule'), 'warning');
    }
    return;
  }

  const form = mappingRuleFormValues(item, currentMappingRules());
  $('#mappingEditTargetType').value = form.type;
  state.mappingRuleProfileName = form.profileName;
  populateMappingRuleProfiles({ selectedValue: form.profileName });
  populateMappingEditorClasses();
  const classSelect = $('#mappingEditClass');
  const classOptions = [...classSelect.options].map(option => ({
    value: option.value,
    disabled: option.disabled
  }));
  const exactClass = classOptions.find(option => normalizeClassName(option.value) === normalizeClassName(form.className));
  if (exactClass && !exactClass.disabled) {
    classSelect.value = exactClass.value;
  } else {
    const selectedClass = nearestConcreteClassOption(
      classOptions,
      state.mappingCmdbuildCatalog ?? {},
      form.className
    );
    classSelect.value = selectedClass?.value || form.className;
  }
  classSelect.dataset.userTouched = '1';
  $('#mappingEditPriority').value = String(form.priority);
  state.mappingEditorCondition = mappingEditorUserCondition(item.rule.when?.expression);
  state.mappingEditorConditionAuto = false;
  renderMappingConditionBuilder();
  if ($('#mappingEditStringTemplate')) {
    $('#mappingEditStringTemplate').value = form.stringTemplate;
  }
  $('#mappingEditRuleName').value = form.ruleName;
  state.mappingModifyTargetValue = form.targetValue;
  if (form.field) {
    state.mappingModifyFieldValue = form.field;
  }
  renderMappingProfilesList();
}

function mappingRuleFormValues(item, rules) {
  const profileName = hostProfileScopeNameForRule(item.rule);
  const scopedProfile = (rules.hostProfiles ?? [])
    .find(profile => sameNormalized(profile.name, profileName));
  const className = ruleClassConditions(scopedProfile ?? {})[0]
    ?? ruleClassConditions(item.rule)[0]
    ?? '';
  const fields = mappingDeleteSourceFieldsForItem(item.rule)
    .filter(field => !['className', 'eventType', 'zabbixHostId'].includes(canonicalSourceField(field)));
  const primaryFields = fields.filter(field => !['hostProfile', 'outputProfile'].includes(canonicalSourceField(field)));
  const field = item.rule.valueField || primaryFields[0] || fields[0] || '';
  return {
    type: item.collection.type,
    className,
    field,
    priority: Number.isFinite(Number(item.rule.priority)) ? Number(item.rule.priority) : 100,
    ruleName: ruleDisplayName(item.rule),
    targetValue: JSON.stringify(mappingRuleTargetForForm(item)),
    stringTemplate: mappingRuleStringTemplateForForm(item),
    profileName
  };
}

function hostProfileScopeNameForRule(rule) {
  return requiredHostProfileName(rule);
}

function mappingRuleTargetForForm(item) {
  const rule = item.rule;
  const type = item.collection.type;
  if (String(rule.targetMode ?? '').toLowerCase() === 'dynamicfromleaf') {
    const fields = mappingDeleteSourceFieldsForItem(rule)
      .filter(field => !['className', 'eventType', 'zabbixHostId'].includes(canonicalSourceField(field)));
    const target = dynamicTargetForField(type, rule.valueField || fields[0] || '');
    if (type === 'tags' && rule.tags?.[0]) {
      target.tag = rule.tags[0].tag ?? target.tag;
      target.valueTemplate = rule.tags[0].valueTemplate ?? target.valueTemplate;
    }
    if (type === 'hostGroups' && rule.hostGroups?.[0]) {
      target.nameTemplate = rule.hostGroups[0].nameTemplate ?? target.nameTemplate;
      target.createIfMissing = rule.hostGroups[0].createIfMissing ?? target.createIfMissing;
    }
    return target;
  }
  if (type === 'hostGroups') {
    return rule.hostGroups?.[0] ?? {};
  }
  if (type === 'templates') {
    return rule.templates?.[0] ?? {};
  }
  if (type === 'tags') {
    return rule.tags?.[0] ?? {};
  }
  if (type === 'interfaceAddress') {
    return interfaceAddressTargetForForm(rule);
  }
  if (type === 'interface') {
    return { interfaceRef: rule.interfaceRef ?? 'agentInterface' };
  }
  if (type === 'monitoringSuppression') {
    return { reason: rule.reason ?? 'object_policy_do_not_monitor' };
  }

  return {
    proxies: rule.proxy,
    proxyGroups: rule.proxyGroup,
    hostMacros: rule.hostMacro,
    inventoryFields: rule.inventoryField,
    interfaceProfiles: { interfaceProfileRef: rule.interfaceProfileRef },
    hostStatuses: rule.hostStatus,
    maintenances: rule.maintenance,
    tlsPskModes: rule.tlsPskMode,
    valueMaps: rule.valueMap
  }[type] ?? {};
}

function mappingRuleStringTemplateForForm(item) {
  const rule = item.rule;
  const type = item.collection.type;
  if (type === 'hostGroups' && String(rule.targetMode ?? '').toLowerCase() === 'dynamicfromleaf') {
    return blankDefaultStringTemplate(rule.hostGroups?.[0]?.nameTemplate ?? '', type, rule.valueField);
  }
  if (type === 'tags') {
    const tag = rule.tags?.[0] ?? {};
    return blankDefaultStringTemplate(tag.valueTemplate ?? tag.value ?? '', type, rule.valueField);
  }
  if (type === 'hostMacros') {
    const macro = rule.hostMacro ?? rule.hostMacros?.[0] ?? {};
    return blankDefaultStringTemplate(macro.valueTemplate ?? macro.value ?? '', type, rule.valueField);
  }
  if (type === 'inventoryFields') {
    const field = rule.inventoryField ?? rule.inventoryFields?.[0] ?? {};
    return blankDefaultStringTemplate(field.valueTemplate ?? field.value ?? '', type, rule.valueField);
  }
  return '';
}

function blankDefaultStringTemplate(template, _type, field) {
  const value = String(template ?? '');
  return value && field && value === sourceFieldTemplate(field) ? '' : value;
}

function templateOverridesStaticValue(target = {}) {
  return Boolean(target.valueTemplate)
    && (!target.value || target.valueTemplate !== target.value);
}

function modifyMappingConversionRule() {
  if (!state.mappingDraftRules) {
    setMappingEditorStatus(t('mapping.status.loadMappingFirst'));
    return;
  }

  const formState = mappingEditorFormValidation();
  if (!formState.canSave) {
    updateMappingEditorFormState();
    setMappingEditorStatus(formState.summary, 'warning');
    return;
  }

  const selected = selectedMappingModifyItem(state.mappingDraftRules);
  if (!selected) {
    setMappingEditorStatus(t('mapping.status.noModifyRule'), 'warning');
    return;
  }

  const rules = cloneJson(state.mappingDraftRules);
  const type = $('#mappingEditTargetType').value;
  const className = catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, $('#mappingEditClass').value);
  const field = $('#mappingEditField').value;
  const priority = Number($('#mappingEditPriority').value || 100);
  const target = readMappingEditorTarget();
  const profileName = selectedMappingProfileScopeName();
  if (isDynamicFromLeafTarget(target) && !field) {
    setMappingEditorStatus(t('mapping.status.chooseCompatibleFieldModify'), 'warning');
    return;
  }

  if (isDynamicFromLeafTarget(target) && !isMappingEditorFieldValidForClass(className, field)) {
    setMappingEditorStatus(tf('mapping.status.classFieldMissing', { className, field }));
    return;
  }

  const selectedFieldRule = rules.source?.fields?.[field] ?? state.mappingEditorFieldOptions?.get(field)?.fieldRule ?? {};
  if (isDynamicFromLeafTarget(target) && !isMappingFieldAllowedForTarget(field, selectedFieldRule, type)) {
    setMappingEditorStatus(
      tf('mapping.status.multiValueScalarNotAllowed', { field, target: mappingTargetTypeLabel(type) }),
      'warning');
    return;
  }

  const ruleName = ($('#mappingEditRuleName').value.trim() || buildMappingRuleName(type, className, field, target)).trim();
  const rule = buildMappingEditorRule({ type, className, field, priority, target, ruleName, profileName });
  ensureMappingEditorClass(rules, className);
  ensureConditionSourceFields(rules, rule);
  if (isDynamicFromLeafTarget(target)) {
    ensureMappingEditorSourceField(rules, field);
  }
  ensureMappingEditorTemplateSourceFields(rules, mappingEditorStringTemplateForRule(type, field, target));

  const newRulesKey = mappingRulesKey(type, target);
  if (selected.collection.key === newRulesKey && stableJson(selected.rule) === stableJson(rule)) {
    setMappingEditorStatus(t('mapping.status.noRuleChanges'), 'warning');
    updateMappingEditorFormState();
    return;
  }

  const oldRules = Array.isArray(rules[selected.collection.key]) ? rules[selected.collection.key] : [];
  if (selected.index < 0 || selected.index >= oldRules.length) {
    setMappingEditorStatus(t('mapping.status.modifyRuleMissing'), 'warning');
    return;
  }

  if (selected.collection.key === newRulesKey) {
    oldRules[selected.index] = rule;
  } else {
    oldRules.splice(selected.index, 1);
    rules[newRulesKey] ??= [];
    rules[newRulesKey].push(rule);
  }
  pushMappingHistory(rules);
  rerenderMappingDraft(tf('mapping.status.modifiedRuleScopedProfile', { name: ruleName, profile: profileName }));
}

function readMappingEditorTarget(options = {}) {
  try {
    const target = JSON.parse($('#mappingEditZabbixObject').value);
    if (options.applyStringTemplate === false) {
      return target;
    }
    return applyMappingEditorStringTemplateToTarget(
      $('#mappingEditTargetType')?.value ?? '',
      $('#mappingEditField')?.value ?? '',
      target);
  } catch {
    return {};
  }
}

function buildMappingEditorRule({ type, className, field, priority, target, ruleName, profileName = '' }) {
  const rule = {
    name: ruleName,
    priority,
    when: buildMappingEditorCondition(type, className, field, target, profileName)
  };

  if (type === 'hostGroups') {
    if (isDynamicFromLeafTarget(target)) {
      rule.targetMode = 'dynamicFromLeaf';
      rule.valueField = field;
      rule.createIfMissing = true;
      rule.hostGroups = [{
        nameTemplate: target.nameTemplate || dynamicTargetForField('hostGroups', field).nameTemplate,
        createIfMissing: true
      }];
    } else {
      rule.hostGroups = [{ name: target.name ?? '', groupid: target.groupid ?? '' }];
    }
  } else if (type === 'templates') {
    rule.templates = [{ name: target.name ?? target.host ?? '', templateid: target.templateid ?? '' }];
  } else if (type === 'tags') {
    if (isDynamicFromLeafTarget(target)) {
      rule.targetMode = 'dynamicFromLeaf';
      rule.valueField = field;
      rule.createIfMissing = true;
      rule.tags = [{
        tag: target.tag ?? dynamicTargetForField('tags', field).tag,
        valueTemplate: target.valueTemplate || dynamicTargetForField('tags', field).valueTemplate,
        allowMultipleValues: true
      }];
    } else {
      rule.tags = [templateOverridesStaticValue(target)
        ? { tag: target.tag ?? 'cmdb.mapping', valueTemplate: target.valueTemplate }
        : { tag: target.tag ?? 'cmdb.mapping', value: target.value ?? '' }];
    }
  } else if (type === 'interfaceAddress') {
    rule.mode = target.mode ?? 'ip';
    rule.valueField = field || target.valueField || 'ipAddress';
  } else if (type === 'interface') {
    if (target.interfaceProfileRef) {
      rule.interfaceProfileRef = target.interfaceProfileRef;
    } else {
      rule.interfaceRef = target.interfaceRef ?? 'agentInterface';
    }
  } else if (type === 'monitoringSuppression') {
    rule.reason = target.reason ?? 'object_policy_do_not_monitor';
  } else {
    applyMappingEditorExtensionTarget(rule, type, target, field);
  }

  return rule;
}

function ensureMappingEditorClass(rules, className) {
  if (!className) {
    return;
  }

  rules.source ??= {};
  rules.source.entityClasses = Array.isArray(rules.source.entityClasses) ? rules.source.entityClasses : [];
  const canonicalName = catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, className);
  const existingIndex = rules.source.entityClasses.findIndex(item => normalizeClassName(item) === normalizeClassName(canonicalName));
  if (existingIndex >= 0) {
    rules.source.entityClasses[existingIndex] = canonicalName;
  } else {
    rules.source.entityClasses.push(canonicalName);
  }
  rules.source.entityClasses.sort(compareText);
}

function ensureConditionSourceFields(rules, rule) {
  for (const field of conditionFields(rule.when)) {
    if (['hostProfile', 'eventType', 'code'].includes(canonicalSourceField(field))) continue;
    ensureMappingEditorSourceField(rules, field);
  }
}

function ensureMappingEditorSourceField(rules, field) {
  if (!field || rules.source?.fields?.[field]) {
    return;
  }

  if (mappingEditorVirtualFieldDefinition(field)) {
    return;
  }

  rules.source ??= {};
  rules.source.fields ??= {};
  const generatedOption = state.mappingEditorFieldOptions?.get(field);
  if (generatedOption?.fieldRule) {
    rules.source.fields[field] = cloneJson(generatedOption.fieldRule);
    return;
  }

  const attribute = mappingEditorClassAttributes($('#mappingEditClass').value)
    .find(item => equalsIgnoreCase(item.name, field));
  rules.source.fields[field] = sourceFieldRuleForDirectAttribute(catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, $('#mappingEditClass').value), attribute, field);
}

function hostProfileFixFieldForClass(rules, cmdbuildCatalog, className) {
  const catalogClass = findCatalogClass(cmdbuildCatalog ?? {}, className);
  if (!catalogClass || isCmdbCatalogSuperclass(cmdbuildCatalog ?? {}, catalogClass)) {
    return null;
  }

  const attributes = catalogAttributesForClass(cmdbuildCatalog ?? {}, catalogClass);
  const candidates = addressCandidatesForClass(rules, attributes, className, cmdbuildCatalog);
  if (candidates.length > 0) {
    const candidate = candidates[0];
    return {
      fieldKey: candidate.fieldKey,
      fieldRule: rules.source?.fields?.[candidate.fieldKey] ?? { source: candidate.fieldKey },
      mode: candidate.mode
    };
  }

  return addressFieldFixForClass(rules, cmdbuildCatalog, className);
}

function addressFieldFixForClass(rules, cmdbuildCatalog, className) {
  return availableAddressFieldsForClass(rules, cmdbuildCatalog, className)[0] ?? null;
}

function availableAddressFieldsForClass(rules, cmdbuildCatalog, className) {
  return Object.entries(rules.source?.fields ?? {})
    .flatMap(([fieldKey, fieldRule]) => {
      if (!sourceFieldCompatibleWithClassCatalog(rules, cmdbuildCatalog, className, fieldKey, fieldRule)) {
        return [];
      }

      const mode = sourceFieldAddressKind(fieldKey, fieldRule);
      if (!['ip', 'dns'].includes(mode)) {
        return [];
      }
      if (interfaceAddressCompatibilityIssue(fieldKey, fieldRule, 'interfaceAddress', { mode })) {
        return [];
      }

      return [{ fieldKey, fieldRule, mode }];
    })
    .sort(compareAddressFieldFixCandidates);
}

function compareAddressFieldFixCandidates(left, right) {
  return addressFieldFixPriority(left) - addressFieldFixPriority(right)
    || compareText(left.fieldKey, right.fieldKey);
}

function addressFieldFixPriority(candidate) {
  const text = normalizeToken([
    candidate.fieldKey,
    candidate.fieldRule?.source,
    candidate.fieldRule?.cmdbAttribute,
    candidate.fieldRule?.cmdbPath
  ].join(' '));
  let priority = candidate.mode === 'ip' ? 0 : 100;
  if (text.includes('primary')) {
    priority -= 20;
  }
  if (text.includes('ipaddress')) {
    priority -= 10;
  }
  if (text.includes('mgmt') || text.includes('ilo')) {
    priority += 20;
  }
  if (!candidate.fieldRule?.cmdbPath) {
    priority += 5;
  }
  return priority;
}

function mappingEditorCatalogFieldOptions(className, sourceFields) {
  if (!className) {
    return [];
  }

  const rootClass = catalogClassRuleName(state.mappingCmdbuildCatalog ?? {}, className);
  const options = [];
  for (const attribute of mappingEditorClassAttributes(className)) {
    if (!isReadableMappingAttribute(attribute)) {
      continue;
    }

    if (isReferenceAttribute(attribute)) {
      options.push(...referenceLeafFieldOptions(rootClass, attribute));
      continue;
    }

    const fieldKey = attribute.name;
    const fieldRule = sourceFieldRuleForDirectAttribute(rootClass, attribute, fieldKey);
    options.push({
      value: fieldKey,
      label: `${attribute.name}${attribute.type ? ` / ${attribute.type}` : ''}`,
      fieldRule
    });
  }

  options.push(...domainLeafFieldOptions(rootClass));

  return options
    .map(option => disambiguateMappingEditorCatalogFieldOption(option, sourceFields))
    .filter(option => !sourceFieldHasCatalogOption(sourceFields, option))
    .sort((left, right) => compareText(left.label, right.label));
}

function disambiguateMappingEditorCatalogFieldOption(option, sourceFields = {}) {
  return {
    ...option,
    value: disambiguateSourceFieldKey(option.value, option.fieldRule ?? {}, sourceFields)
  };
}

function mappingEditorVirtualFieldOptions() {
  return mappingEditorVirtualSourceFields.map(definition => ({
    value: definition.value,
    label: t(definition.labelKey),
    meta: t(definition.metaKey),
    fieldRule: cloneJson(definition.fieldRule)
  }));
}

function mappingEditorVirtualFieldDefinition(fieldKey) {
  return mappingEditorVirtualSourceFields.find(definition =>
    canonicalSourceField(definition.value) === canonicalSourceField(fieldKey));
}

function uniqueMappingEditorFieldOptions(options) {
  const seen = new Set();
  return options.filter(option => {
    const key = canonicalSourceField(option.value);
    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

function referenceLeafFieldOptions(rootClass, attribute, prefix = [], depth = 1, seen = new Set()) {
  const maxDepth = mappingTraversalMaxDepth();
  const targetClass = attribute.targetClass;
  if (!targetClass || depth > maxDepth) {
    return [];
  }

  const visitKey = `${targetClass}:${attribute.name}`;
  if (seen.has(visitKey)) {
    return [];
  }

  const nextSeen = new Set(seen);
  nextSeen.add(visitKey);
  const path = [...prefix, attribute];
  const options = [];
  for (const targetAttribute of mappingEditorClassAttributes(targetClass)) {
    if (!isReadableMappingAttribute(targetAttribute)) {
      continue;
    }

    if (isReferenceAttribute(targetAttribute)) {
      options.push(...referenceLeafFieldOptions(rootClass, targetAttribute, path, depth + 1, nextSeen));
      continue;
    }

    const leafPath = [...path, targetAttribute];
    const cmdbPath = [rootClass, ...leafPath.map(item => item.name)].join('.');
    const fieldKey = fieldKeyForCmdbPath(leafPath);
    const fieldRule = sourceFieldRuleForCmdbPath(cmdbPath, leafPath);
    options.push({
      value: fieldKey,
      label: `${leafPath.map(item => item.name).join(' -> ')}${targetAttribute.type ? ` / ${targetAttribute.type}` : ''}`,
      fieldRule
    });
  }

  return options;
}

function domainLeafFieldOptions(rootClass) {
  const options = [];
  for (const targetClass of domainTargetClassesForSourceClass(rootClass)) {
    for (const attribute of mappingEditorClassAttributes(targetClass)) {
      if (!isReadableMappingAttribute(attribute)) {
        continue;
      }

      if (isReferenceAttribute(attribute)) {
        options.push(...domainReferenceLeafFieldOptions(rootClass, targetClass, attribute));
        continue;
      }

      const leafPath = [attribute];
      const fieldRule = sourceFieldRuleForDomainPath(rootClass, targetClass, leafPath);
      options.push({
        value: fieldKeyForDomainPath(targetClass, leafPath),
        label: `domain ${catalogClassDisplayName(state.mappingCmdbuildCatalog ?? {}, targetClass)} -> ${attribute.name}${attribute.type ? ` / ${attribute.type}` : ''}`,
        fieldRule
      });
    }
  }

  return options;
}

function domainReferenceLeafFieldOptions(rootClass, domainTargetClass, attribute, prefix = [], depth = 1, seen = new Set()) {
  const maxDepth = mappingTraversalMaxDepth();
  const targetClass = attribute.targetClass;
  if (!targetClass || depth > maxDepth) {
    return [];
  }

  const visitKey = `${domainTargetClass}:${targetClass}:${attribute.name}`;
  if (seen.has(visitKey)) {
    return [];
  }

  const nextSeen = new Set(seen);
  nextSeen.add(visitKey);
  const path = [...prefix, attribute];
  const options = [];
  for (const targetAttribute of mappingEditorClassAttributes(targetClass)) {
    if (!isReadableMappingAttribute(targetAttribute)) {
      continue;
    }

    if (isReferenceAttribute(targetAttribute)) {
      options.push(...domainReferenceLeafFieldOptions(rootClass, domainTargetClass, targetAttribute, path, depth + 1, nextSeen));
      continue;
    }

    const leafPath = [...path, targetAttribute];
    const fieldRule = sourceFieldRuleForDomainPath(rootClass, domainTargetClass, leafPath);
    options.push({
      value: fieldKeyForDomainPath(domainTargetClass, leafPath),
      label: `domain ${catalogClassDisplayName(state.mappingCmdbuildCatalog ?? {}, domainTargetClass)} -> ${leafPath.map(item => item.name).join(' -> ')}${targetAttribute.type ? ` / ${targetAttribute.type}` : ''}`,
      fieldRule
    });
  }

  return options;
}

function domainTargetClassesForSourceClass(rootClass) {
  const catalog = state.mappingCmdbuildCatalog ?? {};
  const targets = new Map();
  for (const domain of catalog.domains ?? []) {
    if (cmdbDomainIsCoveredByReferenceAttribute(rootClass, domain)) {
      continue;
    }

    const otherClass = cmdbDomainOtherClass(domain, rootClass);
    if (!otherClass) {
      continue;
    }

    const targetClass = catalogClassRuleName(catalog, otherClass);
    const catalogClass = findCatalogClass(catalog, targetClass);
    if (!catalogClass || isCmdbCatalogSuperclass(catalog, catalogClass)) {
      continue;
    }

    const key = normalizeClassName(targetClass);
    if (key && !targets.has(key)) {
      targets.set(key, targetClass);
    }
  }

  return [...targets.values()].sort(compareText);
}

function cmdbDomainIsCoveredByReferenceAttribute(rootClass, domain) {
  if (cmdbDomainIsManyToMany(domain)) {
    return false;
  }

  const otherClass = cmdbDomainOtherClass(domain, rootClass);
  if (!otherClass) {
    return false;
  }

  return mappingEditorClassAttributes(rootClass).some(attribute =>
    isReferenceAttribute(attribute)
    && sameCatalogClass(attribute.targetClass, otherClass)
    && cmdbDomainMatchesReferenceAttribute(rootClass, domain, attribute));
}

function cmdbDomainIsManyToMany(domain = {}) {
  const cardinality = normalizeToken(domain.cardinality ?? domain.raw?.cardinality ?? domain.type ?? domain.raw?.type);
  return cardinality === 'nn' || cardinality === 'manytomany';
}

function cmdbDomainMatchesReferenceAttribute(rootClass, domain, attribute) {
  const domainNames = cmdbDomainNameTokens(domain);
  const referenceDomainNames = cmdbReferenceAttributeDomainTokens(attribute);
  if (referenceDomainNames.some(name => domainNames.includes(name))) {
    return true;
  }

  const description = normalizeToken([
    domain.description,
    domain.raw?.description,
    domain.raw?._description,
    domain.raw?.label
  ].filter(Boolean).join(' '));
  const rootTokens = catalogClassAliases(findCatalogClass(state.mappingCmdbuildCatalog ?? {}, rootClass) ?? { name: rootClass })
    .map(normalizeToken)
    .filter(Boolean);
  const attributeToken = normalizeToken(attribute.name);
  return Boolean(description && attributeToken)
    && description.includes('reference')
    && description.includes(attributeToken)
    && rootTokens.some(rootToken => description.includes(rootToken));
}

function cmdbDomainNameTokens(domain = {}) {
  return [
    domain.name,
    domain.id,
    domain._id,
    domain.raw?.name,
    domain.raw?.id,
    domain.raw?._id
  ].map(normalizeToken).filter(Boolean);
}

function cmdbReferenceAttributeDomainTokens(attribute = {}) {
  return [
    attribute.domain,
    attribute.domainName,
    attribute._domain,
    attribute.raw?.domain,
    attribute.raw?.domainName,
    attribute.raw?._domain
  ].map(normalizeToken).filter(Boolean);
}

function sameCatalogClass(left, right) {
  const catalog = state.mappingCmdbuildCatalog ?? {};
  const leftRuleName = catalogClassRuleName(catalog, left);
  const rightRuleName = catalogClassRuleName(catalog, right);
  return normalizeClassName(leftRuleName) === normalizeClassName(rightRuleName);
}

function cmdbDomainOtherClass(domain, rootClass) {
  const sourceClass = cmdbDomainEndpointClass(domain, 'source');
  const destinationClass = cmdbDomainEndpointClass(domain, 'destination');
  if (equalsIgnoreCase(sourceClass, rootClass) && destinationClass) {
    return destinationClass;
  }
  if (equalsIgnoreCase(destinationClass, rootClass) && sourceClass) {
    return sourceClass;
  }

  return '';
}

function cmdbDomainEndpointClass(domain, side) {
  const isSource = side === 'source';
  const propertyNames = isSource
    ? ['source', 'sourceClass', 'sourceClassName', '_sourceClass', '_sourceType', 'sourceType', 'src', 'srcClass', 'srcType']
    : ['destination', 'destinationClass', 'destinationClassName', '_destinationClass', '_destinationType', 'destinationType', 'target', 'targetClass', 'targetClassName', '_targetClass', '_targetType', 'targetType', 'dst', 'dstClass', 'dstType'];
  for (const item of [domain, domain?.raw].filter(Boolean)) {
    for (const propertyName of propertyNames) {
      const value = cmdbDomainEndpointValue(item[propertyName]);
      if (value) {
        return value;
      }
    }
  }

  return '';
}

function cmdbDomainEndpointValue(value) {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return cmdbDomainEndpointValue(value[0]);
  }
  if (typeof value === 'object') {
    for (const propertyName of ['name', '_id', 'id', 'className', 'class', 'type', '_type', 'description', '_description']) {
      const nestedValue = cmdbDomainEndpointValue(value[propertyName]);
      if (nestedValue) {
        return nestedValue;
      }
    }
  }

  return '';
}

function mappingTraversalMaxDepth(catalog = state.mappingCmdbuildCatalog) {
  return clampNumber(catalog?.maxTraversalDepth, 2, 2, 5);
}

function sourceFieldRuleForDirectAttribute(rootClass, attribute, fieldKey) {
  const rule = {
    source: attribute?.name ?? fieldKey,
    cmdbAttribute: attribute?.name ?? fieldKey,
    cmdbPath: attribute?.name ? `${rootClass}.${attribute.name}` : '',
    required: false
  };
  if (attribute?.type) {
    rule.type = attribute.type;
  }
  if (isLookupAttribute(attribute)) {
    rule.lookupType = attribute.lookupType ?? attribute.name;
    rule.resolve = {
      mode: 'lookup',
      lookupType: rule.lookupType,
      valueMode: 'code'
    };
  } else if (rule.cmdbPath) {
    rule.resolve = { mode: 'none' };
  }
  return rule;
}

function sourceFieldRuleForDomainPath(rootClass, targetClass, path) {
  const leaf = path[path.length - 1] ?? {};
  const cmdbPath = [rootClass, `{domain:${targetClass}}`, ...path.map(item => item.name)].join('.');
  const maxDepth = mappingTraversalMaxDepth();
  const rule = {
    source: 'id',
    cmdbAttribute: `{domain:${targetClass}}${path[0]?.name ? `.${path[0].name}` : ''}`,
    cmdbPath,
    type: leaf.type ?? '',
    required: false,
    resolve: {
      mode: 'cmdbPath',
      valueMode: isLookupAttribute(leaf) ? 'code' : 'leaf',
      collectionMode: 'join',
      collectionSeparator: '; ',
      maxDepth
    }
  };
  if (isLookupAttribute(leaf)) {
    rule.lookupType = leaf.lookupType ?? leaf.name;
    rule.resolve.leafType = 'lookup';
    rule.resolve.lookupType = rule.lookupType;
  }
  return rule;
}

function sourceFieldRuleForCmdbPath(cmdbPath, path) {
  const first = path[0];
  const leaf = path[path.length - 1];
  const maxDepth = mappingTraversalMaxDepth();
  const rule = {
    source: first.name,
    cmdbAttribute: first.name,
    cmdbPath,
    type: leaf.type ?? '',
    required: false,
    resolve: {
      mode: 'cmdbPath',
      valueMode: isLookupAttribute(leaf) ? 'code' : 'leaf',
      maxDepth
    }
  };
  if (isLookupAttribute(leaf)) {
    rule.lookupType = leaf.lookupType ?? leaf.name;
    rule.resolve.leafType = 'lookup';
    rule.resolve.lookupType = rule.lookupType;
  }
  return rule;
}

function fieldKeyForCmdbPath(path) {
  const text = path
    .map(item => item.name ?? '')
    .filter(Boolean)
    .map((item, index) => camelPathSegment(item, index === 0))
    .join('');
  return text || 'cmdbPathField';
}

function fieldKeyForDomainPath(targetClass, path) {
  const targetSegment = camelPathSegment(targetClass, false);
  const leafSegment = fieldKeyForCmdbPath(path);
  const normalizedLeaf = leafSegment.charAt(0).toUpperCase() + leafSegment.slice(1);
  return `domain${targetSegment}${normalizedLeaf}` || 'domainPathField';
}

function camelPathSegment(value, lowerFirst) {
  const text = String(value ?? '')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return lowerFirst ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

function sourceFieldHasCatalogOption(sourceFields, option) {
  return Object.entries(sourceFields ?? {}).some(([fieldKey, field]) =>
    sourceFieldMatchesCatalogOption(fieldKey, field, option));
}

function sourceFieldMatchesCatalogOption(fieldKey, field, option) {
  if (!field || !option) {
    return false;
  }

  if (option.fieldRule?.cmdbPath || field.cmdbPath) {
    return sourceFieldRulesShareCmdbPath(field, option.fieldRule ?? {});
  }

  if (normalizeToken(fieldKey) === normalizeToken(option.value)) {
    return true;
  }

  const attributeName = option.fieldRule?.cmdbAttribute ?? option.value;
  const names = [fieldKey, canonicalSourceField(fieldKey), ...sourceFieldSources(field), ...sourceFieldCatalogSources(field)]
    .map(normalizeToken);
  return names.includes(normalizeToken(attributeName));
}

function isMappingFieldAllowedForTarget(_fieldKey, fieldRule = {}, targetType = '') {
  if (!mappingTargetExpectsScalar(targetType)) {
    return true;
  }

  return !sourceFieldMayReturnMultiple(fieldRule);
}

function mappingTargetExpectsScalar(type) {
  return [
    'interfaceAddress',
    'interface',
    'proxies',
    'proxyGroups',
    'hostMacros',
    'inventoryFields',
    'interfaceProfiles',
    'hostStatuses',
    'tlsPskModes',
    'valueMaps'
  ].includes(type);
}

function mappingFieldTargetCompatibilityMessage(fieldKey, fieldRule = {}, targetType = '', target = {}) {
  const issue = interfaceAddressCompatibilityIssue(fieldKey, fieldRule, targetType, target);
  return issue ? tf(`mapping.status.${issue.code}`, issue.params) : '';
}

function mappingTargetTypeLabel(type) {
  const extension = zabbixExtensionDefinitions.find(definition => definition.rulesKey === type);
  return {
    hostGroups: t('mapping.target.hostGroups'),
    templates: t('mapping.target.templates'),
    tags: t('mapping.target.tags'),
    interfaceAddress: t('mapping.target.interfaceAddress'),
    interface: t('mapping.target.interface'),
    monitoringSuppression: t('mapping.target.monitoringSuppression')
  }[type] ?? (extension ? zabbixExtensionRuleTitle(extension) : type ?? 'target');
}

function isReadableMappingAttribute(attribute) {
  return attribute?.name
    && attribute.active !== false
    && attribute._can_read !== false
    && !equalsIgnoreCase(attribute.mode, 'syshidden')
    && !['IdClass', 'IdTenant'].some(name => equalsIgnoreCase(attribute.name, name));
}

function isReferenceAttribute(attribute) {
  return Boolean(attribute) && equalsIgnoreCase(attribute.type, 'reference');
}

function applyMappingEditorExtensionTarget(rule, type, target, field) {
  if (type === 'proxies') {
    rule.proxy = { name: target.name ?? '', proxyId: target.proxyId ?? '' };
  } else if (type === 'proxyGroups') {
    rule.proxyGroup = { name: target.name ?? '', proxy_groupid: target.proxy_groupid ?? '' };
  } else if (type === 'hostMacros') {
    const override = templateOverridesStaticValue(target);
    rule.hostMacro = {
      macro: target.macro ?? '{$CMDB.VALUE}',
      value: override ? '' : target.value ?? '',
      valueTemplate: override ? target.valueTemplate : target.value ? '' : target.valueTemplate,
      description: target.description ?? '',
      type: Number(target.type ?? 0)
    };
  } else if (type === 'inventoryFields') {
    const override = templateOverridesStaticValue(target);
    rule.inventoryField = {
      field: target.field ?? target.name ?? field,
      name: target.name ?? target.field ?? field,
      value: override ? '' : target.value ?? '',
      valueTemplate: override ? target.valueTemplate : target.value ? '' : target.valueTemplate
    };
  } else if (type === 'interfaceProfiles') {
    rule.interfaceProfileRef = target.interfaceProfileRef ?? target.name ?? '';
  } else if (type === 'hostStatuses') {
    rule.hostStatus = { status: Number(target.status ?? 0), name: target.name ?? '' };
  } else if (type === 'maintenances') {
    rule.maintenance = { name: target.name ?? '', maintenanceId: target.maintenanceId ?? '' };
  } else if (type === 'tlsPskModes') {
    rule.tlsPskMode = {
      name: target.name ?? '',
      tls_connect: Number(target.tls_connect ?? 1),
      tls_accept: Number(target.tls_accept ?? 1),
      tls_psk_identity: target.tls_psk_identity ?? '',
      tls_psk: target.tls_psk ?? ''
    };
  } else if (type === 'valueMaps') {
    rule.valueMap = { name: target.name ?? '', valueMapId: target.valueMapId ?? '' };
  }
}

function buildMappingEditorCondition(_type, _className, _field, _target, _profileName = '') {
  const profileName = String(_profileName ?? '').trim();
  const userCondition = mappingEditorUserCondition(mappingConditionExpression());
  // The profile binding supplies the outer AND. Do not add another one on every edit.
  const single = userCondition.operator === 'all' && userCondition.items?.length === 1;
  return profileBoundCondition(profileName, single ? userCondition.items[0] : userCondition);
}

function mappingEditorUserCondition(expression) {
  return removeMappingConditionField(cloneJson(expression), 'hostProfile')
    ?? defaultMappingCondition();
}

function removeMappingConditionField(expression, fieldName) {
  if (!expression || typeof expression !== 'object') {
    return null;
  }
  const operator = String(expression.operator ?? '').toLowerCase();
  if (['all', 'any', 'not'].includes(operator)) {
    const items = (expression.items ?? [])
      .map(item => removeMappingConditionField(item, fieldName))
      .filter(Boolean);
    if (operator === 'not') {
      return items.length === 1 ? { ...expression, items } : null;
    }
    return items.length > 0 ? { ...expression, items } : null;
  }
  return canonicalSourceField(expression.field) === canonicalSourceField(fieldName)
    ? null
    : expression;
}

function replaceConditionExactValue(expression, field, oldValue, newValue) {
  if (!expression || typeof expression !== 'object') {
    return 0;
  }
  if (Array.isArray(expression.items)) {
    return expression.items.reduce((count, item) => count + replaceConditionExactValue(item, field, oldValue, newValue), 0);
  }
  if (!sameNormalized(expression.field, field)) {
    return 0;
  }
  if (String(expression.operator).toLowerCase() === 'equals' && sameNormalized(expression.value, oldValue)) {
    expression.value = newValue;
    return 1;
  }
  if (String(expression.operator).toLowerCase() === 'regex') {
    const values = regexLiteralValues(expression.pattern);
    if (values.length === 1 && sameNormalized(values[0], oldValue)) {
      expression.pattern = `(?i)^${escapeRegex(newValue)}$`;
      return 1;
    }
  }
  return 0;
}

function mappingRulesKey(type, target = {}) {
  if (type === 'interface' && target.interfaceProfileRef) {
    return 'interfaceProfileSelectionRules';
  }

  const extension = mappingEditorExtensionDefinition(type);
  if (extension) {
    return extension.selectionRulesKey;
  }

  return {
    hostGroups: 'groupSelectionRules',
    templates: 'templateSelectionRules',
    tags: 'tagSelectionRules',
    interfaceAddress: 'interfaceAddressRules',
    interface: 'interfaceSelectionRules',
    monitoringSuppression: 'monitoringSuppressionRules'
  }[type] ?? `${type}SelectionRules`;
}

function buildMappingRuleName(type, className, field, target) {
  const targetName = target.name
    || target.host
    || target.tag
    || target.macro
    || target.field
    || target.groupid
    || target.templateid
    || target.proxyId
    || target.proxy_groupid
    || target.maintenanceId
    || target.valueMapId
    || target.mode
    || target.valueField
    || target.targetMode
    || target.interfaceRef
    || target.interfaceProfileRef
    || 'target';
  return normalizeRuleName([type, className || 'any', field, targetName].join('-'));
}

function updateMappingEditorSuggestedName() {
  const input = $('#mappingEditRuleName');
  if (!input || input.value.trim()) {
    return;
  }

  input.placeholder = buildMappingRuleName(
    $('#mappingEditTargetType').value || 'rule',
    $('#mappingEditClass').value,
    $('#mappingEditField').value || 'field',
    readMappingEditorTarget());
}

async function saveMappingDraftAsFile() {
  const prepared = await prepareMappingDraftForSave();
  if (!prepared) {
    return false;
  }

  const { rulesToSave, validation, changes } = prepared;

  const defaultName = `${normalizeRuleName(rulesToSave.name || 'cmdbuild-to-zabbix-rules')}.json`;
  const content = `${JSON.stringify(rulesToSave, null, 2)}\n`;
  const webhookBodiesName = defaultName.replace(/\.json$/i, '-webhook-bodies.txt');
  const webhookBodies = buildWebhookBodiesFile(rulesToSave, state.mappingCmdbuildCatalog, validation, changes);
  setMappingEditorStatusForDraft(tf('mapping.status.saveReady', { count: sessionWebhookChangeCount(changes) }));

  const rulesResult = await saveTextAsFile(content, defaultName, 'JSON rules', { 'application/json': ['.json'] });
  if (rulesResult.cancelled) {
    setMappingEditorStatus(t('mapping.status.saveCancelled'));
    return rulesResult;
  }

  const webhookResult = await saveTextAsFile(webhookBodies, webhookBodiesName, 'Webhook bodies', { 'text/plain': ['.txt'] });
  if (webhookResult.cancelled) {
    setMappingEditorStatus(tf('mapping.status.rulesFileSavedWebhookNotSaved', { name: rulesResult.name }));
    return webhookResult;
  }

  const warningText = validation.issues.length > 0
    ? tf('mapping.status.saveWarnings', { count: validation.issues.length })
    : '';
  setMappingEditorStatus(tf('mapping.status.filesSaved', {
    rulesName: rulesResult.name,
    webhookName: webhookResult.name,
    warning: warningText
  }));
  return { rulesResult, webhookResult };
}
async function publishMappingDraft() {
  const prepared = await prepareMappingDraftForSave({ publish: true });
  if (prepared?.cancelled) return prepared;
  if (!prepared) {
    return null;
  }

  const { rulesToSave } = prepared;
  const confirmLifecycle = lifecycleRiskChanged(state.currentRules?.content, rulesToSave);
  if (confirmLifecycle && !window.confirm(t('lifecycle.confirm'))) return { cancelled: true };
  let result;
  try {
    result = await api('/api/rules/publish', {
      method: 'POST',
      body: {
        rules: rulesToSave,
        confirmLifecycle,
        expectedRevision: state.currentRules?.revision ?? ''
      }
    });
  } catch (error) {
    if (error.status === 403 && error.payload?.error === 'rules_publish_disabled') {
      state.currentRules.publishEnabled = false;
      setActionStatus($('#mappingActionStatus'), t('eventRoutes.readOnly'), 'warning');
      return null;
    }
    if (error.status === 422 && error.payload?.error === 'rules_validation_failed') {
      showRulesPublicationErrors(error.payload.validation ?? error.payload.details?.validation);
      return null;
    }
    if (error.status === 409 && error.payload?.error === 'rules_revision_conflict') {
      const message = t('mapping.status.publishConflict');
      setActionStatus($('#mappingActionStatus'), message, 'warning');
      toast(message);
      return null;
    }
    throw error;
  }

  rememberSavedRulesContent(rulesToSave, { updateMapping: true });
  state.mappingReloadPending = !result.applied;
  await loadRules({ syncLoadedRuleEditors: true });
  updateMappingEditorControls();

  if (result.applied) {
    const message = tf('mapping.status.publishApplied', { version: result.rulesVersion || rulesToSave.rulesVersion || '-' });
    setActionStatus($('#mappingActionStatus'), message, 'success');
    toast(message);
    await loadDashboard();
    return result;
  }

  const message = rulesApplicationFailureMessage(result);
  setActionStatus($('#mappingActionStatus'), message, 'warning');
  toast(message);
  await loadDashboard();
  return result;
}

async function retryMappingRulesReload() {
  const result = await api('/api/rules/retry-reload', {
    method: 'POST',
    body: {}
  });
  state.mappingReloadPending = !result.applied;
  await loadRules({ syncLoadedRuleEditors: true });
  updateMappingEditorControls();
  const message = result.applied
    ? tf('mapping.status.publishApplied', { version: result.rulesVersion || '-' })
    : rulesApplicationFailureMessage(result);
  setActionStatus($('#mappingActionStatus'), message, result.applied ? 'success' : 'warning');
  toast(message);
  await loadDashboard();
  return result;
}

function rulesApplicationFailureMessage(result) {
  const status = result?.converterStatus ?? {};
  if (status.reason === 'content_sha256_mismatch') {
    return tf('mapping.status.publishArtifactMismatch', {
      uiPath: result?.resolvedPath ?? result?.path ?? '-',
      converterPath: status.location ?? status.status?.rules?.location ?? '-',
      expectedSha256: shortSha256(status.expectedSha256),
      actualSha256: shortSha256(status.actualSha256)
    });
  }
  return tf('mapping.status.reloadNotApplied', {
    message: result?.reload?.error ?? status.reason ?? 'rules_reload_failed'
  });
}

function shortSha256(value) {
  const hash = String(value ?? '').trim();
  return hash ? hash.slice(0, 12) : '-';
}

function showRulesPublicationErrors(validation) {
  const translations = {
    'Active hostProfiles require a publish-enabled create or update event route.': t('mapping.publish.routeRequired'),
  };
  const errors = Array.isArray(validation?.errors) ? validation.errors : [];
  const english = eventRouteErrors(state.mappingDraftRules ?? {});
  const localized = eventRouteErrors(state.mappingDraftRules ?? {}, state.language);
  const details = errors.map(error => translations[error] ?? localized[english.indexOf(error)] ?? String(error));
  const message = [t('mapping.publish.validationBlocked'), ...details.map(error => `- ${error}`)].join('\n');
  setActionStatus($('#mappingActionStatus'), message, 'error');
  setMappingEditorStatusForDraft(message);
  toast(t('mapping.publish.validationBlocked'));
}

async function prepareMappingDraftForSave({ publish = false } = {}) {
  if (!state.mappingDraftRules) {
    return null;
  }

  const rulesToSave = rulesWithNextRulesVersionForSave(state.mappingDraftRules);
  const validation = validateMappingDraftBeforeSave(rulesToSave, state.mappingCmdbuildCatalog);
  const changes = mappingSessionChanges(initialMappingRules(), state.mappingDraftRules);
  if (publish) {
    const serverValidation = await api('/api/rules/validate', { method: 'POST', body: { rules: rulesToSave } });
    if (!serverValidation.valid) {
      showRulesPublicationErrors(serverValidation);
      return null;
    }
    validation.issues.push(...(serverValidation.warnings ?? []));
  }
  if (validation.issues.length > 0) {
    setMappingEditorStatusForDraft(tf('mapping.status.saveIpDnsInconsistent', { count: sessionWebhookChangeCount(changes) }));
    const confirmed = window.confirm([
      publish ? t('mapping.publish.warningTitle') : t('mapping.confirm.saveIpDnsTitle'),
      '',
      ...validation.issues.slice(0, 12).map(issue => `- ${issue}`),
      validation.issues.length > 12 ? `- ${tf('mapping.confirm.saveIpDnsMore', { count: validation.issues.length - 12 })}` : '',
      '',
      publish ? '' : t('mapping.confirm.saveAnyway')
    ].filter(Boolean).join('\n'));
    if (!confirmed) {
      setMappingEditorStatus(t('mapping.status.saveCancelledFixIpDns'));
      return publish ? { cancelled: true } : null;
    }
  }

  return { rulesToSave, validation, changes };
}

async function saveTextAsFile(content, defaultName, description, accept) {
  try {
    if (window.showSaveFilePicker) {
      const handle = await window.showSaveFilePicker({
        suggestedName: defaultName,
        types: [{ description, accept }]
      });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      return { name: handle.name, cancelled: false };
    }
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { name: defaultName, cancelled: true };
    }
    throw error;
  }

  const requestedName = window.prompt(tf('common.saveFileNamePrompt', { description }), defaultName);
  if (requestedName === null) {
    return { name: defaultName, cancelled: true };
  }

  const name = requestedName || defaultName;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], { type: accept['application/json'] ? 'application/json' : 'text/plain' }));
  link.download = ensureFileExtension(name, defaultName);
  link.click();
  URL.revokeObjectURL(link.href);
  return { name: link.download, cancelled: false };
}

function ensureFileExtension(name, defaultName) {
  const extension = defaultName.match(/(\.[^.]+)$/)?.[1] ?? '';
  return extension && !name.toLowerCase().endsWith(extension.toLowerCase())
    ? `${name}${extension}`
    : name;
}

function initialMappingRules() {
  return state.mappingHistory?.[0] ?? state.currentRules?.content ?? {};
}

function mappingSessionChanges(initialRules = {}, currentRules = {}) {
  const initialClasses = new Set((initialRules.source?.entityClasses ?? []).map(normalizeClassName));
  const currentClasses = new Set((currentRules.source?.entityClasses ?? []).map(normalizeClassName));
  const initialSourceFields = new Set(Object.keys(initialRules.source?.fields ?? {}).map(normalizeToken));
  const currentSourceFields = new Set(Object.keys(currentRules.source?.fields ?? {}).map(normalizeToken));

  return {
    addedClasses: (currentRules.source?.entityClasses ?? [])
      .filter(className => !initialClasses.has(normalizeClassName(className))),
    removedClasses: (initialRules.source?.entityClasses ?? [])
      .filter(className => !currentClasses.has(normalizeClassName(className))),
    addedSourceFields: Object.keys(currentRules.source?.fields ?? {})
      .filter(fieldKey => !initialSourceFields.has(normalizeToken(fieldKey))),
    removedSourceFields: Object.keys(initialRules.source?.fields ?? {})
      .filter(fieldKey => !currentSourceFields.has(normalizeToken(fieldKey))),
    addedRules: diffRuleCollections(initialRules, currentRules, 'added'),
    removedRules: diffRuleCollections(currentRules, initialRules, 'removed')
  };
}

function diffRuleCollections(leftRules, rightRules, action) {
  const profiles = new Map((rightRules.hostProfiles ?? []).map(profile => [profile.name?.toLowerCase(), profile]));
  return mappingRuleCollections().flatMap(collection => {
    const leftKeys = new Set((leftRules[collection.key] ?? []).map(ruleIdentity));
    return (rightRules[collection.key] ?? [])
      .filter(rule => !leftKeys.has(ruleIdentity(rule)))
      .map(rule => ({
        action,
        collection: collection.key,
        label: collection.label,
        type: collection.type,
        name: ruleDisplayName(rule),
        rule,
        classes: ruleClassConditions(profiles.get(requiredHostProfileName(rule).toLowerCase()) ?? rule)
      }));
  });
}

function mappingRuleCollections() {
  return [
    { key: 'eventRoutingRules', label: 'Event routing', type: 'eventRouting' },
    { key: 'hostProfiles', label: 'Host profiles', type: 'hostProfiles' },
    { key: 'groupSelectionRules', label: 'Group rules', type: 'hostGroups' },
    { key: 'templateSelectionRules', label: 'Template rules', type: 'templates' },
    { key: 'templateGroupSelectionRules', label: 'Template group rules', type: 'templateGroups' },
    { key: 'interfaceAddressRules', label: t('mapping.rules.interfaceAddress'), type: 'interfaceAddress' },
    { key: 'interfaceSelectionRules', label: t('mapping.rules.interface'), type: 'interface' },
    { key: 'tagSelectionRules', label: 'Tag rules', type: 'tags' },
    { key: 'monitoringSuppressionRules', label: 'Monitoring suppression rules', type: 'monitoringSuppression' },
    ...zabbixExtensionDefinitions.map(definition => ({
      key: definition.selectionRulesKey,
      label: zabbixExtensionRulesTitle(definition),
      type: definition.rulesKey
    }))
  ];
}

function ruleIdentity(rule) {
  return normalizeRuleName(stableJson(rule));
}

function ruleDisplayName(rule) {
  return rule?.name
    || rule?.eventType
    || rule?.method
    || rule?.interfaceRef
    || rule?.interfaceProfileRef
    || ruleIdentity(rule).slice(0, 80)
    || 'rule';
}

function ruleValidationToken(rule, type) {
  return `rule-id:${normalizeToken(type)}:${stableTokenHash(stableJson(rule))}`;
}

function stableTokenHash(value) {
  let hash = 2166136261;
  const text = String(value ?? '');
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function stableJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hasSessionWebhookChanges(changes) {
  return [
    changes.addedClasses,
    changes.removedClasses,
    changes.addedSourceFields,
    changes.removedSourceFields,
    changes.addedRules,
    changes.removedRules
  ].some(items => items.length > 0);
}

function sessionWebhookChangeCount(changes) {
  return [
    changes.addedClasses,
    changes.removedClasses,
    changes.addedSourceFields,
    changes.removedSourceFields,
    changes.addedRules,
    changes.removedRules
  ].reduce((total, items) => total + items.length, 0);
}

function monitoredClassNamesForRules(rules) {
  return uniqueTokens([
    ...(rules.source?.entityClasses ?? []),
    ...mappingRuleCollections().flatMap(collection => asArray(rules[collection.key]).flatMap(ruleClassConditions))
  ]);
}

function validateMappingDraftBeforeSave(rules, cmdbuildCatalog) {
  const issues = [];
  const expectedFields = (rules.zabbix?.expectedMonitoringFields ?? []).map(item => String(item).toLowerCase());
  const hasInterfaceUseIp = expectedFields.includes('interfaces[].useip');
  const hasInterfaceIp = expectedFields.includes('interfaces[].ip');
  const hasInterfaceDns = expectedFields.includes('interfaces[].dns');
  const addressRules = allInterfaceAddressRuleSources(rules);

  if (addressRules.length === 0) {
    issues.push('Не настроены interfaceAddressRules или hostProfiles[].interfaces: Zabbix host не получит обязательный interface address.');
  }
  if (!hasInterfaceUseIp) {
    issues.push('В zabbix.expectedMonitoringFields отсутствует interfaces[].useip.');
  }
  if (!hasInterfaceIp && !hasInterfaceDns) {
    issues.push('В zabbix.expectedMonitoringFields отсутствуют interfaces[].ip и interfaces[].dns.');
  }

  const createUpdateRoutes = (rules.eventRoutingRules ?? [])
    .filter(route => route.publish !== false)
    .filter(route => ['create', 'update'].includes(String(route.eventType ?? '').toLowerCase()));
  if ((rules.hostProfiles ?? []).some(profile => profile.enabled !== false) && createUpdateRoutes.length === 0) {
    issues.push('Активные hostProfiles не имеют publish-enabled маршрута create или update; события будут пропущены с event_type_not_configured.');
  }
  issues.push(...eventRouteErrors(rules, state.language));
  for (const route of createUpdateRoutes) {
    const required = route.requiredFields ?? [];
    if (!required.some(field => ['interfaceaddress', 'ipaddress', 'dnsname'].includes(normalizeToken(field)))) {
      issues.push(`Маршрут ${route.eventType} не требует interfaceAddress/ipAddress/dnsName в requiredFields.`);
    }
  }

  for (const className of monitoredClassNamesForRules(rules)) {
    const catalogClass = findCatalogClass(cmdbuildCatalog ?? {}, className);
    if (!catalogClass) {
      issues.push(`Класс ${className} отсутствует в CMDBuild catalog.`);
      continue;
    }
    if (isCmdbCatalogSuperclass(cmdbuildCatalog ?? {}, catalogClass)) {
      continue;
    }

    const displayName = catalogClassDisplayName(cmdbuildCatalog ?? {}, className);
    if (!classHasHostProfile(rules, className)) {
      issues.push(`Класс ${displayName}: нет hostProfiles[] с условием className для создания или обновления Zabbix host.`);
    }

    const attributes = catalogAttributesForClass(cmdbuildCatalog ?? {}, catalogClass);
    const candidates = addressCandidatesForClass(rules, attributes, className, cmdbuildCatalog);
    if (candidates.length === 0) {
      issues.push(`Класс ${displayName}: нет class attribute field, связанного с interfaceAddressRules как IP или DNS.`);
      continue;
    }

    for (const candidate of candidates) {
      if (candidate.mode === 'ip' && (!hasInterfaceIp || !hasInterfaceUseIp)) {
        issues.push(`Класс ${displayName}: ${candidate.attribute.name} заявлен как IP, но Zabbix structure должна содержать interfaces[].ip и interfaces[].useip.`);
      }
      if (candidate.mode === 'dns' && (!hasInterfaceDns || !hasInterfaceUseIp)) {
        issues.push(`Класс ${displayName}: ${candidate.attribute.name} заявлен как DNS, но Zabbix structure должна содержать interfaces[].dns и interfaces[].useip.`);
      }
    }
  }

  issues.push(...scalarDomainMappingIssues(rules));

  return { issues };
}

function scalarDomainMappingIssues(rules) {
  const issues = [];
  const sourceFields = rules.source?.fields ?? {};
  for (const collection of mappingRuleCollections()) {
    if (!mappingTargetExpectsScalar(collection.type)) {
      continue;
    }

    for (const rule of asArray(rules[collection.key])) {
      for (const fieldKey of sourceFieldsForRule(rule)) {
        const [actualKey, fieldRule] = sourceFieldRuleByCanonicalKey(sourceFields, fieldKey);
        if (sourceFieldMayReturnMultiple(fieldRule)) {
          issues.push(`Скалярная Zabbix structure ${mappingTargetTypeLabel(collection.type)} в rule "${rule.name ?? collection.label}" использует multi-value domain field "${actualKey}" (${fieldRule.cmdbPath}).`);
        }
      }
    }
  }

  return issues;
}

function sourceFieldRuleByCanonicalKey(sourceFields, fieldKey) {
  const canonical = canonicalSourceField(fieldKey);
  for (const [key, field] of Object.entries(sourceFields ?? {})) {
    const tokens = [key, canonicalSourceField(key), ...sourceFieldSources(field), ...sourceFieldCatalogSources(field)]
      .map(canonicalSourceField);
    if (tokens.includes(canonical)) {
      return [key, field];
    }
  }

  return [fieldKey, {}];
}

function addressCandidatesForClass(rules, attributes, className = '', cmdbuildCatalog = {}) {
  return allInterfaceAddressRuleSources(rules).flatMap(rule => {
    const fieldKey = rule.valueField || rule.mode;
    if (!fieldKey) {
      return [];
    }

    const mode = interfaceAddressMode(rule, fieldKey);
    if (!['ip', 'dns'].includes(mode)) {
      return [];
    }

    const fieldRule = rules.source?.fields?.[fieldKey] ?? { source: fieldKey };
    if (className && !sourceFieldCompatibleWithClassCatalog(rules, cmdbuildCatalog, className, fieldKey, fieldRule)) {
      return [];
    }

    const attribute = findCatalogAttributeForField(attributes, fieldRule, fieldKey);
    return sourceFieldCanUseCatalogAttribute(attribute, fieldRule)
      ? [{ mode, fieldKey, attribute, rule }]
      : [];
  });
}

function allInterfaceAddressRuleSources(rules) {
  return [
    ...(rules.interfaceAddressRules ?? []),
    ...(rules.hostProfiles ?? []).flatMap(profile => {
      const profileLevel = profile.valueField || profile.mode
        ? [{
          name: `${profile.name || 'profile'} address`,
          mode: profile.mode,
          valueField: profile.valueField
        }]
        : [];
      const interfaceLevel = (profile.interfaces ?? []).map(item => ({
        name: `${profile.name || 'profile'} / ${item.name || 'interface'}`,
        mode: item.mode || profile.mode,
        valueField: item.valueField || profile.valueField
      }));
      return [...profileLevel, ...interfaceLevel];
    })
  ].filter(rule => rule.valueField || rule.mode);
}

function interfaceAddressMode(rule, fieldKey) {
  const mode = String(rule.mode ?? '').toLowerCase();
  if (mode === 'ip' || mode === 'dns') {
    return mode;
  }

  return canonicalSourceField(fieldKey) === 'dnsName' ? 'dns' : 'ip';
}

function buildWebhookBodiesFile(rules, cmdbuildCatalog, validation, changes) {
  const lines = [
    '# CMDBuild webhook Body snippets',
    '#',
    '# Назначение: заготовки Body для webhook-записей CMDBuild, которые отправляют события в cmdbwebhooks2kafka.',
    '# Файл формируется только по добавленным и удаленным в текущей UI-сессии правилам.',
    '# Authorization: Bearer XXXXX нужно заменить согласованным токеном микросервиса при ручной настройке.',
    '# Если рядом уже есть рабочие webhook-записи, можно взять из них блок Authorization и использовать тот же подход.',
    '# Method в CMDBuild выбирайте POST. Он должен совпадать с HTTP-интерфейсом микросервиса: POST /webhooks/cmdbuild.',
    `# URL: ${configuredCmdbuildWebhookTargetUrl()}. Он задан в Runtime-настройках monitoring-ui-api.`,
    '# Content-Type вручную лучше не добавлять в headers CMDBuild: CMDBuild сам выставляет его для JSON body.',
    '#',
    validation.issues.length > 0
      ? `# Save validation warnings: ${validation.issues.length}. Перед применением проверьте IP/DNS -> Zabbix interface binding.`
      : '# Save validation: критичных предупреждений по IP/DNS -> Zabbix interface binding нет.',
    ''
  ];

  if (!hasSessionWebhookChanges(changes)) {
    lines.push(
      '# В текущей сессии нет добавленных или удаленных rules/class attribute fields/classes.',
      '# Body snippets не сформированы, чтобы не смешивать текущие настройки с неизмененными webhook-записями.',
      ''
    );
    return `${lines.join('\n')}\n`;
  }

  const events = webhookEventsForRules(rules);
  const emitted = {
    keys: new Set(),
    desired: new Map(buildDesiredCmdbuildWebhooks(rules, cmdbuildCatalog, [])
      .map(hook => [webhookExportKey(hook.target, hook.eventType), hook]))
  };
  appendAddedClassWebhookBodies(lines, rules, cmdbuildCatalog, changes, events, emitted);
  appendRemovedClassWebhookInstructions(lines, changes, events, emitted);
  appendSourceFieldWebhookChanges(lines, rules, cmdbuildCatalog, changes, events, emitted);
  appendRuleWebhookChanges(lines, rules, cmdbuildCatalog, changes, events, emitted);

  return `${lines.join('\n')}\n`;
}

function appendAddedClassWebhookBodies(lines, rules, cmdbuildCatalog, changes, events, emitted) {
  for (const className of changes.addedClasses) {
    appendWebhookBodiesForClass(lines, rules, cmdbuildCatalog, className, events, 'ADD class rule', emitted);
  }
}

function appendRemovedClassWebhookInstructions(lines, changes, events, emitted) {
  for (const className of changes.removedClasses) {
    appendWebhookDeleteInstructions(lines, className, events, 'DELETE class rule', emitted);
  }
}

function appendSourceFieldWebhookChanges(lines, rules, cmdbuildCatalog, changes, events, emitted) {
  for (const fieldKey of changes.addedSourceFields) {
    const classes = classesForSourceField(rules, cmdbuildCatalog, fieldKey);
    if (classes.length === 0) {
      lines.push(
        `## ADD class attribute field / ${fieldKey}`,
        '# Action: CHECK',
        '# Для этого поля не найдено классов с соответствующим CMDBuild attribute. Webhook Body не сформирован.',
        ''
      );
      continue;
    }

    for (const className of classes) {
      appendWebhookBodiesForClass(lines, rules, cmdbuildCatalog, className, events, `ADD class attribute field ${fieldKey}`, emitted);
    }
  }

  for (const fieldKey of changes.removedSourceFields) {
    lines.push(
      `## DELETE class attribute field / ${fieldKey}`,
      '# Action: DELETE field from CMDBuild webhook Body',
      '# Удалите это поле из Body соседних webhook-записей, если оно больше не используется rules.',
      `# Field key: ${fieldKey}`,
      ''
    );
  }
}

function appendRuleWebhookChanges(lines, rules, cmdbuildCatalog, changes, events, emitted) {
  for (const change of changes.addedRules) {
    const classes = classesForRuleChange(change, rules, cmdbuildCatalog);
    const scopedEvents = webhookEventsForRuleChange(change, events);
    lines.push(
      `## ADD rule / ${change.label} / ${change.name}`,
      `# Rule collection: ${change.collection}`,
      classes.length > 0
        ? `# Affected class rules: ${classes.join(', ')}`
        : '# Affected class rules: не определены по className regex; отдельный Body не сформирован.',
      ''
    );
    for (const className of classes) {
      appendWebhookBodiesForClass(lines, rules, cmdbuildCatalog, className, scopedEvents, `ADD rule ${change.name}`, emitted);
    }
  }

  for (const change of changes.removedRules) {
    const classes = classesForRuleChange(change, rules, cmdbuildCatalog);
    const scopedEvents = webhookEventsForRuleChange(change, events);
    lines.push(
      `## DELETE rule / ${change.label} / ${change.name}`,
      '# Action: DELETE/disable related rule handling',
      `# Rule collection: ${change.collection}`,
      classes.length > 0
        ? `# Affected class rules: ${classes.join(', ')}`
        : '# Affected class rules: не определены по className regex.',
      '# Если это правило было единственной причиной webhook-записи, удалите/отключите соответствующую запись CMDBuild.',
      ''
    );
    for (const className of classes) {
      appendWebhookDeleteInstructions(lines, className, scopedEvents, `DELETE rule ${change.name}`, emitted);
    }
  }
}

function webhookExportKey(className, eventType) {
  return `${normalizeClassName(className)}|${normalizeToken(eventType)}`;
}

function appendWebhookBodiesForClass(lines, rules, cmdbuildCatalog, className, events, actionLabel, emitted) {
  const classItem = webhookClassItem(className, cmdbuildCatalog);
  if (!classItem) {
    lines.push(
      `## ${actionLabel} / ${className}`,
      '# Action: CHECK',
      '# Класс не найден или является superclass/prototype; Body не сформирован.',
      ''
    );
    return;
  }

  for (const event of events) {
    const emitKey = webhookExportKey(classItem.name, event.eventType);
    const hook = emitted.desired.get(emitKey);
    if (!hook || emitted.keys.has(emitKey)) {
      continue;
    }
    emitted.keys.add(emitKey);

    const pathComments = hook.requirements.filter(item => item.cmdbPath)
      .map(item => `# ${item.domainResolver ? 'Domain path' : 'Path'} metadata: ${item.payloadKey} -> ${item.cmdbPath}`);
    lines.push(
      `## ${actionLabel} / ${classItem.name} / ${event.eventType}`,
      '# Action: ADD or UPDATE CMDBuild webhook Body',
      '# Method: POST',
      `# URL: ${configuredCmdbuildWebhookTargetUrl()}`,
      '# Headers: Authorization: Bearer XXXXX',
      ...pathComments,
      JSON.stringify(hook.body, null, 2),
      ''
    );
  }
}

function appendWebhookDeleteInstructions(lines, className, events, actionLabel, emitted) {
  const normalizedEvents = events.length > 0 ? events : webhookEventsForRules({});
  const visibleEvents = normalizedEvents.filter(event => {
    const emitKey = webhookExportKey(className, event.eventType);
    if (emitted.keys.has(emitKey) || emitted.desired.has(emitKey)) {
      return false;
    }
    emitted.keys.add(emitKey);
    return true;
  });

  if (visibleEvents.length === 0) {
    return;
  }

  lines.push(
    `## ${actionLabel} / ${className}`,
    '# Action: DELETE or disable CMDBuild webhook records.',
    '# Body для удаления не нужен. Удалите/отключите webhook-записи со следующими событиями:',
    ...visibleEvents.map(event => `# - ${event.eventType}: ${event.cmdbuildEvent}`),
    '# Method у удаляемых записей: POST',
    `# URL у удаляемых записей: ${configuredCmdbuildWebhookTargetUrl()}`,
    ''
  );
}

function webhookClassItem(className, cmdbuildCatalog) {
  const classItem = findCatalogClass(cmdbuildCatalog ?? {}, className) ?? { name: className };
  return classItem?.name && !isCmdbCatalogSuperclass(cmdbuildCatalog ?? {}, classItem)
    ? classItem
    : null;
}

function classesForSourceField(rules, cmdbuildCatalog, fieldKey) {
  const field = rules.source?.fields?.[fieldKey] ?? { source: fieldKey };

  return (rules.source?.entityClasses ?? [])
    .map(className => webhookClassItem(className, cmdbuildCatalog))
    .filter(item => item?.name)
    .filter(item => sourceFieldCompatibleWithClassCatalog(rules, cmdbuildCatalog, item.name, fieldKey, field))
    .map(item => item.name);
}

function classesForRuleChange(change, rules, cmdbuildCatalog) {
  const explicitClasses = uniqueTokens((change.classes ?? [])
    .filter(className => webhookClassItem(className, cmdbuildCatalog))
    .map(className => webhookClassItem(className, cmdbuildCatalog).name));
  if (explicitClasses.length > 0) {
    return explicitClasses;
  }

  if (change.collection === 'eventRoutingRules' || change.rule?.when?.expression?.operator === 'always') {
    return allWebhookClasses(rules, cmdbuildCatalog);
  }

  const sourceFieldClasses = sourceFieldsForRule(change.rule)
    .flatMap(fieldKey => classesForSourceField(rules, cmdbuildCatalog, fieldKey));
  return uniqueTokens(sourceFieldClasses);
}

function allWebhookClasses(rules, cmdbuildCatalog) {
  return uniqueTokens((rules.source?.entityClasses ?? [])
    .map(className => webhookClassItem(className, cmdbuildCatalog))
    .filter(item => item?.name)
    .map(item => item.name));
}

function webhookEventsForRuleChange(change, events) {
  const eventType = String(change.rule?.eventType ?? '').trim();
  if (!eventType) {
    return events;
  }

  return events.filter(event => equalsIgnoreCase(event.eventType, eventType));
}

function setMappingEditorStatus(message, status = 'normal') {
  const node = $('#mappingEditorStatus');
  if (node && message) {
    node.textContent = message;
    node.classList.toggle('is-warning', status === 'warning');
  }
}

function setMappingEditorStatusForDraft(message) {
  const status = mappingDraftValidationStatus(message);
  setMappingEditorStatus(status.message, status.level);
}

function mappingDraftValidationStatus(message) {
  if (!state.mappingDraftRules || !state.mappingCmdbuildCatalog) {
    return { message, level: 'normal' };
  }

  const validation = validateMappingDraftBeforeSave(state.mappingDraftRules, state.mappingCmdbuildCatalog);
  if (validation.issues.length === 0) {
    return {
      message: `${message} Проверка IP/DNS: обязательные привязки для Zabbix interface есть.`,
      level: 'normal'
    };
  }

  const selectedClass = mappingProfileEditorContext()?.className ?? '';
  const selectedToken = normalizeClassName(selectedClass);
  const selectedIssues = selectedToken
    ? validation.issues.filter(issue => mappingIssueMentionsClass(issue, selectedToken))
    : [];
  if (selectedToken && selectedIssues.length === 0) {
    return {
      message: `${message} Проверка IP/DNS: по выбранному классу предупреждений нет. Всего предупреждений в rules: ${validation.issues.length}.`,
      level: 'normal'
    };
  }

  const issues = selectedIssues.length > 0
    ? selectedIssues
    : prioritizedMappingValidationIssues(validation.issues, selectedClass);
  const visibleIssues = issues.slice(0, 4).join(' ');
  const extra = issues.length > 4
    ? ` Еще предупреждений: ${issues.length - 4}.`
    : '';
  const scope = selectedIssues.length > 0
    ? `по выбранному классу: ${selectedIssues.length}; всего в rules: ${validation.issues.length}`
    : `${validation.issues.length}`;
  return {
    message: `${message} Предупреждения save validation: ${scope}. ${visibleIssues}${extra}`,
    level: 'warning'
  };
}

function prioritizedMappingValidationIssues(issues, selectedClass) {
  if (!selectedClass) {
    return issues;
  }

  const selectedToken = normalizeClassName(selectedClass);
  return [...issues].sort((left, right) => Number(!mappingIssueMentionsClass(left, selectedToken)) - Number(!mappingIssueMentionsClass(right, selectedToken)));
}

function mappingIssueMentionsClass(issue, classToken) {
  return Boolean(classToken) && normalizeToken(issue).includes(classToken);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value ?? {}));
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function compareText(left, right) {
  return String(left).localeCompare(String(right), undefined, { sensitivity: 'base' });
}

function resetRuleControl() {
  clear($('#mappingValidationSummary'));
  clear($('#lifecyclePolicies'));
  $('#controlVersion').textContent = '';
  setActionStatus($('#mappingValidationStatus'), t('mapping.validationNotRun'));
}

async function runMappingValidation() {
  const selector = $('#controlSource');
  const source = selector.value;
  const draft = source === 'draft';
  const snapshot = draft ? cloneJson(state.mappingDraftRules) : null;
  resetRuleControl();
  selector.disabled = true;
  setActionStatus($('#mappingValidationStatus'), t('mapping.validationRunning'), 'running');
  try {
    // Checking the active document must not advance the revision of an open draft.
    const [document, zabbix, metadata, cmdb] = await Promise.all([
      draft ? { content: snapshot } : api('/api/rules/current'),
      api('/api/zabbix/catalog'),
      api('/api/zabbix/metadata'),
      api('/api/cmdbuild/catalog')
    ]);
    if (source !== selector.value) return;
    zabbix.templateCompatibility ??= { conflicts: metadata.conflicts ?? [] };
    const rules = document.content ?? {};
    const validation = buildRulesMappingValidation(rules, zabbix, cmdb);
    for (const message of [...strategyErrors(rules), ...validateRulesConditions(rules)]) {
      validation.issues.push({ severity: 'error', message });
    }
    $('#controlVersion').textContent = tf('control.version', {
      source: t('control.' + source), version: rulesVersionLabel(document)
    });
    renderMappingValidationSummary(validation);
    renderLifecyclePolicies(rules);
  } finally {
    selector.disabled = false;
  }
}

function renderMappingValidationSummary(validation = { issues: [] }) {
  const container = $('#mappingValidationSummary');
  if (!container) {
    return;
  }

  clear(container);
  const issues = validation.issues ?? [];
  const errors = issues.filter(issue => issue.severity === 'error');
  const warnings = issues.filter(issue => issue.severity === 'warning');
  const statusKey = errors.length === 0 ? 'mapping.validationOk' : 'mapping.validationErrors';
  const statusLevel = errors.length === 0 ? 'success' : 'error';
  setActionStatus($('#mappingValidationStatus'), tf(statusKey, {
    error: errors.length,
    warning: warnings.length
  }), statusLevel);

  const counters = el('div', 'mapping-validation-counters', '');
  counters.append(
    mappingValidationCounter('error', errors.length),
    mappingValidationCounter('warning', warnings.length)
  );
  container.append(counters);

  if (issues.length === 0) {
    return;
  }

  const list = el('ul', 'mapping-validation-issues', '');
  for (const issue of issues.slice(0, 12)) {
    list.append(validationIssueNode(issue));
  }
  container.append(list);

  if (issues.length > 12) {
    const more = document.createElement('details');
    more.append(el('summary', 'mapping-validation-more', tf('mapping.validationMore', {
      count: issues.length - 12
    })));
    const rest = el('ul', 'mapping-validation-issues', '');
    for (const issue of issues.slice(12)) rest.append(validationIssueNode(issue));
    more.append(rest);
    container.append(more);
  }
}

function mappingValidationCounter(severity, count) {
  const label = severity === 'error' ? t('audit.quickSummaryError') : t('audit.quickSummaryWarning');
  const node = el('span', `mapping-validation-counter mapping-validation-counter-${severity}`, `${label}: ${count}`);
  node.dataset.severity = severity;
  return node;
}

function validationIssueNode(issue) {
  const item = el('li', `validation-issue validation-issue-${issue.severity}`, '');
  item.append(el('div', 'validation-issue-message', issue.message));
  if (issue.context) {
    item.append(el('div', 'validation-issue-context', issue.context));
  }
  if (issue.help) {
    item.append(el('div', 'validation-issue-help', issue.help));
  }
  setHelp(item, [issue.message, issue.context, issue.help].filter(Boolean).join(' '));
  return item;
}

function mappingEditorTemplateConflicts(type, target) {
  if (type !== 'templates' || !target?.templateid) {
    return [];
  }

  const rules = currentMappingRules();
  const selectedIds = templateIdsForItems([
    ...(rules.defaults?.templates ?? []),
    target
  ]);
  const activeIds = applyTemplateConflictRulesToIds(selectedIds, rules);
  return templateCompatibilityConflictsForIds(activeIds, state.mappingZabbixMetadata ?? state.mappingZabbixCatalog);
}

function templateRuleCompatibilityConflicts(rules, rule, metadata) {
  const selectedIds = templateIdsForItems([
    ...(rules.defaults?.templates ?? []),
    ...selectionItemsForRule(rules, rule, 'templates')
  ]);
  const activeIds = applyTemplateConflictRulesToIds(selectedIds, rules);
  return templateCompatibilityConflictsForIds(activeIds, metadata);
}

function templateIdsForItems(items = []) {
  return uniqueTokens((Array.isArray(items) ? items : [])
    .map(item => item?.templateid ?? item?.templateId ?? item?.id));
}

function applyTemplateConflictRulesToIds(templateIds, rules = {}) {
  const selected = new Set((templateIds ?? []).map(normalizeToken).filter(Boolean));
  for (const rule of rules.templateConflictRules ?? []) {
    const whenIds = (rule.whenTemplateIds ?? [])
      .map(normalizeToken)
      .filter(Boolean);
    if (whenIds.length === 0 || !whenIds.some(id => selected.has(id))) {
      continue;
    }

    for (const id of rule.removeTemplateIds ?? []) {
      selected.delete(normalizeToken(id));
    }
  }
  return selected;
}

function templateCompatibilityConflictsForIds(templateIds, metadata = {}) {
  const selected = templateIds instanceof Set
    ? templateIds
    : new Set((templateIds ?? []).map(normalizeToken).filter(Boolean));
  const conflicts = zabbixTemplateCompatibilityConflicts(metadata);
  return conflicts.filter(conflict => templateConflictIds(conflict)
    .filter(id => selected.has(id)).length > 1);
}

function zabbixTemplateCompatibilityConflicts(metadata = {}) {
  return metadata?.templateCompatibility?.conflicts
    ?? metadata?.conflicts
    ?? [];
}

function templateConflictIds(conflict = {}) {
  return (conflict.templates ?? [])
    .map(template => normalizeToken(template.templateid ?? template.templateId ?? template.id))
    .filter(Boolean);
}

function templateConflictDisplay(conflict = {}) {
  return conflict.message
    || [conflict.type, conflict.key].filter(Boolean).join(' ')
    || 'template conflict';
}

function zabbixTemplateConflictTokens(rules, conflict = {}) {
  return uniqueTokens((conflict.templates ?? []).flatMap(template => zabbixItemTokens(
    rules,
    'templates',
    template.templateid,
    template.name || template.host
  )));
}

function buildRulesMappingValidation(rules, zabbixCatalog, cmdbuildCatalog) {
  const issues = [];
  const addIssue = issue => issues.push({
    severity: issue.severity ?? 'error',
    source: issue.source,
    message: issue.message,
    tokens: uniqueTokens(issue.tokens ?? []),
    context: issue.context,
    help: issue.help,
    fix: issue.fix
  });

  for (const message of strategyWarnings(rules)) {
    addIssue({ severity: 'warning', source: 'rules', message });
  }
  for (const tie of strategyTies(rules)) {
    addIssue({
      severity: 'warning',
      source: 'rules',
      message: tf('strategy.tie', {
        profile: tie.profile, type: t('strategy.' + tie.key), priority: tie.priority, names: tie.names.join(', ')
      })
    });
  }

  for (const group of referencedHostGroups(rules)) {
    if (!zabbixCatalogItemExists(zabbixCatalog.hostGroups ?? [], 'groupid', group.groupid, group.name)) {
      addIssue({
        source: 'zabbix',
        message: `Zabbix host group отсутствует: ${group.name || group.groupid}`,
        tokens: zabbixItemTokens(rules, 'hostGroups', group.groupid, group.name),
        help: 'Правило ссылается на host group, которой нет в Zabbix. Создайте группу в Zabbix или замените groupid/name в JSON правил.'
      });
    }
  }

  for (const template of referencedTemplates(rules)) {
    if (!zabbixCatalogItemExists(zabbixCatalog.templates ?? [], 'templateid', template.templateid, template.name || template.host)) {
      addIssue({
        source: 'zabbix',
        message: `Zabbix template отсутствует: ${template.name || template.host || template.templateid}`,
        tokens: zabbixItemTokens(rules, 'templates', template.templateid, template.name || template.host),
        help: 'Правило ссылается на template, которого нет в Zabbix. Создайте шаблон, импортируйте его или замените templateid/name в JSON правил.'
      });
    }
  }

  for (const rule of rules.templateSelectionRules ?? []) {
    for (const conflict of templateRuleCompatibilityConflicts(rules, rule, zabbixCatalog)) {
      addIssue({
        source: 'zabbix',
        message: `Несовместимые Zabbix templates в rule "${ruleDisplayName(rule)}": ${templateConflictDisplay(conflict)}`,
        tokens: [
          ruleValidationToken(rule, 'templates'),
          ...zabbixTemplateConflictTokens(rules, conflict)
        ],
        help: t('zabbixMetadata.conflictRuleHelp')
      });
    }
  }

  for (const group of referencedTemplateGroups(rules)) {
    if (!zabbixCatalogItemExists(zabbixCatalog.templateGroups ?? [], 'groupid', group.groupid, group.name)) {
      addIssue({
        source: 'zabbix',
        message: `Zabbix template group отсутствует: ${group.name || group.groupid}`,
        tokens: zabbixItemTokens(rules, 'templateGroups', group.groupid, group.name),
        help: 'Правило ссылается на template group, которой нет в Zabbix.'
      });
    }
  }

  for (const definition of zabbixExtensionDefinitions) {
    if (definition.requiresCatalog === false) {
      continue;
    }

    for (const item of referencedZabbixExtensionItems(rules, definition)) {
      if (!zabbixExtensionItemExists(zabbixCatalog[definition.catalogKey] ?? [], definition, item)) {
        const references = zabbixExtensionItemRuleReferences(rules, definition, item);
        const itemLabel = zabbixExtensionItemLabel(definition, item);
        addIssue({
          source: 'zabbix',
          message: `Zabbix ${zabbixExtensionTitle(definition)} отсутствует: ${itemLabel}`,
          tokens: zabbixExtensionItemMappingTokens(definition, item, rules),
          context: validationRuleReferencesContext(references),
          help: zabbixExtensionMissingHelp(definition, itemLabel, references)
        });
      }
    }
  }

  const reportedMissingClassKeys = new Set();
  const addMissingCmdbClassIssue = (className, origin = 'source.entityClasses') => {
    const key = normalizeToken(className);
    if (!key || reportedMissingClassKeys.has(key)) {
      return;
    }
    reportedMissingClassKeys.add(key);
    const affectedRuleTokens = mappingDeleteRuleItems(rules)
      .filter(item => ruleClassConditions(item.rule).some(value => sameNormalized(value, className)))
      .map(item => ruleValidationToken(item.rule, item.collection.type));
    addIssue({
      source: 'cmdbuild',
      message: origin === 'rule condition'
        ? `CMDBuild class из rule condition отсутствует: ${className}`
        : `CMDBuild class отсутствует: ${className}`,
      tokens: [`class:${key}`, `match:className:${key}`, ...affectedRuleTokens],
      help: origin === 'rule condition'
        ? 'Rule condition по className указывает значение, которого нет в каталоге CMDBuild. Исправьте condition или создайте соответствующий класс.'
        : 'Класс указан в source.entityClasses правил, но не найден в каталоге CMDBuild.'
    });
  };

  for (const className of rules.source?.entityClasses ?? []) {
    const key = normalizeToken(className);
    const catalogClass = findCatalogClass(cmdbuildCatalog, className);
    if (!catalogClass) {
      addMissingCmdbClassIssue(className);
      continue;
    }
    if (isCmdbCatalogSuperclass(cmdbuildCatalog, catalogClass)) {
      continue;
    }

    const displayName = catalogClassDisplayName(cmdbuildCatalog, className);
    const hasHostProfile = classHasHostProfile(rules, className);
    if (!hasHostProfile) {
      const profileFixField = hostProfileFixFieldForClass(rules, cmdbuildCatalog, className);
      addIssue({
        source: 'rules',
        message: `Для CMDBuild class не найден hostProfile: ${displayName}`,
        tokens: [
          `class:${key}`,
          `match:className:${key}`,
          'target:hostProfiles',
          'target:interfaces',
          ...sourceFieldTokens('className'),
          ...(profileFixField ? sourceFieldTokens(profileFixField.fieldKey) : [])
        ],
        help: 'События этого класса будут приняты, но converter пропустит их с no_host_profile_matched. Добавьте hostProfiles[] для класса или примените автоматическое исправление.',
        fix: profileFixField ? {
          action: 'createHostProfile',
          scope: 'rules',
          kind: 'hostProfile',
          className: catalogClassRuleName(cmdbuildCatalog, className),
          fieldKey: profileFixField.fieldKey,
          mode: profileFixField.mode
        } : null
      });
    } else {
      const attributes = catalogAttributesForClass(cmdbuildCatalog, catalogClass);
      const addressCandidates = addressCandidatesForClass(rules, attributes, className, cmdbuildCatalog);
      if (addressCandidates.length === 0) {
        const addressFixField = addressFieldFixForClass(rules, cmdbuildCatalog, className);
        if (addressFixField) {
          addIssue({
            source: 'rules',
            message: `Класс ${displayName}: hostProfile не использует валидный IP/DNS leaf для interface address. Доступный leaf: ${addressFixField.fieldKey}.`,
            tokens: [
              `class:${key}`,
              `match:className:${key}`,
              'target:hostProfiles',
              'target:interfaces',
              'target-field:interfaces.ip',
              'target-field:interfaces.dns',
              ...sourceFieldTokens(addressFixField.fieldKey)
            ],
            help: 'Адресное поле hostProfile указывает на reference id или неподходящий атрибут. Замените его на раскрытый leaf этого класса, чтобы converter мог заполнить Zabbix interface address.',
            fix: {
              action: 'replaceAddressField',
              scope: 'rules',
              kind: 'addressField',
              className: catalogClassRuleName(cmdbuildCatalog, className),
              fieldKey: addressFixField.fieldKey,
              fieldRule: addressFixField.fieldRule,
              mode: addressFixField.mode
            }
          });
        }
      }
    }

    const attributes = catalogAttributesForClass(cmdbuildCatalog, catalogClass);
    for (const [fieldKey, field] of Object.entries(rules.source?.fields ?? {})) {
      if (!field.required || isVirtualSourceFieldRule(fieldKey, field)) {
        continue;
      }

      const attribute = findCatalogAttributeForField(attributes, field, fieldKey);
      if (!attribute) {
        addIssue({
          source: 'cmdbuild',
          message: `CMDBuild attribute отсутствует: ${catalogClassDisplayName(cmdbuildCatalog, className)}.${sourceFieldCatalogLabel(field) || sourceFieldLabel(field)}`,
          tokens: [
            ...sourceFieldTokensForRule(fieldKey, field),
            classFieldToken(className, canonicalSourceField(fieldKey)),
            ...ruleValidationTokensForSourceField(rules, fieldKey)
          ],
          help: 'Обязательный атрибут указан в source.fields правил, но ни один source-алиас не найден в соответствующем классе CMDBuild.'
        });
      }
    }
  }

  for (const className of monitoredClassNamesForRules(rules)) {
    if (!findCatalogClass(cmdbuildCatalog, className)) {
      addMissingCmdbClassIssue(className, 'rule condition');
    }
  }

  const unknownSourceFieldTokens = new Map();
  const unknownSourceFieldRefs = new Map();
  for (const item of mappingDeleteRuleItems(rules)) {
    const profileName = requiredHostProfileName(item.rule);
    const profile = (rules.hostProfiles ?? []).find(candidate => sameNormalized(candidate.name, profileName));
    const className = profile && ruleClassConditions(profile)[0];
    if (className && findCatalogClass(cmdbuildCatalog, className)) {
      const attributes = catalogAttributesForClass(cmdbuildCatalog, className);
      for (const field of conditionFields(item.rule.when)) {
        if (['code', 'hostProfile', 'eventType', 'entityId'].includes(canonicalSourceField(field))) continue;
        const configured = rules.source?.fields?.[field];
        if (!configured) continue;
        const root = configured.cmdbPath?.split('.')[1];
        if (root?.startsWith('{domain:')) continue;
        const attribute = root
          ? attributes.find(attr => equalsIgnoreCase(attr.name, root))
          : findCatalogAttributeForField(attributes, configured, field);
        if (!isReadableMappingAttribute(attribute)) {
          addIssue({
            source: 'cmdbuild',
            message: `Недоступен атрибут условия: ${className}.${root || field}`,
            context: ruleDisplayName(item.rule),
            tokens: sourceFieldTokens(field)
          });
        }
      }
    }
    for (const field of mappingDeleteSourceFieldsForItem(item.rule)) {
      const fieldKey = canonicalSourceField(field);
      if (isKnownMappingSourceField(rules, fieldKey)) {
        continue;
      }
      const tokens = unknownSourceFieldTokens.get(fieldKey) ?? [];
      tokens.push(ruleValidationToken(item.rule, item.collection.type), ...sourceFieldTokens(fieldKey));
      unknownSourceFieldTokens.set(fieldKey, tokens);
      const refs = unknownSourceFieldRefs.get(fieldKey) ?? [];
      refs.push(validationRuleReference(item.rule, item.collection.label));
      unknownSourceFieldRefs.set(fieldKey, refs);
    }
  }

  for (const [fieldKey, tokens] of unknownSourceFieldTokens) {
    const references = uniqueValidationRuleReferences(unknownSourceFieldRefs.get(fieldKey) ?? []);
    addIssue({
      source: 'cmdbuild',
      message: `Class attribute field в rule не объявлен: ${fieldKey}`,
      tokens: [...sourceFieldTokens(fieldKey), ...tokens],
      context: validationRuleReferencesContext(references),
      help: 'Rule ссылается на class attribute field, которого нет в source.fields. Добавьте field в правила или исправьте condition/valueField.'
    });
  }

  addWebhookPayloadValidationIssues(rules, cmdbuildCatalog, addIssue);
  addDraftSaveValidationIssues(rules, cmdbuildCatalog, addIssue, issues);

  return {
    issues,
    issueTokens: buildIssueTokenMap(issues)
  };
}

function addDraftSaveValidationIssues(rules, cmdbuildCatalog, addIssue, existingIssues = []) {
  const existingMessages = new Set(existingIssues.map(issue => issue.message));
  for (const message of validateMappingDraftBeforeSave(rules, cmdbuildCatalog).issues) {
    if (existingMessages.has(message) || draftSaveValidationIssueAlreadyReported(message, existingIssues)) {
      continue;
    }

    addIssue({
      source: 'rules',
      message,
      tokens: draftSaveValidationIssueTokens(message),
      help: 'Та же проверка выполняется перед Save file as. Исправьте rules перед сохранением или осознанно подтвердите сохранение с предупреждениями.'
    });
    existingMessages.add(message);
  }
}

function draftSaveValidationIssueAlreadyReported(message, existingIssues = []) {
  const text = String(message ?? '');
  const classMatch = text.match(/^Класс\s+(.+?):/);
  if (!classMatch) {
    return false;
  }

  const classToken = normalizeToken(classMatch[1]);
  if (!classToken) {
    return false;
  }

  if (text.includes('нет hostProfiles')) {
    return existingIssues.some(issue =>
      issue.fix?.action === 'createHostProfile'
      && normalizeToken(issue.fix.className) === classToken);
  }
  if (text.includes('нет class attribute field') && text.includes('interfaceAddressRules')) {
    return existingIssues.some(issue =>
      issue.fix?.action === 'replaceAddressField'
      && normalizeToken(issue.fix.className) === classToken);
  }

  return false;
}

function draftSaveValidationIssueTokens(message) {
  const text = String(message ?? '');
  const classMatch = text.match(/^Класс\s+(.+?):/);
  const className = classMatch?.[1]?.trim();
  const tokens = [];
  if (className) {
    tokens.push(`class:${normalizeToken(className)}`, `match:className:${normalizeToken(className)}`);
  }
  if (text.includes('hostProfiles')) {
    tokens.push('target:hostProfiles', 'target:interfaces');
  }
  if (text.includes('interfaceAddress') || text.includes('IP') || text.includes('DNS')) {
    tokens.push('target:interfaces', 'target-field:interfaces.ip', 'target-field:interfaces.dns', 'target-field:interfaces.useip');
  }
  return uniqueTokens(tokens);
}

function addWebhookPayloadValidationIssues(rules, cmdbuildCatalog, addIssue) {
  if (!state.webhooksLoaded || state.webhooksCurrent.length === 0) {
    return;
  }

  const operations = buildCmdbuildWebhookOperations(rules, cmdbuildCatalog, state.webhooksCurrent);
  for (const operation of operations) {
    if (operation.action === 'create') {
      addIssue({
        severity: 'warning',
        source: 'cmdbuild',
        message: `CMDBuild webhook отсутствует: ${operation.target}/${operation.eventType}. Откройте "Настройка webhooks" и примените план.`,
        tokens: [`class:${normalizeToken(operation.target)}`],
        help: 'Conversion rules уже требуют webhook для этого класса/event, но среди загруженных CMDBuild webhooks его нет. Converter не получит события до создания webhook.'
      });
      continue;
    }

    const missingRequirements = operation.missingPayloadRequirements ?? [];
    if (operation.action !== 'update' || missingRequirements.length === 0) {
      continue;
    }

    const missing = missingRequirements
      .map(item => formatWebhookMissingPayloadRequirement(item))
      .join(', ');
    addIssue({
      severity: 'warning',
      source: 'cmdbuild',
      message: `CMDBuild webhook payload не передает поля для rules: ${operation.target}/${operation.eventType}: ${missing}.`,
      tokens: [
        `class:${normalizeToken(operation.target)}`,
        ...missingRequirements.flatMap(item => sourceFieldTokens(item.fieldKey || item.payloadKey))
      ],
      help: 'Rules используют эти source fields, но загруженный CMDBuild webhook не передает payload. Откройте "Настройка webhooks", проверьте причины в деталях и примените update или исправьте webhook вручную.'
    });
  }
}

function ruleValidationTokensForSourceField(rules, fieldKey) {
  const selected = canonicalSourceField(fieldKey);
  return mappingDeleteRuleItems(rules)
    .filter(item => mappingDeleteSourceFieldsForItem(item.rule)
      .some(field => canonicalSourceField(field) === selected))
    .map(item => ruleValidationToken(item.rule, item.collection.type));
}

function appendValidationSection(container, title, nodes) {
  appendMappingSection(container, title, nodes, {
    expanded: nodes.some(node => node.classList.contains('mapping-status-error')),
    status: sectionStatusFromNodes(nodes)
  });
}

function sectionStatusFromNodes(nodes) {
  if (nodes.some(node => node.classList.contains('mapping-status-error'))) {
    return 'error';
  }
  if (nodes.some(node => node.classList.contains('mapping-status-warning'))) {
    return 'warning';
  }
  return 'normal';
}

function validationStatus(tokens, validation) {
  let status = 'normal';
  for (const token of uniqueTokens(tokens)) {
    const issueStatus = validation?.issueTokens?.get(token);
    if (issueStatus === 'error') {
      return 'error';
    }
    if (issueStatus === 'warning') {
      status = 'warning';
    }
  }
  return status;
}

function buildIssueTokenMap(issues) {
  const values = new Map();
  for (const issue of issues) {
    for (const token of issue.tokens ?? []) {
      const current = values.get(token);
      if (current !== 'error') {
        values.set(token, issue.severity);
      }
    }
  }
  return values;
}

function referencedHostGroups(rules) {
  return uniqueById([
    ...(rules.lookups?.hostGroups ?? []),
    ...(rules.defaults?.hostGroups ?? []),
    ...(rules.groupSelectionRules ?? [])
      .filter(rule => String(rule.targetMode ?? '').toLowerCase() !== 'dynamicfromleaf')
      .flatMap(rule => rule.hostGroups ?? [])
  ], 'groupid');
}

function referencedTemplates(rules) {
  return uniqueById([
    ...(rules.lookups?.templates ?? []),
    ...(rules.defaults?.templates ?? []),
    ...(rules.templateSelectionRules ?? []).flatMap(rule => rule.templates ?? [])
  ], 'templateid');
}

function referencedTemplateGroups(rules) {
  return uniqueById([
    ...(rules.lookups?.templateGroups ?? []),
    ...(rules.defaults?.templateGroups ?? []),
    ...(rules.templateGroupSelectionRules ?? []).flatMap(rule => rule.templateGroups ?? [])
  ], 'groupid');
}

function referencedTags(rules) {
  return uniqueById([
    ...(rules.defaults?.tags ?? []),
    ...(rules.tagSelectionRules ?? []).flatMap(rule => rule.tags ?? [])
  ], 'tag');
}

function zabbixCatalogItemExists(items, idField, id, name) {
  const wanted = [id, name].map(normalizeToken).filter(Boolean);
  return items.some(item => wanted.includes(normalizeToken(item?.[idField])) || wanted.includes(normalizeToken(item?.name)) || wanted.includes(normalizeToken(item?.host)));
}

function findCatalogClass(catalog, className) {
  const wanted = normalizeClassName(className);
  return (catalog.classes ?? []).find(item => catalogClassAliases(item).some(alias => normalizeClassName(alias) === wanted));
}

function catalogClassAliases(item = {}) {
  return uniqueTokens([
    item.name,
    item.description,
    item.label,
    item.text,
    item.raw?.name,
    item.raw?.description,
    item.raw?._description
  ]);
}

function catalogClassDisplayName(catalog, className) {
  const item = typeof className === 'object' ? className : findCatalogClass(catalog ?? {}, className);
  if (!item) {
    return className;
  }
  return item.description || item.label || item.text || item.name || className;
}

function catalogClassRuleName(catalog, className) {
  const item = findCatalogClass(catalog ?? {}, className);
  return item?.name || className;
}

function catalogAttributesForClass(catalog, classNameOrItem) {
  const classItem = typeof classNameOrItem === 'object'
    ? classNameOrItem
    : findCatalogClass(catalog ?? {}, classNameOrItem);
  const aliases = new Set(catalogClassAliases(classItem ?? { name: classNameOrItem }).map(normalizeClassName));
  return (catalog?.attributes ?? [])
    .find(item => aliases.has(normalizeClassName(item.className)))
    ?.items ?? [];
}

function normalizeClassName(value) {
  const token = normalizeToken(value);
  return token.endsWith('s') ? token.slice(0, -1) : token;
}

function isVirtualSourceField(fieldKey, sourceName) {
  const virtualFields = ['className', 'eventType', 'hostProfile', 'outputProfile'];
  return virtualFields.includes(canonicalSourceField(fieldKey))
    || virtualFields.includes(canonicalSourceField(sourceName));
}

function isVirtualSourceFieldRule(fieldKey, field) {
  return sourceFieldSources(field).some(sourceName => isVirtualSourceField(fieldKey, sourceName));
}

function sourceFieldSources(field = {}) {
  return uniqueTokens([
    field.source,
    ...(Array.isArray(field.sources) ? field.sources : [])
  ].filter(Boolean));
}

function sourceFieldCatalogSources(field = {}) {
  return uniqueTokens([
    field.cmdbAttribute,
    ...(Array.isArray(field.cmdbAttributes) ? field.cmdbAttributes : [])
  ].filter(Boolean));
}

function sourceFieldLabel(field = {}) {
  const sources = sourceFieldSources(field);
  return sources.length > 0 ? sources.join(' | ') : '<not configured>';
}

function sourceFieldCatalogLabel(field = {}) {
  const sources = sourceFieldCatalogSources(field);
  return sources.length > 0 ? sources.join(' | ') : '';
}

function sourceFieldMeta(field = {}) {
  const parts = [sourceFieldLabel(field)];
  const catalogLabel = sourceFieldCatalogLabel(field);
  if (catalogLabel) {
    parts.push(`CMDB ${catalogLabel}`);
  }
  if (field.cmdbPath) {
    parts.push(`path ${field.cmdbPath}`);
  }
  if (field.resolve?.mode && field.resolve.mode !== 'none') {
    const leaf = field.resolve.leafType ? `/${field.resolve.leafType}` : '';
    parts.push(`resolve ${field.resolve.mode}${leaf}`);
  }
  return parts.join(' -> ');
}

function sourceFieldTokensForRule(fieldKey, field = {}) {
  return uniqueTokens([
    ...sourceFieldTokens(fieldKey),
    ...sourceFieldSources(field).flatMap(sourceName => sourceFieldTokens(fieldKey, sourceName)),
    ...sourceFieldCatalogSources(field).flatMap(sourceName => sourceFieldTokens(fieldKey, sourceName)),
    ...String(field.cmdbPath ?? '')
      .split('.')
      .filter(Boolean)
      .flatMap(sourceName => sourceFieldTokens(fieldKey, sourceName))
  ]);
}

function findCatalogAttributeForField(attributes, field, fieldKey) {
  for (const sourceName of sourceFieldCatalogSources(field)) {
    const attribute = findCatalogAttribute(attributes, sourceName, fieldKey);
    if (attribute) {
      return attribute;
    }
  }

  for (const sourceName of sourceFieldSources(field)) {
    const attribute = findCatalogAttribute(attributes, sourceName, fieldKey);
    if (attribute) {
      return attribute;
    }
  }

  return findCatalogAttribute(attributes, fieldKey, fieldKey);
}


function cmdbClassHierarchyNodes(rules, catalog, attributesByClass) {
  const configuredClasses = new Set((rules.source?.entityClasses ?? []).map(normalizeClassName));
  const classes = (catalog.classes ?? []).filter(item => item?.name);
  const byName = new Map(classes.map(item => [normalizeClassName(item.name), item]));
  const childrenByParent = new Map();
  for (const item of classes) {
    const parentName = cmdbParentClassName(item);
    if (!parentName || !byName.has(parentName)) {
      continue;
    }

    const children = childrenByParent.get(parentName) ?? [];
    children.push(item);
    childrenByParent.set(parentName, children);
  }

  for (const children of childrenByParent.values()) {
    children.sort(compareCmdbClasses);
  }

  const roots = classes
    .filter(item => {
      const parentName = cmdbParentClassName(item);
      return !parentName || !byName.has(parentName);
    })
    .sort(compareCmdbClasses);

  return roots.flatMap(item => cmdbClassHierarchyBranch(item, 1, childrenByParent, attributesByClass, configuredClasses));
}

function cmdbClassHierarchyBranch(item, level, childrenByParent, attributesByClass, configuredClasses) {
  const normalizedName = normalizeClassName(item.name);
  const children = childrenByParent.get(normalizedName) ?? [];
  const superclass = isCmdbSuperclass(item, children);
  const attributes = superclass ? [] : attributesByClass.get(String(item.name).toLowerCase()) ?? [];
  const required = superclass ? [] : cmdbRequiredClassFields(attributes);
  const missing = required.filter(field => !field.present);
  const configured = configuredClasses.has(normalizedName);
  const status = missing.length > 0 ? 'warning' : 'normal';
  const meta = [
    configured ? 'configured' : 'candidate',
    superclass ? 'superclass' : 'class',
    item.active === false ? 'inactive' : 'active',
    superclass
      ? 'attributes skipped'
      : missing.length > 0
        ? `missing: ${missing.map(field => field.label).join(', ')}`
        : 'required ok'
  ].join(' | ');
  const node = mappingNode({
    label: item.name,
    meta,
    tokens: [
      `class:${normalizeToken(item.name)}`,
      `match:className:${normalizeToken(item.name)}`
    ],
    level: Math.min(level, 5),
    kind: superclass ? 'cmdb-super' : 'cmdb',
    status,
    help: cmdbHierarchyClassHelp(item, configured, superclass, missing)
  });
  const fieldNodes = required.map(field => mappingNode({
    label: field.label,
    meta: field.present ? field.detail : 'обязательный атрибут отсутствует',
    tokens: [
      `class:${normalizeToken(item.name)}`,
      classFieldToken(item.name, field.fieldKey)
    ],
    level: Math.min(level + 1, 5),
    kind: 'source',
    status: field.present ? 'normal' : 'warning',
    help: field.present
      ? `Обязательное поле "${field.label}" найдено для класса "${item.name}": ${field.detail}.`
      : `Обязательное поле "${field.label}" не найдено для класса "${item.name}". Перед добавлением класса в rules проверьте CMDBuild attribute или webhook binding.`
  }));

  return [
    node,
    ...fieldNodes,
    ...children.flatMap(child => cmdbClassHierarchyBranch(child, level + 1, childrenByParent, attributesByClass, configuredClasses))
  ];
}

function cmdbRequiredClassFields(attributes) {
  return [
    requiredCmdbField('id', 'entityId', ['id', 'Id', '_id'], attributes),
    requiredCmdbField('code', 'code', ['code', 'Code'], attributes),
    {
      label: 'className',
      fieldKey: 'className',
      sourceName: 'className',
      present: true,
      detail: 'webhook/system field'
    }
  ];
}

function requiredCmdbField(label, fieldKey, candidates, attributes) {
  const attribute = findCatalogAttributeByNames(attributes, candidates);
  return {
    label,
    fieldKey,
    sourceName: candidates[0],
    present: Boolean(attribute),
    detail: attribute ? `${attribute.name} / ${attribute.type}${attribute.mandatory ? ' mandatory' : ''}` : ''
  };
}

function findCatalogAttributeByNames(attributes, candidates) {
  const wanted = candidates.map(normalizeToken);
  return attributes.find(attribute => wanted.includes(normalizeToken(attribute.name)) || wanted.includes(normalizeToken(attribute.alias)));
}

function cmdbParentClassName(item) {
  return typeof item.parent === 'string' ? normalizeClassName(item.parent) : '';
}

function isCmdbSuperclass(item, children = []) {
  return isCmdbPrototypeClass(item);
}

function isCmdbCatalogSuperclass(catalog, item) {
  if (!item) {
    return false;
  }

  return isCmdbPrototypeClass(item);
}

function isCmdbPrototypeClass(item = {}) {
  const sources = [item, item.raw].filter(source => source && typeof source === 'object');
  return sources.some(source => {
    if (
      source.prototype === true
      || source.isPrototype === true
      || source.abstract === true
      || source.isAbstract === true
    ) {
      return true;
    }

    const type = String(source.type ?? source._type ?? source.classType ?? '').toLowerCase();
    return ['prototype', 'abstract'].includes(type);
  });
}

function compareCmdbClasses(left, right) {
  return String(left.name).localeCompare(String(right.name), undefined, { sensitivity: 'base' });
}

function cmdbHierarchyClassHelp(item, configured, superclass, missing) {
  if (superclass) {
    const configuredText = configured
      ? 'Класс формально входит в source.entityClasses.'
      : 'Класс не входит в source.entityClasses.';
    return `CMDBuild superclass/prototype "${item.name}". ${configuredText} Атрибуты не выводятся и не проверяются, потому что карточек superclass нет и значимых monitoring webhook по нему не ожидается.`;
  }

  const missingText = missing.length > 0
    ? ` Отсутствуют обязательные поля: ${missing.map(field => field.label).join(', ')}.`
    : ' Все проверяемые обязательные поля найдены.';
  const configuredText = configured
    ? 'Класс уже входит в source.entityClasses.'
    : 'Класс пока не входит в source.entityClasses; позже здесь можно будет добавить его в rules.';
  const superclassText = superclass
    ? ' Это superclass/prototype или класс с наследниками; он визуально выделен.'
    : ' Это обычный класс.';
  return `CMDBuild class "${item.name}". ${configuredText} ${superclassText}${missingText}`;
}

function appendMappingSection(container, title, nodes, options = {}) {
  const section = document.createElement('div');
  section.className = `mapping-section mapping-section-status-${options.status ?? 'normal'}`;
  const initialExpanded = options.expanded ?? !container.closest('#mapping');
  section.dataset.manualOpen = initialExpanded ? 'true' : 'false';
  const header = el('div', 'mapping-section-header', '');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'mapping-section-toggle';
  toggle.textContent = '-';
  toggle.addEventListener('click', () => {
    const expand = section.classList.contains('is-collapsed');
    section.dataset.manualOpen = expand ? 'true' : 'false';
    setMappingSectionExpanded(section, expand);
  });
  const titleNode = el('h3', '', title);
  titleNode.tabIndex = 0;
  setHelp(titleNode, options.help ?? mappingSectionHelp(title));
  header.append(toggle, titleNode);
  section.append(header);
  const body = el('div', 'mapping-section-body', '');
  body.replaceChildren(...nodes);
  section.append(body);
  container.append(section);
  setMappingSectionExpanded(section, initialExpanded);
}

function appendLazyMappingSection(container, title, buildNodes, options = {}) {
  const section = document.createElement('div');
  section.className = `mapping-section mapping-section-status-${options.status ?? 'normal'}`;
  section.dataset.lazy = 'true';
  section.dataset.chain = uniqueTokens(options.tokens ?? []).join(' ');
  const initialExpanded = options.expanded ?? false;
  section.dataset.manualOpen = initialExpanded ? 'true' : 'false';
  const header = el('div', 'mapping-section-header', '');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'mapping-section-toggle';
  toggle.textContent = '+';
  const titleNode = el('h3', '', title);
  titleNode.tabIndex = 0;
  setHelp(titleNode, options.help ?? mappingSectionHelp(title));
  header.append(toggle, titleNode);
  section.append(header);
  const body = el('div', 'mapping-section-body', '');
  section.append(body);

  const renderBody = async () => {
    if (section.dataset.rendered === 'true') {
      return;
    }
    if (section.dataset.loading === 'true') {
      return;
    }

    section.dataset.loading = 'true';
    body.replaceChildren(mappingNode({
      label: t('common.loading'),
      meta: t('mapping.lazyLoadingMeta'),
      tokens: options.tokens ?? [],
      level: 1,
      kind: 'zabbix'
    }));
    try {
      body.replaceChildren(...await Promise.resolve(buildNodes()));
    } catch (error) {
      console.error(`Conversion rules lazy render failed for ${title}`, error);
      body.replaceChildren(mappingNode({
        label: 'Ошибка отрисовки',
        meta: error.message ?? String(error),
        level: 1,
        kind: 'rule',
        status: 'error',
        help: `Раздел "${title}" не отрисовался из-за клиентской ошибки.`
      }));
    }
    section.dataset.loading = 'false';
    section.dataset.rendered = 'true';
  };

  section.renderLazyBody = renderBody;
  toggle.addEventListener('click', async () => {
    const expand = section.classList.contains('is-collapsed');
    section.dataset.manualOpen = expand ? 'true' : 'false';
    if (expand) {
      await renderBody();
    }
    setMappingSectionExpanded(section, expand);
  });
  container.append(section);
  if (initialExpanded) {
    renderBody();
  }
  setMappingSectionExpanded(section, initialExpanded);
}

async function zabbixExtensionSectionNodes(definition, items, rules, catalog) {
  if (!definition.lazyCatalogPath) {
    return zabbixExtensionMappingNodes(definition, items, rules);
  }

  const response = await api(`/api/zabbix/catalog/${definition.lazyCatalogPath}`);
  const fullItems = response.items ?? [];
  return zabbixExtensionMappingNodes(definition, zabbixExtensionItems(rules, {
    ...catalog,
    [definition.catalogKey]: fullItems
  }, definition), rules);
}

function zabbixExtensionMappingNodes(definition, items, rules = null) {
  const shownItems = items.slice(0, largeMappingSectionLimit);
  const nodes = shownItems.map(item => mappingNode({
    label: definition.label(item),
    meta: definition.meta(item),
    tokens: zabbixExtensionItemMappingTokens(definition, item, rules),
    level: 1,
    kind: 'zabbix',
    help: definition.help
  }));

  if (items.length > shownItems.length) {
    nodes.unshift(mappingNode({
      label: `Показаны первые ${shownItems.length} из ${items.length}`,
      meta: 'сузьте каталог в Zabbix или используйте поиск/отдельный справочник в будущей версии UI',
      tokens: [`target:${definition.rulesKey}`],
      level: 1,
      kind: 'zabbix',
      status: 'warning',
      help: 'Раздел слишком большой для полной интерактивной отрисовки в управлении правилами конвертации. Ограничение защищает UI от зависания.'
    }));
  }

  return nodes;
}

function sectionTitleWithCount(title, items) {
  return `${title} (${items.length})`;
}

function mappingSectionHelp(title) {
  const extensionDefinition = zabbixExtensionDefinitions.find(definition => zabbixExtensionTitle(definition) === title);
  if (extensionDefinition) {
    return zabbixExtensionHelp(extensionDefinition);
  }

  const extensionRulesDefinition = zabbixExtensionDefinitions.find(definition => zabbixExtensionRulesTitle(definition) === title);
  if (extensionRulesDefinition) {
    return `Правила выбора "${zabbixExtensionTitle(extensionRulesDefinition)}". Это расширение JSON правил для будущей отправки в Zabbix payload или отдельные Zabbix API операции. Без изменения микросервисов блок можно использовать как проектирование/валидацию правил; для реального исполнения нужен соответствующий output в конвертере.`;
  }

  const helpByTitle = {
    'JSON-RPC fields': 'Поля payload, которые ожидаются на выходе в сторону Zabbix. Это справочный блок контракта. Менять его в JSON правил можно только если downstream-сервис и Zabbix writer уже поддерживают такие поля; иначе потребуется правка микросервиса.',
    'Host groups': 'Zabbix host groups. В JSON правил можно менять ссылки на уже существующие группы и regex-условия выбора. Если группы нет в Zabbix, ее нужно создать в Zabbix или убрать ссылку из правил.',
    Templates: 'Zabbix templates. В JSON правил можно менять назначаемые шаблоны, если они уже есть в Zabbix. Новый template сначала создается или импортируется в Zabbix; микросервисы переписывать не нужно, пока payload остается templates[].templateid.',
    'Template groups': 'Zabbix template groups. Это проверяемый справочник Zabbix. Исправляется либо созданием группы в Zabbix, либо удалением/заменой ссылки в JSON правил.',
    Tags: 'Zabbix tags показывают итоговые tag definitions, которые приходят из defaults.tags и Tag rules. Они связаны с Tag rules как результат: правило выбирает, какой tag/value попадет в payload. Это не входное условие Template rules, а выходная часть Zabbix host payload.',
    'Entity classes': 'Список классов CMDBuild, события которых правила считают допустимыми. Можно добавлять или удалять имя класса в JSON правил только если такой класс уже есть в CMDBuild и webhook передает его события.',
    'Class attribute fields': 'Conversion fields: поле слева является нормализованным Model-полем конвертера, source справа указывает атрибут или ключ webhook CMDBuild. Без правки микросервиса безопасно менять source, required и validationRegex для уже поддержанных Model-полей и реально существующих CMDBuild attributes.',
    'Event routing': 'Маршрутизация create/update/delete в JSON-RPC методы Zabbix и T4-шаблоны. Без правки микросервисов можно менять метод, templateName и fallbackTemplateName только в рамках уже поддержанных сценариев и существующих T4 templates.',
    'Host profiles': 'Host profiles описывают fan-out: один CMDB object может дать один или несколько Zabbix hosts. Внутри profile задаются hostName/visibleName templates и interfaces. Для нескольких IP можно оставить их interfaces одного основного host или создать отдельные profiles для отдельных Zabbix hosts. Переименование profile меняет suffix нового Zabbix host, старые hosts не переименовываются автоматически.',
    'Group rules': 'Правила выбора host groups по дереву when.expression над class attribute fields. Условие собирается из И/ИЛИ/НЕ и операторов сравнения, regex и проверки пустоты. CMDBuild менять не нужно, если поля уже приходят в webhook.',
    'Template rules': 'Правила выбора Zabbix templates по дереву when.expression над class attribute fields. Условие может читать lookup/class attribute field zabbixTag. Каждый template должен быть задан явным template rule: при отсутствии совпадения объект не отправляется в мониторинг. После выбора применяется templateConflictRules.',
    [t('mapping.rules.interfaceAddress')]: 'Правила выбора адреса интерфейса. Можно выбирать IP или DNS через mode и valueField; valueField ссылается на нормализованное class attribute field, например ipAddress или dnsName.',
    [t('mapping.rules.interface')]: 'Правила выбора интерфейса. Они применяются только при совпадении собственного дерева условий; неявного fallback-правила нет.',
    'Tag rules': 'Правила формирования Zabbix tags. Они читают class attribute fields через дерево when.expression и добавляют tag/value в payload. Tag rules не выбирают templates; если tag должен влиять на template, используйте то же поле в условии Template rules.',
    'T4 templates': 'T4-шаблоны JSON-RPC payload. Можно менять структуру payload для уже поддержанных Zabbix methods и Model-полей. Новые Model-поля, новые методы или новая логика выполнения требуют правки микросервисов.'
  };

  return helpByTitle[title]
    ?? `Блок "${title}" группирует элементы карты правил конвертации. Если это класс CMDBuild, сам класс и его attributes приходят из CMDBuild; в JSON правил меняется только список допустимых классов и правила обработки, а источник не редактируется.`;
}

function sourceFieldHelp(fieldKey, field) {
  const regexText = field.validationRegex
    ? ` Валидация выполняется regex: ${field.validationRegex}.`
    : '';
  const requiredText = field.required
    ? ' Поле обязательное: событие без него не должно проходить нормальную обработку.'
    : ' Поле необязательное: правило может использовать его, если значение пришло в payload.';
  const catalogText = sourceFieldCatalogLabel(field)
    ? ` Для управления правилами конвертации и генерации CMDBuild Body оно связано с атрибутом CMDBuild "${sourceFieldCatalogLabel(field)}"; это не входной alias для микросервиса.`
    : '';
  const pathText = field.cmdbPath
    ? ` CMDB path "${field.cmdbPath}" хранится в rules: webhook остается плоским и передает значение source "${sourceFieldLabel(field)}"; converter при необходимости поднимает leaf через CMDBuild REST.`
    : '';
  return `Conversion field "${fieldKey}" читает source "${sourceFieldLabel(field)}" из CMDBuild webhook и кладет значение в Model.${modelFieldName(fieldKey)}.${requiredText}${regexText} Если указано несколько source-алиасов, берется первый найденный в payload.${catalogText}${pathText}`;
}

function cmdbFieldHelp(className, fieldKey, field, attribute) {
  const sourceText = attribute
    ? `Атрибут CMDBuild найден: ${attribute.name}, тип ${attribute.type}.`
    : `Ни один source-алиас "${sourceFieldLabel(field)}" не найден в каталоге класса или поле является служебным webhook-полем.`;
  const catalogText = sourceFieldCatalogLabel(field)
    ? ` В rules явно указано соответствие source -> CMDBuild attribute: ${sourceFieldLabel(field)} -> ${sourceFieldCatalogLabel(field)}.`
    : '';
  return `Для класса "${className}" conversion field "${fieldKey}" читает CMDBuild source "${sourceFieldLabel(field)}". ${sourceText}${catalogText} CMDBuild attribute здесь не редактируется; меняются только JSON rules, если источник уже передает это поле.`;
}

function lookupHelp(className, lookupName, lookup) {
  const catalogText = lookup
    ? `Справочник найден в CMDBuild catalog: ${lookup.name ?? lookupName}.`
    : 'Справочник показан по правилам, но не найден в текущем каталоге CMDBuild.';
  return `${catalogText} Для управления правилами конвертации используется связка class="${className}" + lookup="${lookupName}". Сам lookup и его значения меняются в CMDBuild, а поведение конвертации меняется regex-правилами в JSON.`;
}

function lookupValueHelp(className, lookupName, value) {
  const valueText = value.id
    ? `${value.label} / id ${value.id}`
    : value.label;
  return `Lookup value "${valueText}" рассматривается как отдельная связка "${className}.${lookupName}.${value.label}". Например, Notebook + zabbixTag + tag1 может вести к своему tag rule, а то же значение в другом классе не обязано подсвечиваться как та же логика. Меняйте regex в JSON rules; справочник CMDBuild не трогается.`;
}

function eventRoutingHelp(rule) {
  return `Event routing для "${rule.eventType}" выбирает Zabbix method "${rule.method}" и T4 template "${rule.templateName}". Связанные поля берутся из requiredFields и из Model.* внутри T4 templates. Без правки микросервисов меняйте только существующие события, методы и шаблоны, которые уже поддержаны обработчиком.`;
}

function hostProfileHelp(profile) {
  return `Host profile "${profile.name || 'default'}" задает один выходной Zabbix host для подходящего CMDB object. Несколько profiles создают несколько Kafka messages и несколько Zabbix hosts. Profile с условием по пустому адресу на create/update не публикуется. Если адрес появился только на update, поток делает host.get, затем host.update для найденного host или host.create при отсутствии привязки и совпадений по служебному тегу, если имена свободны. Очистка поля не удаляет Zabbix host автоматически: по объекту мониторинга нужно принять отдельное решение. Поля hostNameTemplate/visibleNameTemplate можно менять в rules; сами CMDB attributes должны уже приходить в webhook.`;
}

function hostProfileInterfaceHelp(profile, item) {
  const valueField = item.valueField || profile.valueField || 'interfaceAddressRules';
  const mode = item.mode || profile.mode || 'auto';
  return `Interface "${item.name || valueField}" внутри host profile "${profile.name || 'default'}" добавляет элемент в Model.Interfaces и затем в Zabbix interfaces[]. mode=${mode}: ip заполняет interfaces[].ip/useip=1, dns заполняет interfaces[].dns/useip=0. Если valueField пустой, interface не попадает в payload и это не считается ошибкой. Количество interfaces задается rules, но текущий webhook использует named fields, а не массив IP. Для нескольких interfaces одного Zabbix type оставляйте main=1 только у одного profile, остальные должны быть main=0. Для одного Zabbix host с несколькими IP держите такие interfaces в одном profile; для отдельного profile host используйте отдельный host profile.`;
}

function conversionRuleHelp(rule, type) {
  if (type === 'hostProfiles') {
    return hostProfileHelp(rule);
  }

  if (type === 'templates') {
    return `Template rule "${rule.name}" выбирает Zabbix templates. Дерево when.expression может читать любой class attribute field, включая lookup zabbixTag. У правила должны быть явные templates; при отсутствии совпадения объект не отправляется в мониторинг.`;
  }

  if (type === 'tags') {
    return `Tag rule "${rule.name}" формирует Zabbix tags. Дерево when.expression читает class attribute fields, результатом являются tag/value или tag/valueTemplate. Template этот блок не выбирает.`;
  }

  if (type === 'interfaceAddress') {
    return `Interface address rule "${rule.name}" выбирает, чем заполнить Zabbix interfaces[]: mode=ip пишет valueField в ip и useip=1, mode=dns пишет valueField в dns и useip=0. Обычно меняются priority, when.expression, mode и valueField.`;
  }

  const targetText = {
    hostGroups: 'Zabbix host groups',
    templateGroups: 'Zabbix template groups',
    interface: 'monitoring interface'
  }[type] ?? type;
  return `Правило "${rule.name}" выбирает ${targetText}. Дерево when.expression читает class attribute fields. Обычно можно менять priority, условие и ссылки на существующие Zabbix objects. Новые поля или новая логика обработки требуют изменения микросервиса.`;
}

function t4TemplateHelp(name) {
  return `T4 template "${name}" формирует JSON-RPC payload для Zabbix. Можно менять JSON и использовать уже доступные Model-поля из class attribute fields. Если нужен новый Model.X, новый Zabbix method или другая логика выполнения, потребуется изменение микросервиса.`;
}

function modelFieldName(fieldKey) {
  const canonical = canonicalSourceField(fieldKey);
  return canonical.charAt(0).toUpperCase() + canonical.slice(1);
}

function mappingNode({ label, meta = '', tokens = [], level = 1, kind = 'rule', status = 'normal', help = null }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `mapping-node mapping-level-${level} mapping-kind-${kind} mapping-status-${status}`;
  button.dataset.chain = uniqueTokens(tokens).join(' ');
  button.dataset.kind = kind;
  button.dataset.level = String(level);
  button.dataset.status = status;
  button.append(
    el('span', 'mapping-node-label', label ?? ''),
    el('span', 'mapping-node-meta', meta ?? '')
  );
  setHelp(button, help ?? mappingNodeHelp(label, meta, kind, status));
  button.addEventListener('click', () => highlightMapping(button));
  return button;
}

function mappingNodeHelp(label, meta, kind, status) {
  const kindText = {
    cmdb: 'Элемент CMDBuild',
    'cmdb-super': 'Superclass CMDBuild',
    lookup: 'Lookup-значение CMDBuild',
    rule: 'Правило конвертации',
    template: 'T4 шаблон',
    source: 'Поле источника',
    regex: 'Регулярное выражение правила',
    zabbix: 'Элемент Zabbix',
    target: 'Поле JSON-RPC payload'
  }[kind] ?? 'Элемент карты правил конвертации';
  const statusText = status === 'error'
    ? ' Есть ошибка: элемент отсутствует в подключенной системе или некорректно сопоставлен.'
    : status === 'warning'
      ? ' Есть предупреждение, проверьте настройку.'
      : '';
  return `${kindText}: ${label ?? ''}.${meta ? ` Детали: ${meta}.` : ''}${statusText} Нажмите, чтобы подсветить связанные элементы.`;
}

function highlightMapping(sourceNode) {
  const sourceColumn = sourceNode.closest('.mapping-column');
  const scope = sourceNode.closest('.view') ?? document;
  if (sourceNode.classList.contains('is-selected')) {
    clearMappingHighlight(scope);
    return;
  }

  const includeBroadTokens = sourceNode.dataset.kind === 'target';
  const lookupValueMode = isLookupValueNode(sourceNode);
  const tokens = selectionTokenSet(sourceNode, includeBroadTokens, lookupValueMode);
  applyMappingHighlight(sourceNode, scope, sourceColumn, tokens, includeBroadTokens, lookupValueMode);
  loadRelatedLazyMappingSections(scope, tokens, sourceNode);
}

function applyMappingHighlight(sourceNode, scope, sourceColumn, tokens, includeBroadTokens, lookupValueMode) {
  [...scope.querySelectorAll('.mapping-node')].forEach(node => {
    const nodeTokens = lookupValueMode
      ? lookupValueCandidateTokensFor(node)
      : relationTokensFor(node, includeBroadTokens);
    const relatedTokens = nodeTokens.filter(token => tokens.has(token));
    const sameColumn = node.closest('.mapping-column') === sourceColumn;
    const related = isRelatedMappingNode(sourceNode, node, relatedTokens, sameColumn, lookupValueMode);
    node.classList.toggle('is-selected', node === sourceNode);
    node.classList.toggle('is-related', related && node !== sourceNode);
  });

  updateMappingSectionVisibility(scope);
}

function updateMappingMode() {
  state.mappingMode = $('#mappingMode')?.value ?? 'view';
  updateMappingEditor();
  updateMappingSectionVisibility($('#mapping'));
}

function refreshMappingSelection(scope) {
  const selectedNode = scope?.querySelector('.mapping-node.is-selected');
  if (!selectedNode) {
    updateMappingSectionVisibility(scope);
    return;
  }

  const includeBroadTokens = selectedNode.dataset.kind === 'target';
  const lookupValueMode = isLookupValueNode(selectedNode);
  const tokens = selectionTokenSet(selectedNode, includeBroadTokens, lookupValueMode);
  applyMappingHighlight(
    selectedNode,
    scope,
    selectedNode.closest('.mapping-column'),
    tokens,
    includeBroadTokens,
    lookupValueMode
  );
}

function selectionTokenSet(sourceNode, includeBroadTokens, lookupValueMode) {
  const tokens = lookupValueMode
    ? lookupValueSourceTokensFor(sourceNode)
    : relationTokensFor(sourceNode, includeBroadTokens);
  return new Set(refineSelectionTokens(tokens, sourceNode));
}

function refineSelectionTokens(tokens, sourceNode = null) {
  const unique = uniqueTokens(tokens);
  if (sourceNode && isSourceSideNode(sourceNode) && unique.some(isSpecificSourceMappingToken)) {
    return unique.filter(token => !isTargetMappingToken(token));
  }

  const hasSpecificTarget = unique.some(token => token.startsWith('target:') && token !== 'target:payload');
  return hasSpecificTarget
    ? unique.filter(token => token !== 'target:payload')
    : unique;
}

function isRelatedMappingNode(sourceNode, node, relatedTokens, sameColumn, lookupValueMode) {
  if (relatedTokens.length === 0) {
    return false;
  }

  const sourceClassFieldTokens = classFieldTokensForNode(sourceNode);
  const nodeClassFieldTokens = classFieldTokensForNode(node);
  if (sourceClassFieldTokens.length > 0
      && nodeClassFieldTokens.length > 0
      && !sourceClassFieldTokens.some(token => nodeClassFieldTokens.includes(token))) {
    return false;
  }

  if (lookupValueMode) {
    return true;
  }

  if (isSourceSideNode(sourceNode) && isSourceSideNode(node) && relatedTokens.every(isTargetMappingToken)) {
    return false;
  }

  if (isSourceSideNode(sourceNode) && node.dataset.kind !== 'target' && relatedTokens.every(isPayloadTargetFieldToken)) {
    return false;
  }

  const sourceKind = sourceNode.dataset.kind;
  const nodeKind = node.dataset.kind;
  if (sameColumn && (sourceKind === 'lookup' || nodeKind === 'lookup')) {
    return relatedTokens.some(isClassScopedLookupToken);
  }

  return true;
}

function classFieldTokensForNode(node) {
  return relationTokensFor(node).filter(token => token.startsWith('class-field:'));
}

function isClassScopedLookupToken(token) {
  return token.startsWith('class-field:')
    || token.startsWith('class-lookup-value:');
}

function isSourceSideNode(node) {
  return ['cmdb', 'cmdb-super', 'source', 'lookup'].includes(node.dataset.kind);
}

function isTargetMappingToken(token) {
  return token.startsWith('target:');
}

function isPayloadTargetFieldToken(token) {
  return token.startsWith('target-field:');
}

function isSpecificSourceMappingToken(token) {
  return token.startsWith('source:')
    || token.startsWith('cmdb-field:')
    || token.startsWith('class-field:')
    || token.startsWith('class-lookup-value:')
    || token.startsWith('field-lookup:')
    || token.startsWith('lookup:')
    || token.startsWith('lookup-value:')
    || token.startsWith('match:');
}

async function loadRelatedLazyMappingSections(scope, tokens, sourceNode) {
  const sections = [...scope.querySelectorAll('.mapping-section[data-lazy="true"]')]
    .filter(section => section.dataset.rendered !== 'true')
    .filter(section => (section.dataset.chain ?? '').split(/\s+/).some(token => tokens.has(token)));
  if (sections.length === 0) {
    return;
  }

  await Promise.all(sections.map(async section => {
    setMappingSectionExpanded(section, true);
    if (typeof section.renderLazyBody === 'function') {
      await section.renderLazyBody();
    }
  }));

  if (!sourceNode.isConnected || !sourceNode.classList.contains('is-selected')) {
    return;
  }

  const includeBroadTokens = sourceNode.dataset.kind === 'target';
  const lookupValueMode = isLookupValueNode(sourceNode);
  const refreshedTokens = selectionTokenSet(sourceNode, includeBroadTokens, lookupValueMode);
  applyMappingHighlight(
    sourceNode,
    scope,
    sourceNode.closest('.mapping-column'),
    refreshedTokens,
    includeBroadTokens,
    lookupValueMode
  );
}

function clearMappingHighlight(scope) {
  [...scope.querySelectorAll('.mapping-node')].forEach(node => {
    node.classList.remove('is-selected', 'is-related');
  });
  updateMappingSectionVisibility(scope);
}

function relationTokensFor(node, includeBroadTokens = false) {
  const tokens = (node.dataset.chain ?? '').split(/\s+/).filter(Boolean);
  if (includeBroadTokens || node.dataset.kind === 'target') {
    return uniqueTokens(tokens);
  }

  return uniqueTokens(tokens.filter(isStrongMappingToken));
}

function isLookupValueNode(node) {
  return node.dataset.kind === 'lookup'
    && relationTokensFor(node).some(token => token.startsWith('lookup-value:'));
}

function lookupValueSourceTokensFor(node) {
  return relationTokensFor(node)
    .filter(isLookupValueRelationToken);
}

function lookupValueCandidateTokensFor(node) {
  const tokens = relationTokensFor(node);
  if (isLookupValueNode(node)) {
    const classScopedTokens = tokens.filter(token => token.startsWith('class-lookup-value:'));
    return classScopedTokens.length > 0
      ? classScopedTokens
      : tokens.filter(isLookupValueRelationToken);
  }

  return tokens.filter(isLookupValueRelationToken);
}

function isLookupValueRelationToken(token) {
  return token.startsWith('class-lookup-value:')
    || token.startsWith('lookup-value:')
    || token.startsWith('match:');
}

function isStrongMappingToken(token) {
  return token.startsWith('rule:')
    || token.startsWith('source:')
    || token.startsWith('cmdb-field:')
    || token.startsWith('class:')
    || token.startsWith('class-field:')
    || token.startsWith('class-lookup-value:')
    || token.startsWith('field-lookup:')
    || token.startsWith('lookup:')
    || token.startsWith('lookup-value:')
    || token.startsWith('match:')
    || token.startsWith('zbx-')
    || token.startsWith('template:')
    || token.startsWith('target-field:')
    || (token.startsWith('target:') && token !== 'target:payload')
    || token.startsWith('event:')
    || token.startsWith('method:')
    || token.startsWith('interface:')
    || token.startsWith('fallback:');
}

function updateMappingSectionVisibility(scope = document) {
  const sections = [...scope.querySelectorAll('.mapping-section')];
  const hasAnyActiveNode = sections.some(section => section.querySelector('.mapping-node.is-selected, .mapping-node.is-related'));
  const editMode = isMappingEditMode(scope);

  sections.forEach(section => {
    const hasActiveNode = Boolean(section.querySelector('.mapping-node.is-selected, .mapping-node.is-related'));
    section.querySelectorAll('.mapping-node').forEach(node => {
      const marked = node.classList.contains('is-selected') || node.classList.contains('is-related');
      node.classList.toggle('is-selection-filtered-out', hasAnyActiveNode && shouldHideUnmarkedMappingNode(node, marked));
      node.classList.toggle('is-edit-filtered-out', editMode && hasAnyActiveNode && !marked);
    });
    section.classList.toggle('is-edit-filtered-out', editMode && hasAnyActiveNode && !hasActiveNode);

    if (!hasAnyActiveNode) {
      section.classList.remove('is-filtered-out');
      setMappingSectionExpanded(section, section.dataset.manualOpen !== 'false');
      return;
    }

    section.classList.toggle('is-filtered-out', !hasActiveNode);
    if (hasActiveNode) {
      setMappingSectionExpanded(section, true);
    } else if (section.dataset.manualOpen !== 'true') {
      setMappingSectionExpanded(section, false);
    }
  });
  updateMappingModeControls(scope);
}

function shouldHideUnmarkedMappingNode(node, marked) {
  if (marked || !node.closest('#mapping')) {
    return false;
  }

  const kind = node.dataset.kind;
  if (['lookup', 'source', 'rule', 'regex', 'template', 'zabbix', 'target'].includes(kind)) {
    return true;
  }

  if (kind !== 'cmdb') {
    return false;
  }

  return !isCmdbClassHierarchyNode(node) && Number(node.dataset.level ?? '1') > 1;
}

function isCmdbClassHierarchyNode(node) {
  const title = node.closest('.mapping-section')?.querySelector('.mapping-section-header h3')?.textContent ?? '';
  return title === 'CMDBuild class hierarchy';
}

function isMappingEditMode(scope) {
  if (!scope || scope === document) {
    return $('#mapping')?.classList.contains('active') && state.mappingMode === 'edit';
  }

  const mappingRoot = scope.id === 'mapping'
    ? scope
    : scope.closest?.('#mapping');
  return Boolean(mappingRoot) && state.mappingMode === 'edit';
}

function updateMappingModeControls(scope = document) {
  const mappingRoot = scope?.id === 'mapping' ? scope : scope?.closest?.('#mapping') ?? $('#mapping');
  if (!mappingRoot) {
    return;
  }

  mappingRoot.classList.toggle('mapping-edit-mode', state.mappingMode === 'edit');
  $('#mappingEditor')?.classList.toggle('hidden', state.mappingMode !== 'edit');
}

function setMappingSectionExpanded(section, expanded) {
  section.classList.toggle('is-collapsed', !expanded);
  const toggle = section.querySelector('.mapping-section-toggle');
  if (toggle) {
    toggle.textContent = expanded ? '-' : '+';
  }
}

function zabbixHostGroups(rules, catalog) {
  return uniqueById([
    ...(catalog.hostGroups ?? []),
    ...(rules.lookups?.hostGroups ?? []),
    ...(rules.defaults?.hostGroups ?? []),
    ...(rules.groupSelectionRules ?? []).flatMap(rule =>
      selectionItemsForRule(rules, rule, 'hostGroups')
        .map(item => normalizeZabbixHostGroupMappingItem(item, rule)))
  ], 'groupid');
}

function normalizeZabbixHostGroupMappingItem(item = {}, rule = null) {
  const dynamicLabel = firstNonBlankValue(
    item.name,
    item.groupid,
    item.nameTemplate,
    item.valueTemplate,
    rule?.valueField ? `dynamic from ${rule.valueField}` : '',
    rule?.name);
  return {
    ...item,
    name: item.name ?? (item.groupid ? '' : dynamicLabel),
    mappingRuleName: rule?.name ?? '',
    dynamicFromLeaf: item.targetMode === 'dynamicFromLeaf'
      || rule?.targetMode === 'dynamicFromLeaf'
      || (!item.groupid && (hasText(item.nameTemplate) || hasText(rule?.valueField)))
  };
}

function zabbixHostGroupMeta(group = {}) {
  if (hasText(group.groupid)) {
    return `groupid ${group.groupid}`;
  }

  const parts = [
    group.dynamicFromLeaf ? 'dynamicFromLeaf' : 'host group',
    hasText(group.nameTemplate) ? `nameTemplate ${group.nameTemplate}` : '',
    hasText(group.mappingRuleName) ? `rule ${group.mappingRuleName}` : ''
  ].filter(Boolean);
  return parts.join(' | ') || 'host group';
}

function firstNonBlankValue(...values) {
  return values.find(hasText) ?? '';
}

function hasText(value) {
  return String(value ?? '').trim() !== '';
}

function zabbixTemplates(rules, catalog) {
  return uniqueById([
    ...(catalog.templates ?? []),
    ...(rules.lookups?.templates ?? []),
    ...(rules.defaults?.templates ?? []),
    ...(rules.templateSelectionRules ?? []).flatMap(rule => rule.templates ?? [])
  ], 'templateid');
}

function zabbixTemplateGroups(rules, catalog) {
  return uniqueById([
    ...(catalog.templateGroups ?? []),
    ...(rules.lookups?.templateGroups ?? []),
    ...(rules.defaults?.templateGroups ?? []),
    ...(rules.templateGroupSelectionRules ?? []).flatMap(rule => rule.templateGroups ?? [])
  ], 'groupid');
}

function zabbixTags(rules, catalog) {
  return uniqueById([
    ...(catalog.tags ?? []),
    ...(rules.defaults?.tags ?? []),
    ...(rules.tagSelectionRules ?? []).flatMap(rule => rule.tags ?? [])
  ], 'tag');
}

function zabbixExtensionItems(rules, catalog, definition) {
  return uniqueById([
    ...asArray(catalog[definition.catalogKey]),
    ...referencedZabbixExtensionItems(rules, definition)
  ], definition.idField);
}

function referencedZabbixExtensionItems(rules, definition) {
  const selectionRules = rules[definition.selectionRulesKey] ?? rules[`${definition.rulesKey}SelectionRules`] ?? [];
  const singularKey = singularRuleKey(definition.rulesKey);
  return uniqueById([
    ...asArray(rules.lookups?.[definition.rulesKey]),
    ...asArray(rules.defaults?.[definition.rulesKey]),
    ...(rules.defaults?.[singularKey] ? [rules.defaults[singularKey]] : []),
    ...selectionRules.flatMap(rule => [
      ...asArray(rule[definition.rulesKey]),
      ...(rule[singularKey] ? [rule[singularKey]] : []),
      ...itemsFromRulesRef(rules, rule[`${definition.rulesKey}Ref`]),
      ...itemsFromRulesRef(rules, rule[`${singularKey}Ref`])
    ])
  ], definition.idField);
}

function asArray(value) {
  if (Array.isArray(value)) {
    return value;
  }
  return value ? [value] : [];
}

function singularRuleKey(value) {
  return {
    proxies: 'proxy',
    proxyGroups: 'proxyGroup',
    globalMacros: 'globalMacro',
    hostMacros: 'hostMacro',
    inventoryFields: 'inventoryField',
    interfaceProfiles: 'interfaceProfile',
    hostStatuses: 'hostStatus',
    maintenances: 'maintenance',
    tlsPskModes: 'tlsPskMode',
    valueMaps: 'valueMap'
  }[value] ?? value;
}

function zabbixExtensionTokens(definition, item) {
  const label = zabbixExtensionItemLabel(definition, item);
  const id = item?.[definition.idField] ?? label;
  const tokens = [
    `target:${definition.rulesKey}`,
    `zbx-${definition.rulesKey}:${normalizeToken(id)}`,
    `zbx-${definition.rulesKey}:${normalizeToken(label)}`
  ];
  if (definition.rulesKey === 'hostMacros') {
    tokens.push('target:macros', ...tagValueTokens(item));
  }
  if (definition.rulesKey === 'inventoryFields') {
    tokens.push(
      'target:inventory',
      ...inventoryFieldTokens(item),
      ...tagValueTokens(item)
    );
  }
  return tokens;
}

function zabbixExtensionItemLabel(definition, item) {
  const label = definition.label(item);
  if (label) {
    return label;
  }

  return firstNonBlankValue(
    item?.[definition.idField],
    item?.name,
    item?.field,
    item?.macro,
    item?.proxyId,
    item?.proxy_groupid,
    item?.maintenanceId,
    item?.valueMapId,
    item?.valueField,
    stableJson(item)
  ) || 'не задано';
}

function zabbixExtensionItemMappingTokens(definition, item, rules = null) {
  const tokens = zabbixExtensionTokens(definition, item);
  if (!rules) {
    return tokens;
  }

  const selectionRules = rules[definition.selectionRulesKey] ?? rules[`${definition.rulesKey}SelectionRules`] ?? [];
  for (const rule of selectionRules) {
    const items = selectionItemsForRule(rules, rule, definition.rulesKey);
    if (items
      .some(candidate => sameZabbixExtensionItem(definition, candidate, item))) {
      tokens.push(
        ruleValidationToken(rule, definition.rulesKey),
        `rule:${normalizeToken(rule.name)}`,
        ...selectionRuleSourceTokens(rule, definition.rulesKey, items)
      );
    }
  }

  return uniqueTokens(tokens);
}

function zabbixExtensionItemRuleReferences(rules, definition, item) {
  const selectionRules = rules[definition.selectionRulesKey] ?? rules[`${definition.rulesKey}SelectionRules`] ?? [];
  return uniqueValidationRuleReferences(selectionRules
    .filter(rule => selectionItemsForRule(rules, rule, definition.rulesKey)
      .some(candidate => sameZabbixExtensionItem(definition, candidate, item)))
    .map(rule => validationRuleReference(rule, zabbixExtensionRulesTitle(definition))));
}

function validationRuleReference(rule, collectionLabel) {
  return `${collectionLabel}: "${ruleDisplayName(rule)}"`;
}

function uniqueValidationRuleReferences(references = []) {
  return uniqueTokens(references).sort(compareText);
}

function validationRuleReferencesContext(references = []) {
  if (references.length === 0) {
    return '';
  }
  return `Некорректное правило: ${references.slice(0, 4).join('; ')}${references.length > 4 ? `; еще ${references.length - 4}` : ''}.`;
}

function zabbixExtensionMissingHelp(definition, itemLabel, references = []) {
  const base = `${zabbixExtensionHelp(definition)} Объект указан в JSON правил, но отсутствует в Zabbix catalog.`;
  if (definition.rulesKey === 'inventoryFields') {
    return `${base} Для inventory target "${itemLabel}" выберите существующее поле Zabbix inventory или измените target field в указанном rule; CMDB attribute должен быть source/valueField, а не названием inventory target.`;
  }
  if (references.length > 0) {
    return `${base} Откройте указанное rule в режиме "Модификация правила" и замените объект/payload Zabbix на существующий.`;
  }
  return base;
}

function sameZabbixExtensionItem(definition, left, right) {
  const leftValues = zabbixExtensionIdentityValues(definition, left);
  const rightValues = zabbixExtensionIdentityValues(definition, right);
  return leftValues.some(value => rightValues.includes(value));
}

function zabbixExtensionIdentityValues(definition, item) {
  if (!item) {
    return [];
  }

  return uniqueTokens([
    item?.[definition.idField],
    zabbixExtensionItemLabel(definition, item),
    item?.name,
    item?.macro,
    item?.field,
    item?.proxyId,
    item?.proxy_groupid,
    item?.maintenanceId,
    item?.valueMapId
  ].map(normalizeToken).filter(Boolean));
}

function inventoryFieldTokens(item) {
  return [
    item?.field,
    item?.name
  ].filter(Boolean).map(value => `inventory-field:${normalizeToken(value)}`);
}

function zabbixLazySectionTokens(definition, items, rules) {
  const selectionRules = rules[definition.selectionRulesKey] ?? rules[`${definition.rulesKey}SelectionRules`] ?? [];
  return uniqueTokens([
    `target:${definition.rulesKey}`,
    ...items.flatMap(item => zabbixExtensionTokens(definition, item)),
    ...selectionRules.flatMap(rule => ruleTokens(rule, definition.rulesKey, rules))
  ]);
}

function zabbixExtensionItemExists(items, definition, item) {
  const wanted = [
    item?.[definition.idField],
    zabbixExtensionItemLabel(definition, item),
    item?.name,
    item?.macro,
    item?.field
  ].map(normalizeToken).filter(Boolean);
  if (wanted.length === 0) {
    return false;
  }

  return items.some(candidate => [
    candidate?.[definition.idField],
    zabbixExtensionItemLabel(definition, candidate),
    candidate?.name,
    candidate?.macro,
    candidate?.field
  ].map(normalizeToken).some(value => wanted.includes(value)));
}

function appendOptionalZabbixRuleSections(container, rules, validation, appendSection) {
  for (const definition of zabbixExtensionDefinitions) {
    const selectionRules = rules[definition.selectionRulesKey] ?? rules[`${definition.rulesKey}SelectionRules`] ?? [];
    if (validation && (!Array.isArray(selectionRules) || selectionRules.length === 0)) {
      continue;
    }
    appendConversionRuleSection(container, zabbixExtensionRulesTitle(definition), selectionRules, definition.rulesKey, validation, rules, appendSection, definition.selectionRulesKey);
  }
}

function zabbixItemTokens(rules, type, id, name) {
  const tokens = [`target:${type === 'hostGroups' ? 'groups' : type}`, `zbx-${type}:${normalizeToken(id || name)}`];
  const ruleLists = {
    hostGroups: rules.groupSelectionRules ?? [],
    templates: rules.templateSelectionRules ?? [],
    templateGroups: rules.templateGroupSelectionRules ?? [],
    tags: rules.tagSelectionRules ?? []
  };
  for (const rule of ruleLists[type] ?? []) {
    const items = selectionItemsForRule(rules, rule, type);
    if (items.some(item => sameMappingItem(item, type, id, name))) {
      tokens.push(
        ruleValidationToken(rule, type),
        `rule:${normalizeToken(rule.name)}`,
        ...selectionRuleSourceTokens(rule, type, items)
      );
    }
  }

  return uniqueTokens(tokens);
}

function appendConversionRuleSection(container, title, selectionRules, type, validation, rules, appendSection = appendMappingSection, collectionKey = null) {
  const ruleItems = Array.isArray(selectionRules) ? selectionRules : [];
  const nodes = ruleItems.length > 0
    ? ruleItems.flatMap((rule, index) => validation && collectionKey
      ? validationRuleMappingNodes(rules, collectionKey, rule, index, type, validation)
      : ruleMappingNodes(rule, type, null, validation, rules))
    : [emptyConversionBlockNode(title, type)];
  appendSection(container, title, nodes, {
    expanded: false,
    status: ruleItems.length > 0 ? sectionStatusFromNodes(nodes) : 'warning',
    help: conversionBlockHelp(title, type, ruleItems.length)
  });
}

function emptyConversionBlockNode(title, type) {
  return mappingNode({
    label: 'conversion block не настроен',
    meta: `нет правил для ${title}`,
    tokens: [`target:${type === 'hostGroups' ? 'groups' : type}`, `empty-conversion:${normalizeToken(type)}`],
    level: 1,
    kind: 'rule',
    status: 'warning',
    help: `Пустая заготовка conversion block для "${title}". Добавьте соответствующий selectionRules-блок в JSON правил, когда этот тип Zabbix objects начнет участвовать в конвертации.`
  });
}

function conversionBlockHelp(title, type, ruleCount) {
  if (ruleCount > 0) {
    return mappingSectionHelp(title);
  }

  return `Пустой conversion block "${title}" для Zabbix target "${type}". Он показывает место будущей настройки; сейчас правила не участвуют в обработке и не меняют payload.`;
}

function ruleMappingNodes(rule, type, meta = null, validation = null, rules = null) {
  const tokens = ruleTokens(rule, type, rules);
  return [
    mappingNode({
      label: rule.name,
      meta: meta ?? ruleMeta(rule),
      tokens,
      level: 1,
      kind: 'rule',
      status: validationStatus(tokens, validation),
      help: conversionRuleHelp(rule, type)
    }),
    ...conditionMappingNodes(rule, type, validation)
  ];
}

function ruleMeta(rule) {
  const parts = [`priority ${rule.priority}`];
  if (rule.mode) {
    parts.push(`mode ${rule.mode}`);
  }
  if (rule.valueField) {
    parts.push(`value ${rule.valueField}`);
  }
  return parts.join(' | ');
}

function conditionMappingNodes(rule, type, validation = null) {
  const fields = conditionFields(rule.when);
  const tokens = [
    `rule:${normalizeToken(rule.name)}`,
    ...targetTokensForRuleType(type),
    ...fields.flatMap(sourceFieldTokens)
  ];
  return [mappingNode({
    label: conditionSummary(rule.when),
    meta: fields.join(', ') || 'always',
    tokens,
    level: 2,
    kind: 'condition',
    status: validationStatus(tokens, validation),
    help: `Условие правила "${rule.name}". Группы И/ИЛИ/НЕ исполняются как одно дерево условий.`
  })];
}

function ruleTokens(rule, type, rules = null) {
  const selectedItems = rules ? selectionItemsForRule(rules, rule, type) : rule[type] ?? [];
  const tokens = [
    ruleValidationToken(rule, type),
    `rule:${normalizeToken(rule.name)}`,
    ...targetTokensForRuleType(type),
    ...conditionTokens(rule.when),
    ...conditionMatchTokens(rule.when),
    ...selectionRuleSourceTokens(rule, type, selectedItems)
  ];

  for (const item of selectedItems) {
    if (type === 'hostGroups') {
      tokens.push(`zbx-hostGroups:${normalizeToken(item.groupid || item.name || item.nameTemplate || item.valueTemplate)}`);
    } else if (type === 'templates') {
      tokens.push(`zbx-templates:${normalizeToken(item.templateid || item.name)}`);
    } else if (type === 'templateGroups') {
      tokens.push(`zbx-templateGroups:${normalizeToken(item.groupid || item.name)}`);
    } else if (type === 'tags') {
      tokens.push(`zbx-tags:${normalizeToken(item.tag)}`, ...tagValueTokens(item));
    } else {
      tokens.push(...zabbixRuleItemTokens(type, item));
    }
  }

  if (type === 'interface') {
    tokens.push(`target:interfaces`, `interface:${normalizeToken(rule.interfaceRef)}`);
  }
  if (type === 'interfaceProfiles' && rule.interfaceProfileRef) {
    tokens.push(
      'target:interfaces',
      `target:${type}`,
      `interface:${normalizeToken(rule.interfaceProfileRef)}`,
      `zbx-interfaceProfiles:${normalizeToken(rule.interfaceProfileRef)}`
    );
  }
  if (type === 'interfaceAddress') {
    tokens.push(
      'target:interfaces',
      `interface-address:${normalizeToken(rule.mode || rule.valueField)}`,
      ...sourceFieldTokens(rule.valueField),
      ...sourceFieldTargetTokens(rule.valueField)
    );
  }
  if (type === 'hostProfiles') {
    tokens.push(...hostProfileTokens(rule));
  }

  return uniqueTokens(tokens);
}

function hostProfileTokens(profile) {
  const profileName = profile.name || 'default';
  const interfaceTokens = (profile.interfaces ?? []).flatMap(item => {
    const interfaceProfile = item.interfaceProfileRef || item.interfaceRef || profile.interfaceProfileRef || profile.interfaceRef || '';
    return [
      `interface:${normalizeToken(interfaceProfile)}`,
      `zbx-interfaceProfiles:${normalizeToken(interfaceProfile)}`,
      ...sourceFieldTokens(item.valueField || profile.valueField),
      ...sourceFieldTargetTokens(item.valueField || profile.valueField),
      ...conditionTokens(item.when),
      ...conditionMatchTokens(item.when)
    ];
  });
  return uniqueTokens([
    `profile:${normalizeToken(profileName)}`,
    'target:host',
    'target:interfaces',
    ...conditionTokens(profile.when),
    ...conditionMatchTokens(profile.when),
    ...templateStringTokens(profile.hostNameTemplate),
    ...templateStringTokens(profile.visibleNameTemplate),
    ...interfaceTokens
  ]);
}

function targetTokensForRuleType(type) {
  if (type === 'hostGroups') {
    return ['target:groups'];
  }
  if (type === 'interface' || type === 'interfaceAddress' || type === 'interfaceProfiles' || type === 'hostProfiles') {
    return ['target:interfaces'];
  }
  return [`target:${type}`];
}

function zabbixRuleItemTokens(type, item) {
  const definition = zabbixExtensionDefinitions.find(value => value.rulesKey === type);
  if (!definition) {
    return [];
  }

  return zabbixExtensionTokens(definition, item);
}

function appendHostProfilesSection(container, rules) {
  const profiles = rules.hostProfiles ?? [];
  const nodes = profiles.length > 0
    ? profiles.flatMap(profile => hostProfileMappingNodes(profile))
    : [emptyConversionBlockNode('Host profiles', 'hostProfiles')];
  appendMappingSection(container, 'Host profiles', nodes, {
    expanded: false,
    status: profiles.length > 0 ? sectionStatusFromNodes(nodes) : 'warning',
    help: mappingSectionHelp('Host profiles')
  });
}

function hostProfileMappingNodes(profile, validation = null) {
  const profileName = profile.name || 'default';
  const tokens = hostProfileTokens(profile);
  return [
    mappingNode({
      label: profileName,
      meta: `priority ${profile.priority ?? 1000}`,
      tokens,
      level: 1,
      kind: 'rule',
      status: validationStatus(tokens, validation),
      help: hostProfileHelp(profile)
    }),
    ...conditionMappingNodes(profile, 'hostProfiles', validation),
    ...((profile.interfaces ?? []).flatMap(item => hostProfileInterfaceMappingNodes(profile, item, validation)))
  ];
}

function hostProfileInterfaceMappingNodes(profile, item, validation = null) {
  const profileName = profile.name || 'default';
  const interfaceProfile = item.interfaceProfileRef || item.interfaceRef || profile.interfaceProfileRef || profile.interfaceRef || 'selected interface';
  const valueField = item.valueField || profile.valueField || '';
  const tokens = uniqueTokens([
    `profile:${normalizeToken(profileName)}`,
    'target:interfaces',
    `interface:${normalizeToken(interfaceProfile)}`,
    `zbx-interfaceProfiles:${normalizeToken(interfaceProfile)}`,
    ...sourceFieldTokens(valueField),
    ...sourceFieldTargetTokens(valueField),
    ...targetTokensForRuleType('hostProfiles'),
    ...conditionTokens(item.when),
    ...conditionMatchTokens(item.when)
  ]);
  return [
    mappingNode({
      label: item.name || interfaceProfile,
      meta: `${item.mode || profile.mode || 'mode auto'} ${valueField ? `| ${valueField}` : ''}`,
      tokens,
      level: 2,
      kind: 'rule',
      status: validationStatus(tokens, validation),
      help: hostProfileInterfaceHelp(profile, item)
    }),
    ...conditionMappingNodes(item, 'hostProfiles', validation)
  ];
}

function eventRoutingRuleTokens(rule, rules) {
  const templateNames = [rule.templateName, rule.fallbackTemplateName].filter(Boolean);
  return uniqueTokens([
    `event:${normalizeToken(rule.eventType)}`,
    `method:${normalizeToken(rule.method)}`,
    ...templateNames.map(name => `template:${normalizeToken(name)}`),
    'target:method',
    ...(rule.requiredFields ?? []).flatMap(field => requiredFieldTokens(field)),
    ...templateSourceFieldTokens(rules, templateNames)
  ]);
}

function requiredFieldTokens(field) {
  return equalsIgnoreCase(field, 'interfaceAddress')
    ? ['target:interfaces', ...sourceFieldTokens('ipAddress'), ...sourceFieldTokens('dnsName')]
    : sourceFieldTokens(field);
}

function templateSourceFieldTokens(rules, templateNames) {
  const fields = new Set();
  for (const templateName of templateNames) {
    const templateLines = rules?.t4Templates?.[templateName];
    if (!Array.isArray(templateLines)) {
      continue;
    }

    for (const match of templateLines.join('\n').matchAll(/Model\.([A-Za-z0-9_]+)/g)) {
      const field = canonicalSourceField(match[1]);
      if (isKnownMappingSourceField(rules, field)) {
        fields.add(field);
      }
    }
  }

  return [...fields].flatMap(field => sourceFieldTokens(field));
}

function templateStringTokens(template = '') {
  return [
    ...[...String(template).matchAll(/Model\.Source\(["']([^"']+)["']\)/g)].map(match => match[1]),
    ...[...String(template).matchAll(/Model\.Field\(["']([^"']+)["']\)/g)].map(match => match[1]),
    ...[...String(template).matchAll(/Model\.([A-Za-z0-9_]+)/g)]
      .map(match => canonicalSourceField(match[1]))
      .filter(field => field !== 'field' && field !== 'source')
  ].flatMap(field => sourceFieldTokens(field));
}

function isKnownMappingSourceField(rules, field) {
  const canonical = canonicalSourceField(field);
  return Boolean(rules?.source?.fields?.[field])
    || [
      'className',
      'eventType',
      'zabbixHostId',
      'ipAddress',
      'dnsName',
      'hostProfile',
      'hostProfileName',
      'outputProfile',
      'code',
      'entityId'
    ].includes(canonical);
}

function selectionItemsForRule(rules, rule, type) {
  const singularKey = singularRuleKey(type);
  const singularItems = singularKey !== type && rule[singularKey]
    ? [rule[singularKey]]
    : [];
  const singularRefItems = singularKey !== type
    ? itemsFromRulesRef(rules, rule[`${singularKey}Ref`])
    : [];
  return [
    ...asArray(rule[type]),
    ...singularItems,
    ...itemsFromRulesRef(rules, rule[`${type}Ref`]),
    ...singularRefItems
  ];
}

function selectionRuleSourceTokens(rule = {}, type = '', items = []) {
  const directFields = [
    rule.valueField,
    rule.field,
    rule.sourceField,
    rule.cmdbField,
    rule.cmdbAttribute
  ].filter(hasText);
  return uniqueTokens([
    ...conditionTokens(rule.when),
    ...conditionMatchTokens(rule.when),
    ...directFields.flatMap(field => sourceFieldTokens(field)),
    ...mappingTemplateObjectTokens(rule),
    ...items.flatMap(item => mappingTemplateObjectTokens(item)),
    ...items.flatMap(item => [
      item?.valueField,
      item?.field,
      item?.sourceField,
      item?.cmdbField,
      item?.cmdbAttribute
    ].filter(hasText).flatMap(field => sourceFieldTokens(field))),
    ...(type === 'interfaceAddress' && hasText(rule.valueField) ? sourceFieldTokens(rule.valueField) : [])
  ]);
}

function mappingTemplateObjectTokens(item = {}) {
  return [
    item.valueTemplate,
    item.nameTemplate,
    item.hostNameTemplate,
    item.visibleNameTemplate,
    item.displayNameTemplate,
    item.descriptionTemplate,
    item.macroTemplate,
    item.value
  ].filter(hasText).flatMap(value => templateStringTokens(value));
}

function monitoringFieldRuleTokens(field, rules = {}) {
  const key = monitoringFieldKey(field);
  const target = targetKey(field);
  const tokens = [];
  const appendRules = (items, type, predicate = () => true) => {
    for (const rule of items ?? []) {
      if (!predicate(rule)) {
        continue;
      }

      tokens.push(
        ruleValidationToken(rule, type),
        `rule:${normalizeToken(rule.name)}`,
        ...selectionRuleSourceTokens(rule, type, selectionItemsForRule(rules, rule, type))
      );
    }
  };

  if (target === 'groups') {
    appendRules(rules.groupSelectionRules, 'hostGroups');
  } else if (target === 'templates') {
    appendRules(rules.templateSelectionRules, 'templates');
  } else if (target === 'tags') {
    appendRules(rules.tagSelectionRules, 'tags');
  } else if (target === 'interfaces') {
    appendRules(rules.interfaceAddressRules, 'interfaceAddress', rule => interfaceAddressRuleMatchesMonitoringField(rule, key));
    appendRules(rules.interfaceSelectionRules, 'interface');
    for (const profile of rules.hostProfiles ?? []) {
      tokens.push(...hostProfileTokens(profile));
    }
  } else if (target === 'inventory' || key.startsWith('inventory.')) {
    appendRules(rules.inventorySelectionRules, 'inventoryFields');
  } else if (target === 'host' || target === 'name') {
    for (const profile of rules.hostProfiles ?? []) {
      tokens.push(...hostProfileTokens(profile));
    }
  }

  return uniqueTokens(tokens);
}

function interfaceAddressRuleMatchesMonitoringField(rule = {}, key = '') {
  if (key === 'interfaces.ip') {
    return !rule.mode || equalsIgnoreCase(rule.mode, 'ip');
  }
  if (key === 'interfaces.dns') {
    return equalsIgnoreCase(rule.mode, 'dns');
  }
  if (key === 'interfaces.useip') {
    return true;
  }
  return true;
}

function itemsFromRulesRef(rules, ref) {
  if (!ref) {
    return [];
  }

  const value = String(ref)
    .split('.')
    .reduce((current, part) => current?.[part], rules);
  return Array.isArray(value) ? value : [];
}

function conditionTokens(condition = {}) {
  if (condition?.expression?.operator === 'always') {
    return ['condition:always'];
  }

  return uniqueTokens(conditionFields(condition).flatMap(field => sourceFieldTokens(field)));
}

function conditionMatchTokens(condition = {}) {
  return conditionExpressionLeaves(condition.expression)
    .flatMap(expression => expression.operator?.toLowerCase() === 'regex'
      ? regexLiteralTokens(expression.field, expression.pattern)
      : expression.operator?.toLowerCase() === 'equals'
        ? [`match:${canonicalSourceField(expression.field)}:${normalizeToken(expression.value)}`]
        : []);
}

function conditionExpressionLeaves(expression) {
  if (!expression || typeof expression !== 'object') {
    return [];
  }
  if (Array.isArray(expression.items)) {
    return expression.items.flatMap(conditionExpressionLeaves);
  }
  return [expression];
}

function regexLiteralTokens(field, pattern) {
  const sourceField = canonicalSourceField(field);
  return regexLiteralValues(pattern).map(value => `match:${sourceField}:${normalizeToken(value)}`);
}

function sourceFieldTokens(fieldKey, sourceName = fieldKey) {
  const token = canonicalSourceField(fieldKey);
  const sourceToken = canonicalSourceField(sourceName);
  return uniqueTokens([
    `source:${token}`,
    `source:${sourceToken}`,
    `cmdb-field:${normalizeToken(sourceName)}`
  ]);
}

function sourceFieldTargetTokens(fieldKey) {
  return {
    entityId: ['target:host', 'target:id', 'target:tags', 'target:fallback'],
    id: ['target:host', 'target:id', 'target:tags', 'target:fallback'],
    code: ['target:host', 'target:name'],
    className: ['target:name', 'target:tags', 'target:groups', 'target:templates'],
    ipAddress: interfaceIpPayloadTokens(),
    dnsName: interfaceDnsPayloadTokens(),
    profileIpAddress: interfaceIpPayloadTokens(),
    profile2IpAddress: interfaceIpPayloadTokens(),
    profileDnsName: interfaceDnsPayloadTokens(),
    interfaceIpAddress: interfaceIpPayloadTokens(),
    interface2IpAddress: interfaceIpPayloadTokens(),
    hostProfile: ['target:host', 'target:interfaces', 'target:groups', 'target:templates', 'target:tags'],
    outputProfile: ['target:host', 'target:interfaces', 'target:groups', 'target:templates', 'target:tags'],
    description: ['target:groups', 'target:templates', 'target:interfaces'],
    os: ['target:groups', 'target:templates', 'target:tags'],
    zabbixTag: ['target:tags'],
    zabbixHostId: ['target:hostid', 'target:fallback'],
    eventType: ['target:method', 'target:tags']
  }[canonicalSourceField(fieldKey)] ?? [];
}

function interfaceIpPayloadTokens() {
  return ['target-field:interfaces.ip', 'target-field:interfaces.useip'];
}

function interfaceDnsPayloadTokens() {
  return ['target-field:interfaces.dns', 'target-field:interfaces.useip'];
}

function templateTargetTokens(name) {
  const normalized = normalizeToken(name);
  if (normalized.includes('create') || normalized.includes('update')) {
    return ['target:host', 'target:name', 'target:interfaces', 'target:groups', 'target:templates', 'target:tags'];
  }

  if (normalized.includes('delete')) {
    return ['target:hostid'];
  }

  return ['target:fallback', 'target:host'];
}

function tagValueTokens(tag) {
  const template = String(tag.valueTemplate ?? '');
  const fields = [
    ...[...template.matchAll(/Model\.Source\(["']([^"']+)["']\)/g)].map(match => match[1]),
    ...[...template.matchAll(/Model\.([A-Za-z0-9_]+)/g)]
      .map(match => match[1])
      .filter(field => field !== 'Source')
  ];

  return fields.flatMap(field => sourceFieldTokens(field));
}

function lookupSourceFields(rules, catalog = null) {
  const fields = new Set();
  const classes = rules.source?.entityClasses ?? [];

  for (const [fieldKey, field] of Object.entries(rules.source?.fields ?? {})) {
    const sources = sourceFieldSources(field);
    if (sources.some(sourceName => equalsIgnoreCase(sourceName, 'OS') || equalsIgnoreCase(sourceName, 'zabbixTag'))
        || equalsIgnoreCase(field.type, 'lookup')
        || equalsIgnoreCase(field.resolve?.leafType, 'lookup')
        || Boolean(field.lookupType)
        || Boolean(field.resolve?.lookupType)) {
      fields.add(canonicalSourceField(fieldKey));
      continue;
    }

    if (!catalog) {
      continue;
    }

    const hasLookupAttribute = classes.some(className => {
      const catalogClass = findCatalogClass(catalog, className);
      if (!catalogClass || isCmdbCatalogSuperclass(catalog, catalogClass)) {
        return false;
      }

      const attributes = catalogAttributesForClass(catalog ?? {}, catalogClass);
      const attribute = findCatalogAttributeForField(attributes, field, fieldKey);
      return isLookupAttribute(attribute);
    });
    if (hasLookupAttribute) {
      fields.add(canonicalSourceField(fieldKey));
    }
  }

  return [...fields];
}

function isLookupAttribute(attribute) {
  return Boolean(attribute)
    && (equalsIgnoreCase(attribute.type, 'lookup')
      || equalsIgnoreCase(attribute.type, 'lookupArray')
      || hasText(lookupAttributeMetadata(attribute)));
}

function lookupAttributeMetadata(attribute) {
  return firstNonBlankValue(attribute?.lookupType, attribute?.lookup_type, attribute?._lookupType);
}

function lookupAttributeTypeName(attribute) {
  return firstNonBlankValue(lookupAttributeMetadata(attribute), attribute?.type, 'lookup');
}

function cmdbLookupNodes(rules, catalog, lookupName, className, level = 1) {
  const lookup = (catalog.lookups ?? []).find(item => equalsIgnoreCase(item.name, lookupName) || equalsIgnoreCase(item._id, lookupName));
  const nodes = [mappingNode({
    label: `lookup ${lookup?.name ?? lookupName}`,
    meta: lookup ? `${lookup.accessType ?? 'default'} lookup` : 'configured lookup',
    tokens: [
      ...sourceFieldTokens(lookupName),
      ...lookupFieldTokens(lookupName),
      classFieldToken(className, canonicalSourceField(lookupName))
    ],
    level,
    kind: 'lookup',
    help: lookupHelp(className, lookupName, lookup)
  })];

  for (const value of lookupValuesForMapping(rules, catalog, lookupName, lookup)) {
    nodes.push(mappingNode({
      label: value.label,
      meta: value.id ? `id ${value.id}` : 'value',
      tokens: [
        ...lookupFieldTokens(lookupName),
        classFieldToken(className, canonicalSourceField(lookupName)),
        classLookupValueToken(className, lookupName, value.id || value.label),
        `lookup-value:${normalizeToken(lookupName)}:${normalizeToken(value.id || value.label)}`,
        ...[value.id, value.label].filter(Boolean).map(item => `match:${canonicalSourceField(lookupName)}:${normalizeToken(item)}`)
      ],
      level: level + 1,
      kind: 'lookup',
      help: lookupValueHelp(className, lookupName, value)
    }));
  }

  return nodes;
}

function lookupValuesForMapping(rules, catalog, lookupName, lookup = null) {
  const values = new Map();
  const put = value => {
    const key = normalizeToken(value.id || value.label);
    if (key && !values.has(key)) {
      values.set(key, value);
    }
  };

  const catalogLookup = lookup ?? (catalog.lookups ?? [])
    .find(item => equalsIgnoreCase(item.name, lookupName) || equalsIgnoreCase(item._id, lookupName));
  for (const value of lookupValuesFromCatalog(catalogLookup)) {
    put(value);
  }
  for (const value of lookupValuesFromRules(rules, lookupName)) {
    put(value);
  }
  return [...values.values()];
}

function lookupValuesFromCatalog(lookup) {
  return asArray(lookup?.values).map(item => {
    const id = item?._id ?? item?.id ?? '';
    const label = item?.code ?? item?.description ?? item?._description_translation ?? id;
    return { id, label };
  }).filter(item => item.id || item.label);
}

function lookupValuesFromRules(rules, lookupName) {
  const field = canonicalSourceField(lookupName);
  const values = new Map();
  for (const rule of [
    ...(rules.groupSelectionRules ?? []),
    ...(rules.templateSelectionRules ?? []),
    ...(rules.tagSelectionRules ?? [])
  ]) {
    for (const condition of conditionExpressionLeaves(rule.when?.expression)) {
      if (!equalsIgnoreCase(canonicalSourceField(condition.field), field)) {
        continue;
      }
      const valuesForCondition = String(condition.operator).toLowerCase() === 'equals'
        ? [condition.value]
        : String(condition.operator).toLowerCase() === 'regex'
          ? regexLiteralValues(condition.pattern)
          : [];
      for (const value of pairLookupLiterals(valuesForCondition)) {
        const key = normalizeToken(value.id || value.label);
        if (key && !values.has(key)) {
          values.set(key, value);
        }
      }
    }
  }

  return [...values.values()];
}

function pairLookupLiterals(literals) {
  const textValues = literals.filter(item => !/^\d+$/.test(item));
  const idValues = literals.filter(item => /^\d+$/.test(item));
  if (textValues.length > 0 && idValues.length > 0) {
    return textValues.map((label, index) => ({ label, id: idValues[index] ?? '' }));
  }

  return literals.map(item => /^\d+$/.test(item) ? { label: item, id: item } : { label: item, id: '' });
}

function lookupFieldTokens(fieldKey, lookupFields = null) {
  const field = canonicalSourceField(fieldKey);
  if (lookupFields && !lookupFields.has(field)) {
    return [];
  }

  return [`field-lookup:${field}`, `lookup:${normalizeToken(field)}`];
}

function classFieldToken(className, fieldKey) {
  return `class-field:${normalizeToken(className)}:${canonicalSourceField(fieldKey)}`;
}

function classLookupValueToken(className, lookupName, value) {
  return `class-lookup-value:${normalizeToken(className)}:${canonicalSourceField(lookupName)}:${normalizeToken(value)}`;
}

function targetKey(field) {
  const value = String(field ?? '');
  if (value.startsWith('interfaces')) {
    return 'interfaces';
  }
  if (value.startsWith('templates')) {
    return 'templates';
  }
  if (value.startsWith('groups')) {
    return 'groups';
  }
  if (value.startsWith('tags')) {
    return 'tags';
  }
  return normalizeToken(value);
}

function monitoringFieldTokens(field) {
  const key = monitoringFieldKey(field);
  return uniqueTokens([
    `target:${targetKey(field)}`,
    key ? `target-field:${key}` : ''
  ]);
}

function monitoringFieldKey(field) {
  return String(field ?? '')
    .toLowerCase()
    .replace(/\[\]/g, '')
    .replace(/[^a-z0-9.]+/g, '.')
    .replace(/\.+/g, '.')
    .replace(/^\./, '')
    .replace(/\.$/, '');
}

function classMeta(catalog, className) {
  const item = findCatalogClass(catalog ?? {}, className);
  return item ? `${item.parent ?? 'Class'} / ${item.active === false ? 'inactive' : 'active'}` : 'configured';
}

function findCatalogAttribute(attributes, sourceName, fieldKey) {
  const wanted = [sourceName, fieldKey, canonicalSourceField(fieldKey)].map(normalizeToken);
  return attributes.find(attribute => wanted.includes(normalizeToken(attribute.name)) || wanted.includes(normalizeToken(attribute.alias)));
}

async function loadRuntimeSettings() {
  try {
    state.runtimeSettings = await api('/api/settings/runtime');
    fillRuntimeSettingsForm(state.runtimeSettings, { statusKey: 'settings.runtimeStatusLoaded' });
    renderEventTopics(state.runtimeSettings.eventBrowser?.topics ?? [], $('#eventsTopic').value);
    $('#eventsMaxMessages').value ||= String(defaultEventMaxMessages);
    return state.runtimeSettings;
  } catch (error) {
    setRuntimeSettingsStatus('settings.runtimeStatusLoadFailed', 'error', { message: error.message });
    toast(tf('settings.runtimeStatusLoadFailed', { message: error.message }));
    throw error;
  }
}

async function loadRuntimeSettingsFromButton() {
  if (state.runtimeSettingsDirty && !window.confirm(t('settings.runtimeDiscardConfirm'))) {
    setRuntimeSettingsStatus('settings.runtimeStatusDirty', 'warning');
    return null;
  }

  return loadRuntimeSettings();
}

async function loadRuntimeCapabilities() {
  if (!canUseRules()) {
    return state.runtimeSettings;
  }

  let capabilities;
  try {
    capabilities = await api('/api/settings/runtime-capabilities');
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
    capabilities = {
      zabbix: {
        allowDynamicTagsFromCmdbLeaf: false,
        allowDynamicHostGroupsFromCmdbLeaf: false
      }
    };
  }
  state.runtimeSettings = mergeRuntimeSettings(state.runtimeSettings, capabilities);
  return state.runtimeSettings;
}

function mergeRuntimeSettings(current = {}, update = {}) {
  return {
    ...(current ?? {}),
    ...(update ?? {}),
    zabbix: {
      ...(current?.zabbix ?? {}),
      ...(update?.zabbix ?? {})
    },
    cmdbuild: {
      ...(current?.cmdbuild ?? {}),
      ...(update?.cmdbuild ?? {})
    },
    auditStorage: {
      ...(current?.auditStorage ?? {}),
      ...(update?.auditStorage ?? {})
    },
    rules: {
      ...(current?.rules ?? {}),
      ...(update?.rules ?? {})
    },
    eventBrowser: {
      ...(current?.eventBrowser ?? {}),
      ...(update?.eventBrowser ?? {})
    }
  };
}

async function saveRuntimeSettings() {
  const previousDepth = clampNumber(state.runtimeSettings?.cmdbuild?.maxTraversalDepth, 2, 2, 5);
  const previousWebhookTargetUrl = normalizeWebhookTargetUrl(state.runtimeSettings?.cmdbuild?.webhookTargetUrl);
  try {
    const body = readRuntimeSettingsForm();
    const result = await api('/api/settings/runtime', {
      method: 'PUT',
      body
    });
    state.runtimeSettings = result;
    const nextDepth = clampNumber(result.cmdbuild?.maxTraversalDepth, 2, 2, 5);
    const nextWebhookTargetUrl = normalizeWebhookTargetUrl(result.cmdbuild?.webhookTargetUrl);
    const statusKey = nextDepth !== previousDepth
      ? 'settings.runtimeStatusSavedResyncRequired'
      : 'settings.runtimeStatusSaved';
    fillRuntimeSettingsForm(result, { statusKey, statusLevel: 'success' });
    renderEventTopics(result.eventBrowser?.topics ?? [], $('#eventsTopic').value);
    toast(nextDepth !== previousDepth ? t('toast.runtimeSavedResyncRequired') : t('toast.runtimeSaved'));
    if (nextWebhookTargetUrl !== previousWebhookTargetUrl) {
      clearCmdbuildWebhookPlan();
      if (nextWebhookTargetUrl && window.confirm(t('settings.webhookTargetRebuildConfirm'))) {
        showView('webhooks');
        await loadCmdbuildWebhooks();
        await analyzeCmdbuildWebhooks();
      } else if (nextWebhookTargetUrl) {
        toast(t('settings.webhookTargetRebuildSkipped'));
      }
    }
    return result;
  } catch (error) {
    setRuntimeSettingsStatus('settings.runtimeStatusSaveFailed', 'error', { message: error.message });
    toast(tf('settings.runtimeStatusSaveFailed', { message: error.message }));
    return null;
  }
}

async function loadAuthSettings() {
  const version = authCheckVersion;
  const result = await api('/api/settings/idp');
  if (version !== authCheckVersion) return;
  state.idp = result;
  state.auth = {
    ...(state.auth ?? {}),
    useIdp: Boolean(result.enabled),
    provider: normalizeIdpProvider(result.provider)
  };
  fillIdpForm(result);
  if (currentRole() === 'admin') {
    await loadUsers();
  }
  return result;
}

function fillRuntimeSettingsForm(settings, options = {}) {
  const form = $('#runtimeSettingsForm');
  const cmdbuild = settings.cmdbuild ?? {};
  const zabbix = settings.zabbix ?? {};
  const auditStorage = settings.auditStorage ?? {};
  const eventBrowser = settings.eventBrowser ?? {};

  if (form.elements.filePath) {
    form.elements.filePath.value = settings.filePath ?? '';
  }
  form.elements.usersFilePath.value = settings.usersFilePath ?? '';
  form.elements.cmdbuildBaseUrl.value = cmdbuild.baseUrl ?? '';
  form.elements.cmdbuildWebhookTargetUrl.value = cmdbuild.webhookTargetUrl ?? '';
  form.elements.cmdbuildMaxTraversalDepth.value = clampNumber(cmdbuild.maxTraversalDepth, 2, 2, 5);
  form.elements.cmdbuildCatalogSyncTimeoutSeconds.value = clampNumber(cmdbuild.catalogSyncTimeoutSeconds, 300, 60, 1800);
  form.elements.zabbixApiEndpoint.value = zabbix.apiEndpoint ?? '';
  form.elements.zabbixApiToken.value = zabbix.apiToken ?? '';
  form.elements.allowDynamicTagsFromCmdbLeaf.checked = Boolean(zabbix.allowDynamicTagsFromCmdbLeaf);
  form.elements.allowDynamicHostGroupsFromCmdbLeaf.checked = Boolean(zabbix.allowDynamicHostGroupsFromCmdbLeaf);
  form.elements.auditStorageProvider.value = normalizeAuditStorageProvider(auditStorage.provider);
  form.elements.auditStorageConnectionString.value = auditStorage.connectionString ?? '';
  form.elements.auditStorageSchema.value = auditStorage.schema ?? '';
  form.elements.auditStorageAutoMigrate.checked = Boolean(auditStorage.autoMigrate);
  form.elements.auditStorageCommandTimeoutSeconds.value = auditStorage.commandTimeoutSeconds ?? 30;
  updateAuditStorageUiState();
  updateIdpUiState();

  form.elements.eventsEnabled.checked = Boolean(eventBrowser.enabled);
  form.elements.eventsBootstrapServers.value = eventBrowser.bootstrapServers ?? '';
  form.elements.eventsClientId.value = eventBrowser.clientId ?? '';
  form.elements.eventsSecurityProtocol.value = eventBrowser.securityProtocol ?? 'Plaintext';
  form.elements.eventsSaslMechanism.value = eventBrowser.saslMechanism ?? '';
  form.elements.eventsUsername.value = eventBrowser.username ?? '';
  form.elements.eventsPassword.value = eventBrowser.password ?? '';
  form.elements.eventsSslRejectUnauthorized.checked = eventBrowser.sslRejectUnauthorized !== false;
  form.elements.eventsMaxMessages.value = eventBrowser.maxMessages ?? 50;
  form.elements.eventsReadTimeoutMs.value = eventBrowser.readTimeoutMs ?? 2500;
  form.elements.eventsTopics.value = JSON.stringify(eventBrowser.topics ?? [], null, 2);
  form.elements.eventsTopics.readOnly = Boolean(eventBrowser.topicsManagedByDeployment);
  form.elements.eventsTopics.title = eventBrowser.topicsManagedByDeployment
    ? 'Configured by deployment.'
    : '';
  resetRuntimeSettingsDirtyState(
    options.statusKey ?? 'settings.runtimeStatusLoaded',
    options.statusLevel ?? 'info'
  );
}

function handleRuntimeSettingsChange(event) {
  if (event.target.matches('[name="cmdbuildMaxTraversalDepth"]')) {
    toast(t('toast.maxTraversalDepthChanged'));
  }
  if (event.target.matches('[name="auditStorageProvider"]')) {
    updateAuditStorageUiState();
  }
  markRuntimeSettingsDirty();
}

function handleRuntimeSettingsInput() {
  markRuntimeSettingsDirty();
}

function updateAuditStorageUiState() {
  const form = $('#runtimeSettingsForm');
  if (!form) {
    return;
  }

  const provider = normalizeAuditStorageProvider(form.elements.auditStorageProvider?.value);
  const schemaInput = form.elements.auditStorageSchema;
  if (!schemaInput) {
    return;
  }

  const sqliteMode = provider === 'sqlite';
  if (sqliteMode) {
    schemaInput.value = '';
  }
  schemaInput.readOnly = sqliteMode;
  schemaInput.closest('label')?.classList.toggle('is-muted', sqliteMode);
}

function resetRuntimeSettingsDirtyState(statusKey, statusLevel = 'info') {
  state.runtimeSettingsSnapshot = runtimeSettingsFormSnapshot();
  state.runtimeSettingsDirty = false;
  setRuntimeSettingsStatus(statusKey, statusLevel);
}

function markRuntimeSettingsDirty() {
  const snapshot = runtimeSettingsFormSnapshot();
  state.runtimeSettingsDirty = Boolean(state.runtimeSettingsSnapshot) && snapshot !== state.runtimeSettingsSnapshot;
  setRuntimeSettingsStatus(
    state.runtimeSettingsDirty ? 'settings.runtimeStatusDirty' : 'settings.runtimeStatusLoaded',
    state.runtimeSettingsDirty ? 'warning' : 'info'
  );
}

function runtimeSettingsFormSnapshot() {
  try {
    return JSON.stringify(readRuntimeSettingsForm());
  } catch {
    return '';
  }
}

function setRuntimeSettingsStatus(key, level = 'info', params = {}) {
  state.runtimeSettingsStatus = key ? { key, level, params } : null;
  renderRuntimeSettingsStatus();
}

function renderRuntimeSettingsStatus() {
  const node = $('#runtimeSettingsStatus');
  if (!node) {
    return;
  }

  const status = state.runtimeSettingsStatus;
  node.textContent = status ? tf(status.key, status.params ?? {}) : '';
  node.classList.toggle('is-warning', status?.level === 'warning');
  node.classList.toggle('is-error', status?.level === 'error');
  node.classList.toggle('is-success', status?.level === 'success');
}

function updateGitRulesUiState() {
  const form = $('#gitSettingsForm');
  if (!form) {
    return;
  }

  const enabled = Boolean(form.elements.rulesReadFromGit?.checked);
  const rulesPath = form.elements.rulesFilePath?.value?.trim() || defaultConversionRulesFilePath;
  if (form.elements.rulesRepositoryUrl) {
    form.elements.rulesRepositoryUrl.readOnly = !enabled;
  }
  if (form.elements.rulesRepositoryPath) {
    form.elements.rulesRepositoryPath.readOnly = !enabled;
  }
  $$('.git-only-field').forEach(node => {
    node.classList.toggle('is-muted', !enabled);
  });
  const loadButton = $('#checkGitSettings');
  if (loadButton) {
    loadButton.dataset.i18n = enabled ? 'gitSettings.loadFromGit' : 'gitSettings.loadFromDisk';
    loadButton.textContent = t(loadButton.dataset.i18n);
  }
  const saveButton = $('#saveGitWorkingCopy');
  if (saveButton) {
    saveButton.classList.toggle('hidden', !enabled);
    saveButton.disabled = !enabled;
  }
  const note = $('#gitRulesReadModeNote');
  if (note) {
    note.textContent = tf(enabled ? 'settings.rulesReadModeGit' : 'settings.rulesReadModeDisk', { path: rulesPath });
  }
}

async function loadGitSettings() {
  const result = await api('/api/settings/git');
  state.gitSettings = result;
  fillGitSettingsForm(result, { statusKey: 'gitSettings.loaded', statusLevel: 'info' });
  return result;
}

function fillGitSettingsForm(settings = {}, options = {}) {
  const form = $('#gitSettingsForm');
  if (!form) {
    return;
  }

  const rules = settings.rules ?? {};
  if (form.elements.filePath) {
    form.elements.filePath.value = settings.filePath ?? '';
  }
  form.elements.rulesFilePath.value = rules.rulesFilePath || defaultConversionRulesFilePath;
  form.elements.rulesReadFromGit.checked = Boolean(rules.readFromGit);
  form.elements.rulesRepositoryPath.value = rules.repositoryPath ?? '';
  form.elements.rulesRepositoryUrl.value = rules.repositoryUrl ?? '';
  fillGitSettingsStatusFields(settings.status ?? {});
  updateGitRulesUiState();
  resetGitSettingsDirtyState(
    options.statusKey ?? 'gitSettings.loaded',
    options.statusLevel ?? 'info',
    options.statusParams ?? {}
  );
}

function fillGitSettingsStatusFields(status = {}) {
  const form = $('#gitSettingsForm');
  if (!form) {
    return;
  }

  form.elements.resolvedPath.value = status.resolvedPath ?? '';
  form.elements.readMode.value = status.readMode ?? '';
  form.elements.schemaVersion.value = status.schemaVersion ?? '';
  form.elements.rulesVersion.value = status.rulesVersion ?? '';
}

function handleGitSettingsChange(event) {
  if (event.target.matches('[name="rulesReadFromGit"], [name="rulesFilePath"], [name="rulesRepositoryPath"]')) {
    updateGitRulesUiState();
  }
  markGitSettingsDirty();
}

function handleGitSettingsInput(event) {
  if (event.target.matches('[name="rulesFilePath"], [name="rulesRepositoryPath"]')) {
    updateGitRulesUiState();
  }
  markGitSettingsDirty();
}

function resetGitSettingsDirtyState(statusKey, statusLevel = 'info', params = {}) {
  state.gitSettingsSnapshot = gitSettingsFormSnapshot();
  state.gitSettingsDirty = false;
  setGitSettingsStatus(statusKey, statusLevel, params);
}

function markGitSettingsDirty() {
  const snapshot = gitSettingsFormSnapshot();
  state.gitSettingsDirty = Boolean(state.gitSettingsSnapshot) && snapshot !== state.gitSettingsSnapshot;
  setGitSettingsStatus(
    state.gitSettingsDirty ? 'gitSettings.dirty' : 'gitSettings.loaded',
    state.gitSettingsDirty ? 'warning' : 'info'
  );
}

function gitSettingsFormSnapshot() {
  try {
    return JSON.stringify(readGitSettingsForm());
  } catch {
    return '';
  }
}

function setGitSettingsStatus(key, level = 'info', params = {}) {
  state.gitSettingsStatus = key ? { key, level, params } : null;
  renderGitSettingsStatus();
}

function renderGitSettingsStatus() {
  const node = $('#gitSettingsStatus');
  if (!node) {
    return;
  }

  const status = state.gitSettingsStatus;
  node.textContent = status ? tf(status.key, status.params ?? {}) : '';
  node.classList.toggle('is-warning', status?.level === 'warning');
  node.classList.toggle('is-error', status?.level === 'error');
  node.classList.toggle('is-success', status?.level === 'success');
}

function readGitSettingsForm() {
  const formNode = $('#gitSettingsForm');
  const form = new FormData(formNode);
  const elements = formNode.elements;
  return {
    rules: {
      rulesFilePath: String(form.get('rulesFilePath') || '').trim() || defaultConversionRulesFilePath,
      readFromGit: Boolean(elements.rulesReadFromGit?.checked),
      repositoryPath: String(form.get('rulesRepositoryPath') || '').trim(),
      repositoryUrl: form.get('rulesRepositoryUrl')
    }
  };
}

async function checkGitSettingsFromButton() {
  try {
    const result = await api('/api/settings/git/load', {
      method: 'POST',
      body: readGitSettingsForm()
    });
    fillGitSettingsStatusFields(result);
    if (result.content && !state.mappingLoaded) {
      state.currentRules = {
        ...(state.currentRules ?? {}),
        content: result.content,
        path: result.resolvedPath,
        source: result.readMode
      };
    }

    const key = result.ok ? 'gitSettings.checkOk' : 'gitSettings.checkFailed';
    const level = result.ok ? 'success' : 'warning';
    setGitSettingsStatus(key, level, { message: result.message ?? '' });
    setSessionIndicator(
      'gitRules',
      result.ok ? 'read' : 'error',
      result.ok
        ? (result.readMode === 'git' ? 'sessionTraffic.readGit' : 'sessionTraffic.readDisk')
        : 'sessionTraffic.error',
      result.rulesVersion || result.resolvedPath || result.message || ''
    );
    toast(tf(key, { message: result.message ?? '' }));
    return result;
  } catch (error) {
    setSessionIndicator('gitRules', 'error', 'sessionTraffic.error', error.message ?? String(error));
    throw error;
  }
}

async function saveGitWorkingCopy() {
  try {
    const rules = rulesWithNextRulesVersionForSave(await currentRulesContentForGitExport());
    const webhooks = await buildWebhookArtifactForGitExport(rules);
    const result = await api('/api/settings/git/export', {
      method: 'POST',
      body: {
        ...readGitSettingsForm(),
        content: rules,
        webhooks
      }
    });
    fillGitSettingsStatusFields(result);
    const rulesPath = result.written?.rulesPath ?? result.resolvedPath ?? '';
    const webhooksPath = result.written?.webhooksPath ?? '';
    setGitSettingsStatus('gitSettings.exported', 'success', { rulesPath, webhooksPath });
    setSessionIndicator('gitRules', 'saved', 'sessionTraffic.savedGit', rules.rulesVersion ?? rulesPath);
    toast(tf('gitSettings.exported', { rulesPath, webhooksPath }));
    return result;
  } catch (error) {
    setSessionIndicator('gitRules', 'error', 'sessionTraffic.error', error.message ?? String(error));
    throw error;
  }
}

async function saveGitSettings() {
  const result = await api('/api/settings/git', {
    method: 'PUT',
    body: readGitSettingsForm()
  });
  state.gitSettings = result;
  fillGitSettingsForm(result, { statusKey: 'gitSettings.saved', statusLevel: 'success' });
  toast(t('gitSettings.saved'));
  return result;
}

async function currentRulesContentForGitExport() {
  if (!state.currentRules?.content) {
    await loadRules();
  }

  const rules = state.mappingLoaded
    ? currentMappingRules()
    : state.currentRules?.content;
  if (!rules) {
    throw new Error('Rules JSON is not loaded');
  }

  return cloneJson(rules);
}

async function buildWebhookArtifactForGitExport(rules) {
  await loadRuntimeCapabilities();
  if (!state.webhooksCmdbuildCatalog) {
    state.webhooksCmdbuildCatalog = await api('/api/cmdbuild/catalog');
    setSessionIndicator('cmdbuildCatalog', 'loaded', 'sessionTraffic.loaded');
  }
  if (!state.webhooksLoaded) await readCmdbuildWebhookSnapshot();

  const desired = buildDesiredCmdbuildWebhooks(
    rules,
    state.webhooksCmdbuildCatalog ?? {},
    state.webhooksSnapshot
  );
  const operations = buildCmdbuildWebhookOperations(
    rules,
    state.webhooksCmdbuildCatalog ?? {},
    state.webhooksSnapshot
  ).map(operation => ({
    action: operation.action,
    selected: operation.selected,
    code: operation.code,
    target: operation.target,
    event: operation.event,
    eventType: operation.eventType,
    reasonKey: operation.reasonKey,
    diff: operation.diff ?? []
  }));

  return redactWebhookSecrets({
    generatedAt: new Date().toISOString(),
    note: 'Generated from current conversion rules for storage next to the rules file. Tokens are redacted; commit/push are not performed by monitoring-ui-api.',
    managedPrefix: managedWebhookPrefix,
    rules: {
      name: rules.name ?? '',
      schemaVersion: rules.schemaVersion ?? '',
      rulesVersion: rules.rulesVersion ?? ''
    },
    desired,
    operations
  });
}

function redactWebhookSecrets(value) {
  if (Array.isArray(value)) {
    return value.map(redactWebhookSecrets);
  }
  if (!value || typeof value !== 'object') {
    return redactSecretString(value);
  }

  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [
    key,
    isWebhookSecretKey(key) ? 'XXXXX' : redactWebhookSecrets(nested)
  ]));
}

function redactSecretString(value) {
  if (typeof value !== 'string') {
    return value;
  }

  return value.replace(/Bearer\s+[-._~+/=A-Za-z0-9]+/gi, 'Bearer XXXXX');
}

function isWebhookSecretKey(key) {
  const normalized = normalizeToken(key);
  return normalized.includes('authorization')
    || normalized.includes('token')
    || normalized.includes('password')
    || normalized.includes('secret')
    || normalized.includes('apikey');
}

function readRuntimeSettingsForm() {
  const formNode = $('#runtimeSettingsForm');
  const form = new FormData(formNode);
  const elements = formNode.elements;
  const checked = name => Boolean(elements[name]?.checked);
  const cmdbuildBaseUrl = form.get('cmdbuildBaseUrl');
  const zabbixApiEndpoint = form.get('zabbixApiEndpoint');
  const auditStorageProvider = normalizeAuditStorageProvider(form.get('auditStorageProvider'));
  return {
    cmdbuild: {
      baseUrl: cmdbuildBaseUrl,
      webhookTargetUrl: form.get('cmdbuildWebhookTargetUrl'),
      maxTraversalDepth: Number(form.get('cmdbuildMaxTraversalDepth') || 2),
      catalogSyncTimeoutSeconds: Number(form.get('cmdbuildCatalogSyncTimeoutSeconds') || 300)
    },
    zabbix: {
      apiEndpoint: zabbixApiEndpoint,
      apiToken: form.get('zabbixApiToken'),
      allowDynamicTagsFromCmdbLeaf: checked('allowDynamicTagsFromCmdbLeaf'),
      allowDynamicHostGroupsFromCmdbLeaf: checked('allowDynamicHostGroupsFromCmdbLeaf')
    },
    auditStorage: {
      provider: auditStorageProvider,
      connectionString: form.get('auditStorageConnectionString'),
      schema: auditStorageProvider === 'sqlite' ? '' : form.get('auditStorageSchema'),
      autoMigrate: checked('auditStorageAutoMigrate'),
      commandTimeoutSeconds: Number(form.get('auditStorageCommandTimeoutSeconds') || 30)
    },
    eventBrowser: {
      enabled: checked('eventsEnabled'),
      bootstrapServers: form.get('eventsBootstrapServers'),
      clientId: form.get('eventsClientId'),
      securityProtocol: form.get('eventsSecurityProtocol'),
      saslMechanism: form.get('eventsSaslMechanism'),
      username: form.get('eventsUsername'),
      password: form.get('eventsPassword'),
      sslRejectUnauthorized: checked('eventsSslRejectUnauthorized'),
      maxMessages: Number(form.get('eventsMaxMessages')),
      readTimeoutMs: Number(form.get('eventsReadTimeoutMs')),
      topics: JSON.parse(form.get('eventsTopics') || '[]')
    }
  };
}

function idpDraft() {
  const elements = $('#idpForm').elements;
  const value = name => elements[name]?.value ?? '';
  const checked = name => Boolean(elements[name]?.checked);
  const authMode = value('authMode') || currentAuthMode();
  const provider = authMode === 'msad'
    ? 'ldap'
    : authMode === 'idp'
      ? normalizeIdpProvider(value('provider'))
      : normalizeIdpProvider(state.idp?.provider ?? value('provider') ?? 'saml2');
  const draft = {
    enabled: authMode !== 'local',
    provider: provider === 'ldap' && authMode === 'idp' ? 'saml2' : provider,
    metadataUrl: value('metadataUrl'),
    entityId: value('entityId'),
    ssoUrl: value('ssoUrl'),
    sloUrl: value('sloUrl'),
    spEntityId: value('spEntityId'),
    acsUrl: value('acsUrl'),
    sloCallbackUrl: value('sloCallbackUrl'),
    nameIdFormat: value('nameIdFormat'),
    authnRequestBinding: value('authnRequestBinding'),
    requireSignedResponses: checked('requireSignedResponses'),
    requireSignedAssertions: checked('requireSignedAssertions'),
    idpX509Certificate: value('idpX509Certificate'),
    spCertificate: value('spCertificate'),
    spPrivateKey: value('spPrivateKey'),
    attributeMapping: { Groups: value('samlGroupsAttribute').trim() },
    roleMapping: {
      admin: value('roleAdminGroups').split(/\r?\n/),
      editor: value('roleEditorGroups').split(/\r?\n/),
      viewer: value('roleViewerGroups').split(/\r?\n/)
    },
    oauth2: {
      authorizationUrl: value('oauth2AuthorizationUrl'),
      tokenUrl: value('oauth2TokenUrl'),
      userInfoUrl: value('oauth2UserInfoUrl'),
      groupsSource: value('oauth2GroupsSource'),
      issuer: value('oauth2Issuer').trim(),
      jwksUrl: value('oauth2JwksUrl').trim(),
      clientId: value('oauth2ClientId'),
      clientSecret: value('oauth2ClientSecret'),
      redirectUri: value('oauth2RedirectUri'),
      scopes: value('oauth2Scopes'),
      loginClaim: value('oauth2LoginClaim'),
      emailClaim: value('oauth2EmailClaim'),
      displayNameClaim: value('oauth2DisplayNameClaim'),
      groupsClaim: value('oauth2GroupsClaim')
    },
    ldap: {
      protocol: value('ldapProtocol'),
      host: value('ldapHost'),
      port: Number(value('ldapPort')),
      baseDn: value('ldapBaseDn'),
      bindDn: value('ldapBindDn'),
      bindPassword: value('ldapBindPassword'),
      userDnTemplate: value('ldapUserDnTemplate'),
      userSearchBase: value('ldapUserSearchBase'),
      userFilter: value('ldapUserFilter'),
      groupSearchBase: value('ldapGroupSearchBase'),
      groupFilter: value('ldapGroupFilter'),
      groupNameAttribute: value('ldapGroupNameAttribute'),
      loginAttribute: value('ldapLoginAttribute'),
      emailAttribute: value('ldapEmailAttribute'),
      displayNameAttribute: value('ldapDisplayNameAttribute'),
      groupsAttribute: value('ldapGroupsAttribute'),
      tlsRejectUnauthorized: checked('ldapTlsRejectUnauthorized')
    }
  };
  const { enabled, roleMapping, oauth2, ldap, ...saml } = draft;
  if (!enabled) return { enabled, provider };
  const active = provider === 'oauth2' ? { oauth2 } : provider === 'ldap' ? { ldap } : saml;
  return { enabled, provider, roleMapping, ...active };
}


function unsavedSections() {
  const sections = [];
  if (mappingDraftDiffersFromActiveRules()) {
    const draft = state.mappingDraftRules;
    const active = state.currentRules.content;
    const keys = new Set([...Object.keys(active), ...Object.keys(draft)]);
    const views = new Set();
    for (const key of keys) {
      if (jsonEqual(active[key], draft[key])) continue;
      if (key === 'hostProfiles') views.add('nav.profiles');
      else if (key === 'eventRoutingRules' || key === 'hostLifecycle') views.add('nav.eventRoutes');
      else if (['renameExistingHosts', 'selectionStrategies'].includes(key)) views.add('nav.general');
      else views.add('nav.mapping');
    }
    sections.push(...[...views].map(key => t(key)));
    if (!views.size) sections.push(t('nav.mapping'));
  }
  if (state.runtimeSettingsDirty) sections.push(t('nav.runtimeSettings'));
  if (state.gitSettingsDirty) sections.push(t('nav.gitSettings'));
  if (dependencies.dirty()) sections.push(t('dep.recalculation'));
  return sections;
}

function updateAuthSaveGate() {
  const dirty = unsavedSections();
  const warning = $('#authUnsavedSections');
  warning.textContent = dirty.length ? tf('settings.unsavedSections', { sections: dirty.join(', ') }) : '';
  warning.hidden = !dirty.length;
  $('#saveIdp').disabled = !verifiedCheckId || dirty.length > 0;
  return !$('#saveIdp').disabled;
}

function resetAuthCheck() {
  authCheckVersion++;
  verifiedCheckId = '';
  clearTimeout(authCheckExpiry);
  updateAuthSaveGate();
  $('#authCheckResult').textContent = t('settings.checkRequired');
}

async function testIdp() {
  resetAuthCheck();
  const version = authCheckVersion;
  const settings = idpDraft();
  const redirect = settings.enabled && settings.provider !== 'ldap';
  const popup = redirect && window.open('about:blank', '_blank');
  if (redirect && !popup) throw new Error(t('settings.noWindow'));
  if (popup) popup.opener = null;
  const form = $('#idpForm').elements;
  const body = { settings };
  if (!redirect) {
    body.username = form.checkLogin.value;
    body.password = form.checkPassword.value;
    form.checkPassword.value = '';
  }
  try {
    const started = await api('/api/settings/idp/test', { method: 'POST', body });
    if (version !== authCheckVersion) return { cancelled: true };
    let result = started;
    if (started.pending) {
      popup.location.replace(started.redirectUrl);
      while (result.pending && version === authCheckVersion) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        if (version !== authCheckVersion) return { cancelled: true };
        result = await api('/api/settings/idp/test?id=' + encodeURIComponent(started.checkId));
        if (result.pending && popup.closed) throw new Error(t('settings.checkFailed'));
      }
    }
    if (version !== authCheckVersion) return { cancelled: true };
    if (result.error) throw new Error(t('settings.checkFailed'));
    const admin = result.roles.includes('admin');
    $('#authCheckResult').textContent = tf('settings.checkResult', {
      source: result.source, login: result.login, groups: result.groups.join('; ') || '-',
      roles: result.roles.join(', ') || '-'
    }) + (admin ? '' : ' ' + t('settings.noAdmin'));
    verifiedCheckId = admin ? started.checkId : '';
    updateAuthSaveGate();
    authCheckExpiry = setTimeout(resetAuthCheck, result.expiresInSeconds * 1000);
  } finally {
    if (popup && !popup.closed) popup.close();
  }
}

async function saveIdp() {
  if (!updateAuthSaveGate()) return { cancelled: true };
  $('#saveIdp').disabled = true;
  try {
    const result = await api('/api/settings/idp', {
      method: 'PUT', body: { ...idpDraft(), checkId: verifiedCheckId }
    });
    authDraftDirty = false;
    if (result.signInRequired) {
      resetAuthCheck();
      window.location.reload();
    }
    return result;
  } catch (error) {
    if (error.status === 409 || error.status === 403) resetAuthCheck();
    throw error;
  }
}

function fillIdpForm(idp) {
  const form = $('#idpForm');
  authDraftDirty = false;
  const provider = normalizeIdpProvider(idp.provider ?? 'saml2');
  form.elements.authMode.value = !idp.enabled ? 'local' : provider === 'ldap' ? 'msad' : 'idp';
  form.elements.provider.value = provider === 'ldap' ? 'saml2' : provider;
  for (const field of ['metadataUrl', 'entityId', 'ssoUrl', 'sloUrl', 'spEntityId', 'acsUrl', 'sloCallbackUrl', 'nameIdFormat', 'authnRequestBinding']) {
    form.elements[field].value = idp[field] ?? '';
  }
  form.elements.requireSignedResponses.checked = Boolean(idp.requireSignedResponses);
  form.elements.requireSignedAssertions.checked = Boolean(idp.requireSignedAssertions);
  resetAuthCheck();
  for (const key of ['idpX509Certificate', 'spCertificate', 'spPrivateKey', 'checkLogin', 'checkPassword']) {
    form.elements[key].value = '';
  }
  form.elements.samlGroupsAttribute.value = idp.attributeMapping?.Groups ?? 'groups';
  const mapping = idp.roleMapping ?? {};
  form.elements.roleAdminGroups.value = normalizeGroupInput(mapping.admin ?? mapping.Admin);
  form.elements.roleEditorGroups.value = normalizeGroupInput(mapping.editor ?? mapping.Editor);
  form.elements.roleViewerGroups.value = normalizeGroupInput(mapping.viewer ?? mapping.Viewer);
  const oauth2 = idp.oauth2 ?? {};
  for (const [elementName, value] of Object.entries({
    oauth2AuthorizationUrl: oauth2.authorizationUrl,
    oauth2TokenUrl: oauth2.tokenUrl,
    oauth2UserInfoUrl: oauth2.userInfoUrl,
    oauth2GroupsSource: oauth2.groupsSource ?? 'userInfo',
    oauth2Issuer: oauth2.issuer,
    oauth2JwksUrl: oauth2.jwksUrl,
    oauth2ClientId: oauth2.clientId,
    oauth2ClientSecret: '',
    oauth2RedirectUri: oauth2.redirectUri,
    oauth2Scopes: oauth2.scopes,
    oauth2LoginClaim: oauth2.loginClaim,
    oauth2EmailClaim: oauth2.emailClaim,
    oauth2DisplayNameClaim: oauth2.displayNameClaim,
    oauth2GroupsClaim: oauth2.groupsClaim
  })) {
    form.elements[elementName].value = value ?? '';
  }
  const ldap = idp.ldap ?? {};
  for (const [elementName, value] of Object.entries({
    ldapProtocol: ldap.protocol,
    ldapHost: ldap.host,
    ldapPort: ldap.port,
    ldapBaseDn: ldap.baseDn,
    ldapBindDn: ldap.bindDn,
    ldapBindPassword: '',
    ldapUserDnTemplate: ldap.userDnTemplate,
    ldapUserSearchBase: ldap.userSearchBase,
    ldapUserFilter: ldap.userFilter,
    ldapGroupSearchBase: ldap.groupSearchBase,
    ldapGroupFilter: ldap.groupFilter,
    ldapGroupNameAttribute: ldap.groupNameAttribute,
    ldapLoginAttribute: ldap.loginAttribute,
    ldapEmailAttribute: ldap.emailAttribute,
    ldapDisplayNameAttribute: ldap.displayNameAttribute,
    ldapGroupsAttribute: ldap.groupsAttribute
  })) {
    form.elements[elementName].value = value ?? '';
  }
  form.elements.ldapTlsRejectUnauthorized.checked = ldap.tlsRejectUnauthorized !== false;
  updateIdpUiState();
}

function normalizeGroupInput(value) {
  return Array.isArray(value) ? value.join('\n') : (value ?? '');
}

function updateIdpUiState() {
  const idpForm = $('#idpForm');
  const authMode = idpForm?.elements.authMode?.value ?? currentAuthMode();
  const rawProvider = idpForm?.elements.provider?.value ?? currentIdpProvider();
  const provider = authMode === 'msad' ? 'ldap' : normalizeIdpProvider(rawProvider) === 'ldap' ? 'saml2' : normalizeIdpProvider(rawProvider);
  const enabled = authMode !== 'local';
  const fields = idpForm.elements;
  $('#idpProviderRow').classList.toggle('hidden', authMode !== 'idp');
  fields.provider.disabled = authMode !== 'idp';
  for (const [method, id] of Object.entries({ saml2: 'samlSettingsBlock', oauth2: 'oauth2SettingsBlock', ldap: 'ldapSettingsBlock' })) {
    const block = document.getElementById(id);
    const visible = enabled && provider === method;
    block.disabled = !visible;
    block.hidden = !visible;
    block.classList.toggle('hidden', !visible);
    block.classList.toggle('is-active-provider', visible);
  }
  const userInfo = fields.oauth2GroupsSource.value === 'userInfo';
  fields.oauth2UserInfoUrl.closest('label').classList.toggle('hidden', !userInfo);
  fields.oauth2UserInfoUrl.disabled = !userInfo;
  $('#roleMappingBlock').classList.toggle('hidden', !enabled);
  const verify = enabled || Boolean(state.idp?.enabled);
  $('#authCheckCredentials').classList.toggle('hidden', !verify || authMode === 'idp');
  $('#authCheckResult').classList.toggle('hidden', !verify);
  $('#testIdp').classList.toggle('hidden', !verify);
  $('#saveIdp').classList.toggle('hidden', !verify);
  updateAuthSaveGate();

  const userAdmin = $('#userAdminForm');
  if (userAdmin) {
    const localUsersActive = userAdmin.elements.localUsersActive;
    if (localUsersActive) {
      localUsersActive.checked = authMode === 'local';
    }
    userAdmin.classList.toggle('is-disabled', authMode !== 'local');
    [...userAdmin.elements].forEach(element => {
      element.disabled = element.name === 'localUsersActive' || authMode !== 'local';
    });
  }
}

function openPasswordDialog() {
  $('#passwordError').textContent = '';
  $('#passwordForm').reset();
  $('#passwordDialog').classList.remove('hidden');
  $('#passwordForm').elements.currentPassword.focus();
}

function closePasswordDialog() {
  if (state.user?.passwordChangeRequired) {
    return;
  }

  $('#passwordDialog').classList.add('hidden');
}

async function changeOwnPassword(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const newPassword = String(form.get('newPassword') ?? '');
  if (newPassword !== String(form.get('confirmPassword') ?? '')) {
    $('#passwordError').textContent = state.language === 'ru' ? 'Новые пароли не совпадают.' : 'New passwords do not match.';
    return;
  }

  try {
    const result = await api('/api/auth/change-password', {
      method: 'POST',
      body: {
        currentPassword: form.get('currentPassword'),
        newPassword
      }
    });
    state.user = result.user;
    closePasswordDialog();
    updateSessionSummary();
    toast(state.language === 'ru' ? 'Пароль обновлен' : 'Password updated');
  } catch (error) {
    $('#passwordError').textContent = error.message;
  }
}

async function loadUsers() {
  if (currentRole() !== 'admin') {
    return null;
  }

  const result = await api('/api/users');
  state.users = result.users ?? [];
  renderUsers(state.users);
  return result;
}

function renderUsers(users) {
  const form = $('#userAdminForm');
  const select = form.elements.username;
  const current = select.value;
  clear(select);
  for (const user of users) {
    const option = document.createElement('option');
    option.value = user.username;
    option.textContent = `${user.username} | ${user.roleLabel}`;
    option.selected = user.username === current;
    select.append(option);
  }

  renderRows($('#usersTable'), users, user => [
    user.displayName ? `${user.username} (${user.displayName})` : user.username,
    user.roleLabel,
    user.mustChangePassword ? (state.language === 'ru' ? 'требуется' : 'required') : ''
  ]);
}

async function resetUserPassword() {
  const form = new FormData($('#userAdminForm'));
  const newPassword = String(form.get('newPassword') ?? '');
  if (!newPassword) {
    toast(state.language === 'ru' ? 'Введите новый пароль' : 'Enter a new password');
    return false;
  }

  const result = await api('/api/users/reset-password', {
    method: 'POST',
    body: {
      username: form.get('username'),
      newPassword,
      mustChangePassword: form.get('mustChangePassword') === 'on'
    }
  });
  state.users = result.users ?? [];
  renderUsers(state.users);
  $('#userAdminForm').elements.newPassword.value = '';
  toast(state.language === 'ru' ? 'Пароль сброшен' : 'Password reset');
  return result;
}

function promptSessionCredentials(details) {
  if (state.credentialPrompt) {
    state.credentialPrompt.reject(new Error('credentials_prompt_replaced'));
  }

  const dialog = $('#credentialsDialog');
  const form = $('#credentialsForm');
  form.reset();
  form.elements.service.value = details.service ?? '';
  $('#credentialsBaseUrl').textContent = details.baseUrl ?? state.user?.cmdbuild?.baseUrl ?? '';
  $('#credentialsApiEndpoint').textContent = details.apiEndpoint ?? state.user?.zabbix?.apiEndpoint ?? '';
  $('#credentialsBaseUrlRow').classList.toggle('hidden', details.service !== 'cmdbuild');
  $('#credentialsApiEndpointRow').classList.toggle('hidden', details.service !== 'zabbix');
  $('#credentialsDialogTitle').textContent = details.service === 'zabbix'
    ? (state.language === 'ru' ? 'Нужны учетные данные Zabbix' : 'Zabbix credentials required')
    : (state.language === 'ru' ? 'Нужны учетные данные CMDBuild' : 'CMDBuild credentials required');
  const idpHint = details.service === 'zabbix'
    ? {
        ru: 'Внешняя авторизация UI не используется для backend-доступа к Zabbix. Нужен Zabbix API key или временные учетные данные.',
        en: 'External UI authentication is not used for backend access to Zabbix. A Zabbix API key or temporary credentials are required.'
      }
    : {
        ru: 'Внешняя авторизация UI не используется для backend-доступа к CMDBuild. Нужны временные учетные данные CMDBuild.',
        en: 'External UI authentication is not used for backend access to CMDBuild. Temporary CMDBuild credentials are required.'
      };
  $('#credentialsError').textContent = currentAuthMode() !== 'local'
    ? idpHint[state.language]
    : '';
  dialog.classList.remove('hidden');
  form.elements.username.focus();

  return new Promise((resolve, reject) => {
    state.credentialPrompt = { resolve, reject };
  });
}

function cancelCredentialPrompt() {
  $('#credentialsDialog').classList.add('hidden');
  if (state.credentialPrompt) {
    state.credentialPrompt.reject(new Error(state.language === 'ru' ? 'Ввод учетных данных отменен.' : 'Credential entry was cancelled.'));
    state.credentialPrompt = null;
  }
}

async function submitSessionCredentials(event) {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    const result = await api('/api/auth/session-credentials', {
      method: 'POST',
      body: {
        service: form.get('service'),
        username: form.get('username'),
        password: form.get('password')
      },
      retryCredentials: false
    });
    state.user = result.user;
    $('#credentialsDialog').classList.add('hidden');
    updateSessionSummary();
    state.credentialPrompt?.resolve();
    state.credentialPrompt = null;
  } catch (error) {
    $('#credentialsError').textContent = error.message;
  }
}

function bindHelp() {
  document.addEventListener('mouseover', event => {
    const target = event.target.closest('[data-help]');
    if (!target || target.closest('#helpPopover')) {
      return;
    }
    scheduleHelp(target);
  });

  document.addEventListener('mouseout', event => {
    const target = event.target.closest('[data-help]');
    if (!target || target.contains(event.relatedTarget)) {
      return;
    }
    cancelScheduledHelp();
    hideHelp();
  });

  document.addEventListener('focusin', event => {
    const target = event.target.closest('[data-help]');
    if (target && !target.closest('#helpPopover') && target.matches(':focus-visible')) {
      scheduleHelp(target);
    }
  });

  document.addEventListener('focusout', event => {
    if (event.target.closest('[data-help]')) {
      cancelScheduledHelp();
      hideHelp();
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      hideHelp();
    }
  });
}

function applyHelpText() {
  const selectorHelp = {
    '.brand': 'tooltip.brand',
    '#sessionSummary': 'tooltip.sessionSummary',
    '#idpLoginButton': 'tooltip.idpLoginButton',
    '#changePasswordOpen': 'tooltip.changePasswordOpen',
    '#logoutButton': 'tooltip.logoutButton',
    '#refreshDashboard': 'tooltip.refreshDashboard',
    '#eventsMaxMessages': 'tooltip.eventsMaxMessages',
    '#refreshEvents': 'tooltip.refreshEvents',
    '#loadMapping': 'tooltip.loadMapping',
    '#mappingMode': 'tooltip.mappingMode',
    '#mappingEditAction': 'tooltip.mappingEditAction',
    '#mappingUndo': 'tooltip.mappingUndo',
    '#mappingRedo': 'tooltip.mappingRedo',
    '#mappingSaveAs': 'tooltip.mappingSaveAs',
    '#mappingPublish': 'tooltip.mappingPublish',
    '#mappingRetryReload': 'tooltip.mappingRetryReload',
    '#mappingResetForm': 'tooltip.mappingResetForm',
    '#mappingAddRule': 'tooltip.mappingAddRule',
    '#mappingEditStringTemplate': 'tooltip.mappingEditStringTemplate',
    '#mappingStringSourceField': 'tooltip.mappingStringSourceField',
    '#mappingStringRegexField': 'tooltip.mappingStringRegexField',
    '#mappingStringRegexPattern': 'tooltip.mappingStringRegexPattern',
    '#mappingStringRegexReplacement': 'tooltip.mappingStringRegexReplacement',
    '#mappingInsertStringField': 'tooltip.mappingInsertStringField',
    '#mappingInsertRegex': 'tooltip.mappingInsertRegex',
    '#mappingRunValidation': 'tooltip.mappingRunValidation',
    '#mappingProfileClass': 'tooltip.mappingProfileClass',
    '#mappingProfileKind': 'tooltip.mappingProfileKind',
    '#mappingProfileName': 'tooltip.mappingProfileName',
    '#mappingProfileField': 'tooltip.mappingProfileField',
    '#mappingProfileRecognizedOnly': 'tooltip.mappingProfileRecognizedOnly',
    '#mappingProfileMode': 'tooltip.mappingProfileMode',
    '#mappingProfileInterfaceProfile': 'tooltip.mappingProfileInterfaceProfile',
    '#mappingProfileCreate': 'tooltip.mappingProfileCreate',
    '#mappingProfileSave': 'tooltip.mappingProfileSave',
    '#mappingProfileDelete': 'tooltip.mappingProfileDelete',
    '#mappingProfileReset': 'tooltip.mappingProfileReset',
    '#mappingDeleteView': 'tooltip.mappingDeleteView',
    '#mappingDeleteSelectAll': 'tooltip.mappingDeleteSelectAll',
    '#mappingDeleteClear': 'tooltip.mappingDeleteClear',
    '#mappingDeleteSelected': 'tooltip.mappingDeleteSelected',
    '#webhooksUndo': 'tooltip.webhooksUndo',
    '#webhooksRedo': 'tooltip.webhooksRedo',
    '#webhooksAnalyze': 'tooltip.webhooksAnalyze',
    '#webhooksLoadCmdb': 'tooltip.webhooksLoadCmdb',
    '#webhooksSyncAuthorization': 'tooltip.webhooksSyncAuthorization',
    '#webhooksSaveAs': 'tooltip.webhooksSaveAs',
    '#webhooksDeleteSelected': 'tooltip.webhooksDeleteSelected',
    '#webhooksApplyCmdb': 'tooltip.webhooksApplyCmdb',
    '#webhooksSelectAll': 'tooltip.webhooksSelectAll',
    '#webhooksClear': 'tooltip.webhooksClear',
    '#auditAnalyzeModel': 'tooltip.auditAnalyzeModel',
    '#auditApplyModel': 'tooltip.auditApplyModel',
    '#auditBindingParentClass': 'tooltip.auditBindingParentClass',
    '#auditRunQuick': 'tooltip.auditRunQuick',
    '#auditRunQuickNext': 'tooltip.auditRunQuickNext',
    '#auditQuickClass': 'tooltip.auditQuickClass',
    '#auditQuickMaxCards': 'tooltip.auditQuickMaxCards',
    '#auditQuickOffset': 'tooltip.auditQuickOffset',
    '#syncCmdbuild': 'tooltip.syncCmdbuild',
    '#loadCmdbuild': 'tooltip.loadCmdbuild',
    '#loadRuntimeSettings': 'tooltip.loadRuntimeSettings',
    '#checkGitSettings': 'tooltip.checkGitSettings',
    '#saveGitWorkingCopy': 'tooltip.saveGitWorkingCopy',
    '#saveGitSettings': 'tooltip.saveGitSettings',
    '#loadAuthSettings': 'tooltip.loadAuthSettings',
    '#saveRuntimeSettings': 'tooltip.saveRuntimeSettings',
    '[name="rulesFilePath"]': 'tooltip.rulesFilePath',
    '[name="rulesReadFromGit"]': 'tooltip.rulesReadFromGit',
    '[name="rulesRepositoryPath"]': 'tooltip.rulesRepositoryPath',
    '[name="rulesRepositoryUrl"]': 'tooltip.rulesRepositoryUrl',
    '#saveIdp': 'tooltip.saveIdp',
    '#loadUsers': 'tooltip.loadUsers',
    '#resetUserPassword': 'tooltip.resetUserPassword',
    '#helpPopoverClose': 'tooltip.helpPopoverClose'
  };
  for (const [selector, key] of Object.entries(selectorHelp)) {
    $$(selector).forEach(node => setHelpKey(node, key));
  }

  $$('label').forEach(label => {
    const labelText = label.querySelector('span')?.textContent?.trim();
    const control = label.querySelector('input, select, textarea');
    if (control?.tagName === 'SELECT') {
      return;
    }
    if (labelText && control && !control.dataset.helpKey) {
      setHelp(control, tf('tooltip.field', { label: labelText }));
    }
  });

  $$('table th').forEach(header => {
    const text = header.textContent.trim();
    if (text) {
      setHelp(header, tf('tooltip.tableColumn', { label: text }));
    }
  });

}

function setHelpKey(node, key) {
  if (!node || !key) {
    return node;
  }
  node.dataset.helpKey = key;
  return setHelp(node, t(key));
}

function setHelp(node, text) {
  if (!node || !text) {
    return node;
  }
  node.dataset.help = text;
  node.removeAttribute('title');
  if (!isNaturallyInteractive(node) && node.tabIndex < 0) {
    node.tabIndex = 0;
  }
  return node;
}

function scheduleHelp(target) {
  const popover = $('#helpPopover');
  if (pendingHelpTarget === target && (helpShowTimer || !popover.classList.contains('hidden'))) {
    return;
  }

  cancelScheduledHelp();
  pendingHelpTarget = target;
  helpShowTimer = window.setTimeout(() => {
    helpShowTimer = null;
    if (pendingHelpTarget === target && target.isConnected) {
      showHelp(target);
    }
  }, helpShowDelayMs);
}

function cancelScheduledHelp() {
  window.clearTimeout(helpShowTimer);
  helpShowTimer = null;
  pendingHelpTarget = null;
}

function showHelp(target) {
  const text = target.dataset.help;
  if (!text) {
    return;
  }

  const popover = $('#helpPopover');
  $('#helpPopoverText').textContent = text;
  popover.classList.remove('hidden');
  const rect = target.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - popover.offsetWidth - 8));
  const preferredTop = rect.bottom + 8;
  const top = preferredTop + popover.offsetHeight > window.innerHeight
    ? Math.max(8, rect.top - popover.offsetHeight - 8)
    : preferredTop;
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

function hideHelp() {
  cancelScheduledHelp();
  $('#helpPopover').classList.add('hidden');
}

function isNaturallyInteractive(node) {
  return ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY'].includes(node.tagName)
    || node.hasAttribute('tabindex');
}

async function api(path, options = {}) {
  const method = options.method ?? 'GET';
  const headers = options.body ? { 'content-type': 'application/json' } : {};
  if (state.csrfToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
    headers['x-csrf-token'] = state.csrfToken;
  }

  const response = await fetch(path, {
    method,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    const error = new Error(`HTTP ${response.status}: expected application/json, got ${contentType || 'missing Content-Type'}.`);
    error.status = response.status;
    throw error;
  }
  let payload;
  try {
    payload = await response.json();
  } catch {
    const error = new Error(`HTTP ${response.status}: invalid JSON response from API.`);
    error.status = response.status;
    throw error;
  }
  if (!response.ok) {
    if (response.status === 428 && payload.error === 'credentials_required' && options.retryCredentials !== false) {
      const prompted = new Set(options.credentialServices ?? []);
      const service = payload.service ?? payload.details?.service ?? 'unknown';
      const retries = options.credentialRetries ?? 0;
      if (prompted.has(service) || retries >= 3) {
        const error = new Error(payload.message ?? payload.error ?? `HTTP ${response.status}`);
        error.status = response.status;
        error.payload = payload;
        throw error;
      }
      await promptSessionCredentials(payload);
      prompted.add(service);
      return api(path, {
        ...options,
        credentialRetries: retries + 1,
        credentialServices: [...prompted]
      });
    }

    const eventReadId = typeof payload.eventReadId === 'string' ? payload.eventReadId.trim() : '';
    const webhookErrors = {
      webhook_target_url_not_configured: 'webhooks.targetNotConfigured',
      webhook_authorization_not_configured: 'webhooks.authorizationNotConfigured',
      webhook_authorization_invalid: 'webhooks.authorizationInvalid',
      webhook_authorization_conflict: 'webhooks.authorizationConflict',
      webhook_authorization_target_not_configured: 'webhooks.authorizationTargetNotConfigured'
    };
    const message = payload.error === 'kafka_event_browser_error' && eventReadId
      ? tf('events.readFailed', { eventReadId })
      : Object.hasOwn(webhookErrors, payload.error)
        ? t(webhookErrors[payload.error])
        : (payload.message ?? payload.error ?? `HTTP ${response.status}`);
    const error = new Error(message);
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

function renderRows(tbody, items, columns) {
  clear(tbody);
  for (const item of items.slice(0, 250)) {
    const row = document.createElement('tr');
    for (const value of columns(item)) {
      const cell = el('td', '', '');
      if (value instanceof Node) {
        cell.append(value);
      } else {
        cell.textContent = value ?? '';
      }
      setHelp(cell, 'Ячейка таблицы. Содержит значение из текущего набора данных.');
      row.append(cell);
    }
    tbody.append(row);
  }
  if (items.length === 0) {
    const row = document.createElement('tr');
    const cell = el('td', '', 'empty');
    cell.colSpan = 10;
    row.append(cell);
    tbody.append(row);
  }
}

function renderDefinitionList(container, values) {
  clear(container);
  for (const [key, value] of Object.entries(values)) {
    container.append(el('dt', '', key), el('dd', '', String(value ?? '')));
  }
}

function clear(node) {
  node.replaceChildren();
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  node.textContent = text;
  return node;
}

function uniqueById(items, idField) {
  const values = new Map();
  for (const item of items) {
    const key = normalizeToken(item?.[idField] ?? item?.name ?? item?.host ?? item?.macro ?? item?.field ?? item?.value ?? item?.status);
    if (key && !values.has(key)) {
      values.set(key, item);
    }
  }

  return [...values.values()];
}

function sameMappingItem(item, type, id, name) {
  const candidates = {
    hostGroups: [item.groupid, item.name, item.nameTemplate, item.valueTemplate],
    templates: [item.templateid, item.name, item.host],
    templateGroups: [item.groupid, item.name],
    tags: [item.tag]
  }[type] ?? [];
  const wanted = [id, name].map(normalizeToken);
  return candidates.map(normalizeToken).some(candidate => wanted.includes(candidate));
}

function equalsIgnoreCase(left, right) {
  return String(left ?? '').toLowerCase() === String(right ?? '').toLowerCase();
}

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.remove('hidden');
  window.clearTimeout(toast.timer);
  toast.timer = window.setTimeout(() => node.classList.add('hidden'), 3200);
}
