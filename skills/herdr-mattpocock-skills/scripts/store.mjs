import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const stateFile = project => path.join(project, '.agents', 'herdr', 'state', 'hms.sqlite3');
const shortId = (kind, value) => kind + ':' + crypto.createHash('sha256').update(value).digest('base64url').slice(0, 12);
export const roundKey = (project, record) => shortId('rnd', path.relative(project, record).split(path.sep).join('/'));

const schema = `
CREATE TABLE IF NOT EXISTS rounds (
  id TEXT PRIMARY KEY,
  record TEXT NOT NULL UNIQUE,
  context TEXT,
  snapshot TEXT,
  secretary TEXT
);
CREATE TABLE IF NOT EXISTS members (
  seq INTEGER PRIMARY KEY,
  round_id TEXT NOT NULL REFERENCES rounds(id),
  session_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  role TEXT,
  identity TEXT NOT NULL,
  UNIQUE (round_id, tool, session_id)
);
CREATE TABLE IF NOT EXISTS member_execution_modes (
  member_seq INTEGER PRIMARY KEY REFERENCES members(seq),
  mode TEXT NOT NULL CHECK (mode IN ('显式', '匿名'))
);
CREATE TABLE IF NOT EXISTS tasks (
  round_id TEXT NOT NULL REFERENCES rounds(id),
  task TEXT NOT NULL,
  PRIMARY KEY (round_id, task)
);
CREATE TABLE IF NOT EXISTS runs (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  round_id TEXT NOT NULL,
  task TEXT NOT NULL,
  role TEXT NOT NULL,
  tool TEXT NOT NULL,
  carrier TEXT NOT NULL,
  cwd TEXT NOT NULL,
  prompt TEXT NOT NULL,
  config TEXT,
  parent TEXT,
  reply_to TEXT,
  requester TEXT,
  panel TEXT,
  session_id TEXT,
  actual_tool TEXT,
  startup TEXT NOT NULL,
  status TEXT,
  summary TEXT,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (round_id, task) REFERENCES tasks(round_id, task)
);
CREATE INDEX IF NOT EXISTS runs_by_round ON runs(round_id, seq);
CREATE INDEX IF NOT EXISTS started_runs_by_session ON runs(round_id, session_id, seq) WHERE startup = 'started';
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  result TEXT,
  delivery_mode TEXT NOT NULL DEFAULT 'push' CHECK (delivery_mode IN ('push', 'silent')),
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  delivered_at TEXT
);
CREATE TABLE IF NOT EXISTS ops_queue (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  round_id TEXT NOT NULL REFERENCES rounds(id),
  request_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('spawn', 'close')),
  requester TEXT,
  reply_to TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  linked_run_id TEXT,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (round_id, request_id)
);
CREATE INDEX IF NOT EXISTS ops_by_round ON ops_queue(round_id, seq);
`;

// Fixed SQL templates use the same text encoding for Node's SQLite and the CLI fallback.
function sql(parts, ...values) {
  return parts.reduce((query, part, i) => {
    if (i === 0) return part;
    const value = values[i - 1];
    const literal = value == null ? 'NULL' : "CAST(X'" + Buffer.from(value).toString('hex') + "' AS TEXT)";
    return query + literal + part;
  }, '');
}

function openState(file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(path.join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 }); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  fs.closeSync(fs.openSync(file, 'a', 0o600));
}

const COLUMN_MIGRATIONS = [
  ['runs', 'reply_to', 'ALTER TABLE runs ADD COLUMN reply_to TEXT;'],
  ['runs', 'requester', 'ALTER TABLE runs ADD COLUMN requester TEXT;'],
  ['reports', 'delivery_mode', "ALTER TABLE reports ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'push';"],
];

function sqliteCli(file, input) {
  const res = spawnSync('sqlite3', ['-batch', '-bail', '-json', '-init', process.platform === 'win32' ? 'NUL' : '/dev/null', file], {
    input: `.timeout 10000\n${input}`,
    encoding: 'utf8', maxBuffer: Infinity,
  });
  if (res.error?.code === 'ENOENT') throw new Error('团队台账需要 Node.js 的 node:sqlite，或 PATH 中的 sqlite3 CLI（3.38+）');
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(res.stderr.trim() || 'SQLite 未完成操作');
  return res.stdout.trim() ? JSON.parse(res.stdout) : [];
}

