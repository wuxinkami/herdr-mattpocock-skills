import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { appendPromptInput } from './fixtures/prompt-history.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const skillsDir = path.join(repoRoot, 'skills');
const hms = path.join(skillsDir, 'herdr-mattpocock-skills/scripts/hms.mjs');
const setup = path.join(skillsDir, 'herdr-setup/scripts/setup.mjs');
const translatorCli = path.join(skillsDir, 'herdr-translator/scripts/translator.mjs');

function linkSkill(dir, script) {
  const skill = path.dirname(path.dirname(script));
  const link = path.join(dir, path.basename(skill));
  fs.symlinkSync(skill, link, 'junction');
  return path.join(link, path.relative(skill, script));
}

function tabFixture(t, { panes, launches = {}, roles = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hms-translator-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(project);
  fs.mkdirSync(bin);
  const socket = path.join(dir, 'herdr-main.sock');
  const stateFile = path.join(dir, 'herdr-state.json');
  const callsFile = path.join(dir, 'herdr-calls.jsonl');
  const agentScript = path.join(dir, 'mock-agent.mjs');
  fs.writeFileSync(agentScript, `console.log(JSON.stringify({type:'thread.started',thread_id:'mock-headless'}));`);

  const initial = {
    sessions: {
      main: {
        socket,
        running: true,
        seq: 0,
        launches,
        panes: panes.map(p => ({ cwd: project, foreground_cwd: project, closed: false, ...p })),
      },
    },
  };
  fs.writeFileSync(stateFile, JSON.stringify(initial, null, 2));
  fs.writeFileSync(path.join(bin, 'herdr'), `#!${process.execPath}
    import fs from 'node:fs';
    import { appendPromptInput } from ${JSON.stringify(new URL('./fixtures/prompt-history.mjs', import.meta.url).href)};
    const stateFile = ${JSON.stringify(stateFile)};
    const callsFile = ${JSON.stringify(callsFile)};
    const a = process.argv.slice(2);
    fs.appendFileSync(callsFile, JSON.stringify({ socket: process.env.HERDR_SOCKET_PATH ?? null, args: a }) + '\\n');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    const fail = (code, message) => {
      process.stderr.write(JSON.stringify({ error: { code, message } }) + '\\n');
      process.exit(1);
    };
    if (a[0] === 'session' && a[1] === 'list') {
      console.log(JSON.stringify({
        sessions: Object.entries(state.sessions).map(([name, s]) => ({
          name, default: name === 'main', running: s.running !== false, socket_path: s.socket,
        })),
      }));
      process.exit(0);
    }
    const session = state.sessions.main;
    const livePanes = () => session.panes.filter(p => !p.closed);
    const findPane = id => livePanes().find(p => p.pane_id === id);
    const findAgent = target => livePanes().find(p => p.agent && (p.pane_id === target || p.name === target));
    let result = {};
    if (a[0] === 'pane' && a[1] === 'current') {
      const pane = findPane(process.env.HERDR_PANE_ID);
      if (!pane) fail('pane_not_found', 'current pane not found');
      result = { pane };
    } else if (a[0] === 'agent' && a[1] === 'list') {
      result = { agents: livePanes().filter(p => p.agent) };
    } else if (a[0] === 'pane' && a[1] === 'process-info') {
      const pane = findPane(a[a.indexOf('--pane') + 1]);
      if (!pane) fail('pane_not_found', 'pane not found');
      result = { process_info: {
        shell_pid: pane.pane_id === process.env.HMS_CALLER_PANE ? process.ppid : (pane.shell_pid ?? 999999),
        foreground_cwd: pane.foreground_cwd ?? pane.cwd,
      } };
    } else if (a[0] === 'agent' && a[1] === 'get') {
      const pane = findAgent(a[2]);
      if (!pane) fail('agent_not_found', 'agent not found');
      result = { agent: pane };
    } else if (a[0] === 'pane' && a[1] === 'get') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      result = { pane };
    } else if (a[0] === 'pane' && a[1] === 'read') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      process.stdout.write(pane.screen || '');
      process.exit(0);
    } else if (a[0] === 'pane' && a[1] === 'split') {
      const parent = findPane(a[a.indexOf('--pane') + 1]);
      if (!parent) fail('pane_not_found', 'parent pane not found');
      const cwdIdx = a.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? a[cwdIdx + 1] : parent.cwd;
      const paneId = parent.workspace_id + ':p-split-' + (++session.seq);
      const created = {
        pane_id: paneId, workspace_id: parent.workspace_id, tab_id: parent.tab_id,
        terminal_id: 'term-' + paneId, cwd, foreground_cwd: cwd,
        agent: null, agent_status: 'unknown', closed: false,
      };
      session.panes.push(created);
      save();
      result = { pane: created };
    } else if (a[0] === 'pane' && a[1] === 'run') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      const exe = a[3].split(' ', 1)[0];
      const launch = session.launches?.[exe];
      pane.agent = launch?.agent ?? (exe === 'agy' ? 'agy' : 'mock');
      pane.agent_status = 'idle';
      pane.agent_session = { value: 'sess-' + pane.pane_id };
      pane.agent_model = { value: launch?.model ?? 'observed-model' };
      pane.agent_effort = { value: launch?.effort ?? 'high' };
      save();
      result = { ok: true };
    } else if (a[0] === 'agent' && a[1] === 'rename') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      pane.name = a[3];
      save();
      result = { ok: true };
    } else if (a[0] === 'agent' && a[1] === 'prompt') {
      const pane = findAgent(a[2]);
      if (!pane) fail('agent_not_found', 'agent not found');
      if (pane.agent_status === 'blocked') fail('agent_blocked', 'agent_blocked');
      if (pane.reject_prompt) fail('agent_not_found', 'prompt rejected');
      if (pane.delay_prompt) {
        pane.delayed_input = a[3];
        save();
        fail('timeout', 'prompt timed out during dispatch');
      }
      if (!pane.drop_prompt) {
        const firstPrompt = !(pane.prompts?.length);
        (pane.prompts ??= []).push(a[3]);
        if (!pane.agent_session || (firstPrompt && pane.agent === 'agy' && pane.agent_session.value.startsWith('sess-'))) {
          pane.agent_session = { value: (pane.agent === 'agy' ? 'agy-conv-' : 'conv-') + pane.pane_id };
        }
        appendPromptInput(${JSON.stringify(dir)}, pane.agent, pane.agent_session.value, a[3], {
          queued: pane.agent_status === 'working', codexResponseItem: pane.codex_response_item,
        });
        save();
      }
      result = { type: 'agent_prompted' };
    } else if (a[0] === 'pane' && a[1] === 'close') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      pane.closed = true;
      save();
      result = { closed: pane.pane_id };
    }
    console.log(JSON.stringify({ result }));`, { mode: 0o755 });

  // Fake agy binary on PATH so snapshotTable does not complain about missing executable.
  fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const config = path.join(project, '.agents/herdr/routing.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({
    schemaVersion: 6,
    active: true,
    tools: {
      mock: {
        interactive: [process.execPath, agentScript, '{model}', '{effort}'],
        headless: [process.execPath, agentScript, '{model}', '{effort}', '{prompt}'],
        model: ['--model', '{value}'],
        effort: ['--effort', '{value}'],
        metadata: 'codex',
      },
    },
    roles: {
      secretary: { tool: 'current', model: 'inherit', effort: 'inherit', carrier: 'current' },
      grill: { tool: 'mock', model: 'grill-model', effort: 'high', carrier: 'herdr' },
      pm: { tool: 'mock', model: 'pm-model', effort: 'high', carrier: 'herdr' },
      ...roles,
    },
  }));

  const baseEnv = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HERDR_ENV: '1',
    HOME: dir,
    XDG_STATE_HOME: path.join(dir, 'state'),
    HERDR_SOCKET_PATH: socket,
  };
  for (const key of ['HERDR_SESSION', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'CODEX_THREAD_ID', 'CLAUDE_SESSION_ID', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    delete baseEnv[key];
  }

  const runScript = (script, args, { pane, expected = 0, input, cwd = project, withProject = true, raw = false, extraEnv = {} } = {}) => {
    const env = { ...baseEnv, ...(pane ? { HERDR_PANE_ID: pane, HMS_CALLER_PANE: pane } : {}), ...extraEnv };
    const fullArgs = withProject ? [...args, '--project', project] : args;
    const res = spawnSync(process.execPath, [script, ...fullArgs], { cwd, env, encoding: 'utf8', input });
    assert.equal(res.status, expected, res.stderr || res.stdout);
    if (raw || expected !== 0) return res;
    return JSON.parse(res.stdout);
  };
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const mutateState = fn => { const s = state(); fn(s); fs.writeFileSync(stateFile, JSON.stringify(s, null, 2)); };
  const calls = () => fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const clearCalls = () => fs.rmSync(callsFile, { force: true });

  return { dir, project, config, socket, runScript, runHms: (a, o) => runScript(hms, a, o), runTr: (a, o) => runScript(translatorCli, a, o), state, mutateState, calls, clearCalls };
}

