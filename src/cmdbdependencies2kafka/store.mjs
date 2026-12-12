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
export const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
// Root fields (for example Code) travel in the latest payload but do not
// invalidate a pending dependency change. Edge hashes include domain order.
export const edgeRevision = projection => digest(projection.edges.map(
  e=>JSON.stringify([e.className,String(e.id),e.path,e.hash])).sort());
const iso = t => t ? new Date(t).toISOString() : null;
const terminal = ['applied','skipped','failed','cancelled'];
const uuid = value => typeof value==='string' && /^(?!0{8}-?0{4}-?0{4}-?0{4}-?0{12}$)(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(value);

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
      this.run("UPDATE tasks SET status='queued',run=NULL WHERE status='processing'");
    });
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
    if (typeof cfg.enabled !== 'boolean' || !Array.isArray(cfg.excludedFields)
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
    const candidates = this.candidates();
    const values = new Map(this.meta('decisions',[]).map(d => [d.className,d]));
    for (const item of entries) {
      const candidate = candidates.find(c => c.className === item?.className && c.status !== 'unused');
      if (!candidate || candidate.signature !== item.signature || typeof item.enabled !== 'boolean')
        invalid('Состав зависимостей изменён. Обновите список классов.');
      values.set(item.className, {className:item.className,signature:item.signature,enabled:item.enabled});
    }
    this.put('decisions',[...values.values()]);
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
        for (const rows of changeGroups(diff.filter(edge=>enabled.has(edge.related)))) this.schedule({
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
  action(id,action,now) {
    const op = this.get('SELECT * FROM ops WHERE id=?',id);
    if (!op) invalid('Операция не найдена');
    const rules = { start:['pending'], pause:['queued'], resume:['paused'], cancel:['queued','paused','pending'], retry:['queued'] };
    if (!rules[action]?.includes(op.control)) invalid('Недопустимое действие для текущего состояния');
    this.tx(() => {
      if (action === 'retry') {
        const result = this.run("UPDATE tasks SET status='queued',reason='manual_retry',run=NULL,attempt=0,merged=0,due=?,first=? WHERE op=? AND status='failed'",now,now,id);
        if (!result.changes) invalid('Нет ошибок для повтора');
      }
      if (action === 'cancel') this.run("UPDATE tasks SET status='cancelled' WHERE op=? AND status='queued'",id);
      const next = action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'queued';
      this.run('UPDATE ops SET control=?,finished=NULL WHERE id=?',next,id);
      this.complete(id,now);
    });
  }
  complete(id,now) {
    this.run(`UPDATE ops SET finished=? WHERE id=? AND NOT EXISTS
      (SELECT 1 FROM tasks WHERE op=? AND status NOT IN ('skipped','applied','failed','cancelled'))`,now,id,id);
  }
  // Coalesce only approved tasks. A change arriving after the claim belongs to a new run.
  claim(now,limit) {
    const roots = this.all(`SELECT t.c,t.id FROM tasks t JOIN ops o ON t.op=o.id
      WHERE o.control='queued' AND t.status='queued'
        AND NOT EXISTS (SELECT 1 FROM tasks b JOIN ops p ON p.id=b.op
          WHERE b.c=t.c AND b.id=t.id AND b.status='queued' AND p.control IN ('pending','paused'))
      GROUP BY t.c,t.id HAVING max(t.due)<=? OR (min(t.first)+?<=?
        AND max(CASE WHEN t.attempt>0 THEN t.due ELSE 0 END)<=?)
      ORDER BY min(t.first) LIMIT ?`,now,this.settings.maxDelaySeconds*1000,now,now,limit);
    return this.tx(() => roots.map(root => {
      const rows = this.all(`SELECT t.*,o.className,o.cardId,o.eventType,o.correlationId FROM tasks t JOIN ops o ON t.op=o.id
        WHERE t.c=? AND t.id=? AND t.status='queued' AND o.control='queued' ORDER BY t.first,t.rowid`,root.c,root.id);
      const run = randomUUID();
      for (const [i,row] of rows.entries()) this.run("UPDATE tasks SET status='processing',run=?,merged=max(merged,?) WHERE op=? AND c=? AND id=?",
        run,i?1:0,row.op,row.c,row.id);
      return {...root,run,rows};
    }));
  }
  setRun(run,status,reason,now) {
    this.run('UPDATE tasks SET status=?,reason=?,due=? WHERE run=?',status,reason,now,run);
    if (terminal.includes(status)) {
      const ops = this.all('SELECT DISTINCT op FROM tasks WHERE run=?',run);
      for (const {op} of ops) this.complete(op,now);
    }
  }
  failure(item,now) {
    this.tx(() => {
      const attempt = Math.max(...item.rows.map(r=>r.attempt))+1;
      if (attempt >= this.settings.attempts) {
        this.setRun(item.run,'failed','dispatch_failed',now);
        this.run('INSERT OR IGNORE INTO dead VALUES(?,?)',item.run,JSON.stringify({recalculationId:item.run,reason:'dispatch_failed'}));
      } else {
        const due = now + Math.min(3600000, this.settings.retrySeconds * 1000 * 2 ** (attempt-1));
        this.run("UPDATE tasks SET attempt=?,due=?,status='queued',reason=coalesce(reason,'retry'),run=NULL WHERE run=?",attempt,due,item.run);
      }
    });
  }
  outcome(run,result,summary,now) {
    const {attemptId,requestId,requestIds,published,skipped} = result;
    if (!uuid(attemptId) || !this.get("SELECT 1 FROM tasks WHERE run=? AND status IN ('processing','sent','converted')",run)) return;
    if (summary) {
      if (!Array.isArray(requestIds) || published!==requestIds.length || !requestIds.every(uuid) ||
          new Set(requestIds).size!==published || !Number.isSafeInteger(skipped) || skipped<0) return;
    } else if (!uuid(requestId) || typeof result.success!=='boolean') return;
    const reason = result.reasons?.[0];
    this.tx(() => {
      // The first complete manifest binds the run. Orphan receipts from a
      // publication interrupted before its manifest must never count.
      if (summary) {
        this.run('INSERT OR IGNORE INTO manifests VALUES(?,?,?)',run,attemptId,JSON.stringify({
          requestIds,skipped,reason:typeof reason==='string' && /^[a-z_]{1,64}$/.test(reason) ? reason : 'no_output'
        }));
      } else if (!this.run('INSERT OR IGNORE INTO receipts VALUES(?,?,?,?)',
        run,attemptId,requestId,Number(result.success)).changes) return;
      const info=this.get('SELECT summary FROM manifests WHERE run=? AND attemptId=?',run,attemptId);
      if (!info) return;
      const expected=JSON.parse(info.summary);
      const results=new Map(this.all('SELECT requestId,success FROM receipts WHERE run=? AND attemptId=?',
        run,attemptId).map(r=>[r.requestId,r.success]));
      if (!expected.requestIds.length) this.setRun(run,'skipped',expected.reason,now);
      else if (!expected.requestIds.every(id=>results.has(id))) {
        this.run("UPDATE tasks SET status='converted',reason=NULL WHERE run=?",run);
      } else if (expected.requestIds.some(id=>!results.get(id))) this.setRun(run,'failed','writer_error',now);
      else this.setRun(run,'applied',expected.skipped ? 'partial_skip' : null,now);
    });
  }
  journal(id,limit,offset,now) {
    if (id) {
      return {items:this.all(`SELECT t.c className,t.id cardId,t.path,t.status,t.reason,t.run recalculationId,o.correlationId,m.attemptId
        FROM tasks t JOIN ops o ON t.op=o.id LEFT JOIN manifests m ON t.run=m.run
        WHERE t.op=? ORDER BY t.c,t.id LIMIT ? OFFSET ?`,id,limit,offset),
      total:this.get('SELECT count(*) n FROM tasks WHERE op=?',id).n};
    }
    const items = this.all(`SELECT * FROM ops ORDER BY time DESC,rowid DESC LIMIT ? OFFSET ?`,limit,offset).map(op=>{
      const counts = this.get(`SELECT count(*) found,coalesce(sum(status IN ('skipped','applied','failed')),0) processed,
        coalesce(sum(status='failed'),0) failed,coalesce(sum(merged),0) merged,coalesce(sum(status='skipped'),0) ignored,
        max(status='processing') processing,max(status='sent') sent,max(status='converted') converted FROM tasks WHERE op=?`,op.id);
      const status = op.control !== 'queued' ? op.control : op.finished ? counts.failed?'failed':'completed'
        : counts.processing?'processing':counts.sent?'sent':counts.converted?'converted':'queued';
      return {...op,...counts,createdAt:iso(op.time),status,durationMs:(op.finished||now)-op.time,
        bulk:counts.found>this.settings.bulkThreshold};
    });
    return {items,total:this.get('SELECT count(*) n FROM ops').n};
  }
  stats() {
    return this.get(`WITH active AS (SELECT t.first,o.control FROM tasks t JOIN ops o ON t.op=o.id
        WHERE t.status='queued' AND (o.control!='queued' OR NOT EXISTS (
          SELECT 1 FROM tasks b JOIN ops p ON b.op=p.id WHERE b.c=t.c AND b.id=t.id
          AND b.status='queued' AND p.control IN ('pending','paused'))))
      SELECT (SELECT count(*) FROM roots) entities,
      (SELECT count(*) FROM (SELECT DISTINCT related,rid FROM edges)) cards,
      (SELECT count(*) FROM edges) edges,(SELECT count(*) FROM active WHERE control='queued') queued,
      (SELECT min(first) FROM active WHERE control='queued') oldest,
      (SELECT count(*) FROM active WHERE control='pending') waiting,
      (SELECT count(*) FROM active WHERE control='paused') paused,
      (SELECT count(*) FROM dead) dead,
      (SELECT count(*) FROM tasks WHERE status='failed') failed,(SELECT count(*) FROM ops WHERE control='pending') pending`);
  }
  clean(now) {
    const cutoff = now - this.settings.retentionDays*86400000;
    this.tx(()=>{
      this.run('DELETE FROM ops WHERE finished<?',cutoff);
      this.run('DELETE FROM inbox WHERE time<? AND event IS NULL',cutoff);
      this.run('DELETE FROM manifests WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.run=manifests.run)');
      this.run('DELETE FROM receipts WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.run=receipts.run)');
    });
  }
}
