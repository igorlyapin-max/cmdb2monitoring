import { randomUUID } from 'node:crypto';
import { conditionFields, matchesConditionExpression, validateCondition } from '../monitoring-ui-api/public/lib/condition-expression.js';
import { uuid } from './store.mjs';

const ttl=30*60_000;
const safeCode=err=>/^(manual|cmdb|pam|rules)_[a-z_]{1,60}$/.test(err?.message) ? err.message : 'manual_read_failed';
function reject(code,status=409) { throw Object.assign(Error(code),{code,status}); }

function specification(input) {
  const {className,fields,expression,onlyEmptyMainHostId}=input ?? {};
  if (typeof className!=='string' || !className || className.length>128 || typeof onlyEmptyMainHostId!=='boolean'
      || !fields || typeof fields!=='object' || Array.isArray(fields) || JSON.stringify(expression ?? '').length>32768)
    reject('manual_invalid_filter',400);
  const visit=(node,depth)=>{
    if (!node || depth>16 || (node.items && !Array.isArray(node.items))) reject('manual_invalid_filter',400);
    for (const child of node.items ?? []) visit(child,depth+1);
  };
  visit(expression,0);
  const condition={expression};
  if (validateCondition(condition).length) reject('manual_invalid_filter',400);
  const keys=conditionFields(condition);
  if (keys.length>64 || keys.length!==Object.keys(fields).length || keys.some(key=>
    !/^[a-zA-Z0-9_]+$/.test(key) || !Object.hasOwn(fields,key) || typeof fields[key]!=='string' ||
    !fields[key].startsWith(className+'.') || fields[key].length>1024 || fields[key].includes('..')))
    reject('manual_invalid_field',400);
  return {className,fields,expression,onlyEmptyMainHostId};
}

function matches(spec,preview) {
  if (spec.onlyEmptyMainHostId && preview.hostId) return false;
  if (Object.keys(spec.fields).some(key=>!Object.hasOwn(preview.values,key))) throw Error('manual_field_unreadable');
  return matchesConditionExpression({expression:spec.expression},key=>preview.values[key]);
}

