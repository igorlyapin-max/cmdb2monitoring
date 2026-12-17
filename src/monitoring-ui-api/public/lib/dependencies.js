import { buildDependencyWebhookOperations } from './webhook-logic.js';
export { dependencyLabels } from './dependency-labels.js';

const settingsGroups = {
  limits: ['debounceSeconds', 'maxDelaySeconds', 'batchSize', 'rate', 'concurrency'],
  thresholds: ['bulkThreshold', 'approvalThreshold', 'lagThreshold', 'attempts', 'retrySeconds'],
  maintenance: ['retentionDays', 'syncMinutes', 'rebuildHours', 'excludedFields']
};
const candidateStates = ['all', 'new', 'changed', 'enabled', 'rejected', 'unused'];
const settingLimits = {
  debounceSeconds: 3600, maxDelaySeconds: 7200, batchSize: 1000, rate: 500, concurrency: 32,
  bulkThreshold: 1000000, approvalThreshold: 10000000, retentionDays: 3650, syncMinutes: 1440,
  rebuildHours: 8760, attempts: 50, retrySeconds: 3600, lagThreshold: 10000000
};
const base = '/api/dependencies';
const hookEndpoint = '/api/cmdbuild/webhooks';
const hookBatchLimit = 100;
const id = name => document.getElementById(name);
const nodes = selector => [...document.querySelectorAll(selector)];

