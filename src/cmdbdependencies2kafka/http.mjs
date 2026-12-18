import { createServer } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { invalid } from './store.mjs';

const hash = text => createHash('sha256').update(text).digest();
async function body(req) {
  const chunks = [];
  let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    if (size>262144) invalid('Превышен размер запроса');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { invalid('Некорректный JSON'); }
}

export function metrics(engine) {
  const {index,manual} = engine.status();
  const c = engine.counters;
  const age = timestamp => timestamp ? Math.max(0,(engine.clock()-new Date(timestamp).getTime())/1000) : 0;
  return Object.entries({
    lifecycle_pending:engine.lifecycle.pending(),
    lifecycle_refused_total:engine.store.meta('lifecycleRefused',0),
    manual_revision_conflicts_total:engine.store.meta('manualConflicts',0),
    manual_stopped_total:engine.store.meta('manualStopped',0),
    manual_read_failures_total:engine.store.meta('manualReadFailures',0),
    queue_recovered_total:engine.store.meta('queueRecovered',0),
    queue_recovery_errors_total:engine.store.meta('queueRecoveryErrors',0),
    manual_queue:manual.queued,manual_waiting:manual.waiting,manual_applied:manual.applied,
    manual_failed:manual.failed,manual_skipped:manual.skipped,manual_last_duration_seconds:manual.lastDurationSeconds,
    index_ready:Number(index.state==='ready'),index_entities:index.entities,index_edges:index.edges,
    index_age_seconds:age(index.lastSync),events_total:c.events,events_merged_total:c.merged,
    events_ignored_total:c.ignored,cycles_total:c.cycles,queue_depth:index.queued,
    queue_paused:index.paused,queue_waiting:index.waiting,dlq_depth:index.dead,
    consumer_ready:Number(index.consumerReady),processing_enabled:Number(engine.settings.enabled),
    dlq_error:Number(Boolean(index.dlqError)),dlq_failures_total:c.dlqFailures,retries_total:c.retries,
    manual_retries_total:engine.store.meta('manualRetries',0),recalculations_partial:index.partial,
    pam_failures_total:engine.deliveryCounters?.pamFailures ?? 0,log_failures_total:engine.deliveryCounters?.logFailures ?? 0,
    queue_oldest_age_seconds:age(index.oldest),recalculations_total:c.runs,
    recalculation_duration_seconds_sum:c.duration,recalculation_duration_seconds_count:c.runs,
    bulk_pending:index.pending,recalculations_failed:index.failed,inbox_depth:index.inbox,kafka_lag:index.lag
  }).map(([name,value])=>'dependency_'+name+' '+value+'\n').join('');
}