function access(project, { write, query, create } = {}) {
  const file = stateFile(project);
  if (create) openState(file);
  else if (!fs.existsSync(file)) return [];
  const pragmas = 'PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;';
  const Database = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (Database) {
    const db = new Database(file);
    try {
      db.exec('PRAGMA busy_timeout = 10000;');
      db.exec(`${pragmas} BEGIN IMMEDIATE; ${schema}`);
      const tableCols = new Map();
      for (const [table, column, alter] of COLUMN_MIGRATIONS) {
        let cols = tableCols.get(table);
        if (!cols) {
          cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
          tableCols.set(table, cols);
        }
        if (!cols.has(column)) {
          db.exec(alter);
          cols.add(column);
        }
      }
      if (write) db.exec(write);
      const rows = query ? db.prepare(query).all() : [];
      db.exec('COMMIT;');
      return rows;
    } finally {
      db.close();
    }
  }
  sqliteCli(file, `${pragmas} BEGIN IMMEDIATE; ${schema}\nCOMMIT;\n`);
  const alters = [];
  for (const table of new Set(COLUMN_MIGRATIONS.map(([t]) => t))) {
    const cols = new Set(sqliteCli(file, `PRAGMA table_info(${table});\n`).map(r => r.name));
    for (const [t, column, alter] of COLUMN_MIGRATIONS) {
      if (t === table && !cols.has(column)) alters.push(alter);
    }
  }
  const transaction = `${pragmas} BEGIN IMMEDIATE; ${alters.join('\n')}\n${write ?? ''}`;
  return sqliteCli(file, `${transaction}\n${query ? query + ';' : ''}\nCOMMIT;\n`);
}

function memberInsert(id, member) {
  const { sessionId, tool, model, effort, role, identity, executionMode } = member;
  const insert = sql`INSERT INTO members (round_id, session_id, tool, model, effort, role, identity)
    VALUES (${id}, ${sessionId}, ${tool}, ${model}, ${effort}, ${role}, ${identity})
    ON CONFLICT (round_id, tool, session_id) DO UPDATE SET
      model = CASE WHEN members.model = '未核实' THEN excluded.model ELSE members.model END,
      effort = CASE WHEN members.effort = '未核实' THEN excluded.effort ELSE members.effort END,
      identity = CASE WHEN members.role IS NULL THEN excluded.identity ELSE members.identity END,
      role = coalesce(members.role, excluded.role);`;
  if (!executionMode) return insert;
  return insert + sql`INSERT INTO member_execution_modes (member_seq, mode)
    SELECT seq, ${executionMode} FROM members
    WHERE round_id = ${id} AND tool = ${tool} AND session_id = ${sessionId}
    ON CONFLICT (member_seq) DO NOTHING;`;
}

export function getRound(project, id) {
  const [round] = access(project, { query: sql`SELECT * FROM rounds WHERE id = ${id}` });
  if (round) {
    round.record = path.join(project, round.record);
    round.snapshot = JSON.parse(round.snapshot);
    round.secretary = JSON.parse(round.secretary);
  }
  return round;
}

export function putRound(project, { id, record, context, snapshot, secretary }, members = [], mode = 'import') {
  const insert = sql`INSERT INTO rounds (id, record, context, snapshot, secretary)
    VALUES (${id}, ${path.relative(project, record)}, ${context}, ${JSON.stringify(snapshot)}, ${JSON.stringify(secretary)})`;
  const update = mode === 'create' ? '' : mode === 'update'
    ? ' ON CONFLICT (id) DO UPDATE SET context = excluded.context, snapshot = excluded.snapshot, secretary = coalesce(excluded.secretary, rounds.secretary)'
    : ` ON CONFLICT (id) DO UPDATE SET context = coalesce(rounds.context, excluded.context),
        snapshot = coalesce(rounds.snapshot, excluded.snapshot), secretary = coalesce(rounds.secretary, excluded.secretary)`;
  access(project, { create: true, write: insert + update + ';\n' + members.map(m => memberInsert(id, m)).join('\n') });
}

export function roundMembers(project, id) {
  return access(project, { query: sql`SELECT m.session_id AS sessionId, m.tool, m.model, m.effort, m.role, m.identity,
    modes.mode AS executionMode,
    (SELECT r.carrier FROM runs AS r
      WHERE r.round_id = m.round_id AND r.session_id = m.session_id AND r.startup = 'started'
        AND coalesce(r.actual_tool, r.tool) = m.tool
      ORDER BY r.seq DESC LIMIT 1) AS carrier
    FROM members AS m LEFT JOIN member_execution_modes AS modes ON modes.member_seq = m.seq
    WHERE m.round_id = ${id} ORDER BY m.seq` });
}

