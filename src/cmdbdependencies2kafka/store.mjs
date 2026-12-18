import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';

export const defaults = {
  enabled: false, debounceSeconds: 5, maxDelaySeconds: 30, batchSize: 100, rate: 20,
  concurrency: 5, bulkThreshold: 1000, approvalThreshold: 10000, retentionDays: 30,
  syncMinutes: 15, rebuildHours: 24, attempts: 5, retrySeconds: 5, lagThreshold: 1000, excludedFields: []
};
const limits = {
  debounceSeconds: 3600, maxDelaySeconds: 7200, batchSize: 1000, rate: 500, concurrency: 32,
  bulkThreshold: 1000000, approvalThreshold: 10000000, retentionDays: 3650, syncMinutes: 1440,
  rebuildHours: 8760, attempts: 50, retrySeconds: 3600, lagThreshold: 10000000
};
export function invalid(message) { throw Object.assign(new Error(message), { status: 400 }); }
function stale(message) { throw Object.assign(new Error(message), { status: 409 }); }
export const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
// Root fields (for example Code) travel in the latest payload but do not
// invalidate a pending dependency change. Edge hashes include domain order.
export const edgeRevision = projection => digest(projection.edges.map(
  e=>JSON.stringify([e.className,String(e.id),e.path,e.hash])).sort());