export function createDependenciesUi({ api, el, t, tf, setActionStatus, currentRole, canView, navigate, loadLifecycle, webhookTarget }) {
  const label = (key, params = {}) => tf('dep.' + key, params);
  const admin = () => ['admin', 'administrator'].includes(currentRole());
  const number = value => value == null ? '-' : Number(value).toLocaleString(document.documentElement.lang);
  const date = value => value ? new Date(value).toLocaleString(document.documentElement.lang) : '-';
  const settingsForm = id('dependencySettings');
  let snapshot = null;
  let unconfigured = false;
  let pamError = null;
  let refreshing = false;
  let saving = false;
  let requestId = 0;
  let settingsBaseline = null;
  let candidateFilter = 'all';
  let candidateOffset = 0;
  let plan = null;
  let planOffset = 0;
  let analysisId = 0;
  let operations = null;
  let details = null;
  let journalRequest = 0;
  let cardsRequest = 0;

  function button(text, action, style = 'secondary') {
    const node = el('button', style, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function badge(value) {
    const text = t('dep.' + value);
    const node = el('span', 'dep-badge', text === 'dep.' + value ? value : text);
    node.dataset.state = value;
    return node;
  }

  function feedback(panel, message = '', level = 'info') {
    setActionStatus(id(panel).querySelector('[data-dep-feedback]'), message, level);
  }

  function pamErrorCode(error) {
    const code = error.payload?.error ?? error.message;
    return code === 'pam_unavailable' || code === 'pam_config_invalid' ? code : null;
  }

  function unavailableText() {
    return pamError ? diagnostic(pamError) : label(unconfigured ? 'unconfigured' : 'unavailable');
  }

  function errorText(error) {
    if (error.payload?.retryBlockedReason) return diagnostic(error.payload.retryBlockedReason);
    const code = error.payload?.error ?? error.message;
    if (pamErrorCode(error)) return diagnostic(code);
    if (code === 'dependency_code_conflict') return label('collision');
    if (['dependency_webhook_conflict', 'invalid_webhook_trigger', 'invalid_dependency_webhook'].includes(code)) {
      return label('triggerConflict');
    }
    if (code === 'dependency_plan_stale' || code === 'webhook_plan_stale') return label('planStale');
    if (code === 'webhook_operations_partial') return label('partial');
    if (error.status === 403) return label('denied');
    if (error.status === 409) return label('conflict');
    if ([400, 422].includes(error.status)) return label('invalid');
    return label('requestError') + (error.status ? ' HTTP ' + error.status : '');
  }

  function diagnostic(reason) {
    if (!reason) return '-';
    const key = 'dep.reason.' + reason;
    const message = t(key);
    return message === key ? reason : message + ' (' + reason + ')';
  }

  function table(container, headings, rows, emptyKey = 'noRows') {
    if (!rows.length) {
      container.replaceChildren(el('p', 'dep-empty', label(emptyKey)));
      return;
    }
    const scroll = el('div', 'dep-scroll', '');
    const grid = el('table', 'dep-table', '');
    const head = grid.createTHead().insertRow();
    for (const title of headings) {
      const cell = el('th', '', '');
      cell.scope = 'col';
      if (typeof title !== 'string') cell.dataset.caption = label('selectPage');
      cell.append(title);
      head.append(cell);
    }
    const body = grid.createTBody();
    for (const values of rows) {
      const row = body.insertRow();
      values.forEach((value, index) => {
        const cell = row.insertCell();
        cell.dataset.heading = typeof headings[index] === 'string' ? headings[index] : t('webhooks.selected');
        cell.append(value ?? '-');
      });
    }
    scroll.append(grid);
    container.replaceChildren(scroll);
  }

  function pager(container, offset, total, limit, go) {
    if (!total && !offset) return;
    const bar = el('div', 'dep-pager', '');
    bar.append(el('span', 'dep-muted', label('page', {
      first: number(Math.min(offset + 1, total)), last: number(Math.min(offset + limit, total)), total: number(total)
    })));
    if (total > limit || offset > 0) {
      const prev = button(label('previous'), () => go(Math.max(0, offset - limit)));
      const next = button(label('next'), () => go(offset + limit));
      prev.disabled = !offset;
      next.disabled = offset + limit >= total;
      bar.append(prev, next);
    }
    container.append(bar);
  }

  function updateControls() {
    const busy = saving || refreshing;
    for (const panel of ['dependencyDashboard', 'dependencyGeneral', 'dependencyCandidates', 'dependencyTuning']) {
      id(panel).setAttribute('aria-busy', String(busy));
    }
    const writable = admin() && snapshot && !busy;
    id('dependencyGeneral').hidden = !admin();
    id('dependencyTuning').hidden = !admin();
    id('dependencyJournalLink').hidden = !canView('dependencies');
    id('dependencyEnabled').disabled = !writable;
    id('dependencyFields').disabled = !writable;
    id('dependencySave').disabled = !writable || !dirty();
    id('dependencyReset').disabled = busy || !dirty();
    id('dependencyBulk').hidden = !admin();
    id('dependencyRefreshJournal').disabled = busy;
    id('dependencyAnalyze').disabled = busy;
    for (const node of nodes('[data-dep-refresh]')) node.disabled = busy;
    for (const node of nodes('[data-dep-command]')) {
      node.hidden = !admin();
      const rebuild = node.dataset.depCommand === 'rebuild';
      node.disabled = !writable || ['building', 'recovering'].includes(snapshot?.index.state)
        || (rebuild && !snapshot?.settings.enabled);
    }
    for (const node of nodes('[data-dep-action]')) node.disabled = !writable;
    for (const name of ['dependencyClasses', 'dependencyWebhookOperations']) id(name).inert = busy;
    updateSelection();
  }

  async function refresh() {
    const token = ++requestId;
    refreshing = true;
    if (!snapshot) {
      id('dependencyState').dataset.state = 'loading';
      id('dependencyState').textContent = t('common.loading');
    }
    updateControls();
    try {
      const result = await api(base + '/status');
      if (token !== requestId) return;
      const visible = canView('webhooks');
      unconfigured = result.available === false && result.index?.state === 'disabled';
      pamError = null;
      snapshot = result.available === true && result.settings && result.index && (!visible || Array.isArray(result.candidates))
        ? { ...result, candidates: visible ? result.candidates : [] } : null;
    } catch (error) {
      if (token !== requestId) return;
      unconfigured = false;
      pamError = pamErrorCode(error);
      snapshot = null;
    } finally {
      if (token === requestId) {
        refreshing = false;
        invalidatePlan();
        if (!snapshot) {
          journalRequest++;
          closeDetails();
          operations = null;
          id('dependencyOperations').replaceChildren();
        }
        if (admin() && snapshot && !dirty()) fillSettings(snapshot.settings);
        for (const node of nodes('[data-dep-feedback]')) {
          setActionStatus(node, snapshot ? '' : unavailableText(),
            snapshot || unconfigured ? 'info' : 'warning');
        }
        renderStatus();
        renderCandidates();
        updateControls();
      }
    }
    return snapshot;
  }

  async function refreshAfterMutation(panel) {
    await refresh();
    if (panel === 'dependencies' && snapshot) await loadOperations(operations?.offset ?? 0);
  }

  async function mutate(panel, task, success = 'accepted') {
    if (saving || refreshing || !admin() || !snapshot) return false;
    saving = true;
    updateControls();
    feedback(panel, t('common.running'), 'running');
    try {
      await task();
      await refreshAfterMutation(panel);
      for (let i = 0; i < 6 && panel !== 'dependencies' && snapshot?.index.state === 'building'; i++) {
        await new Promise(resolve => setTimeout(resolve, 500));
        await refresh();
      }
      if (snapshot) feedback(panel, label(success), 'success');
      return true;
    } catch (error) {
      const stale = !pamErrorCode(error) && (error.status === 409 ||
        (error.status === 400 && ['dependencyCandidates', 'dependencies'].includes(panel)));
      if (stale) {
        await refreshAfterMutation(panel);
        if (!snapshot) return false;
      }
      feedback(panel, stale ? label(panel === 'dependencies' ? 'operationConflict' : 'conflict') : errorText(error), 'error');
      return false;
    } finally {
      saving = false;
      updateControls();
    }
  }

  async function send(path, body = {}, method = 'POST') {
    const result = await api(base + path, { method, body });
    if (result.ok !== true) throw new Error('dependency_command_failed');
  }

  function renderStatus() {
    const index = snapshot?.index;
    const state = id('dependencyState');
    state.dataset.state = index?.state ?? (unconfigured ? 'unconfigured' : 'offline');
    state.textContent = label(state.dataset.state);
    const counts = id('dependencyCounts');
    const warnings = id('dependencyWarnings');
    const ruleWarnings = id('dependencyRuleWarnings');
    ruleWarnings.replaceChildren();
    const link = id('dependencyDecisionsLink');
    counts.replaceChildren();
    warnings.replaceChildren();
    link.hidden = !snapshot || !canView('webhooks');
    id('dependencyLastSync').textContent = index ? label('lastSync', { date: date(index.lastSync) }) : '';
    const manual=snapshot?.manual;
    id('dependencyManual').textContent=manual ? label('manual',manual)+(manual.error?' · '+diagnostic(manual.error):'') : '';
    id('dependencyEnabled').indeterminate = !snapshot;
    id('dependencyEnabled').checked = snapshot?.settings.enabled === true;
    if (!snapshot) return;
    const fresh = snapshot.candidates.filter(item => item.status === 'new').length;
    const changed = snapshot.candidates.filter(item => item.status === 'changed').length;
    link.textContent = label('review', { fresh, changed });
    for (const key of ['entities', 'cards', 'edges', 'queued', 'paused', 'waiting', 'pending', 'failed', 'dead', 'consumerReady', 'decisions']) {
      if (key === 'decisions' && !canView('webhooks')) continue;
      const value = key === 'decisions' ? fresh + changed : index[key];
      const item = el('div', '', '');
      item.dataset.metric = key;
      const consumer = key === 'consumerReady';
      const off = consumer && !snapshot.settings.enabled;
      const accent = (consumer && !off && value === false) || (value > 0 && ['failed', 'dead'].includes(key)) ? 'status-bad'
        : value > 0 && ['decisions', 'pending', 'waiting', 'paused'].includes(key) ? 'status-warn' : '';
      const text = off ? label('disabled') : consumer && typeof value === 'boolean' ? label(value ? 'ready' : 'notReady') : number(value);
      const title = { queued: 'runnable', pending: 'pendingOperations' }[key] ?? key;
      item.append(el('dt', '', label(title)), el('dd', accent, text));
      counts.append(item);
    }
    if (index.error) {
      const match = /^kafka_topic_(missing|denied|unavailable)_(root|related|summary|result|dlq)$/.exec(index.error);
      const routes = { root: 'CMDB_WEBHOOKS_TOPIC', related: 'CMDB_DEPENDENCIES_TOPIC',
        summary: 'DEPENDENCY_RESULTS_TOPIC', result: 'ZABBIX_RESPONSES_TOPIC', dlq: 'DEPENDENCIES_DLQ_TOPIC' };
      const message = match ? label('topic_' + match[1], { route: routes[match[2]] }) : diagnostic(index.error);
      warnings.append(el('p', 'status-bad', message));
    }
    if (index.dlqError) warnings.append(el('p', 'status-bad', label('dlqError') +
      (typeof index.dlqError === 'string' ? ': ' + index.dlqError : '')));
    if (index.partial > 0) warnings.append(el('p', 'status-warn', label('partialCount', { count: number(index.partial) })));
    for (const [key, items] of [['warnings', index.exclusionWarnings], ['cycles', snapshot.cycles ?? index.cycles]]) {
      if (!items?.length) continue;
      const block = el('details', 'dep-warning', '');
      block.append(el('summary', '', label(key) + ' (' + items.length + ')'));
      const list = el('ul', '', '');
      for (const item of items) list.append(el('li', '', item));
      block.append(list);
      warnings.append(block);
      if (!ruleWarnings.childElementCount) ruleWarnings.append(el('h3', '', label('lastCheck')));
      ruleWarnings.append(block.cloneNode(true));
    }
  }

  for (const node of nodes('[data-dep-refresh]')) node.addEventListener('click', refresh);
  for (const node of nodes('[data-dep-command]')) node.addEventListener('click', () => {
    const command = node.dataset.depCommand;
    if (command === 'rebuild' && !window.confirm(label('confirmRebuild'))) return;
    void mutate(node.closest('section, [role="tabpanel"]').id, () => send('/' + command));
  });
  id('dependencyEnabled').addEventListener('change', async event => {
    const enabled = event.target.checked;
    if (!await mutate('dependencyGeneral', () => send('/settings', { enabled }, 'PUT'), 'saved')) renderStatus();
  });
  id('dependencyJournalLink').addEventListener('click', () => navigate('dependencies'));
  id('dependencyDecisionsLink').addEventListener('click', () => {
    navigate('webhooks');
    activateTab('dependencyCandidates');
  });

  function buildSettings() {
    for (const [group, keys] of Object.entries(settingsGroups)) {
      const heading = el('h3', '', '');
      heading.dataset.i18n = 'dep.' + group;
      const grid = el('div', 'dep-fields', '');
      for (const key of keys) {
        const field = el('label', '', '');
        const name = el('span', '', '');
        name.dataset.i18n = 'dep.' + key;
        const input = el(key === 'excludedFields' ? 'textarea' : 'input', '', '');
        input.name = key;
        if (key === 'excludedFields') {
          field.className = 'wide-field';
          input.spellcheck = false;
          input.rows = 3;
        } else {
          input.type = 'number';
          input.min = '1';
          input.max = String(settingLimits[key]);
          input.step = '1';
          input.required = true;
        }
        field.append(name, input);
        grid.append(field);
      }
      id('dependencyFields').append(heading, grid);
    }
  }

  function readSettings() {
    return Object.fromEntries(Object.values(settingsGroups).flat().map(key => {
      const field = settingsForm.elements.namedItem(key);
      return [key, key === 'excludedFields'
        ? [...new Set(field.value.split(/[,;\n]/).map(value => value.trim()).filter(Boolean))]
        : field.valueAsNumber];
    }));
  }

  function fillSettings(values) {
    for (const key of Object.values(settingsGroups).flat()) {
      const field = settingsForm.elements.namedItem(key);
      field.value = key === 'excludedFields' ? (values[key] ?? []).join('\n') : values[key] ?? '';
    }
    settingsBaseline = readSettings();
  }

  function changes() {
    return Object.fromEntries(Object.entries(readSettings())
      .filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(settingsBaseline[key])));
  }

  function dirty() {
    return settingsBaseline !== null && Object.keys(changes()).length > 0;
  }

  buildSettings();
  settingsForm.addEventListener('input', () => {
    updateControls();
    feedback('dependencyTuning', dirty() ? label('unsaved') : '', 'warning');
  });
  function resetSettings() {
    fillSettings(snapshot?.settings ?? settingsBaseline);
    feedback('dependencyTuning', snapshot ? '' : unavailableText());
    updateControls();
  }
  id('dependencyReset').addEventListener('click', resetSettings);
  settingsForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!dirty()) return;
    const values = readSettings();
    if (values.excludedFields.some(field => !/^[\p{L}\p{N}_-]{1,128}$/u.test(field))) {
      feedback('dependencyTuning', label('excludedInvalid'), 'error');
      settingsForm.elements.excludedFields.focus();
      return;
    }
    if (values.maxDelaySeconds < values.debounceSeconds || values.approvalThreshold < values.bulkThreshold) {
      feedback('dependencyTuning', label(values.maxDelaySeconds < values.debounceSeconds ? 'delayError' : 'thresholdError'), 'error');
      return;
    }
    void mutate('dependencyTuning', async () => {
      await send('/settings', changes(), 'PUT');
      settingsBaseline = null;
    }, 'saved');
  });

  function closeDetails() {
    cardsRequest++;
    details = null;
    id('dependencyDetails').hidden = true;
    id('dependencyCards').replaceChildren();
    id('dependencyOperationSummary').replaceChildren();
  }

  function availableActions({ control, status, finished, failed }) {
    if (finished !== null) {
      return Number.isSafeInteger(finished) && control === 'queued' && status === 'failed' && failed > 0 ? ['retry'] : [];
    }
    if (control === 'pending' && status === 'pending') return ['start', 'cancel'];
    if (control === 'paused' && status === 'paused') return ['resume', 'cancel'];
    if (control === 'queued' && ['queued', 'processing', 'sent', 'converted'].includes(status)) return ['pause', 'cancel'];
    return [];
  }

  function operationActions(item) {
    if (item.retryBlockedReason) return el('span', 'status-warning', diagnostic(item.retryBlockedReason));
    const group = el('div', 'actions dep-row-actions', '');
    if (admin()) {
      for (const action of availableActions(item)) {
        const node = button(label(action), async () => {
          const question = label(action === 'retry' ? 'confirmRetry' : 'confirmAction', {
            action: label(action), id: item.id, card: item.className + ' #' + item.cardId,
            found: number(item.found), failed: number(item.failed)
          });
          if (!window.confirm(question)) return;
          const path = '/operations/' + encodeURIComponent(item.id) + '/' + action;
          await mutate('dependencies', () => send(path));
        }, action === 'cancel' ? 'danger' : 'secondary');
        node.dataset.depAction = action;
        node.disabled = refreshing || saving;
        group.append(node);
      }
    }
    return group;
  }

  function renderOperations() {
    if (!operations) return;
    const container = id('dependencyOperations');
    const headings = ['date', 'card', 'status', 'found', 'processed', 'failed', 'merged', 'ignored', 'duration'];
    if (admin()) headings.push('actions');
    const rows = operations.items.map(item => {
      const open = button(item.className + ' #' + item.cardId, () => loadCards(item, 0, true), 'link-button');
      open.dataset.operationId = item.id;
      open.setAttribute('aria-controls', 'dependencyDetails');
      open.setAttribute('aria-expanded', String(item.id === details?.item.id));
      const card = el('div', 'dep-stack', '');
      card.append(open, el('small', 'dep-muted', item.eventType === 'sync' ? label('syncEvent') : label(item.eventType)));
      const row = [date(item.createdAt), card, badge(item.status), ...['found', 'processed', 'failed', 'merged', 'ignored', 'durationMs']
        .map(field => number(item[field]))];
      if (admin()) row.push(operationActions(item));
      return row;
    });
    table(container, headings.map(key => label(key)), rows);
    pager(container, operations.offset, operations.total, 50, offset => loadOperations(offset));
  }

  async function loadOperations(offset = 0) {
    if (!canView('dependencies') || !snapshot) return;
    const token = ++journalRequest;
    const container = id('dependencyOperations');
    const selected = details;
    closeDetails();
    operations = null;
    container.replaceChildren(el('p', 'dep-muted', t('common.loading')));
    try {
      const result = await api(base + '/operations?limit=50&offset=' + offset);
      if (journalRequest !== token) return;
      operations = { items: result.items, total: result.total, offset };
      renderOperations();
      const updated = selected && result.items.find(item => item.id === selected.item.id);
      if (updated) await loadCards(updated, selected.offset);
    } catch (error) {
      if (journalRequest !== token) return;
      operations = null;
      container.replaceChildren(el('p', 'status-bad', errorText(error)));
    }
  }

  function cardReason(card) {
    const group = el('div', 'dep-stack', '');
    if (card.status === 'failed' && card.partial === true) {
      group.append(el('strong', 'status-warn', label('partialFailure')));
    }
    const reasons = new Set([card.reason, ...(card.reasons ?? [])].filter(Boolean));
    for (const reason of reasons) group.append(el('span', '', diagnostic(reason)));
    if (card.manualRetries > 0) group.append(el('small', 'dep-muted', label('manualRetries', { count: number(card.manualRetries) })));
    return group.childElementCount ? group : '-';
  }

  function renderCards() {
    if (!details) return;
    const { item, items, total, offset } = details;
    id('dependencyDetailsTitle').textContent = label('details') + ': ' + item.className + ' #' + item.cardId;
    const summary = id('dependencyOperationSummary');
    summary.replaceChildren(badge(item.status), el('span', '', label('operation') + ': ' + item.id),
      el('span', '', 'correlationId: ' + (item.correlationId || '-')));
    if (item.reason) summary.append(el('span', '', label('reason') + ': ' + diagnostic(item.reason)));
    if (item.partial > 0) summary.append(el('span', 'status-warn', label('partialCount', { count: number(item.partial) })));
    if (item.manualRetries > 0) summary.append(el('span', '', label('manualRetries', { count: number(item.manualRetries) })));
    const container = id('dependencyCards');
    if (!items) {
      container.replaceChildren(el('p', details.error ? 'status-bad' : 'dep-muted', details.error || t('common.loading')));
      return;
    }
    table(container, [label('card'), label('path'), label('status'), label('reason'), 'correlationId', 'attemptId'],
      items.map(card => [card.className + ' #' + card.cardId, card.path, badge(card.status), cardReason(card),
        card.correlationId || '-', card.attemptId || '-']));
    pager(container, offset, total, 100, next => loadCards(item, next));
  }

  async function loadCards(item, offset = 0, focus = false) {
    const token = ++cardsRequest;
    details = { item, offset };
    id('dependencyDetails').hidden = false;
    renderCards();
    for (const button of nodes('[data-operation-id]')) {
      button.setAttribute('aria-expanded', String(button.dataset.operationId === String(item.id)));
    }
    if (focus) id('dependencyDetailsTitle').focus();
    try {
      const result = await api(base + '/operations/' + encodeURIComponent(item.id) + '?limit=100&offset=' + offset);
      if (cardsRequest !== token) return;
      details = { item, offset, total: result.total, items: result.items };
    } catch (error) {
      if (cardsRequest !== token) return;
      details.error = errorText(error);
    }
    renderCards();
  }

  id('dependencyRefreshJournal').addEventListener('click', async () => {
    if (await refresh()) await loadOperations(operations?.offset ?? 0);
  });
  id('dependencyCloseDetails').addEventListener('click', () => {
    const open = document.querySelector('[data-operation-id][aria-expanded="true"]');
    closeDetails();
    open?.setAttribute('aria-expanded', 'false');
    open?.focus();
  });

  function checkbox(name, group, index, checked = false) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.setAttribute('aria-label', name);
    input.dataset[group] = index;
    if (group !== 'page') input.addEventListener('change', updateSelection);
    return input;
  }

  function selectPage(group, entries) {
    const all = checkbox(label('selectPage'), 'page', group);
    all.disabled = !entries.some(entry => !entry.disabled);
    all.addEventListener('change', () => {
      for (const entry of entries) if (!entry.disabled) entry.checked = all.checked;
      updateSelection();
    });
    return all;
  }

  function selected(group) {
    const inputs = nodes('[data-' + group + ']:not(:disabled)');
    const checked = inputs.filter(input => input.checked);
    const all = document.querySelector('[data-page="' + group + '"]');
    if (all) {
      all.indeterminate = checked.length > 0 && checked.length < inputs.length;
      all.checked = checked.length > 0 && checked.length === inputs.length;
    }
    return checked.map(input => Number(input.dataset[group]));
  }

  function selectedClasses() {
    return selected('candidate').map(index => snapshot.candidates[index]);
  }

  function selectedHooks() {
    return plan.operations.filter(item => item.selected);
  }

  function updateSelection() {
    const writable = admin() && snapshot && !saving && !refreshing;
    const classes = snapshot ? selectedClasses() : [];
    id('dependencySelected').textContent = label('selected', { count: classes.length });
    id('dependencyAccept').disabled = !writable || !classes.some(item => item.status !== 'enabled');
    id('dependencyReject').disabled = !writable || !classes.some(item => item.status !== 'rejected');
    if (plan && admin()) {
      const checked = new Set(selected('provision'));
      plan.operations.slice(planOffset, planOffset + hookBatchLimit).forEach((item, i) => {
        item.selected = checked.has(planOffset + i);
      });
    }
    const hooks = plan && admin() ? selectedHooks() : [];
    const deletes = hooks.filter(item => item.action === 'delete').length;
    const changes = hooks.length - deletes;
    const count = id('dependencyPlanCount');
    count.textContent = plan ? planSummary(plan.operations, hooks.length) : '';
    if (Math.max(deletes, changes) > hookBatchLimit) count.append(el('span', 'status-warn', label('batchLimit', { limit: hookBatchLimit })));
    id('dependencyDelete').disabled = !writable || !deletes || deletes > hookBatchLimit;
    id('dependencyApply').disabled = !writable || !changes || changes > hookBatchLimit;
  }

  function lines(values) {
    const group = el('div', 'dep-stack', '');
    for (const value of values) group.append(el('span', '', value));
    return values.length ? group : '-';
  }

  function renderCandidates() {
    const candidates = snapshot?.candidates ?? [];
    const filters = id('dependencyFilters');
    const root = id('dependencyRoot');
    const previous = root.value;
    const options = [...new Set(candidates.flatMap(item => item.roots))].sort();
    root.replaceChildren(new Option(label('allRoots'), ''), ...options.map(value => new Option(value, value)));
    if (options.includes(previous)) root.value = previous;
    id('dependencySearch').disabled = root.disabled = !snapshot;
    filters.replaceChildren(...candidateStates.map(state => {
      const count = state === 'all' ? candidates.length : candidates.filter(item => item.status === state).length;
      const node = button(label(state), () => {
        candidateFilter = state;
        for (const item of filters.children) item.setAttribute('aria-pressed', String(item === node));
        showClasses(0);
      });
      node.dataset.filter = state;
      node.setAttribute('aria-pressed', String(state === candidateFilter));
      node.disabled = !snapshot;
      node.append(el('span', '', number(count)));
      return node;
    }));
    showClasses(candidateOffset);
  }

  function showClasses(offset) {
    const container = id('dependencyClasses');
    if (!snapshot) {
      container.replaceChildren();
      return;
    }
    const query = id('dependencySearch').value.trim().toLowerCase();
    const root = id('dependencyRoot').value;
    const matches = snapshot.candidates.map((item, index) => ({ item, index }))
      .filter(({ item }) => (candidateFilter === 'all' || item.status === candidateFilter)
        && (!root || item.roots.includes(root))
        && (!query || [item.className, ...item.paths, ...item.roots].some(value => value.toLowerCase().includes(query))));
    candidateOffset = offset < matches.length ? offset : 0;
    const choices = [];
    const rows = matches.slice(candidateOffset, candidateOffset + 50).map(({ item, index }) => {
      const row = [item.className, badge(item.status), lines(item.roots), lines(item.paths)];
      if (admin()) {
        const check = checkbox(item.className, 'candidate', index);
        check.disabled = item.status === 'unused' || !item.signature;
        choices.push(check);
        row.unshift(check);
      }
      return row;
    });
    const headings = ['className', 'status', 'roots', 'paths'].map(key => label(key));
    if (admin()) headings.unshift(selectPage('candidate', choices));
    table(container, headings, rows, snapshot.candidates.length ? 'noMatches' : 'noCandidates');
    pager(container, candidateOffset, matches.length, 50, showClasses);
    updateSelection();
  }

  async function decide(enabled) {
    const items = selectedClasses().filter(item => item.status !== (enabled ? 'enabled' : 'rejected'));
    const names = items.map(item => item.className).join(', ');
    if (!items.length || !window.confirm(label('decisionConfirm', { action: label(enabled ? 'accept' : 'reject'), names }))) return;
    const decisions = items.map(({ className, signature }) => ({ className, enabled, signature }));
    await mutate('dependencyCandidates', () => send('/decisions', { decisions }, 'PUT'), 'saved');
  }

  id('dependencySearch').addEventListener('input', () => showClasses(0));
  id('dependencyRoot').addEventListener('change', () => showClasses(0));
  id('dependencyAccept').addEventListener('click', () => decide(true));
  id('dependencyReject').addEventListener('click', () => decide(false));

  function invalidatePlan() {
    analysisId++;
    plan = null;
    planOffset = 0;
    id('dependencyWebhookOperations').replaceChildren();
    id('dependencyPlanActions').hidden = true;
  }

  function planSummary(items, selectedCount) {
    const counts = { create: 0, update: 0, delete: 0, selected: selectedCount };
    for (const item of items) counts[item.action]++;
    return label('planSummary', counts);
  }

  function webhookPreview(item) {
    const hook = item.desired ?? item.current;
    const preview = el('div', 'dep-stack', '');
    const payload = el('details', 'dep-payload', '');
    payload.append(el('summary', '', item.code), el('pre', '', JSON.stringify(hook.body, null, 2)));
    preview.append(payload);
    if (item.diff?.length) {
      preview.append(el('span', '', label('changedFields', { fields: item.diff.join(', ') })));
    }
    // Never include header values or the server-managed Authorization header in the preview.
    const before = item.current?.headers ?? {};
    const after = item.desired?.headers ?? {};
    const names = [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter(name => name.toLowerCase() !== 'authorization').sort();
    if (names.length) {
      const changed = item.diff?.includes('headers');
      const visible = changed ? names.filter(name => before[name] !== after[name]) : names;
      preview.append(el('small', 'dep-muted', label(changed ? 'headersChanged' : 'headers', { names: visible.join(', ') })));
    }
    return preview;
  }

  function renderPlan(offset = 0) {
    if (!plan) return;
    const container = id('dependencyWebhookOperations');
    const entries = plan.operations;
    planOffset = offset;
    const choices = [];
    const rows = entries.slice(offset, offset + hookBatchLimit).map((item, index) => {
      const row = [badge(item.action), item.target, label(item.eventType), webhookPreview(item)];
      if (admin()) {
        const check = checkbox(item.code, 'provision', offset + index, item.selected);
        choices.push(check);
        row.unshift(check);
      }
      return row;
    });
    const headings = [t('webhooks.action'), label('className'), label('event'), label('codePayload')];
    if (admin()) headings.unshift(selectPage('provision', choices));
    id('dependencyPlanActions').hidden = !admin() || !entries.length;
    table(container, headings, rows, 'noPlan');
    pager(container, offset, entries.length, hookBatchLimit, renderPlan);
    updateSelection();
  }

  async function readPlan(status) {
    const defaultUrl = await webhookTarget();
    const { items } = await api(hookEndpoint);
    if (!Array.isArray(items)) throw new Error('webhook_list_unavailable');
    const operations = buildDependencyWebhookOperations(status, items, { defaultUrl });
    const decisions = status.candidates.map(item => [item.className, item.status, item.enabled, item.signature]);
    const fingerprint = JSON.stringify([defaultUrl, status.settings.enabled, status.index?.state, decisions, operations.map(item =>
      [item.action, item.code, item.target, item.event, item.diff, item.current, item.desired?.body])]);
    // Never preselect unseen pages or exceed the API batch limit by default.
    for (const item of operations.slice(hookBatchLimit)) item.selected = false;
    return { operations, fingerprint };
  }

  async function analyze() {
    if (saving || !canView('webhooks')) return;
    const status = await refresh();
    if (!status) return;
    const token = ++analysisId;
    id('dependencyAnalyze').disabled = true;
    feedback('dependencyPlan', t('common.loading'), 'running');
    try {
      const result = await readPlan(status);
      if (token !== analysisId) return;
      plan = result;
      renderPlan();
      feedback('dependencyPlan', status.settings.enabled ? '' : label('noIndex'), 'warning');
    } catch (error) {
      if (token === analysisId) feedback('dependencyPlan', errorText(error), 'error');
    } finally {
      if (token === analysisId) updateControls();
    }
  }

  async function provision(deleting) {
    if (!admin() || !plan || refreshing || saving) return;
    const selected = selectedHooks().filter(item => (item.action === 'delete') === deleting);
    if (!selected.length || selected.length > hookBatchLimit) return;
    const names = [...new Set(selected.map(item => item.target))].join(', ');
    if (!window.confirm(label('confirmHooks', { summary: planSummary(selected, selected.length), names }))) return;
    const previous = plan;
    saving = true;
    updateControls();
    feedback('dependencyPlan', t('common.running'), 'running');
    let submitted = false;
    try {
      // Verify decisions, target and current CMDB state against the confirmed plan.
      const status = await api(base + '/status');
      if (!status.available || !status.candidates) throw new Error('dependency_plan_stale');
      const current = await readPlan(status);
      if (plan !== previous || current.fingerprint !== previous.fingerprint) throw new Error('dependency_plan_stale');
      const operations = selected.map(({ action, code, current, desired }) => ({ action, code, current, desired }));
      submitted = true;
      const result = await api(hookEndpoint + '/apply', { method: 'POST', body: { operations } });
      await refresh();
      if (snapshot) {
        plan = await readPlan(snapshot);
        renderPlan();
        feedback('dependencyPlan', label('appliedCount', { count: result.count ?? operations.length }), 'success');
      }
    } catch (error) {
      invalidatePlan();
      feedback('dependencyPlan', submitted && !error.status ? label('partial') : errorText(error), 'error');
    } finally {
      saving = false;
      updateControls();
    }
  }

  id('dependencyAnalyze').addEventListener('click', analyze);
  id('dependencyApply').addEventListener('click', () => provision(false));
  id('dependencyDelete').addEventListener('click', () => provision(true));

  const tabs = nodes('#webhookTabs [role="tab"]');
  function activateTab(panel, load = true) {
    for (const tab of tabs) {
      const target = tab.getAttribute('aria-controls');
      tab.setAttribute('aria-selected', String(target === panel));
      tab.tabIndex = target === panel ? 0 : -1;
      id(target).hidden = target !== panel;
    }
    if (!load) return;
    if (panel === 'webhookLifecycle') {
      void loadLifecycle().catch(error => setActionStatus(id('webhooksStatus'), errorText(error), 'error'));
    } else if (panel === 'dependencyPlan') {
      void analyze();
    } else if (!saving) {
      void refresh();
    }
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activateTab(tab.getAttribute('aria-controls')));
    tab.addEventListener('keydown', event => {
      const target = { ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0, End: tabs.length - 1 }[event.key];
      if (target === undefined) return;
      event.preventDefault();
      tabs[target].focus();
      tabs[target].click();
    });
  });

  function onView(view) {
    if (view !== 'runtimeSettings' && dirty()) resetSettings();
    if (view === 'webhooks') activateTab('webhookLifecycle', false);
    if (saving) return;
    if (view === 'dependencies') {
      void refresh().then(status => { if (status) return loadOperations(); });
    } else if (view === 'dashboard' || view === 'ruleControl' || (admin() && ['general', 'runtimeSettings'].includes(view))) {
      void refresh();
    }
  }

  function localize() {
    const checked = new Set(nodes('[data-candidate]:checked').map(input => input.dataset.candidate));
    renderStatus();
    renderCandidates();
    renderOperations();
    renderCards();
    renderPlan(planOffset);
    for (const input of nodes('[data-candidate]')) input.checked = checked.has(input.dataset.candidate);
    if (!snapshot) {
      for (const node of nodes('[data-dep-feedback]')) {
        if (node.textContent) setActionStatus(node, unavailableText(),
          unconfigured ? 'info' : 'warning');
      }
    }
    updateControls();
  }

  return { dirty, refresh, onView, localize, loadLifecycleTab: () => activateTab('webhookLifecycle') };
}