export function addMember(project, id, member) {
  access(project, { write: memberInsert(id, member) });
}

export function startRun(project, round, run) {
  const id = shortId('run', crypto.randomUUID());
  const { task, role, tool, carrier, cwd, prompt, config, parent, replyTo = null, requester = null } = run;
  access(project, { write: sql`
    INSERT OR IGNORE INTO tasks (round_id, task) VALUES (${round}, ${task});
    INSERT INTO runs (id, round_id, task, role, tool, carrier, cwd, prompt, config, parent, reply_to, requester, startup)
      VALUES (${id}, ${round}, ${task}, ${role}, ${tool}, ${carrier}, ${cwd}, ${prompt},
        ${JSON.stringify(config)}, ${JSON.stringify(parent)}, ${replyTo ? JSON.stringify(replyTo) : null}, ${requester ? JSON.stringify(requester) : null}, 'starting');` });
  return { id, round };
}

const fields = {
  panel: 'panel', parent: 'parent', replyTo: 'reply_to', requester: 'requester',
  sessionId: 'session_id', actualTool: 'actual_tool',
  startup: 'startup', status: 'status', summary: 'summary', result: 'result', error: 'error',
};

export function updateRun(project, run, changes, member) {
  const setters = Object.entries(changes).map(([key, value]) => {
    if (!Object.hasOwn(fields, key)) throw new Error(`未知执行记录字段 ${key}`);
    return fields[key] + sql` = ${['panel', 'parent', 'replyTo', 'requester'].includes(key) && value != null ? JSON.stringify(value) : value}`;
  });
  const update = setters.length ? `UPDATE runs SET ${setters.join(', ')}` + sql` WHERE id = ${run.id};` : '';
  access(project, { write: update + (member ? memberInsert(run.round, member) : '') });
}

function decodeRun(run) {
  if (!run) return;
  const { round_id: round, session_id: sessionId, actual_tool: actualTool, created_at: createdAt,
    reply_to: rawReplyTo, requester: rawRequester, ...rest } = run;
  return { ...rest, round, sessionId, actualTool, createdAt, config: JSON.parse(run.config),
    parent: JSON.parse(run.parent), replyTo: rawReplyTo ? JSON.parse(rawReplyTo) : null,
    requester: rawRequester ? JSON.parse(rawRequester) : null, panel: JSON.parse(run.panel) };
}

export function getRun(project, id) {
  const [run] = access(project, { query: sql`SELECT * FROM runs WHERE id = ${id}` });
  return decodeRun(run);
}

export function roundRuns(project, id) {
  return access(project, { query: sql`SELECT * FROM runs WHERE round_id = ${id} ORDER BY seq` }).map(decodeRun);
}

export function grillReplies(project, round, leadRun, question) {
  const rows = access(project, { query: sql`SELECT r.id, r.tool, r.panel,
      json_extract(r.config, '$.candidate') AS candidate, json_extract(r.config, '$.model') AS model,
      json_extract(r.config, '$.effort') AS effort, r.status, r.summary, r.result
    FROM runs AS r
    WHERE r.round_id = ${round} AND json_extract(r.config, '$.leadRun') = ${leadRun}
      AND r.task = ${question} || '/' || json_extract(r.config, '$.candidate')
    ORDER BY r.seq DESC` });
  return rows.map(row => ({ ...row, panel: JSON.parse(row.panel) }));
}

export function closePanel(project, panel) {
  const { socket, pane, terminal } = panel;
  access(project, { write: sql`UPDATE runs SET panel = json_set(panel, '$.closed', json('true'))
    WHERE json_extract(panel, '$.socket') = ${socket} AND json_extract(panel, '$.pane') = ${pane}
      AND json_extract(panel, '$.terminal') = ${terminal};` });
}