const iso = t => t ? new Date(t).toISOString() : null;
const terminal = ['applied','skipped','failed','cancelled'];
// An outstanding delivery may still fail and need a manual retry.
const rebasableStatuses = "('queued','sent','converted','failed')";
export const uuid = value => typeof value==='string' && /^(?!0{8}-?0{4}-?0{4}-?0{4}-?0{12}$)(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(value);
// Only deliberate routing and selection decisions are ordinary skips.
const businessSkips = new Set(['monitoring_suppressed','event_type_not_configured',
  'no_host_profile_matched','no_template_rule_matched','profile_condition_failed']);
const reasonCode = code => typeof code==='string' && /^[a-z_]{1,64}$/.test(code);
// Pending manifests written before the upgrade used no_output for an empty list.
const manifestReasons = value => value?.reasons ?? (value?.reason && value.reason!=='no_output' ? [value.reason] : []);

// A move links all old and new initiators via their shared roots. Apply the
// approval threshold to each connected component, not to each end of a move.
function changeGroups(changes) {
  const parents = new Map();
  function root(key) {
    if (!parents.has(key)) parents.set(key,key);
    let top=key;
    while (parents.get(top)!==top) top=parents.get(top);
    while (key!==top) {
      const next=parents.get(key);
      parents.set(key,top);
      key=next;
    }
    return top;
  }
  const owner = e=>JSON.stringify(['root',e.c,e.id]);
  for (const edge of changes) {
    const source = JSON.stringify(['card',edge.related,edge.rid]);
    parents.set(root(owner(edge)),root(source));
  }
  const groups=new Map();
  for (const edge of changes) {
    const key=root(owner(edge));
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(edge);
  }
  return groups.values();
}

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS roots(c TEXT,id TEXT,hash TEXT,PRIMARY KEY(c,id));
      CREATE TABLE IF NOT EXISTS edges(c TEXT,id TEXT,related TEXT,rid TEXT,path TEXT,hash TEXT,
        PRIMARY KEY(c,id,related,rid,path));
      CREATE INDEX IF NOT EXISTS reverse_path ON edges(related,rid);
      CREATE TABLE IF NOT EXISTS inbox(k TEXT PRIMARY KEY, time INTEGER,event TEXT,attempt INTEGER DEFAULT 0,due INTEGER DEFAULT 0);
      CREATE INDEX IF NOT EXISTS pending_inbox ON inbox(due) WHERE event IS NOT NULL;
      CREATE TABLE IF NOT EXISTS lifecycle(
        operationId TEXT PRIMARY KEY,source TEXT,identity TEXT,className TEXT,card TEXT,profile TEXT,
        hostId TEXT,host TEXT,reason TEXT,revision TEXT,fingerprint TEXT,status TEXT,created INTEGER,
        updated INTEGER,approval TEXT UNIQUE,initiator TEXT,claim TEXT);
      CREATE INDEX IF NOT EXISTS lifecycle_state ON lifecycle(status,updated);
      CREATE TABLE IF NOT EXISTS manual_jobs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,source TEXT NOT NULL,
        spec TEXT NOT NULL,revision TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER,
        scanned INTEGER NOT NULL DEFAULT 0,matched INTEGER NOT NULL DEFAULT 0,selection INTEGER NOT NULL DEFAULT 0,error TEXT);
      CREATE TABLE IF NOT EXISTS manual_cards(job TEXT REFERENCES manual_jobs(id) ON DELETE CASCADE,
        card TEXT, preview TEXT, selected INTEGER DEFAULT 1, PRIMARY KEY(job,card));
      CREATE INDEX IF NOT EXISTS manual_selected ON manual_cards(job,selected,card);
      CREATE TABLE IF NOT EXISTS ops(id TEXT PRIMARY KEY, time INTEGER,className TEXT,cardId TEXT,eventType TEXT,
        correlationId TEXT,reason TEXT,control TEXT,finished INTEGER);
      CREATE INDEX IF NOT EXISTS pending_group ON ops(className,cardId) WHERE control='pending';
      CREATE TABLE IF NOT EXISTS tasks(op TEXT REFERENCES ops(id) ON DELETE CASCADE,c TEXT,id TEXT,path TEXT,
        due INTEGER,first INTEGER,status TEXT,reason TEXT,attempt INTEGER DEFAULT 0,run TEXT,merged INTEGER DEFAULT 0,
        PRIMARY KEY(op,c,id));
      CREATE INDEX IF NOT EXISTS due_queue ON tasks(status,due);
      CREATE INDEX IF NOT EXISTS active_op ON tasks(op) WHERE status NOT IN ('skipped','applied','failed','cancelled');
      CREATE INDEX IF NOT EXISTS root_queue ON tasks(c,id,status);
      CREATE INDEX IF NOT EXISTS task_run ON tasks(run);
      CREATE TABLE IF NOT EXISTS manifests(run TEXT PRIMARY KEY,attemptId TEXT NOT NULL,summary TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(run TEXT,attemptId TEXT,requestId TEXT,success INTEGER NOT NULL,
        PRIMARY KEY(run,attemptId,requestId));
      CREATE TABLE IF NOT EXISTS dead(k TEXT PRIMARY KEY, event TEXT);
      CREATE TEMP TABLE stagedRoots AS SELECT * FROM roots WHERE 0;
      CREATE TEMP TABLE stagedEdges AS SELECT * FROM edges WHERE 0;
      CREATE UNIQUE INDEX temp.idxRoot ON stagedRoots(c,id);
      CREATE UNIQUE INDEX temp.idxEdge ON stagedEdges(c,id,related,rid,path);`);
    this.tx(()=>{
      // Keep existing WAL queues and decisions. Old profile-only receipts cannot
      // prove delivery of a request in the new protocol.
      if (!this.get("SELECT 1 FROM pragma_table_info('tasks') WHERE name='version'")) {
        this.db.exec('ALTER TABLE tasks ADD COLUMN version TEXT; ALTER TABLE tasks ADD COLUMN causes TEXT');
        this.run("UPDATE tasks SET reason='unverified_attempt' WHERE status IN ('sent','converted')");
      }
      if (!this.get("SELECT 1 FROM pragma_table_info('tasks') WHERE name='partial'")) {
        this.db.exec(`ALTER TABLE tasks ADD COLUMN partial INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE tasks ADD COLUMN manualRetries INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE receipts ADD COLUMN errorCode TEXT`);
      }
      if (!this.get("SELECT 1 FROM pragma_table_info('tasks') WHERE name='previousRun'"))
        this.db.exec('ALTER TABLE tasks ADD COLUMN previousRun TEXT');
      if (!this.get("SELECT 1 FROM pragma_table_info('tasks') WHERE name='retryReason'"))
        this.db.exec('ALTER TABLE tasks ADD COLUMN retryReason TEXT');
      // A cancelled job must never retain a live lock, even after an interrupted shutdown.
      const cancelled=this.run(`UPDATE tasks SET status='cancelled',run=NULL WHERE status IN ('processing','queued')
        AND op IN (SELECT id FROM ops WHERE control='cancelled')`).changes;
      this.recovered=cancelled+this.run("UPDATE tasks SET status='queued',run=NULL WHERE status='processing'").changes;
      if (this.recovered) this.put('queueRecovered',this.meta('queueRecovered',0)+this.recovered);
      if (cancelled) this.put('queueRecoveryErrors',this.meta('queueRecoveryErrors',0)+cancelled);
      for (const {id} of this.all("SELECT id FROM ops WHERE control='cancelled' AND finished IS NULL"))
        this.complete(id,Date.now());
      this.run("UPDATE ops SET control='queued' WHERE control='paused' AND finished IS NOT NULL");
    });
    this.run("UPDATE manual_jobs SET status='waiting',scanned=0,matched=0 WHERE status='scanning'");
    this.run("DELETE FROM manual_cards WHERE job IN (SELECT id FROM manual_jobs WHERE status='waiting')");
    this.settings = this.meta('settings', defaults);
  }
  run(sql,...args) { return this.db.prepare(sql).run(...args); }
  all(sql,...args) { return this.db.prepare(sql).all(...args); }
  get(sql,...args) { return this.db.prepare(sql).get(...args); }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  meta(key, value = null) {
    const row = this.get('SELECT v FROM meta WHERE k=?',key);
    return row ? JSON.parse(row.v) : value;
  }
  put(key,value) { this.run('INSERT OR REPLACE INTO meta VALUES(?,?)', key, JSON.stringify(value)); }
  configure(patch) {
    if (!patch || Array.isArray(patch) || typeof patch !== 'object') invalid('Некорректные параметры');
    const cfg = {...this.settings,...patch};
    for (const key of Object.keys(patch)) if (!Object.hasOwn(defaults,key)) invalid('Неизвестный параметр');
    if (typeof cfg.enabled !== 'boolean' || !Array.isArray(cfg.excludedFields) || cfg.excludedFields.length > 512
        || cfg.excludedFields.some(field => typeof field !== 'string' || !/^[\p{L}\p{N}_-]{1,128}$/u.test(field)))
      invalid('Некорректное значение настройки');
    for (const [key,max] of Object.entries(limits)) {
      if (!Number.isInteger(cfg[key]) || cfg[key] < 1 || cfg[key] > max) invalid(key + ': 1..' + max);
    }
    if (cfg.maxDelaySeconds < cfg.debounceSeconds || cfg.approvalThreshold < cfg.bulkThreshold)
      invalid('Максимальное значение не должно быть меньше порогового');
    this.put('settings',cfg);
    this.settings = cfg;
  }
  candidates() {
    const decisions = this.meta('decisions',[]);
    const items = this.meta('candidates',[]).map(item => {
      const prev = decisions.find(d => d.className === item.className);
      const status = !prev ? 'new' : prev.signature !== item.signature ? 'changed' : prev.enabled ? 'enabled' : 'rejected';
      return {...item,status,enabled:status === 'enabled'};
    });
    for (const decision of decisions) if (!items.some(item => item.className === decision.className))
      items.push({...decision, roots:[],paths:[],enabled:false,status:'unused'});
    return items;
  }
  decide(entries) {
    if (!Array.isArray(entries) || !entries.length) invalid('Нет выбранных классов');
    if (entries.length > 1000) invalid('За один запрос можно принять решения для 1000 классов.');
    const candidates = this.candidates();
    const values = new Map(this.meta('decisions',[]).map(d => [d.className,d]));
    for (const item of entries) {
      const candidate = candidates.find(c => c.className === item?.className && c.status !== 'unused');
      if (typeof item?.className!=='string' || !item.className || typeof item.signature!=='string' ||
          !item.signature || typeof item.enabled!=='boolean') invalid('Некорректное решение по классу');
      if (!candidate || candidate.signature !== item.signature)
        stale('Состав зависимостей изменён. Обновите список классов.');
      values.set(item.className, {className:item.className,signature:item.signature,enabled:item.enabled});
    }
    this.put('decisions',[...values.values()]);
  }
  needsReconciliation(c,id,revision) {
    return this.get(`SELECT 1 FROM tasks t JOIN roots r USING(c,id)
      WHERE t.c=? AND t.id=? AND t.status IN ${rebasableStatuses} AND t.version=r.hash AND r.hash<>?`,
      c,id,revision);
  }
  replaceRoot(c,id,projection,stage = false) {
    const roots = stage ? 'stagedRoots' : 'roots';
    const edges = stage ? 'stagedEdges' : 'edges';
    if (!stage) {
      this.run('DELETE FROM edges WHERE c=? AND id=?',c,id);
      this.run('DELETE FROM roots WHERE c=? AND id=?',c,id);
    }
    if (!projection) return;
    this.run('INSERT OR REPLACE INTO '+roots+' VALUES(?,?,?)', c,id,edgeRevision(projection));
    const insert = this.db.prepare('INSERT OR REPLACE INTO '+edges+' VALUES(?,?,?,?,?,?)');
    for (const edge of projection.edges) insert.run(c,id,edge.className,String(edge.id),edge.path,edge.hash);
  }
  beginScan() { this.db.exec('DELETE FROM stagedRoots; DELETE FROM stagedEdges'); }
  finishRelated(input,now) {
    const {className,cardId}=input;
    // Only the initiating edge counts. Stage *before* approval, so a technical
    // writeback affecting thousands of references does not need confirmation.
    const changes=this.all(`WITH old AS (SELECT * FROM edges WHERE related=? AND rid=?),
      current AS (SELECT * FROM stagedEdges WHERE related=? AND rid=?),
      removed AS (SELECT * FROM old EXCEPT SELECT * FROM current),
      added AS (SELECT * FROM current EXCEPT SELECT * FROM old)
      SELECT c,id,path,r.hash version FROM
        (SELECT c,id,path FROM removed UNION SELECT c,id,path FROM added)
        LEFT JOIN stagedRoots r USING(c,id)`,className,cardId,className,cardId);
    if (!changes.length) {
      const duplicate=this.run(`UPDATE tasks SET due=?,merged=1 WHERE status='queued' AND attempt=0
        AND op IN (SELECT id FROM ops WHERE className=? AND cardId=? AND control='queued')`,
        now+this.settings.debounceSeconds*1000,className,cardId);
      if (duplicate.changes) return {merged:duplicate.changes};
      return {ignored:true};
    }
    // Commit the observed projection together with the control decision, not
    // after publication. A following scan sees the same revision even on pause.
    this.db.exec('CREATE TEMP TABLE IF NOT EXISTS changed(c TEXT,id TEXT,PRIMARY KEY(c,id));DELETE FROM changed');
    const insert=this.db.prepare('INSERT OR IGNORE INTO changed VALUES(?,?)');
    for (const row of changes) insert.run(row.c,row.id);
    // Do not consume another card's diff in a partial projection. It may
    // affect additional owners and require approval for the entire group.
    if (this.get(`WITH old AS (SELECT * FROM edges WHERE (c,id) IN changed AND NOT (related=? AND rid=?)),
        current AS (SELECT * FROM stagedEdges WHERE (c,id) IN changed AND NOT (related=? AND rid=?)),
        removed AS (SELECT * FROM old EXCEPT SELECT * FROM current),
        added AS (SELECT * FROM current EXCEPT SELECT * FROM old)
        SELECT 1 FROM removed UNION ALL SELECT 1 FROM added LIMIT 1`,className,cardId,className,cardId)) {
      return {needsScan:true};
    }
    this.db.exec(`DELETE FROM edges WHERE (c,id) IN changed;
      DELETE FROM roots WHERE (c,id) IN changed;
      INSERT INTO edges SELECT * FROM stagedEdges WHERE (c,id) IN changed;
      INSERT INTO roots SELECT * FROM stagedRoots WHERE (c,id) IN changed;`);
    return {operationId:this.schedule(input,changes,now),edges:changes.length};
  }
  finishScan(enabled,revision,full,now) {
    // A set difference in both directions includes the old owners of removed links.
    return this.tx(() => {
      if (this.meta('lastSync')) {
        const diff = this.all(`WITH added AS (SELECT * FROM stagedEdges EXCEPT SELECT * FROM edges),
          removed AS (SELECT * FROM edges EXCEPT SELECT * FROM stagedEdges)
          SELECT c,id,related,rid,path,r.hash version FROM
            (SELECT c,id,related,rid,path FROM added UNION SELECT c,id,related,rid,path FROM removed)
          LEFT JOIN stagedRoots r USING (c,id) ORDER BY related,rid`);
        const activeDiff = diff.filter(edge=>enabled.has(edge.related));
        // Rebase only tasks that still match the previous snapshot. An enabled
        // change must go through schedule/approval, even on the same root.
        if (activeDiff.length!==diff.length) {
          const changed = new Set(activeDiff.map(row=>JSON.stringify([row.c,row.id])));
          const rebase = this.db.prepare(`UPDATE tasks SET version=? WHERE c=? AND id=? AND status IN ${rebasableStatuses}
            AND version=(SELECT hash FROM roots WHERE c=? AND id=?)`);
          for (const {c,id,version} of diff) {
            const key=JSON.stringify([c,id]);
            if (!version || changed.has(key)) continue;
            rebase.run(version,c,id,c,id);
            changed.add(key);
          }
        }
        for (const rows of changeGroups(activeDiff)) this.schedule({
          className:rows[0].related, cardId:rows[0].rid, eventType:'sync', reason:'relation_changed'
        },rows,now);
      }
      if (full) {
        this.db.exec('DELETE FROM roots; DELETE FROM edges; INSERT INTO roots SELECT * FROM stagedRoots; INSERT INTO edges SELECT * FROM stagedEdges');
        this.put('lastBuild',now);
      } else {
        this.db.exec(`DELETE FROM edges WHERE NOT EXISTS (SELECT 1 FROM stagedEdges s WHERE
          s.c=edges.c AND s.id=edges.id AND s.related=edges.related AND s.rid=edges.rid AND s.path=edges.path);
          DELETE FROM roots WHERE NOT EXISTS (SELECT 1 FROM stagedRoots s WHERE s.c=roots.c AND s.id=roots.id);
          INSERT OR REPLACE INTO edges SELECT * FROM stagedEdges EXCEPT SELECT * FROM edges;
          INSERT OR REPLACE INTO roots SELECT * FROM stagedRoots EXCEPT SELECT * FROM roots;`);
      }
      this.put('revision',revision);
      this.put('lastSync',now);
    });
  }
  schedule(event, rows, now) {
    const op = randomUUID();
    const tasks = new Map();
    for (const row of rows) {
      const key = JSON.stringify([row.c,row.id]);
      if (!tasks.has(key)) tasks.set(key,{...row,paths:new Set(),causes:new Set()});
      const task = tasks.get(key);
      task.paths.add(row.path);
      task.causes.add(row.related ?? event.className);
    }
    const approval = tasks.size > this.settings.approvalThreshold;
    // A second webhook or scan must not require a second confirmation for the same fan-out.
    const pending = this.get("SELECT id FROM ops WHERE className=? AND cardId=? AND control='pending'",
      event.className,event.cardId);
    if (pending) {
      const merge = this.db.prepare(`INSERT INTO tasks(op,c,id,path,due,first,status,reason,version,causes) VALUES(?,?,?,?,?,?,'queued',?,?,?)
        ON CONFLICT(op,c,id) DO UPDATE SET merged=1,reason=coalesce(excluded.reason,tasks.reason),
          version=excluded.version,causes=excluded.causes,path=excluded.path`);
      for (const row of tasks.values()) merge.run(pending.id,row.c,row.id,[...row.paths].join(', '),now+this.settings.debounceSeconds*1000,now,
        event.eventType==='sync'?'relation_changed':null,row.version??null,JSON.stringify([...row.causes]));
      return pending.id;
    }
    const reason = event.reason || 'related_card';
    this.run('INSERT INTO ops VALUES(?,?,?,?,?,?,?,?,?)',op,now,event.className,event.cardId,event.eventType,
      event.correlationId || op,reason,approval?'pending':'queued',tasks.size ? null : now);
    const add = this.db.prepare("INSERT INTO tasks(op,c,id,path,due,first,status,version,causes) VALUES(?,?,?,?,?,?,'queued',?,?)");
    for (const row of tasks.values()) add.run(op,row.c,row.id,[...row.paths].join(', '),now+this.settings.debounceSeconds*1000,now,
      row.version??null,JSON.stringify([...row.causes]));
    return op;
  }
  retryBlock(row,context) {
    if (context?.blocked) return context.blocked;
    if (context) {
      const causes=row.causes ? JSON.parse(row.causes) : [row.className];
      if (!causes.some(name=>context.roots.get(name)?.has(row.c))) return 'class_disabled';
    }
    const hash=Object.hasOwn(row,'currentHash') ? row.currentHash
      : this.get('SELECT hash FROM roots WHERE c=? AND id=?',row.c,row.id)?.hash;
    if (context && hash==null) return 'root_missing';
    if (row.version && row.version!==hash) return 'revision_changed';
    return null;
  }
  retryCandidates(op,context,checkOnly=false) {
    const rows=this.all(`SELECT t.c,t.id,t.version,t.causes,r.hash currentHash
      FROM tasks t LEFT JOIN roots r ON t.c=r.c AND t.id=r.id WHERE t.op=? AND t.status='failed'`,op.id);
    const eligible=[];
    let blocked;
    for (const row of rows) {
      const reason=this.retryBlock({...row,className:op.className},context);
      if (reason) blocked ??= reason;
      else if (checkOnly) return {blocked:null};
      else eligible.push(row);
    }
    return {eligible,blocked:eligible.length ? null : blocked};
  }
  stopManual(id,reason,now) {
    const first=this.run("UPDATE manual_jobs SET error=? WHERE id=? AND error IS NULL",reason,id).changes;
    if (first) {
      this.put('manualStopped',this.meta('manualStopped',0)+1);
      if (reason==='manual_rules_changed') this.put('manualConflicts',this.meta('manualConflicts',0)+1);
    }
    this.run(`UPDATE tasks SET status='failed',reason=CASE WHEN previousRun IS NULL THEN ? ELSE reason END,
      retryReason=CASE WHEN previousRun IS NOT NULL THEN ? END,run=nullif(previousRun,''),previousRun=NULL
      WHERE op=? AND status='queued'`,reason,reason,id);
    this.complete(id,now);
  }
  restoreRetries(run,now,op=null,retryReason=null) {
    // A retry that never reached Kafka must not replace the original failure.
    const restored=this.all(`UPDATE tasks SET status='failed',run=nullif(previousRun,''),previousRun=NULL,retryReason=?
      WHERE run=? AND previousRun IS NOT NULL AND status='processing' AND (? IS NULL OR op=?) RETURNING op`,retryReason,run,op,op);
    for (const task of restored) this.complete(task.op,now);
  }
  checkManualConflict(id) {
    if (this.get(`SELECT 1 FROM tasks t JOIN tasks other ON other.c=t.c AND other.id=t.id AND other.op!=t.op
        JOIN ops o ON o.id=other.op WHERE t.op=? AND t.status IN ('queued','failed')
        AND o.reason='manual' AND other.status IN ('queued','processing','sent','converted') LIMIT 1`,id))
      throw Object.assign(Error('Manual operation already running for this CI'),{status:409,code:'manual_overlap'});
  }
  action(id,action,now,context) {
    if (!uuid(id)) invalid('Некорректный идентификатор операции');
    const rules = { start:['pending'], pause:['queued'], resume:['paused'], cancel:['queued','paused','pending'], retry:['queued'] };
    if (!Object.hasOwn(rules,action)) invalid('Неизвестное действие');
    const op = this.get('SELECT * FROM ops WHERE id=?',id);
    if (!op) stale('Операция не найдена');
    if (!rules[action].includes(op.control) || (action==='retry' ? op.finished===null : op.finished!==null))
      stale('Недопустимое действие для текущего состояния');
    this.tx(() => {
      if (action === 'retry') {
        if (op.reason==='manual') {
          this.checkManualConflict(id);
          this.run('UPDATE manual_jobs SET error=NULL WHERE id=?',id);
        }
        const {eligible,blocked}=this.retryCandidates(op,context);
        if (!eligible.length) throw Object.assign(new Error('Нет актуальных ошибок для повтора'),
          {status:409,retryBlockedReason:blocked});
        const queue=this.db.prepare(`UPDATE tasks SET status='queued',retryReason=NULL,previousRun=coalesce(run,''),run=NULL,attempt=0,
          manualRetries=manualRetries+1,merged=0,due=?,first=? WHERE op=? AND c=? AND id=? AND status='failed'`);
        for (const row of eligible) queue.run(now,now,id,row.c,row.id);
        this.put('manualRetries',this.meta('manualRetries',0)+eligible.length);
      }
      if (action === 'cancel') this.run("UPDATE tasks SET status='cancelled' WHERE op=? AND status='queued'",id);
      const next = action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'queued';
      this.run('UPDATE ops SET control=?,finished=NULL WHERE id=?',next,id);
      this.complete(id,now);
    });
  }
  complete(id,now) {
    this.run(`UPDATE ops SET finished=?,control=CASE WHEN control='paused' THEN 'queued' ELSE control END
      WHERE id=? AND NOT EXISTS
      (SELECT 1 FROM tasks WHERE op=? AND status NOT IN ('skipped','applied','failed','cancelled'))`,now,id,id);
  }
  // Coalesce only approved tasks. A change arriving after the claim belongs to a new run.
  claim(now,limit) {
    const roots = this.all(`SELECT t.c,t.id FROM tasks t JOIN ops o ON t.op=o.id
      WHERE o.control='queued' AND t.status='queued' AND o.reason!='manual'
        AND NOT EXISTS (SELECT 1 FROM tasks b JOIN ops p ON p.id=b.op
          WHERE b.c=t.c AND b.id=t.id AND b.status='queued' AND p.reason!='manual' AND p.control IN ('pending','paused'))
      GROUP BY t.c,t.id HAVING max(t.due)<=? OR (min(t.first)+?<=?
        AND max(CASE WHEN t.attempt>0 THEN t.due ELSE 0 END)<=?)
      ORDER BY min(t.first) LIMIT ?`,now,this.settings.maxDelaySeconds*1000,now,now,limit);
    return this.tx(() => roots.map(root => {
      const rows = this.all(`SELECT t.*,o.className,o.cardId,o.eventType,o.correlationId FROM tasks t JOIN ops o ON t.op=o.id
        WHERE t.c=? AND t.id=? AND t.status='queued' AND o.control='queued' AND o.reason!='manual' ORDER BY t.first,t.rowid`,root.c,root.id);
      const run = randomUUID();
      for (const [i,row] of rows.entries()) this.run("UPDATE tasks SET status='processing',run=?,merged=max(merged,?) WHERE op=? AND c=? AND id=?",
        run,i?1:0,row.op,row.c,row.id);
      return {...root,run,rows};
    }));
  }
  setRun(run,status,reason,now,partial=false) {
    this.run('UPDATE tasks SET previousRun=NULL,retryReason=NULL,status=?,reason=?,due=?,partial=? WHERE run=?',status,reason,now,Number(partial),run);
    if (terminal.includes(status)) {
      const ops = this.all('SELECT DISTINCT op FROM tasks WHERE run=?',run);
      for (const {op} of ops) this.complete(op,now);
    }
  }
  failure(item,now,reason='dispatch_failed') {
    return this.tx(() => {
      // The producer can time out after the consumer has already confirmed delivery.
      if (!this.get("SELECT 1 FROM tasks WHERE run=? AND status='processing'",item.run)) return false;
      const attempt = Math.max(...item.rows.map(r=>r.attempt))+1;
      if (attempt >= this.settings.attempts) {
        this.restoreRetries(item.run,now,null,reason==='dispatch_failed' ? null : reason);
        this.setRun(item.run,'failed',reason,now);
        this.run('INSERT OR IGNORE INTO dead VALUES(?,?)',item.run,JSON.stringify({recalculationId:item.run,reason}));
      } else {
        const due = now + Math.min(3600000, this.settings.retrySeconds * 1000 * 2 ** (attempt-1));
        this.run("UPDATE tasks SET attempt=?,due=?,status='queued',reason=coalesce(reason,'retry'),run=NULL WHERE run=?",attempt,due,item.run);
      }
      return true;
    });
  }
  outcome(run,result,summary,now) {
    if (!uuid(run) || !uuid(result?.attemptId)) return;
    const {attemptId,requestId,requestIds,published,skipped,reasons} = result;
    if (summary) {
      if (!Array.isArray(requestIds) || published!==requestIds.length || !requestIds.every(uuid) ||
          new Set(requestIds).size!==published || !Number.isSafeInteger(skipped) || skipped<0 ||
          !Array.isArray(reasons) || !reasons.every(reasonCode) || new Set(reasons).size!==reasons.length ||
          reasons.length>skipped || (skipped>0 && !reasons.length)) return;
    } else if (!uuid(requestId) || typeof result.success!=='boolean') return;
    if (!this.get("SELECT 1 FROM tasks WHERE run=? AND status IN ('processing','sent','converted')",run)) return;
    this.tx(() => {
      // The first complete manifest binds the run. Orphan receipts from a
      // publication interrupted before its manifest must never count.
      if (summary) {
        if (!this.run('INSERT OR IGNORE INTO manifests VALUES(?,?,?)',run,attemptId,
          JSON.stringify({requestIds,skipped,reasons,profiles:Array.isArray(result.profiles)
            ? result.profiles.filter(entry=>entry && (requestIds.includes(entry.requestId) || reasons.includes(entry.reason)))
              .slice(0,published+skipped).map(entry=>({
                profile:typeof entry.profile==='string' ? entry.profile.slice(0,256) : null,
                requestId:requestIds.includes(entry.requestId) ? entry.requestId : null,
                reason:reasons.includes(entry.reason) ? entry.reason : null
              })) : undefined})).changes) return;
      } else {
        const error = reasonCode(result.errorCode) ? result.errorCode : 'writer_error';
        const decision = ['pending','disabled','recovered','deleted','manual_disabled','already_disabled','unbound']
          .includes(result.lifecycleOutcome) ? 'lifecycle_'+result.lifecycleOutcome : null;
        if (!this.run('INSERT OR IGNORE INTO receipts(run,attemptId,requestId,success,errorCode) VALUES(?,?,?,?,?)',
          run,attemptId,requestId,Number(result.success),result.success?decision:error).changes) return;
        // An early receipt proves publication, not application. Await the manifest
        // instead of dispatching a new run if the producer times out meanwhile.
        this.run("UPDATE tasks SET status='sent',reason=NULL,previousRun=NULL,partial=0,due=? WHERE run=? AND status='processing'",now,run);
      }
      if (summary && reasons.includes('manual_rules_changed')) {
        const job=this.get("SELECT t.op FROM tasks t JOIN ops o ON t.op=o.id WHERE t.run=? AND o.reason='manual'",run);
        if (job) this.stopManual(job.op,'manual_rules_changed',now);
      }
      this.resolveOutcome(run,now,attemptId);
    });
  }
  resolveOutcome(run,now,attemptId) {
    const expired = attemptId===undefined;
    const info=this.get('SELECT attemptId,summary FROM manifests WHERE run=?',run);
    if (!info) {
      if (expired) this.setRun(run,'failed','result_timeout',now);
      return;
    }
    if (!expired && info.attemptId!==attemptId) return;
    const expected=JSON.parse(info.summary);
    const reasons=manifestReasons(expected);
    const results=new Map(this.all('SELECT requestId,success,errorCode FROM receipts WHERE run=? AND attemptId=?',
      run,info.attemptId).map(row=>[row.requestId,row]));
    const replies=expected.requestIds.map(id=>results.get(id));
    const applied=replies.some(reply=>reply?.success && reply.errorCode!=='lifecycle_pending');
    const pending=replies.some(reply=>reply?.errorCode==='lifecycle_pending');
    if (replies.includes(undefined)) {
      if (expired) this.setRun(run,'failed','result_timeout',now,applied);
      else this.run(`UPDATE tasks SET status='converted',reason=NULL,previousRun=NULL,partial=0,
        due=CASE WHEN status='processing' THEN ? ELSE due END WHERE run=?`,now,run);
      return;
    }
    const rejected=replies.find(reply=>!reply.success);
    const error=reasons.find(reason=>!businessSkips.has(reason)) ||
      (rejected && (rejected.errorCode || 'writer_error'));
    if (error) this.setRun(run,'failed',error,now,applied);
    else if (pending) this.setRun(run,applied?'applied':'skipped','lifecycle_pending',now);
    else if (!replies.length) this.setRun(run,'skipped',reasons[0] || 'no_output',now);
    else this.setRun(run,'applied',expected.skipped ? 'partial_skip' : null,now);
  }
  expire(now,manualOnly=false) {
    const overdue=this.all(`SELECT DISTINCT t.run FROM tasks t JOIN ops o ON o.id=t.op
      WHERE t.status IN ('sent','converted') AND t.due<? AND (?=0 OR o.reason='manual')`,now-3600000,Number(manualOnly));
    if (overdue.length) this.tx(()=>{
      for (const {run} of overdue) this.resolveOutcome(run,now);
    });
  }
  journal(id,limit,offset,now,context,manual=false) {
    if (id!=null) {
      if (!uuid(id)) invalid('Некорректный идентификатор операции');
      if (!this.get('SELECT 1 FROM ops WHERE id=?',id)) stale('Операция не найдена');
      return {items:this.all(`SELECT t.c className,t.id cardId,t.path,t.status,t.reason,coalesce(nullif(t.previousRun,''),t.run) recalculationId,
        o.correlationId,m.attemptId,t.partial,t.retryReason,t.manualRetries,m.summary
        FROM tasks t JOIN ops o ON t.op=o.id LEFT JOIN manifests m ON coalesce(nullif(t.previousRun,''),t.run)=m.run
        WHERE t.op=? ORDER BY t.c,t.id LIMIT ? OFFSET ?`,id,limit,offset).map(({summary,partial,...task})=>{
          const manifest=summary && JSON.parse(summary);
          const profiles=manifest?.profiles?.map(entry=>{
            const receipt=entry.requestId && this.get('SELECT success,errorCode FROM receipts WHERE run=? AND attemptId=? AND requestId=?',
              task.recalculationId,task.attemptId,entry.requestId);
            return {...entry,status:!entry.requestId ? (businessSkips.has(entry.reason)?'skipped':'failed')
              : receipt?.errorCode==='lifecycle_pending' ? 'skipped' : receipt ? receipt.success?'applied':'failed' : 'unconfirmed',reason:entry.reason || receipt?.errorCode || null};
          });
          return {...task,partial:Boolean(partial),reasons:manifestReasons(manifest),...(profiles ? {profiles} : {})};
        }),
      total:this.get('SELECT count(*) n FROM tasks WHERE op=?',id).n};
    }
    const scope = manual ? "reason='manual'" : "reason!='manual'";
    const items = this.all(`SELECT * FROM ops WHERE ${scope} ORDER BY time DESC,rowid DESC LIMIT ? OFFSET ?`,limit,offset).map(op=>{
      const counts = this.get(`SELECT count(*) found,coalesce(sum(status IN ('skipped','applied','failed')),0) processed,
        coalesce(sum(status='applied'),0) applied,coalesce(sum(status='cancelled'),0) cancelled,
        coalesce(sum(status='failed'),0) failed,coalesce(sum(merged),0) merged,coalesce(sum(status='skipped'),0) ignored,
        coalesce(sum(partial),0) partial,coalesce(sum(manualRetries),0) manualRetries,
        max(status='processing') processing,max(status='sent') sent,max(status='converted') converted FROM tasks WHERE op=?`,op.id);
      const status = op.control !== 'queued' ? op.control : op.finished!==null ? counts.failed?'failed':'completed'
        : counts.processing?'processing':counts.sent?'sent':counts.converted?'converted':'queued';
      const retryBlockedReason=!manual && status==='failed' ? this.retryCandidates(op,context,true).blocked ?? undefined : undefined;
      return {...op,retryBlockedReason,...counts,createdAt:iso(op.time),status,durationMs:(op.finished??now)-op.time,
        bulk:counts.found>this.settings.bulkThreshold};
    });
    return {items,total:this.get(`SELECT count(*) n FROM ops WHERE ${scope}`).n};
  }
  stats() {
    return this.get(`WITH active AS (SELECT t.first,o.control FROM tasks t JOIN ops o ON t.op=o.id
        WHERE o.reason!='manual' AND t.status='queued' AND (o.control!='queued' OR NOT EXISTS (
          SELECT 1 FROM tasks b JOIN ops p ON b.op=p.id WHERE b.c=t.c AND b.id=t.id
          AND p.reason!='manual' AND b.status='queued' AND p.control IN ('pending','paused'))))
      SELECT (SELECT count(*) FROM roots) entities,
      (SELECT count(*) FROM (SELECT DISTINCT related,rid FROM edges)) cards,
      (SELECT count(*) FROM edges) edges,(SELECT count(*) FROM active WHERE control='queued') queued,
      (SELECT min(first) FROM active WHERE control='queued') oldest,
      (SELECT count(*) FROM active WHERE control='pending') waiting,
      (SELECT count(*) FROM active WHERE control='paused') paused,
      (SELECT count(*) FROM dead) dead,
      (SELECT count(*) FROM tasks t JOIN ops o ON o.id=t.op WHERE t.partial=1 AND o.reason!='manual') partial,
      (SELECT count(*) FROM tasks t JOIN ops o ON o.id=t.op WHERE t.status='failed' AND o.reason!='manual') failed,
      (SELECT count(*) FROM ops WHERE control='pending') pending`);
  }
  clean(now) {
    const cutoff = now - this.settings.retentionDays*86400000;
    this.tx(()=>{
      this.run('DELETE FROM ops WHERE finished<?',cutoff);
      this.run("DELETE FROM manual_jobs WHERE status='started' AND NOT EXISTS (SELECT 1 FROM ops WHERE ops.id=manual_jobs.id)");
      this.run('DELETE FROM inbox WHERE time<? AND event IS NULL',cutoff);
      this.run('DELETE FROM manifests WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.run=manifests.run OR tasks.previousRun=manifests.run)');
      this.run('DELETE FROM receipts WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.run=receipts.run OR tasks.previousRun=receipts.run)');
    });
  }
}
