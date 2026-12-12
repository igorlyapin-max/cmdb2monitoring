import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import kafka from 'kafkajs';
import { kafkaConfig, Transport } from '../transport.mjs';

const topicKeys = ['CMDB_WEBHOOKS_TOPIC','CMDB_DEPENDENCIES_TOPIC','DEPENDENCY_RESULTS_TOPIC',
  'ZABBIX_RESPONSES_TOPIC','DEPENDENCIES_DLQ_TOPIC','LOGS_KAFKA_TOPIC'];

// Opt in with C2M_BROKER_TEST=1. Never inherit deployment credentials, topics or group IDs.
function isolatedEnv(input) {
  const env = {DEPENDENCIES_GROUP_ID:'c2m-test.'+randomUUID()};
  for (const key of [...topicKeys,'KAFKA_BOOTSTRAP_SERVERS','KAFKA_SECURITY_PROTOCOL',
    'KAFKA_USERNAME','KAFKA_PASSWORD','KAFKA_SASL_MECHANISM','KAFKA_SSL_CA_LOCATION']) {
    env[key]=input['C2M_TEST_'+key];
  }
  assert.ok(env.KAFKA_BOOTSTRAP_SERVERS?.trim() && env.KAFKA_SECURITY_PROTOCOL?.trim(),
    'Set C2M_TEST_KAFKA_BOOTSTRAP_SERVERS and C2M_TEST_KAFKA_SECURITY_PROTOCOL');
  for (const key of topicKeys) {
    assert.match(env[key] ?? '',/^c2m-test\.[\w-]+\.[\w.-]+$/,'Set C2M_TEST_'+key+' to c2m-test.<run>.<topic>');
  }
  assert.equal(new Set(topicKeys.map(key=>env[key])).size,topicKeys.length,'Test topics must be distinct');
  return env;
}

test('broker preflight rejects defaults, missing, shared or duplicate topics before connecting',()=>{
  const input={C2M_TEST_KAFKA_BOOTSTRAP_SERVERS:'test:9092',C2M_TEST_KAFKA_SECURITY_PROTOCOL:'Plaintext'};
  assert.throws(()=>isolatedEnv({KAFKA_BOOTSTRAP_SERVERS:'other:9092'}),/C2M_TEST_KAFKA/);
  assert.throws(()=>isolatedEnv(input),/C2M_TEST_CMDB_WEBHOOKS_TOPIC/);
  for (const key of topicKeys) input['C2M_TEST_'+key]='c2m-test.run.'+key;
  assert.ok(isolatedEnv(input).DEPENDENCIES_GROUP_ID.startsWith('c2m-test.'));
  assert.throws(()=>isolatedEnv({...input,C2M_TEST_LOGS_KAFKA_TOPIC:'cmdbdependencies2kafka.logs'}),/LOGS_KAFKA_TOPIC/);
  assert.throws(()=>isolatedEnv({...input,C2M_TEST_LOGS_KAFKA_TOPIC:input.C2M_TEST_CMDB_WEBHOOKS_TOPIC}),/distinct/);
});

test('isolated Kafka: keyed record, consumer failure, rejoin and delivery', {
  skip:process.env.C2M_BROKER_TEST!=='1', timeout:90000
},async t=>{
  const env=isolatedEnv(process.env);
  const transport=new Transport(env);
  const admin=new kafka.Kafka(kafkaConfig(env)).admin();
  t.after(()=>Promise.all([transport.disconnect(),transport.closeLogs(),admin.disconnect()]));
  await admin.connect();
  const topics=topicKeys.map(key=>env[key]);
  const metadata=await admin.fetchTopicMetadata({topics});
  const counts=new Map(metadata.topics.map(topic=>[topic.name,topic.partitions.length]));
  for (const topic of topics) assert.ok(counts.get(topic)>0,'Pre-create all isolated test topics');
  const partitions=counts.get(transport.topics.root);
  assert.ok(partitions>1,'Root test topic must have multiple partitions');
  const offsets=async()=> (await admin.fetchTopicOffsets(transport.logs)).reduce((n,p)=>n+BigInt(p.offset),0n);
  const before=await offsets();
  env.LOGS_ENABLED='true';
  await transport.log('cmdbdependencies2kafka',{message:'service_started'});
  assert.ok(await offsets()>before);
  assert.equal(transport.connected,false);

  const event={triggerType:'dependency',entityId:'123456789',correlationId:randomUUID(),recalculationId:randomUUID()};
  let crash=true, firstKey, delivered;
  function receive(kind,key,value) {
    if (kind!=='root' || value?.recalculationId!==event.recalculationId) return;
    if (crash) {
      firstKey=key;
      throw new kafka.KafkaJSNonRetriableError('intentional test failure');
    }
    delivered={key,value};
  }
  async function waitUntil(predicate) {
    for (let i=0;i<300 && !predicate();i++) await wait(50);
    assert.ok(predicate(),'Expected consumer state not observed');
  }
  await transport.connect(receive);
  assert.equal(transport.connected,true);
  const first=transport.consumer;
  await transport.send(event);
  await waitUntil(()=>!transport.connected);
  assert.ok(firstKey,'The first record after readiness must reach the consumer');
  assert.equal(transport.error,'kafka_consumer_failed');
  await transport.connect(receive);
  assert.equal(transport.consumer,first);
  await wait(Math.max(0,transport.nextTry-Date.now())+10);
  crash=false;
  await transport.connect(receive);
  assert.equal(transport.connected,true);
  assert.notEqual(transport.consumer,first);
  assert.equal(transport.error,null);
  await waitUntil(()=>Boolean(delivered));
  assert.equal(delivered.key,firstKey,'Retry must redeliver the original offset without another send');
  assert.deepEqual(delivered.value,event);
  assert.equal(delivered.key.split(':')[1],String(0xcbf43926 % partitions));
});
