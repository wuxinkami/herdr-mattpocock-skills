#!/usr/bin/env node
// herdr-mattpocock-skills 的机械操作脚本：解析职责配置、生成 CLI 参数、开关 Herdr 面板、
// 匿名执行、回报、团队执行记录与恢复。这里没有任何工作流逻辑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { commandProblems, configuredRoles, configuredTools, currentRole, grillCandidateSelection, isRolePlaceholder, isSet, modeOptions, normalizeGrillCandidates, projectConfigPath, projectRoot, readRouting, roleSkills, toolId } from './routing.mjs';
import { isShortReference, loadReference, saveReference } from './references.mjs';
import { clearTabTranslator, findLiveSenders, readTabState, registerTabTranslator, updateTabState } from './tab-state.mjs';
import { dstSessionSnapshot, promptFingerprint, promptHistoryProfile, promptInputReader } from './prompt-evidence.mjs';
import * as store from './store.mjs';

export const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETUP_DIR = path.join(path.dirname(SKILL_DIR), 'herdr-setup');
const HMS = path.join(SKILL_DIR, 'scripts', 'hms.mjs');
const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const SINGLETON_NAME_RE = /^hms-[0-9a-f]{12}-([a-z][a-z0-9_-]*)$/;
const SESSION_UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Codex uses 29 UUID characters followed by "..." for its terminal title item.
const CODEX_TITLE_UUID_PREFIX_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{5}\.\.\.$/i;
const TRANSLATOR_SKILL = 'herdr-translator';
const PANEL_ROLES = new Set(['pm', 'frontend', 'backend', 'grill', 'prototype', 'translator']);
const DEVELOPMENT_ROLES = new Set(['pm', 'frontend', 'backend', 'merger']);
export const ROLE_USE = {
  secretary: '用户指令与团队通信', pm: '团队派工与收尾', grill: '需求对齐、规格与工单', prototype: '原型验证',
  translator: '面向用户的通俗转译与回复回传',
  frontend: '前端实现', backend: '后端实现', searcher: '搜索与研究',
  reviewer: '审查', designer: '独立方案', merger: '授权合并',
};
const CARRIER = { current: '当前会话', herdr: 'Herdr 面板', auto: '匿名，优先原生', background: '匿名 CLI', native: '宿主原生 subagent' };
const STATUSES = new Set(['completed', 'blocked', 'failed']);
const INDEX_TITLE = '# HMS 会话索引';
const RECORD_COLUMNS = ['会话 ID', 'Agent 工具', '实际模型', '思考等级', '身份', '执行方式'];
const RECORD_EXECUTION = { herdr: '显式', native: '匿名', background: '匿名' };
const LEGACY_RECORD_DIR = '.agents/herdr';
const RECORD_DIR = `${LEGACY_RECORD_DIR}/session`;
const BOOL = new Set(['headless', 'force', 'takeover', 'fresh', 'json', 'help', 'direct', 'silent', 'batch', 'retry', 'discuss', 'review']);

// ---------- 通用 ----------

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pad = n => String(Math.abs(n)).padStart(2, '0');
export function nowIso(d = new Date()) {
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${off >= 0 ? '+' : '-'}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
}
export const stamp = (d = new Date()) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
const out = data => process.stdout.write(`${typeof data === 'string' ? data : JSON.stringify(data, null, 2)}\n`);
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim();
const cell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\r\n?|\n/g, ' ');

export function paneDisplay(pane, role) {
  if (!role) return pane;
  return `${pane}（${role === 'translator' ? '翻译者' : role}）`;
}
export const shellQuote = a => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
const shellJoin = argv => argv.map(shellQuote).join(' ');