export class ManualRuns {
  constructor(engine) {
    this.engine=engine;
    this.db=engine.store;
    this.now=engine.clock;
    this.nextCleanup=0;
    this.inFlight=null;
    this.cache=null;
  }
  async rules(job) {
    const snapshot=await this.engine.readSnapshot();
    const {rules}=snapshot;
    if (job && (job.source!==this.engine.source || snapshot.revision!==job.revision)) reject('manual_rules_changed');
    if (!this.engine.source || this.db.meta('source',this.engine.source)!==this.engine.source)
      reject('manual_source_mismatch');
    const route=rules.eventRoutingRules?.find(r=>r.eventType?.toLowerCase()==='update');
    if (!route || route.publish===false || route.method!=='host.update') reject('manual_update_disabled');
    if (!rules.hostProfiles?.some(p=>p.enabled!==false)) reject('manual_class_unavailable');
    return snapshot;
  }
  async create(input) {
    const spec=specification(input);
    const owner=input.initiator;
    if (typeof owner!=='string' || !owner.trim() || owner.length>256) reject('manual_invalid_owner',400);
    const {revision}=await this.rules();
    if (input.expectedRevision!=null && input.expectedRevision!==revision) reject('manual_rules_changed');
    if (this.db.get("SELECT 1 FROM manual_jobs WHERE status IN ('waiting','scanning')")) reject('manual_search_busy');
    const id=randomUUID();
    this.db.run(`INSERT INTO manual_jobs(id,owner,source,spec,revision,status,created)
      VALUES(?,?,?,?,?,'waiting',?)`,id,owner,this.engine.source,JSON.stringify(spec),revision,this.now());
    this.engine.log('Info','manual_search_requested',{operationId:id});
    return {id};
  }
  preview(id,owner,requireReady=false) {
    const job=this.db.get('SELECT * FROM manual_jobs WHERE id=? AND owner=?',id,owner);
    if (!job || job.status==='started' || (job.expires && job.expires<=this.now())) reject('manual_expired');
    if (requireReady && job.status!=='ready') reject('manual_not_ready');
    return job;
  }
  page(id,owner,limit,offset) {
    const {status,scanned,matched,expires,error,selection}=this.preview(id,owner);
    const items=this.db.all('SELECT card,preview,selected FROM manual_cards WHERE job=? ORDER BY card LIMIT ? OFFSET ?',
      id,limit,offset).map(row=>({...JSON.parse(row.preview),id:row.card,selected:Boolean(row.selected)}));
    const selected=this.selected(id);
    return {id,status,scanned,matched,expires,error,selection,selected,items,
      approvalRequired:selected>this.engine.settings.approvalThreshold,bulk:selected>this.engine.settings.bulkThreshold};
  }
  selected(id) {
    return this.db.get('SELECT count(*) n FROM manual_cards WHERE job=? AND selected=1',id).n;
  }
  select(id,input) {
    const job=this.preview(id,input.initiator,true);
    if (job.selection!==input.selection) reject('manual_selection_changed');
    if (typeof input.selected!=='boolean' || !(input.all===true || /^\d{1,20}$/.test(input.cardId)))
      reject('manual_invalid_selection',400);
    this.db.tx(()=>{
      const updated=this.db.run('UPDATE manual_cards SET selected=? WHERE job=? AND (? OR card=?)',
        Number(input.selected),id,Number(input.all===true),input.cardId ?? null);
      if (!updated.changes) reject('manual_invalid_selection',400);
      this.db.run('UPDATE manual_jobs SET selection=selection+1 WHERE id=?',id);
    });
    return {ok:true};
  }
  async verify(job) {
    return (await this.rules(job)).rules;
  }
  async start(id,input) {
    const db=this.db;
    const job=db.get('SELECT * FROM manual_jobs WHERE id=? AND owner=?',id,input.initiator);
    if (job?.status==='started') return {id};
    await this.verify(this.preview(id,input.initiator,true));
    const now=this.now();
    db.tx(()=>{
      const current=this.preview(id,input.initiator,true);
      if (input.selection!==current.selection || input.count!==this.selected(id)) reject('manual_selection_changed');
      if (!input.count || input.confirm!==true || (input.count>this.engine.settings.approvalThreshold && input.approveBulk!==true))
        reject('manual_confirm_required');
      const spec=JSON.parse(job.spec);
      db.run("INSERT INTO ops VALUES(?,?,?,'*','update',?,'manual','queued',NULL)",id,now,spec.className,randomUUID());
      db.run(`INSERT INTO tasks(op,c,id,path,due,first,status)
        SELECT job,?,card,'manual',?,?,'queued' FROM manual_cards WHERE job=? AND selected=1`,spec.className,now,now,id);
      db.checkManualConflict(id);
      db.run("UPDATE manual_jobs SET status='started',expires=NULL WHERE id=?",id);
      db.run('DELETE FROM manual_cards WHERE job=?',id);
    });
    this.engine.log('Info','manual_started',{operationId:id,count:input.count});
    return {id};
  }
  async plan(job) {
    const spec=JSON.parse(job.spec);
    const rules=await this.verify(job);
    const plan=await this.engine.graph.discover(rules,spec);
    if (!plan.roots.includes(spec.className)) reject('manual_class_unavailable');
    return {spec,plan};
  }
  async scan(job) {
    const {id}=job;
    const db=this.db;
    db.run("UPDATE manual_jobs SET status='scanning' WHERE id=?",id);
    try {
      const {spec,plan}=await this.plan(job);
      const add=db.db.prepare('INSERT OR IGNORE INTO manual_cards(job,card,preview) VALUES(?,?,?)');
      const progress=db.db.prepare('UPDATE manual_jobs SET scanned=scanned+1,matched=matched+? WHERE id=?');
      const batch=[];
      const read=async card=>{
        if (!/^\d{1,20}$/.test(card)) throw Error('manual_invalid_card');
        const projection=await this.engine.graph.project(plan,spec.className,card,this.engine.options);
        const preview=projection?.preview;
        const added=preview && matches(spec,preview) ? add.run(id,card,JSON.stringify(preview)).changes : 0;
        progress.run(added,id);
      };
      const flush=async()=>{
        const results=await Promise.allSettled(batch.splice(0).map(read));
        const failed=results.find(r=>r.status==='rejected');
        if (failed) throw failed.reason;
      };
      for await (const card of this.engine.graph.ids(spec.className)) {
        if (this.stopping) return;
        batch.push(card);
        if (batch.length>=this.engine.settings.concurrency) await flush();
      }
      await flush();
      await this.verify(job);
      db.run("UPDATE manual_jobs SET status='ready',expires=? WHERE id=?",this.now()+ttl,id);
      this.engine.log('Basic','manual_search_ready',{operationId:id});
    } catch (err) {
      db.run('DELETE FROM manual_cards WHERE job=?',id);
      db.run("UPDATE manual_jobs SET status='error',error=?,expires=? WHERE id=?",safeCode(err),this.now()+ttl,id);
      db.put('manualReadFailures',db.meta('manualReadFailures',0)+1);
      this.engine.log('Error','manual_search_failed',{operationId:id,code:safeCode(err)});
    }
  }
  status() {
    const row=this.db.get(`SELECT count(*) total,coalesce(sum(t.status='queued'),0) queued,
      coalesce(sum(t.status='applied'),0) applied,coalesce(sum(t.status='failed'),0) failed,
      coalesce(sum(t.status='skipped'),0) skipped,coalesce(sum(t.status IN ('sent','converted','processing')),0) waiting,
      coalesce(sum(t.status='queued' AND o.control='queued'),0) runnable
      FROM tasks t JOIN ops o ON t.op=o.id WHERE o.reason='manual'`);
    const active=Boolean(row.runnable || row.waiting);
    const last=this.db.get("SELECT time,finished FROM ops WHERE reason='manual' AND finished IS NOT NULL ORDER BY finished DESC LIMIT 1");
    return {...row,active,lastDurationSeconds:last ? (last.finished-last.time)/1000 : 0,
      error:active ? this.engine.transport.error || null : null};
  }
  needsKafka() {
    return Boolean(this.db.get(`SELECT 1 FROM ops o JOIN tasks t ON t.op=o.id WHERE o.reason='manual' AND o.finished IS NULL
      AND (t.status IN ('sent','converted','processing') OR (o.control='queued' AND t.status='queued')) LIMIT 1`));
  }
  journal(id,limit,offset) {
    if (id && !this.db.get("SELECT 1 FROM ops WHERE id=? AND reason='manual'",id)) reject('manual_not_found',404);
    const result=this.db.journal(id,limit,offset,this.now(),undefined,true);
    if (!id) result.error=this.status().error;
    if (!id) for (const item of result.items) {
      const job=this.db.get('SELECT owner,error,revision,spec,matched,scanned FROM manual_jobs WHERE id=?',item.id);
      Object.assign(item,{error:job.error,revision:job.revision,initiator:job.owner,filter:JSON.parse(job.spec),matched:job.matched,scanned:job.scanned});
    }
    return result;
  }
  async action(id,action) {
    if (!uuid(id) || !['retry','pause','resume','cancel'].includes(action)) reject('manual_invalid_action',400);
    const job=this.db.get("SELECT * FROM manual_jobs WHERE id=? AND status='started'",id);
    if (!job) reject('manual_not_found',404);
    if (action==='retry' || action==='resume') {
      if (job.error==='manual_rules_changed') reject(job.error);
      await this.verify(job);
      if (this.cache?.id===id) this.cache=null;
    }
    this.db.action(id,action,this.now());
    if (action==='cancel') this.db.put('manualStopped',this.db.meta('manualStopped',0)+1);
    this.engine.log('Info','manual_action',{operationId:id,action});
    return {ok:true};
  }
  async dispatch(item,spec,plan,job) {
    const {id,c,run}=item;
    const db=this.db;
    let publishing=false;
    const interrupted=()=>{
      const {control,error}=db.get('SELECT o.control,j.error FROM ops o JOIN manual_jobs j ON o.id=j.id WHERE o.id=?',job.id);
      if (!publishing && error && control==='queued') {
        db.tx(()=>{
          db.restoreRetries(run,this.now(),null,error);
          db.setRun(run,'failed',error,this.now());
        });
        return true;
      }
      if (!this.stopping && control==='queued') return false;
      db.run("UPDATE tasks SET status=?,run=NULL WHERE run=? AND status='processing'",control==='cancelled'?'cancelled':'queued',run);
      db.complete(job.id,this.now());
      return true;
    };
    try {
      const projection=await this.engine.graph.project(plan,c,id,this.engine.options);
      await this.verify(job);
      if (interrupted()) return;
      if (!projection || !matches(spec,projection.preview)) {
        const reason=projection?'manual_filter_changed':'root_missing';
        if (item.previousRun!=null) db.restoreRetries(run,this.now(),null,reason);
        else db.setRun(run,'skipped',reason,this.now());
        return;
      }
      publishing=true;
      await this.engine.transport.send({source:'cmdbuild',eventType:'update',className:c,entityType:c,entityId:id,
        triggerType:'manual',rulesRevision:job.revision,recalculationId:run,correlationId:item.correlationId,receivedAt:new Date(this.now()).toISOString(),
        payload:{...projection.payload,id,className:c}});
      db.run(`UPDATE tasks SET status='sent',reason=NULL,previousRun=NULL,partial=0,due=?
        WHERE run=? AND status='processing'`,this.now(),run);
      this.engine.log('Verbose','manual_sent',{operationId:job.id,recalculationId:run});
    } catch (error) {
      if (interrupted()) return;
      const code=publishing ? 'dispatch_failed' : safeCode(error);
      if (!publishing && error.status===409) {
        db.tx(()=>{
          db.stopManual(job.id,code,this.now());
          db.restoreRetries(run,this.now(),null,code);
          db.setRun(run,'failed',code,this.now());
        });
      } else {
        if (!publishing)
          db.put('manualReadFailures',db.meta('manualReadFailures',0)+1);
        db.failure(item,this.now(),code);
      }
      this.engine.log('Error','manual_dispatch_failed',{operationId:job.id,code});
    }
  }
  async tick() {
    const db=this.db;
    const now=this.now();
    if (now>=this.nextCleanup) {
      db.run('DELETE FROM manual_jobs WHERE expires<=?',now);
      if (!this.engine.settings.enabled) { db.expire(now,true); db.clean(now); }
      this.nextCleanup=now+60000;
    }
    if (!this.inFlight) {
      const pending=db.get("SELECT * FROM manual_jobs WHERE status='waiting' ORDER BY created LIMIT 1");
      if (pending) this.inFlight=this.scan(pending).finally(()=>{this.inFlight=null;});
    }
    const e=this.engine;
    if (!e.transport.connected || now<e.nextDispatch || this.stopping) return;
    const job=db.get(`SELECT j.*,o.correlationId FROM manual_jobs j JOIN ops o ON o.id=j.id
      WHERE o.control='queued' AND o.finished IS NULL AND EXISTS
      (SELECT 1 FROM tasks WHERE op=j.id AND status='queued' AND due<=?) ORDER BY o.time LIMIT 1`,now);
    if (!job) return;
    let snapshot=this.cache;
    if (job.error) return;
    try {
      if (snapshot?.id!==job.id) {
        snapshot={id:job.id,...await this.plan(job)};
        this.cache=snapshot;
      } else await this.verify(job);
    } catch(error) {
      const reason=safeCode(error);
      if (db.get('SELECT control FROM ops WHERE id=?',job.id)?.control!=='queued') return;
      db.tx(()=>db.stopManual(job.id,reason,this.now()));
      this.engine.log('Error','manual_dispatch_failed',{operationId:job.id,code:reason});
      return;
    }
    const cfg=e.settings;
    const rate=e.transport.lag>cfg.lagThreshold ? Math.max(1,Math.floor(cfg.rate/4)) : cfg.rate;
    const rows=db.all(`SELECT t.* FROM tasks t JOIN ops o ON o.id=t.op WHERE t.op=? AND t.status='queued'
      AND o.control='queued' AND t.due<=? ORDER BY t.first LIMIT ?`,job.id,now,Math.min(cfg.batchSize,cfg.concurrency,rate));
    if (!rows.length) return;
    const items=db.tx(()=>rows.map(row=>{
      const run=randomUUID();
      db.run("UPDATE tasks SET status='processing',run=? WHERE op=? AND c=? AND id=?",run,row.op,row.c,row.id);
      return {...row,correlationId:job.correlationId,run,rows:[row]};
    }));
    e.nextDispatch=this.now()+Math.ceil(1000*items.length/rate);
    e.manualTurn=false;
    const {spec,plan}=snapshot;
    await Promise.all(items.map(item=>this.dispatch(item,spec,plan,job)));
  }
}