export function recordReport(project, run, { status, summary, result, deliveryMode = 'push' }) {
  const mode = deliveryMode === 'silent' ? 'silent' : 'push';
  const id = shortId('msg', JSON.stringify([run, status, summary, result]));
  // 重发旧回报时保留该任务后来提交的状态和结论。
  const [report] = access(project, { write: sql`
    INSERT INTO reports (id, run_id, status, summary, result, delivery_mode)
      VALUES (${id}, ${run}, ${status}, ${summary}, ${result}, ${mode})
      ON CONFLICT (id) DO UPDATE SET
        delivery_mode = CASE WHEN reports.delivered_at IS NULL AND excluded.delivery_mode = 'silent'
          THEN 'silent' ELSE reports.delivery_mode END;
    UPDATE runs SET status = ${status}, summary = ${summary}, result = ${result}
      WHERE id = ${run} AND ${id} = (SELECT id FROM reports WHERE run_id = ${run} ORDER BY rowid DESC LIMIT 1);`,
  query: sql`SELECT id, delivery_mode AS deliveryMode, delivered_at AS deliveredAt FROM reports WHERE id = ${id}` });
  return report;
}

export function markDelivered(project, report) {
  access(project, { write: sql`UPDATE reports SET delivered_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = ${report} AND delivered_at IS NULL;` });
}

export function isReportDelivered(project, report) {
  const [row] = access(project, { query: sql`SELECT 1 FROM reports WHERE id = ${report} AND delivered_at IS NOT NULL` });
  return Boolean(row);
}

export function pendingReports(project, id) {
  return access(project, { query: sql`SELECT reports.id, run_id AS run, task, role, reports.status, reports.summary, reports.result
    FROM reports JOIN runs ON runs.id = reports.run_id
    WHERE runs.round_id = ${id} AND reports.delivery_mode = 'push' AND delivered_at IS NULL ORDER BY recorded_at, reports.rowid` });
}

function decodeOp(row) {
  if (!row) return;
  const { round_id: round, request_id: requestId, linked_run_id: linkedRunId,
    reply_to: rawReplyTo, requester: rawRequester, payload: rawPayload, result: rawResult,
    created_at: createdAt, updated_at: updatedAt, ...rest } = row;
  return {
    ...rest, round, requestId, linkedRunId, createdAt, updatedAt,
    requester: rawRequester ? JSON.parse(rawRequester) : null,
    replyTo: rawReplyTo ? JSON.parse(rawReplyTo) : null,
    payload: JSON.parse(rawPayload),
    result: rawResult ? JSON.parse(rawResult) : null,
  };
}

export function enqueueOps(project, round, items) {
  if (!items.length) return [];
  const prepared = items.map(item => ({
    id: shortId('op', crypto.randomUUID()),
    requestId: item.requestId ?? null,
    action: item.action,
    requester: item.requester ?? null,
    replyTo: item.replyTo ?? null,
    payload: item.payload,
  }));
  const inserts = prepared.map(p => sql`INSERT OR IGNORE INTO ops_queue (id, round_id, request_id, action, requester, reply_to, payload, status)
    VALUES (${p.id}, ${round}, ${p.requestId}, ${p.action},
      ${p.requester ? JSON.stringify(p.requester) : null},
      ${p.replyTo ? JSON.stringify(p.replyTo) : null},
      ${JSON.stringify(p.payload)}, 'pending');`).join('\n');
  const ids = prepared.map(p => p.id);
  const reqIds = prepared.map(p => p.requestId).filter(Boolean);
  const idFilter = ids.map(id => sql`id = ${id}`).join(' OR ');
  const reqFilter = reqIds.map(req => sql`request_id = ${req}`).join(' OR ');
  const where = reqFilter ? `(${idFilter} OR (${sql`round_id = ${round}`} AND (${reqFilter})))` : `(${idFilter})`;
  const rows = access(project, {
    write: inserts,
    query: `SELECT * FROM ops_queue WHERE ${where} ORDER BY seq`,
  }).map(decodeOp);
  const byId = new Map(rows.map(r => [r.id, r]));
  const byReq = new Map(rows.filter(r => r.requestId).map(r => [r.requestId, r]));
  return prepared.map(p => {
    const row = (p.requestId && byReq.get(p.requestId)) || byId.get(p.id);
    return { ...row, deduped: row.id !== p.id };
  });
}

export function enqueueOp(project, round, op) {
  return enqueueOps(project, round, [op])[0];
}

export function getOp(project, id) {
  const [row] = access(project, { query: sql`SELECT * FROM ops_queue WHERE id = ${id}` });
  return decodeOp(row);
}

export function getOpByRequestId(project, round, requestId) {
  if (!requestId) return null;
  const [row] = access(project, {
    query: sql`SELECT * FROM ops_queue WHERE round_id = ${round} AND request_id = ${requestId}`,
  });
  return decodeOp(row);
}

