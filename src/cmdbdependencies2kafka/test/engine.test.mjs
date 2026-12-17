import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Store } from '../store.mjs';
import { Engine } from '../engine.mjs';
import { createApi,metrics } from '../http.mjs';
import { kafkaConfig } from '../transport.mjs';

const related = {className:'IP',id:'44',eventType:'update',triggerType:'related'};
const projection = (id='1',hash='a',linked=true)=>({className:'CI',id,hash,payload:{code:'host'+id},
  edges:linked?[{className:'IP',id:'44',path:'CI.IP.Code',hash}]:[]});

function manifest({recalculationId},published,reasons=[]) {
  return {recalculationId,attemptId:randomUUID(),requestIds:Array.from({length:published},()=>randomUUID()),
    published,skipped:reasons.length,reasons};
}
function receipt({recalculationId,attemptId,requestIds},index,success=true) {
  return {recalculationId,attemptId,requestId:requestIds[index],success};
}

function fixture(t) {
  let now=1700000000000;
  const db = new Store(':memory:');
  t.after(()=>db.db.close());
  const plan = {candidates:[{className:'IP',roots:['CI'],paths:['CI.IP.Code']}],roots:['CI'],cycles:[]};
  const cards = new Map([['1',projection()]]);
  const sent = [];
  const graph = {
    discover:async()=>plan,scan:async function*(){yield* cards.values();},
    project:async(_,c,id)=>cards.get(id)??null
  };
  const transport = {connected:true,send:async value=>sent.push(value),dead:async()=>{}};
  const engine = new Engine({store:db,graph,transport,source:'test',clock:()=>now,rules:async()=>({})});
  const advance = async(ms=0)=>{now+=ms;await engine.tick();};
  const decide = async()=>{
    engine.decide([{...db.candidates()[0],enabled:true}]);
    await advance();
  };
  const start = async()=>{
    engine.configure({enabled:true});
    await advance();
    assert.equal(engine.status().index.state,'ready');
    await decide();
  };
  return {engine,db,graph,transport,plan,cards,sent,advance,start,decide,
    operations:()=>db.journal(null,50,0,now).items};
}

test('oversize lists are rejected before settings or decisions are stored', t => {
  const {db} = fixture(t);
  const before = db.settings;
  assert.throws(() => db.configure({excludedFields: Array(513).fill('Field')}), {status:400});
  assert.throws(() => db.decide(Array(1001).fill({})), /1000/);
  assert.deepEqual(db.settings, before);
  assert.deepEqual(db.meta('decisions', []), []);
});

test('default off, discovery only, changed paths require explicit new decision, obsolete class is unused',async t=>{
  const {engine,plan,start,advance,db,sent}=fixture(t);
  await advance();
  assert.equal(engine.status().index.state,'disabled');
  assert.deepEqual(db.candidates(),[]);
  engine.request('sync');
  await advance();
  assert.equal(db.candidates()[0].status,'new');
  assert.equal(db.stats().entities,0);
  await start();
  const old = db.candidates()[0];
  assert.equal(old.status,'enabled');
  plan.candidates[0].paths.push('CI.OtherIP.Code');
  plan.cycles.push('CI -> IP -> CI');
  engine.request('rebuild');
  await advance();
  assert.equal(db.candidates()[0].status,'changed');
  assert.throws(()=>engine.decide([old]),{status:409});
  assert.throws(()=>engine.decide([{...old,enabled:1}]),{status:400});
  assert.match(metrics(engine),/dependency_cycles_total 1/);
  plan.candidates=[];
  engine.request('sync');
  await advance();
  assert.equal(db.candidates()[0].status,'unused');
  assert.equal(sent.length,0);
});

test('stable Kafka handoff, debounce, no recursive triggers, multi-profile result join in either order',async t=>{
  const {engine,start,cards,advance,operations,sent}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  for (const key of ['a','a','b']) engine.receive('related',key,related);
  await advance();
  await advance(4999);
  assert.equal(sent.length,0);
  await advance(1);
  assert.equal(sent.length,1);
  const event = sent[0];
  assert.equal(event.eventType,'update');
  assert.equal(event.payload.className,'CI');
  assert.equal(event.entityId,'1');
  assert.match(event.correlationId,/^[a-f0-9-]{36}$/);
  assert.equal(operations().length,1);
  assert.equal(engine.counters.merged,1);
  engine.receive('root','own',event);
  const {recalculationId} = event;
  const attemptId=randomUUID(), requestIds=[randomUUID(),randomUUID()];
  const a={recalculationId,attemptId,requestId:requestIds[0],success:true,hostProfile:'A'};
  engine.receive('result','r1',a);
  engine.receive('summary','s',{recalculationId,attemptId,requestIds,published:2,skipped:0,reasons:[]});
  engine.receive('result','r1',a);
  assert.equal(operations()[0].status,'converted');
  engine.receive('result','r2',{...a,requestId:requestIds[1],hostProfile:'B'});
  assert.ok(operations().every(op=>op.processed===1 && op.status==='completed'));
  await advance(35000);
  assert.equal(sent.length,1);
});

test('old and new owners recalculated by reconciliation; a failed scan never replaces the last good index',async t=>{
  const {engine,graph,start,db,cards,advance,sent}=fixture(t);
  await start();
  cards.set('1',projection('1','b',false));
  cards.set('2',projection('2','c'));
  const original = graph.scan;
  graph.scan=async function*(){yield cards.get('2');throw Error('secret credentials');};
  engine.request('sync');
  await advance();
  assert.equal(engine.status().index.error,'index_sync_failed');
  assert.equal(db.get('SELECT id FROM edges').id,'1');
  graph.scan=original;
  engine.request('sync');
  await advance();
  assert.equal(db.get('SELECT id FROM edges').id,'2');
  await advance(5000);
  assert.deepEqual(sent.map(e=>e.entityId).sort(),['1','2']);
  assert.ok(sent.every(e=>e.eventType==='update'));
});

test('technical changes, root delete, disabled mode and missing roots never issue host.delete',async t=>{
  const {engine,start,db,cards,advance,sent,operations}=fixture(t);
  await start();
  engine.receive('related','1',related);
  await advance();
  engine.configure({enabled:false});
  await advance(6000);
  assert.equal(db.stats().queued,0);
  engine.configure({enabled:true});
  await advance();
  assert.equal(operations().length,0);
  assert.equal(engine.counters.ignored,1);
  engine.receive('related','2',{...related,eventType:'delete'});
  cards.clear();
  await advance();
  await advance(5000);
  assert.equal(db.stats().edges,0);
  assert.equal(sent.length,0);
});

