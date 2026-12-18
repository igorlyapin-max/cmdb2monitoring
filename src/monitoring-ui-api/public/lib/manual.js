import { conditionFields, conditionSummary, validateCondition, ruleMayApplyToClass } from './condition-expression.js';

import { resolveLifecycle } from './mapping-logic.js';

export function createManualUi({api,el,t,currentRole,setActionStatus,state,fieldsFor,renderTree,clickTree,changeTree,inputTree}) {
  const id=name=>document.getElementById('manual'+name);
  const L=(ru,en)=>state.language==='en'?en:ru;
  const admin=()=>currentRole()==='admin';
  const base='/api/dependencies/manual/';
  const post=(path,body={})=>api(base+path,{method:'POST',body});
  const status=(text,level='info')=>setActionStatus(id('Status'),text,level);
  let searchRules, searchRevision;
  function invalidatePreview() {
    searchId=null;
    page=null;
    id('Preview').replaceChildren();
  }
  let active=false, generation=0, searchId, page, searching=false, scanned=null, journalTimer, journalVersion=0;
  let offset=0, journalOffset=0, detailOffset=0, detailId, busy=false;
  const context={
    expression:{operator:'always'}, fields:[],
    attributes:()=>context.fields.map(({value,label})=>({name:value,description:label})),
    changed(render) {
      generation++;
      searchId=null;
      page=null;
      offset=0;
      searching=false;
      id('Filters').disabled=false;
      id('Preview').inert=false;
      id('Preview').replaceChildren();
      if (active && admin()) updateAvailability();
      if (render) renderConditions();
    }
  };
  function renderConditions() {
    const root=id('Conditions');
    root.replaceChildren();
    if (id('Class').value) root.append(renderTree(context.expression,'root',true,context));
    root.hidden=!id('Class').value;
    id('ConditionLabel').hidden=root.hidden;
  }
  function diagnostic(code) {
    const messages={
      dependencies_unavailable:L('Сервис пересчёта недоступен.','Recalculation service is unavailable.'),
      dependencies_not_configured:L('Сервис пересчёта не настроен.','Recalculation service is not configured.'),
      dependencies_error:L('Ошибка ответа сервиса пересчёта.','Recalculation service returned an error.'),
      manual_relation_incomplete:L('Связь CMDBuild не содержит ID связанной карточки.','CMDBuild relation is missing a related card ID.'),
      manual_reference_cycle:L('Обнаружена циклическая ссылка на карточку.','Circular reference detected.'),
      rules_invalid:L('Некорректный файл правил.','Invalid rules file.'),
      rules_unreadable:L('Не удалось прочитать файл правил.','Cannot read the rules file.'),
      root_missing:L('Исходная карточка больше недоступна.','Source card no longer available.'),
      kafka_connect_failed:L('Нет подключения к Kafka. Задания ожидают восстановления связи.','Kafka unavailable. Jobs are waiting for reconnection.'),
      manual_source_mismatch:L('Источник CMDBuild изменён. Проверьте настройки сервиса.','CMDBuild source changed. Check worker settings.'),
      manual_read_failed:L('Не удалось прочитать данные CMDBuild. Проверьте журнал сервиса.','Failed to read CMDBuild data. Check worker logs.'),
      manual_update_disabled:L('Включите маршрут update в настройках событий.','Enable the update route in event settings.'),
      manual_class_unavailable:L('Нет активных профилей для класса.','No active profiles for this class.'),
      manual_expired:L('Выборка устарела. Повторите поиск.','Selection expired. Search again.'),
      manual_selection_changed:L('Выбор изменился. Обновите список.','Selection changed. Refresh the list.'),
      manual_overlap:L('По одной из выбранных КЕ уже выполняется ручное задание.','One or more selected CIs already have a manual job.'),
      manual_rules_changed:L('Правила изменены. Повторите поиск.','Rules changed. Search again.'),
      manual_invalid_field:L('Атрибут недоступен. Проверьте каталог класса.','Field unavailable. Check the class catalog.'),
      manual_host_field_missing:L('Нет атрибута основного Host ID. Снимите фильтр или проверьте класс.','Main Host ID field missing. Clear the filter or check the class.'),
      manual_field_unreadable:L('Не удалось прочитать атрибут. Проверьте права сервисной учётной записи.','Attribute unavailable. Check service account permissions.'),
      manual_reference_unreadable:L('Связанная карточка недоступна.','Related card unavailable.'),
      manual_lookup_unreadable:L('Значение справочника недоступно.','Lookup value unavailable.'),
      manual_search_busy:L('Другой поиск ещё выполняется.','Another search is in progress.'),
      manual_filter_changed:L('КЕ больше не соответствует фильтру.','CI no longer matches the filter.'),
      manual_invalid_filter:L('Проверьте условия отбора.','Review the selection criteria.')
    };
    const key='dep.reason.'+code;
    return messages[code] ?? (t(key)!==key ? t(key) : code);
  }
  function failure(err) {
    return diagnostic(err.payload?.error || err.message) || L('Ошибка операции','Operation failed');
  }
  function refreshClasses() {
    if (!active) return;
    id('Search').hidden=!admin();
    if (!admin()) return;
    const rules=state.currentRules?.content ?? {};
    const profiles=rules.hostProfiles?.filter(p=>p.enabled!==false) ?? [];
    const classes=state.cmdbuildCatalog?.classes ?? [];
    const select=id('Class');
    const previous=select.value;
    select.replaceChildren(new Option(L('Выберите класс','Select class'),''));
    for (const item of classes) {
      if (item.active===false || item.prototype || item.isSuperclass || item.superclass) continue;
      if (rules.source?.entityClasses?.length && !rules.source.entityClasses.some(c=>String(c.name ?? c).toLowerCase()===item.name.toLowerCase())) continue;
      if (profiles.some(p=>ruleMayApplyToClass(p,item.name))) select.add(new Option(item.name,item.name));
    }
    select.value=previous;
    if (!select.value) select.selectedIndex=0;
    resetClass();
    if (!classes.length) status(L('Загрузите каталог CMDBuild.','Load the CMDBuild catalog.'),'warning');
    else if (select.options.length===1) status(diagnostic('manual_class_unavailable'),'warning');
  }
  function resetClass() {
    const name=id('Class').value;
    context.expression={operator:'always'};
    const used=new Set();
    context.fields=[];
    for (const option of fieldsFor(name)) {
      const path=option.fieldRule.cmdbPath;
      if (!path || !path.startsWith(name+'.')) continue;
      let value=option.value;
      if (!/^[a-zA-Z0-9_]+$/.test(value) || used.has(value)) {
        let n=used.size;
        do { value='field_'+n++; } while (used.has(value));
      }
      used.add(value);
      context.fields.push({value,label:option.label,path});
    }
    context.changed(true);
  }
  function updateAvailability() {
    status('');
    const route=state.currentRules?.content?.eventRoutingRules?.find(r=>r.eventType?.toLowerCase()==='update');
    const enabled=route?.publish!==false && route?.method==='host.update';
    id('Find').disabled=!id('Class').value || !enabled;
    if (!enabled) status(diagnostic('manual_update_disabled'),'warning');
  }
  function button(title,fn,primary=false) {
    const node=el('button',primary?'':'secondary',title);
    node.type='button';
    node.onclick=async()=>{
      node.disabled=true;
      try { await fn(); }
      catch(error) { status(failure(error),'error'); }
      finally { node.disabled=false; }
    };
    return node;
  }
  function table(headers,rows) {
    const scroll=el('div','manual-table','');
    const grid=document.createElement('table');
    const tr=grid.createTHead().insertRow();
    for (const title of headers) tr.append(el('th','',title));
    const body=grid.createTBody();
    for (const values of rows) {
      const row=body.insertRow();
      for (const value of values) row.insertCell().append(value instanceof Node ? value : String(value ?? '-'));
    }
    scroll.append(grid);
    return scroll;
  }
  function pager(start,total,limit,go) {
    const bar=el('div','actions manual-pager','');
    if (!total) return bar;
    const prev=button('‹',()=>go(Math.max(0,start-limit)));
    const next=button('›',()=>go(start+limit));
    prev.disabled=!start;
    next.disabled=start+limit>=total;
    prev.title=prev.ariaLabel=L('Назад','Previous');
    next.title=next.ariaLabel=L('Вперёд','Next');
    bar.append(prev,el('span','',`${start+1}–${Math.min(total,start+limit)} / ${total}`),next);
    return bar;
  }
  async function find() {
    if (searching || busy || id('Find').disabled) return;
    const version=generation;
    const condition={expression:context.expression};
    const keys=conditionFields(condition);
    const fields=Object.fromEntries(context.fields.filter(f=>keys.includes(f.value)).map(f=>[f.value,f.path]));
    if (validateCondition(condition).length || Object.keys(fields).length!==keys.length)
      return status(diagnostic('manual_invalid_filter'),'error');
    searching=true;
    scanned=null;
    id('Filters').disabled=true;
    id('Find').disabled=true;
    id('Preview').inert=true;
    searchProgress();
    try {
      // Keep the editor's base revision pinned even if another admin has published.
      const current=await api('/api/rules/current');
      if (version!==generation) return;
      if (current.revision!==searchRevision) invalidatePreview();
      searchRevision=current.revision;
      searchRules=current.content;
      const {id:job}=await post('search',{...condition,expectedRevision:current.revision,
        className:id('Class').value,fields,onlyEmptyMainHostId:id('Empty').checked});
      while (version===generation) {
        const result=await post('search/'+job+'/page',{offset:0});
        if (version!==generation) return;
        if (result.status==='error') return status(diagnostic(result.error),'error');
        if (result.status==='ready') {
          searchId=job;
          offset=0;
          page=result;
          return showPage();
        }
        scanned=result.scanned;
        searchProgress();
        await new Promise(resolve=>setTimeout(resolve,1000));
      }
    } catch(error) {
      if (version===generation) {
        if (error.payload?.error==='manual_rules_changed') invalidatePreview();
        status(failure(error),'error');
      }
    } finally {
      if (version===generation) {
        searching=false;
        id('Preview').inert=false;
        id('Filters').disabled=false;
        id('Find').disabled=false;
      }
    }
  }
  function searchProgress() {
    status(scanned==null ? L('Поиск карточек…','Searching…') : L('Поиск. Проверено: ','Searching. Scanned: ')+scanned);
  }
  async function readPage(start=offset) {
    const version=generation;
    const current=searchId;
    const result=await post('search/'+current+'/page',{offset:start});
    if (generation!==version || current!==searchId || searching) return;
    offset=start;
    page=result;
    showPage();
  }
  function showPage() {
    status(L('Найдено: ','Found: ')+page.matched+L('. Выбрано: ','. Selected: ')+page.selected,page.bulk?'warning':'success');
    const container=id('Preview');
    container.replaceChildren();
    if (!page.matched) return;
    const keys=conditionFields({expression:context.expression});
    const rows=page.items.map(card=>{
      const check=document.createElement('input');
      check.type='checkbox';
      check.ariaLabel=card.code || card.id;
      check.checked=card.selected;
      check.onchange=()=>choose({cardId:card.id,selected:check.checked});
      return [check,card.id,card.code,card.description,card.hostId,...keys.map(k=>card.values[k])];
    });
    const actions=el('div','actions','');
    const run=button(L('Запустить пересчёт','Start recalculation'),start,true);
    run.disabled=!page.selected;
    actions.append(button(L('Выбрать все','Select all'),()=>choose({all:true,selected:true})),
      button(L('Снять выделение','Clear selection'),()=>choose({all:true,selected:false})),run);
    container.append(table(['','ID','Code',L('Наименование','Description'),'Host ID',
      ...keys.map(k=>context.fields.find(f=>f.value===k).path)],rows),
      pager(offset,page.matched,50,readPage),actions);
  }
  async function choose(change) {
    if (busy) return;
    busy=true;
    const version=generation;
    id('Preview').inert=true;
    try {
      await post('search/'+searchId+'/select',{selection:page.selection,...change});
      if (generation===version) await readPage();
    } catch(err) {
      if (generation===version) { showPage(); status(failure(err),'error'); }
    } finally { busy=false; id('Preview').inert=false; }
  }
  async function start() {
    const count=page.selected;
    const actions=new Set(searchRules.hostProfiles.filter(p=>p.enabled!==false && ruleMayApplyToClass(p,id('Class').value))
      .map(p=>resolveLifecycle(searchRules,p).onNoMatch));
    const warning=[
      id('Class').value+': '+count+'.',
      L('Для всех подходящих профилей возможно создание или изменение узлов Zabbix.', 'Hosts may be created or updated in Zabbix for every matching profile.'),
      actions.has('disable') && L('При потере соответствия возможно отключение мониторинга.', 'Hosts that no longer match may be disabled.'),
      actions.has('delete') && L('Для узлов, потерявших соответствие, возможны заявки на удаление. Их подтверждает администратор.', 'Deletion requests for ineligible hosts require admin approval.'),
      L('Продолжить?', 'Continue?')
    ].filter(Boolean).join(' ');
    if (!count || !confirm(warning)) return;
    if (page.approvalRequired && !confirm(L('Превышен порог массовой операции. Подтвердите запуск для ','Bulk approval required. Confirm run for ')+count+'?')) return;
    id('Preview').inert=true;
    id('Filters').disabled=true;
    try {
      const result=await post('search/'+searchId+'/start',{selection:page.selection,count,confirm:true,approveBulk:page.approvalRequired});
      context.changed(false);
      status(L('Задание создано: ','Created job: ')+result.id,'success');
      journalOffset=0;
      await history();
    } catch(error) {
      if (error.payload?.error==='manual_rules_changed') invalidatePreview();
      throw error;
    } finally { id('Preview').inert=false; id('Filters').disabled=false; }
  }
  const dep=key=>key==='unconfirmed'?L('Нет подтверждения','Unconfirmed'):t('dep.'+key);
  function actionsFor(job) {
    const group=el('div','actions','');
    group.append(button(dep('details'),()=>{
      detailId=job.id;
      detailOffset=0;
      return history();
    }));
    if (!admin()) return group;
    const commands=job.finished!=null ? (job.status==='failed' && job.error!=='manual_rules_changed'?['retry']:[])
      : job.control==='paused'?['resume','cancel']:job.control==='queued'?['pause','cancel']:[];
    for (const key of commands) group.append(button(dep(key),async()=>{
      let question=dep(key)+' · '+job.className+' · '+(key==='retry'?job.failed:job.found)+'?';
      if (key==='retry') question+=' '+L('Для КЕ с ошибками повторно проверяются все профили.','All profiles on failed CIs will be checked again.');
      if (!confirm(question)) return;
      try { await post('operations/'+job.id+'/'+key); }
      catch(error) { setActionStatus(id('HistoryStatus'),failure(error),'error'); return; }
      await history();
    }));
    return group;
  }
  function showJobs(result) {
    const rows=result.items.map(job=>{
      const filter=job.filter;
      const title=el('div','',job.className+' · '+job.initiator);
      title.append(el('small','',new Date(job.time).toLocaleString()+' · '+Math.round(job.durationMs/1000)+L(' с',' s')),
        el('small','',job.id),el('small','',(filter.onlyEmptyMainHostId?'Host ID ∅ · ':'')+
          conditionSummary(filter,key=>filter.fields[key] ?? key,state.language)));
      if (job.error) title.append(el('small','',diagnostic(job.error)));
      const progress=el('div','',dep(job.status)+' · '+job.processed+' / '+job.found);
      const meter=document.createElement('progress');
      meter.max=job.found;
      meter.value=job.processed;
      meter.ariaLabel=dep('processed');
      progress.append(meter);
      return [title,job.matched,job.found,progress,job.applied,job.ignored,job.failed,actionsFor(job)];
    });
    id('Jobs').replaceChildren(rows.length ? table([dep('operation'),dep('found'),L('Выбрано','Selected'),
      dep('processed'),dep('applied'),dep('skipped'),dep('failed'),''],rows):el('p','',dep('noRows')),
      pager(journalOffset,result.total,10,n=>{journalOffset=n;detailId=null;return history();}));
  }
  function showDetails(result) {
    const heading=el('div','view-header','');
    heading.append(el('h3','',dep('details')+' · '+detailId),button(dep('close'),()=>{
      detailId=null;
      id('Details').replaceChildren();
    }));
    const rows=result.items.map(card=>{
      const profiles=el('div','','');
      if (card.partial) profiles.append(el('strong','',dep('partialFailure')));
      if (card.retryReason) profiles.append(el('div','',L('Повтор: ','Retry: ')+diagnostic(card.retryReason)));
      for (const p of card.profiles ?? []) profiles.append(el('div','',
        (p.profile ?? '-')+': '+dep(p.status)+(p.reason?' · '+diagnostic(p.reason):'')));
      return [card.className+' #'+card.cardId,dep(card.status),card.reason?diagnostic(card.reason):'-',profiles,
        card.manualRetries,card.recalculationId];
    });
    id('Details').replaceChildren(heading,table([dep('card'),dep('status'),dep('reason'),L('Профили','Profiles'),
      L('Повторы','Retries'),'Recalculation ID'],rows),pager(detailOffset,result.total,50,n=>{detailOffset=n;return history();}));
  }
  async function history() {
    const version=++journalVersion;
    clearTimeout(journalTimer);
    try {
      const result=await api(base+'operations?limit=10&offset='+journalOffset);
      if (!active || journalVersion!==version) return;
      setActionStatus(id('HistoryStatus'),result.error ? diagnostic(result.error) : '',result.error?'error':'info');
      showJobs(result);
      if (detailId) {
        const details=await api(base+'operations/'+detailId+'?limit=50&offset='+detailOffset);
        if (!active || version!==journalVersion || !detailId) return;
        showDetails(details);
      } else id('Details').replaceChildren();
      if (result.items.some(job=>job.finished==null)) journalTimer=setTimeout(history,4000);
    } catch(err) {
      if (active && journalVersion===version) setActionStatus(id('HistoryStatus'),failure(err),'error');
    }
  }
  function language() {
    id('Title').textContent=L('Принудительный пересчёт мониторинга','Manual monitoring recalculation');
    id('ClassLabel').textContent=L('Класс CMDBuild','CMDBuild class');
    id('EmptyLabel').textContent=L('Только карточки без основного Zabbix Host ID','Only cards without a main Zabbix Host ID');
    id('ConditionLabel').textContent=L('Условия отбора','Selection criteria');
    id('Find').textContent=L('Найти карточки','Find cards');
    id('HistoryTitle').textContent=L('История ручных пересчётов','Manual recalculation history');
    if (active) {
      renderConditions();
      if (id('Class').options.length) id('Class').options[0].text=L('Выберите класс','Select class');
      if (page) showPage();
      if (searching) searchProgress();
      void history();
    }
  }
  return {
    language, refreshClasses,
    bind() {
      id('Class').onchange=resetClass;
      id('Empty').onchange=()=>context.changed(false);
      id('Find').onclick=find;
      id('Refresh').onclick=history;
      const tree=id('Conditions');
      tree.onclick=event=>clickTree(event,context);
      tree.oninput=event=>inputTree(event,context);
      tree.onchange=event=>changeTree(event,context);
    },
    onView(view) {
      active=view==='cmdbuild';
      clearTimeout(journalTimer);
      if (!active) {
        ++journalVersion;
        context.changed(false);
        id('Jobs').replaceChildren();
        id('Details').replaceChildren();
        detailId=null;
        return;
      }
      refreshClasses();
      void history();
    }
  };
}
