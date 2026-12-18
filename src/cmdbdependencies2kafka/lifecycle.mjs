import {randomUUID} from 'node:crypto';
import {digest,invalid,uuid} from './store.mjs';

const hash = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const label = value => typeof value==='string' && value.length>0 && value.length<=255 && !/[\x00-\x1f]/.test(value);
const stale = () => { throw Object.assign(Error('Заявка устарела. Повторите пересчёт.'),{status:409}); };
const ttl = 10*60_000;

export class Lifecycle {
  constructor(engine) {
    this.engine=engine;
    this.db=engine.store;
    this.now=engine.clock;
    // Never reuse an authorization based on the old index-only fingerprint.
    for (const row of this.db.all("SELECT * FROM lifecycle WHERE status IN ('pending','approved','sent') AND fingerprint NOT LIKE 'v2:%'"))
      this.transition(row,'stale');
  }
  pending() { return this.db.get("SELECT count(*) n FROM lifecycle WHERE status='pending'").n; }
  page(offset) {
    const items=this.db.all(`SELECT operationId,className,card,profile,hostId,host,reason,status,created,updated,initiator,revision
      FROM lifecycle ORDER BY status='pending' DESC,updated DESC,operationId LIMIT 51 OFFSET ?`,offset);
    return {items:items.slice(0,50),more:items.length>50,pending:this.pending()};
  }
  needsKafka() {
    return Boolean(this.db.get("SELECT 1 FROM lifecycle WHERE status IN ('approved','sent','executing')"));
  }
  transition(row,status,extra={}) {
    const result=this.db.run(`UPDATE lifecycle SET status=?,updated=?,approval=coalesce(?,approval),
      initiator=coalesce(?,initiator),claim=coalesce(?,claim) WHERE operationId=? AND status=?`,
      status,this.now(),extra.approval ?? null,extra.initiator ?? null,extra.claim ?? null,row.operationId,row.status);
    if (!result.changes) stale();
    if (['stale','failed','cancelled','uncertain'].includes(status)) this.db.put('lifecycleRefused',this.db.meta('lifecycleRefused',0)+1);
    this.engine.log('Info','lifecycle_decision',{operationId:row.operationId,status,reason:row.reason});
  }
  async snapshot(row) {
    const {rules}=await this.engine.manual.rules(row);
    const profile=rules.hostProfiles.find(p=>p.enabled!==false && p.name===row.profile);
    if (!profile || (profile.hostLifecycle?.onNoMatch ?? rules.hostLifecycle?.onNoMatch)!=='delete') stale();
    const spec={approval:true,className:row.className,fields:{},expression:{operator:'always'},onlyEmptyMainHostId:false};
    const plan=await this.engine.graph.discover(rules,spec);
    const projection=await this.engine.graph.project(plan,row.className,row.card,this.engine.options);
    await this.engine.manual.rules(row);
    if (!projection) stale();
    const fingerprint='v2:'+digest([projection.hash,projection.payload]);
    if (row.fingerprint && row.fingerprint!==fingerprint) stale();
    return {fingerprint,payload:projection.payload};
  }
  async verify(row) {
    try { return await this.snapshot(row); }
    catch (err) {
      this.transition(row,err.status===409?'stale':'failed');
      stale();
    }
  }
  async command(command,input) {
    if (!hash(input?.operationId)) invalid('Invalid operation');
    const db=this.db;
    if (command==='approve' || command==='cancel') {
      if (!label(input.initiator)) invalid('Invalid initiator');
      const row=db.get("SELECT * FROM lifecycle WHERE operationId=? AND status='pending'",input.operationId);
      if (!row) stale();
      if (command==='cancel') return this.transition(row,'cancelled',{initiator:input.initiator});
      await this.verify(row);
      return this.transition(row,'approved',{initiator:input.initiator,approval:randomUUID()});
    }
    const {operationId,revision,reason,identity,className,card,profile,hostId,host,approval}=input;
    if (!hash(revision) || !/^v1:[a-f0-9]{64}$/.test(identity) || ![className,profile,host].every(label)
        || ![card,hostId].every(value=>typeof value==='string' && /^[1-9]\d{0,19}$/.test(value))
        || !['profile_condition_failed','no_template_rule_matched'].includes(reason)) invalid('Invalid host');
    if (command==='propose') {
      const source=this.engine.source;
      if (db.get('SELECT 1 FROM lifecycle WHERE operationId=?',operationId)) return;
      const {fingerprint}=await this.snapshot({source,revision,className,card,profile});
      db.tx(()=>{
        if (db.get('SELECT 1 FROM lifecycle WHERE operationId=?',operationId)) return;
        for (const old of db.all("SELECT * FROM lifecycle WHERE identity=? AND status IN ('pending','approved','sent')",identity))
          this.transition(old,'stale');
        db.run(`INSERT INTO lifecycle(operationId,source,identity,className,card,profile,hostId,host,reason,revision,
          fingerprint,status,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
          operationId,source,identity,className,card,profile,hostId,host,reason,revision,fingerprint,this.now(),this.now());
      });
      this.engine.log('Info','lifecycle_pending',{operationId,reason});
      return;
    }
    if (!uuid(approval)) stale();
    const row=db.get('SELECT * FROM lifecycle WHERE approval=?',approval);
    if (!row || Object.entries({revision,reason,identity,className,card,profile,hostId,host}).some(([k,v])=>row[k]!==v)) stale();
    // Compare-and-set consumes a confirmation once, even on concurrent Kafka deliveries.
    if (command==='claim') {
      if (row.status!=='sent' || this.now()-row.updated>ttl) stale();
      await this.verify(row);
      return this.transition(row,'executing',{claim:operationId});
    }
    if (operationId!==row.claim || !['done','failed'].includes(command)) stale();
    if (row.status===command) return;
    if (row.status!=='executing' && row.status!=='uncertain') stale();
    this.transition(row,command);
  }
  receive(kind,value) {
    const row=this.db.get('SELECT * FROM lifecycle WHERE approval=?',value.recalculationId);
    if (!row) return false;
    if (kind==='result' && ['executing','uncertain'].includes(row.status) &&
        value.operationId===row.claim && value.rulesRevision===row.revision &&
        value.sourceClass===row.className && value.sourceCardId===row.card && value.hostProfile===row.profile &&
        value.lifecycleAction==='delete' && value.lifecycleReason===row.reason && value.method==='host.delete') {
      if (value.success===true && value.lifecycleOutcome==='deleted' && value.zabbixHostId===row.hostId)
        this.transition(row,'done');
      else if (row.status==='executing' && value.lifecycleOutcome==='uncertain')
        this.transition(row,'uncertain');
    }
    if (row.status==='sent') {
      if (kind==='summary' && value.reasons?.length) this.transition(row,'stale');
      else if (kind==='result' && value.success===false) this.transition(row,'failed');
    }
    return true;
  }
  async tick() {
    for (const old of this.db.all("SELECT * FROM lifecycle WHERE status IN ('approved','sent','executing') AND updated<?",this.now()-ttl))
      this.transition(old,old.status==='executing'?'uncertain':'failed');
    if (!this.engine.transport.connected) return;
    const row=this.db.get("SELECT * FROM lifecycle WHERE status='approved' ORDER BY updated LIMIT 1");
    if (!row) return;
    try {
      const {payload}=await this.verify(row);
      this.transition(row,'sent');
      await this.engine.transport.send({source:'cmdbuild',eventType:'update',entityType:row.className,className:row.className,
        entityId:row.card,triggerType:'manual',rulesRevision:row.revision,recalculationId:row.approval,
        approvalProfile:row.profile,correlationId:randomUUID(),receivedAt:new Date(this.now()).toISOString(),
        payload:{...payload,id:row.card,className:row.className}});
    } catch {
      const current=this.db.get('SELECT * FROM lifecycle WHERE operationId=?',row.operationId);
      if (current?.status==='sent') this.transition(current,'failed');
      this.engine.log('Error','lifecycle_dispatch_failed',{operationId:row.operationId});
    }
  }
}