test('approval before all 15000 tasks, pause/resume, lag throttle, cancel remaining tasks',async t=>{
  const {db,engine,transport,start,advance,sent,operations,graph}=fixture(t);
  await start();
  graph.project=async(_,c,id)=>projection(id,'b');
  const now=engine.clock();
  const rows = Array.from({length:15000},(_,i)=>({c:'CI',id:String(i+1),path:'CI.IP.Code'}));
  const op=db.tx(()=>db.schedule({...related,cardId:related.id},rows,now));
  const repeat=db.tx(()=>db.schedule({...related,eventType:'sync',cardId:related.id},rows,now+1000));
  assert.equal(repeat,op);
  assert.equal(db.stats().pending,1);
  await advance(31000);
  assert.equal(sent.length,0);
  assert.equal(operations()[0].found,15000);
  assert.equal(operations()[0].status,'pending');
  db.action(op,'start',now);
  db.action(op,'pause',now);
  await advance();
  assert.equal(sent.length,0);
  db.action(op,'resume',now);
  transport.lag=2000;
  await advance();
  assert.equal(sent.length,5);
  await advance(999);
  assert.equal(sent.length,5);
  db.action(op,'cancel',engine.clock());
  await advance(5000);
  assert.equal(db.stats().queued,0);
  assert.equal(sent.length,5);
});

test('manual retry after writer failure must bypass the already published hash',async t=>{
  const {engine,start,db,cards,advance,sent,operations}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','1',related);
  await advance();
  await advance(5000);
  const {recalculationId} = sent[0];
  const attemptId=randomUUID(), requestId=randomUUID();
  engine.receive('summary','1',{recalculationId,attemptId,requestIds:[requestId],published:1,skipped:0,reasons:[]});
  engine.receive('result','2',{recalculationId,attemptId,requestId,success:false});
  const op=operations()[0];
  assert.equal(op.status,'failed');
  db.action(op.id,'retry',engine.clock());
  await advance(1000);
  assert.equal(sent.length,2);
  assert.notEqual(sent[1].recalculationId,recalculationId);
});

