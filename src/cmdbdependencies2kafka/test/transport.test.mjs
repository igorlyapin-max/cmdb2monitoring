import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { kafkaConfig, Transport } from '../transport.mjs';

function fixture(t, run = consumer => consumer.join(), offsets = {}) {
  t.mock.timers.enable({apis:['Date'],now:100000});
  const attempts = [];
  class Client {
    constructor() { attempts.push(this); }
    admin() {
      return {
        connect:async()=>{}, disconnect:async()=>{ this.adminClosed=true; },
        fetchOffsets:async query=>{
          this.query=query;
          return query.topics.map(topic=>({topic,partitions:[0,1,2].map(partition=>({
            partition,offset:offsets[topic]?.[partition] ?? '0'
          }))}));
        },
        fetchTopicOffsets:async topic=>{
          this.endsRead=topic;
          return [{partition:2,offset:'9007199254740995'}];
        }
      };
    }
    producer(options) {
      assert.equal(options.allowAutoTopicCreation,false);
      this.partition = options.createPartitioner();
      return {
        connect:async()=>{}, disconnect:async()=>{ this.closed=true; },
        send:async record=>{ this.sent=record; }
      };
    }
    consumer(options) {
      assert.equal(options.allowAutoTopicCreation,false);
      this.options=options;
      const events = ['GROUP_JOIN','REBALANCING','DISCONNECT','CRASH','END_BATCH_PROCESS'];
      const consumer = Object.assign(new EventEmitter(),{
        events:Object.fromEntries(events.map(event=>[event,event])),
        connect:async()=>{}, disconnect:async()=>consumer.emit('DISCONNECT'),
        subscribe:async config=>{ this.subscription=config; },
        join:(memberAssignment=Object.fromEntries(this.subscription.topics.map(topic=>[topic,[0,1,2]])))=>
          consumer.emit('GROUP_JOIN',{payload:{memberAssignment}}),
        pause:topics=>{ this.paused=topics; },
        resume:()=>{ this.paused=null; },
        commitOffsets:async starts=>{ this.committed=starts; },
        seek:start=>{ (this.seeks??=[]).push(start); },
        run:async ({eachMessage})=>{
          this.deliver=eachMessage;
          if (attempts.length===1) await run(consumer);
          else consumer.join();
        }
      });
      return consumer;
    }
  }
  const transport = new Transport({KAFKA_BOOTSTRAP_SERVERS:'stub:9092',KAFKA_SECURITY_PROTOCOL:'Plaintext'},Client);
  return {transport,attempts};
}

test('KafkaJS accepts DNS and IPv4 only, including every broker in a list',()=>{
  const config=brokers=>kafkaConfig({KAFKA_SECURITY_PROTOCOL:'Plaintext',KAFKA_BOOTSTRAP_SERVERS:brokers});
  assert.deepEqual(config('broker.test:9092, 127.0.0.1:9093').brokers,['broker.test:9092','127.0.0.1:9093']);
  for (const address of ['[::1]:9092','::1:9092','broker:9092,[2001:db8::1]:9093','host:0','host:65536']) {
    assert.throws(()=>config(address),/kafka_config_invalid/);
  }
});

test('only fresh assigned partitions start at the end; readiness waits for the commit',async t=>{
  const topic='cmdbuild.webhooks';
  const commit=Promise.withResolvers();
  const {transport,attempts}=fixture(t,consumer=>{
    consumer.commitOffsets=starts=>{ attempts[0].committed=starts; return commit.promise; };
    consumer.join({[topic]:[0,1,2],'cmdbuild.dependencies':[0]});
  },{[topic]:['0','9007199254740993','-1'],'cmdbuild.dependencies':['10','-1','-1']});
  const connecting=transport.connect();
  await flush();
  const client=attempts[0];
  assert.equal(transport.connected,false);
  assert.ok(client.paused);
  assert.deepEqual(client.query,{groupId:'cmdbdependencies2kafka',topics:[topic,'cmdbuild.dependencies'],resolveOffsets:false});
  assert.equal(client.endsRead,topic);
  const expected=[{topic,partition:2,offset:'9007199254740995'}];
  assert.deepEqual(client.committed,expected);
  assert.equal(client.seeks,undefined);
  await assert.rejects(transport.send({}),/kafka_unavailable/);
  commit.resolve();
  await connecting;
  assert.deepEqual(client.seeks,expected);
  assert.equal(client.paused,null);
  assert.equal(client.adminClosed,true);
  assert.equal(transport.connected,true);
});

