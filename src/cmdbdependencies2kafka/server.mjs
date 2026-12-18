import { createHash } from 'node:crypto';
import { mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Engine } from './engine.mjs';
import { Store } from './store.mjs';
import { Transport } from './transport.mjs';
import { createApi } from './http.mjs';
import { createGraph } from './graph.mjs';
import { createCredentials } from './pam.mjs';

const env = process.env;
if (/^(secret|aapm):\/\//i.test(process.env.DEPENDENCIES_ADMIN_TOKEN?.trim())) {
  throw new Error('DEPENDENCIES_ADMIN_TOKEN requires a dedicated token, not a PAM reference.');
}
const transport = new Transport({...env}, undefined, prepareKafka);
const counters = {pamFailures:0,logFailures:0};
const credentials = createCredentials(env,counters);
async function prepareKafka() {
  Object.assign(transport.env,await credentials.kafka());
}
const pendingLogs = new Set();
const service = 'cmdbdependencies2kafka';
const log = (level,message,labels={})=>{
  if (['Basic','Verbose'].includes(level) && (env.DEBUG_ENABLED!=='true' ||
      level==='Verbose' && env.DEBUG_LEVEL!=='Verbose')) return;
  const record = {'@timestamp':new Date().toISOString(),'service.name':service,
    'service.environment':env.NODE_ENV || 'development','log.level':level,message,labels};
  (level==='Error'?console.error:console.log)(JSON.stringify(record));
  if (env.LOGS_ENABLED==='true') {
    if (pendingLogs.size>=100 || Date.now()<transport.logRetryAt) {
      counters.logFailures++;
      return;
    }
    const pending = prepareKafka().then(()=>transport.log(service,record)).catch(error=>{
      transport.logRetryAt=Date.now()+15000;
      counters.logFailures++;
      const code = ['pam_config_invalid','pam_unavailable'].includes(error.message) ? error.message : 'log_publish_failed';
      console.error(JSON.stringify({...record,'log.level':'Error',message:'log_publish_failed',labels:{code}}));
    }).finally(()=>pendingLogs.delete(pending));
    pendingLogs.add(pending);
  }
};

async function openStore(dir) {
  await mkdir(dir,{recursive:true,mode:0o700});
  const file = join(dir,'dependencies.sqlite');
  const check = new DatabaseSync(file);
  let corrupt = false;
  try { corrupt = check.prepare('PRAGMA quick_check').get().quick_check!=='ok'; }
  catch (error) {
    if (![11,26].includes(error.errcode)) throw error;
    corrupt=true;
  } finally { check.close(); }
  if (corrupt) {
    const suffix = '.quarantine-'+Date.now();
    for (const part of ['','-wal','-shm']) {
      try { await rename(file+part,file+part+suffix); }
      catch (error) { if (part==='' || error.code!=='ENOENT') throw error; }
    }
    log('Error','index_corrupt_quarantined');
  }
  const store = new Store(file);
  if (corrupt) store.put('error','index_corrupt_quarantined');
  return store;
}
const store = await openStore(env.STATE_DIR || './state');
const bindingClass = env.CMDBUILD_BINDING_CLASS || 'ZabbixHostBinding';
const graph = createGraph({baseUrl:env.CMDBUILD_BASE_URL,credentials:credentials.cmdb,bindingClass,
  mainHostIdAttribute:env.CMDBUILD_MAIN_HOST_ID_ATTRIBUTE || 'zabbix_main_hostid'});
const engine = new Engine({store,graph,transport,source:env.CMDBUILD_SOURCE_ID,bindingClass,log,
  readSnapshot:async()=>{
    try {
      const bytes=await readFile(env.RULES_PATH);
      return {rules:JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')),
        revision:createHash('sha256').update(bytes).digest('hex')};
    }
    catch (err) { throw Error(err instanceof SyntaxError?'rules_invalid':'rules_unreadable'); }
  }});
engine.deliveryCounters = counters;
if (store.recovered) log('Info','queue_recovered',{count:store.recovered});
const api = createApi(engine,env);
api.listen(Number(env.PORT || 5084),env.HOST || '127.0.0.1',()=>log('Info','service_started'));
let stopping=false;
function stop() {
  stopping=true;
  engine.manual.stopping=true;
  api.close();
  engine.epoch++;
}
process.once('SIGTERM',stop);
process.once('SIGINT',stop);

let connection;
while (!stopping) {
  const manualOnly=!engine.settings.enabled;
  const needed=!manualOnly || engine.manual.needsKafka() || engine.lifecycle.needsKafka();
  if (!connection && transport.consumer && (!needed || manualOnly!==transport.manualOnly)) {
    await transport.disconnect();
    transport.error=null;
  }
  if (needed && !transport.connected && !connection && Date.now()>=transport.nextTry) {
    connection = prepareKafka().then(()=>transport.connect((...args)=>engine.receive(...args),manualOnly)).catch(error=>{
      transport.error = ['pam_config_invalid','pam_unavailable'].includes(error.message) ? error.message : 'kafka_connect_failed';
      transport.nextTry=Date.now()+15000;
    }).finally(()=>{
      if (transport.error) log('Error','connection_failed',{code:transport.error});
      connection=null;
    });
  }
  if (!transport.connected || manualOnly===transport.manualOnly) await engine.tick();
  await wait(50);
}
await connection;
await engine.manual.inFlight;
await engine.deadSending;
await transport.disconnect();
await Promise.allSettled(pendingLogs);
await transport.closeLogs();
store.db.close();
