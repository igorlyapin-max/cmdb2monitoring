import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { Kafka, logLevel, Partitioners } from 'kafkajs';

// Match librdkafka consistent_random for keyed records on the shared webhook topic.
function createPartitioner() {
  const unkeyed = Partitioners.DefaultPartitioner();
  return ({topic,partitionMetadata,message}) => {
    if (message.partition != null) return message.partition;
    if (message.key?.length) return crc32(message.key) % partitionMetadata.length;
    return unkeyed({topic,partitionMetadata,message:{...message,key:null}});
  };
}

function resolvedCredential(value) {
  return typeof value==='string' && value.trim()!=='' && !/^\s*(?:secret|aapm):\/\//i.test(value);
}

export function kafkaConfig(env) {
  const brokers = (env.KAFKA_BOOTSTRAP_SERVERS || '').split(',').map(s=>s.trim());
  const protocol = (env.KAFKA_SECURITY_PROTOCOL || 'SaslSsl').toLowerCase().replace(/[-_]/g,'');
  // KafkaJS splits bootstrap addresses at ':', including inside IPv6 literals.
  const validBrokers = brokers.every(address=>{
    const match = /^[\w.-]+:(\d+)$/.exec(address);
    return match && Number(match[1])>0 && Number(match[1])<=65535;
  });
  if (!validBrokers || !['plaintext','ssl','saslplaintext','saslssl'].includes(protocol)) {
    throw Error('kafka_config_invalid');
  }
  if (protocol.endsWith('plaintext') && env.NODE_ENV?.trim().toLowerCase()==='production' &&
      env.ALLOW_PLAINTEXT_KAFKA!=='true') throw Error('kafka_plaintext_forbidden');
  const ssl = protocol.endsWith('ssl') && (env.KAFKA_SSL_CA_LOCATION
    ? {ca:[readFileSync(env.KAFKA_SSL_CA_LOCATION,'utf8')]} : true);
  let sasl;
  if (protocol.startsWith('sasl')) {
    const mechanism = {plain:'plain',scramsha256:'scram-sha-256',scramsha512:'scram-sha-512'}[
      (env.KAFKA_SASL_MECHANISM || 'Plain').toLowerCase().replace(/[-_]/g,'')];
    if (typeof mechanism!=='string' || !resolvedCredential(env.KAFKA_USERNAME) || !resolvedCredential(env.KAFKA_PASSWORD))
      throw Error('kafka_credentials_invalid');
    sasl = {mechanism,username:env.KAFKA_USERNAME,password:env.KAFKA_PASSWORD};
  }
  return {brokers,ssl,sasl,clientId:'cmdbdependencies2kafka',logLevel:logLevel.NOTHING,retry:{retries:3}};
}

// Check only the worker's routes on activation. KafkaJS admin metadata never
// creates topics; no business records or probe messages are written.
async function checkRoutes(kafka,routes) {
  const admin=kafka.admin();
  try {
    await admin.connect();
    for (const [role,topic] of Object.entries(routes)) {
      try {
        const metadata=await admin.fetchTopicMetadata({topics:[topic]});
        if (!metadata.topics.some(item=>item.name===topic && item.partitions.length))
          throw Error('kafka_topic_unavailable_'+role);
      } catch (error) {
        if (error.type==='UNKNOWN_TOPIC_OR_PARTITION') throw Error('kafka_topic_missing_'+role);
        if (error.type==='TOPIC_AUTHORIZATION_FAILED') throw Error('kafka_topic_denied_'+role);
        throw error;
      }
    }
  } finally { await admin.disconnect(); }
}

async function initialOffsets(kafka,groupId,assignment) {
  const topics=Object.keys(assignment).filter(topic=>assignment[topic].length);
  if (!topics.length) throw Error('kafka_assignment_empty');
  const admin=kafka.admin();
  try {
    await admin.connect();
    // resolveOffsets:true would also rewrite existing commits via a temporary consumer.
    const stored=await admin.fetchOffsets({groupId,topics,resolveOffsets:false});
    const starts=[];
    for (const topic of topics) {
      const offsets=new Map(stored.find(item=>item.topic===topic)?.partitions.map(p=>[p.partition,p.offset]));
      const missing=assignment[topic].filter(partition=>{
        const offset=offsets.get(partition);
        if (offset==='-1') return true;
        if (!/^\d+$/.test(offset)) throw Error('kafka_offsets_invalid');
        return false;
      });
      if (!missing.length) continue;
      const ends=new Map((await admin.fetchTopicOffsets(topic)).map(p=>[p.partition,p.offset]));
      for (const partition of missing) {
        const offset=ends.get(partition);
        if (!/^\d+$/.test(offset)) throw Error('kafka_offsets_invalid');
        starts.push({topic,partition,offset});
      }
    }
    return starts;
  } finally { await admin.disconnect(); }
}

