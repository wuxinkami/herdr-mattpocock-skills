import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function stateDir() {
  const stateHome = process.env.XDG_STATE_HOME;
  const base = path.isAbsolute(stateHome ?? '') ? stateHome : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'hms');
}

export function tabKey(socket, workspace, tab) {
  return crypto.createHash('sha256').update(JSON.stringify([socket, workspace, tab])).digest('base64url').slice(0, 16);
}

export function tabStateFile(socket, workspace, tab) {
  return path.join(stateDir(), 'tabs', `${tabKey(socket, workspace, tab)}.json`);
}

function emptyState(socket, workspace, tab) {
  return { socket, workspace, tab, translator: null, nextSenderNum: 1, senders: {} };
}

function normalizeState(raw, socket, workspace, tab) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState(socket, workspace, tab);
  return {
    socket: raw.socket ?? socket,
    workspace: raw.workspace ?? workspace,
    tab: raw.tab ?? tab,
    translator: raw.translator && typeof raw.translator === 'object' ? raw.translator : null,
    nextSenderNum: Number.isInteger(raw.nextSenderNum) && raw.nextSenderNum >= 1 ? raw.nextSenderNum : 1,
    senders: raw.senders && typeof raw.senders === 'object' && !Array.isArray(raw.senders) ? raw.senders : {},
  };
}

export function readTabState(socket, workspace, tab) {
  const file = tabStateFile(socket, workspace, tab);
  try {
    return normalizeState(JSON.parse(fs.readFileSync(file, 'utf8')), socket, workspace, tab);
  } catch (e) {
    if (e.code === 'ENOENT') return emptyState(socket, workspace, tab);
    throw e;
  }
}

function writeAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const draft = path.join(dir, `.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(draft, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(draft, file);
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

export function updateTabState(socket, workspace, tab, mutator) {
  const file = tabStateFile(socket, workspace, tab);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const deadline = Date.now() + 5000;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > 15000) { fs.rmSync(lock, { force: true }); continue; }
      } catch { continue; }
      if (Date.now() >= deadline) throw new Error(`等待标签页状态锁超时：${lock}`);
      sleep(25);
    }
  }
  try {
    const current = readTabState(socket, workspace, tab);
    const result = mutator(current);
    writeAtomic(file, current);
    return { state: current, result };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(lock, { force: true });
  }
}

const isLivePane = (livePanes, pane, terminal) =>
  livePanes.some(p => p.pane_id === pane && (!terminal || p.terminal_id === terminal));

export function registerTabTranslator(socket, workspace, tab, entry, { replace = false, livePanes = [] } = {}) {
  return updateTabState(socket, workspace, tab, state => {
    const existing = state.translator;
    const existingLive = existing && isLivePane(livePanes, existing.pane, existing.terminal);
    if (existingLive && existing.pane === entry.pane && existing.terminal === entry.terminal) {
      state.translator = { ...existing, ...entry };
      return { alreadyRegistered: true, replaced: null };
    }
    if (existingLive && !replace) {
      throw new Error(`当前标签页已有翻译者面板 ${existing.pane}（${existing.tool || '未知工具'}）；若要接管请加 --replace`);
    }
    const replaced = existingLive ? existing : null;
    state.translator = { ...entry };
    return { alreadyRegistered: false, replaced };
  });
}

export function clearTabTranslator(socket, workspace, tab, { pane, terminal } = {}) {
  const file = tabStateFile(socket, workspace, tab);
  if (!fs.existsSync(file)) return false;
  const { result } = updateTabState(socket, workspace, tab, state => {
    const t = state.translator;
    if (!t) return false;
    if (pane && t.pane !== pane) return false;
    if (terminal && t.terminal && t.terminal !== terminal) return false;
    state.translator = null;
    return true;
  });
  return result;
}

export function recordTabSender(socket, workspace, tab, sender, livePanes = []) {
  const liveTerminals = new Set(livePanes.map(p => p.terminal_id).filter(Boolean));
  const { result } = updateTabState(socket, workspace, tab, state => {
    if (liveTerminals.size) {
      for (const [term, item] of Object.entries(state.senders)) {
        if (term !== sender.terminal && !liveTerminals.has(term) && !livePanes.some(p => p.pane_id === item.pane && p.terminal_id === item.terminal)) {
          delete state.senders[term];
        }
      }
    }
    const existing = state.senders[sender.terminal];
    const num = existing?.num ?? state.nextSenderNum++;
    const updated = {
      ...existing,
      ...sender,
      num,
    };
    state.senders[sender.terminal] = updated;
    return updated;
  });
  return result;
}

export function markTabSenderReplied(socket, workspace, tab, terminal, repliedAt) {
  const file = tabStateFile(socket, workspace, tab);
  if (!fs.existsSync(file)) return null;
  const { result } = updateTabState(socket, workspace, tab, state => {
    const existing = state.senders[terminal];
    if (!existing) return null;
    existing.status = 'replied';
    existing.lastRepliedAt = repliedAt;
    return existing;
  });
  return result;
}

export function findLiveSenders(state, livePanes) {
  return Object.values(state.senders ?? {})
    .filter(s => isLivePane(livePanes, s.pane, s.terminal))
    .sort((a, b) => a.num - b.num);
}

export function resolveReplyTarget(senders, to) {
  const formatCandidate = s => `#${s.num} · ${s.label || s.role || s.tool || '来源'}（${s.pane}）`;
  if (to !== undefined && String(to).trim() !== '') {
    const raw = String(to).trim();
    const numMatch = /^#?(\d+)$/.exec(raw);
    if (numMatch) {
      const target = senders.find(s => s.num === Number(numMatch[1]));
      if (!target) throw new Error(`当前标签页中找不到编号 #${numMatch[1]} 的发言来源`);
      return target;
    }
    const byPane = senders.find(s => s.pane === raw);
    if (byPane) return byPane;
    const lower = raw.toLowerCase();
    const byName = senders.filter(s =>
      (s.role && s.role.toLowerCase() === lower) ||
      (s.label && s.label.toLowerCase() === lower));
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) {
      throw new Error(`目标「${raw}」匹配多个来源，请用编号或面板 ID 指定：${byName.map(formatCandidate).join('、')}`);
    }
    throw new Error(`当前标签页中找不到目标来源「${raw}」${senders.length ? `；可选：${senders.map(formatCandidate).join('、')}` : ''}`);
  }
  const waiting = senders.filter(s => s.status === 'waiting_reply');
  if (waiting.length === 1) return waiting[0];
  if (waiting.length > 1) {
    throw new Error(`当前有多个来源在等待回复，请指定 --to：${waiting.map(formatCandidate).join('、')}`);
  }
  if (senders.length === 1) return senders[0];
  if (senders.length > 1) {
    throw new Error(`当前标签页有多个历史来源，请指定 --to：${senders.map(formatCandidate).join('、')}`);
  }
  throw new Error('当前标签页尚无等待回复的发言来源');
}
