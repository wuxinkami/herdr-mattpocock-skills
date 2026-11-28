import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const AGY = new Set(['agy', 'antigravity_cli']);
const CLAUDE = new Set(['claude', 'claude-code']);
const DST = new Set(['dst', 'dsh-tui']);
const SESSION = process.platform === 'win32' ? /^[a-zA-Z0-9_-]+$/ : /^[a-zA-Z0-9_:-]+$/;
const TAIL_BYTES = 4 * 1024 * 1024;

export function promptHistoryProfile(tool, processes = []) {
  const pid = processes.find(p => p.name === tool || (AGY.has(tool) && AGY.has(p.name)) ||
    (CLAUDE.has(tool) && CLAUDE.has(p.name)) || (DST.has(tool) && DST.has(p.name)))?.pid;
  const env = new Map();
  if (process.platform === 'linux' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      for (const entry of fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
        const equals = entry.indexOf('=');
        const name = entry.slice(0, equals);
        if (['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'DSH_HOME'].includes(name)) env.set(name, entry.slice(equals + 1));
      }
    } catch { /* 进程可能已退出，或本机不提供该进程的环境。 */ }
  }
  const home = env.get('HOME') || os.homedir();
  if (AGY.has(tool)) return { kind: 'agy', dir: path.join(home, '.gemini', 'antigravity-cli') };
  if (tool === 'codex') return { kind: 'codex', dir: env.get('CODEX_HOME') || (!env.size && process.env.CODEX_HOME) || path.join(home, '.codex') };
  if (CLAUDE.has(tool)) return { kind: 'claude', dir: env.get('CLAUDE_CONFIG_DIR') || (!env.size && process.env.CLAUDE_CONFIG_DIR) || path.join(home, '.claude') };
  if (DST.has(tool)) return { kind: 'dst', home, dshHome: env.get('DSH_HOME') || (!env.size && process.env.DSH_HOME) || path.join(home, '.dsh') };
}

function jsonlContains(file, predicate, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return false;
      const offset = Math.max(0, stat.size - bytes);
      const buffer = Buffer.alloc(stat.size - offset);
      const read = fs.readSync(fd, buffer, 0, buffer.length, offset);
      const lines = buffer.toString('utf8', 0, read).split('\n');
      for (let i = lines.length - 1; i >= (offset ? 1 : 0); i--) {
        if (!lines[i]) continue;
        try { if (predicate(JSON.parse(lines[i]))) return true; } catch { /* 正在追加或旧记录格式不同。 */ }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* 目标的会话记录可能尚未创建或不可读。 */ }
  return false;
}

function historyFile(dir, matches, depth) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const hit = entries.find(entry => entry.isFile() && matches(entry.name));
  if (hit) return path.join(dir, hit.name);
  if (depth === 0) return;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const hit = historyFile(path.join(dir, entry.name), matches, depth - 1);
    if (hit) return hit;
  }
}

