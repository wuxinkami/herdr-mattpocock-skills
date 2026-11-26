import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser';
import { shellQuote } from '../skills/herdr-mattpocock-skills/scripts/hms.mjs';

const THREAD_ID = 'thread-id';
const DEFAULT_ITEMS = {
  status_line: ['model-with-reasoning', 'current-dir', 'thread-name'],
  terminal_title: ['activity', 'thread-name', 'project-name'],
};
const HOOK_STATUS = 'HMS 核对 Herdr 面板坐标';

function readFile(file) {
  try {
    const dest = fs.realpathSync(file);
    return { file, dest, text: fs.readFileSync(dest, 'utf8'), mode: fs.statSync(dest).mode & 0o777 };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { file, dest: file, text: null, mode: 0o600 };
  }
}

function readToml(file) {
  const entry = readFile(file);
  const source = (entry.text ?? '').replace(/^\uFEFF/, '');
  try {
    const ast = parseTOML(source);
    const tui = getStaticTOMLValue(ast).tui ?? {};
    for (const key of Object.keys(DEFAULT_ITEMS)) {
      const items = tui[key];
      if (items !== undefined && (!Array.isArray(items) || items.some(item => typeof item !== 'string'))) {
        throw new Error(`tui.${key} 应是字符串数组`);
      }
    }
    return { ...entry, source, ast, tui };
  } catch (error) {
    const location = error.lineNumber ? `:${error.lineNumber}` : '';
    throw new Error(`无法合并 Codex 配置 ${file}${location}，请检查 TOML、tui.status_line 和 tui.terminal_title`);
  }
}

function keyIs(node, ...expected) {
  const keys = node.key.keys;
  return keys.length === expected.length && keys.every((key, index) => (key.name ?? key.value) === expected[index]);
}

function withThreadId(items, isThreadId) {
  const index = items.findIndex(isThreadId);
  if (index < 0) return [THREAD_ID, ...items];
  return items.filter((item, i) => !isThreadId(item) || i === index);
}

function updateThreadIdArray(source, tokens, array, inherited, isThreadId) {
  const start = array.range[0] + 1;
  const threadId = array.elements.find(item => isThreadId(item.value));
  const removals = new Map();
  for (const item of array.elements) {
    if (item === threadId || !isThreadId(item.value)) continue;
    const index = tokens.findIndex(token => token.range[0] === item.range[0]);
    const next = tokens[index + 1];
    const comma = next.value === ',' ? next : tokens[index - 1];
    removals.set(...item.range);
    removals.set(...comma.range);
  }
  for (const [from, to] of [...removals].sort(([a], [b]) => b - a)) {
    source = source.slice(0, from) + source.slice(to);
  }
  if (threadId) {
    if (!inherited) return source;
    const [from, to] = threadId.range;
    const items = withThreadId(inherited, isThreadId).map(item => isThreadId(item) ? source.slice(from, to) : JSON.stringify(item));
    return source.slice(0, from) + items.join(', ') + source.slice(to);
  }
  const separator = !array.elements.length ? '' : /\s/.test(source[start]) ? ',' : ', ';
  return source.slice(0, start) + '"thread-id"' + separator + source.slice(start);
}

function addThreadId({ source, ast }, key, inherited) {
  const root = ast.body[0].body;
  const values = root.filter(node => node.type === 'TOMLKeyValue');
  const table = root.find(node => node.type === 'TOMLTable' && node.kind === 'standard' && keyIs(node, 'tui'));
  const inline = values.find(node => keyIs(node, 'tui'))?.value;
  const setting = values.find(node => keyIs(node, 'tui', key))
    ?? (table?.body ?? inline?.body)?.find(node => keyIs(node, key));
  const isThreadId = item => item === THREAD_ID || (key === 'terminal_title' && item === 'session-id');
  if (setting) return updateThreadIdArray(source, ast.tokens, setting.value, inherited, isThreadId);
  const array = withThreadId(inherited ?? DEFAULT_ITEMS[key], isThreadId).map(item => JSON.stringify(item));
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const line = `${key} = [${array.join(', ')}]`;
  if (table) {
    const end = source.indexOf('\n', table.range[0]);
    if (end === -1) return source + eol + line + eol;
    return source.slice(0, end + 1) + line + eol + source.slice(end + 1);
  }
  if (inline?.type === 'TOMLInlineTable') {
    const start = inline.range[0] + 1;
    return source.slice(0, start) + ` ${line}${inline.body.length ? ',' : ' '}` + source.slice(start);
  }
  if (values.some(node => node.key.keys.length > 1 && (node.key.keys[0].name ?? node.key.keys[0].value) === 'tui')) {
    return `tui.${line}${eol}${source}`;
  }
  const prefix = source && !source.endsWith('\n') ? source + eol : source;
  return `${prefix}${prefix ? eol : ''}[tui]${eol}${line}${eol}`;
}