export function sanitizeTitle(title) {
  const t = String(title ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().replace(/\s+/g, '-').replace(/[. ]+$/, '').slice(0, 40);
  if (!t || t === '.' || t === '..') throw new Error('标题为空或无效，请提炼一个简短的中文标题');
  return t;
}

function parseArgs(argv) {
  const o = { _: [], set: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    const name = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (BOOL.has(key)) {
      if (eq > 0) {
        const raw = a.slice(eq + 1).trim().toLowerCase();
        if (['true', '1'].includes(raw)) o[name] = true;
        else if (['false', '0'].includes(raw)) o[name] = false;
        else throw new Error(`--${key} 需要布尔值 true 或 false`);
      } else if (i + 1 < argv.length && ['true', 'false', '1', '0'].includes(argv[i + 1].trim().toLowerCase())) {
        const raw = argv[++i].trim().toLowerCase();
        o[name] = raw === 'true' || raw === '1';
      } else {
        o[name] = true;
      }
      continue;
    }
    let val = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (val === undefined) throw new Error(`--${key} 缺少值`);
    if (key === 'set') o.set.push(val); else o[name] = val;
  }
  return o;
}

function readStdinText() {
  if (process.stdin.isTTY) return '';
  return fs.readFileSync(0, 'utf8');
}

function need(o, ...keys) {
  for (const k of keys) if (o[k] === undefined || o[k] === '') throw new Error(`缺少 --${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`);
}

function onPath(exe) {
  if (exe.includes('/')) return fs.existsSync(exe);
  return (process.env.PATH ?? '').split(path.delimiter).some(dir => {
    try { fs.accessSync(path.join(dir, exe), fs.constants.X_OK); return true; } catch { return false; }
  });
}

function executable(tool, name) {
  const candidates = [tool.preferredExecutables?.[name], name, ...(tool.fallbackExecutables ?? [])];
  return candidates.find(exe => exe && onPath(exe)) ?? name;
}

// ---------- 配置解析 ----------

export const configCandidates = project => [projectConfigPath(project)];

// 只有本轮显式点名了项目以外的 CLI，才向 setup 取这一项适配。
function toolsForOverrides(registered, changes) {
  const tools = { ...configuredTools(registered) };
  const names = [...changes.values()].flatMap(fields => [fields.tool, ...Object.values(fields.candidates ?? {}).map(route => route.tool)]);
  for (const name of names) {
    if (!name || name === 'current' || toolId(tools, name)) continue;
    const r = spawnSync(process.execPath, [path.join(SETUP_DIR, 'scripts/setup.mjs'), 'adapter', name], { encoding: 'utf8' });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(r.stderr.trim() || `没有找到 ${name} 的适配`);
    Object.assign(tools, JSON.parse(r.stdout));
  }
  return tools;
}

function loadConfig(o, project) {
  const file = projectConfigPath(project);
  if (o.config && path.resolve(o.config) !== file) throw new Error(`本项目使用 ${file}，切换项目请用 --project`);
  const state = readRouting(file);
  if (!state.active) throw new Error(`项目尚未激活 HMS 配置，请用 $herdr-setup 填表：${state.file}`);
  if ((state.config.schemaVersion ?? 0) < 6) {
    const migrated = spawnSync(process.execPath, [path.join(SETUP_DIR, 'scripts/setup.mjs'), 'current', '--project', project], { encoding: 'utf8' });
    if (migrated.error) throw migrated.error;
    if (migrated.status !== 0) throw new Error(migrated.stderr.trim());
    state.config = JSON.parse(migrated.stdout);
  }
  return state;
}

function projectModelChoices(bindings) {
  const result = Object.create(null);
  const routes = Object.entries(bindings).flatMap(([name, role]) => name === 'grill' && role.candidates ? Object.values(role.candidates) : [role]);
  for (const role of routes) {
    if (!role.tool || role.tool === 'current' || !isSet(role.model)) continue;
    const models = result[role.tool] ??= [];
    if (!models.includes(role.model)) models.push(role.model);
  }
  return result;
}

function parseRoleOverrides(sets) {
  const changes = new Map();
  for (const s of sets) {
    const match = /^([a-z][\w-]*)\.(tool|model|effort|carrier|place|inherit|skills|candidates|selected|contact)=([\s\S]*)$/.exec(s);
    if (!match || (!match[3] && match[2] !== 'skills')) throw new Error(`--set 的格式应为 role.field=value：${s}`);
    const [, inputName, field, value] = match;
    const name = currentRole(inputName);
    if (!changes.has(name)) changes.set(name, {});
    const fields = changes.get(name);
    if (name !== 'grill' && ['candidates', 'selected', 'contact'].includes(field)) throw new Error(`${field} 用于 grill 身份`);
    switch (field) {
      case 'candidates': {
        let candidates;
        try { candidates = JSON.parse(value); }
        catch { throw new Error('grill.candidates 需要以候选名称为键的 JSON 对象'); }
        fields.candidates = { ...fields.candidates, ...normalizeGrillCandidates(candidates) };
        break;
      }
      case 'skills': fields.skills = roleSkills(value); break;
      case 'inherit': fields.inherit = currentRole(value); break;
      case 'selected': fields.selected = roleList(value); break;
      case 'contact': fields.contact = value.trim(); break;
      default: fields[field] = value;
    }
  }
  return changes;
}

function overrideRoles(raw, changes, tools, before, choices) {
  for (const [name, fields] of changes) {
    if (name === 'grill') {
      if (fields.candidates) fields.candidates = { ...raw.grill?.candidates, ...normalizeGrillCandidates(fields.candidates, tools) };
      if (fields.candidates ?? raw.grill?.candidates) {
        if (['tool', 'model', 'effort', 'inherit'].some(field => fields[field] !== undefined)) {
          throw new Error('请用 grill.candidates 修改具名选型，再用 grill.selected 选择本轮启用的候选');
        }
      } else if (fields.selected !== undefined || fields.contact !== undefined) {
        throw new Error('请先用 grill.candidates 填写本轮候选或用 $herdr-setup 保存项目候选');
      }
    }
    if (fields.tool) {
      const tool = toolId(tools, fields.tool) ?? fields.tool;
      if (tool !== 'current' && tool !== before[name]?.tool && !fields.model) {
        const models = choices[tool] ?? [];
        if (models.length !== 1) {
          const hint = models.length ? `候选：${models.join('、')}` : '项目尚无候选';
          throw new Error(`${tool}（${hint}）。请用户选一次型号或明确 default，再传 --set ${name}.model=型号`);
        }
        fields.model = models[0];
      }
    }
    const defaults = { carrier: PANEL_ROLES.has(name) ? 'herdr' : 'auto' };
    if (name !== 'secretary' && Object.keys(fields).length === 1 && fields.skills !== undefined) Object.assign(defaults, { tool: '', model: '' });
    const role = { ...(Object.hasOwn(raw, name) ? raw[name] : defaults), ...fields };
    if (fields.candidates) for (const field of ['tool', 'model', 'effort', 'inherit']) delete role[field];
    if (fields.selected && fields.contact === undefined &&
        (!fields.selected.includes(role.contact) || (fields.selected.length > 1 && before.grill?.selected?.length === 1))) {
      delete role.contact;
    }
    raw[name] = role;
  }
  return raw;
}

function resolveBindings(raw, tools, host = {}) {
  const done = Object.create(null);
  const visit = (name, chain) => {
    if (done[name]) return done[name];
    if (chain.includes(name)) throw new Error(`inherit 形成循环：${[...chain, name].join(' -> ')}`);
    const r = Object.hasOwn(raw, name) ? raw[name] : (name === 'secretary' ? {} : undefined);
    if (!r || isRolePlaceholder(r)) throw new Error(`请用 $herdr-setup 补填 ${name} 的 CLI 和模型，或用 --set 指定本轮配置`);
    const { inherit, ...own } = r;
    let res = { ...own };
    if (name === 'grill' && own.candidates) {
      const selected = grillCandidateSelection(own.candidates, own.selected);
      const contact = own.contact ?? (selected.length === 1 ? selected[0] : undefined);
      if (own.contact !== undefined && !selected.includes(own.contact)) {
        throw new Error(`grill.contact 请选择本轮启用的候选，对照 grill.selected（${selected.join('、') || '待选择'}）`);
      }
      res = { ...own, ...(contact && own.candidates[contact]), selected, contact };
    } else if (inherit) {
      const p = visit(inherit, [...chain, name]);
      res = { tool: p.tool, model: p.model, effort: p.effort, ...own, inherits: inherit };
    }
    if (name === 'secretary') res = { ...res, tool: 'current', model: 'inherit', effort: 'inherit', carrier: 'current' };
    else if (name === 'grill' || name === 'prototype' || name === 'translator') res.carrier = 'herdr';
    else if (res.carrier === 'current') res.carrier = PANEL_ROLES.has(name) ? 'herdr' : 'auto';
    if (!res.tool && res.enabled !== false && !res.candidates && !res.inherits) throw new Error(`身份 ${name} 缺少 tool`);
    res.model ??= 'default';
    res.effort ||= 'high';
    res.carrier ??= 'background';
    if (res.tool === 'current' && host.tool) res.tool = host.tool;
    res.tool = toolId(tools, res.tool) ?? res.tool;
    if (res.model === 'inherit' && host.model) res.model = host.model;
    if (res.effort === 'inherit' && host.effort) res.effort = host.effort;
    return (done[name] = res);
  };
  for (const name of new Set(['secretary', ...Object.keys(raw)])) {
    if (!isRolePlaceholder(raw[name])) visit(name, []);
  }
  return done;
}

export function resolveRoles(config, { sets = [], host = {} } = {}) {
  const raw = configuredRoles(config);
  const changes = parseRoleOverrides(sets);
  const tools = toolsForOverrides(config.tools, changes);
  if (changes.size) {
    const before = resolveBindings(raw, tools);
    overrideRoles(raw, changes, tools, before, config.projectModels ?? projectModelChoices(before));
  }
  return resolveBindings(raw, tools, host);
}

export function checkRole(name, r, tools, caller) {
  const problems = [];
  if (r.enabled === false || r.carrier === 'current') return problems;
  if (!r.tool && r.inherits) return [`请先确认所继承身份 ${r.inherits} 的选型`];
  const same = caller && r.tool === caller.tool && isSet(r.model) && r.model === caller.model;
  if (r.carrier === 'native' || (r.carrier === 'auto' && same)) {
    if (r.carrier === 'native' && caller && !same) problems.push('原生调用需要同工具、同型号的宿主');
    if (r.tool === 'current') problems.push('请用 --host 指明当前工具');
    return problems;
  }
  if (!['herdr', 'background', 'auto'].includes(r.carrier)) return [`未知载体 ${r.carrier}`];
  if (r.tool === 'current') return ['继承了当前会话的工具：请用 --host 提供，或为该身份单独配置'];
  const t = tools?.[r.tool];
  if (!t) return [`工具 ${r.tool} 没有在 tools 中定义`];
  const mode = r.carrier === 'herdr' ? 'interactive' : 'headless';
  problems.push(...commandProblems(t, mode, r));
  for (const f of ['model', 'effort']) {
    if (r[f] === 'inherit') problems.push(`${f} 继承当前会话但值未知：请用 --host-${f} 提供，或改为具体值 / default`);
  }
  return problems;
}

function roleEffectiveSkills(name, roleConfig, role) {
  const own = roleConfig?.[name]?.skills ?? role?.skills ?? [];
  return name === 'translator' ? [...new Set([TRANSLATOR_SKILL, ...own])] : own;
}

function needsTranslator(roleConfig, required, scoped, explicitOff) {
  if (explicitOff.has('translator') || roleConfig.translator?.enabled === false) return false;
  const active = scoped ? ['secretary', ...required] : Object.keys(roleConfig);
  return active.some(name => name !== 'translator' && roleConfig[name]?.enabled !== false &&
    (roleConfig[name]?.skills ?? []).includes(TRANSLATOR_SKILL));
}

export function makeSnapshot(config, { sets = [], mode = 'complex', host = {}, off = [], on = [], source = null, project = process.cwd(), borrowedTranslator = undefined } = {}) {
  if (mode !== 'simple' && mode !== 'complex') throw new Error(`未知模式 ${mode}`);
  const changes = parseRoleOverrides(sets);
  const tools = toolsForOverrides(config.tools, changes);
  if (host.tool) host = { ...host, tool: toolId(tools, host.tool) ?? host.tool };
  const raw = configuredRoles(config);
  const before = resolveBindings(raw, tools);
  const projectModels = config.projectModels ?? projectModelChoices(before);
  const roleConfig = overrideRoles(raw, changes, tools, before, projectModels);
  const required = new Set((config.required ?? []).map(currentRole));
  const explicitOff = new Set(off.map(currentRole));
  for (const [enabled, names] of [[false, off], [true, on]]) {
    for (const n of names.map(currentRole)) {
      if (!enabled && n === 'secretary') throw new Error('启用 HMS 的主会话始终担任秘书');
      if (enabled) required.add(n); else required.delete(n);
      if (Object.hasOwn(roleConfig, n) && !isRolePlaceholder(roleConfig[n])) roleConfig[n].enabled = enabled;
    }
  }
  if ([...required].some(name => name !== 'pm' && DEVELOPMENT_ROLES.has(name))) required.add('pm');
  const scoped = Boolean(config.scoped || on.length || required.size);
  const translatorNeeded = needsTranslator(roleConfig, required, scoped, explicitOff);
  if (scoped && translatorNeeded) required.add('translator');
  const roles = resolveBindings(roleConfig, tools, host);
  const activeBorrowed = explicitOff.has('translator') || roleConfig.translator?.enabled === false
    ? null
    : (borrowedTranslator !== undefined ? borrowedTranslator : (config.borrowedTranslator ?? null));
  const keepBorrowed = activeBorrowed && (required.has('translator') || translatorNeeded) ? activeBorrowed : null;
  return {
    schemaVersion: 6, createdAt: nowIso(), mode, project, projectModels,
    configSource: source, host, roles, roleConfig, tools, required: [...required],
    scoped, translatorNeeded, ...(keepBorrowed ? { borrowedTranslator: keepBorrowed } : {}), confirmed: false,
  };
}

const showVal = (v, label) => (v === 'default' ? `工具默认，${label}未核实` : v === 'inherit' ? '当前会话（未知）' : v);
const showTool = r => (r.tool === 'current' ? '当前会话（未知）' : r.tool);

function grillCandidateNote(grill, candidate) {
  if (grill.enabled === false) return '本轮不启用';
  if (!candidate) return '单人 grill（对接用户）';
  if (!grill.selected.length) return '默认一位，待用户选择';
  if (!grill.selected.includes(candidate)) return '本轮未选';
  if (!grill.contact) return '已选，待指定主 grill';
  return candidate === grill.contact ? '主 grill（对接用户）' : `从 grill（回报 ${grill.contact}）`;
}

export function snapshotTable(s, selected) {
  const defaultNames = s.scoped
    ? ['secretary', ...s.required]
    : [...Object.keys(s.roles), ...(s.translatorNeeded ? ['translator'] : [])];
  const names = selected ?? defaultNames;
  const lines = ['| 身份 | 候选 | 本轮用途 | 工具 | 模型 | 思考等级 | 执行方式 | 本轮技能 | 备注 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  for (const n of new Set(names)) {
    const r = s.roles[n];
    const skills = cell(roleEffectiveSkills(n, s.roleConfig, r).join(', '));
    if (n === 'translator' && s.borrowedTranslator && r?.enabled !== false) {
      const b = s.borrowedTranslator;
      lines.push(`| translator | — | ${ROLE_USE.translator} | ${cell(b.tool)} | 复用现有面板 | — | 复用同标签页（${cell(b.pane)}） | ${skills} | 手动打开，HMS 不关闭 |`);
      continue;
    }
    if (!r) {
      lines.push(`| ${cell(n)} | — | ${ROLE_USE[n] ?? '本轮需要'} | 待填写 | 待填写 | 待填写 | — | ${skills} | 派工前补齐 |`);
      continue;
    }
    const hasCandidates = n === 'grill' && r.candidates;
    if (r.enabled === false && !hasCandidates) { lines.push(`| ${n} | — | 本轮不启用 | — | — | — | — | ${skills} | |`); continue; }
    const routes = hasCandidates ? Object.entries(r.candidates) : [[null, r]];
    for (const [candidate, binding] of routes) {
      const route = { ...r, ...binding };
      const notes = checkRole(n, route, s.tools, s.host);
      if (n === 'grill') notes.unshift(grillCandidateNote(r, candidate));
      if (route.carrier === 'auto' && route.tool === s.host.tool && isSet(route.model) && route.model === s.host.model && commandProblems(s.tools[route.tool], 'headless', route).length) notes.push('仅当原生子代理可落实此配置时可用');
      if (route.inherits) notes.push(`继承 ${route.inherits}`);
      const mode = route.carrier === 'herdr' ? 'interactive' : route.carrier === 'background' ? 'headless' : null;
      const exe = mode && s.tools[route.tool]?.[mode]?.[0];
      if (exe && !onPath(executable(s.tools[route.tool], exe))) notes.push(`找不到可执行文件 ${exe}`);
      lines.push(`| ${n} | ${candidate ?? '—'} | ${ROLE_USE[n] ?? '自定义身份'} | ${cell(showTool(route))} | ${cell(showVal(route.model, '具体型号'))} | ${cell(showVal(route.effort, '等级'))} | ${CARRIER[route.carrier] ?? route.carrier} | ${skills} | ${cell(notes.join('；'))} |`);
    }
  }
  return lines.join('\n');
}

const roleList = s => s ? s.split(',').map(n => n.trim()).filter(Boolean) : [];
const overriddenRoles = sets => sets.map(setting => currentRole(setting.split('.')[0]));

function snapshotFrom(o, project) {
  if (o.context) {
    let snap;
    if (o.context.startsWith('ctx:')) {
      snap = loadReference(o.context);
    } else {
      try { snap = JSON.parse(Buffer.from(o.context, 'base64url').toString('utf8')); }
      catch { throw new Error('--context 需要本轮配置 ID'); }
    }
    if (![3, 4, 5, 6].includes(snap?.schemaVersion) || !(snap.roleConfig || snap.roles) || !snap.tools || !snap.project) throw new Error('--context 格式不完整');
    if (snap.schemaVersion === 3) {
      const migrated = makeSnapshot({ roles: snap.roles, tools: snap.tools }, { mode: snap.mode, host: snap.host, project: snap.project, source: snap.configSource });
      snap = { ...snap, ...migrated, createdAt: snap.createdAt ?? migrated.createdAt, confirmed: snap.confirmed };
    }
    if (snap.schemaVersion === 4 && snap.mode === 'simple') {
      for (const n of ['pm', 'backend']) {
        const old = snap.roleConfig[n];
        if (old?.tool === 'current' && old.carrier === 'current' && Object.keys(old).length === 2) delete snap.roleConfig[n];
      }
    }
    snap.roleConfig = configuredRoles({ roles: snap.roleConfig, tools: snap.tools });
    snap.tools = configuredTools(snap.tools);
    delete snap.simpleMain;
    snap.required = [...new Set((snap.required ?? []).map(currentRole))];
    snap.scoped ??= false;
    snap.roles = resolveBindings(snap.roleConfig, snap.tools, snap.host);
    if (snap.mode === 'complex' && o.record && path.resolve(o.record) !== snap.record) throw new Error('同一轮必须使用同一份团队成员表');
    // 旧版用表路径命名单例面板。保留这个键以便交接，简单模式不再读写旧表。
    snap.roundId ??= snap.record;
    if (!snap.roundId) throw new Error('请使用 hms init 返回的本轮 context');
    if (snap.mode === 'simple' && snap.record) {
      snap.title ??= path.basename(snap.record, '.md').replace(/^\d{8}-\d{6}-/, '');
      snap.record = null;
    }
    snap.schemaVersion = 6;
    if (o.host || o.hostModel || o.hostEffort || o.config) throw new Error('context 已绑定本轮宿主和配置来源');
    const promote = snap.mode === 'simple' && o.mode === 'complex';
    if (o.mode && o.mode !== snap.mode && !promote) throw new Error('本轮可以从简单模式升级为团队模式');
    if (o.set.length || o.on || o.off || promote) {
      if (!(o._[0] === 'resolve' || (o._[0] === 'record' && ['update', 'confirm'].includes(o._[1])))) {
        throw new Error('使用 record update 更新本轮配置并传递新 context');
      }
      let base = { roles: snap.roleConfig, tools: snap.tools, projectModels: snap.projectModels, required: snap.required, scoped: snap.scoped };
      // setup 可在本轮补填缺失身份；已有本轮绑定及临时覆盖仍优先。
      const selectingGrill = o.set.some(setting => /^grill\.(candidates|selected|contact)=/.test(setting));
      if ((promote || o.on || selectingGrill) && readRouting(projectConfigPath(snap.project)).active) {
        const { config } = loadConfig({}, snap.project);
        const projectRoles = configuredRoles(config);
        const roles = { ...projectRoles, ...base.roles };
        for (const [name, role] of Object.entries(base.roles)) {
          if (isRolePlaceholder(role) && projectRoles[name]) roles[name] = { ...projectRoles[name], skills: role.skills };
        }
        if (selectingGrill && !base.roles.grill?.candidates && projectRoles.grill?.candidates) {
          roles.grill = { ...projectRoles.grill, ...(base.roles.grill?.skills !== undefined && { skills: base.roles.grill.skills }) };
        }
        base = { ...base, roles, tools: { ...config.tools, ...base.tools },
          projectModels: projectModelChoices(resolveBindings(projectRoles, config.tools)) };
      }
      const next = makeSnapshot(base, {
        sets: o.set, on: roleList(o.on), off: roleList(o.off), mode: o.mode ?? snap.mode, host: snap.host, project: snap.project, source: snap.configSource,
        borrowedTranslator: detectManualTabTranslator(o),
      });
      const considered = next.scoped
        ? [...snap.required, ...next.required, ...roleList(o.off).map(currentRole), ...overriddenRoles(o.set)]
        : [...Object.keys(next.roleConfig), ...Object.keys(snap.roleConfig), ...(next.translatorNeeded ? ['translator'] : [])];
      const changed = [...new Set(considered)].filter(n =>
        !isDeepStrictEqual(next.roles[n] ?? next.roleConfig[n], snap.roles[n] ?? snap.roleConfig[n]) ||
        snap.required.includes(n) !== next.required.includes(n) ||
        (n === 'translator' && !isDeepStrictEqual(next.borrowedTranslator ?? null, snap.borrowedTranslator ?? null)));
      const previousPanels = { ...snap.previousPanels };
      const handoffs = new Set(changed);
      if (promote) handoffs.add('frontend');
      for (const n of handoffs) {
        if (snap.roundId && snap.roles[n] && singletonRole(snap.mode, n)) {
          const oldName = singletonName(snap.roundId, n, snap.roles[n]);
          previousPanels[n] = [...new Set([...(previousPanels[n] ?? []), oldName])];
        }
      }
      return { snap: { ...snap, ...next, createdAt: snap.createdAt, confirmed: promote ? false : snap.confirmed, previousPanels }, changed: promote ? undefined : changed, promote };
    }
    if ((snap.required.includes('translator') || snap.translatorNeeded) && snap.roles.translator?.enabled !== false) {
      const liveBorrowed = detectManualTabTranslator(o);
      if (liveBorrowed) snap.borrowedTranslator = liveBorrowed;
    }
    return { snap };
  }
  const { file, config } = loadConfig(o, project);
  const host = currentHost(o, config.tools);
  // 默认从秘书开始分阶段核对。显式指定旧模式的调用仍可一次核对整个项目团队。
  const scoped = config.scoped || o.mode === undefined;
  return { snap: makeSnapshot({ ...config, scoped }, { sets: o.set, mode: o.mode, host, off: roleList(o.off), on: roleList(o.on), source: file, project, borrowedTranslator: detectManualTabTranslator(o) }) };
}

function saveContext(snap) {
  const { roles, ...wire } = snap;
  return saveReference('ctx', wire);
}

function roleOf(snap, role, carrier, fresh = false, candidate) {
  const freshAllowed = !['pm', 'translator', 'secretary'].includes(role);
  if (fresh && (!freshAllowed || carrier !== 'herdr')) throw new Error('票级新显式成员需使用非单例 herdr 身份加 --fresh --cwd <本票 worktree>');
  let r = fresh ? resolveBindings(snap.roleConfig, snap.tools, snap.host)[role] : snap.roles[role];
  if (!r) throw new Error(`项目尚未配置 ${role}，用 $herdr-setup 补这一行，或用 --set 指定本轮配置`);
  if (r.enabled === false) throw new Error(`身份 ${role} 本轮未启用，可用 record update --on ${role}`);
  if (candidate !== undefined && (role !== 'grill' || !r.candidates)) {
    throw new Error('--candidate 用于本轮已选择的 grill 候选');
  }
  if (role === 'grill' && r.candidates) {
    const problem = grillSelectionProblem(r);
    if (problem) throw new Error(problem);
    const id = candidate ?? r.contact;
    if (!r.selected.includes(id)) throw new Error(`grill 候选 ${id ?? '尚未选择'} 未在本轮启用，请核对 grill.selected`);
    r = { ...r, ...r.candidates[id], candidate: id, review: id !== r.contact };
  }
  const anonymous = carrier === 'native' || carrier === 'background';
  if (carrier && r.carrier !== carrier && !(anonymous && r.carrier === 'auto')) {
    throw new Error(`身份 ${role} 使用 ${CARRIER[r.carrier] ?? r.carrier}`);
  }
  const problems = checkRole(role, { ...r, carrier: carrier ?? r.carrier }, snap.tools);
  if (problems.length) throw new Error(`身份 ${role} 配置有问题：${problems.join('；')}`);
  return r;
}

function grillBinding(r) {
  if (!r.candidate) return;
  return { candidate: r.candidate, review: r.review, tool: r.tool, model: r.model, effort: r.effort };
}

function grillMembers(binding) {
  return binding?.selected?.filter(id => id !== binding.contact) ?? [];
}

function grillSelectionProblem(grill) {
  if (!grill?.candidates) return;
  if (!grill.selected.length) return 'grill 默认启用一位，请用户选择后填写 grill.selected';
  if (!grill.contact) return `启用多位 grill 时，请用 grill.contact 明确指定一位主 grill。已选 ${grill.selected.join('、')}`;
}

function requireCurrentGrill(snap, context, team) {
  if (!team?.context || team.context === context) return;
  const { snap: current } = snapshotFrom({ context: team.context, set: [] }, team.project);
  if (!isDeepStrictEqual(snap.roles.grill, current.roles.grill) || snap.required.includes('grill') !== current.required.includes('grill')) {
    throw new Error(`本轮 grill 配置已变更，请用最新 context ${team.context} 派工`);
  }
}

function launchSnapshot(snap, role, { routeFrom, headless, fresh, legacyPrototype }) {
  if (routeFrom === undefined) return snap;
  if (role !== 'prototype' || headless || fresh) {
    throw new Error('--route-from 用于原型票的显式面板');
  }
  const { config } = loadConfig({}, snap.project);
  const tools = configuredTools(config.tools);
  const route = resolveBindings(configuredRoles(config), tools, snap.host)[routeFrom];
  if (!route?.tool) throw new Error(`项目角色 ${routeFrom} 没有可借用的启动配置`);
  const { tool, model, effort } = route;
  const target = snap.roles[role] ?? (legacyPrototype && snap.roles.grill ? { carrier: 'herdr', enabled: snap.roles.grill.enabled } : undefined);
  return { ...snap, tools, roles: { ...snap.roles, [role]: target && { ...target, tool, model, effort } } };
}

function requireDevelopmentApproval(snap, role) {
  if (role === 'grill') {
    const problems = grillSelectionProblems(snap);
    if (problems.length) throw new Error(problems.join('，'));
    if (!snap.confirmed) throw new Error('请先让用户选择 grill 并用 --confirmed 记录答复。启用多位时还需指定主 grill（grill.contact）');
  }
  if (snap.scoped && (!snap.confirmed || !snap.required.includes(role))) {
    throw new Error(`请先核对本阶段的 ${role} 身份，用 record update --on ${role} --confirmed 记录答复`);
  }
  if (snap.mode === 'complex' && !snap.confirmed && DEVELOPMENT_ROLES.has(role)) {
    throw new Error('团队开发派工前，秘书须取得用户的配置确认');
  }
}

// ---------- 参数生成 ----------

export function renderPatch(tool, role, mode = 'interactive') {
  if (!tool.patch || (!isSet(role.model) && !isSet(role.effort))) return null;
  const selected = {};
  if (isSet(role.model)) {
    const slash = role.model.indexOf('/');
    if (slash <= 0 || slash === role.model.length - 1) throw new Error('模型需写成 provider/model');
    selected.provider = role.model.slice(0, slash);
    selected.model = role.model.slice(slash + 1);
  }
  if (isSet(role.effort)) selected.reasoningEffort = role.effort;
  if (tool.patch.adapter === 'dst') {
    const patch = [];
    if (selected.model) patch.push({ id: 'agent-default-model', config: selected });
    // TUI 的持久化选择优先于默认配置。只指定等级时也要保留原 provider/model。
    if (mode === 'interactive' || !selected.model) {
      patch.push({ insert: [{ id: 'hms-dst-selection', name: path.join(SKILL_DIR, 'scripts/dst-selection.mjs'), config: selected }] });
    }
    return JSON.stringify(patch);
  }
  const values = { provider: selected.provider, modelId: selected.model, effortValue: selected.reasoningEffort };
  if (!selected.model && tool.patch.template.includes('{provider}')) throw new Error('此补丁需要完整的 provider/model');
  return tool.patch.template.split('\n')
    .filter(line => [...line.matchAll(/\{(\w+)\}/g)].every(m => values[m[1]] !== undefined))
    .map(line => line.replace(/\{(\w+)\}/g, (_, key) => /^[\w./-]+$/.test(values[key]) ? values[key] : JSON.stringify(values[key])))
    .join('\n');
}

function launchValues(tool, role, mode) {
  let model = isSet(role.model) ? role.model : undefined;
  const effort = isSet(role.effort) ? role.effort : undefined;
  if (model && effort) {
    const variant = tool.modelWithEffort?.[mode];
    if (tool.modelVariants?.[model]?.[effort]) model = tool.modelVariants[model][effort];
    else if (variant) {
      if (variant === '{model}#{effort}') model = model.split('#')[0];
      model = variant.replaceAll('{model}', () => model).replaceAll('{effort}', () => effort);
    }
  }
  return { model, effort };
}

function settingValues(value, fields) {
  if (typeof value === 'string') {
    if ([...value.matchAll(/\{(model|effort)\}/g)].some(match => fields[match[1]] === undefined)) return undefined;
    return value.replace(/\{(model|effort)\}/g, (_, key) => fields[key]);
  }
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => settingValues(item, fields));
  const entries = Object.entries(value).map(([k, v]) => [k, settingValues(v, fields)]).filter(([, v]) => v !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function buildArgv(tool, role, mode, ctx = {}) {
  tool = modeOptions(tool, mode);
  const tpl = tool[mode];
  if (!Array.isArray(tpl)) throw new Error(`工具没有 ${mode} 命令`);
  const fields = launchValues(tool, role, mode);
  const extra = role.args?.[mode] ?? [];
  const items = tpl.includes('{prompt}') ? tpl.flatMap(x => (x === '{prompt}' ? [...extra, x] : [x])) : [...tpl, ...extra];
  return items.flatMap(x => {
    if (x === '{model}' || x === '{effort}') {
      const field = x.slice(1, -1);
      return fields[field] ? (tool[field] ?? []).map(s => s.replaceAll('{value}', () => fields[field])) : [];
    }
    if (x === '{profile}') {
      const profile = fields.effort && tool.effortProfiles?.[fields.effort];
      return profile ? ['--profile', profile] : [];
    }
    if (x === '{patch}') return ctx.patchFile ? [tool.patch.flag ?? '--patch', ctx.patchFile] : [];
    if (x === '{settings}') return ctx.settingsFile ? [tool.settings.flag, ctx.settingsFile] : [];
    if (x === '{prompt}') {
      if (ctx.prompt == null) throw new Error('缺少 prompt');
      return [ctx.prompt];
    }
    if (x.includes('{sessionId}')) {
      if (!ctx.sessionId) throw new Error('缺少 sessionId');
      return [x.replaceAll('{sessionId}', ctx.sessionId)];
    }
    return [x];
  });
}

function prepareArgv(snap, r, mode, prompt) {
  const tool = modeOptions(snap.tools[r.tool], mode);
  const sessionId = tool[mode].some(x => x.includes('{sessionId}')) ? crypto.randomUUID() : undefined;
  const patch = tool[mode].includes('{patch}') ? renderPatch(tool, r, mode) : null;
  const fields = launchValues(tool, r, mode);
  const settings = settingValues(tool.settings?.values, fields);
  const marker = '<HMS_CONFIG>';
  const argv = buildArgv(tool, r, mode, { prompt, sessionId, patchFile: patch && marker, settingsFile: settings && marker });
  argv[0] = executable(tool, argv[0]);
  const env = Object.entries(settingValues(tool.env, fields) ?? {}).map(([key, value]) => `${key}=${value}`);
  if (env.length) argv.unshift('env', ...env);
  if (patch || settings) {
    const spec = { base: tool.settings?.base, variable: tool.settings?.env, index: argv.indexOf(marker), content: patch || JSON.stringify(settings) };
    argv.unshift(process.execPath, path.join(SKILL_DIR, 'scripts/with-settings.mjs'), JSON.stringify(spec));
  }
  return { argv, sessionId, patch, command: shellJoin(argv) };
}

// ---------- 直接派工 ----------

function dispatchPrompt(snap, { context, role, task, parent, self, secretary, replyToRole, cwd, body, binding }) {
  const member = role === 'grill' && binding?.review === true;
  const roleFile = path.join(SKILL_DIR, 'roles', member ? 'grill/member.md' : role + '.md');
  const duties = /^[a-z][\w-]*$/.test(role) && fs.existsSync(roleFile)
    ? fs.readFileSync(roleFile, 'utf8').replace(/^#[^\r\n]*\r?\n/, '').trim()
    : '';
  const projectRules = path.join(snap.project, 'AGENTS.md');
  const hms = 'node ' + shellQuote(HMS);
  const lines = [`${role} · ${task}`];
  const memberIds = member ? [] : grillMembers(binding);
  if (binding?.candidate) {
    lines.push(`你是${member ? '从' : '主'} grill ${binding.candidate}，使用 ${binding.tool} / ${binding.model} / ${binding.effort}。`);
    if (member) lines.push(`你的主 grill 是 ${binding.contact}，本轮回报地址为 ${parent}。`);
    if (memberIds.length) {
      const roster = memberIds.map(id => {
        const { tool, model, effort } = binding.candidates[id];
        return `${id}（${tool} / ${model} / ${effort}）`;
      });
      lines.push(`向你回报的从 grill 有 ${roster.join('、')}。`);
    }
  }
  const skills = roleEffectiveSkills(role, snap.roleConfig).filter(name => !member || name !== TRANSLATOR_SKILL);
  if (skills.length) {
    if (member) lines.push(`调研可参考这些技能的已安装 SKILL.md：${skills.join('、')}。提问建议经下方回报命令发给主 grill。`);
    else lines.push('本次任务使用下列技能', skills.map(name => '$' + name).join(' '), '宿主未展开技能时，读取对应的已安装 SKILL.md。');
  }
  if (duties) lines.push(duties);
  if (fs.existsSync(projectRules)) lines.push(`仅当任务属于该主仓或其 worktree 且宿主尚未加载时读 ${projectRules}。`);
  if (cwd) lines.push(`本任务工作目录：${cwd}`);
  const id = context.startsWith('ctx:') ? context : saveContext(snap);
  if (role === 'pm') {
    const opsFlags = [`--context ${id}`, ...(secretary ? [`--secretary ${secretary}`] : [])].join(' ');
    lines.push(
      `显式面板的开/关运维统一委托秘书队列消费，不直接操作 Herdr 开关窗：用 ${hms} ops spawn / ${hms} ops close，沿用参数：`,
      opsFlags,
      `派工时用 ${self ? `--reply-to ${self}` : '--reply-to <本面板地址>'} 接收新成员的业务回报。`,
      `仅在用户明确授权应急时才执行顶层 ${hms} spawn --direct --op <op:…> 或 ${hms} close --direct --op <op:…>。`,
    );
    lines.push(`匿名子任务和 1 对 1 即时测试可直接用 ${hms} native / ${hms} run（沿用 --context ${id}）或就地执行；与已开显式面板直接用 ${hms} prompt 点对点通信。`);
    lines.push(`仅在需要调度命令用法时读 ${path.join(SKILL_DIR, 'SKILL.md')}。`);
  } else if (role === 'grill' && !member) {
    const baseFlags = [`--context ${id}`, ...(secretary ? [`--secretary ${secretary}`] : [])].join(' ');
    lines.push(
      `显式面板的开/关运维统一委托秘书队列消费，不直接操作 Herdr 开关窗：用 ${hms} ops spawn / ${hms} ops close，基础参数：`,
      baseFlags,
      `交接唯一 PM 用 --reply-to secretary。用 ${self ? `--reply-to ${self}` : '--reply-to <本面板地址>'} 可显式接收子面板的业务回报。仅在用户明确授权应急时才执行顶层 ${hms} spawn --direct --op <op:…>。`,
    );
    lines.push(`匿名子任务可直接用 ${hms} native / ${hms} run（沿用 --context ${id}）执行。`);
    if (memberIds.length) {
      lines.push(
        fs.readFileSync(path.join(SKILL_DIR, 'roles/grill/lead.md'), 'utf8').trim(),
        `从第一个问题开始，每轮用 ${hms} ops spawn grill --discuss ${baseFlags} --reply-to ${self} --task '<本次提问轮次>' --prompt '<用户最新答复、已知事实、待查问题和资料入口>' 召集全部从 grill。每轮换任务号，重试沿用原号。`,
        `用 ${hms} grill replies --context ${id} --task '<本次提问轮次>' 按人核对意见。ready 为 true 且讨论已确定要问的问题后，才向用户提问。`,
      );
    }
    lines.push(`仅在需要调度命令用法时读 ${path.join(SKILL_DIR, 'SKILL.md')}。`);
  } else if (!member) {
    lines.push(`匿名子任务和本任务 1 对 1 即时测试可就地或用 ${hms} native / ${hms} run（沿用 --context ${id}）执行；不要自行开关显式面板。`);
    lines.push(`仅在需要命令用法时读 ${path.join(SKILL_DIR, 'SKILL.md')}。`);
  }
  if (role === 'pm') {
    lines.push('开发期面向用户的业务、技术或行为分歧（如实现与原型/测试冲突），直接在本面板给出已核对事实、选项和推荐向用户提问（启用 $herdr-translator 时经翻译者转译），严禁向秘书发送业务确认请求或普通 prompt。');
  } else if ((role === 'grill' && !member) || role === 'prototype') {
    lines.push('需求与原型决策直接在本面板与用户对齐（启用 $herdr-translator 时经翻译者转译），严禁请秘书代问。');
  } else if (parent && !member) {
    lines.push('遇到需要用户拍板的业务或行为分歧，先向业务负责人（通常为 PM）回报，严禁联系秘书代问。');
  }
  if (parent) {
    if (replyToRole === 'secretary') {
      lines.push('阶段结果需记入台账时运行下列命令（自动静默写入 SQLite，不唤醒秘书），状态可填 completed、blocked、failed：',
        `${hms} notify --to ${parent} --task ${shellQuote(task)} --role ${shellQuote(role)} --status completed --summary '<结果>'`);
    } else {
      lines.push('执行后直回业务负责人，状态可填 completed、blocked、failed：',
        `${hms} notify --to ${parent} --task ${shellQuote(task)} --role ${shellQuote(role)} --status completed --summary '<结果>'`);
    }
  } else {
    lines.push('直接返回结果给调用方。');
  }
  return [...lines, '', body].join('\n');
}

// ---------- Herdr ----------

function requireHerdr() {
  if (!onPath('herdr')) throw new Error('找不到 herdr 命令');
}

export function herdr(args, { socket, allowFail = false, timeout } = {}) {
  const env = { ...process.env };
  if (args[0] === 'session' && args[1] === 'list') {
    delete env.HERDR_SOCKET_PATH;
    delete env.HERDR_SESSION;
  }
  if (socket) {
    env.HERDR_SOCKET_PATH = socket;
    delete env.HERDR_SESSION;
  }
  const r = spawnSync('herdr', args, { env, encoding: 'utf8', timeout });
  const ok = !r.error && r.status === 0;
  const text = (ok ? r.stdout : r.stderr || r.stdout)?.trim() ?? '';
  let reply = {};
  if (text) {
    if (args[0] === 'pane' && args[1] === 'read') reply = { raw: text };
    else {
      try { reply = JSON.parse(text); } catch { reply = { raw: text }; }
    }
  }
  if (ok) return reply;
  if (allowFail) return null;
  const reason = r.error?.message || reply?.error?.message || text || 'Herdr 未返回回执';
  const error = new Error(`herdr ${args.slice(0, 2).join(' ')}${socket ? ` (${socket})` : ''} 失败：${reason}`);
  error.code = r.error?.code ?? reply?.error?.code;
  throw error;
}

function herdrSessions() {
  const sessions = herdr(['session', 'list', '--json'], { allowFail: true })?.sessions ?? [];
  return sessions.filter(s => s.running && path.isAbsolute(s.socket_path ?? ''));
}

function inheritedSocket() {
  const socket = process.env.HERDR_SOCKET_PATH;
  if (socket) return path.resolve(socket);
  const name = process.env.HERDR_SESSION;
  return name ? herdrSessions().find(s => s.name === name)?.socket_path : undefined;
}

function selectedSocket(o, ref) {
  if (!o.herdrSession) return ref?.socket;
  const socket = herdrSessions().find(s => s.name === o.herdrSession)?.socket_path;
  if (!socket) throw new Error(`Herdr 会话 ${o.herdrSession} 未运行或不可用；用 herdr session list 核对名称`);
  if (ref?.socket && ref.socket !== socket) {
    throw new Error(`--herdr-session ${o.herdrSession} (${socket}) 与面板地址的 socket ${ref.socket} 不一致`);
  }
  return socket;
}

export function agentInfo(socket, target, timeout) {
  const res = herdr(['agent', 'get', target], { socket, allowFail: true, timeout })?.result;
  if (!res) return null;
  const a = typeof res.agent === 'object' && res.agent !== null ? res.agent : res;
  if (!a.agent_status) return null;
  if (['dsh-tui', 'dst'].includes(a.agent) && !a.agent_session?.value) {
    const id = dstPanelSession(socket, a.pane_id);
    if (id) return { ...a, agent_session: { value: id } };
  }
  return a;
}

function waitAgent(socket, target, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const a = agentInfo(socket, target);
    if (a?.agent && ['idle', 'done', 'blocked'].includes(a.agent_status)) return a;
    if (Date.now() >= deadline) return null;
    sleep(500);
  }
}

// 面板地址随派工传递，避免焦点变化或继承的旧环境变量造成错投。
function panelAddress(socket, agent, managed = false, task, pendingMember, tracking) {
  const binding = { socket, pane: agent.pane_id, terminal: agent.terminal_id,
    session: pendingMember ? undefined : agent.agent_session?.value, tool: agent.agent, managed, task, pendingMember, ...tracking };
  return saveReference('hms', binding);
}

function panelRef(target) {
  if (!target.startsWith('hms:')) return { pane: target };
  let ref;
  if (isShortReference(target)) {
    ref = loadReference(target);
  } else {
    try { ref = JSON.parse(Buffer.from(target.slice(4), 'base64url')); }
    catch { throw new Error('HMS 面板地址格式无效'); }
  }
  if (!ref?.pane || typeof ref.pane !== 'string' ||
      (ref.socket !== undefined && (typeof ref.socket !== 'string' || !path.isAbsolute(ref.socket)))) {
    throw new Error('HMS 面板地址缺少有效的面板 ID 或包含无效的 socket 路径');
  }
  return { ...ref, bound: true };
}

function panelTarget(socket, ref, { allowShell = false } = {}) {
  const { pane } = ref;
  const agent = agentInfo(socket, pane);
  const live = agent ?? (allowShell && herdr(['pane', 'get', pane], { socket, allowFail: true })?.result?.pane);
  if (!live?.pane_id) throw new Error(`面板 ${pane} 在 Herdr socket ${socket} 不可用，消息未送达`);
  const sessionId = agent && (agent.agent_status !== 'unknown' || agent.agent) ? agent.agent_session?.value ?? null : undefined;
  checkPanelBinding(socket, ref, live, sessionId);
  return live;
}

function checkPanelBinding(socket, ref, live, sessionId) {
  if (ref.bound && (live.pane_id !== ref.pane || (ref.terminal && live.terminal_id !== ref.terminal) ||
      (live.agent && ref.tool && live.agent !== ref.tool) || (sessionId !== undefined && ref.session && sessionId !== ref.session))) {
    throw new Error(`Herdr socket ${socket} 的面板 ${ref.pane} 会话身份已变更`);
  }
}

function ancestorPids(pid = process.pid, stopAtCodexServer = false) {
  const ids = new Map();
  while (pid > 1 && !ids.has(pid)) {
    try {
      if (stopAtCodexServer) {
        const [exe, ...args] = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
        if (path.basename(exe) === 'codex' && args.includes('app-server')) break;
      }
      ids.set(pid, ids.size);
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch { break; }
  }
  return ids;
}

function paneProcessInfo(socket, pane, timeout) {
  return herdr(['pane', 'process-info', '--pane', pane], { socket, allowFail: true, timeout })?.result?.process_info;
}

function claudePanelSession(socket, pane, timeout) {
  const profile = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const processes = paneProcessInfo(socket, pane, timeout)?.foreground_processes ?? [];
  const ids = new Set();
  for (const { pid } of processes) {
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      const session = JSON.parse(fs.readFileSync(path.join(profile, 'sessions', `${pid}.json`), 'utf8'));
      if (session.pid !== pid || session.kind !== 'interactive' || !SESSION_UUID_RE.test(session.sessionId ?? '')) continue;
      if (process.platform === 'linux' && session.procStart) {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        if (String(session.procStart) !== stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) continue;
      }
      ids.add(session.sessionId);
    } catch { /* 该进程未提供可核对的 Claude 会话。 */ }
  }
  if (ids.size === 1) return ids.values().next().value;
}

function codexStatusThreadIds(visible) {
  const fields = (visible ?? '').split(/\r?\n| · /).map(field => field.trim());
  return new Set(fields.filter(field => SESSION_UUID_RE.test(field)));
}

function codexTitleMatchesThread(agent, threadId) {
  const title = agent.terminal_title_stripped ?? agent.terminal_title ?? '';
  const ids = title.split(/[\s|]+/).filter(field => SESSION_UUID_RE.test(field) || CODEX_TITLE_UUID_PREFIX_RE.test(field));
  const shortened = `${threadId.slice(0, 29)}...`;
  return ids.length > 0 && ids.every(id => id === threadId || id === shortened);
}

function dstPanelSession(socket, pane) {
  try {
    const info = paneProcessInfo(socket, pane);
    if (!info?.shell_pid) return;
    const servers = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh-tui/inject/servers.json'), 'utf8'));
    const matches = servers.filter(entry => Number.isInteger(entry.pid) && typeof entry.sessionId === 'string' &&
      ancestorPids(entry.pid).has(info.shell_pid) && fs.statSync(entry.socketPath, { throwIfNoEntry: false })?.isSocket());
    if (matches.length === 1) return matches[0].sessionId;
  } catch { /* TUI 未暴露唯一会话时留空。 */ }
}

function dstHeader(sessionId, cwd) {
  const snapshot = dstSessionSnapshot(sessionId, cwd);
  const events = snapshot?.events.slice(snapshot.inheritedEventCount ?? 0);
  const config = events?.findLast(event => event.type === 'request/header')?.data?.header?.config;
  return config?.model ? { model: config.provider ? `${config.provider}/${config.model}` : config.model, effort: config.reasoningEffort } : {};
}

function agentList(socket) {
  return herdr(['agent', 'list'], { socket, allowFail: true })?.result?.agents ?? [];
}

export function findCodexPanel(threadId, { waitForReady = false } = {}) {
  if (!SESSION_UUID_RE.test(threadId ?? '')) return null;
  const deadline = Date.now() + 5_000;
  const query = (args, socket) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('核对 Codex 面板超时');
    return herdr(args, { socket, timeout: Math.min(remaining, 1_500) });
  };
  const showsThread = (socket, agent) => {
    const { raw } = query(['pane', 'read', agent.pane_id, '--source', 'visible', '--lines', '2'], socket);
    const ids = codexStatusThreadIds(raw);
    return ids.size ? ids.size === 1 && ids.has(threadId) : codexTitleMatchesThread(agent, threadId);
  };
  let match;
  for (;;) {
    const { sessions } = query(['session', 'list', '--json']);
    if (!Array.isArray(sessions)) throw new Error('Herdr 未返回会话列表，无法核对 Codex 面板');
    const running = sessions.filter(s => s.running);
    if (!running.length) return null;
    for (const { name, socket_path: socket } of running) {
      if (!path.isAbsolute(socket ?? '')) throw new Error(`Herdr 会话 ${name} 缺少可核对的 socket`);
      const agents = query(['agent', 'list'], socket).result?.agents;
      if (!Array.isArray(agents)) throw new Error(`Herdr 会话 ${name} 未返回 agent 列表`);
      for (const live of agents) {
        if (live.agent !== 'codex' || !showsThread(socket, live)) continue;
        if (match) {
          throw new Error(`Codex 线程 ${threadId} 匹配多个 Herdr 面板（${match.herdrSession}/${match.live.pane_id}、${name}/${live.pane_id}）`);
        }
        match = { socket, herdrSession: name, live, sessionId: threadId };
      }
    }
    if (match) break;
    if (!waitForReady || Date.now() + 200 >= deadline) return null;
    sleep(200);
  }
  const { live, socket } = match;
  const current = query(['agent', 'get', live.pane_id], socket).result?.agent;
  if (current?.agent !== 'codex' || !live.terminal_id || current.terminal_id !== live.terminal_id || current.pane_id !== live.pane_id ||
      !current.tab_id || current.tab_id !== live.tab_id || !current.workspace_id || current.workspace_id !== live.workspace_id) {
    throw new Error(`核对时 Herdr 面板 ${match.herdrSession}/${live.pane_id} 的终端或标签页已变更，请重试`);
  }
  if (!showsThread(socket, current)) {
    throw new Error(`核对时 Herdr 面板 ${match.herdrSession}/${live.pane_id} 显示的 Codex 线程已变更，请重试`);
  }
  return { ...match, live: current };
}

export function registerCodexSession(threadId, { source, waitForReady = false, expected } = {}) {
  // Herdr 原生 Hook 用 Unix 纳秒排序。旧 Hook 即使查找得慢，也不能盖过后来的会话切换。
  const seq = ((performance.timeOrigin + performance.now()) * 1e6).toFixed(0);
  let panel;
  try {
    panel = findCodexPanel(threadId, { waitForReady });
    if (!panel) return null;
    const { socket, live } = panel;
    if (expected && (socket !== expected.socket || live.pane_id !== expected.pane || live.terminal_id !== expected.terminal)) return null;
    if (reportedSessionId(live) === threadId) return panel;
    // 开工补登只填空值。替换旧登记时，把真正的启动原因交给 Herdr 判定。
    if (!source && live.agent_session) return panel;
    const args = ['pane', 'report-agent-session', live.pane_id, '--source', 'herdr:codex', '--agent', 'codex',
      '--agent-session-id', threadId, '--seq', seq];
    if (typeof source === 'string' && source) args.push('--session-start-source', source);
    herdr(args, { socket, timeout: 1500 });
    // Herdr 也会对被忽略的上报返回成功，必须读回终端和 ID。
    const current = agentInfo(socket, live.pane_id, 1500);
    if (!current || current.agent !== 'codex' || current.pane_id !== live.pane_id ||
        current.terminal_id !== live.terminal_id || current.tab_id !== live.tab_id || current.workspace_id !== live.workspace_id) {
      console.error(`HMS 登记后无法核对 ${panel.herdrSession}/${live.pane_id} 的原终端，未使用该地址`);
      return null;
    }
    if (reportedSessionId(current) !== threadId) {
      throw new Error(`未从 ${panel.herdrSession}/${live.pane_id} 读回该终端的会话 ID`);
    }
    panel.live = current;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`HMS 未能确认 Codex 会话 ${threadId} 的登记：${error.message}`);
  }
  return panel;
}