test('通过技能目录软链接调用 HMS 会执行入口', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hms-symlink-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [linkSkill(dir, hms), '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^hms — Herdr 角色调度/);
});

test('通过技能目录软链接调用翻译者可发送新译文、回传旧编号并查询各自状态', t => {
  const source = 'w1:p-source';
  const translator = 'w1:p-translator';
  const f = tabFixture(t, {
    panes: [
      { pane_id: source, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-source', agent: 'codex', agent_status: 'idle',
        codex_response_item: true },
      { pane_id: translator, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-translator', agent: 'agy', agent_status: 'idle' },
    ],
  });
  linkSkill(f.dir, hms);
  const linked = linkSkill(f.dir, translatorCli);

  f.runTr(['register'], { pane: translator });
  const tabsDir = path.join(f.dir, 'state', 'hms', 'tabs');
  const tabFile = path.join(tabsDir, fs.readdirSync(tabsDir)[0]);
  const stored = JSON.parse(fs.readFileSync(tabFile, 'utf8'));
  stored.nextSenderNum = 2;
  stored.senders['term-source'] = {
    num: 1, pane: source, terminal: 'term-source', label: 'codex', tool: 'codex', status: 'waiting_reply',
  };
  fs.writeFileSync(tabFile, JSON.stringify(stored));

  const sent = f.runScript(linked, ['send', '--message', '后续结果'], { pane: source });
  assert.equal(sent.delivered, true);
  assert.equal(sent.messageNum, 2);
  assert.equal(sent.sourceNum, 2);
  assert.equal(sent.translatorPane, translator);

  const result = f.runScript(linked, ['reply', '--to', '#1'], { pane: translator, input: '同意', raw: true });
  assert.ok(result.stdout, 'reply 缺少投递回执');
  const reply = JSON.parse(result.stdout);
  assert.equal(reply.delivered, true);
  assert.equal(reply.toNum, 1);
  assert.equal(reply.toPane, source);
  assert.deepEqual(f.state().sessions.main.panes.find(p => p.pane_id === source).prompts, [
    `[来自用户（经翻译者转述，回复译文 #1）]\n[HMS_DELIVERY ${reply.deliveryId}]\n同意`,
  ]);

  const tab = f.runScript(linked, ['tab'], { pane: translator });
  assert.deepEqual(tab.senders.map(s => [s.num, s.status]), [[1, 'replied'], [2, 'waiting_reply']]);
  const sourceSummary = tab.panes.find(p => p.pane === source);
  assert.equal(sourceSummary.senderNum, 2);
  assert.equal(sourceSummary.senderStatus, 'waiting_reply');
});

test('translator 默认不启用，挂载 herdr-translator 时自动联动核对、单例派工并跨阶段保留', t => {
  const f = tabFixture(t, {
    panes: [
      { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-sec', agent: 'codex', agent_status: 'idle', agent_session: { value: 'sec-sess' } },
      { pane_id: 'w1:p99', workspace_id: 'w1', tab_id: 'w1:t2', terminal_id: 'term-other', agent: 'codex', agent_status: 'idle' },
    ],
  });

  // 1. herdr-setup 表单包含 translator，且不挂载 herdr-translator 时默认不启用 translator。
  const form = spawnSync(process.execPath, [setup, 'form', '--project', f.project], { encoding: 'utf8' });
  assert.equal(form.status, 0, form.stderr);
  assert.match(form.stdout, /\| translator \|/);

  const grillOnly = f.runHms(['init', '--on', 'grill', '--confirmed', '只要 grill'], { pane: 'w1:p1' });
  const tabInit = f.runHms(['tab'], { pane: 'w1:p1' });
  assert.equal(tabInit.translator, null);
  assert.equal(tabInit.panes.length, 1);
  assert.equal(tabInit.panes[0].role, 'secretary');
  assert.equal(tabInit.panes[0].source, 'hms');

  // 2. 给 pm 挂载 herdr-translator 但尚未配置 translator 时，resolve 自动拉入 translator 并提示补配或手动开启。
  const missing = f.runHms(['resolve', '--on', 'pm', '--set', 'pm.skills=herdr-translator'], { pane: 'w1:p1', expected: 2, raw: true });
  assert.match(missing.stdout, /\| translator \|.*\| 待填写 \|.*\| herdr-translator \|/);
  assert.match(missing.stderr, /\$herdr-setup[\s\S]*\$herdr-translator/);

  // 显式 --off translator 时不再强制要求 translator。
  const optedOut = f.runHms(['resolve', '--on', 'pm', '--set', 'pm.skills=herdr-translator', '--off', 'translator'], { pane: 'w1:p1', raw: true });
  assert.doesNotMatch(optedOut.stdout, /待填写/);

  // 3. 通过 herdr-setup 配置 translator（不限工具，此处用 agy 别名 → gemini）。
  const apply = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], {
    input: JSON.stringify({ roles: { translator: { tool: 'agy', model: 'default' } } }), encoding: 'utf8',
  });
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(JSON.parse(fs.readFileSync(f.config, 'utf8')).roles.translator.tool, 'gemini');
  assert.equal(JSON.parse(fs.readFileSync(f.config, 'utf8')).roles.translator.carrier, 'herdr');

  // 4. 联动启用 grill + pm（挂载 herdr-translator）→ 自动把 translator 纳入本轮核对并派唯一单例。
  const round = f.runHms(['init', '--title', '翻译联动', '--on', 'grill', '--set', 'grill.skills=herdr-translator', '--confirmed', '确认'], { pane: 'w1:p1' });
  const tr = f.runHms(['spawn', 'translator', '--context', round.context, '--task', 'translate', '--prompt', '待命翻译'], { pane: 'w1:p1' });
  assert.equal(tr.reused, false);
  assert.equal(tr.recorded, true);
  assert.equal(tr.tool, 'gemini');
  const trPane = f.state().sessions.main.panes.find(p => p.pane_id === tr.pane);
  assert.match(trPane.prompts[0], /\$herdr-translator/);
  assert.match(trPane.prompts[0], /严禁修改文件/);
  assert.ok(fs.readFileSync(round.record, 'utf8').includes('translator（面向用户的通俗转译与回复回传）'));

  // 再次 spawn translator 复用同一单例面板，不新增分屏。
  f.clearCalls();
  const trAgain = f.runHms(['spawn', 'translator', '--context', round.context, '--task', 'translate-2', '--prompt', '继续待命'], { pane: 'w1:p1' });
  assert.equal(trAgain.reused, true);
  assert.equal(trAgain.pane, tr.pane);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));

  // grill 结束后关闭 grill，再进入 pm 阶段：translator 跨阶段继续保留且 hms tab 零上报可见所有身份。
  const grill = f.runHms(['spawn', 'grill', '--context', round.context, '--task', 'g1', '--prompt', '需求对齐'], { pane: 'w1:p1' });
  const updated = f.runHms(['record', 'update', '--context', round.context, '--on', 'pm', '--set', 'pm.skills=herdr-translator', '--confirmed', '进入开发'], { pane: 'w1:p1' });
  const pm = f.runHms(['spawn', 'pm', '--context', updated.context, '--task', 'p1', '--prompt', '开始开发'], { pane: 'w1:p1' });
  f.runHms(['close', grill.address], { pane: 'w1:p1' });

  const tabDuringDev = f.runHms(['tab'], { pane: 'w1:p1' });
  assert.equal(tabDuringDev.translator.pane, tr.pane);
  assert.equal(tabDuringDev.translator.source, 'hms');
  assert.deepEqual(tabDuringDev.panes.map(p => [p.pane, p.role, p.source]), [
    ['w1:p1', 'secretary', 'hms'],
    [tr.pane, 'translator', 'hms'],
    [pm.pane, 'pm', 'hms'],
  ]);

  // 整轮结束由秘书关闭自己启动的 translator，同时清理标签页状态。
  f.runHms(['close', tr.address], { pane: 'w1:p1' });
  const tabAfterClose = f.runHms(['tab'], { pane: 'w1:p1' });
  assert.equal(tabAfterClose.translator, null);
});