export function listOps(project, round, { status } = {}) {
  const query = status
    ? sql`SELECT * FROM ops_queue WHERE round_id = ${round} AND status = ${status} ORDER BY seq`
    : sql`SELECT * FROM ops_queue WHERE round_id = ${round} ORDER BY seq`;
  return access(project, { query }).map(decodeOp);
}

export function claimOp(project, id, { retry = false, reclaimRunning = false } = {}) {
  const allowed = reclaimRunning
    ? "status IN ('pending', 'failed', 'running')"
    : retry
      ? "status IN ('pending', 'failed')"
      : "status = 'pending'";
  const [row] = access(project, {
    query: `UPDATE ops_queue SET status = 'running', error = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE ` +
      sql`id = ${id}` + ` AND ${allowed} RETURNING *`,
  });
  return row ? decodeOp(row) : null;
}

const opFields = {
  status: 'status', linkedRunId: 'linked_run_id', result: 'result', error: 'error',
  payload: 'payload', replyTo: 'reply_to', requester: 'requester',
};

export function updateOp(project, id, changes) {
  const setters = Object.entries(changes).map(([key, value]) => {
    if (!Object.hasOwn(opFields, key)) throw new Error(`未知队列字段 ${key}`);
    return opFields[key] + sql` = ${['result', 'payload', 'replyTo', 'requester'].includes(key) && value != null ? JSON.stringify(value) : value}`;
  });
  setters.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  const [row] = access(project, {
    write: `UPDATE ops_queue SET ${setters.join(', ')}` + sql` WHERE id = ${id};`,
    query: sql`SELECT * FROM ops_queue WHERE id = ${id}`,
  });
  return decodeOp(row);
}

export function activeRunsForPanel(project, { socket, pane, terminal }) {
  if (!fs.existsSync(stateFile(project))) return [];
  const query = terminal
    ? sql`SELECT * FROM runs WHERE json_extract(panel, '$.socket') = ${socket}
        AND json_extract(panel, '$.pane') = ${pane}
        AND json_extract(panel, '$.terminal') = ${terminal}
        AND coalesce(json_extract(panel, '$.closed'), 0) != 1 ORDER BY seq DESC`
    : sql`SELECT * FROM runs WHERE json_extract(panel, '$.socket') = ${socket}
        AND json_extract(panel, '$.pane') = ${pane}
        AND coalesce(json_extract(panel, '$.closed'), 0) != 1 ORDER BY seq DESC`;
  return access(project, { query }).map(decodeRun);
}

export function allRounds(project) {
  if (!fs.existsSync(stateFile(project))) return [];
  return access(project, { query: 'SELECT id, record, context, secretary FROM rounds ORDER BY rowid DESC' }).map(r => ({
    ...r,
    record: path.join(project, r.record),
    secretary: r.secretary ? JSON.parse(r.secretary) : null,
  }));
}

export function tabIdentities(project, { round } = {}) {
  if (!fs.existsSync(stateFile(project))) return { runs: [], members: [], secretaries: [] };
  const runsQuery = round
    ? sql`SELECT id AS run, round_id AS round, task, role, tool, actual_tool AS actualTool, session_id AS sessionId, panel,
        json_extract(config, '$.candidate') AS candidate, json_extract(config, '$.review') AS review FROM runs WHERE round_id = ${round} ORDER BY seq DESC`
    : sql`SELECT id AS run, round_id AS round, task, role, tool, actual_tool AS actualTool, session_id AS sessionId, panel,
        json_extract(config, '$.candidate') AS candidate, json_extract(config, '$.review') AS review FROM runs ORDER BY seq DESC`;
  const membersQuery = round
    ? sql`SELECT round_id AS round, session_id AS sessionId, tool, role, identity FROM members WHERE round_id = ${round} ORDER BY seq DESC`
    : sql`SELECT round_id AS round, session_id AS sessionId, tool, role, identity FROM members ORDER BY seq DESC`;
  const roundsQuery = round
    ? sql`SELECT id AS round, secretary FROM rounds WHERE id = ${round} AND secretary IS NOT NULL ORDER BY rowid DESC`
    : sql`SELECT id AS round, secretary FROM rounds WHERE secretary IS NOT NULL ORDER BY rowid DESC`;
  const runs = access(project, { query: runsQuery }).map(r => ({ ...r, panel: r.panel ? JSON.parse(r.panel) : null }));
  const members = access(project, { query: membersQuery });
  const secretaries = access(project, { query: roundsQuery }).map(r => ({ round: r.round, ...JSON.parse(r.secretary) }));
  return { runs, members, secretaries };
}