test('upgrade retains paused tasks and decisions without treating old receipts as acknowledgments',t=>{
  const dir=mkdtempSync(join(tmpdir(),'c2m-migration-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'old.sqlite');
  const old=new DatabaseSync(file);
  const op=randomUUID(),run=randomUUID();
  old.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
    CREATE TABLE ops(id TEXT PRIMARY KEY,time INTEGER,className TEXT,cardId TEXT,eventType TEXT,
      correlationId TEXT,reason TEXT,control TEXT,finished INTEGER);
    CREATE TABLE tasks(op TEXT REFERENCES ops(id) ON DELETE CASCADE,c TEXT,id TEXT,path TEXT,
      due INTEGER,first INTEGER,status TEXT,reason TEXT,attempt INTEGER DEFAULT 0,run TEXT,merged INTEGER DEFAULT 0,
      PRIMARY KEY(op,c,id));
    CREATE TABLE outcomes(run TEXT,profile TEXT,result TEXT,PRIMARY KEY(run,profile));
    INSERT INTO meta VALUES('candidates','[{"className":"IP","signature":"key"}]');
    INSERT INTO meta VALUES('decisions','[{"className":"IP","signature":"key","enabled":true}]');
    INSERT INTO ops VALUES('${op}',1,'IP','44','update','corr','related_card','paused',NULL);
    INSERT INTO tasks VALUES('${op}','CI','1','CI.IP.Code',2,1,'queued',NULL,0,NULL,0);
    INSERT INTO tasks VALUES('${op}','CI','2','CI.IP.Code',2,1,'sent',NULL,0,'${run}',0);
    INSERT INTO outcomes VALUES('${run}','profile','{"success":true}');`);
  old.close();
  const db=new Store(file);
  t.after(()=>db.db.close());
  assert.equal(db.stats().paused,1);
  assert.equal(db.candidates()[0].enabled,true);
  assert.equal(db.claim(50000,1).length,0);
  db.outcome(run,manifest({recalculationId:run},1),true,30000);
  assert.equal(db.get('SELECT status FROM tasks WHERE run=?',run).status,'converted');
  db.action(op,'resume',50000);
  assert.equal(db.claim(50000,1)[0].id,'1');
});

test('interrupted queue and decisions survive reopening WAL database',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dependency-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'index.sqlite');
  let db=new Store(file);
  db.configure({enabled:true});
  db.put('candidates',[{className:'IP',signature:'a'}]);
  db.decide([{className:'IP',signature:'a',enabled:true}]);
  db.schedule({...related,cardId:'44'},[{c:'CI',id:'1',path:'CI.IP.Code'}],10000);
  db.claim(20000,1);
  db.db.close();
  db=new Store(file);
  assert.equal(db.settings.enabled,true);
  assert.equal(db.candidates()[0].enabled,true);
  assert.equal(db.claim(30000,1).length,1);
  db.db.close();
});

test('WAL preserves a partial conversion, failed receipts and the manual retry counter',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dependency-receipts-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'index.sqlite');
  let db=new Store(file);
  t.after(()=>db.db.close());
  const id=db.schedule({...related,cardId:'44'},[{c:'CI',id:'1',path:'CI.IP.Code'}],10000);
  const {run}=db.claim(20000,1)[0];
  const summary=manifest({recalculationId:run},2,['no_host_profile_matched','event_route_mismatch']);
  db.outcome(run,summary,true,21000);
  db.outcome(run,receipt(summary,0),false,22000);
  db.db.close();
  db=new Store(file);
  assert.equal(db.claim(30000,1).length,0);
  db.outcome(run,receipt(summary,1,false),false,31000);
  // A previous worker could finish the last delivery without releasing pause.
  db.run("UPDATE ops SET control='paused' WHERE id=?",id);
  db.db.close();
  db=new Store(file);
  assert.equal(db.journal(null,1,0,32000).items[0].status,'failed');
  assert.equal(db.get('SELECT finished FROM ops WHERE id=?',id).finished,31000);
  const task=db.journal(id,1,0,32000).items[0];
  assert.equal(task.status,'failed');
  assert.equal(task.partial,true);
  assert.equal(task.reason,'event_route_mismatch');
  assert.deepEqual(task.reasons,summary.reasons);
  db.action(id,'retry',33000);
  db.db.close();
  db=new Store(file);
  assert.equal(db.meta('manualRetries'),1);
  assert.equal(db.journal(id,1,0,34000).items[0].manualRetries,1);
  assert.notEqual(db.claim(34000,1)[0].run,run);
});

test('a continuous series of updates is bounded by maxDelay; a late update gets a new run',async t=>{
  const {engine,start,cards,advance,sent}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  for (let i=0;i<8;i++) {
    engine.receive('related','r'+i,related);
    await advance(i?4000:0);
    assert.equal(sent.length,0);
  }
  await advance(2000);
  assert.equal(sent.length,1);
  cards.set('1',projection('1','c'));
  engine.receive('related','late',related);
  await advance();
  await advance(5000);
  assert.equal(sent.length,2);
  assert.notEqual(sent[0].recalculationId,sent[1].recalculationId);
});

test('failed dispatch uses backoff and sanitized DLQ, timeout never reports success',async t=>{
  const {engine,start,db,transport,cards,advance,operations}=fixture(t);
  await start();
  engine.configure({attempts:2,retrySeconds:1});
  const dead=[];
  let tries=0;
  transport.send=async()=>{tries++;throw Error('sensitive transport failure');};
  transport.dead=async(key,event)=>dead.push(event);
  cards.set('1',projection('1','b'));
  engine.receive('related','failure',related);
  await advance();
  await advance(5000);
  await advance(999);
  assert.equal(tries,1);
  await advance(1);
  await advance();
  assert.equal(tries,2);
  assert.equal(dead.length,1);
  assert.deepEqual(Object.keys(dead[0]).sort(),['reason','recalculationId']);
  assert.equal(operations()[0].status,'failed');
  transport.send=async()=>{};
  db.action(operations()[0].id,'retry',engine.clock());
  await advance(1000);
  assert.equal(operations()[0].status,'sent');
  await advance(3601000);
  assert.equal(operations()[0].status,'failed');
  assert.equal(db.journal(operations()[0].id,10,0,engine.clock()).items[0].reason,'result_timeout');
});

test('rejected class never schedules tasks and disable does not trigger discovery',async t=>{
  const {engine,start,db,graph,advance,operations}=fixture(t);
  await start();
  engine.decide([{...db.candidates()[0],enabled:false}]);
  await advance();
  engine.receive('related','no',related);
  await advance();
  assert.equal(operations().length,0);
  assert.equal(db.candidates()[0].status,'rejected');
  let calls=0;
  graph.discover=async()=>{calls++;throw Error('unexpected read');};
  engine.configure({enabled:false});
  await advance(3600000);
  assert.equal(calls,0);
  assert.equal(db.candidates()[0].status,'rejected');
});

test('manifest rejects orphan successes, unexpected IDs, duplicate IDs and late replies',async t=>{
  const {db,engine,start,cards,advance,sent,operations}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','r',related);
  await advance();
  await advance(5000);
  const {recalculationId}=sent[0];
  const attemptId=randomUUID(),requestId=randomUUID();
  const reply={recalculationId,attemptId,requestId,success:true};
  const summary={recalculationId,attemptId,requestIds:[requestId],published:1,skipped:0,reasons:[]};
  engine.receive('result','a',{...reply,attemptId:randomUUID()});
  engine.receive('result','b',{...reply,requestId:randomUUID()});
  engine.receive('summary','invalid',{...summary,requestIds:[requestId,requestId],published:2});
  assert.equal(operations()[0].status,'sent');
  engine.receive('summary','s',summary);
  engine.receive('summary','s',summary);
  engine.receive('result','no-id',{recalculationId,success:true});
  assert.equal(operations()[0].status,'converted');
  engine.receive('result','c',{...reply,success:false});
  engine.receive('result','late',reply);
  assert.equal(operations()[0].status,'failed');
  assert.equal(db.journal(operations()[0].id,1,0,engine.clock()).items[0].attemptId,attemptId);
});

test('incomplete or inconsistent reasons cannot bind a manifest before a corrected partial failure',async t=>{
  const {engine,start,cards,db,advance,sent,operations}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','ip',related);
  await advance();
  await advance(5000);
  const summary=manifest(sent[0],1,['host_binding_lookup_failed']);
  const {reasons,...missing}=summary;
  engine.receive('result','early',receipt(summary,0));
  for (const invalid of [missing,{...missing,skipped:0},{...summary,reasons:null},{...summary,reasons:[]},
    {...summary,skipped:0},{...summary,reasons:[...reasons,'no_template_rule_matched']},
    {...summary,skipped:2,reasons:[...reasons,...reasons]}]) {
    engine.receive('summary','invalid',invalid);
    assert.equal(db.get('SELECT count(*) n FROM manifests').n,0);
    assert.equal(operations()[0].status,'sent');
  }
  // The converter de-duplicates equal reasons across skipped profiles.
  engine.receive('summary','corrected',{...summary,skipped:2});
  const task=db.journal(operations()[0].id,1,0,engine.clock()).items[0];
  assert.equal(task.status,'failed');
  assert.equal(task.partial,true);
  assert.deepEqual(task.reasons,reasons);
});

test('malformed UUIDs cannot break handoff or bind a manifest or receipt',async t=>{
  const {engine,start,cards,db,advance,sent,operations}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','ip',{...related,correlationId:[randomUUID()]});
  await advance();
  await advance(5000);
  assert.equal(typeof sent[0].correlationId,'string');
  const summary=manifest(sent[0],1);
  const reply=receipt(summary,0);
  for (const value of [[summary.recalculationId],{},'0'.repeat(32),null,123]) {
    engine.receive('result','r',{...reply,recalculationId:value});
    engine.receive('summary','s',{...summary,recalculationId:value});
    engine.receive('summary','s',{...summary,attemptId:value});
    engine.receive('summary','s',{...summary,requestIds:[value]});
    engine.receive('result','r',{...reply,requestId:value});
    engine.receive('result','r',{...reply,attemptId:value});
  }
  engine.receive('summary','bad',{...summary,reasons:['unsafe payload']});
  assert.equal(db.get('SELECT count(*) n FROM receipts').n,0);
  assert.equal(db.get('SELECT count(*) n FROM manifests').n,0);
  engine.receive('summary','s',summary);
  engine.receive('result','r',reply);
  assert.equal(operations()[0].status,'completed');
});

test('technical conversion failures are not business skips, including with zero publications',async t=>{
  const {engine,start,cards,db,advance,sent,operations}=fixture(t);
  await start();
  for (const code of ['host_binding_lookup_failed','invalid_host_name','host_name_profile_conflict',
    'invalid_interface_ip','missing_required_field','event_route_mismatch','monitoring_suppressed',
    'no_host_profile_matched','no_template_rule_matched','event_type_not_configured']) {
    cards.set('1',projection('1',code));
    engine.receive('related',code,related);
    await advance();
    await advance(5000);
    const summary=manifest(sent.at(-1),0,[code]);
    engine.receive('summary','s',summary);
    const op=operations()[0];
    const task=db.journal(op.id,1,0,engine.clock()).items[0];
    const business=['monitoring_suppressed','no_host_profile_matched','no_template_rule_matched','event_type_not_configured'].includes(code);
    assert.equal(task.reason,code);
    assert.deepEqual(task.reasons,[code]);
    assert.equal(task.partial,false);
    assert.equal(task.status,business?'skipped':'failed');
    assert.equal(op.failed,business?0:1);
  }
});

test('a disabled initiating class cannot erase a partial failure before retry or before dispatch',async t=>{
  const {engine,db,start,decide,advance,sent}=fixture(t);
  await start();
  const op=db.schedule({...related,cardId:'44'},[{c:'CI',id:'1',path:'CI.IP.Code'}],engine.clock());
  const {run}=db.claim(engine.clock()+5000,1)[0];
  const summary=manifest({recalculationId:run},1,['host_binding_lookup_failed']);
  db.outcome(run,summary,true,engine.clock());
  db.outcome(run,receipt(summary,0),false,engine.clock());
  const task=()=>db.journal(op,1,0,engine.clock()).items[0];
  const retry=()=>db.action(op,'retry',engine.clock(),engine.retryContext());
  const original=task();
  retry();
  assert.deepEqual(task(),{...original,status:'queued',manualRetries:1});
  engine.decide([{...db.candidates()[0],enabled:false}]);
  await advance(6000);
  assert.equal(sent.length,0);
  assert.deepEqual(task(),{...original,manualRetries:1});
  assert.throws(retry,{status:409,retryBlockedReason:'class_disabled'});
  assert.equal(db.journal(null,1,0,engine.clock(),engine.retryContext()).items[0].retryBlockedReason,'class_disabled');
  assert.equal(db.meta('manualRetries'),1);
  await decide();
  retry();
  await advance(6000);
  assert.equal(sent.length,1);
  assert.notEqual(task().recalculationId,run);
  assert.equal(task().partial,false);
  assert.equal(task().status,'sent');
});

test('mixed profiles await the exact manifest; retry re-evaluates only the failed CI',async t=>{
  const {engine,start,cards,db,advance,sent,operations}=fixture(t);
  cards.set('2',projection('2'));
  await start();
  for (const id of cards.keys()) cards.set(id,projection(id,'b'));
  engine.receive('related','ip',related);
  await advance();
  await advance(5000);
  const first=manifest(sent.find(event=>event.entityId==='1'),2,
    ['no_template_rule_matched','host_binding_lookup_failed','invalid_host_name']);
  const second=manifest(sent.find(event=>event.entityId==='2'),1,['monitoring_suppressed']);
  engine.receive('result','early',receipt(first,0));
  engine.receive('summary','first',first);
  engine.receive('summary','second',second);
  engine.receive('result','ok',receipt(second,0));
  const {id}=operations()[0];
  const tasks=()=>db.journal(id,10,0,engine.clock()).items;
  assert.deepEqual(tasks().map(task=>task.status),['converted','applied']);
  assert.equal(tasks()[1].reason,'partial_skip');
  assert.throws(()=>db.action(id,'retry',engine.clock()),{status:409});
  engine.receive('result','last',receipt(first,1));
  assert.deepEqual(tasks()[0].reasons,first.reasons);
  assert.equal(tasks()[0].reason,'host_binding_lookup_failed');
  assert.equal(tasks()[0].status,'failed');
  assert.equal(tasks()[0].partial,true);
  assert.equal(operations()[0].partial,1);
  assert.equal(operations()[0].ignored,0);
  assert.match(metrics(engine),/dependency_recalculations_partial 1\n/);
  cards.get('1').payload.code='updated';
  db.action(id,'retry',engine.clock());
  assert.throws(()=>db.action(id,'retry',engine.clock()),{status:409});
  await advance(1000);
  assert.equal(sent.length,3);
  assert.equal(sent[2].entityId,'1');
  assert.equal(sent[2].payload.code,'updated');
  assert.notEqual(sent[2].recalculationId,first.recalculationId);
  const retry=manifest(sent[2],3);
  engine.receive('summary','retry',retry);
  engine.receive('result','old',receipt(first,0));
  for (const n of [0,1]) engine.receive('result','r'+n,receipt(retry,n));
  assert.equal(tasks()[0].status,'converted');
  engine.receive('result','r2',receipt(retry,2));
  assert.equal(operations()[0].status,'completed');
  assert.equal(operations()[0].manualRetries,1);
  assert.deepEqual(tasks().map(task=>task.manualRetries),[1,0]);
  assert.deepEqual(tasks()[0].reasons,[]);
  assert.equal(tasks()[1].recalculationId,second.recalculationId);
  assert.match(metrics(engine),/dependency_recalculations_partial 0\n/);
  assert.match(metrics(engine),/dependency_manual_retries_total 1\n/);
});

for (const failure of [false,true]) test('last reply releases pause only on completion, failure='+failure,async t=>{
  const {engine,start,cards,db,advance,sent,operations}=fixture(t);
  cards.set('2',projection('2'));
  await start();
  for (const id of cards.keys()) cards.set(id,projection(id,'b'));
  engine.receive('related','ip',related);
  await advance();
  await advance(5000);
  const {id}=operations()[0];
  const summaries=sent.map(event=>manifest(event,1));
  for (const summary of summaries) engine.receive('summary','s',summary);
  engine.receive('result','first',receipt(summaries[0],0,!failure));
  assert.throws(()=>db.action(id,'retry',engine.clock()),{status:409});
  assert.equal(db.meta('manualRetries',0),0);
  db.action(id,'pause',engine.clock());
  assert.equal(operations()[0].status,'paused');
  engine.receive('result','last',receipt(summaries[1],0));
  assert.equal(operations()[0].status,failure?'failed':'completed');
  assert.equal(operations()[0].control,'queued');
  assert.throws(()=>db.action(id,'resume',engine.clock()),{status:409});
  if (failure) {
    db.action(id,'retry',engine.clock());
    await advance(1000);
    assert.equal(sent.length,3);
    assert.equal(sent[2].entityId,sent[0].entityId);
  } else assert.throws(()=>db.action(id,'retry',engine.clock()),{status:409});
});

test('synchronization cannot bypass pause or cancellation; later revision is independent',async t=>{
  const {db,engine,start,cards,advance,sent,operations}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','first',related);
  await advance();
  const id=operations()[0].id;
  db.action(id,'pause',engine.clock());
  await advance(901000);
  await advance(5000);
  assert.equal(db.stats().oldest,null);
  assert.equal(db.stats().paused,1);
  assert.equal(sent.length,0);
  db.action(id,'cancel',engine.clock());
  engine.request('rebuild');
  engine.receive('related','repeat',related);
  await advance();
  await advance(5000);
  assert.equal(sent.length,0);
  cards.set('1',projection('1','c'));
  engine.receive('related','new',related);
  await advance();
  await advance(5000);
  assert.equal(sent.length,1);
});

test('fan-out is approved once for both ends of a move; unrelated operations can proceed',async t=>{
  const {db,engine,start,cards,advance,sent,operations}=fixture(t);
  cards.set('2',projection('2'));
  engine.configure({bulkThreshold:1,approvalThreshold:1});
  await start();
  engine.receive('related','technical',related);
  await advance();
  assert.equal(db.stats().pending,0);
  for (const id of ['1','2','3']) {
    const card=projection(id,'b');
    card.edges[0].id='5'+id;
    cards.set(id,card);
  }
  engine.request('sync');
  await advance();
  await advance(5000);
  assert.equal(db.stats().waiting,2);
  assert.equal(db.stats().oldest,null);
  assert.deepEqual(sent.map(e=>e.entityId),['3']);
  const pending=operations().filter(op=>op.status==='pending');
  assert.equal(pending.length,1);
  db.action(pending[0].id,'start',engine.clock());
  await advance(1000);
  assert.deepEqual(sent.map(e=>e.entityId).sort(),['1','2','3']);
});

test('the first webhook cannot consume a second class change before mass approval',async t=>{
  const {engine,plan,cards,db,start,advance,sent,operations}=fixture(t);
  const site={className:'Site',id:'55',path:'CI.Site.Name',hash:'old'};
  cards.get('1').edges.push({...site});
  cards.set('2',{...projection('2'),edges:[{...site}]});
  plan.candidates.push({className:'Site',roots:['CI'],paths:[site.path]});
  engine.configure({bulkThreshold:1,approvalThreshold:1});
  await start();
  engine.decide([{...db.candidates()[1],enabled:true}]);
  await advance();
  for (const card of cards.values()) for (const edge of card.edges) edge.hash='new';
  engine.receive('related','ip',related);
  engine.receive('related','site',{...related,className:'Site',id:'55'});
  await advance();
  await advance();
  await advance(5000);
  assert.equal(sent.length,0);
  assert.equal(operations().length,1);
  assert.equal(db.stats().waiting,2);
});

test('changing the root code alone must not invalidate an approved edge change',async t=>{
  const {engine,cards,start,advance,sent}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','ip',related);
  await advance();
  cards.get('1').hash='root-only-change';
  cards.get('1').payload.code='new-code';
  engine.request('sync');
  await advance(5000);
  assert.equal(sent[0].payload.code,'new-code');
});

for (const direct of [false,true]) test('disabled edge changes preserve queued work, direct='+direct,async t=>{
  const {engine,plan,cards,start,advance,sent,operations}=fixture(t);
  plan.candidates.push({className:'Site',roots:['CI'],paths:['CI.Site.Name']});
  const [ip]=cards.get('1').edges;
  const site={className:'Site',id:'55',path:'CI.Site.Name',hash:'old'};
  cards.get('1').edges.push(site);
  await start();
  engine.decide([{...engine.store.candidates()[1],enabled:false}]);
  await advance();
  ip.hash='new-ip';
  engine.receive('related','ip',related);
  await advance();
  site.hash='new-site';
  if (direct) engine.receive('root','ci',{eventType:'update',entityType:'CI',entityId:'1'});
  await advance(5000);
  await advance(1000);
  await advance(901000);
  assert.equal(sent.length,1);
  assert.equal(operations().length,1);
  assert.equal(operations()[0].status,'sent');
});

for (const phase of ['sent','converted','failed']) test('direct disabled edge edit preserves partial retry from '+phase,async t=>{
  const {engine,plan,cards,start,advance,sent,operations,db}=fixture(t);
  plan.candidates.push({className:'Site',roots:['CI'],paths:['CI.Site.Name']});
  const site={className:'Site',id:'55',path:'CI.Site.Name',hash:'old'};
  cards.get('1').edges.push(site);
  await start();
  engine.decide([{...db.candidates()[1],enabled:false}]);
  await advance();
  cards.get('1').edges[0].hash='new-ip';
  engine.receive('related','ip',related);
  await advance();
  await advance(5000);
  const {id}=operations()[0];
  const summary=manifest(sent[0],1,['host_binding_lookup_failed']);
  if (phase!=='sent') engine.receive('summary','s',summary);
  if (phase==='failed') engine.receive('result','r',receipt(summary,0));
  assert.equal(operations()[0].status,phase);
  site.hash='new-site';
  cards.get('1').payload.code='fresh';
  engine.receive('root','ci',{eventType:'update',entityType:'CI',entityId:'1'});
  await advance();
  await advance(1000);
  if (phase==='sent') engine.receive('summary','s',summary);
  if (phase!=='failed') engine.receive('result','r',receipt(summary,0));
  assert.equal(operations()[0].partial,1);
  db.action(id,'retry',engine.clock());
  await advance(1000);
  assert.equal(operations().length,1);
  assert.equal(sent.length,2);
  assert.equal(sent[1].payload.code,'fresh');
  assert.notEqual(sent[1].recalculationId,summary.recalculationId);
  assert.equal(operations()[0].status,'sent');
});

test('retry of a superseded enabled revision preserves the original partial failure',async t=>{
  const {engine,cards,start,advance,sent,operations,db}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','ip',related);
  await advance();
  await advance(5000);
  const {id}=operations()[0];
  const summary=manifest(sent[0],1,['invalid_host_name']);
  engine.receive('summary','s',summary);
  engine.receive('result','r',receipt(summary,0));
  const detail=()=>db.journal(id,1,0,engine.clock()).items[0];
  const failed=detail();
  cards.set('1',projection('1','c'));
  engine.request('sync');
  await advance();
  assert.throws(()=>db.action(id,'retry',engine.clock()),{status:409});
  assert.deepEqual(detail(),failed);
  assert.equal(db.meta('manualRetries',0),0);
  await advance(5000);
  assert.equal(sent.length,2);
  assert.equal(operations().find(op=>op.id===id).status,'failed');
});

for (const early of ['receipt','summary','both']) test('late producer timeout cannot rewind an early '+early,async t=>{
  const {engine,start,cards,advance,transport,operations,sent,db}=fixture(t);
  engine.configure({attempts:early==='summary'?1:2});
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','ip',related);
  await advance();
  let summary;
  transport.send=async event=>{
    sent.push(event);
    summary=manifest(event,1);
    if (early!=='receipt') engine.receive('summary','s',summary);
    if (early!=='summary') engine.receive('result','r',receipt(summary,0));
    throw Error('producer timeout');
  };
  await advance(5000);
  assert.equal(operations()[0].status,{receipt:'sent',summary:'converted',both:'completed'}[early]);
  if (early==='receipt') engine.receive('summary','s',summary);
  if (early==='summary') engine.receive('result','r',receipt(summary,0));
  await advance(10000);
  assert.equal(sent.length,1);
  assert.equal(operations()[0].status,'completed');
  assert.equal(db.stats().dead,0);
  assert.equal(engine.counters.retries,0);
});

test('writer failure and result timeout count only confirmed successes of the bound attempt',async t=>{
  const {engine,start,cards,advance,operations,sent,db}=fixture(t);
  await start();
  for (const reason of ['host_name_conflict','result_timeout']) {
    cards.set('1',projection('1',reason));
    engine.receive('related',reason,related);
    await advance();
    await advance(5000);
    const summary=manifest(sent.at(-1),2);
    engine.receive('summary','s',summary);
    engine.receive('result','r',receipt(summary,0));
    engine.receive('result','orphan',{...receipt(summary,1),attemptId:randomUUID()});
    assert.equal(operations()[0].status,'converted');
    if (reason==='result_timeout') await advance(3601000);
    else engine.receive('result','failed',{...receipt(summary,1,false),errorCode:reason});
    engine.receive('result','late',receipt(summary,1));
    const task=db.journal(operations()[0].id,1,0,engine.clock()).items[0];
    assert.equal(task.status,'failed');
    assert.equal(task.reason,reason);
    assert.equal(task.partial,true);
  }
});

test('PAM diagnostics expose only the two public error codes',async t=>{
  const {engine,start,advance}=fixture(t);
  await start();
  for (const code of ['pam_config_invalid','pam_unavailable','pam_unavailable_private']) {
    engine.rules=async()=>{throw Error(code);};
    await advance(15000);
    assert.equal(engine.status().index.error,code==='pam_unavailable_private'?'index_sync_failed':code);
  }
});

test('summary during send preserves converted status and publication deadline after a long pause',async t=>{
  const {db,engine,start,cards,advance,transport,operations}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','ip',related);
  await advance();
  const {id}=operations()[0];
  db.action(id,'pause',engine.clock());
  await advance(3700000);
  db.action(id,'resume',engine.clock());
  transport.send=async({recalculationId})=>engine.receive('summary','s',{
    recalculationId,attemptId:randomUUID(),requestIds:[randomUUID()],published:1,skipped:0,reasons:[]});
  await advance();
  await advance(61000);
  assert.equal(operations()[0].status,'converted');
});

test('failed index rebuild cannot stall dead letters or confirmation expiry',async t=>{
  const {db,engine,start,cards,advance,operations}=fixture(t);
  await start();
  cards.set('1',projection('1','b'));
  engine.receive('related','ip',related);
  await advance();
  await advance(5000);
  db.run('INSERT INTO dead VALUES(?,?)','entry','{}');
  engine.rules=async()=>{throw Error('rules_unreadable');};
  await advance(3601000);
  await engine.deadSending;
  assert.equal(db.stats().dead,0);
  assert.equal(operations()[0].status,'failed');
  assert.equal(engine.status().index.error,'rules_unreadable');
});

test('retry backoff is respected but debounce cannot postpone it beyond maxDelay',t=>{
  const {db,engine}=fixture(t);
  const now=engine.clock();
  const enqueue=ms=>db.schedule({...related,cardId:'44'},[{c:'CI',id:'1',path:'CI.IP.Code'}],now+ms);
  enqueue(0);
  db.failure(db.claim(now+5000,1)[0],now+5000);
  enqueue(6000);
  assert.equal(db.claim(now+9999,1).length,0);
  enqueue(29000);
  assert.equal(db.claim(now+30000,1).length,1);
});

test('an unavailable DLQ does not stall delivery or invalidate the index',async t=>{
  const {engine,transport,db,cards,start,advance,sent}=fixture(t);
  await start();
  transport.dead=async()=>{throw Error('not authorized');};
  db.run('INSERT INTO dead VALUES(?,?)','dead','{}');
  cards.set('1',projection('1','b'));
  engine.receive('related','good',related);
  await advance();
  await engine.deadSending;
  assert.equal(engine.status().index.dlqError,'kafka_dlq_failed');
  assert.equal(engine.status().index.state,'ready');
  assert.match(metrics(engine),/dependency_dlq_depth 1/);
  await advance(5000);
  assert.equal(sent.length,1);
  transport.dead=async()=>{};
  await advance(5000);
  await engine.deadSending;
  assert.equal(db.stats().dead,0);
  assert.equal(engine.status().index.dlqError,null);
});

test('HTTP admin authorization, settings and stale actions; no Kafka downgrade',async t=>{
  const {engine,db,start}=fixture(t);
  const api=createApi(engine,{DEPENDENCIES_ADMIN_TOKEN:'test-secret'});
  api.listen(0,'127.0.0.1');
  t.after(()=>api.close());
  await once(api,'listening');
  const url='http://127.0.0.1:'+api.address().port;
  assert.equal((await fetch(url+'/ready')).status,200);
  assert.equal((await fetch(url+'/admin/status')).status,401);
  const headers={authorization:'Bearer test-secret'};
  const status=await (await fetch(url+'/admin/status',{headers})).json();
  assert.equal(status.settings.enabled,false);
  const put=patch=>fetch(url+'/admin/settings',{method:'PUT',headers,body:JSON.stringify(patch)});
  assert.equal((await put({rate:0})).status,400);
  assert.equal((await put({rate:4})).status,200);
  assert.equal(engine.settings.rate,4);
  const op=db.schedule({...related,cardId:'44'},[{c:'CI',id:'1',path:'CI.IP.Code'}],engine.clock());
  const command=async (path,status)=>{
    const res=await fetch(url+'/admin/operations/'+path,{method:'POST',headers});
    assert.equal(res.status,status);
    const body=await res.json();
    if (status===409) assert.equal(body.error,'stale_operation');
    if (status===400) assert.equal(body.error,'invalid_request');
  };
  await command('not-a-uuid/start',400);
  await command('0'.repeat(32)+'/cancel',400);
  await command(op+'/unknown',400);
  await command(randomUUID()+'/start',409);
  await command(op+'/retry',409);
  await command(op+'/pause',200);
  await command(op+'/pause',409);
  await command(op+'/resume',200);
  const {run}=db.claim(engine.clock()+5000,1)[0];
  const summary=manifest({recalculationId:run},1,['monitoring_suppressed','invalid_host_name']);
  db.outcome(run,summary,true,engine.clock());
  db.outcome(run,receipt(summary,0),false,engine.clock());
  await command(op+'/cancel',409);
  const details=await (await fetch(url+'/admin/operations/'+op,{headers})).json();
  assert.deepEqual(details.items[0].reasons,summary.reasons);
  assert.equal(details.items[0].partial,true);
  const denied=await fetch(url+'/admin/operations/'+op+'/retry',{method:'POST',headers});
  assert.equal(denied.status,409);
  assert.equal((await denied.json()).retryBlockedReason,'processing_disabled');
  assert.equal(db.meta('manualRetries',0),0);
  await start();
  await command(op+'/retry',200);
  await command(op+'/retry',409);
  assert.equal((await fetch(url+'/admin/operations/invalid',{headers})).status,400);
  assert.equal((await fetch(url+'/admin/operations/'+randomUUID(),{headers})).status,409);
  assert.throws(()=>kafkaConfig({KAFKA_BOOTSTRAP_SERVERS:'broker:9092'}));
  const config=kafkaConfig({KAFKA_BOOTSTRAP_SERVERS:'broker:9092',KAFKA_SASL_MECHANISM:'ScramSha512',
    KAFKA_USERNAME:'u',KAFKA_PASSWORD:'p'});
  assert.equal(config.ssl,true);
  assert.equal(config.sasl.mechanism,'scram-sha-512');
});

test('manual queue retains confirmed selection across restart and verifies exact responses with automation disabled', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'c2m-manual-'));
  let db,engine,now=1700000000000;
  t.after(()=>{db.db.close();rmSync(dir,{force:true,recursive:true});});
  const sent=[];
  const rules={eventRoutingRules:[{eventType:'update',method:'host.update'}],hostProfiles:[{name:'main'}]};
  const open=()=>{
    db=new Store(join(dir,'jobs.sqlite'));
    engine=new Engine({store:db,source:'test',rules:async()=>rules,clock:()=>now,transport:{connected:true,send:async e=>sent.push(e)},
      graph:{discover:async()=>({roots:['CI']}),async *ids(){yield '1';yield '2';},
        project:async(_,c,id)=>({payload:{id},preview:{code:id,values:{}}})}});
  };
  open();
  engine.configure({bulkThreshold:1,approvalThreshold:1});
  const input={initiator:'operator',className:'CI',onlyEmptyMainHostId:false,expression:{operator:'always'},fields:{}};
  const search=async()=>{
    const {id}=await engine.manual.create(input);
    await engine.tick();
    await engine.manual.inFlight;
    return id;
  };
  const confirm={initiator:'operator',count:2,selection:0,confirm:true,approveBulk:true};
  rules.eventRoutingRules[0].publish=false;
  await assert.rejects(search,{code:'manual_update_disabled'});
  rules.eventRoutingRules[0].publish=true;
  const expired=await search();
  now+=1800001;
  await assert.rejects(engine.manual.start(expired,confirm),{code:'manual_expired'});
  const id=await search(), concurrent=await search();
  await assert.rejects(engine.manual.start(id,{...confirm,approveBulk:false}),{code:'manual_confirm_required'});
  await assert.rejects(engine.manual.start(id,{...confirm,initiator:'other'}),{code:'manual_expired'});
  rules.version=2;
  await assert.rejects(engine.manual.start(id,confirm),{code:'manual_rules_changed'});
  delete rules.version;
  await engine.manual.start(id,confirm);
  await engine.manual.start(id,confirm);
  await assert.rejects(engine.manual.start(concurrent,confirm),{code:'manual_overlap'});
  await engine.manual.action(id,'pause');
  assert.equal(engine.manual.needsKafka(),false);
  db.db.close();
  open();
  assert.equal(engine.manual.journal(null,10,0).items[0].status,'paused');
  await engine.manual.action(id,'resume');
  assert.equal(engine.manual.needsKafka(),true);
  assert.equal(db.stats().queued,0);
  engine.transport.connected=false;
  engine.transport.error='kafka_connect_failed';
  await engine.tick();
  assert.equal(engine.manual.journal(null,10,0).error,'kafka_connect_failed');
  assert.equal(sent.length,0);
  engine.transport.connected=true;
  engine.transport.error=null;
  await engine.tick();
  assert.equal(sent.length,2);
  assert.equal(db.journal(null,10,0,now).total,0);
  for (const event of sent) {
    const summary=manifest(event,1);
    summary.profiles=[{profile:'main',requestId:summary.requestIds[0]}];
    engine.receive('summary','',summary);
    engine.receive('result','',receipt(summary,0,event.entityId==='2'));
  }
  assert.equal(engine.manual.needsKafka(),false);
  assert.equal(engine.manual.journal(id,10,0).items[0].profiles[0].status,'failed');
  const previous=engine.manual.journal(id,10,0).items[0];
  assert.equal(db.stats().failed,0);
  await engine.manual.action(id,'retry');
  rules.version=2;
  now+=500;
  await engine.tick();
  assert.equal(sent.length,2);
  assert.deepEqual(engine.manual.journal(id,10,0).items[0],{...previous,manualRetries:1,retryReason:'manual_rules_changed'});
  delete rules.version;
  await assert.rejects(engine.manual.action(id,'retry'),{code:'manual_rules_changed'});
  assert.match(metrics(engine),/dependency_manual_revision_conflicts_total 1/);
  assert.match(metrics(engine),/dependency_manual_applied 1/);
  engine.receive('root','ignored',sent[0]);
  assert.equal(engine.status().index.inbox,0);
});

test('HTTP manual preview, selection and pause are isolated from automatic operations',async t=>{
  const {engine,db,graph}=fixture(t);
  engine.rules=async()=>({eventRoutingRules:[{eventType:'update',method:'host.update'}],hostProfiles:[{name:'main'}]});
  graph.ids=async function*(){yield '1';yield '2';};
  graph.project=async(_,c,id)=>({preview:{code:id,values:{}}});
  const api=createApi(engine,{DEPENDENCIES_ADMIN_TOKEN:'test-secret'});
  api.listen(0,'127.0.0.1');
  t.after(()=>api.close());
  await once(api,'listening');
  const url='http://127.0.0.1:'+api.address().port+'/admin/';
  const headers={authorization:'Bearer test-secret'};
  const post=async(path,body={},expected=200)=>{
    const response=await fetch(url+path,{method:'POST',headers,body:JSON.stringify({initiator:'admin',...body})});
    assert.equal(response.status,expected,path);
    return response.json();
  };
  const {id}=await post('manual/search',{expectedRevision:(await engine.readSnapshot()).revision,className:'CI',fields:{},onlyEmptyMainHostId:false,expression:{operator:'always'}},202);
  await engine.tick();
  await engine.manual.inFlight;
  const search='manual/search/'+id+'/';
  const op='operations/'+id;
  assert.equal((await post(search+'page')).selected,2);
  await post(search+'select',{selection:0,all:true,selected:false});
  await post(search+'select',{selection:1,cardId:'1',selected:true});
  await post(search+'start',{selection:0,count:2,confirm:true},409);
  await post(search+'start',{selection:2,count:1,confirm:true},202);
  await post(op+'/pause',{},404);
  assert.equal((await fetch(url+op,{headers})).status,404);
  await post('manual/'+op+'/pause');
  const details=await (await fetch(url+'manual/'+op,{headers})).json();
  assert.deepEqual(details.items.map(item=>item.cardId),['1']);
  const auto=db.schedule({...related,cardId:related.id},[{c:'CI',id:'1',path:'CI.IP.Code'}],engine.clock());
  assert.equal(db.stats().queued,1);
  assert.equal(db.claim(engine.clock()+60000,1)[0].rows[0].op,auto);
  await post('manual/'+op+'/cancel');
  assert.equal(engine.manual.needsKafka(),false);
});

async function manualFixture(t,ids=['1','2']) {
  const f=fixture(t);
  const {engine,graph,advance}=f;
  engine.rules=async()=>({eventRoutingRules:[{eventType:'update',method:'host.update'}],hostProfiles:[{name:'main'}]});
  graph.ids=async function*(){yield* ids;};
  const project=graph.project;
  graph.project=async(_,c,id)=>({...await project(_,c,id),payload:{id},preview:{code:id,values:{}}});
  engine.configure({concurrency:1});
  const manual=engine.manual;
  const add=async cards=>{
    ids=cards;
    const {id}=await manual.create({initiator:'admin',className:'CI',fields:{},onlyEmptyMainHostId:false,expression:{operator:'always'}});
    await advance();
    await manual.inFlight;
    await manual.start(id,{initiator:'admin',selection:0,count:cards.length,confirm:true});
    return id;
  };
  return {...f,add,manual};
}

test('manual: resuming B while verifying A never strands processing, conflict stops remaining batch',async t=>{
  const {engine,manual,add,advance,sent}=await manualFixture(t);
  const b=await add(['5']);
  await manual.action(b,'pause');
  const a=await add(['1','2','3']);
  await advance();
  const original=engine.rules;
  const hold=Promise.withResolvers();
  engine.rules=async()=>{engine.rules=original;await hold.promise;return original();};
  const work=advance(1000);
  await manual.action(b,'resume');
  hold.resolve();
  await work;
  assert.equal(engine.error,null);
  assert.equal(sent.length,2);
  assert.ok(sent.every(x=>/^[0-9a-f]{64}$/.test(x.rulesRevision)));
  engine.receive('summary','',manifest(sent[0],0,['manual_rules_changed']));
  assert.equal(manual.journal(a,10,0).items[2].reason,'manual_rules_changed');
  assert.equal(manual.journal(a,10,0).items[0].status,'failed');
});

test('manual: pause during failed verification, then retry without a card retains original partial results',async t=>{
  const {engine,manual,graph,add,advance,sent}=await manualFixture(t);
  const a=await add(['1']);
  const original=engine.rules;
  const hold=Promise.withResolvers();
  engine.rules=()=>hold.promise;
  const tick=advance();
  await manual.action(a,'pause');
  hold.reject(Error('rules_unreadable'));
  await tick;
  assert.equal(manual.journal(a,10,0).items[0].status,'queued');
  engine.rules=original;
  await manual.action(a,'resume');
  await advance();
  const summary=manifest(sent[0],1,['host_binding_lookup_failed']);
  engine.receive('summary','',summary);
  engine.receive('result','',receipt(summary,0));
  const before=manual.journal(a,10,0).items[0];
  assert.ok(before.partial);
  await manual.action(a,'retry');
  graph.project=async()=>null;
  await advance(500);
  assert.deepEqual(manual.journal(a,10,0).items[0],{...before,manualRetries:1,retryReason:'root_missing'});
});

test('manual: cancelled in-flight task is unlocked after actual SQLite reopen',t=>{
  const dir=mkdtempSync(join(tmpdir(),'c2m-cancel-'));
  const path=join(dir,'queue.sqlite');
  let db=new Store(path);
  t.after(()=>{db.db.close();rmSync(dir,{recursive:true,force:true});});
  const create=()=>{
    const id=randomUUID();
    db.run("INSERT INTO ops VALUES(?,1,'CI','*','update',?,'manual','queued',NULL)",id,randomUUID());
    db.run("INSERT INTO tasks(op,c,id,path,due,first,status) VALUES(?,'CI','1','manual',1,1,'queued')",id);
    db.checkManualConflict(id);
    return id;
  };
  const id=create();
  db.run("UPDATE tasks SET status='processing',run=?",randomUUID());
  db.action(id,'cancel',2);
  db.db.close();
  db=new Store(path);
  assert.equal(db.get('SELECT status FROM tasks').status,'cancelled');
  assert.ok(db.get('SELECT finished FROM ops').finished);
  assert.doesNotThrow(create);
});

test('manual and automatic dispatch alternate by successful claim, not timer ticks',async t=>{
  const {engine,db,add,start,advance,sent}=await manualFixture(t);
  await add(Array.from({length:30},(_,i)=>String(i+10)));
  engine.configure({rate:20,concurrency:2});
  await start();
  const op=db.schedule({...related,cardId:'44'},[{c:'CI',id:'1',path:'CI.IP.Code'}],engine.clock()-60000);
  for (let i=0;i<10;i++) await advance(50);
  assert.ok(sent.some(x=>x.triggerType==='manual'));
  assert.notEqual(db.get('SELECT status FROM tasks WHERE op=?',op).status,'queued');
});

test('manual: missing rule data on dispatch remains diagnosable, never sent',async t=>{
  const {manual,engine,graph,add,advance,sent}=await manualFixture(t);
  const id=await add(['1']);
  engine.configure({attempts:1});
  graph.project=async()=>{throw Error('manual_field_unreadable');};
  await advance();
  assert.equal(sent.length,0);
  assert.equal(manual.journal(id,1,0).items[0].reason,'manual_field_unreadable');
  assert.match(metrics(engine),/dependency_manual_read_failures_total 1/);
});