export function createApi(engine,env) {
  const token = env.DEPENDENCIES_ADMIN_TOKEN;
  const version = {applicationVersion:env.APPLICATION_VERSION || '0.0.0.0',gitRevision:env.GIT_REVISION || 'unknown',
    buildProvenance:env.BUILD_PROVENANCE || 'unverified-local',sourceState:env.SOURCE_STATE || 'dirty-or-unverified'};
  return createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    const json = (code,data)=>{
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(data));
    };
    try {
      const {pathname:path,searchParams} = new URL(req.url,'http://localhost');
      if (req.method==='GET' && (path==='/health' || path==='/ready')) {
        const ok = path==='/health' || !engine.settings.enabled ||
          engine.transport.connected && engine.status().index.state==='ready';
        return json(ok?200:503,{status:ok?'ok':'unavailable',...version});
      }
      if (req.method==='GET' && path==='/metrics') {
        const data = metrics(engine);
        res.writeHead(200,{'Content-Type':'text/plain; version=0.0.4; charset=utf-8'});
        return res.end(data);
      }
      if (!token || !timingSafeEqual(hash(req.headers.authorization || ''),hash('Bearer '+token)))
        return json(401,{error:'unauthorized'});
      if (req.method==='GET' && path==='/admin/status') return json(200,engine.status());
      if (req.method==='GET' && path==='/admin/lifecycle') {
        const offset=Number(searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(offset) || offset<0) invalid('Invalid page');
        return json(200,engine.lifecycle.page(offset));
      }
      const lifecycle=path.match(/^\/admin\/lifecycle\/(propose|claim|done|failed|approve|cancel)$/);
      if (req.method==='POST' && lifecycle) {
        await engine.lifecycle.command(lifecycle[1],await body(req));
        return json(200,{ok:true});
      }
      const manual=engine.manual;
      if (path==='/admin/manual/search' && req.method==='POST') {
        const input=await body(req);
        if (!/^[a-f0-9]{64}$/.test(input?.expectedRevision)) invalid('Invalid rules revision');
        return json(202,await manual.create(input));
      }
      const preview=path.match(/^\/admin\/manual\/search\/([a-f0-9-]+)\/(page|select|start)$/);
      if (preview && req.method==='POST') {
        const [,id,command]=preview;
        const input=await body(req);
        if (command==='start') return json(202,await manual.start(id,input));
        if (command==='select') return json(200,manual.select(id,input));
        const offset=input.offset ?? 0;
        if (!Number.isSafeInteger(offset) || offset<0) invalid('Invalid page');
        return json(200,manual.page(id,input.initiator,50,offset));
      }
      const control=path.match(/^\/admin\/manual\/operations\/([a-f0-9-]+)\/(pause|resume|cancel|retry)$/);
      if (control && req.method==='POST') return json(200,await manual.action(control[1],control[2]));
      const journal = path.match(/^\/admin\/(manual\/)?operations(?:\/([^/]*))?$/);
      if (req.method==='GET' && journal) {
        const limit = Number(searchParams.get('limit') ?? 50);
        const offset = Number(searchParams.get('offset') ?? 0);
        if (!Number.isSafeInteger(limit) || limit<1 || limit>500 || !Number.isSafeInteger(offset) || offset<0)
          invalid('Некорректные параметры страницы');
        if (journal[1]) return json(200,manual.journal(journal[2],limit,offset));
        if (journal[2] && engine.store.get("SELECT 1 FROM ops WHERE id=? AND reason='manual'",journal[2]))
          return json(404,{error:'not_found'});
        return json(200,engine.store.journal(journal[2],limit,offset,engine.clock(),engine.retryContext()));
      }
      const action = path.match(/^\/admin\/operations\/([^/]*)\/([^/]*)$/);
      if (req.method==='PUT' && path==='/admin/settings') engine.configure(await body(req));
      else if (req.method==='PUT' && path==='/admin/decisions') engine.decide((await body(req))?.decisions);
      else if (req.method==='POST' && ['/admin/sync','/admin/rebuild'].includes(path)) engine.request(path.split('/').pop());
      else if (req.method==='POST' && action) {
        if (engine.store.get("SELECT 1 FROM ops WHERE id=? AND reason='manual'",action[1])) return json(404,{error:'not_found'});
        engine.store.action(action[1],action[2],engine.clock(),engine.retryContext());
      }
      else if (req.method==='POST' && journal) invalid('Не указано действие операции');
      else return json(404,{error:'not_found'});
      engine.log('Info','admin_operation',{operation:action?.[2] || path.split('/').pop(),operationId:action?.[1]});
      json(200,{ok:true});
    } catch (error) {
      if (/^manual_[a-z_]+$/.test(error.code)) return json(error.status,{error:error.code});
      if (error.status===400) return json(400,{error:'invalid_request',message:error.message});
      if (error.status===409) {
        if (error.retryBlockedReason)
          engine.log('Info','admin_retry_blocked',{code:error.retryBlockedReason});
        return json(409,{error:'stale_operation',message:error.message,retryBlockedReason:error.retryBlockedReason});
      }
      engine.log('Error','admin_operation_failed');
      json(500,{error:'operation_failed'});
    }
  });
}