function protobufBytesField(buffer, field) {
  if (!buffer) return;
  let offset = 0;
  const varint = () => {
    for (let value = 0, shift = 0; offset < buffer.length && shift < 35; shift += 7) {
      const byte = buffer[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('invalid protobuf varint');
  };
  while (offset < buffer.length) {
    const tag = varint();
    switch (tag % 8) {
      case 0:
        while (offset < buffer.length && buffer[offset++] >= 128) { /* skip varint value */ }
        break;
      case 1: offset += 8; break;
      case 2: {
        const length = varint();
        const end = offset + length;
        if (end > buffer.length) return;
        if (Math.floor(tag / 8) === field) return buffer.subarray(offset, end);
        offset = end;
        break;
      }
      case 5: offset += 4; break;
      default: return;
    }
  }
}

function agyUserStep(dir, sessionId, deliveryId, matches) {
  const file = path.join(dir, 'conversations', `${sessionId}.db`);
  if (!fs.existsSync(file)) return false;
  // Antigravity CLI 1.5.18: user input is step type 14, with the original text in fields 19 -> 2.
  const query = 'SELECT hex(step_payload) AS payload FROM steps WHERE step_type = 14 AND instr(step_payload, ?) > 0';
  const id = Buffer.from(deliveryId);
  const matchesStep = hex => {
    const user = protobufBytesField(Buffer.from(hex, 'hex'), 19);
    return matches(protobufBytesField(user, 2)?.toString('utf8'));
  };
  try {
    const Database = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (Database) {
      const db = new Database(file, { readOnly: true });
      try { return db.prepare(query).all(id).some(row => matchesStep(row.payload)); }
      finally { db.close(); }
    }
    const literal = `X'${id.toString('hex')}'`;
    const result = spawnSync('sqlite3', ['-readonly', '-batch', '-init', process.platform === 'win32' ? 'NUL' : '/dev/null', file],
      { input: query.replace('?', literal) + ';\n', encoding: 'utf8', timeout: 1000 });
    return result.status === 0 && result.stdout.trim().split('\n').some(matchesStep);
  } catch { return false; }
}

export function dstSessionSnapshot(sessionId, cwd, env) {
  if (!SESSION.test(sessionId ?? '')) return;
  const read = spawnSync('dst', ['session', 'show', sessionId, '--output-format', 'json'], {
    cwd, env, encoding: 'utf8', timeout: 4000, maxBuffer: 8 * 1024 * 1024,
  });
  try {
    if (read.status !== 0) return;
    const reply = JSON.parse(read.stdout);
    if (reply.ok && reply.data?.session?.id === sessionId && Array.isArray(reply.data.events)) return reply.data;
  } catch { /* No usable record for this session. */ }
}

const normalize = text => text.replace(/\r\n/g, '\n').trimEnd();
const digest = text => createHash('sha256').update(normalize(text)).digest('hex');
const textContent = content => Array.isArray(content)
  ? content.filter(item => item.type === 'text').map(item => item.text).join('\n')
  : content;

function codexUserInput(row) {
  const { payload } = row;
  if (row.type === 'event_msg' && payload?.type === 'user_message') return payload.message;
  if (row.type !== 'response_item' || payload?.type !== 'message' || payload.role !== 'user') return;
  const { content } = payload;
  if (Array.isArray(content) && content.every(item => item?.type === 'input_text' && typeof item.text === 'string')) {
    return content.map(item => item.text).join('\n');
  }
}

export function promptFingerprint(text) {
  return { hash: digest(text), bytes: Buffer.byteLength(text) };
}

export function promptInputReader(profile, { fingerprint, startedAt, id, tagged }, cwd) {
  const { kind, dir } = profile;
  const bytes = Math.max(TAIL_BYTES, fingerprint.bytes * 4);
  const matches = body => typeof body === 'string' && digest(body) === fingerprint.hash;
  const fresh = stamp => (typeof stamp === 'number' ? stamp : Date.parse(stamp)) >= startedAt;
  const files = new Map();
  return sessionId => {
    if (!SESSION.test(sessionId ?? '')) return;
    if (kind === 'agy') {
      if (jsonlContains(path.join(dir, 'history.jsonl'),
        row => row.conversationId === sessionId && fresh(row.timestamp) && matches(row.display), bytes)) return 'agy-input-history';
      if (tagged && agyUserStep(dir, sessionId, id, matches)) return 'agy-user-step';
      return;
    }
    if (kind === 'dst') {
      const snapshot = dstSessionSnapshot(sessionId, cwd, { ...process.env, HOME: profile.home, DSH_HOME: profile.dshHome });
      if (snapshot?.events.slice(snapshot.inheritedEventCount ?? 0).some(event => event.type === 'user/message' &&
        event.data?.source?.kind === 'user' && fresh(event.time) && matches(textContent(event.data.content)))) return 'dst-user-message';
      return;
    }
    const codex = kind === 'codex';
    const root = path.join(dir, codex ? 'sessions' : 'projects');
    const file = files.get(sessionId) || historyFile(root, name => codex
      ? name.startsWith('rollout-') && name.endsWith(`-${sessionId}.jsonl`)
      : name === `${sessionId}.jsonl`, codex ? 3 : 1);
    if (!file) return;
    files.set(sessionId, file);
    if (codex) {
      if (jsonlContains(file, row => fresh(row.timestamp) && matches(codexUserInput(row)), bytes)) return 'codex-user-message';
      return;
    }
    if (jsonlContains(file, row => {
      if (row.sessionId !== sessionId || !fresh(row.timestamp)) return false;
      if (row.type === 'queue-operation') return row.operation === 'enqueue' && matches(row.content);
      if (row.type !== 'user' || row.isMeta || row.isSidechain || row.message?.role !== 'user') return false;
      return matches(textContent(row.message.content));
    }, bytes)) return 'claude-input';
  };
}