export function codexHookCommand(script, platform = process.platform) {
  if (platform !== 'win32') return `node ${shellQuote(script)}`;
  // cmd.exe expands %variables% even inside quotes. An encoded file URL needs no shell path escaping.
  const url = Buffer.from(pathToFileURL(script).href).toString('base64url');
  return `node -e "import(Buffer.from('${url}','base64url').toString('utf8'))"`;
}

function ownsHook(hook) {
  return hook?.type === 'command' && hook.statusMessage === HOOK_STATUS;
}

function readHooks(dir) {
  const entry = readFile(path.join(dir, 'hooks.json'));
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  try {
    const doc = entry.text === null ? {} : JSON.parse(entry.text.replace(/^\uFEFF/, ''));
    if (!object(doc) || (doc.hooks !== undefined && !object(doc.hooks))) throw new Error();
    const groups = doc.hooks?.SessionStart;
    if (groups !== undefined && (!Array.isArray(groups) || groups.some(group => !Array.isArray(group?.hooks)))) throw new Error();
    return { ...entry, doc, groups: groups ?? [] };
  } catch {
    throw new Error(`无法合并 Codex hook ${entry.file}，请检查 JSON 和 hooks.SessionStart`);
  }
}

function changeHooks(entry, handler) {
  const groups = [];
  for (const group of entry.groups) {
    const hooks = group.hooks.filter(hook => !ownsHook(hook));
    if (hooks.length === group.hooks.length) groups.push(group);
    else if (hooks.length) groups.push({ ...group, hooks });
  }
  if (handler) groups.push({ matcher: 'startup|resume|clear|fork', hooks: [handler] });
  if (JSON.stringify(entry.groups) === JSON.stringify(groups)) return { ...entry, next: entry.text };
  const hooks = { ...entry.doc.hooks };
  if (groups.length) hooks.SessionStart = groups;
  else delete hooks.SessionStart;
  const eol = entry.text?.includes('\r\n') ? '\r\n' : '\n';
  const next = JSON.stringify({ ...entry.doc, hooks }, null, 2).replaceAll('\n', eol) + eol;
  return { ...entry, next };
}

export function planCodexInstall(dir, userDir, script) {
  const hooks = readHooks(dir);
  const config = readToml(path.join(dir, 'config.toml'));
  const { status_line: statusLine, terminal_title: terminalTitle } = config.tui;
  const onlyThreadId = statusLine?.length > 0 && statusLine.every(item => item === THREAD_ID);
  const inheritStatusLine = statusLine === undefined || onlyThreadId;
  const userTui = dir !== userDir && (inheritStatusLine || terminalTitle === undefined)
    ? readToml(path.join(userDir, 'config.toml')).tui : {};
  const inheritedTitle = terminalTitle === undefined ? userTui.terminal_title : undefined;
  let next = addThreadId(config, 'status_line', inheritStatusLine ? userTui.status_line : undefined);
  try {
    const ast = parseTOML(next);
    if ((terminalTitle ?? inheritedTitle)?.length !== 0) {
      next = addThreadId({ source: next, ast }, 'terminal_title', inheritedTitle);
      parseTOML(next);
    }
  } catch {
    throw new Error(`无法将 thread-id 加入 ${config.file} 的 Codex 状态栏和终端标题配置`);
  }
  const handler = { type: 'command', command: codexHookCommand(script), timeout: 15, statusMessage: HOOK_STATUS };
  return [{ ...config, next }, changeHooks(hooks, handler)];
}

export function planCodexUninstall(dir) {
  return changeHooks(readHooks(dir), null);
}

export function writeCodexFile({ file, dest, text, mode, next }) {
  if (next === text) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const temp = path.join(path.dirname(dest), `.hms-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, next, { mode, flag: 'wx' });
    const current = readFile(file);
    if (current.text !== text || current.dest !== dest) throw new Error(`${file} 在安装期间发生变化，请重试`);
    fs.renameSync(temp, dest);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return true;
}