function callerDistance(socket, pane, ancestors) {
  const info = paneProcessInfo(socket, pane);
  if (!info) return Infinity;
  const pids = [info.shell_pid, info.foreground_process_group_id, ...(info.foreground_processes ?? []).map(p => p.pid)];
  return Math.min(...pids.map(pid => ancestors.get(pid) ?? Infinity));
}

function verifyCaller(o, ref, selected, { socket, live, sessionId, herdrSession }) {
  if (selected && selected !== socket) {
    throw new Error(`指定的 Herdr socket ${selected} 与发起者的 socket ${socket}（面板 ${live.pane_id}）不一致`);
  }
  if (sessionId) {
    if (ref && ref.pane !== live.pane_id && ref.pane !== live.name) {
      throw new Error(`--parent ${ref.pane} 与发起面板 ${live.pane_id} 不一致（Herdr 会话 ${herdrSession}，socket ${socket}）`);
    }
    if (ref) checkPanelBinding(socket, ref, live, sessionId);
    verifyCallerSession(o, socket, live, sessionId);
    // 回报地址只使用 Herdr 能核对的字段。当前线程 ID 单独由 Codex 提供。
    const parent = live.agent_session?.value === sessionId ? live : { ...live, agent_session: undefined };
    return { socket, live: parent, sessionId, herdrSession };
  }
  const parent = ref ? panelTarget(socket, ref) : agentInfo(socket, live.pane_id) ?? live;
  if (parent.pane_id !== live.pane_id) {
    throw new Error(`--parent ${parent.pane_id} 与发起面板 ${live.pane_id} 不一致（Herdr socket ${socket}）`);
  }
  verifyCallerSession(o, socket, parent);
  return { socket, live: parent };
}

function verifyCallerSession(o, socket, pane, actual = pane.agent_session?.value) {
  const native = pane.agent === 'codex' ? process.env.CODEX_THREAD_ID
    : ['claude', 'claude-code'].includes(pane.agent) ? process.env.CLAUDE_SESSION_ID : undefined;
  const expected = o.sessionId ?? native;
  if (expected && actual && expected !== actual) {
    throw new Error(`发起会话 ID ${expected} 与面板 ${pane.pane_id} 的原生会话 ID ${actual} 不一致（Herdr socket ${socket}）`);
  }
}

function callerPanel(o, { checkCodex = false } = {}) {
  if (!onPath('herdr')) return null;
  const ref = o.parent ? panelRef(o.parent) : undefined;
  const selected = selectedSocket(o, ref);
  const inherited = inheritedSocket();
  const threadId = process.env.CODEX_THREAD_ID;
  const codex = SESSION_UUID_RE.test(threadId ?? '');
  const ancestors = ancestorPids(process.pid, true);
  if (inherited && process.env.HERDR_PANE_ID) {
    const live = herdr(['pane', 'current', '--current'], { socket: inherited, allowFail: true })?.result?.pane;
    if (live && Number.isFinite(callerDistance(inherited, live.pane_id, ancestors))) {
      return verifyCaller(o, ref, selected, { socket: inherited, live });
    }
  }

  // 共享 app-server 可能继承其他客户端的面板环境，进程归属在 app-server 处截断。
  const sockets = new Set([inherited, selected, ...herdrSessions().map(s => s.socket_path)].filter(Boolean));
  const matches = [...sockets].flatMap(socket => agentList(socket).map(live =>
    ({ socket, live, distance: callerDistance(socket, live.pane_id, ancestors) })))
    .filter(m => Number.isFinite(m.distance)).sort((a, b) => a.distance - b.distance);
  if (matches.length && matches[0].distance !== matches[1]?.distance) {
    return verifyCaller(o, ref, selected, matches[0]);
  }
  if (codex && checkCodex) {
    const panel = findCodexPanel(threadId);
    if (panel) return verifyCaller(o, ref, selected, panel);
    if (!(ref?.managed === true && ref.socket && ref.terminal)) return null;
  }
  if (!selected || (!ref && !o.sessionId)) return null;

  const sessionId = o.sessionId ?? process.env.CODEX_THREAD_ID ?? process.env.CLAUDE_SESSION_ID;
  const nativeMatches = sessionId ? agentList(selected).filter(a => a.agent_session?.value === sessionId) : [];
  if (ref) {
    const live = panelTarget(selected, ref);
    verifyCallerSession(o, selected, live);
    if (nativeMatches.length && !nativeMatches.some(a => a.pane_id === live.pane_id)) {
      throw new Error(`--parent ${live.pane_id} 与发起会话 ID ${sessionId} 不一致（Herdr socket ${selected}，面板 ${nativeMatches.map(a => a.pane_id).join('、')}）`);
    }
    return { socket: selected, live };
  }
  if (nativeMatches.length === 1) return { socket: selected, live: nativeMatches[0] };
  if (nativeMatches.length > 1) {
    throw new Error(`发起会话 ID ${sessionId} 在 Herdr socket ${selected} 匹配多个面板，请用 --parent 指定面板`);
  }
  return null;
}

export function senderPanel(o) {
  const caller = callerPanel(o, { checkCodex: true });
  if (caller) {
    const { socket, live } = caller;
    if (!live.agent || !live.tab_id || !live.workspace_id || !live.terminal_id) {
      throw new Error(`Herdr socket ${socket} 的面板 ${live.pane_id} 缺少发起 agent、终端或标签页坐标`);
    }
    return caller;
  }
  if (SESSION_UUID_RE.test(process.env.CODEX_THREAD_ID ?? '')) {
    throw new Error('无法确认发起面板：Herdr 的终端标题和状态栏均未匹配当前 Codex 线程。请在当前 Codex 输入 /title thread-id activity thread-name project-name，再重试 hms where');
  }
  const inherited = process.env.HERDR_SOCKET_PATH ?? process.env.HERDR_SESSION;
  throw new Error(`无法确认发起面板${inherited ? `（进程继承 ${inherited}，面板 ${process.env.HERDR_PANE_ID ?? '未知'}）` : ''}。请用 --herdr-session <名称> --parent <面板 ID>，或传入带 socket 的 --parent 地址`);
}

function targetSocket(o, ref) {
  const socket = selectedSocket(o, ref) ?? callerPanel(o)?.socket;
  if (socket) return socket;
  throw new Error(`无法确认面板 ${ref.pane} 所属的 Herdr 会话，请使用派工返回的地址或指定 --herdr-session <名称>`);
}

function currentHost(o, tools) {
  const caller = callerPanel(o);
  const pane = caller?.live;
  const inferred = process.env.CLAUDE_SESSION_ID ? 'claude-code' : process.env.CODEX_THREAD_ID ? 'codex' : undefined;
  const raw = pane?.agent || o.host || inferred;
  const tool = toolId(tools ?? {}, raw) ?? raw;
  const nativeId = tool === 'codex' ? process.env.CODEX_THREAD_ID : ['claude', 'claude-code'].includes(tool) ? process.env.CLAUDE_SESSION_ID : undefined;
  const meta = agentMetadata(pane);
  return { tool, observedTool: pane?.agent, sessionId: meta.sessionId || o.sessionId || nativeId || (caller && panelSessionId(caller.socket, pane)),
    model: meta.model || o.hostModel, effort: meta.effort || o.hostEffort };
}

// ---------- 台账 ----------

const splitRow = line => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map(s => s.trim());
const makeRow = cells => `| ${cells.map(cell).join(' | ')} |`;

function readRecord(file) {
  let lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
  if (lines[0] === INDEX_TITLE) lines = lines.slice(lines.findIndex(l => l.startsWith('| 会话 ID |')));
  const header = splitRow(lines[0] ?? '');
  const separator = splitRow(lines[1] ?? '');
  const width = header.length;
  if (width < 4 || width > RECORD_COLUMNS.length || header.some((v, i) => v !== RECORD_COLUMNS[i]) ||
      separator.length !== width || !separator.every(v => /^:?-{3,}:?$/.test(v)) ||
      lines.slice(2).some(l => !l.trimStart().startsWith('|') || splitRow(l).length !== width)) {
    throw new Error('会话记录格式错误，应为 HMS 的会话表格');
  }
  return lines.slice(2).map(l => splitRow(l).map(v => v.replaceAll('\\|', '|'))).filter(([id]) => validSessionId(id));
}

const validSessionId = id => typeof id === 'string' && id.trim() !== '' && id.trim() !== '未取得';

function recordPath(snap, file = snap.record) {
  if (snap.mode !== 'complex') return null;
  if (!file) throw new Error('缺少团队成员表，请使用 hms init --mode complex 返回的 context');
  const abs = path.resolve(file);
  const dir = path.dirname(abs);
  const inRecordDir = dir === path.join(snap.project, RECORD_DIR) || dir === path.join(snap.project, LEGACY_RECORD_DIR);
  if (!inRecordDir || !/^\d{8}-\d{6}-.+\.md$/.test(path.basename(abs))) {
    throw new Error(`会话表必须是 <项目>/${RECORD_DIR}/<时间戳>-<recap标题>.md，已有会话也可使用原路径`);
  }
  return abs;
}

function recordProject(file) {
  const dir = path.dirname(path.resolve(file));
  return path.resolve(dir, path.basename(dir) === path.basename(RECORD_DIR) ? '../../..' : '../..');
}

function standaloneRecord(file) {
  return recordPath({ mode: 'complex', project: recordProject(file) }, file);
}

function memberData(role, tool, meta) {
  if (!validSessionId(meta.sessionId)) return;
  const identity = Object.hasOwn(ROLE_USE, role) ? `${role}（${ROLE_USE[role]}）` : role || '未核实';
  return { sessionId: meta.sessionId.trim(), role, tool: meta.observedTool || tool || '未核实',
    model: isSet(meta.model) ? meta.model : '未核实', effort: isSet(meta.effort) ? meta.effort : '未核实', identity };
}

const memberCells = m => [m.sessionId, m.tool, m.model, m.effort, m.identity];
const nativeTool = tool => tool === 'claude' ? 'claude-code' : tool;

function resumeArgv(tool, id, { model, effort } = {}) {
  // A session ID supplied to a CLI must be a single positional value.
  if (!validSessionId(id) || /^-|[\s\u0000]/.test(id)) return;
  const flags = isSet(model) ? ['--model', model] : [];
  if (tool === 'codex') {
    if (isSet(effort)) flags.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
    return ['codex', 'resume', ...flags, id];
  }
  if (nativeTool(tool) === 'claude-code') {
    if (isSet(effort)) flags.push('--effort', effort);
    return ['claude', '--resume', id, ...flags];
  }
}

