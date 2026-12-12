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
  assert.throws(()=>engine.decide([old]));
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
  engine.receive('summary','s',{recalculationId,attemptId,requestIds,published:2,skipped:0});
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
  engine.receive('summary','1',{recalculationId,attemptId,requestIds:[requestId],published:1,skipped:0});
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
    INSERT INTO ops VALUES('op',1,'IP','44','update','corr','related_card','paused',NULL);
    INSERT INTO tasks VALUES('op','CI','1','CI.IP.Code',2,1,'queued',NULL,0,NULL,0);
    INSERT INTO tasks VALUES('op','CI','2','CI.IP.Code',2,1,'sent',NULL,0,'run',0);
    INSERT INTO outcomes VALUES('run','profile','{"success":true}');`);
  old.close();
  const db=new Store(file);
  t.after(()=>db.db.close());
  assert.equal(db.stats().paused,1);
  assert.equal(db.candidates()[0].enabled,true);
  assert.equal(db.claim(50000,1).length,0);
  db.outcome('run',{published:1,skipped:0,attemptId:randomUUID(),requestIds:[randomUUID()]},true,30000);
  assert.equal(db.get("SELECT status FROM tasks WHERE run='run'").status,'converted');
  db.action('op','resume',50000);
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
  const summary={recalculationId,attemptId,requestIds:[requestId],published:1,skipped:0};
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
    recalculationId,attemptId:randomUUID(),requestIds:[randomUUID()],published:1,skipped:0});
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

test('HTTP admin authorization and settings validation; no Kafka downgrade',async t=>{
  const {engine}=fixture(t);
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
  assert.throws(()=>kafkaConfig({KAFKA_BOOTSTRAP_SERVERS:'broker:9092'}));
  const config=kafkaConfig({KAFKA_BOOTSTRAP_SERVERS:'broker:9092',KAFKA_SASL_MECHANISM:'ScramSha512',
    KAFKA_USERNAME:'u',KAFKA_PASSWORD:'p'});
  assert.equal(config.ssl,true);
  assert.equal(config.sasl.mechanism,'scram-sha-512');
});
