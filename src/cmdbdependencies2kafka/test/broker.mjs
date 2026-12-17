import { strict as assert } from 'node:assert';
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Kafka,Partitioners } from 'kafkajs';
import { Store } from '../store.mjs';
import { Engine } from '../engine.mjs';
import { Transport,kafkaConfig } from '../transport.mjs';
import { createGraph } from '../graph.mjs';

// Intentionally local-only. Run in a disposable broker's network namespace.
const id='test.'+randomUUID();
const env={KAFKA_BOOTSTRAP_SERVERS:'127.0.0.1:9092',KAFKA_SECURITY_PROTOCOL:'Plaintext',
  DEPENDENCIES_GROUP_ID:id,CMDB_WEBHOOKS_TOPIC:id+'.root',CMDB_DEPENDENCIES_TOPIC:id+'.related',
  DEPENDENCY_RESULTS_TOPIC:id+'.summary',ZABBIX_RESPONSES_TOPIC:id+'.result',DEPENDENCIES_DLQ_TOPIC:id+'.dlq'};
const transport=new Transport(env);
const kafka=new Kafka(kafkaConfig(env));
const admin=kafka.admin();
const reader=kafka.consumer({groupId:id+'.reader',allowAutoTopicCreation:false});
const sender=kafka.producer({createPartitioner:Partitioners.DefaultPartitioner});
const store=new Store(':memory:');
const ci={_id:'11',Code:'node',IP:'2'};
const address={_id:'2',Code:'192.0.2.1'};
const catalog={
  '/classes':[{name:'CI',active:true},{name:'Address',active:true}],
  '/classes/CI/attributes':[{name:'IP',type:'reference',targetClass:'Address'}],
  '/classes/Address/attributes':[{name:'Code',type:'string'}],
  '/classes/CI/cards':[ci],'/classes/CI/cards/11':ci,'/classes/Address/cards/2':address
};
const originalFetch=globalThis.fetch;
globalThis.fetch=async url=>{
  const data=catalog[decodeURIComponent(new URL(url).pathname)];
  assert.ok(data,'Unknown fixture path: '+url);
  return Response.json({success:true,data});
};
const graph=createGraph({baseUrl:'https://fixture.invalid',token:'fixture'});
const rules=async()=>({
  eventRoutingRules:[{eventType:'update',method:'host.update'}],
  source:{entityClasses:['CI'],fields:{ipAddress:{source:'IP',cmdbPath:'CI.IP.Code',resolve:{mode:'cmdbPath'}}}},
  hostProfiles:[{name:'main',when:{expression:{field:'className',operator:'equals',value:'CI'}},
    interfaces:[{valueField:'ip_address'}]}]
});
const engine=new Engine({graph,store,transport,source:'test',rules});
const publish=(topic,value)=>sender.send({topic,messages:[{key:'11',value:JSON.stringify(value)}]});
async function until(predicate) {
  for (let i=0;i<300;i++) {
    await engine.tick();
    if (predicate()) return;
    await wait(50);
  }
  throw Error('Timed out: '+JSON.stringify(engine.status().index));
}
try {
  await admin.connect();
  await engine.tick();
  assert.equal(engine.status().index.state,'disabled');
  assert.equal(transport.consumer,undefined);
  engine.configure({enabled:true,debounceSeconds:1});
  await transport.connect((...args)=>engine.receive(...args));
  assert.equal(transport.error,'kafka_topic_missing_root');
  assert.equal((await admin.listTopics()).includes(transport.topics.root),false);
  await admin.createTopics({topics:[...Object.values(transport.topics),transport.dlq].map(topic=>({
    topic,numPartitions:3,replicationFactor:1})),waitForLeaders:true});
  await sender.connect();
  await reader.connect();
  await reader.subscribe({topic:transport.topics.root,fromBeginning:true});
  const updates=[];
  await reader.run({eachMessage:async({message})=>{updates.push(JSON.parse(message.value.toString()));}});
  await wait(Math.max(0,transport.nextTry-Date.now())+10);
  await transport.connect((...args)=>engine.receive(...args));
  assert.equal(transport.error,null);
  await engine.tick();
  engine.decide([{...store.candidates()[0],enabled:true}]);
  await engine.tick();
  address.Code='192.0.2.2';
  for (let i=0;i<2;i++) await publish(transport.topics.related,{
    triggerType:'related',eventType:'update',id:'2',className:'Address',correlationId:randomUUID()});
  await until(()=>updates.length>0);
  const {entityId,triggerType,eventType,recalculationId}=updates[0];
  assert.deepEqual([entityId,triggerType,eventType],['11','dependency','update']);
  assert.equal(updates[0].payload.IP,address._id);
  const attemptId=randomUUID(),requestId=randomUUID();
  await publish(transport.topics.result,{recalculationId,attemptId:randomUUID(),requestId:randomUUID(),success:true});
  await publish(transport.topics.summary,{recalculationId,attemptId,requestIds:[requestId],published:1,skipped:0,reasons:[]});
  await until(()=>store.get("SELECT count(*) n FROM tasks WHERE status='converted'").n===1);
  await transport.disconnect();
  assert.equal(engine.status().index.consumerReady,false);
  await transport.connect((...args)=>engine.receive(...args));
  await publish(transport.topics.result,{recalculationId,attemptId,requestId,success:true,hostProfile:'main'});
  await until(()=>store.get("SELECT count(*) n FROM tasks WHERE status='applied'").n===1);
  assert.equal(updates.length,1);
  assert.equal(store.stats().queued,0);
  console.log('PASS isolated broker: 3 partitions, 2 events, 1 update, orphan ignored, reconnect and exact receipt');
  engine.configure({enabled:false});
  await transport.disconnect();
  const positions=()=>admin.fetchOffsets({groupId:id,topics:[transport.topics.root,transport.topics.related]});
  const before=await positions();
  const initiator='admin';
  const search=()=>engine.manual.create({initiator,className:'CI',onlyEmptyMainHostId:false,
    expression:{operator:'ipv4In',field:'address',value:'192.0.2.0/24'},fields:{address:'CI.IP.Code'}});
  await engine.tick();
  const {id:job}=await search();
  await engine.tick();
  await engine.manual.inFlight;
  await engine.manual.start(job,{initiator,selection:0,count:1,confirm:true});
  await transport.connect((...args)=>engine.receive(...args),true);
  assert.equal(transport.connected,true);
  await publish(transport.topics.related,{triggerType:'related',eventType:'update',id:'2',className:'Address'});
  await until(()=>updates.length===2);
  const manual=updates[1];
  assert.equal(manual.triggerType,'manual');
  assert.equal(manual.rulesRevision,(await engine.readSnapshot()).revision);
  const attempt={recalculationId:manual.recalculationId,attemptId:randomUUID()};
  await publish(transport.topics.summary,{...attempt,requestIds:[requestId],published:1,skipped:0,reasons:[]});
  await publish(transport.topics.result,{...attempt,requestId,success:true});
  await until(()=>engine.manual.status().applied===1);
  const {id:stale}=await search();
  await engine.tick();
  await engine.manual.inFlight;
  await engine.manual.start(stale,{initiator,selection:0,count:1,confirm:true});
  await until(()=>updates.length===3);
  const rejection={recalculationId:updates[2].recalculationId,attemptId:randomUUID(),
    published:0,skipped:1,reasons:['manual_rules_changed'],requestIds:[]};
  await publish(transport.topics.summary,rejection);
  await publish(transport.topics.summary,rejection);
  await until(()=>engine.manual.status().failed===1);
  assert.equal(engine.manual.journal(stale,1,0).items[0].reason,'manual_rules_changed');
  assert.equal(store.meta('manualConflicts'),1);
  await assert.rejects(engine.manual.action(stale,'retry'),{code:'manual_rules_changed'});
  console.log('PASS revision conflict and duplicate summary, fresh selection required');
  assert.deepEqual(await positions(),before);
  assert.equal(engine.settings.enabled,false);
  console.log('PASS manual run: applied, no root or related offsets consumed');
} finally {
  globalThis.fetch=originalFetch;
  await Promise.allSettled([transport.disconnect(),reader.disconnect(),sender.disconnect(),admin.disconnect()]);
  store.db.close();
}
