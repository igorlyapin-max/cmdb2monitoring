import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Engine} from '../engine.mjs';
import {Lifecycle} from '../lifecycle.mjs';
import {Store} from '../store.mjs';

function setup(t) {
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const rules={hostProfiles:[{name:'main'},{name:'other'}],hostLifecycle:{onNoMatch:'delete'},
    eventRoutingRules:[{eventType:'update',method:'host.update'}]};
  const snapshot={rules,revision:'a'.repeat(64)};
  const item={operationId:'b'.repeat(64),revision:snapshot.revision,profile:'main',identity:'v1:'+'c'.repeat(64),
    className:'CI',card:'10',hostId:'42',host:'test',reason:'profile_condition_failed'};
  const sent=[];
  const card={hash:'initial',payload:{level:'low'}};
  let now=1000;
  const engine=new Engine({store,clock:()=>now,source:'unit',readSnapshot:async()=>snapshot,
    transport:{connected:true,send:async event=>sent.push(event)},
    graph:{discover:async()=>({}),project:async()=>card}});
  const queue=engine.lifecycle;
  const confirm={operationId:item.operationId,initiator:'admin'};
  return {queue,engine,item,snapshot,sent,card,confirm,expire:()=>{now+=610000;}};
}

test('single-use approval is bound to CI, profile, host and rules while automatic recalculation is off',async t=>{
  const {queue,engine,item,sent,confirm}=setup(t);
  assert.equal(engine.settings.enabled,false);
  await queue.command('propose',item);
  await queue.command('propose',item);
  assert.equal(queue.pending(),1);
  assert.equal(sent.length,0);
  await queue.command('approve',confirm);
  await engine.tick();
  assert.equal(sent.length,1);
  const event=sent[0];
  assert.equal(event.approvalProfile,'main');
  assert.equal(event.rulesRevision,item.revision);
  const check={...item,operationId:'d'.repeat(64),approval:event.recalculationId};
  await assert.rejects(queue.command('claim',{...check,hostId:'44'}),{status:409});
  const claims=await Promise.allSettled([queue.command('claim',check),queue.command('claim',check)]);
  assert.equal(claims.filter(r=>r.status==='fulfilled').length,1);
  await queue.command('done',check);
  await queue.command('propose',item);
  await assert.rejects(queue.command('claim',check),{status:409});
  assert.equal(queue.page(0).items[0].status,'done');
  assert.equal(queue.needsKafka(),false);
});

test('restart invalidates pre-v2 authorizations once and preserves current pending requests',async t=>{
  const {queue,engine,item,confirm}=setup(t);
  await queue.command('propose',item);
  await queue.command('approve',confirm);
  engine.store.run("UPDATE lifecycle SET fingerprint='legacy'");
  const current={...item,operationId:'e'.repeat(64),identity:'v1:'+'d'.repeat(64),card:'11'};
  await queue.command('propose',current);
  for(let restart=0;restart<2;restart++){
    const restored=new Lifecycle(engine);
    assert.equal(restored.needsKafka(),false);
    assert.deepEqual(restored.page(0).items.map(row=>[row.operationId,row.status]),
      [[current.operationId,'pending'],[item.operationId,'stale']]);
    assert.equal(engine.store.meta('lifecycleRefused'),1);
  }
});

test('missing HTTP completion reconciles only from the exact Kafka receipt, including after timeout',async t=>{
  const {queue,engine,item,confirm,sent,expire}=setup(t);
  await queue.command('propose',item);
  await queue.command('approve',confirm);
  await queue.tick();
  const approval=sent[0].recalculationId;
  const claim={...item,operationId:'d'.repeat(64),approval};
  await queue.command('claim',claim);
  expire();
  await queue.tick();
  assert.equal(queue.page(0).items[0].status,'uncertain');
  assert.equal(engine.store.meta('lifecycleRefused'),1);
  const receipt={recalculationId:approval,operationId:claim.operationId,rulesRevision:item.revision,
    sourceClass:item.className,sourceCardId:item.card,hostProfile:item.profile,lifecycleAction:'delete',
    lifecycleReason:item.reason,lifecycleOutcome:'deleted',method:'host.delete',success:true,zabbixHostId:item.hostId};
  engine.receive('result','',{...receipt,operationId:item.operationId});
  assert.equal(queue.page(0).items[0].status,'uncertain');
  engine.receive('result','',receipt);
  engine.receive('result','',receipt);
  await queue.command('done',claim);
  assert.equal(queue.page(0).items[0].status,'done');
  await assert.rejects(queue.command('claim',claim),{status:409});
  assert.equal(sent.length,1);
});

test('superseded approvals, dispatch errors and expiry increment refusal counts once',async t=>{
  const {queue,engine,item,confirm,expire}=setup(t);
  await queue.command('propose',{...item,operationId:'f'.repeat(64)});
  await queue.command('propose',item);
  await queue.command('approve',confirm);
  engine.transport.send=async()=>{throw Error('unavailable');};
  await queue.tick();
  assert.equal(engine.store.meta('lifecycleRefused'),2);
  const next={...item,operationId:'e'.repeat(64)};
  await queue.command('propose',next);
  await queue.command('approve',{...confirm,operationId:next.operationId});
  expire();
  await queue.tick();
  await queue.tick();
  assert.equal(engine.store.meta('lifecycleRefused'),3);
});

for (const change of ['cancel','rules','card','late']) test('approval blocked after '+change,async t=>{
  const {queue,item,card,snapshot,sent,confirm}=setup(t);
  await queue.command('propose',item);
  if (change==='rules') snapshot.revision='e'.repeat(64);
  if (change==='cancel') await queue.command('cancel',confirm);
  if (change==='card') card.payload.level='high';
  if (change==='late') {
    await queue.command('approve',confirm);
    await queue.tick();
    card.hash='updated';
    await assert.rejects(queue.command('claim',{...item,approval:sent[0].recalculationId}),{status:409});
  } else {
    await assert.rejects(queue.command('approve',confirm),{status:409});
    assert.equal(sent.length,0);
  }
  assert.equal(queue.page(0).items[0].status,change==='cancel'?'cancelled':'stale');
});

test('manual journal does not report an approval request as a completed mutation',t=>{
  const {engine}=setup(t);
  const db=engine.store;
  const run=randomUUID(), op=randomUUID(), attemptId=randomUUID(), requestId=randomUUID();
  db.run("INSERT INTO ops(id,reason,time) VALUES(?,'manual',1)",op);
  db.run("INSERT INTO tasks(op,c,id,run,status) VALUES(?,'CI','10',?,'sent')",op,run);
  db.outcome(run,{attemptId,requestIds:[requestId],published:1,skipped:0,reasons:[]},true,10);
  db.outcome(run,{attemptId,requestId,success:true,lifecycleOutcome:'pending'},false,11);
  assert.equal(db.get('SELECT status FROM tasks WHERE run=?',run).status,'skipped');
  assert.equal(db.get('SELECT reason FROM tasks WHERE run=?',run).reason,'lifecycle_pending');
});