test('a returning group keeps its commits without fetching latest, seeking or committing',async t=>{
  const {transport,attempts}=fixture(t);
  await transport.connect();
  assert.equal(transport.connected,true);
  assert.equal(attempts[0].committed,undefined);
  assert.equal(attempts[0].seeks,undefined);
  assert.equal(attempts[0].endsRead,undefined);
});

test('failed startup commit cannot signal ready or advance the cursor',async t=>{
  const {transport,attempts}=fixture(t,consumer=>{
    consumer.commitOffsets=async()=>{ throw Error('broker error'); };
    consumer.join();
  },{'cmdbuild.webhooks':['0','1','-1']});
  await transport.connect();
  assert.equal(transport.connected,false);
  assert.equal(transport.error,'kafka_consumer_failed');
  assert.equal(transport.nextTry,Date.now()+5000);
  assert.equal(attempts[0].seeks,undefined);
  assert.equal(attempts[0].closed,true);
});

test('a stale assignment cannot seek or resume after a rebalance',async t=>{
  const commit=Promise.withResolvers();
  const {transport,attempts}=fixture(t,consumer=>{
    consumer.commitOffsets=()=>commit.promise;
    consumer.join();
  },{'cmdbuild.webhooks':['0','1','-1']});
  const connecting=transport.connect();
  await flush();
  transport.consumer.emit('REBALANCING');
  commit.resolve();
  await connecting;
  assert.equal(transport.connected,false);
  assert.equal(attempts[0].seeks,undefined);
  transport.consumer.join({'cmdbuild.webhooks':[0]});
  await flush();
  assert.equal(transport.connected,true);
});

test('run without GROUP_JOIN fails closed; retries once after backoff',async t=>{
  const {transport,attempts}=fixture(t,()=>{});
  await Promise.all([transport.connect(),transport.connect()]);
  assert.equal(transport.connected,false);
  assert.equal(transport.error,'kafka_group_join_missing');
  assert.equal(transport.nextTry,Date.now()+15000);
  assert.equal(attempts[0].closed,true);
  await assert.rejects(transport.send({}),/kafka_unavailable/);
  t.mock.timers.tick(14999);
  await transport.connect();
  assert.equal(attempts.length,1);
  t.mock.timers.tick(1);
  await transport.connect();
  assert.equal(attempts.length,2);
  assert.equal(transport.connected,true);
  assert.equal(transport.error,null);
  assert.equal(transport.nextTry,0);
});

for (const events of [['CRASH'],['GROUP_JOIN','CRASH'],['DISCONNECT','CRASH','GROUP_JOIN']]) {
  test('run resolves after '+events.join(' -> ')+'; failure wins',async t=>{
    const {transport,attempts}=fixture(t,consumer=>{
      for (const event of events) event==='GROUP_JOIN' ? consumer.join() : consumer.emit(event);
    });
    await transport.connect();
    assert.equal(transport.connected,false);
    assert.equal(transport.error,'kafka_consumer_failed');
    assert.equal(transport.nextTry,Date.now()+5000);
    assert.equal(await attempts[0].options.retry.restartOnFailure(),false);
    assert.equal(attempts[0].closed,true);
    t.mock.timers.tick(4999);
    await transport.connect();
    assert.equal(attempts.length,1);
    t.mock.timers.tick(1);
    await transport.connect();
    assert.equal(transport.connected,true);
    assert.equal(transport.error,null);
    assert.equal(transport.nextTry,0);
  });
}