test('手动打开的翻译者登记后被 HMS 直接复用，且作为借用面板不被 HMS 关闭', t => {
  const f = tabFixture(t, {
    panes: [
      { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-sec', agent: 'codex', agent_status: 'idle', agent_session: { value: 'sec-sess' } },
      { pane_id: 'w1:p9', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-agy', agent: 'agy', agent_status: 'idle', agent_session: { value: 'agy-sess' } },
      { pane_id: 'w1:p8', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-agy2', agent: 'agy', agent_status: 'idle', agent_session: { value: 'agy2-sess' } },
    ],
  });

  // 手动打开的 agy 登记一次，重复登记幂等；另一面板未带 --replace 拒绝抢占，带 --replace 可接管。
  const reg = f.runTr(['register'], { pane: 'w1:p9', withProject: false });
  assert.equal(reg.registered, true);
  assert.equal(reg.alreadyRegistered, false);
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p9').name, 'hms-translator-w1-p9');
  assert.equal(f.runTr(['register'], { pane: 'w1:p9', withProject: false }).alreadyRegistered, true);
  assert.match(f.runTr(['register'], { pane: 'w1:p8', expected: 1, withProject: false }).stderr, /已有翻译者面板 w1:p9/);
  const takeover = f.runTr(['register', '--replace'], { pane: 'w1:p8', withProject: false });
  assert.equal(takeover.replaced, 'w1:p9');
  // 切回 w1:p9
  f.runTr(['register', '--replace'], { pane: 'w1:p9', withProject: false });

  // 项目未配置 translator，但同 tab 已有手动翻译者 → resolve 直接通过并显示复用提示！
  const resolved = f.runHms(['resolve', '--on', 'pm', '--set', 'pm.skills=herdr-translator'], { pane: 'w1:p1', raw: true });
  assert.match(resolved.stdout, /复用同标签页（w1:p9）/);
  assert.match(resolved.stdout, /手动打开，HMS 不关闭/);

  const round = f.runHms(['init', '--title', '复用手动翻译者', '--on', 'pm', '--set', 'pm.skills=herdr-translator', '--confirmed', '确认'], { pane: 'w1:p1' });
  f.clearCalls();
  const reused = f.runHms(['spawn', 'translator', '--context', round.context, '--task', 't', '--prompt', '待命'], { pane: 'w1:p1' });
  assert.equal(reused.reused, true);
  assert.equal(reused.borrowed, true);
  assert.equal(reused.pane, 'w1:p9');
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));

  // 借用面板不带 --takeover 拒绝关闭。
  assert.match(f.runHms(['close', reused.address], { pane: 'w1:p1', expected: 1 }).stderr, /借用面板保留/);
});

test('每条译文独立编号并回传对应的回复，同一面板有多条待回复时要求指定编号', t => {
  const f = tabFixture(t, {
    launches: { [process.execPath]: { agent: 'codex' } },
    panes: [
      { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-sec', agent: 'codex', agent_status: 'idle', agent_session: { value: 'sec-sess' } },
      { pane_id: 'w1:p-manual', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-manual', agent: 'codex', agent_status: 'idle', name: 'my-codex' },
      { pane_id: 'w1:p-agy', workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-agy', agent: 'agy', agent_status: 'idle', agent_session: { value: 'agy-sess' } },
      { pane_id: 'w1:p-other-tab', workspace_id: 'w1', tab_id: 'w1:t2', terminal_id: 'term-other', agent: 'codex', agent_status: 'idle' },
    ],
  });

  // 尚未有翻译者时发送失败且不自动分屏。
  f.clearCalls();
  assert.match(f.runTr(['send', '--message', '测试降级'], { pane: 'w1:p-manual', expected: 1, withProject: false }).stderr, /未找到翻译者面板/);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));

  // 注册手动翻译者，并由 HMS 派出 grill 和 pm。
  f.runTr(['register'], { pane: 'w1:p-agy', withProject: false });
  const round = f.runHms(['init', '--title', '多对一', '--on', 'grill,pm', '--confirmed', '确认'], { pane: 'w1:p1' });
  const grill = f.runHms(['spawn', 'grill', '--context', round.context, '--task', 'g1', '--prompt', '开始访谈'], { pane: 'w1:p1' });
  const pm = f.runHms(['spawn', 'pm', '--context', round.context, '--task', 'p1', '--prompt', '开始调度'], { pane: 'w1:p1' });

  // 翻译者不能发给自己。
  assert.match(f.runTr(['send', '--message', '自发'], { pane: 'w1:p-agy', expected: 1, withProject: false }).stderr, /不能向自己发送/);

  // grill 连续发言时，两条消息都保留各自的编号和状态。
  const s1 = f.runTr(['send', '--kind', 'grill', '--status', 'waiting_reply', '--message', 'Q1: 选方案 A 还是 B？'], { pane: grill.pane, withProject: false });
  assert.equal(s1.messageNum, 1);
  assert.equal(s1.sourceRole, 'grill');
  assert.equal(s1.translatorPane, 'w1:p-agy');
  assert.equal(s1.translatorDisplay, 'w1:p-agy（翻译者）');
  assert.equal(s1.sourceDisplay, `${grill.pane}（grill）`);

  const s2 = f.runTr(['send', '--status', 'waiting_reply'], { pane: pm.pane, input: '已完成票 #1，含 `code`\n等待确认合并', withProject: false });
  assert.equal(s2.messageNum, 2);
  assert.equal(s2.sourceRole, 'pm');

  const s1Again = f.runTr(['send', '--kind', 'grill', '--status', 'waiting_reply', '--message', '补充 Q2'], { pane: grill.pane, withProject: false });
  assert.equal(s1Again.messageNum, 3);

  const s3 = f.runTr(['send', '--kind', 'retroactive', '--status', 'waiting_reply', '--message', '上一轮看不懂的输出'], { pane: 'w1:p-manual', withProject: false });
  assert.equal(s3.messageNum, 4);
  assert.equal(s3.sourceLabel, 'my-codex');

  const agyPrompts = f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p-agy').prompts;
  assert.equal(agyPrompts.length, 4);
  assert.match(agyPrompts[0], /\[HERDR_TRANSLATE_IN\][\s\S]*message_num: #1[\s\S]*source_role: grill[\s\S]*status: 等待回复[\s\S]*Q1: 选方案 A 还是 B？/);
  assert.match(agyPrompts[1], /message_num: #2[\s\S]*source_role: pm[\s\S]*已完成票 #1，含 `code`/);
  assert.match(agyPrompts[2], /message_num: #3[\s\S]*source_num: #3[\s\S]*source_pane: .*\n[\s\S]*补充 Q2/);
  assert.match(agyPrompts[3], /message_num: #4[\s\S]*source_label: my-codex[\s\S]*kind: retroactive/);

  // 多条译文待回复时，用身份或面板筛选也可能匹配多条。
  assert.match(f.runTr(['reply', '--message', '同意'], { pane: 'w1:p-agy', expected: 1, withProject: false }).stderr, /多条消息在等待回复/);
  assert.match(f.runTr(['reply', '--to', 'grill', '--message', '同意'], { pane: 'w1:p-agy', expected: 1, withProject: false }).stderr, /#1[\s\S]*#3/);
  assert.match(f.runTr(['reply', '--to', grill.pane, '--message', '同意'], { pane: 'w1:p-agy', expected: 1, withProject: false }).stderr, /#1[\s\S]*#3/);

  // 先回新一条 grill 消息，第一条仍等待回复。随后按身份回第一条。
  const newer = f.runTr(['reply', '--to', '#3', '--message', '先答 Q2'], { pane: 'w1:p-agy', withProject: false });
  assert.equal(newer.toPane, grill.pane);
  assert.equal(newer.toDisplay, `${grill.pane}（grill）`);
  assert.equal(newer.toNum, 3);
  assert.deepEqual(f.runTr(['tab'], { pane: 'w1:p-agy' }).senders.map(s => [s.num, s.status]), [
    [1, 'waiting_reply'], [2, 'waiting_reply'], [3, 'replied'], [4, 'waiting_reply'],
  ]);
  const r2 = f.runTr(['reply', '--to', '#2'], { pane: 'w1:p-agy', input: '可以合并', withProject: false });
  assert.equal(r2.toPane, pm.pane);
  const r1 = f.runTr(['reply', '--to', 'grill', '--message', '选方案 A'], { pane: 'w1:p-agy', withProject: false });
  assert.equal(r1.toPane, grill.pane);
  assert.equal(r1.toNum, 1);
  const r3 = f.runTr(['reply', '--message', '懂了，继续'], { pane: 'w1:p-agy', withProject: false });
  assert.equal(r3.toPane, 'w1:p-manual');
  assert.equal(r3.toDisplay, 'w1:p-manual');
  assert.equal(r3.toNum, 4);

  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === pm.pane).prompts.at(-1), `[来自用户（经翻译者转述，回复译文 #2）]\n[HMS_DELIVERY ${r2.deliveryId}]\n可以合并`);
  assert.deepEqual(f.state().sessions.main.panes.find(p => p.pane_id === grill.pane).prompts.slice(-2), [
    `[来自用户（经翻译者转述，回复译文 #3）]\n[HMS_DELIVERY ${newer.deliveryId}]\n先答 Q2`,
    `[来自用户（经翻译者转述，回复译文 #1）]\n[HMS_DELIVERY ${r1.deliveryId}]\n选方案 A`,
  ]);
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p-manual').prompts.at(-1), `[来自用户（经翻译者转述，回复译文 #4）]\n[HMS_DELIVERY ${r3.deliveryId}]\n懂了，继续`);

  // 翻译者 blocked 时发信明确报错；目标面板 terminal_id 变更时回传拒绝防错投。
  f.mutateState(s => {
    s.sessions.main.panes.find(p => p.pane_id === 'w1:p-agy').agent_status = 'blocked';
    s.sessions.main.panes.find(p => p.pane_id === 'w1:p-manual').terminal_id = 'term-replaced';
  });
  assert.match(f.runTr(['send', '--message', '阻塞测试'], { pane: pm.pane, expected: 1, withProject: false }).stderr, /blocked/);
  assert.match(f.runTr(['reply', '--to', '#4', '--message', '不应送达'], { pane: 'w1:p-agy', expected: 1, withProject: false }).stderr, /找不到编号 #4|会话身份已变更/);
});

test('Herdr 拒绝待译消息时不产生待回复记录，重试后以新编号登记', t => {
  const source = 'w1:p-source';
  const translator = 'w1:p-translator';
  const f = tabFixture(t, {
    panes: [
      { pane_id: source, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-source', agent: 'codex', agent_status: 'idle' },
      { pane_id: translator, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-translator', agent: 'agy', agent_status: 'idle', reject_prompt: true },
    ],
  });
  f.runTr(['register'], { pane: translator });

  const failed = f.runTr(['send', '--message', '结果汇报'], { pane: source, expected: 1 });
  assert.match(failed.stderr, /prompt rejected/);
  assert.equal(failed.stdout, '');
  assert.deepEqual(f.runTr(['tab'], { pane: translator }).senders, []);

  f.mutateState(s => { s.sessions.main.panes.find(p => p.pane_id === translator).reject_prompt = false; });
  const retry = f.runTr(['send', '--status', 'completed', '--message', '结果汇报'], { pane: source });
  assert.equal(retry.delivered, true);
  assert.equal(retry.messageNum, 2);
  assert.deepEqual(f.runTr(['tab'], { pane: translator }).senders.map(s => [s.num, s.status]), [[2, 'completed']]);
});

test('Herdr 接受回复但目标输入为空时保持待回复', t => {
  const source = 'w1:p-source';
  const translator = 'w1:p-translator';
  const f = tabFixture(t, {
    panes: [
      { pane_id: source, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-source', agent: 'agy', agent_status: 'idle', drop_prompt: true },
      { pane_id: translator, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-translator', agent: 'agy', agent_status: 'idle' },
    ],
  });
  f.runTr(['register'], { pane: translator });
  const sent = f.runTr(['send', '--message', '测试提问'], { pane: source });
  assert.deepEqual(f.state().sessions.main.panes.find(p => p.pane_id === source).prompts, undefined);

  const reply = f.runTr(['reply', '--to', String(sent.messageNum), '--message', '无业务探针'], { pane: translator });
  assert.equal(reply.delivered, false);
  assert.equal(reply.submitted, true);
  assert.equal(reply.deliveryStatus, 'unconfirmed');
  assert.match(reply.note, /尚未确认/);
  assert.deepEqual(f.state().sessions.main.panes.find(p => p.pane_id === source).prompts, undefined);
  assert.equal(f.runTr(['tab'], { pane: translator }).senders[0].status, 'waiting_reply');
});

test('agy 查询窗口显示为空闲时先阻止写入，支持窄面板折行，关闭后原命令可发送', t => {
  const source = 'w1:p-source';
  const translator = 'w1:p-translator';
  const f = tabFixture(t, {
    panes: [
      { pane_id: source, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-source', agent: 'codex', agent_status: 'idle' },
      { pane_id: translator, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-translator', agent: 'agy', agent_status: 'done',
        screen: 'Context usage\n  (1–27 of 30 lines)\n\n  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close\n? for shortcuts' },
    ],
  });
  f.runTr(['register'], { pane: translator });
  f.clearCalls();
  const args = ['send', '--message', '无业务探针'];
  const verifyBlocked = () => {
    const blocked = f.runTr(args, { pane: source, expected: 1 });
    assert.match(blocked.stderr, /w1:p-translator（翻译者）.*查询窗口.*Esc/);
  };
  verifyBlocked();
  f.mutateState(s => {
    const pane = s.sessions.main.panes.find(p => p.pane_id === translator);
    pane.agent_status = 'idle';
    pane.screen = '  ↑/↓ Scroll · pgup/pgdown Pa\nge\nctrl+end Bottom · ctrl+home T\nop\nesc Close\n● 0 active   Ctx 3%';
  });
  verifyBlocked();
  f.mutateState(s => {
    const pane = s.sessions.main.panes.find(p => p.pane_id === translator);
    pane.screen = '  ↑/↓ Scroll\n  pgup/pgdown P\n  ctrl+end Bott\n  ctrl+home Top\n  esc Close\nCtx 3%';
  });
  verifyBlocked();
  assert.ok(!f.calls().some(c => c.args[0] === 'agent' && c.args[1] === 'prompt'));
  f.mutateState(s => { s.sessions.main.panes.find(p => p.pane_id === translator).screen = '> '; });
  const sent = f.runTr(args, { pane: source });
  assert.equal(sent.delivered, true);
  assert.equal(sent.translatorDisplay, 'w1:p-translator（翻译者）');
  assert.equal(f.calls().filter(c => c.args[0] === 'agent' && c.args[1] === 'prompt').length, 1);
});

test('忙时按目标会话的队列确认，超时晚到后核对原回复且只提交一次', t => {
  const source = 'w1:p-source';
  const translator = 'w1:p-translator';
  const f = tabFixture(t, {
    panes: [
      { pane_id: source, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-source', agent: 'claude', agent_status: 'working', agent_session: { value: 'source-session' } },
      { pane_id: translator, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-translator', agent: 'agy', agent_status: 'idle' },
    ],
  });
  f.runTr(['register'], { pane: translator });
  f.runTr(['send', '--message', '队列测试'], { pane: source });
  f.clearCalls();
  const queued = f.runTr(['reply', '--to', '1', '--message', '无业务探针一'], { pane: translator });
  assert.equal(queued.delivered, true);
  assert.equal(queued.evidence, 'claude-input');
  assert.equal(queued.targetSessionId, 'source-session');
  assert.ok(!f.calls().find(c => c.args[0] === 'agent' && c.args[1] === 'prompt').args.includes('--wait'));

  f.runTr(['send', '--message', '超时测试'], { pane: source });
  f.mutateState(s => {
    const pane = s.sessions.main.panes.find(p => p.pane_id === source);
    pane.agent_status = 'idle';
    pane.delay_prompt = true;
  });
  f.clearCalls();
  const args = ['reply', '--to', '2', '--message', '无业务探针二'];
  const timedOut = f.runTr(args, { pane: translator });
  assert.equal(timedOut.deliveryStatus, 'unconfirmed');
  assert.equal(timedOut.submitError, 'timeout');
  const late = f.state().sessions.main.panes.find(p => p.pane_id === source).delayed_input;
  appendPromptInput(f.dir, 'claude', 'different-session', late, { queued: true });
  appendPromptInput(f.dir, 'claude', 'source-session', late, { time: 0 });
  appendPromptInput(f.dir, 'claude', 'source-session', `引用旧内容\n${late}`);
  const wrongSession = f.runTr(args, { pane: translator });
  assert.equal(wrongSession.delivered, false);
  assert.equal(wrongSession.deliveryId, timedOut.deliveryId);
  assert.equal(f.runTr(['tab'], { pane: translator }).senders[1].status, 'waiting_reply');
  appendPromptInput(f.dir, 'claude', 'source-session', late);
  const renewed = f.runTr(args, { pane: translator });
  assert.equal(renewed.delivered, true);
  assert.equal(renewed.deliveryId, timedOut.deliveryId);
  assert.equal(renewed.reused, true);
  assert.equal(f.runTr(['tab'], { pane: translator }).senders[1].status, 'replied');
  assert.equal(f.calls().filter(c => c.args[0] === 'agent' && c.args[1] === 'prompt').length, 1);
});

test('收到迟到的待译消息后可按原编号回复，发件方复查不会重发或覆盖回复状态', t => {
  const source = 'w1:p-source';
  const translator = 'w1:p-translator';
  const f = tabFixture(t, {
    panes: [
      { pane_id: source, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-source', agent: 'codex', agent_status: 'idle', agent_session: { value: 'source-native' } },
      { pane_id: translator, workspace_id: 'w1', tab_id: 'w1:t1', terminal_id: 'term-translator', agent: 'agy', agent_status: 'idle',
        agent_session: { value: 'target-native' }, delay_prompt: true },
    ],
  });
  f.runTr(['register'], { pane: translator });
  const args = ['send', '--kind', 'grill', '--message', '迟到的探针提问'];
  const sent = f.runTr(args, { pane: source });
  assert.equal(sent.delivered, false);
  assert.equal(sent.submitError, 'timeout');
  assert.deepEqual(f.runTr(['tab'], { pane: translator }).senders, []);

  const input = f.state().sessions.main.panes.find(p => p.pane_id === translator).delayed_input;
  appendPromptInput(f.dir, 'agy', 'target-native', input);
  const reply = f.runTr(['reply', '--to', String(sent.messageNum), '--message', '迟到探针的回复'], { pane: translator });
  assert.equal(reply.delivered, true);
  const rechecked = f.runTr(args, { pane: source });
  assert.equal(rechecked.deliveryId, sent.deliveryId);
  assert.equal(rechecked.delivered, true);
  assert.equal(rechecked.reused, true);
  assert.equal(f.runTr(['tab'], { pane: translator }).senders[0].status, 'replied');
  assert.equal(f.calls().filter(c => c.args[0] === 'agent' && c.args[1] === 'prompt' && c.args[2] === translator).length, 1);
});

test('秘书纯路由边界与领域术语表已落地', () => {
  const secretaryRole = fs.readFileSync(path.join(skillsDir, 'herdr-mattpocock-skills/roles/secretary.md'), 'utf8');
  const glossary = fs.readFileSync(path.join(repoRoot, 'GLOSSARY.md'), 'utf8');
  const translatorSkill = fs.readFileSync(path.join(skillsDir, 'herdr-translator/SKILL.md'), 'utf8');
  assert.match(secretaryRole, /默认禁止读取项目源代码/);
  assert.match(glossary, /翻译者（`translator`）/);
  assert.match(glossary, /默认不读取或分析项目代码/);
  assert.match(translatorSkill, /持续翻译模式/);
  assert.match(translatorSkill, /\[HERDR_TRANSLATE_IN\]/);
});