function syncIndex(project, id) {
  const tableHeader = fs.readFileSync(path.join(SKILL_DIR, 'templates/session-log.md'), 'utf8').trimEnd();
  const render = () => {
    const round = store.getRound(project, id);
    const members = store.roundMembers(project, id);
    const header = [INDEX_TITLE, '', `轮次 \`${id}\``, ''];
    const rows = members.map(m => {
      const mode = RECORD_EXECUTION[m.carrier] ?? m.executionMode ?? (m.role === 'secretary' ? '显式' : '未核实');
      return makeRow([...memberCells(m), mode]);
    });
    return { file: round.record, text: [...header, tableHeader, ...rows, ''].join('\n') };
  };
  for (;;) {
    const { file, text } = render();
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const draft = path.join(path.dirname(file), `.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(draft, text, { flag: 'wx', flush: true });
      fs.renameSync(draft, file);
    } finally {
      fs.rmSync(draft, { force: true });
    }
    // A concurrent registration may have committed while the index was written.
    if (render().text === text) return;
  }
}

function teamRound(record, snap, mode = 'import', context) {
  const project = snap?.project ?? recordProject(record);
  const id = store.roundKey(project, record);
  const previous = store.getRound(project, id);
  if (mode === 'import' && previous && (previous.context || !snap)) return { ...previous, project };
  const members = mode !== 'create' && !previous ? readRecord(record).map(([sessionId, tool, model, effort, identity, execution]) => {
    const role = /^([a-z][a-z0-9_-]*)(?:（|$)/.exec(identity ?? '')?.[1]
      ?? (sessionId === snap?.host.sessionId ? 'secretary' : undefined);
    const executionMode = ['显式', '匿名'].includes(execution) ? execution : undefined;
    return { ...memberData(role, tool, { sessionId, model, effort }), ...(identity && { identity }), executionMode };
  }) : [];
  const host = snap && memberData('secretary', snap.host.tool, snap.host);
  if (host) members.unshift(host);
  const secretary = (host ?? members.find(m => m.role === 'secretary'));
  const { roles, ...wire } = snap ?? {};
  store.putRound(project, { id, record, context, snapshot: snap && wire,
    secretary: secretary && { tool: secretary.tool, sessionId: secretary.sessionId } }, members, mode);
  return { ...store.getRound(project, id), project };
}

function loadTeam(snap, record, context) {
  if (!record) return;
  const known = store.getRound(snap.project, store.roundKey(snap.project, record));
  if (known?.context) return { ...known, project: snap.project };
  return teamRound(record, snap, 'import', context?.startsWith('ctx:') ? context : saveContext(snap));
}

function refreshIndex(team) {
  try { syncIndex(team.project, team.id); }
  catch (e) { process.stderr.write(`会话已入库，索引更新失败：${e.message}。可用 hms ls --round ${team.id} 重建。\n`); }
}

function saveMember(team, member, run, changes = {}) {
  if (run) store.updateRun(team.project, run, changes, member);
  else if (member) store.addMember(team.project, team.id, member);
  if (member) refreshIndex(team);
  return Boolean(member);
}

function reportedSessionId(agent) {
  const session = agent?.agent_session;
  if (!session?.kind || session.kind === 'id') return session?.value;
}

function agentMetadata(a, sessionId = reportedSessionId(a)) {
  const header = ['dst', 'dsh-tui'].includes(a?.agent) ? dstHeader(sessionId, a.foreground_cwd || a.cwd) : {};
  return { observedTool: a?.agent, sessionId, model: header.model || a?.agent_model?.value, effort: header.effort || a?.agent_effort?.value };
}

export function panelSessionId(socket, agent, timeout) {
  if (agent.agent === 'codex') {
    const visible = herdr(['pane', 'read', agent.pane_id, '--source', 'visible', '--lines', '2'], { socket, allowFail: true, timeout })?.raw;
    const ids = codexStatusThreadIds(visible);
    if (ids.size === 1) return ids.values().next().value;
  }
  const id = reportedSessionId(agent);
  if (validSessionId(id)) return id;
  if (['claude', 'claude-code'].includes(agent.agent)) return claudePanelSession(socket, agent.pane_id, timeout);
}

function afterFirstPrompt(socket, initial, waitForId) {
  const agy = ['agy', 'gemini', 'antigravity_cli'].includes(initial.agent);
  const ref = { bound: true, socket, pane: initial.pane_id, terminal: initial.terminal_id, tool: initial.agent };
  const deadline = Date.now() + (waitForId || agy ? 5000 : 0);
  for (;;) {
    let agent = agentInfo(socket, initial.pane_id);
    if (agent?.agent) {
      checkPanelBinding(socket, ref, agent);
      const sessionId = panelSessionId(socket, agent);
      // agy 可在空面板上保留前一会话 ID，收到第一条任务才分配新 ID。
      if (sessionId && (!agy || sessionId !== reportedSessionId(initial))) {
        if (agent.agent === 'codex' && !agent.agent_session) {
          agent = registerCodexSession(sessionId, { expected: ref })?.live ?? agent;
        }
        return { agent, sessionId };
      }
    }
    if (Date.now() >= deadline) return { agent: { ...(agent ?? initial), agent_session: undefined }, sessionId: null };
    sleep(Math.min(250, deadline - Date.now()));
  }
}

function memberRecorded(team, sessionId, tool) {
  return validSessionId(sessionId) && store.roundMembers(team.project, team.id)
    .some(m => m.sessionId === sessionId && nativeTool(m.tool) === nativeTool(tool));
}

function promptHerdr(socket, target, text, { waitMs, timeout, targetDisplay = target.pane_id } = {}) {
  const pane = target.pane_id;
  if (['agy', 'antigravity_cli'].includes(target.agent)) {
    const footer = herdr(['pane', 'read', pane, '--source', 'detection', '--lines', '10'],
      { socket, allowFail: true, timeout: 1000 })?.raw;
    // agy's /usage and /context viewers can look idle to Herdr and wrap their controls in narrow panes.
    if (/^\s*↑\/↓\s+Scroll\b[\s\S]*\bpgup\/pgdown\b[\s\S]*\besc Close\b/im.test(footer ?? '')) {
      const error = new Error(`${targetDisplay} 正在显示 agy 查询窗口。请在该面板按 Esc 关闭窗口后重新发送`);
      error.code = 'agy_view_open';
      throw error;
    }
  }
  const args = ['agent', 'prompt', pane, text];
  if (waitMs !== undefined) {
    args.push('--wait', '--until', 'working', '--until', 'blocked', '--until', 'idle', '--until', 'done', '--timeout', String(waitMs));
  }
  return herdr(args, { socket, timeout });
}

function submitStartupPrompt(socket, agent, prompt, confirmStart) {
  if (agent.agent_status === 'blocked') return false;
  if (confirmStart && !['idle', 'done'].includes(agent.agent_status)) throw new Error('面板尚未空闲，无法核对首条任务是否开始');
  try {
    promptHerdr(socket, agent, prompt, confirmStart ? { waitMs: 8000, timeout: 10000 } : {});
    return true;
  } catch (err) {
    if (err.code === 'agent_blocked') return false;
    if (confirmStart && ['agent_prompt_stalled', 'timeout', 'ETIMEDOUT'].includes(err.code)) {
      throw new Error(`无法确认首条任务已开始，请先检查面板中的任务或草稿再决定是否重发（${err.message}）`);
    }
    throw err;
  }
}

export function observePanelPrompt(socket, target, attempt, waitMs = 0) {
  const { pane_id: pane, terminal_id: terminal, workspace_id: workspace, tab_id: tab, agent: tool } = target;
  const profile = promptHistoryProfile(tool, paneProcessInfo(socket, pane, 1000)?.foreground_processes);
  if (!profile) return;
  const readInput = promptInputReader(profile, attempt, target.foreground_cwd || target.cwd);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const current = agentInfo(socket, pane, 1000);
    if (current && (current.terminal_id !== terminal || current.agent !== tool ||
        current.workspace_id !== workspace || current.tab_id !== tab)) return;
    const id = current && panelSessionId(socket, current, 1000);
    if (id && attempt.sessionId && id !== attempt.sessionId) return;
    const evidence = id && readInput(id);
    if (evidence) return { targetSessionId: id, evidence };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    sleep(Math.min(200, remaining));
  }
}

function tagPrompt(body, attempt) {
  return `${body}\n\n[HMS_DELIVERY ${attempt.id}]`;
}

// Persist the attempt before writing to the PTY so a timeout can be reconciled without a second submission.
export function deliverPanelPrompt(socket, target, body, {
  scope, format, translation, expectedSession, alreadyAccepted, onAccepted, submitTimeout = 1500, targetDisplay = target.pane_id,
} = {}) {
  const { pane_id: pane, terminal_id: terminal, workspace_id: workspace, tab_id: tab, agent: tool } = target;
  const sessionId = panelSessionId(socket, target, 1000);
  if (expectedSession && sessionId !== expectedSession) throw new Error(`面板 ${targetDisplay} 的目标会话已变更或无法核对`);
  if (!terminal || !workspace || !tab || !tool) throw new Error(`面板 ${targetDisplay} 缺少投递所需的会话坐标`);
  const key = crypto.createHash('sha256').update(JSON.stringify([pane, terminal, tool, scope, body])).digest('hex');
  let text;
  const { result } = updateTabState(socket, workspace, tab, state => {
    if (alreadyAccepted?.()) return null;
    const pending = state.pendingDeliveries[key];
    if (pending) return { attempt: pending, reused: true };
    if (target.agent_status === 'blocked') {
      const error = new Error(`面板 ${targetDisplay} 正在等待交互（blocked）`);
      error.code = 'agent_blocked';
      throw error;
    }
    const entry = { id: crypto.randomUUID(), pane, terminal, tool, sessionId: sessionId ?? null,
      startedAt: Date.now(), submitted: null, tagged: Boolean(format) };
    if (translation) entry.translation = {
      ...translation, num: state.nextSenderNum++, lastSentAt: new Date(entry.startedAt).toISOString(),
    };
    text = format ? format(body, entry) : body;
    entry.fingerprint = promptFingerprint(text);
    state.pendingDeliveries[key] = entry;
    return { attempt: entry, reused: false };
  });
  if (!result) return { delivered: true, deliveryStatus: 'accepted', reused: true };
  const { attempt, reused } = result;
  const changeAttempt = mutate => updateTabState(socket, workspace, tab, state => {
    if (state.pendingDeliveries[key]?.id === attempt.id) mutate(state, state.pendingDeliveries[key]);
  });
  if (!reused) {
    const wait = ['idle', 'done'].includes(target.agent_status);
    try {
      const result = promptHerdr(socket, target, text, {
        targetDisplay, waitMs: wait ? submitTimeout : undefined, timeout: wait ? submitTimeout + 500 : 5000,
      });
      if (result?.result?.type === 'agent_prompted') attempt.submitted = true;
    } catch (err) {
      if (['agy_view_open', 'agent_blocked', 'agent_not_found', 'pane_not_found', 'invalid_params', 'ENOENT', 'E2BIG'].includes(err.code)) {
        changeAttempt(state => { delete state.pendingDeliveries[key]; });
        throw err;
      }
      attempt.submitError = err.code ?? 'herdr_error';
    }
    changeAttempt((_, pending) => { pending.submitted = attempt.submitted; pending.submitError = attempt.submitError; });
  }
  const receipt = {
    deliveryId: attempt.id, submitted: attempt.submitted, delivered: false, deliveryStatus: 'unconfirmed',
    ...(attempt.translation ? { messageNum: attempt.translation.num } : {}),
    ...(attempt.submitError ? { submitError: attempt.submitError } : {}),
    ...(reused ? { reused: true } : {}),
  };
  const acceptance = attempt.acceptance ?? observePanelPrompt(socket, target, attempt, reused ? 0 : 3000);
  if (acceptance) {
    changeAttempt(state => {
      onAccepted?.(state, attempt);
      delete state.pendingDeliveries[key];
    });
    return { ...receipt, ...acceptance, delivered: true, deliveryStatus: 'accepted' };
  }
  const submitted = receipt.submitted ? 'Herdr 已提交，' : '';
  return { ...receipt, note: `${submitted}目标消息尚未确认。使用相同命令可核对原投递。` };
}

export function executionMetadata(stdout = '', stderr = '', tool) {
  const meta = {};
  if (tool && !['codex', 'claude-code', 'gemini', 'dsh'].includes(tool)) return meta;
  let events;
  try { events = [JSON.parse(stdout)]; }
  catch { events = stdout.split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } }); }
  for (const e of events) {
    if (tool === 'gemini') {
      const agy = e?.type === 'result' ? e.result : e;
      if ((!e?.type || ['init', 'result'].includes(e.type)) && typeof agy?.conversation_id === 'string' && agy.conversation_id) meta.sessionId = agy.conversation_id;
      continue;
    }
    if ((tool === 'dsh' || !tool) && e?.type === 'result' && e.schemaVersion === 1 && e.ok === true && typeof e.sessionId === 'string') meta.sessionId = e.sessionId;
    if ((!tool || tool === 'claude-code') && e?.type === 'system' && e.subtype === 'init') {
      meta.sessionId = e.session_id ?? meta.sessionId;
      meta.model = e.model ?? meta.model;
    }
    if ((!tool || tool === 'claude-code') && e?.type === 'result') {
      meta.sessionId = e.session_id ?? meta.sessionId;
      if (e.is_error === true) meta.failed = true;
      const models = Object.keys(e.modelUsage ?? {});
      if (models.length) meta.model = models.join(', ');
    }
    if (tool && tool !== 'codex') continue;
    if (e?.type === 'thread.started') meta.sessionId = e.thread_id;
    if (e?.type === 'turn.failed') meta.failed = true;
    if (e?.type === 'session_meta') meta.sessionId = e.payload?.id ?? meta.sessionId;
    if (e?.type === 'turn_context') {
      meta.model = e.payload?.model ?? meta.model;
      meta.effort = e.payload?.effort ?? e.payload?.reasoning_effort ?? meta.effort;
    }
  }
  // Codex 非 JSON 模式的启动头；不从模型生成的正文猜测自身身份。
  for (const [key, label] of tool && tool !== 'codex' ? [] : [['sessionId', 'session id'], ['model', 'model'], ['effort', 'reasoning effort']]) {
    const m = new RegExp(`^${label}:\\s*(\\S+)\\s*$`, 'm').exec(stderr);
    if (m && !meta[key]) meta[key] = m[1];
  }
  return meta;
}

// ---------- 命令 ----------

function cmdResolve(o) {
  const { snap, changed } = snapshotFrom(o, projectRoot(o));
  const problems = developmentProblems(snap);
  const selected = changed ?? (snap.scoped ? ['secretary', ...snap.required, ...overriddenRoles(o.set)] : undefined);
  out(o.json ? snap : `${snapshotTable(snap, selected)}\n\n模式：${snap.mode}　配置来源：${snap.configSource ?? '本轮配置'}`);
  if (problems.length) {
    process.stderr.write(problems.join('\n') + '\n');
    process.exitCode = 2;
  }
}

function cmdArgv(o) {
  const role = o._[1];
  need({ role }, 'role');
  const { snap } = snapshotFrom(o, projectRoot(o));
  const launch = launchSnapshot(snap, role, o);
  const mode = o.headless ? 'headless' : 'interactive';
  const r = roleOf(launch, role, o.headless ? 'background' : 'herdr', o.fresh, o.candidate);
  const { argv, command, patch } = prepareArgv(launch, r, mode, o.headless ? '<派工正文>' : undefined);
  out({ role, tool: r.tool, model: r.model, effort: r.effort, ...grillBinding(r), argv, shell: command, patch });
}

function singletonRole(mode, role) {
  return role === 'pm' || role === 'translator' || (mode === 'simple' && role === 'frontend');
}

function findProjectDbDir(startDir) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(store.stateFile(dir))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findLiveManualTranslator(socket, workspace, tab) {
  const reg = readTabState(socket, workspace, tab).translator;
  if (!reg || reg.source !== 'manual') return null;
  return agentList(socket).find(p =>
    p.workspace_id === workspace && p.tab_id === tab &&
    p.pane_id === reg.pane && (!reg.terminal || p.terminal_id === reg.terminal)) ?? null;
}

function detectManualTabTranslator(o = {}) {
  try {
    if (!onPath('herdr')) return null;
    const caller = callerPanel(o, { checkCodex: true });
    if (!caller?.live?.workspace_id || !caller.live.tab_id) return null;
    const live = findLiveManualTranslator(caller.socket, caller.live.workspace_id, caller.live.tab_id);
    if (!live) return null;
    return {
      pane: live.pane_id, terminal: live.terminal_id, tool: live.agent,
      sessionId: panelSessionId(caller.socket, live) ?? null, source: 'manual',
      socket: caller.socket, workspace: live.workspace_id, tab: live.tab_id,
    };
  } catch {
    return null;
  }
}

export function inspectTab(o = {}) {
  requireHerdr();
  const { socket, live: self, sessionId: selfSessionId,
    herdrSession = herdrSessions().find(s => s.socket_path === socket)?.name ?? null } = senderPanel(o);
  const tabPanes = agentList(socket).filter(p => p.workspace_id === self.workspace_id && p.tab_id === self.tab_id);
  if (!tabPanes.some(p => p.pane_id === self.pane_id && p.terminal_id === self.terminal_id)) tabPanes.unshift(self);

  const dbDirs = new Set();
  let filterRound = o.round;
  if (o.context) {
    const { snap } = snapshotFrom({ context: o.context, set: [] }, projectRoot(o));
    dbDirs.add(snap.project);
    if (!filterRound && snap.record) filterRound = store.roundKey(snap.project, snap.record);
  }
  if (o.project) dbDirs.add(path.resolve(o.project));
  const cwdDb = findProjectDbDir(process.cwd());
  if (cwdDb) dbDirs.add(cwdDb);
  for (const p of tabPanes) {
    const paneDb = findProjectDbDir(p.foreground_cwd || p.cwd);
    if (paneDb) dbDirs.add(paneDb);
  }

  const allRuns = [];
  const allMembers = [];
  const allSecretaries = [];
  const explicitProject = o.project ? path.resolve(o.project) : null;
  for (const dir of dbDirs) {
    const roundOpt = filterRound && (!explicitProject || dir === explicitProject || o.context) ? { round: filterRound } : {};
    const data = store.tabIdentities(dir, roundOpt);
    allRuns.push(...data.runs);
    allMembers.push(...data.members);
    allSecretaries.push(...data.secretaries);
  }

  const tabState = readTabState(socket, self.workspace_id, self.tab_id);
  const reg = tabState.translator;
  const liveSenders = findLiveSenders(tabState, tabPanes);
  const latestSenderByTerminal = new Map(liveSenders.map(s => [s.terminal, s]));

  const panes = tabPanes.map(p => {
    const isSelf = p.pane_id === self.pane_id && p.terminal_id === self.terminal_id;
    const sid = (isSelf && selfSessionId) ? selfSessionId : (panelSessionId(socket, p) ?? null);
    let identity = null;
    if (reg?.source === 'manual' && reg.pane === p.pane_id && (!reg.terminal || reg.terminal === p.terminal_id)) {
      identity = { role: 'translator', source: 'manual', round: null, run: null, task: null };
    }
    if (!identity) {
      const byPanel = allRuns.find(r => r.panel?.socket === socket && r.panel?.pane === p.pane_id &&
        r.panel?.terminal === p.terminal_id && !r.panel?.closed);
      const run = byPanel ?? (sid && allRuns.find(r => nativeTool(r.actualTool || r.tool) === nativeTool(p.agent) && r.sessionId === sid));
      if (run) identity = { role: run.role, source: 'hms', round: run.round, run: run.run, task: run.task,
        ...(run.candidate && { candidate: run.candidate, review: Boolean(run.review) }) };
    }
    if (!identity && sid) {
      const byMember = allMembers.find(m => nativeTool(m.tool) === nativeTool(p.agent) && m.sessionId === sid && m.role);
      if (byMember) identity = { role: byMember.role, source: 'hms', round: byMember.round, run: null, task: null };
    }
    if (!identity && sid) {
      const bySec = allSecretaries.find(s => nativeTool(s.tool) === nativeTool(p.agent) && s.sessionId === sid);
      if (bySec) identity = { role: 'secretary', source: 'hms', round: bySec.round, run: null, task: null };
    }
    if (!identity && reg && reg.pane === p.pane_id && (!reg.terminal || reg.terminal === p.terminal_id)) {
      identity = { role: 'translator', source: reg.source || 'manual', round: reg.round ?? null, run: reg.run ?? null, task: null };
    }
    if (!identity && p.name) {
      const m = SINGLETON_NAME_RE.exec(p.name);
      if (m) identity = { role: m[1], source: 'hms', round: null, run: null, task: null };
    }
    identity ??= { role: null, source: 'unregistered', round: null, run: null, task: null };
    const sender = latestSenderByTerminal.get(p.terminal_id);
    const cwd = p.foreground_cwd || p.cwd || null;
    const label = identity.role || p.name || (cwd ? path.basename(cwd) : null) || p.agent;
    const displayRole = identity.candidate ? `${identity.review ? '从' : '主'} grill/${identity.candidate}` : identity.role;
    return {
      pane: p.pane_id, display: paneDisplay(p.pane_id, displayRole), terminal: p.terminal_id, self: isSelf,
      role: identity.role, roleLabel: identity.role ? (ROLE_USE[identity.role] ?? identity.role) : null,
      label, source: identity.source, round: identity.round, run: identity.run, task: identity.task,
      ...(identity.candidate && { candidate: identity.candidate, review: identity.review }),
      tool: p.agent, status: p.agent_status ?? 'unknown', sessionId: sid, name: p.name ?? null,
      senderNum: sender?.num ?? null, senderStatus: sender?.status ?? null, cwd,
    };
  });

  const translators = panes.filter(p => p.role === 'translator');
  const regLive = reg && translators.find(p => p.pane === reg.pane && (!reg.terminal || p.terminal === reg.terminal));
  const translator = regLive ?? (translators.length === 1 ? translators[0] : null);
  const translatorConflict = !translator && translators.length > 1;
  const paneByTerminal = new Map(panes.map(p => [p.terminal, p]));
  const senders = liveSenders.map(s => {
    const live = paneByTerminal.get(s.terminal);
    return {
      ...s,
      role: live?.role ?? s.role ?? null,
      label: s.label || live?.label || s.role || live?.tool || s.tool,
      tool: live?.tool ?? s.tool,
      agentStatus: live?.status ?? 'unknown',
    };
  });

  return {
    herdrSession, herdrSocket: socket, workspace: self.workspace_id, tab: self.tab_id,
    self: self.pane_id, selfTerminal: self.terminal_id,
    translator, translators, translatorConflict, panes, senders,
  };
}

function cmdTab(o) {
  out(inspectTab(o));
}

function singletonName(roundId, role, config) {
  const key = JSON.stringify([roundId, role, config.tool, config.model, config.effort]);
  return `hms-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}-${role}`;
}

function panelDirectory(socket, agent) {
  const info = paneProcessInfo(socket, agent.pane_id);
  if (info?.foreground_cwd) return info.foreground_cwd;
  for (const process of info?.foreground_processes ?? []) {
    if (process.pid !== info.foreground_process_group_id) continue;
    if (process.cwd) return process.cwd;
    try { return fs.readlinkSync(`/proc/${process.pid}/cwd`); } catch { /* Herdr 元数据仍可提供目录。 */ }
  }
  return agent.foreground_cwd || agent.cwd;
}

function cmdWhere(o) {
  requireHerdr();
  const { socket, live, sessionId, herdrSession = herdrSessions().find(s => s.socket_path === socket)?.name ?? null } = senderPanel(o);
  out({ herdrSession, herdrSocket: socket, workspace: live.workspace_id, tab: live.tab_id, pane: live.pane_id,
    terminalId: live.terminal_id, sessionId: sessionId ?? live.agent_session?.value ?? null, address: panelAddress(socket, live) });
}

function panelData(socket, agent, sessionId) {
  const session = reportedSessionId(agent) === sessionId ? sessionId : undefined;
  return { socket, pane: agent.pane_id, terminal: agent.terminal_id, tool: agent.agent, sessionId, session, name: agent.name };
}

function lockPanelCommands(lock) {
  if (process.env.HMS_SINGLETON_LOCK === lock || !onPath('flock')) return false;
  const child = spawnSync('flock', ['--exclusive', lock, process.execPath, HMS, ...process.argv.slice(2)], {
    stdio: 'inherit', env: { ...process.env, HMS_SINGLETON_LOCK: lock },
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
  return true;
}

function launchPanel(socket, parent, { cwd, name, direction = 'right', startTimeout, command, tool, tracking, placed }) {
  const split = ['pane', 'split', '--pane', parent.pane_id, '--direction', direction, '--cwd', cwd, '--no-focus'];
  const created = herdr(split, { socket }).result?.pane;
  const pane = created?.pane_id;
  if (!pane) throw new Error('Herdr 没有返回新面板 ID');
  let agent;
  try {
    if (created.workspace_id !== parent.workspace_id || created.tab_id !== parent.tab_id) {
      throw new Error(`分屏返回的标签页 ${created.tab_id} 与发起标签页 ${parent.tab_id} 不一致（Herdr socket ${socket}）`);
    }
    placed?.(created);
    const launch = tool === 'dsh' ? shellJoin(['env', 'HERDR_ENV=1', 'HERDR_BIN_PATH=herdr', 'HERDR_PANE_ID=' + pane]) + ' ' + command : command;
    herdr(['pane', 'run', pane, launch], { socket });
    agent = waitAgent(socket, pane, startTimeout);
    if (!agent) throw new Error('Herdr 尚未确认 agent 已就绪');
    checkPanelBinding(socket, { bound: true, pane, terminal: created.terminal_id }, agent);
    herdr(['agent', 'rename', pane, name], { socket });
    return agent;
  } catch (err) {
    throw new Error(`${err.message}。已创建面板 ${pane}，派工未送达；管理地址 ${panelAddress(socket, agent ?? created, true, undefined, undefined, tracking)}`);
  }
}

function isSecretaryIdentity(team, tool, sessionId) {
  if (!team?.secretary) return false;
  const expected = sessionKey(team.secretary.tool, team.secretary.sessionId);
  const actual = sessionKey(tool, sessionId);
  return Boolean(expected && actual && expected === actual);
}

function detectActualCaller() {
  if (!onPath('herdr')) return null;
  const inherited = inheritedSocket();
  const threadId = process.env.CODEX_THREAD_ID;
  const codex = SESSION_UUID_RE.test(threadId ?? '');
  const ancestors = ancestorPids(process.pid, true);
  if (inherited && process.env.HERDR_PANE_ID) {
    const live = herdr(['pane', 'current', '--current'], { socket: inherited, allowFail: true })?.result?.pane;
    if (live && Number.isFinite(callerDistance(inherited, live.pane_id, ancestors))) {
      const current = agentInfo(inherited, live.pane_id) ?? live;
      return { socket: inherited, live: current, sessionId: panelSessionId(inherited, current) };
    }
  }
  const sockets = new Set([inherited, ...herdrSessions().map(s => s.socket_path)].filter(Boolean));
  const matches = [...sockets].flatMap(socket => agentList(socket).map(live =>
    ({ socket, live, distance: callerDistance(socket, live.pane_id, ancestors) })))
    .filter(m => Number.isFinite(m.distance)).sort((a, b) => a.distance - b.distance);
  if (matches.length && matches[0].distance !== matches[1]?.distance) {
    const { socket, live } = matches[0];
    return { socket, live, sessionId: panelSessionId(socket, live) };
  }
  if (codex) {
    try {
      const panel = findCodexPanel(threadId);
      if (panel) return panel;
    } catch { /* 面板无法核对时退回保守判断。 */ }
  }
  return null;
}

function panelMatchesWorkerRun(team, socket, live) {
  if (!team?.project || !live) return null;
  const runs = store.roundRuns(team.project, team.id);
  return runs.findLast(r =>
    r.panel?.socket === socket && r.panel?.pane === live.pane_id &&
    (!r.panel?.terminal || r.panel.terminal === live.terminal_id) && !r.panel?.closed
  ) ?? null;
}

function isCallerRoundSecretary(o, team, caller) {
  if (!team) return true;
  if (!team.secretary) return false;
  const secKey = sessionKey(team.secretary.tool, team.secretary.sessionId);
  if (!secKey) return false;
  const actual = detectActualCaller();
  if (actual) {
    const envId = actual.live.agent === 'codex' ? process.env.CODEX_THREAD_ID
      : ['claude', 'claude-code'].includes(actual.live.agent) ? process.env.CLAUDE_SESSION_ID : undefined;
    const sid = actual.sessionId ?? panelSessionId(actual.socket, actual.live) ?? envId;
    if (isSecretaryIdentity(team, actual.live.agent, sid)) return true;
    return false;
  }
  if (caller) {
    if (panelMatchesWorkerRun(team, caller.socket, caller.live)) return false;
    const liveSid = caller.sessionId ?? panelSessionId(caller.socket, caller.live);
    if (validSessionId(liveSid)) return isSecretaryIdentity(team, caller.live.agent, liveSid);
    const envId = caller.live.agent === 'codex' ? process.env.CODEX_THREAD_ID
      : ['claude', 'claude-code'].includes(caller.live.agent) ? process.env.CLAUDE_SESSION_ID : undefined;
    if (validSessionId(envId)) return isSecretaryIdentity(team, caller.live.agent, envId);
    return false;
  }
  const envTool = process.env.CLAUDE_SESSION_ID ? 'claude-code' : process.env.CODEX_THREAD_ID ? 'codex' : undefined;
  const envId = process.env.CLAUDE_SESSION_ID ?? process.env.CODEX_THREAD_ID;
  if (envTool && validSessionId(envId)) return isSecretaryIdentity(team, envTool, envId);
  return false;
}

function assertSecretaryAuthority(o, team, caller, actionLabel, { allowDirect = true } = {}) {
  if (allowDirect && o.direct === true) return;
  if (!team || isCallerRoundSecretary(o, team, caller)) return;
  const opsCmd = actionLabel === '关闭' ? 'hms ops close' : actionLabel === '开面板' ? 'hms ops spawn' : 'hms ops';
  const directHint = actionLabel === '关闭' ? 'hms close --direct --op <op:…>' : 'hms spawn --direct --op <op:…>';
  const suffix = allowDirect ? `；请改用 ${opsCmd}（仅在用户明确授权应急时执行顶层 ${directHint}）` : '';
  throw new Error(`团队模式下显式面板的${actionLabel}由秘书队列统一消费，非秘书面板不得直接执行${suffix}`);
}

function findLiveSecretaryPanel(team, socketHint, explicitSecretary) {
  if (explicitSecretary) {
    const ref = panelRef(explicitSecretary);
    const socket = ref.socket ?? socketHint ?? inheritedSocket();
    if (!socket) return null;
    const live = agentInfo(socket, ref.pane);
    if (!live) return null;
    try { checkPanelBinding(socket, ref, live, live.agent_session?.value ?? null); } catch { return null; }
    if (team && panelMatchesWorkerRun(team, socket, live)) return null;
    const sid = panelSessionId(socket, live) ?? ref.session ?? null;
    if (team?.secretary && validSessionId(sid) && !isSecretaryIdentity(team, live.agent, sid)) return null;
    return { socket, live, sessionId: sid };
  }
  if (!team?.secretary) return null;
  const sockets = new Set([socketHint, inheritedSocket(), ...herdrSessions().map(s => s.socket_path)].filter(Boolean));
  for (const socket of sockets) {
    for (const live of agentList(socket)) {
      const sid = panelSessionId(socket, live);
      if (isSecretaryIdentity(team, live.agent, sid)) return { socket, live, sessionId: sid };
    }
  }
  return null;
}

function rebindLivePanelData(team, data, socketHint) {
  if (!data) return null;
  if (data.targetRole === 'secretary' || (team && isSecretaryIdentity(team, data.tool, data.sessionId ?? data.session))) {
    const sec = findLiveSecretaryPanel(team, data.socket ?? socketHint);
    if (sec) return { ...panelData(sec.socket, sec.live, sec.sessionId), targetRole: 'secretary', role: 'secretary' };
    return data;
  }
  if (data.socket && data.pane) {
    const live = agentInfo(data.socket, data.pane);
    if (live && (!data.terminal || live.terminal_id === data.terminal) && (!data.tool || live.agent === data.tool)) {
      const sid = panelSessionId(data.socket, live) ?? data.sessionId ?? data.session;
      return { ...data, ...panelData(data.socket, live, sid) };
    }
  }
  const sid = data.sessionId ?? data.session;
  const targetKey = sessionKey(data.tool, sid);
  if (!targetKey) return data;
  const sockets = new Set([data.socket, socketHint, inheritedSocket(), ...herdrSessions().map(s => s.socket_path)].filter(Boolean));
  const matches = [];
  for (const socket of sockets) {
    for (const live of agentList(socket)) {
      const liveSid = panelSessionId(socket, live);
      if (sessionKey(live.agent, liveSid) === targetKey) matches.push({ socket, live, sessionId: liveSid });
    }
  }
  if (matches.length === 1) {
    const { socket, live, sessionId } = matches[0];
    return { ...data, ...panelData(socket, live, sessionId) };
  }
  return data;
}

function roundContextForPanel(socket, live, ref = {}, o = {}) {
  const dbDirs = new Set();
  let team = null;
  if (ref.project && ref.run) {
    const run = store.getRun(ref.project, ref.run);
    if (run) {
      const round = store.getRound(ref.project, run.round);
      if (round) team = { ...round, project: ref.project };
    }
    dbDirs.add(ref.project);
  }
  if (!team && ref.project && ref.round) {
    const round = store.getRound(ref.project, ref.round);
    if (round) team = { ...round, project: ref.project };
    dbDirs.add(ref.project);
  }
  if (!team && (o.round || o.context)) {
    try { team = selectRound(o); } catch { /* 面板可能未绑定该参数。 */ }
  }
  if (o.project) dbDirs.add(path.resolve(o.project));
  const cwdDb = findProjectDbDir(process.cwd());
  if (cwdDb) dbDirs.add(cwdDb);
  const paneDb = findProjectDbDir(live?.foreground_cwd || live?.cwd);
  if (paneDb) dbDirs.add(paneDb);

  let runs = [];
  let targetIsSecretary = ref.targetRole === 'secretary';
  const liveSid = live ? panelSessionId(socket, live) : null;
  for (const dir of dbDirs) {
    if (live) {
      const foundRuns = store.activeRunsForPanel(dir, { socket, pane: live.pane_id, terminal: live.terminal_id });
      if (foundRuns.length) {
        runs = foundRuns;
        if (!team) {
          const r = store.getRound(dir, foundRuns[0].round);
          if (r) team = { ...r, project: dir };
        }
      }
    }
    for (const r of store.allRounds(dir)) {
      if (r.secretary && live && isSecretaryIdentity(r, live.agent, liveSid)) {
        targetIsSecretary = true;
        if (!team) {
          const full = store.getRound(dir, r.id);
          if (full) team = { ...full, project: dir };
        }
        break;
      }
    }
  }
  if (team && live && !targetIsSecretary && isSecretaryIdentity(team, live.agent, liveSid)) {
    targetIsSecretary = true;
  }
  return { team, runs, targetIsSecretary };
}

function resolveReplyTarget(o, team, caller, { replyToArg, replyToData, defaultRole } = {}) {
  const callerIsSec = Boolean(team) && isCallerRoundSecretary(o, team, caller);
  const callerData = panelData(caller.socket, caller.live, caller.sessionId ?? panelSessionId(caller.socket, caller.live));
  if (replyToData) {
    const rebound = rebindLivePanelData(team, replyToData, caller.socket);
    const isSec = Boolean(team) && (rebound.targetRole === 'secretary' || isSecretaryIdentity(team, rebound.tool, rebound.sessionId ?? rebound.session));
    return { data: rebound, role: isSec ? 'secretary' : (rebound.role ?? null) };
  }
  if (replyToArg === 'secretary') {
    const sec = callerIsSec ? caller : findLiveSecretaryPanel(team, caller.socket, o.secretary);
    if (sec) {
      return {
        data: panelData(sec.socket, sec.live, sec.sessionId ?? panelSessionId(sec.socket, sec.live)),
        role: team ? 'secretary' : null,
      };
    }
    return { data: { ...callerData, ...(team ? { targetRole: 'secretary' } : {}) }, role: team ? 'secretary' : null };
  }
  if (replyToArg) {
    const ref = panelRef(replyToArg);
    const socket = selectedSocket(o, ref) ?? ref.socket ?? caller.socket;
    const live = panelTarget(socket, ref);
    const sid = panelSessionId(socket, live) ?? ref.session ?? null;
    const isSec = Boolean(team) && (ref.targetRole === 'secretary' || isSecretaryIdentity(team, live.agent, sid));
    const workerRun = !isSec && team ? panelMatchesWorkerRun(team, socket, live) : null;
    return { data: panelData(socket, live, sid), role: isSec ? 'secretary' : (workerRun?.role ?? null) };
  }
  const role = defaultRole ?? (callerIsSec ? 'secretary' : (team ? panelMatchesWorkerRun(team, caller.socket, caller.live)?.role ?? null : null));
  return { data: callerData, role };
}

function addressFromPanelData(data, { managed = false, task, pendingMember, tracking, targetRole } = {}) {
  const binding = {
    socket: data.socket, pane: data.pane, terminal: data.terminal,
    session: pendingMember ? undefined : data.session, tool: data.tool,
    managed, task, pendingMember, ...(targetRole ? { targetRole } : {}), ...tracking,
  };
  return saveReference('hms', binding);
}

function grillLeadRun(team, binding, { socket, pane, terminal, sessionId }) {
  const owner = panelMatchesWorkerRun(team, socket, { pane_id: pane, terminal_id: terminal });
  const contact = binding.candidates[binding.contact];
  if (owner?.role !== 'grill' || owner.config?.review || owner.config?.candidate !== binding.contact ||
      owner.tool !== contact.tool || owner.config.model !== contact.model || owner.config.effort !== contact.effort ||
      (owner.sessionId && sessionId && owner.sessionId !== sessionId)) {
    throw new Error(`从 grill 的回报必须发给本轮主 grill ${binding.contact}，请核对主 grill 的面板地址`);
  }
  return owner;
}

function grillMemberAddress(project, run) {
  if (!run?.panel?.terminal || run.panel.closed) return null;
  return addressFromPanelData(run.panel, { managed: true, tracking: { project, run: run.id } });
}

function executeSpawn(o, {
  role, context, snap, team, caller, replyToData, requesterData = null,
  skipLock = false, existingRun = null, onRunCreated = null,
} = {}) {
  const startTimeout = Number(o.startTimeout ?? 60000);
  if (!Number.isFinite(startTimeout) || startTimeout < 0) throw new Error('--start-timeout 需要非负毫秒数');
  const record = recordPath(snap);
  if (role === 'translator') {
    const manual = findLiveManualTranslator(caller.socket, caller.live.workspace_id, caller.live.tab_id);
    if (manual) {
      const sessionId = panelSessionId(caller.socket, manual) ?? null;
      return {
        role, task: o.task, run: null, name: manual.name ?? null, pane: manual.pane_id,
        workspace: caller.live.workspace_id, tab: caller.live.tab_id, herdrSocket: caller.socket,
        cwd: manual.foreground_cwd || manual.cwd || process.cwd(), tool: manual.agent,
        model: null, effort: null, record, reused: true, borrowed: true,
        delivered: true, recorded: false, sessionId, context,
        address: panelAddress(caller.socket, manual, false),
        note: '复用同标签页已登记的手动翻译者面板（借用面板，HMS 不自动关闭）',
      };
    }
  }
  const launch = launchSnapshot(snap, role, o);
  if (role === 'grill') requireDevelopmentApproval(snap, role);
  const r = roleOf(launch, role, 'herdr', o.fresh, o.candidate);
  const selectedGrill = grillBinding(r);
  if (o.expectedGrill && !isDeepStrictEqual(o.expectedGrill, selectedGrill)) {
    throw new Error('该请求的 grill 选型已变更，请基于当前已确认的候选重新派工');
  }
  const { socket, live: parent, sessionId: senderId } = caller;
  const replyTarget = resolveReplyTarget(o, team, caller, { replyToArg: o.replyTo, replyToData });
  const lead = r.review && grillLeadRun(team, r, replyTarget.data);
  const singleton = !o.fresh && (singletonRole(snap.mode, role) || (lead && !o.name));
  const scope = lead ? [snap.roundId, lead.id, r.candidate] : snap.roundId;
  const name = singleton ? singletonName(scope, role, r) : (o.name ?? `hms-${crypto.randomUUID().slice(0, 8)}`);
  if (!NAME_RE.test(name)) throw new Error('面板名须匹配 [a-z][a-z0-9_-]{0,31}');

  // 索引会原子替换，单例锁使用稳定的目录。
  const lock = record ? path.dirname(record) : snap.project;
  if (singleton && !skipLock) {
    if (record) fs.mkdirSync(lock, { recursive: true });
    if (lockPanelCommands(lock)) return null;
  }

  const secPanel = team
    ? (isCallerRoundSecretary(o, team, caller) ? caller : findLiveSecretaryPanel(team, socket, o.secretary))
    : null;
  const secretaryAddress = secPanel && team
    ? panelAddress(secPanel.socket, secPanel.live, false, undefined, undefined, {
      project: team.project, round: team.id, targetRole: 'secretary',
    })
    : undefined;

  // 队列幂等重试：若先前已为该请求创建过 run 且面板仍在，优先补登/补发而非重开面板。
  if (existingRun && existingRun.panel?.pane && !existingRun.panel.closed) {
    const existingSocket = existingRun.panel.socket ?? socket;
    const liveExisting = agentInfo(existingSocket, existingRun.panel.pane);
    if (liveExisting && (!existingRun.panel.terminal || liveExisting.terminal_id === existingRun.panel.terminal)) {
      const tracking = { run: existingRun.id, project: team.project };
      const pending = { file: record, role, tool: r.tool };
      let sessionId = existingRun.sessionId ?? panelSessionId(existingSocket, liveExisting);
      let recorded = memberRecorded(team, sessionId, liveExisting.agent);
      let delivered = existingRun.startup === 'started';
      let agent = liveExisting;
      let retryPrompt;
      if (!delivered) {
        const parentAddress = addressFromPanelData(replyTarget.data, {
          task: o.task, tracking, targetRole: replyTarget.role === 'secretary' ? 'secretary' : undefined,
        });
        const address = panelAddress(existingSocket, { ...agent, agent_session: undefined }, true, undefined, undefined, tracking);
        retryPrompt = dispatchPrompt(snap, {
          context, role, task: o.task, parent: parentAddress, self: address,
          secretary: secretaryAddress, replyToRole: replyTarget.role, cwd: existingRun.cwd, body: o.prompt, binding: r,
        });
        delivered = submitStartupPrompt(existingSocket, agent, retryPrompt, !recorded);
        if (delivered) ({ agent, sessionId } = afterFirstPrompt(existingSocket, agent, !recorded));
      } else if (!recorded) {
        ({ agent, sessionId } = afterFirstPrompt(existingSocket, agent, true));
      }
      if (delivered) {
        if (!recorded) {
          const member = memberData(role, r.tool, agentMetadata(agent, sessionId));
          recorded = saveMember(team, member, existingRun, {
            startup: 'started', sessionId: member?.sessionId, actualTool: member?.tool,
            panel: panelData(existingSocket, agent, member?.sessionId), error: null,
          });
        } else if (existingRun.startup !== 'started') {
          store.updateRun(team.project, existingRun, {
            startup: 'started', sessionId: existingRun.sessionId ?? sessionId,
            actualTool: existingRun.actualTool ?? agent.agent,
            panel: panelData(existingSocket, agent, existingRun.sessionId ?? sessionId), error: null,
          });
        }
      }
      const address = panelAddress(existingSocket, agent, true, undefined,
        recorded && delivered ? undefined : pending, tracking);
      return {
        role, task: o.task, run: existingRun.id, name: agent.name ?? existingRun.config?.name ?? name,
        pane: agent.pane_id, workspace: agent.workspace_id, tab: agent.tab_id,
        herdrSocket: existingSocket, cwd: existingRun.cwd, tool: r.tool, model: r.model, effort: r.effort, ...selectedGrill,
        record, reused: true, recoveredRun: true, delivered, recorded,
        ...(delivered ? {} : { prompt: retryPrompt, note: '面板等待交互，处理后可重试该队列请求或用 prompt 补发' }),
        ...(delivered && !recorded ? { note: '首条任务已开始，待核实原生会话 ID 后用 record add --run 补登' } : {}),
        context, address, sessionId: sessionId ?? null,
      };
    }
  }

  const formerPanels = new Set(snap.previousPanels?.[role] ?? []);
  if (role === 'pm') for (const prev of snap.previousPanels?.frontend ?? []) formerPanels.add(prev);
  for (const former of formerPanels) {
    const old = former !== name && agentInfo(socket, former);
    if (old) throw new Error(`旧面板 ${old.pane_id} 仍在使用，交接后用 close ${panelAddress(socket, old, true)} 再启用新配置`);
  }
  let agent = agentInfo(socket, name);
  const reused = Boolean(agent);
  if (reused && !singleton) throw new Error(`面板名 ${name} 已使用`);
  if (reused && (agent.tab_id !== parent.tab_id || agent.workspace_id !== parent.workspace_id)) {
    throw new Error(`本轮 ${role} 已在标签页 ${agent.tab_id}，发起面板在 ${parent.tab_id}（Herdr socket ${socket}）。请先交接，管理地址 ${panelAddress(socket, agent, true)}`);
  }
  const actualCwd = reused && panelDirectory(socket, agent);
  if (reused && o.cwd && (!actualCwd || fs.realpathSync(o.cwd) !== fs.realpathSync(actualCwd))) {
    throw new Error(`面板仍在 ${actualCwd || '未知目录'}。本票新实现者用 spawn --fresh --cwd；普通面板请先完成交接再重开`);
  }
  const cwd = reused ? actualCwd : path.resolve(o.cwd ?? process.cwd());
  const run = team && store.startRun(team.project, team.id, {
    task: o.task, role, tool: r.tool, carrier: 'herdr', cwd: cwd ?? process.cwd(), prompt: o.prompt,
    config: { model: r.model, effort: r.effort, name, ...(selectedGrill && { candidate: r.candidate, review: r.review }), ...(lead && { leadRun: lead.id }) },
    parent: panelData(socket, parent, senderId ?? panelSessionId(socket, parent)),
    replyTo: replyTarget.data,
    requester: requesterData,
  });
  if (run) onRunCreated?.(run);
  const tracking = run && { run: run.id, project: team.project };
  const parentAddress = addressFromPanelData(replyTarget.data, {
    task: o.task, tracking, targetRole: replyTarget.role === 'secretary' ? 'secretary' : undefined,
  });
  if (!reused) {
    try {
      const { command } = prepareArgv(launch, r, 'interactive');
      agent = launchPanel(socket, parent, { cwd, name, direction: o.direction, startTimeout, command, tool: r.tool, tracking,
        placed: run && (created => store.updateRun(team.project, run, { panel: panelData(socket, created) })) });
    } catch (err) {
      if (run) {
        store.updateRun(team.project, run, { startup: 'failed', error: err.message });
        err.run = run.id;
      }
      throw err;
    }
  }

  const pane = agent.pane_id;
  const report = { role, task: o.task, run: run?.id, name, pane, workspace: parent.workspace_id, tab: parent.tab_id,
    herdrSocket: socket, cwd, tool: r.tool, model: r.model, effort: r.effort, ...selectedGrill, record, reused, context,
    replyTo: replyTarget.data.pane };
  let sessionId = reused && team ? panelSessionId(socket, agent) : reportedSessionId(agent);
  let recorded = team ? memberRecorded(team, reused ? sessionId : undefined, agent.agent) : undefined;
  const confirmStart = Boolean(team && !recorded);
  const pending = team && { file: record, role, tool: r.tool };
  const managementAddress = () => panelAddress(socket, agent, true, undefined,
    recorded && report.delivered ? undefined : pending, tracking);
  if (run) store.updateRun(team.project, run, { panel: panelData(socket, agent, recorded ? sessionId : undefined) });
  try {
    const address = panelAddress(socket, reused ? agent : { ...agent, agent_session: undefined }, true, undefined, undefined, tracking);
    const prompt = dispatchPrompt(snap, {
      context, role, task: o.task, parent: parentAddress, self: address,
      secretary: secretaryAddress, replyToRole: replyTarget.role, cwd, body: o.prompt, binding: r,
    });
    report.delivered = submitStartupPrompt(socket, agent, prompt, confirmStart);
    if (report.delivered && (confirmStart || !reused)) ({ agent, sessionId } = afterFirstPrompt(socket, agent, confirmStart));
    if (!report.delivered) report.prompt = prompt;
  } catch (err) {
    if (run) store.updateRun(team.project, run, { startup: 'unconfirmed', error: err.message });
    const wrapped = new Error(`${err.message}。面板 ${pane} 的管理地址 ${managementAddress()}`);
    if (run) wrapped.run = run.id;
    throw wrapped;
  }
  if (!report.delivered) {
    if (run) store.updateRun(team.project, run, { startup: 'blocked' });
    report.note = '面板等待交互，处理后用 prompt 将完整正文补发到 address';
    if (!reused && r.tool === 'gemini') sessionId = null;
  } else if (run) {
    const member = memberData(role, r.tool, agentMetadata(agent, sessionId));
    recorded = saveMember(team, member, run, {
      startup: 'started', sessionId: member?.sessionId, actualTool: member?.tool, panel: panelData(socket, agent, member?.sessionId),
    });
    if (!recorded) report.note = '首条任务已开始，待核实原生会话 ID 后用 record add --run 补登';
  }
  if (role === 'translator') {
    const sameTab = agentList(socket).filter(p => p.workspace_id === parent.workspace_id && p.tab_id === parent.tab_id);
    registerTabTranslator(socket, parent.workspace_id, parent.tab_id, {
      pane, terminal: agent.terminal_id, tool: agent.agent, sessionId: sessionId ?? null,
      source: 'hms', round: team?.id ?? null, run: run?.id ?? null, registeredAt: nowIso(),
    }, { replace: true, livePanes: sameTab });
  }
  return { ...report, address: managementAddress(), sessionId: sessionId ?? null, recorded };
}

function cmdSpawn(o) {
  requireHerdr();
  const role = o._[1];
  need({ role, ...o }, 'role', 'task', 'prompt', 'context');
  if (o.candidate !== undefined && role !== 'grill') throw new Error('--candidate 用于 grill');
  if (o.place !== undefined && o.place !== 'split') throw new Error('--place 仅支持 split，派工在发起者的标签页分屏');
  const { snap } = snapshotFrom(o, projectRoot(o));
  requireDevelopmentApproval(snap, role);
  if (o.fresh) need(o, 'cwd');
  const record = recordPath(snap);
  const caller = senderPanel(o);
  const team = loadTeam(snap, record, o.context);
  assertSecretaryAuthority(o, team, caller, '开面板');
  let linkedOp = null;
  if (o.op && team) {
    const found = store.getOp(team.project, o.op);
    if (!found || found.round !== team.id || found.action !== 'spawn') throw new Error(`队列请求 ${o.op} 不存在或与本轮 spawn 不符`);
    if (found.status === 'completed') return out({ ...found.result, op: found.id, reusedOp: true });
    if (lockPanelCommands(path.dirname(team.record))) return;
    linkedOp = store.claimOp(team.project, found.id, { retry: true });
    if (!linkedOp) throw new Error(`队列请求 ${o.op} 正在处理中或不可认领`);
  }
  const existingRun = linkedOp?.linkedRunId ? store.getRun(team.project, linkedOp.linkedRunId) : null;
  try {
    if (role === 'grill') requireCurrentGrill(snap, o.context, team);
    const expectedGrill = linkedOp?.payload.grillBinding;
    if (expectedGrill) {
      if (o.candidate !== undefined && o.candidate !== expectedGrill.candidate) throw new Error('使用原队列请求的 grill 候选重试');
      o = { ...o, candidate: expectedGrill.candidate, expectedGrill };
    }
    const result = executeSpawn(o, {
      role, context: o.context, snap, team, caller, existingRun, skipLock: Boolean(linkedOp),
      ...(expectedGrill && { replyToData: linkedOp.replyTo, requesterData: linkedOp.requester }),
      onRunCreated: linkedOp ? run => store.updateOp(team.project, linkedOp.id, { linkedRunId: run.id }) : null,
    });
    if (!result) return;
    if (linkedOp) {
      const ok = Boolean(result.delivered && (result.recorded !== false || result.borrowed));
      store.updateOp(team.project, linkedOp.id, {
        status: ok ? 'completed' : 'failed',
        linkedRunId: result.run ?? linkedOp.linkedRunId ?? null,
        result,
        error: ok ? null : (result.note || '未完成投递或登记'),
      });
    }
    out(linkedOp ? { ...result, op: linkedOp.id } : result);
  } catch (err) {
    if (linkedOp) {
      store.updateOp(team.project, linkedOp.id, {
        status: 'failed',
        linkedRunId: err.run ?? linkedOp.linkedRunId ?? null,
        error: err.message,
      });
    }
    throw err;
  }
}

function cmdPrompt(o) {
  requireHerdr();
  const target = o._[1];
  need({ target, ...o }, 'target', 'prompt');
  const ref = panelRef(target);
  const socket = targetSocket(o, ref);
  const live = panelTarget(socket, ref);
  const panelCtx = roundContextForPanel(socket, live, ref, o);
  const pending = ref.pendingMember;
  let team, run, already;
  if (pending) {
    if (!ref.managed || !ref.socket || !ref.terminal) throw new Error('补发需要派工返回的面板地址');
    need(pending, 'file', 'role', 'tool');
    team = teamRound(standaloneRecord(pending.file));
    assertSecretaryAuthority(o, team, detectActualCaller(), '启动补发');
    run = ref.run && store.getRun(team.project, ref.run);
    if (run && run.round !== team.id) throw new Error('补发地址与执行记录不符');
    already = memberRecorded(team, panelSessionId(socket, live), live.agent);
  } else if (panelCtx.targetIsSecretary && panelCtx.team && !isCallerRoundSecretary(o, panelCtx.team, null)) {
    throw new Error('禁止非秘书成员向秘书发送普通 prompt（开发/业务确认请在当前面板或经 PM 直接向用户提问；需要开/关显式面板请使用 hms ops spawn / hms ops close）');
  }
  if (!pending || (already && (!run || run.startup === 'started'))) {
    return out({ target: live.pane_id, ...deliverPanelPrompt(socket, live, o.prompt, { scope: 'prompt' }) });
  }
  const confirmStart = !already;
  if (!submitStartupPrompt(socket, live, o.prompt, confirmStart)) throw new Error(`${live.pane_id} 正在等待交互`);
  const result = { target: live.pane_id, delivered: true };
  if (confirmStart || (run && run.startup !== 'started')) {
    const { agent, sessionId } = afterFirstPrompt(socket, live, confirmStart);
    const member = memberData(pending.role, pending.tool, agentMetadata(agent, sessionId));
    result.sessionId = sessionId;
    if (run) result.run = run.id;
    result.recorded = saveMember(team, member, run, { startup: 'started', sessionId: member?.sessionId,
      actualTool: member?.tool, panel: panelData(socket, agent, member?.sessionId), error: null });
  }
  out(result);
}

function cmdNative(o) {
  const role = o._[1];
  need({ role, ...o }, 'role', 'caller', 'task', 'prompt', 'context');
  const { snap } = snapshotFrom(o, projectRoot(o));
  requireDevelopmentApproval(snap, role);
  const r = roleOf(snap, role, 'native', o.fresh);
  const caller = currentHost({ host: o.caller, hostModel: o.callerModel }, snap.tools);
  const callerModel = caller.model || (caller.sessionId && caller.sessionId === snap.host.sessionId ? snap.host.model : undefined);
  if (r.tool !== caller.tool || !isSet(r.model) || r.model !== callerModel) throw new Error('仅同工具同型号可走原生；宿主型号可用 --caller-model 提供，其他情况用 run');
  const record = recordPath(snap);
  const cwd = path.resolve(o.cwd ?? process.cwd());
  const team = loadTeam(snap, record, o.context);
  const run = team && store.startRun(team.project, team.id, { task: o.task, role, tool: r.tool, carrier: 'native', cwd,
    prompt: o.prompt, config: { model: r.model, effort: r.effort } });
  out({ role, tool: r.tool, model: r.model, effort: r.effort, cwd, record, run: run?.id,
    prompt: dispatchPrompt(snap, { context: o.context, role, task: o.task, cwd, body: o.prompt }) });
}

function cmdRun(o) {
  const role = o._[1];
  need({ role, ...o }, 'role', 'task', 'prompt', 'context');
  const { snap } = snapshotFrom(o, projectRoot(o));
  requireDevelopmentApproval(snap, role);
  const r = roleOf(snap, role, 'background', o.fresh);
  const record = recordPath(snap);
  const prompt = dispatchPrompt(snap, { context: o.context, role, task: o.task, body: o.prompt });
  const prepared = prepareArgv(snap, r, 'headless', prompt);
  let argv = prepared.argv;
  if (o.lock) {
    // 锁住已有共享目录，跨任务互斥且不创建 lock/owner 文件。
    const dir = path.resolve(o.lock);
    if (!fs.statSync(dir).isDirectory()) throw new Error('--lock 必须指向已有共享目录（如 git common dir）');
    argv = ['flock', '--exclusive', '--wait', String(Number(o.lockTimeout ?? 1800000) / 1000), dir, ...argv];
  }
  const cwd = path.resolve(o.cwd ?? process.cwd());
  const team = loadTeam(snap, record, o.context);
  const run = team && store.startRun(team.project, team.id, { task: o.task, role, tool: r.tool,
    carrier: 'background', cwd, prompt: o.prompt, config: { model: r.model, effort: r.effort } });
  const res = spawnSync(argv[0], argv.slice(1), {
    cwd, encoding: 'utf8',
    input: snap.tools[r.tool].promptInput === 'stdin' ? prompt : undefined,
    maxBuffer: Infinity, timeout: o.timeoutMin ? Number(o.timeoutMin) * 60000 : undefined,
  });
  const meta = executionMetadata(res.stdout ?? '', res.stderr ?? '', snap.tools[r.tool].metadata ?? r.tool);
  const exit = res.error ? null : res.status;
  const succeeded = exit === 0 && !meta.failed;
  let recorded;
  if (run) {
    if (succeeded && r.tool === 'dsh') Object.assign(meta, dstHeader(meta.sessionId, cwd));
    const member = succeeded ? memberData(role, r.tool, meta) : undefined;
    recorded = saveMember(team, member, run, {
      startup: succeeded ? 'started' : 'failed', status: succeeded ? 'completed' : 'failed',
      sessionId: validSessionId(meta.sessionId) ? meta.sessionId : null, actualTool: member?.tool,
      result: succeeded ? res.stdout : null,
      error: succeeded ? null : res.error?.message || oneLine(res.stderr).slice(0, 1000) || `CLI 执行失败（退出码 ${exit}）`,
    });
  }
  out({ role, task: o.task, run: run?.id, tool: r.tool, model: r.model, effort: r.effort, sessionId: meta.sessionId ?? null,
    exit, signal: res.signal ?? null, error: res.error?.message ?? null, stdout: res.stdout ?? '', stderr: res.stderr ?? '', record, recorded });
  process.exitCode = exit ?? 1;
}

function cmdNotify(o) {
  need(o, 'to', 'task', 'role', 'status', 'summary');
  if (!STATUSES.has(o.status)) throw new Error('--status 取 completed、blocked、failed');
  const ref = panelRef(o.to);
  if (!ref.task) throw new Error('回报未送达。请使用派工正文中绑定任务的 --to 地址；旧任务可核对发起者后用 prompt 补发');
  if (ref.task !== o.task) throw new Error(`回报任务 ${o.task} 与派工 ${ref.task} 不符，未送达`);
  const waitMs = Number(o.waitMs ?? 60000);
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error('--wait-ms 需要非负毫秒数');
  const run = ref.run && store.getRun(ref.project, ref.run);
  if (ref.run && (!run || run.task !== o.task || run.role !== o.role)) throw new Error('回报与派工登记的任务或身份不符');
  const team = run && store.getRound(ref.project, run.round);
  const owner = run?.replyTo ?? run?.parent;
  const ownerSession = owner?.sessionId ?? owner?.session;
  const grillMember = run?.role === 'grill' && run.config?.review;
  const targetIsSecretary = o.silent === true ||
    Boolean(run && (ref.targetRole === 'secretary' || owner?.targetRole === 'secretary' ||
      (team && owner && isSecretaryIdentity(team, owner.tool, ownerSession))));
  if (targetIsSecretary) {
    if (grillMember) throw new Error('从 grill 必须用派工中的 notify 地址直接向主 grill 回报，请移除 --silent');
    const report = run && store.recordReport(ref.project, run.id, { ...o, deliveryMode: 'silent' });
    out({
      delivered: false, silent: true, recorded: Boolean(report),
      to: owner?.pane ?? ref.pane, task: o.task, report: report?.id ?? null,
      note: '目标为秘书，回报已静默写入台账，不唤醒秘书',
    });
    return;
  }
  const target = owner ? { ...ref, ...owner, session: owner.session } : ref;
  const selected = o.herdrSession && selectedSocket(o, target);
  const report = run && store.recordReport(ref.project, run.id, { ...o, deliveryMode: 'push' });
  if (report?.deliveredAt) return out({ delivered: true, deliveryStatus: 'accepted', report: report.id, task: o.task, reused: true });
  requireHerdr();
  const socket = selected || targetSocket(o, target);
  const from = grillMember && grillMemberAddress(ref.project, run);
  const sender = grillMember ? ` candidate=${run.config.candidate}${from ? ' from=' + from : ''}` : '';
  const text = `HERDR_RESULT task=${o.task} status=${o.status} role=${o.role}${sender}${o.result ? ' result=' + o.result : ''} summary=${o.summary}`;
  const deadline = Date.now() + Math.min(waitMs, 60000);
  for (;;) {
    const live = panelTarget(socket, target);
    try {
      const receipt = deliverPanelPrompt(socket, live, text, {
        scope: ['notify', report?.id], format: tagPrompt, expectedSession: ownerSession ?? ref.session,
        submitTimeout: waitMs ? Math.max(1, Math.min(1500, deadline - Date.now())) : 1500,
        alreadyAccepted: report ? () => store.isReportDelivered(ref.project, report.id) : undefined,
        onAccepted: report ? () => store.markDelivered(ref.project, report.id) : undefined,
      });
      out({ ...receipt, to: live.pane_id, task: o.task, report: report?.id });
      return;
    } catch (err) {
      if (err.code !== 'agent_blocked' && !err.message.includes('agent_blocked')) {
        throw new Error(`回报未送达：${err.message}`);
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`业务负责人面板仍在等待交互，回报未送达。保留本面板和任务 ${o.task} 的结果，稍后重发`);
    sleep(Math.min(1000, remaining));
  }
}

function executeClose(o, { target, expectedRun = null, expectedTask = null, checkAuthority = true } = {}) {
  requireHerdr();
  const ref = panelRef(target);
  const socket = targetSocket(o, ref);
  let live = panelTarget(socket, ref, { allowShell: true });
  const panelCtx = roundContextForPanel(socket, live, ref, o);
  if (checkAuthority && panelCtx.team) {
    assertSecretaryAuthority(o, panelCtx.team, detectActualCaller(), '关闭');
  }
  if (ref.managed !== true && !o.takeover) throw new Error('借用面板保留；已明确移交管理时可用 --takeover');
  const project = ref.project ?? panelCtx.team?.project;
  if (project && (expectedRun || expectedTask) && !o.force) {
    const activeRuns = store.activeRunsForPanel(project, { socket, pane: live.pane_id, terminal: live.terminal_id });
    if (expectedRun) {
      const targetRun = store.getRun(project, expectedRun);
      const newer = targetRun && activeRuns.find(r => r.seq > targetRun.seq && !['completed', 'failed'].includes(r.status));
      if (newer) throw new Error(`面板 ${live.pane_id} 已开始更新的任务 ${newer.task}（${newer.id}），取消延迟关闭；如确需关闭请加 --force`);
    } else if (expectedTask) {
      const latestActive = activeRuns.find(r => !['completed', 'failed'].includes(r.status));
      if (latestActive && latestActive.task !== expectedTask) {
        throw new Error(`面板 ${live.pane_id} 当前运行任务为 ${latestActive.task}，与请求关闭的 ${expectedTask} 不符`);
      }
    }
  }
  if (live.agent_status === 'working' && !o.force) {
    herdr(['agent', 'wait', live.pane_id, '--until', 'idle', '--until', 'done', '--until', 'blocked', '--timeout', '60000'], { socket, allowFail: true });
    live = panelTarget(socket, ref, { allowShell: true });
  }
  if (['working', 'blocked'].includes(live.agent_status) && !o.force) throw new Error(`agent 状态为 ${live.agent_status}，保留面板；处理完本回合后再关闭`);
  herdr(['pane', 'close', live.pane_id], { socket });
  if (live.workspace_id && live.tab_id) {
    clearTabTranslator(socket, live.workspace_id, live.tab_id, { pane: live.pane_id, terminal: live.terminal_id });
  }
  if (project) store.closePanel(project, panelData(socket, live));
  return { closed: live.pane_id };
}

function cmdClose(o) {
  const target = o._[1];
  need({ target }, 'target');
  const ref = panelRef(target);
  const result = executeClose(o, { target, checkAuthority: true });
  if (o.op) {
    const project = ref.project ?? projectRoot(o);
    const found = store.getOp(project, o.op);
    if (found && found.action === 'close' && found.status !== 'completed') {
      store.updateOp(project, found.id, { status: 'completed', result, error: null });
      return out({ ...result, op: found.id });
    }
  }
  out(result);
}

// ---------- 秘书面板运维消息队列 ----------

function applyConfigDeltaToRound(team, delta) {
  const latest = store.getRound(team.project, team.id);
  const currentCtx = latest.context;
  const baseCtx = delta.baseContext;
  const touched = new Set([
    ...overriddenRoles(delta.set ?? []),
    ...(delta.on ?? []).map(currentRole),
    ...(delta.off ?? []).map(currentRole),
  ]);
  if (baseCtx && currentCtx && baseCtx !== currentCtx) {
    const baseSnap = snapshotFrom({ context: baseCtx, set: [] }, team.project).snap;
    const curSnap = snapshotFrom({ context: currentCtx, set: [] }, team.project).snap;
    const conflicts = [...touched].filter(n =>
      !isDeepStrictEqual(baseSnap.roles[n] ?? baseSnap.roleConfig[n], curSnap.roles[n] ?? curSnap.roleConfig[n]) ||
      baseSnap.required.includes(n) !== curSnap.required.includes(n));
    if (conflicts.length) {
      throw new Error(`排队期间以下身份配置已冲突变更（${conflicts.join('、')}），请基于最新 context ${currentCtx} 重新核对`);
    }
  }
  const updateOpts = {
    _: ['record', 'update'],
    context: currentCtx ?? baseCtx,
    set: delta.set ?? [],
    on: (delta.on ?? []).join(','),
    off: (delta.off ?? []).join(','),
    confirmed: delta.confirmed,
    project: team.project,
  };
  const { snap: initial, changed, promote } = snapshotFrom(updateOpts, team.project);
  if (initial.mode === 'complex' && initial.confirmed && changed?.length && !delta.confirmed) {
    throw new Error('排队配置变更缺少 --confirmed 用户确认答复');
  }
  const snap = delta.confirmed ? confirmSnap(initial, delta.confirmed) : initial;
  const title = sanitizeTitle(snap.title ?? '团队');
  const existing = snap.mode === 'complex' && !promote ? snap.record : null;
  const reference = roundReference(snap, title, existing ? recordPath(snap, existing) : null);
  return reference.context;
}

function notifySecretary(team, senderSocket, line, explicitSecretary) {
  const sec = findLiveSecretaryPanel(team, senderSocket, explicitSecretary);
  if (!sec) return { notified: false, reason: 'secretary_offline' };
  try {
    const receipt = deliverPanelPrompt(sec.socket, sec.live, line, { scope: 'secretary', format: tagPrompt, expectedSession: team.secretary?.sessionId });
    return receipt.delivered ? { notified: true, secretaryPane: sec.live.pane_id }
      : { notified: false, reason: 'secretary_delivery_unconfirmed', secretaryPane: sec.live.pane_id };
  } catch (err) {
    return { notified: false, reason: err.code === 'agent_blocked' ? 'secretary_blocked' : err.code || err.message, secretaryPane: sec.live.pane_id };
  }
}

function notifyOpsWake(team, ops, requester, action, explicitSecretary) {
  const pending = ops.filter(op => op.status === 'pending');
  if (!pending.length) return { notified: false, reason: 'no_pending_ops' };
  const from = `${requester.role ?? requester.tool ?? 'member'}(${requester.pane})`;
  const line = `HMS_OPS round=${team.id} action=${action} count=${pending.length} ops=${pending.map(x => x.id).join(',')} from=${from} — 执行：node ${shellQuote(HMS)} ops drain --round ${team.id} --project ${shellQuote(team.project)}`;
  return notifySecretary(team, requester.socket, line, explicitSecretary);
}

function cmdOpsSpawn(o) {
  requireHerdr();
  need(o, 'context');
  const allGrillMembers = o.discuss || o.review;
  if (allGrillMembers && (currentRole(o._[2]) !== 'grill' || o.batch || o.items || o.candidate !== undefined || o.name)) {
    throw new Error('--discuss 和 --review 用于 ops spawn grill，分别派给每位已选的从 grill');
  }
  const { snap } = snapshotFrom({ context: o.context, set: [] }, projectRoot(o));
  const record = recordPath(snap);
  const team = loadTeam(snap, record, o.context);
  if (!team) throw new Error('hms ops 仅适用于团队模式（需要 SQLite 台账）');
  const caller = senderPanel(o);
  const callerRun = panelMatchesWorkerRun(team, caller.socket, caller.live);
  const callerIsSec = isCallerRoundSecretary(o, team, caller);
  const requesterData = {
    ...panelData(caller.socket, caller.live, caller.sessionId ?? panelSessionId(caller.socket, caller.live)),
    role: callerIsSec ? 'secretary' : (callerRun?.role ?? null),
  };

  let rawItems;
  let sharedDelta = null;
  if (o.batch || o.items) {
    const rawText = o.items ?? readStdinText();
    if (!rawText.trim()) throw new Error('批量入队需要 --items JSON 或标准输入 JSON');
    let parsed;
    try { parsed = JSON.parse(rawText); } catch (e) { throw new Error(`批量 JSON 解析失败：${e.message}`); }
    if (Array.isArray(parsed)) rawItems = parsed;
    else if (parsed && Array.isArray(parsed.items)) {
      rawItems = parsed.items;
      if (parsed.set || parsed.on || parsed.off || parsed.confirmed) {
        sharedDelta = {
          baseContext: o.context,
          set: parsed.set ?? [],
          on: Array.isArray(parsed.on) ? parsed.on : roleList(parsed.on),
          off: Array.isArray(parsed.off) ? parsed.off : roleList(parsed.off),
          confirmed: parsed.confirmed ?? o.confirmed,
        };
      }
    } else throw new Error('批量入队需要任务数组或包含 items 数组的对象');
    if (!rawItems.length) throw new Error('批量入队任务列表不能为空');
  } else {
    const role = o._[2];
    const prompt = o.prompt ?? readStdinText();
    need({ role, task: o.task, prompt }, 'role', 'task', 'prompt');
    rawItems = [{
      role, task: o.task, prompt,
      cwd: o.cwd, fresh: Boolean(o.fresh), name: o.name, direction: o.direction,
      routeFrom: o.routeFrom, candidate: o.candidate, replyTo: o.replyTo, requestId: o.requestId,
    }];
  }

  if (rawItems.some(item => currentRole(item.role) === 'grill' && !(item.role === 'wayfinder' && item.routeFrom !== undefined))) {
    requireCurrentGrill(snap, o.context, team);
  }
  const cliHasDelta = Boolean(o.set.length || o.on || o.off);
  const delta = cliHasDelta ? {
    baseContext: o.context,
    set: [...(sharedDelta?.set ?? []), ...o.set],
    on: [...new Set([...(sharedDelta?.on ?? []), ...roleList(o.on)])],
    off: [...new Set([...(sharedDelta?.off ?? []), ...roleList(o.off)])],
    confirmed: o.confirmed ?? sharedDelta?.confirmed,
  } : sharedDelta;

  // 入队前先校验配置差量与身份合法性，避免坏请求进入队列后才暴露。
  let previewSnap = snap;
  if (delta) {
    const previewOpts = {
      _: ['record', 'update'], context: o.context, set: delta.set ?? [],
      on: (delta.on ?? []).join(','), off: (delta.off ?? []).join(','), confirmed: delta.confirmed,
      project: team.project,
    };
    const { snap: nextSnap, changed } = snapshotFrom(previewOpts, team.project);
    if (nextSnap.mode === 'complex' && nextSnap.confirmed && changed?.length && !delta.confirmed) {
      throw new Error('入队携带配置变更时必须附带 --confirmed 记录用户确认答复');
    }
    previewSnap = delta.confirmed ? confirmSnap(nextSnap, delta.confirmed) : nextSnap;
  }

  if (allGrillMembers) {
    requireDevelopmentApproval(previewSnap, 'grill');
    const members = grillMembers(previewSnap.roles.grill);
    if (!members.length) throw new Error('本轮只有一位 grill，由用户选定的 grill 直接提问');
    const [topic] = rawItems;
    rawItems = members.map(candidate => ({ ...topic, candidate, task: `${topic.task}/${candidate}`,
      requestId: topic.requestId ? `${topic.requestId}:${candidate}` : undefined }));
  }

  const preparedOps = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const legacyPrototype = item.role === 'wayfinder' && item.routeFrom !== undefined;
    const role = legacyPrototype ? 'prototype' : currentRole(item.role);
    need({ role, task: item.task, prompt: item.prompt }, 'role', 'task', 'prompt');
    const candidate = item.candidate ?? o.candidate;
    if (candidate !== undefined && role !== 'grill') throw new Error('--candidate 用于 grill');
    if (item.fresh && !item.cwd) throw new Error(`任务 ${item.task} 使用 fresh 时必须提供 cwd`);
    requireDevelopmentApproval(previewSnap, role);
    let binding;
    if (role !== 'translator') {
      const launch = launchSnapshot(previewSnap, role, { routeFrom: item.routeFrom, fresh: item.fresh, legacyPrototype });
      binding = roleOf(launch, role, 'herdr', item.fresh, candidate);
    }
    const cwd = path.resolve(item.cwd ?? o.cwd ?? process.cwd());
    const explicitReply = item.replyTo ?? o.replyTo;
    const defaultReplyArg = explicitReply ?? ((role === 'pm' || role === 'translator') ? 'secretary' : undefined);
    const replyTarget = resolveReplyTarget(o, team, caller, { replyToArg: defaultReplyArg });
    const lead = binding?.review && grillLeadRun(team, binding, replyTarget.data);
    if (lead && callerRun?.role === 'grill' && callerRun.id !== lead.id) {
      throw new Error('请在本次访谈的主 grill 面板发起讨论，并将回报地址指向自己');
    }
    const selectedGrill = binding && grillBinding(binding);
    const reqId = item.requestId ?? (o.requestId ? (rawItems.length === 1 ? o.requestId : `${o.requestId}:${i}`) : null);
    preparedOps.push({
      requestId: o.discuss ? `${singletonName(lead.id, 'grill', binding)}:${reqId ?? item.task}` : reqId,
      action: 'spawn',
      requester: requesterData,
      replyTo: { ...replyTarget.data, targetRole: replyTarget.role === 'secretary' ? 'secretary' : undefined, role: replyTarget.role },
      payload: {
        role, task: item.task, prompt: item.prompt, cwd,
        fresh: Boolean(item.fresh), name: item.name, direction: item.direction,
        routeFrom: item.routeFrom, legacyPrototype,
        ...(selectedGrill && { grillBinding: selectedGrill }),
        baseContext: o.context,
        ...(i === 0 && delta ? { configDelta: delta } : {}),
      },
    });
  }
  const queued = store.enqueueOps(team.project, team.id, preparedOps);

  const wake = notifyOpsWake(team, queued, requesterData, 'spawn', o.secretary);
  out({
    round: team.id, action: 'spawn', count: queued.length,
    ops: queued.map(x => ({ op: x.id, requestId: x.requestId, role: x.payload.role, task: x.payload.task,
      ...x.payload.grillBinding, status: x.status, deduped: x.deduped })),
    notifiedSecretary: wake.notified,
    ...(wake.secretaryPane ? { secretaryPane: wake.secretaryPane } : {}),
    ...(!wake.notified && wake.reason !== 'no_pending_ops' ? {
      note: '请求已入队，暂未唤醒秘书。请告知用户，由秘书恢复后处理。',
      reason: wake.reason,
    } : {}),
  });
}

function cmdOpsClose(o) {
  requireHerdr();
  const targets = o._.slice(2);
  if (!targets.length) throw new Error('用法：hms ops close <面板地址...> [--round R | --context C] [--force] [--takeover]');
  const caller = senderPanel(o);
  let team = null;
  if (o.round || o.context) {
    team = selectRound(o);
  }
  // 若按相同 requestId 重提且已有完整登记记录，直接幂等返回（即使面板已关闭）。
  if (o.requestId && team) {
    const reqIds = targets.map((_, i) => (targets.length === 1 ? o.requestId : `${o.requestId}:${i}`));
    const existing = reqIds.map(id => store.getOpByRequestId(team.project, team.id, id));
    if (existing.every(Boolean)) {
      const callerRun = panelMatchesWorkerRun(team, caller.socket, caller.live);
      const callerIsSec = isCallerRoundSecretary(o, team, caller);
      const requesterData = {
        ...panelData(caller.socket, caller.live, caller.sessionId ?? panelSessionId(caller.socket, caller.live)),
        role: callerIsSec ? 'secretary' : (callerRun?.role ?? null),
      };
      const wake = notifyOpsWake(team, existing, requesterData, 'close', o.secretary);
      out({
        round: team.id, action: 'close', count: existing.length,
        ops: existing.map(x => ({ op: x.id, requestId: x.requestId, pane: x.payload.pane, status: x.status, deduped: true })),
        notifiedSecretary: wake.notified,
        ...(wake.secretaryPane ? { secretaryPane: wake.secretaryPane } : {}),
      });
      return;
    }
  }

  const resolvedTargets = [];
  for (let i = 0; i < targets.length; i++) {
    const rawTarget = targets[i];
    const ref = panelRef(rawTarget);
    const socket = targetSocket(o, ref);
    const live = panelTarget(socket, ref, { allowShell: true });
    const ctxInfo = roundContextForPanel(socket, live, ref, o);
    if (!team) team = ctxInfo.team;
    if (!team) throw new Error('无法确认所属团队轮次，请传 --round 或 --context，或使用带轮次追踪的面板地址');
    if (ctxInfo.team && ctxInfo.team.id !== team.id) {
      throw new Error(`面板 ${live.pane_id} 属于轮次 ${ctxInfo.team.id}，与当前轮次 ${team.id} 不一致`);
    }
    if (ref.managed !== true && !o.takeover) throw new Error(`借用面板 ${live.pane_id} 保留；已明确移交管理时可用 --takeover`);
    const boundAddress = rawTarget.startsWith('hms:')
      ? rawTarget
      : panelAddress(socket, live, false, undefined, undefined, { project: team.project, round: team.id });
    const activeForTarget = ctxInfo.runs.filter(r => r.round === team.id);
    const expectedRun = ref.run ?? activeForTarget[0]?.id ?? null;
    const reqId = o.requestId ? (targets.length === 1 ? o.requestId : `${o.requestId}:${i}`) : null;
    resolvedTargets.push({ reqId, boundAddress, pane: live.pane_id, expectedRun, expectedTask: o.task ?? ref.task ?? null });
  }

  const callerRun = panelMatchesWorkerRun(team, caller.socket, caller.live);
  const callerIsSec = isCallerRoundSecretary(o, team, caller);
  const requesterData = {
    ...panelData(caller.socket, caller.live, caller.sessionId ?? panelSessionId(caller.socket, caller.live)),
    role: callerIsSec ? 'secretary' : (callerRun?.role ?? null),
  };

  const queued = store.enqueueOps(team.project, team.id, resolvedTargets.map(item => ({
    requestId: item.reqId,
    action: 'close',
    requester: requesterData,
    payload: {
      target: item.boundAddress,
      pane: item.pane,
      expectedRun: item.expectedRun,
      expectedTask: item.expectedTask,
      force: Boolean(o.force),
      takeover: Boolean(o.takeover),
    },
  })));

  const wake = notifyOpsWake(team, queued, requesterData, 'close', o.secretary);
  out({
    round: team.id, action: 'close', count: queued.length,
    ops: queued.map(x => ({ op: x.id, requestId: x.requestId, pane: x.payload.pane, status: x.status, deduped: x.deduped })),
    notifiedSecretary: wake.notified,
    ...(wake.secretaryPane ? { secretaryPane: wake.secretaryPane } : {}),
    ...(!wake.notified && wake.reason !== 'no_pending_ops' ? {
      note: '关闭请求已入队，暂未唤醒秘书。请告知用户，由秘书恢复后处理。',
      reason: wake.reason,
    } : {}),
  });
}

function cmdOpsDrain(o, { singleOpId = null } = {}) {
  requireHerdr();
  const project = projectRoot(o);
  let team;
  if (o.round || o.context || o.record) {
    team = selectRound(o);
  } else if (singleOpId) {
    const found = store.getOp(project, singleOpId);
    if (!found) throw new Error(`找不到队列请求 ${singleOpId}`);
    const round = store.getRound(project, found.round);
    if (!round) throw new Error(`找不到轮次 ${found.round}`);
    team = { ...round, project };
  } else {
    throw new Error('请指定 --round R（或 --context C）');
  }
  const caller = senderPanel(o);
  assertSecretaryAuthority(o, team, caller, '队列消费', { allowDirect: false });

  fs.mkdirSync(path.dirname(team.record), { recursive: true });
  if (lockPanelCommands(path.dirname(team.record))) return;

  const targetOpId = singleOpId ?? o.op ?? null;
  const retry = Boolean(targetOpId || o.retry);
  const reclaimRunning = Boolean(targetOpId);
  const candidates = targetOpId
    ? [store.getOp(team.project, targetOpId)].filter(Boolean)
    : store.listOps(team.project, team.id, { status: retry ? undefined : 'pending' })
      .filter(op => retry ? (op.status === 'pending' || op.status === 'failed') : op.status === 'pending');
  if (targetOpId && !candidates.length) throw new Error(`轮次 ${team.id} 中找不到队列请求 ${targetOpId}`);

  const executed = [];
  let latestContext = store.getRound(team.project, team.id).context;
  for (const candidate of candidates) {
    if (candidate.round !== team.id) throw new Error(`队列请求 ${candidate.id} 不属于轮次 ${team.id}`);
    if (candidate.status === 'completed') {
      executed.push({ op: candidate.id, action: candidate.action, status: 'completed', reused: true, result: candidate.result });
      continue;
    }
    const claimed = store.claimOp(team.project, candidate.id, { retry, reclaimRunning });
    if (!claimed) continue;
    const liveRequester = rebindLivePanelData(team, claimed.requester, caller.socket);
    const liveReplyTo = rebindLivePanelData(team, claimed.replyTo, caller.socket);
    if (!isDeepStrictEqual(liveRequester, claimed.requester) || !isDeepStrictEqual(liveReplyTo, claimed.replyTo)) {
      store.updateOp(team.project, claimed.id, { requester: liveRequester, replyTo: liveReplyTo });
    }
    try {
      if (claimed.action === 'spawn') {
        let p = claimed.payload;
        if (p.configDelta) {
          latestContext = applyConfigDeltaToRound(team, p.configDelta);
          p = { ...p, configDelta: null, appliedContext: latestContext };
          store.updateOp(team.project, claimed.id, { payload: p });
        } else {
          latestContext = store.getRound(team.project, team.id).context ?? p.appliedContext ?? p.baseContext;
        }
        const { snap } = snapshotFrom({ context: latestContext, set: [] }, team.project);
        const existingRun = claimed.linkedRunId ? store.getRun(team.project, claimed.linkedRunId) : null;
        const spawnOpts = {
          context: latestContext, task: p.task, prompt: p.prompt, cwd: p.cwd,
          fresh: p.fresh, name: p.name, direction: p.direction, routeFrom: p.routeFrom,
          candidate: p.grillBinding?.candidate, expectedGrill: p.grillBinding,
          legacyPrototype: p.legacyPrototype, startTimeout: o.startTimeout, project: team.project,
        };
        const result = executeSpawn(spawnOpts, {
          role: p.role, context: latestContext, snap, team, caller,
          replyToData: liveReplyTo, requesterData: liveRequester,
          skipLock: true, existingRun,
          onRunCreated: run => store.updateOp(team.project, claimed.id, { linkedRunId: run.id }),
        });
        const ok = Boolean(result.delivered && (result.recorded !== false || result.borrowed));
        const status = ok ? 'completed' : 'failed';
        const errMsg = !result.delivered ? (result.note || '面板等待交互，未送达')
          : result.recorded === false ? (result.note || '首条任务已开始但未核实原生会话 ID') : null;
        store.updateOp(team.project, claimed.id, {
          status, linkedRunId: result.run ?? claimed.linkedRunId ?? null, result, error: errMsg,
        });
        executed.push({ op: claimed.id, action: 'spawn', status, result, ...(errMsg ? { error: errMsg } : {}) });
      } else if (claimed.action === 'close') {
        const p = claimed.payload;
        const closeRef = panelRef(p.target);
        const closeSocket = targetSocket({ project: team.project }, closeRef);
        const closeLive = panelTarget(closeSocket, closeRef, { allowShell: true });
        const closeCtx = roundContextForPanel(closeSocket, closeLive, closeRef, { round: team.id, project: team.project });
        if (closeCtx.team && closeCtx.team.id !== team.id) {
          throw new Error(`目标面板 ${closeLive.pane_id} 属于轮次 ${closeCtx.team.id}，拒绝跨轮关闭`);
        }
        const result = executeClose(
          { force: p.force, takeover: p.takeover, project: team.project },
          { target: p.target, expectedRun: p.expectedRun, expectedTask: p.expectedTask, checkAuthority: false },
        );
        store.updateOp(team.project, claimed.id, { status: 'completed', result, error: null });
        executed.push({ op: claimed.id, action: 'close', status: 'completed', result });
      }
    } catch (err) {
      store.updateOp(team.project, claimed.id, {
        status: 'failed',
        linkedRunId: err.run ?? claimed.linkedRunId ?? null,
        error: err.message,
      });
      executed.push({ op: claimed.id, action: claimed.action, status: 'failed', error: err.message });
    }
  }

  latestContext = store.getRound(team.project, team.id).context ?? latestContext;
  out({
    round: team.id, context: latestContext, processed: executed.length,
    results: executed,
    receipts: [],
  });
}

function cmdOpsStatus(o) {
  const opId = o._[2];
  const project = projectRoot(o);
  if (opId) {
    const op = store.getOp(project, opId);
    if (!op) throw new Error(`找不到队列请求 ${opId}`);
    return out(op);
  }
  const team = selectRound(o);
  if (!team) return out({ ops: [] });
  out({ round: team.id, ops: store.listOps(team.project, team.id, { status: o.status }) });
}

function cmdOpsFollowUp(o) {
  requireHerdr();
  const opId = o._[2];
  need({ op: opId }, 'op');
  const project = projectRoot(o);
  const op = store.getOp(project, opId);
  if (!op) throw new Error(`找不到队列请求 ${opId}`);
  const team = { ...store.getRound(project, op.round), project };
  const caller = senderPanel(o);
  const reason = oneLine(o.reason);
  const from = `${caller.live.agent}(${caller.live.pane_id})`;
  const line = `HMS_OPS round=${team.id} action=follow-up count=1 ops=${op.id} from=${from} — 使用面板时遇到问题，请秘书核对原单和面板。node ${shellQuote(HMS)} ops status ${op.id} --project ${shellQuote(project)}${reason ? `\n${reason}` : ''}`;
  const wake = notifySecretary(team, caller.socket, line, o.secretary);
  out({ round: team.id, op: op.id, notifiedSecretary: wake.notified, secretaryPane: wake.secretaryPane, reason: wake.reason });
}

function cmdOps(o) {
  const action = o._[1];
  if (action === 'spawn') return cmdOpsSpawn(o);
  if (action === 'close') return cmdOpsClose(o);
  if (action === 'drain') return cmdOpsDrain(o);
  if (action === 'apply') {
    const opId = o._[2];
    need({ op: opId }, 'op');
    return cmdOpsDrain(o, { singleOpId: opId });
  }
  if (action === 'status') return cmdOpsStatus(o);
  if (action === 'follow-up') return cmdOpsFollowUp(o);
  throw new Error('用法：hms ops spawn|close|drain|apply|status|follow-up ...');
}

function selectRound(o) {
  if (o.round) {
    const project = projectRoot(o);
    const round = store.getRound(project, o.round);
    if (!round) throw new Error(`项目 ${project} 中没有轮次 ${o.round}`);
    return { ...round, project };
  }
  if (o.context) {
    const { snap } = snapshotFrom(o, projectRoot(o));
    return loadTeam(snap, recordPath(snap, o.record), o.context);
  }
  need(o, 'record');
  return teamRound(standaloneRecord(o.record));
}

function liveRun(run) {
  const panel = run.panel;
  if (!panel?.terminal || panel.closed || !onPath('herdr')) return;
  const agent = agentInfo(panel.socket, panel.pane);
  if (agent?.terminal_id !== panel.terminal || (panel.tool && panel.tool !== agent.agent)) return;
  if (run.sessionId && panelSessionId(panel.socket, agent) !== run.sessionId) return;
  return agent;
}

function cmdLs(o) {
  const team = selectRound(o);
  if (!team) return out({ sessions: [], runs: [], live: [] });
  syncIndex(team.project, team.id);
  if (o.run) {
    const run = store.getRun(team.project, o.run);
    if (!run || run.round !== team.id) throw new Error(`轮次 ${team.id} 中没有 ${o.run}`);
    return out({ ...run, live: liveRun(run)?.agent_status ?? null });
  }
  const runs = store.roundRuns(team.project, team.id).map(({ prompt, config, seq, result, ...run }) => {
    const live = liveRun(run);
    return { ...run, ...(config.candidate && { candidate: config.candidate, review: config.review }), live: live?.agent_status ?? null };
  });
  const socket = onPath('herdr') && (selectedSocket(o) ?? inheritedSocket());
  const live = socket ? agentList(socket) : [];
  out({ round: team.id, record: team.record, context: team.context,
    sessions: store.roundMembers(team.project, team.id).map(memberCells), runs, live });
}

function cmdGrill(o) {
  if (o._[1] !== 'replies') throw new Error('用法：hms grill replies --context C --task 提问轮次');
  need(o, 'context', 'task');
  const team = selectRound(o);
  if (!team) throw new Error('grill replies 用于团队模式的多人讨论');
  const { snap } = snapshotFrom({ context: team.context, set: [] }, team.project);
  requireDevelopmentApproval(snap, 'grill');
  const grill = roleOf(snap, 'grill', 'herdr');
  const members = grillMembers(grill);
  if (!members.length) throw new Error('本轮只有一位 grill，由用户选定的 grill 直接提问');
  const caller = senderPanel(o);
  const lead = grillLeadRun(team, grill, panelData(caller.socket, caller.live, caller.sessionId));
  const runs = store.grillReplies(team.project, team.id, lead.id, o.task);
  const replies = members.map(candidate => {
    const task = `${o.task}/${candidate}`;
    const { tool, model, effort } = grill.candidates[candidate];
    const run = runs.find(r => r.candidate === candidate && r.tool === tool && r.model === model && r.effort === effort);
    return { candidate, task, status: run?.status ?? 'pending', run: run?.id ?? null, address: grillMemberAddress(team.project, run),
      summary: run?.summary ?? null, result: run?.result ?? null };
  });
  out({ task: o.task, lead: grill.contact, ready: replies.every(r => r.status === 'completed'), replies });
}

const sessionKey = (tool, id) => validSessionId(id) ? JSON.stringify([nativeTool(tool), id]) : null;

function recoveryPanels(socket, needed) {
  const panels = new Map();
  const { sessions } = herdr(['session', 'list', '--json'], { timeout: 5000 });
  if (!Array.isArray(sessions)) throw new Error('Herdr 未返回会话列表，无法核对已在线的 worker');
  const sockets = new Set([socket]);
  for (const session of sessions.filter(s => s.running)) {
    if (!path.isAbsolute(session.socket_path ?? '')) throw new Error(`Herdr 会话 ${session.name} 缺少 socket 地址`);
    sockets.add(session.socket_path);
  }
  const tools = new Set([...needed].map(key => JSON.parse(key)[0]));
  for (const candidate of sockets) {
    const agents = herdr(['agent', 'list'], { socket: candidate, timeout: 5000 }).result?.agents;
    if (!Array.isArray(agents)) throw new Error(`Herdr 未返回 ${candidate} 的 agent 列表`);
    for (const agent of agents) {
      if (!agent.terminal_id || !tools.has(nativeTool(agent.agent))) continue;
      const sessionId = panelSessionId(candidate, agent);
      const key = sessionKey(agent.agent, sessionId);
      if (!needed.has(key)) continue;
      const matches = panels.get(key) ?? [];
      matches.push({ socket: candidate, agent, sessionId });
      panels.set(key, matches);
    }
  }
  return panels;
}

function recoverWorker(team, runs, matches, caller, startTimeout) {
  const latest = runs.at(-1);
  const tasks = runs.map(({ id, task, role, status }) => ({ run: id, task, role, status }));
  let current = matches[0];
  try {
    if (matches.length > 1) throw new Error('同一原生会话匹配多个在线面板');
    if (!current) {
      const argv = resumeArgv(latest.actualTool ?? latest.tool, latest.sessionId, latest.config);
      if (!argv) throw new Error('该工具没有已配置的原生恢复命令');
      if (!onPath(argv[0])) throw new Error(`找不到 ${argv[0]} 命令`);
      if (!fs.statSync(latest.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`工作目录已不存在 ${latest.cwd}`);
      const name = latest.config?.name ?? `hms-${latest.id.slice(4).toLowerCase().replaceAll('_', '-').slice(0, 8)}`;
      if (agentInfo(caller.socket, name)) throw new Error(`面板名 ${name} 已占用，请核对原生会话 ID`);
      const initial = launchPanel(caller.socket, caller.live, { cwd: latest.cwd, name, startTimeout,
        command: shellJoin(argv), tool: latest.tool, tracking: { project: team.project, run: latest.id } });
      const { agent, sessionId } = afterFirstPrompt(caller.socket, initial, true);
      if (sessionId !== latest.sessionId || nativeTool(agent.agent) !== nativeTool(latest.actualTool ?? latest.tool)) {
        const address = panelAddress(caller.socket, agent, true);
        throw new Error(`恢复后的原生会话未核实，检查面板 ${address}`);
      }
      current = { socket: caller.socket, agent, sessionId };
    }
    for (const run of runs) store.updateRun(team.project, run, { panel: panelData(current.socket, current.agent, current.sessionId) });
    return { current, worker: { sessionId: latest.sessionId, tool: latest.actualTool ?? latest.tool, tasks,
      address: panelAddress(current.socket, current.agent, true, undefined, undefined, { project: team.project, run: latest.id }),
      state: matches.length ? 'live' : 'resumed' } };
  } catch (e) {
    return { worker: { sessionId: latest.sessionId, tasks, state: 'needs_attention', error: e.message } };
  }
}

function cmdRecover(o) {
  const team = selectRound(o);
  if (!team?.secretary) throw new Error('本轮缺少已核实的秘书会话 ID');
  requireHerdr();
  const caller = senderPanel(o);
  const secretaryId = caller.sessionId ?? panelSessionId(caller.socket, caller.live);
  const secretaryKey = sessionKey(team.secretary.tool, team.secretary.sessionId);
  if (sessionKey(caller.live.agent, secretaryId) !== secretaryKey) throw new Error('请用会话索引中的会话 ID 恢复本轮秘书，再执行 recover');
  const startTimeout = Number(o.startTimeout ?? 60000);
  if (!Number.isFinite(startTimeout) || startTimeout < 0) throw new Error('--start-timeout 需要非负毫秒数');
  syncIndex(team.project, team.id);
  if (lockPanelCommands(path.dirname(team.record))) return;
  const context = team.snapshot ? saveContext(team.snapshot) : team.context;
  const runs = store.roundRuns(team.project, team.id);
  const groups = new Map();
  const manual = [];
  const needed = new Set([secretaryKey]);
  for (const run of runs) {
    const owner = run.replyTo ?? run.parent;
    const ownerKey = sessionKey(owner?.tool, owner?.sessionId);
    if (ownerKey) needed.add(ownerKey);
    if (['completed', 'failed'].includes(run.status)) continue;
    const key = sessionKey(run.actualTool ?? run.tool, run.sessionId);
    if (!key || run.carrier !== 'herdr' || run.startup !== 'started' || run.panel?.closed) {
      manual.push({ run: run.id, task: run.task, role: run.role, carrier: run.carrier, startup: run.startup, closed: run.panel?.closed });
      continue;
    }
    needed.add(key);
    const group = groups.get(key) ?? [];
    group.push(run);
    groups.set(key, group);
  }
  for (const op of store.listOps(team.project, team.id)) {
    if (op.status === 'completed') continue;
    for (const entry of [op.requester, op.replyTo]) {
      const k = sessionKey(entry?.tool, entry?.sessionId ?? entry?.session);
      if (k) needed.add(k);
    }
  }
  const panels = recoveryPanels(caller.socket, needed);
  const workers = [];
  for (const [key, group] of groups) {
    const { current, worker } = recoverWorker(team, group, panels.get(key) ?? [], caller, startTimeout);
    if (current) panels.set(key, [current]);
    workers.push(worker);
  }
  panels.set(secretaryKey, [{ socket: caller.socket, agent: caller.live, sessionId: secretaryId }]);
  for (const run of runs) {
    const owner = run.replyTo ?? run.parent;
    const key = sessionKey(owner?.tool, owner?.sessionId);
    const matches = panels.get(key) ?? [];
    if (matches.length !== 1) continue;
    const { socket, agent, sessionId } = matches[0];
    const rebound = panelData(socket, agent, sessionId);
    const isSec = key === secretaryKey;
    const changes = run.replyTo
      ? { replyTo: { ...rebound, ...(isSec ? { targetRole: 'secretary' } : {}) } }
      : { parent: rebound };
    if (run.replyTo && sessionKey(run.parent?.tool, run.parent?.sessionId) === key) changes.parent = rebound;
    store.updateRun(team.project, run, changes);
    const task = workers.flatMap(w => w.tasks).find(t => t.run === run.id);
    if (task) {
      task.replyAddress = panelAddress(socket, agent, false, run.task, undefined, {
        project: team.project, run: run.id, ...(isSec ? { targetRole: 'secretary' } : {}),
      });
    }
  }
  // 同时重绑未完成队列请求里的 requester 和新成员的业务回报地址。
  for (const op of store.listOps(team.project, team.id)) {
    if (op.status === 'completed') continue;
    const rebind = entry => {
      if (!entry) return entry;
      const k = sessionKey(entry.tool, entry.sessionId ?? entry.session);
      const matches = panels.get(k) ?? [];
      if (matches.length !== 1) return entry;
      const { socket, agent, sessionId } = matches[0];
      return { ...entry, ...panelData(socket, agent, sessionId) };
    };
    const nextRequester = rebind(op.requester);
    const nextReplyTo = rebind(op.replyTo);
    if (!isDeepStrictEqual(nextRequester, op.requester) || !isDeepStrictEqual(nextReplyTo, op.replyTo)) {
      store.updateOp(team.project, op.id, { requester: nextRequester, replyTo: nextReplyTo });
    }
  }
  const known = new Set(runs.map(r => sessionKey(r.actualTool ?? r.tool, r.sessionId)));
  const historical = store.roundMembers(team.project, team.id)
    .filter(m => m.role !== 'secretary' && !known.has(sessionKey(m.tool, m.sessionId)))
    .map(m => ({ sessionId: m.sessionId, tool: m.tool, identity: m.identity, resume: resumeArgv(m.tool, m.sessionId) }));
  out({ round: team.id, context, workers, manual, historical, pendingReports: store.pendingReports(team.project, team.id) });
}

function developmentProblems(snap) {
  const names = snap.scoped
    ? snap.required
    : [...new Set([...Object.keys(snap.roles), ...(snap.translatorNeeded ? ['translator'] : [])])];
  const issues = names.flatMap(n => {
    if (n === 'translator' && snap.borrowedTranslator && snap.roles.translator?.enabled !== false) return [];
    if (n === 'grill' && snap.roles.grill?.candidates) return grillSelectionProblems(snap);
    if (snap.roles[n]) return checkRole(n, snap.roles[n], snap.tools, snap.host).map(p => `${n}: ${p}`);
    if (n === 'translator') {
      return ['本轮需要 translator，请用 $herdr-setup 补这一行的 CLI 和模型、用 --set 指定本轮配置，或在当前标签页手动打开面板并引用 $herdr-translator'];
    }
    return [`本轮需要 ${n}，请用 $herdr-setup 补这一行的 CLI 和模型，或用 --set 指定本轮配置`];
  });
  if (snap.mode === 'complex' && names.some(n => DEVELOPMENT_ROLES.has(n) && snap.roles[n]?.enabled !== false)
      && (!snap.roles.pm || snap.roles.pm.enabled === false || snap.roles.pm.carrier !== 'herdr')) {
    issues.unshift('团队开发需要一个已配置的显式 PM。请补 pm 的工具、模型和等级');
  }
  return issues;
}

function grillSelectionProblems(snap) {
  const grill = snap.roles.grill;
  if (!grill?.candidates || grill.enabled === false) return [];
  const problem = grillSelectionProblem(grill);
  if (problem) return [problem];
  if (grill.selected.length > 1 && snap.mode !== 'complex') return ['多位 grill 通过团队运维队列逐轮讨论和回报，请使用 --mode complex'];
  return grill.selected.flatMap(id => checkRole('grill', { ...grill, ...grill.candidates[id] }, snap.tools, snap.host)
    .map(problem => `grill/${id}: ${problem}`));
}

function confirmSnap(snap, note) {
  const issues = snap.mode === 'complex' ? developmentProblems(snap)
    : !snap.scoped || snap.required.includes('grill') ? grillSelectionProblems(snap) : [];
  if (issues.length) throw new Error(issues.join('；'));
  return { ...snap, confirmed: true, confirmedAt: nowIso(), confirmation: oneLine(note) };
}

function roundReference(snap, title, record, mode = 'update') {
  const roundId = snap.roundId ?? record ?? crypto.randomUUID();
  const snapshot = { ...snap, roundId, title, record };
  const context = saveContext(snapshot);
  if (!record) return { record, context };
  const team = teamRound(record, snapshot, mode, context);
  refreshIndex(team);
  return { record, context, round: team.id };
}

function createTeamRecord(snap, title, promote) {
  const dir = path.join(snap.project, RECORD_DIR);
  // 同一个简单 context 重试升级时，仍指向它自己的团队表。
  const suffix = promote ? '-' + crypto.createHash('sha256').update(snap.roundId).digest('hex').slice(0, 12) : '';
  const base = `${stamp(new Date(snap.createdAt))}-${title}${suffix}`;
  const known = record => fs.existsSync(record) || store.getRound(snap.project, store.roundKey(snap.project, record));
  if (promote && !known(path.join(dir, `${base}.md`))) {
    const legacy = path.join(snap.project, LEGACY_RECORD_DIR, `${base}.md`);
    if (known(legacy)) return roundReference(snap, title, recordPath(snap, legacy));
  }
  for (let n = 1; ; n++) {
    const record = path.join(dir, `${base}${n === 1 ? '' : `-${n}`}.md`);
    if (known(record)) {
      if (promote) return roundReference(snap, title, record);
      continue;
    }
    try { return roundReference(snap, title, record, 'create'); }
    catch (e) {
      if (!e.message.includes('UNIQUE constraint failed: rounds.')) throw e;
      if (promote) return roundReference(snap, title, record);
    }
  }
}

function initRound(o) {
  const { snap: initial, changed, promote } = snapshotFrom(o, projectRoot(o));
  const changesGrillSelection = changed?.includes('grill') && initial.roles.grill;
  if ((initial.confirmed && changed?.length && (initial.mode === 'complex' || changesGrillSelection)) || o._[1] === 'confirm') need(o, 'confirmed');
  const snap = o.confirmed ? confirmSnap(initial, o.confirmed) : initial;
  const title = sanitizeTitle(snap.title ?? o.title ?? o.recap ?? '团队');
  const existing = snap.mode === 'complex' && !promote ? snap.record ?? o.record : null;
  const reference = snap.mode === 'complex' && !existing
    ? createTeamRecord(snap, title, promote)
    : roundReference(snap, title, existing ? recordPath(snap, existing) : null);
  if (!o.context && snap.host?.tool === 'codex' && snap.host.sessionId === process.env.CODEX_THREAD_ID) {
    registerCodexSession(snap.host.sessionId);
  }
  out({ ...reference, confirmed: snap.confirmed, changed });
}

function recordAdd(o) {
  need(o, 'tool');
  // 表路径本身无法区分历史简单模式和团队。脱离 context 补登须明示团队模式。
  let record, team;
  if (o.context) {
    const { snap } = snapshotFrom(o, projectRoot(o));
    record = recordPath(snap, o.record);
    team = loadTeam(snap, record, o.context);
  } else if (o.mode === 'complex') {
    need(o, 'record');
    record = standaloneRecord(o.record);
    team = teamRound(record);
  }
  if (!team) return out({ record: null, added: false });
  const run = o.run && store.getRun(team.project, o.run);
  if (o.run && (!run || run.round !== team.id || (o.role && run.role !== o.role))) throw new Error('补登与执行记录的轮次或身份不符');
  const member = memberData(run?.role ?? o.role, o.tool, { sessionId: o.sessionId, model: o.model, effort: o.effort });
  const added = member && saveMember(team, member, run, { startup: 'started', sessionId: member.sessionId, actualTool: member.tool,
    error: null, ...(run?.carrier === 'native' && { status: 'completed' }) });
  out({ record, added: Boolean(added) });
}

function cmdRecord(o) {
  const action = o._[1];
  if (action === 'add') return recordAdd(o);
  if (!['init', 'confirm', 'update'].includes(action)) throw new Error('用法：hms record init|confirm|update|add ...');
  if (action !== 'init' && !(o.mode === 'complex' && o.record)) need(o, 'context');
  return initRound(o);
}

const HELP = `hms — Herdr 角色调度

  config [--project DIR]                                查询项目激活状态
  resolve [--mode simple|complex] [--host T --host-model M --host-effort E] [--set role.field=value] [--on a,b] [--off a,b]
  resolve --context C --set role.model=M                 仅展示受影响的身份
  resolve --context C --set ROLE.skills=SKILL1,SKILL2     预览该身份的本轮技能，可重复 --set 来配置多个身份
  resolve --on grill [--set grill.selected=ID]           默认由用户选择一位 grill
  resolve --on grill --set grill.selected=ID1,ID2 --set grill.contact=ID2
                                                        多人时必须指定一位主 grill
  resolve --on grill --set 'grill.candidates={...}'        按名称新增或更新本轮候选
  init [--title 简称] [同 resolve 的配置] [--session-id ID] [--confirmed 用户答复]
                                                        返回本轮短 ID，团队模式建库及会话索引
  record confirm --context C --confirmed 用户答复         确认本轮配置，返回新 context
  record update --context C [--mode complex] [--set ...] [--on a,b] [--off a,b] [--confirmed 用户答复]
  record add --context C --role ROLE --tool T --session-id ID [--run RUN --model M --effort E]
  where [--herdr-session NAME] [--parent PANE或地址] [--session-id ID]
  tab [--herdr-session NAME] [--parent PANE或地址] [--session-id ID] [--round R | --context C] [--project DIR]
                                                        查看当前标签页的存活面板与身份（合并 SQLite 与手动登记）
  spawn ROLE --context C --task ID --prompt 正文 [--reply-to 地址|secretary] [--direct] [--herdr-session NAME] [--parent PANE或地址] [--session-id ID] [--fresh --cwd DIR] [--route-from ROLE] [--candidate ID]
  ops spawn ROLE --context C --task ID --prompt 正文 [--reply-to 地址|secretary] [--cwd DIR] [--fresh] [--request-id ID] [--set ... --on ... --confirmed 答复] [--secretary 地址] [--candidate ID]
  ops spawn grill --discuss --context C --task 提问轮次 --prompt 调研材料 [--reply-to 主grill地址] [--request-id ID]
  grill replies --context C --task 提问轮次                主 grill 核对本次提问的每位从 grill 回报
  ops spawn --context C --batch [--reply-to 地址|secretary] [--request-id ID] [--set ... --on ... --confirmed 答复] [--secretary 地址] < items.json
  ops close 地址... [--round R | --context C] [--force] [--takeover] [--request-id ID] [--secretary 地址]
  ops drain --round R [--op op:…] [--retry]             仅秘书消费显式面板开/关队列，结果写入队列并在当前输出显示
  ops apply op:… [--round R]                            仅秘书按单号消费或重试指定队列请求
  ops status [op:…] --round R | --context C             查看显式面板运维队列状态
  ops follow-up op:… [--reason 正文] [--secretary 地址]  实际使用遇到问题时，按原单号通知秘书处理
  prompt PANE或地址 --prompt 正文 [--herdr-session NAME]
  native ROLE --context C --caller 宿主工具 [--caller-model M] --task ID --prompt 正文 [--cwd DIR]
  run ROLE --context C --task ID --prompt 正文 [--cwd DIR] [--lock 目录]
  notify --to 地址 --task ID --role ROLE --status completed|blocked|failed --summary 正文 [--silent] [--wait-ms 0..60000] [--herdr-session NAME]
  close 地址 [--force] [--direct]                        移交管理的既有面板用 close PANE --takeover [--herdr-session NAME]
  ls --round R | --context C | --record 索引路径 [--run RUN] [--herdr-session NAME]
  recover --round R [--project DIR]                     在恢复后的秘书会话中接回未完成的 worker
  argv ROLE [--context C] [--headless] [--fresh] [--route-from ROLE] [--candidate ID]  预览实际工具命令

--context 使用本轮 ctx:… 短 ID，--parent / --to / --reply-to 和面板管理使用 hms:… 短 ID，队列单号使用 op:… 短 ID。
where 核对当前发起面板，团队模式下显式面板的开/关由秘书通过 ops drain 消费（非秘书用 ops spawn / ops close 入队，仅在用户明确授权应急时加 --direct）。
目标为秘书的 notify 自动静默写入 SQLite，不唤醒秘书；非秘书成员禁止向秘书发送普通 prompt。
--route-from ROLE 为显式 prototype 面板借用项目 roles.ROLE 的工具、模型和等级。
--candidate ID 用于 grill。默认派给主 grill。指定从 grill 时，回报地址必须属于本次访谈的主 grill。
--discuss 把本次提问的材料发给全部从 grill，按主面板、提问轮次和候选区分任务。旧命令 --review 也可将草稿交给全部从 grill。
--fresh 用项目的 frontend 或 backend 等身份配置，在本票 worktree 开显式新面板。--project DIR 指定主项目。`;

export function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  if (['argv', 'spawn', 'native', 'run'].includes(cmd)) {
    o.legacyPrototype = o._[1] === 'wayfinder' && o.routeFrom !== undefined;
    o._[1] = o.legacyPrototype ? 'prototype' : currentRole(o._[1]);
  }
  const table = { init: initRound, resolve: cmdResolve, argv: cmdArgv, where: cmdWhere, tab: cmdTab, spawn: cmdSpawn, ops: cmdOps, grill: cmdGrill, prompt: cmdPrompt, native: cmdNative, run: cmdRun, notify: cmdNotify, close: cmdClose, ls: cmdLs, record: cmdRecord, recover: cmdRecover };
  if (!cmd || o.help || cmd === 'help') return out(HELP);
  if (cmd === 'config') {
    const project = o.context ? snapshotFrom(o, projectRoot(o)).snap.project : projectRoot(o);
    const { file, active } = readRouting(projectConfigPath(project));
    return out(active ? { active, file } : { active, file, nextSkill: 'herdr-setup', skillFile: path.join(SETUP_DIR, 'SKILL.md') });
  }
  for (const key of ['snapshot', 'write', 'brief', 'file', 'out', 'inbox']) {
    if (o[key] !== undefined) throw new Error(`不再支持 --${key} 文件通信；使用 --context / --prompt 直接传递正文，输出直接返回调用方`);
  }
  if (o.session !== undefined) throw new Error('用 --herdr-session 指定 Herdr 会话名称，用 --session-id 指定 agent 原生会话 ID');
  if (o.routeFrom !== undefined && !['argv', 'spawn'].includes(cmd) && !(cmd === 'ops' && o._[1] === 'spawn')) {
    throw new Error('--route-from 用于 argv prototype、spawn prototype 和 ops spawn prototype');
  }
  if (o.candidate !== undefined && !['argv', 'spawn'].includes(cmd) && !(cmd === 'ops' && o._[1] === 'spawn')) {
    throw new Error('--candidate 用于 argv grill、spawn grill 和 ops spawn grill');
  }
  if ((o.discuss || o.review) && !(cmd === 'ops' && o._[1] === 'spawn')) throw new Error('--discuss 和 --review 用于 ops spawn grill');
  if (!table[cmd]) throw new Error(`未知命令 ${cmd}；运行 hms help 查看用法`);
  return table[cmd](o);
}

export function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) {
    process.stderr.write(`hms: ${e.message}\n`);
    process.exitCode = 1;
  }
}