test('run rejection does not expose the broker error or keep a joined consumer ready',async t=>{
  const {transport}=fixture(t,consumer=>{
    consumer.join();
    throw Error('sensitive failure');
  });
  await transport.connect();
  assert.equal(transport.connected,false);
  assert.equal(transport.error,'kafka_connect_failed');
  assert.equal(transport.nextTry,Date.now()+15000);
});

test('rebalance, crash after startup and stale events from a previous consumer',async t=>{
  const {transport,attempts}=fixture(t);
  await transport.connect();
  const first=transport.consumer;
  first.emit('REBALANCING');
  assert.equal(transport.connected,false);
  await transport.connect();
  assert.equal(attempts.length,1);
  first.join();
  await flush();
  assert.equal(transport.connected,true);
  first.emit('CRASH');
  first.join();
  assert.equal(transport.connected,false);
  assert.equal(transport.error,'kafka_consumer_failed');
  t.mock.timers.tick(5000);
  await transport.connect();
  assert.notEqual(transport.consumer,first);
  first.emit('CRASH');
  first.emit('END_BATCH_PROCESS',{payload:{topic:'old',partition:1,offsetLag:33}});
  assert.equal(transport.connected,true);
  assert.equal(transport.lag,0);
  assert.equal(transport.error,null);
  const second=transport.consumer;
  await transport.disconnect();
  second.join();
  assert.equal(transport.connected,false);
  assert.equal(transport.nextTry,0);
});

test('shared root key uses unsigned librdkafka CRC32 over UTF-8, including unavailable partitions',async t=>{
  const {transport,attempts}=fixture(t);
  await transport.connect();
  const event={entityId:'11',triggerType:'dependency',recalculationId:randomUUID(),correlationId:randomUUID()};
  await transport.send(event);
  const {partition,sent}=attempts[0];
  const [message]=sent.messages;
  assert.equal(sent.topic,transport.topics.root);
  assert.equal(message.key,'11');
  assert.deepEqual(JSON.parse(message.value),event);
  assert.deepEqual(message.headers,{correlationId:event.correlationId,eventType:'update',source:'cmdbuild'});
  const partitionMetadata=Array.from({length:7},(_,partitionId)=>({partitionId,leader:partitionId===4?1:-1}));
  const select=message=>partition({topic:sent.topic,partitionMetadata,message});
  assert.equal(select(message),2); // 0xd65a1577 % 7
  assert.equal(select({key:'123456789'}),5); // 0xcbf43926 % 7
  assert.equal(select({key:Buffer.from('123456789')}),5);
  assert.equal(select({key:'\u043a\u043b\u044e\u0447'}),1);
  assert.equal(select({key:'11',partition:0}),0);
  for (const key of [null,undefined,'',Buffer.alloc(0)]) assert.equal(select({key}),4);
});

test('summary and writer result retain dependency IDs and origin offsets',async t=>{
  const {transport,attempts}=fixture(t);
  const received=[];
  await transport.connect((...args)=>received.push(args));
  const {subscription,deliver}=attempts[0];
  assert.deepEqual(subscription,{topics:Object.values(transport.topics),fromBeginning:false});
  const ids={recalculationId:randomUUID(),attemptId:randomUUID(),correlationId:randomUUID()};
  const requestId=randomUUID();
  const summary={...ids,requestIds:[requestId],published:1,skipped:0,reasons:[]};
  const result={...ids,requestId,success:true};
  for (const [kind,value] of Object.entries({summary,result})) {
    const topic=transport.topics[kind];
    await deliver({topic,partition:2,message:{offset:'123',value:Buffer.from(JSON.stringify(value))}});
    assert.deepEqual(received.shift(),[kind,topic+':2:123',value]);
  }
});
