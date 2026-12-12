import { randomUUID } from 'node:crypto';
import { digest,edgeRevision } from './store.mjs';

const iso = time => time ? new Date(time).toISOString() : null;
const uuid = /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const safeError = error => /^(?:cmdb_|rules_|kafka_|source_)[a-z0-9_]{1,64}$/.test(error?.message)
  ? error.message : 'index_sync_failed';

export class Engine {
  constructor({store, graph, transport, rules, source, bindingClass, log = () => {}, clock = Date.now}) {
    Object.assign(this,{store,graph,transport,rules,source,bindingClass,log,clock});
    this.counters = {events:0,merged:0,ignored:0,cycles:0,runs:0,duration:0,retries:0,dlqFailures:0};
    this.nextDead = 0;
    this.dlqError = store.meta('dlqError');
    this.nextPoll = this.nextDispatch = this.nextCleanup = 0;
    this.epoch = 0;
    this.requested = null;
    this.error = store.meta('error');
  }
  get settings() { return this.store.settings; }
  get options() { return {excludedFields:this.settings.excludedFields, concurrency:this.settings.concurrency}; }
  active() { return new Set(this.store.candidates().filter(c=>c.enabled).map(c=>c.className)); }
  status() {
    const db = this.store;
    const lastSync = db.meta('lastSync');
    const error = this.error || (this.settings.enabled && (this.transport.error ||
      (!this.transport.connected && 'kafka_connecting'))) || null;
    const state = this.scanning || this.requested ? 'building' : !this.settings.enabled ? 'disabled'
      : error ? 'error' : !lastSync ? 'missing' : !this.plan || this.requested ||
        this.clock()-lastSync>this.settings.syncMinutes*120000 ? 'stale' : 'ready';
    return {available:true, settings:this.settings,candidates:db.candidates(),cycles:db.meta('cycles',[]),
      index:{state,...db.stats(),lastSync:iso(lastSync),lastBuild:iso(db.meta('lastBuild')),error,
        consumerReady:this.transport.connected,dlqError:this.dlqError,
        exclusionWarnings:db.meta('exclusionWarnings',[]),
        lag:this.transport.lag || 0, inbox:db.get('SELECT count(*) n FROM inbox WHERE event IS NOT NULL').n}};
  }
  request(type) {
    if (this.requested !== 'rebuild') this.requested = type;
    this.epoch++;
    this.nextPoll = 0;
  }
  configure(patch) {
    const before = this.settings;
    this.store.configure(patch);
    if (before.enabled !== this.settings.enabled || digest(before.excludedFields)!==digest(this.settings.excludedFields)) {
      if (this.settings.enabled) this.request('sync');
      else {
        this.epoch++;
        this.requested = null;
        this.plan = null;
      }
    }
  }
  decide(entries) {
    this.store.decide(entries);
    if (this.settings.enabled) this.request('sync');
  }
  async reconcile() {
    const db = this.store;
    const epoch = this.epoch;
    const request = this.requested;
    this.requested = null;
    const rules = await this.rules();
    const revision = digest([rules,this.settings.excludedFields]);
    const now = this.clock();
    const full = request === 'rebuild' || !db.meta('lastBuild') || now-db.meta('lastBuild')>=this.settings.rebuildHours*3600000;
    if (!request && this.plan && !full && !this.error && db.meta('revision')===revision &&
        now-db.meta('lastSync')<this.settings.syncMinutes*60000) return;
    this.scanning = true;
    try {
      if (!this.source || (db.meta('source') && db.meta('source') !== this.source)) throw Error('source_identity_mismatch');
      const plan = await this.graph.discover(rules);
      if (epoch !== this.epoch) return;
      const excluded = new Set(this.settings.excludedFields.map(name=>name.toLowerCase()));
      const warnings = new Set();
      for (const mapping of plan.mappings || []) {
        for (const field of mapping.fields) {
          if ([field.key,field.payloadKey,field.leaf?.name,...field.steps.map(step=>step.name)]
              .some(name=>name && excluded.has(name.toLowerCase()))) warnings.add(field.path);
        }
      }
      db.tx(()=>{
        db.put('source',this.source);
        db.put('candidates',plan.candidates.map(item=>({...item,signature:digest([this.source,item.className,item.paths,item.roots])})));
        db.put('cycles',plan.cycles);
        db.put('exclusionWarnings',[...warnings]);
      });
      this.counters.cycles += plan.cycles.length;
      if (!this.settings.enabled) return;
      db.beginScan();
      if (plan.candidates.length) {
        for await (const projection of this.graph.scan(plan,this.options)) {
          if (epoch !== this.epoch) return;
          db.replaceRoot(projection.className,String(projection.id),projection,true);
        }
      }
      if (epoch !== this.epoch) return;
      if (digest([await this.rules(),this.settings.excludedFields])!==revision) {
        this.request('rebuild');
        return;
      }
      db.finishScan(this.active(),revision,full,this.clock());
      this.plan = plan;
      this.log('Basic','index_synchronized',{full,cycles:plan.cycles.length,classes:plan.candidates.length});
    } finally { this.scanning = false; }
  }
  // Kafka offsets may be acknowledged after this synchronous durable handoff.
  receive(kind,key,value) {
    const db = this.store;
    const now = this.clock();
    if (kind==='summary' || kind==='result') {
      if (uuid.test(value?.recalculationId)) db.outcome(value.recalculationId,value,kind==='summary',now);
      return;
    }
    this.counters.events++;
    const related = kind==='related';
    const className = related ? value?.className : value?.payload?.className ?? value?.entityType;
    const cardId = String(related ? value?.id ?? '' : value?.entityId ?? value?.payload?.id ?? '');
    if ((related ? value?.triggerType!=='related' : value?.triggerType && value.triggerType!=='direct')
        || typeof className!=='string' || className===this.bindingClass || !className || className.length>128
        || !/^\d{1,20}$/.test(cardId) || !['create','update','delete'].includes(value.eventType)) {
      this.counters.ignored++;
      return;
    }
    const event = {kind,className,cardId,eventType:value.eventType,
      correlationId:uuid.test(value.correlationId) && /[1-9a-f]/i.test(value.correlationId) ? value.correlationId : randomUUID()};
    if (!db.run('INSERT OR IGNORE INTO inbox(k,time,event) VALUES(?,?,?)',key,now,JSON.stringify(event)).changes)
      this.counters.ignored++;
  }
  async processInbox() {
    const db = this.store;
    const enabled = this.active();
    const epoch = this.epoch;
    const entries = db.all('SELECT * FROM inbox WHERE event IS NOT NULL AND due<=? ORDER BY rowid LIMIT ?',
      this.clock(),this.settings.batchSize);
    const processed=new Set();
    for (const {k,event,attempt} of entries) {
      const input = JSON.parse(event);
      const {className,cardId,eventType,kind} = input;
      const related=kind==='related' && enabled.has(className);
      const key=JSON.stringify([className,cardId]);
      if (related && processed.has(key)) {
        this.counters.merged++;
        db.run('UPDATE inbox SET event=NULL WHERE k=?',k);
        continue;
      }
      let update;
      try {
        if (related) {
          const owners=db.all('SELECT DISTINCT c,id FROM edges WHERE related=? AND rid=?',className,cardId);
          db.beginScan();
          for await (const item of this.projectOwners(owners)) {
            if (epoch!==this.epoch) return;
            db.replaceRoot(item.className,String(item.id),item,true);
          }
          // A missing link can be a move to a previously unknown owner. Only
          // a complete scan can evaluate the combined fan-out safely.
          if (db.get(`SELECT 1 FROM edges e WHERE related=? AND rid=? AND NOT EXISTS
              (SELECT 1 FROM stagedEdges s WHERE s.c=e.c AND s.id=e.id AND s.related=e.related
              AND s.rid=e.rid AND s.path=e.path) LIMIT 1`,className,cardId)) {
            this.request('sync');
            return;
          }
        }
        if (kind==='root' && this.plan.roots.includes(className) && this.plan.candidates.length)
          update = eventType==='delete' ? null : await this.graph.project(this.plan,className,cardId,this.options);
      } catch (err) {
        if (attempt+1<this.settings.attempts) {
          this.counters.retries++;
          db.run('UPDATE inbox SET attempt=attempt+1,due=? WHERE k=?',
            this.clock()+Math.min(3600000,this.settings.retrySeconds*1000*2**attempt),k);
        } else {
          db.tx(()=>{
            db.run('INSERT OR IGNORE INTO dead VALUES(?,?)',k,JSON.stringify({...input,reason:safeError(err)}));
            db.run('UPDATE inbox SET event=NULL WHERE k=?',k);
          });
        }
        continue;
      }
      if (epoch!==this.epoch) return;
      db.tx(()=>{
        if (related) {
          const result=db.finishRelated(input,this.clock());
          if (result.needsScan) {
            this.request('sync');
            return;
          }
          processed.add(key);
          if (result.ignored) this.counters.ignored++;
          if (result.merged) this.counters.merged++;
          this.log(result.edges>this.settings.bulkThreshold?'Warn':'Basic','related_event',
            {...result,correlationId:input.correlationId});
        } else if (update!==undefined) db.replaceRoot(className,cardId,update);
        else this.counters.ignored++;
        db.run('UPDATE inbox SET event=NULL WHERE k=?',k);
      });
      if (epoch!==this.epoch) return;
    }
  }
  async *projectOwners(owners) {
    if (this.graph.projectMany) {
      yield* this.graph.projectMany(this.plan,owners,this.options);
      return;
    }
    for (const {c,id} of owners) {
      const item=await this.graph.project(this.plan,c,id,this.options);
      if (item) yield item;
    }
  }
  async dispatch(item,enabled,epoch) {
    const {run,c,id,rows} = item;
    const db = this.store;
    const start = this.clock();
    const stop = () => {
      if (epoch===this.epoch && !db.get(`SELECT 1 FROM tasks t JOIN ops o ON t.op=o.id
        WHERE t.run=? AND o.control!='queued'`,run)) return false;
      db.tx(()=>{
        for (const {op} of rows) {
          const cancelled = db.get('SELECT control FROM ops WHERE id=?',op).control==='cancelled';
          db.run('UPDATE tasks SET status=?,run=NULL WHERE op=? AND run=?',cancelled?'cancelled':'queued',op,run);
          if (cancelled) db.complete(op,this.clock());
        }
      });
      return true;
    };
    try {
      const active = rows.filter(row=> (row.causes ? JSON.parse(row.causes) : [row.className])
        .some(name=>enabled.has(name)));
      if (!active.length || !this.plan.roots.includes(c))
        return db.setRun(run,'skipped','class_disabled',this.clock());
      const projection = await this.graph.project(this.plan,c,id,this.options);
      if (stop()) return;
      const observed=db.get('SELECT hash FROM roots WHERE c=? AND id=?',c,id);
      const revision=projection && edgeRevision(projection);
      if (projection && observed && observed.hash!==revision && active.some(row=>row.version)) {
        // The object changed after approval. Reconcile before publishing a
        // newer revision that might itself be part of a mass change.
        this.request('sync');
        stop();
        return;
      }
      // Compare only the initiating edges. An unrelated business edit on another
      // class must not turn a host-id writeback into a recalculation.
      const changed = active.some(row=>{
        if (row.version) return row.version===revision;
        if (row.eventType==='sync' || ['manual_retry','relation_changed'].includes(row.reason)) return true;
        const previous = db.all('SELECT path,hash FROM edges WHERE c=? AND id=? AND related=? AND rid=? ORDER BY path',
          c,id,row.className,row.cardId);
        const current = (projection?.edges || []).filter(e=>e.className===row.className && String(e.id)===row.cardId);
        return previous.length!==current.length ||
          previous.some(edge=>!current.some(e=>e.path===edge.path && e.hash===edge.hash));
      });
      if (!projection || !changed) {
        if (!projection) db.tx(()=>db.replaceRoot(c,id,null));
        return db.setRun(run,'skipped',projection?'unchanged':'root_missing',this.clock());
      }
      const correlationId = active[0].correlationId;
      await this.transport.send({source:'cmdbuild',eventType:'update',entityType:c,className:c,entityId:id,
        triggerType:'dependency',recalculationId:run,correlationId,receivedAt:iso(this.clock()),
        payload:{...projection.payload,className:c,id}});
      db.tx(()=>{
        db.replaceRoot(c,id,projection);
        db.run(`UPDATE tasks SET status=CASE WHEN status='processing' THEN 'sent' ELSE status END,
          reason=NULL,due=? WHERE run=? AND status IN ('processing','converted')`,this.clock(),run);
      });
      this.log('Verbose','recalculation_sent',{recalculationId:run,correlationId,merged:rows.length-1});
    } catch {
      if (stop()) return;
      this.counters.retries++;
      db.failure(item,this.clock());
      this.log('Error','recalculation_failed',{recalculationId:run});
    } finally {
      this.counters.runs++;
      this.counters.merged+=rows.length-1;
      this.counters.duration+=(this.clock()-start)/1000;
    }
  }
  flushDead() {
    if (this.deadSending || this.clock()<this.nextDead) return;
    const db=this.store;
    const row=db.get('SELECT * FROM dead ORDER BY rowid LIMIT 1');
    if (!row) return;
    this.deadSending=(async()=>{
      try {
        await this.transport.dead(row.k,JSON.parse(row.event));
        db.run('DELETE FROM dead WHERE k=?',row.k);
        if (this.dlqError) db.put('dlqError',null);
        this.dlqError=null;
      } catch {
        this.counters.dlqFailures++;
        this.nextDead=this.clock()+this.settings.retrySeconds*1000;
        this.dlqError='kafka_dlq_failed';
        db.put('dlqError',this.dlqError);
        this.log('Error','dlq_publish_failed',{code:this.dlqError});
      }
    })().finally(()=>{this.deadSending=null;});
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const db = this.store;
      const now = this.clock();
      const cfg = this.settings;
      if (!cfg.enabled && !this.requested) return;
      if (cfg.enabled && this.transport.connected) this.flushDead();
      if (cfg.enabled && now>=this.nextCleanup) {
        for (const {run} of db.all("SELECT DISTINCT run FROM tasks WHERE status IN ('sent','converted') AND due<?",now-3600000))
          db.setRun(run,'failed','result_timeout',now);
        db.clean(now);
        this.nextCleanup=now+60000;
      }
      if (now>=this.nextPoll) {
        this.nextPoll=now+15000;
        await this.reconcile();
        if (this.error) db.put('error',null);
        this.error = null;
      }
      if (!this.settings.enabled || this.requested || !this.plan || this.error) return;
      await this.processInbox();
      if (this.requested || !this.settings.enabled || !this.transport.connected) return;
      if (this.requested || this.clock()<this.nextDispatch) return;
      const epoch = this.epoch;
      const rate = this.transport.lag>cfg.lagThreshold ? Math.max(1,Math.floor(cfg.rate/4)) : cfg.rate;
      const items = db.claim(this.clock(),Math.min(cfg.concurrency,cfg.batchSize,rate));
      if (!items.length) return;
      this.nextDispatch = this.clock()+Math.ceil(1000*items.length/rate);
      const enabled = this.active();
      await Promise.all(items.map(item=>this.dispatch(item,enabled,epoch)));
    } catch (error) {
      this.error = safeError(error);
      this.store.put('error',this.error);
      this.log('Error','index_error',{code:this.error});
    } finally { this.busy = false; }
  }
}