export class Transport {
  constructor(env, KafkaClient=Kafka, prepareKafka) {
    this.prepareKafka=prepareKafka;
    this.env = env;
    this.KafkaClient = KafkaClient;
    this.topics = {root:env.CMDB_WEBHOOKS_TOPIC || 'cmdbuild.webhooks',
      related:env.CMDB_DEPENDENCIES_TOPIC || 'cmdbuild.dependencies',
      summary:env.DEPENDENCY_RESULTS_TOPIC || 'cmdbuild.dependency.results',
      result:env.ZABBIX_RESPONSES_TOPIC || 'zabbix.host.responses'};
    this.dlq = env.DEPENDENCIES_DLQ_TOPIC || 'cmdbuild.dependencies.dlq';
    this.logs = env.LOGS_KAFKA_TOPIC || 'cmdbdependencies2kafka.logs';
    this.connected = false;
    this.error = null;
    this.lag = 0;
    this.nextTry = 0;
    this.logRetryAt = 0;
    this.logWrites = new Set();
  }
  assertTopics() {
    // Reserve the other business routes without subscribing to them or requesting metadata.
    const topics = [...Object.values(this.topics),this.dlq,this.logs,
      this.env.ZABBIX_REQUESTS_TOPIC || 'zabbix.host.requests',
      this.env.ZABBIX_BINDINGS_TOPIC || 'zabbix.host.bindings'];
    if (new Set(topics).size!==topics.length) throw Error('kafka_topic_collision');
  }
  // Logs must not depend on consumer membership or activate processing when
  // dependencies are disabled. Bound in-flight records during a broker outage.
  async log(service,record) {
    if (this.env.LOGS_ENABLED!=='true' || Date.now()<this.logRetryAt) return;
    if (this.logWrites.size>=100) throw Error('log_queue_full');
    const send=async()=>{
      this.assertTopics();
      if (!this.logger) {
        const kafka=new this.KafkaClient(kafkaConfig(this.env));
        this.logger=kafka.producer({allowAutoTopicCreation:false,createPartitioner:Partitioners.DefaultPartitioner});
        this.loggerReady=this.logger.connect();
      }
      await this.loggerReady;
      await this.logger.send({topic:this.logs,acks:-1,messages:[{key:service,value:JSON.stringify(record)}]});
    };
    const pending=send();
    this.logWrites.add(pending);
    try { await pending; }
    catch {
      this.logRetryAt=Date.now()+15000;
      const logger=this.logger;
      this.logger=null;
      await logger?.disconnect().catch(()=>{});
      throw Error('log_publish_failed');
    } finally { this.logWrites.delete(pending); }
  }
  async closeLogs() {
    await Promise.allSettled(this.logWrites);
    await this.logger?.disconnect();
  }
  async connect(receive,manualOnly=false) {
    if (this.connected || this.connecting || Date.now()<this.nextTry) return;
    this.connecting=true;
    let failed=false;
    try {
      await this.disconnect();
      this.assertTopics();
      // Never commit offsets on behalf of another production consumer.
      const groupId=this.env.DEPENDENCIES_GROUP_ID ?? 'cmdbdependencies2kafka';
      if (!groupId.trim() || groupId!==groupId.trim()) throw Error('kafka_group_invalid');
      if (['cmdbkafka2zabbix','zabbixrequests2api','zabbixbindings2cmdbuild'].includes(groupId))
        throw Error('kafka_group_collision');
      const kafka = new this.KafkaClient(kafkaConfig(this.env));
      const {root,summary,result}=this.topics;
      const inputs=manualOnly ? {summary,result} : this.topics;
      this.manualOnly=manualOnly;
      await checkRoutes(kafka,{...inputs,root,dlq:this.dlq});
      const producer = kafka.producer({allowAutoTopicCreation:false,createPartitioner});
      const consumer = kafka.consumer({groupId,
        allowAutoTopicCreation:false,retry:{restartOnFailure:async()=>false}});
      Object.assign(this,{producer,consumer});
      const lag = new Map();
      const subscriptions=Object.values(inputs).map(topic=>({topic}));
      let assignment, running=false;
      const active = ()=>this.consumer===consumer && !failed;
      const fail = ()=>{
        if (!active()) return;
        failed=true;
        this.connected=false;
        this.error='kafka_consumer_failed';
        this.nextTry=Date.now()+5000;
      };
      consumer.on(consumer.events.CRASH,fail);
      consumer.on(consumer.events.DISCONNECT,fail);
      consumer.on(consumer.events.REBALANCING,()=>{
        if (!active()) return;
        assignment=null;
        this.connected=false;
        this.nextTry=Date.now()+30000;
      });
      const initialize=async joined=>{
        const current=()=>active() && assignment===joined;
        try {
          const starts=await initialOffsets(kafka,groupId,joined);
          if (!current()) return;
          if (starts.length) {
            await consumer.commitOffsets(starts);
            if (!current()) return;
            // A paused fetch may already have resolved "latest" locally. Pin that cursor too.
            for (const start of starts) consumer.seek(start);
          }
          consumer.resume(subscriptions);
          this.connected=true;
          this.error=null;
          this.nextTry=0;
        } catch {
          if (current()) fail();
        }
      };
      consumer.on(consumer.events.GROUP_JOIN,({payload})=>{
        if (!active()) return;
        this.connected=false;
        this.nextTry=Date.now()+30000;
        consumer.pause(subscriptions);
        assignment=payload.memberAssignment;
        lag.clear();
        this.lag=0;
        if (running) void initialize(assignment);
      });
      consumer.on(consumer.events.END_BATCH_PROCESS,({payload:p})=>{
        if (!active()) return;
        lag.set(p.topic+':'+p.partition,Number(p.offsetLag)||0);
        this.lag=[...lag.values()].reduce((a,b)=>a+b,0);
      });
      await producer.connect();
      await consumer.connect();
      const topics = new Map(Object.entries(inputs).map(([kind,name])=>[name,kind]));
      await consumer.subscribe({topics:[...topics.keys()],fromBeginning:false});
      await consumer.run({eachMessage:async({topic,partition,message})=>{
        let value;
        try { value=JSON.parse(message.value?.toString()); } catch { value=null; }
        await receive(topics.get(topic),topic+':'+partition+':'+message.offset,value);
      }});
      // KafkaJS may resolve run() after onCrash instead of rejecting it.
      if (this.consumer!==consumer) return;
      running=true;
      if (!assignment || failed) throw Error('kafka_group_join_missing');
      await initialize(assignment);
      if (failed) await this.disconnect();
    } catch (err) {
      if (!failed) {
        this.error = /^kafka_[a-z_]+$/.test(err?.message) ? err.message : 'kafka_connect_failed';
        this.nextTry=Date.now()+15000;
      }
      await this.disconnect();
    } finally { this.connecting=false; }
  }
  async disconnect() {
    const {producer,consumer} = this;
    this.consumer=this.producer=null;
    this.connected=false;
    this.lag=0;
    await Promise.allSettled([consumer?.disconnect(),producer?.disconnect()]);
  }
  async publish(topic,key,value,headers={}) {
    if (!this.connected) throw Error('kafka_unavailable');
    await this.producer.send({topic,acks:-1,messages:[{key,headers,value:JSON.stringify(value)}]});
  }
  send(event) {
    return this.publish(this.topics.root,event.entityId,event,
      {correlationId:event.correlationId,eventType:'update',source:'cmdbuild'});
  }
  async dead(key,value) {
    if (this.connected) return this.publish(this.dlq,key,value);
    // Drain a retained DLQ without joining the consumer group.
    await this.prepareKafka?.();
    const producer=new this.KafkaClient(kafkaConfig(this.env)).producer({allowAutoTopicCreation:false,createPartitioner});
    try {
      await producer.connect();
      await producer.send({topic:this.dlq,acks:-1,messages:[{key,value:JSON.stringify(value)}]});
    } finally { await producer.disconnect().catch(()=>{}); }
  }
}
