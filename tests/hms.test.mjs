import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { executionMetadata, makeSnapshot, renderPatch, stamp } from '../skills/herdr-mattpocock-skills/scripts/hms.mjs';
import { commandProblems } from '../skills/herdr-mattpocock-skills/scripts/routing.mjs';
import { pendingReports, stateFile } from '../skills/herdr-mattpocock-skills/scripts/store.mjs';
import { appendPromptInput } from './fixtures/prompt-history.mjs';

const skillsDir = fileURLToPath(new URL('../skills/', import.meta.url));
const hms = path.join(skillsDir, 'herdr-mattpocock-skills/scripts/hms.mjs');
const setup = path.join(skillsDir, 'herdr-setup/scripts/setup.mjs');
const legacyHeader = '| 会话 ID | Agent 工具 | 实际模型 | 思考等级 |';
const identityHeader = `${legacyHeader} 身份 |`;
const header = `${identityHeader} 执行方式 |`;
const secretaryRow = '| main-session | codex | host-model | max | secretary（用户指令与团队通信） | 显式 |';
const teamStart = `${header}\n| --- | --- | --- | --- | --- | --- |\n${secretaryRow}\n`;
const files = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]).sort();
const teamFiles = (f, record) => [f.config, record, stateFile(f.project), path.join(path.dirname(stateFile(f.project)), '.gitignore')].sort();
const refFile = (env, id) => {
  assert.match(id, /^(ctx|hms):[A-Za-z0-9_-]{12}$/);
  return path.join(env.XDG_STATE_HOME, 'hms', 'refs', id.replace(':', '-') + '.json');
};
const loadRef = (env, id) => JSON.parse(fs.readFileSync(refFile(env, id), 'utf8'));

function fixture(t, { tool = {}, role = {}, output, fail = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hms-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(project);
  fs.mkdirSync(bin);
  const socket = path.join(dir, 'herdr-default.sock');
  const agent = path.join(dir, 'agent.mjs');
  fs.writeFileSync(agent, output ?? `console.log(JSON.stringify({type:'thread.started',thread_id:'anonymous-session'}));
    console.log(JSON.stringify({type:'turn_context',payload:{model:'actual-model',effort:'high'}}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:process.argv.at(-1)}}));
    process.exit(${fail ? 7 : 0});`);
  const calls = path.join(dir, 'herdr-calls.jsonl');
  fs.writeFileSync(path.join(bin, 'herdr'), `#!${process.execPath}
    import fs from 'node:fs';
    import { appendPromptInput } from ${JSON.stringify(new URL('./fixtures/prompt-history.mjs', import.meta.url).href)};
    const a = process.argv.slice(2);
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a)+'\\n');
    if (a[0] === 'session' && a[1] === 'list') {
      console.log(JSON.stringify({sessions:[{name:'default',default:true,running:true,socket_path:${JSON.stringify(socket)}}]}));
      process.exit(0);
    }
    let result = {};
    if (a[0] === 'pane' && a[1] === 'current') result = {pane:{pane_id:process.env.HERDR_PANE_ID||'w1:other',workspace_id:'w1',tab_id:'w1:tab-other',terminal_id:'term-other',agent:'codex',agent_status:'idle'}};
    if (a[0] === 'agent' && a[1] === 'list') result = {agents:[
      {pane_id:'w1:parent',workspace_id:'w1',tab_id:'w1:tab-parent',terminal_id:'term-parent',agent:'codex',agent_status:'idle',agent_session:{value:'main-session'},agent_model:{value:'host-model'},agent_effort:{value:'max'}},
      {pane_id:'w1:other',workspace_id:'w1',tab_id:'w1:tab-other',terminal_id:'term-other',agent:'codex',agent_status:'idle'},
    ]};
    if (a[0] === 'pane' && a[1] === 'process-info' && a[3] === 'w1:parent') result = {process_info:{shell_pid:process.ppid}};
    if (a[0] === 'pane' && a[1] === 'process-info' && a[3] === 'w1:child') {
      result = {process_info:{foreground_processes:[{pid:Number(process.env.HMS_TEST_CHILD_PID)}]}};
    }
    if (a[0] === 'pane' && a[1] === 'read') {
      const previousReads = fs.readFileSync(${JSON.stringify(calls)}, 'utf8').split('\\n')
        .filter(line => line.startsWith('["pane","read","w1:child",')).length;
      console.log(previousReads > 1 ? (process.env.HMS_TEST_CODEX_FOOTER ?? '') : '');
      process.exit(0);
    }
    if (a[0] === 'pane' && a[1] === 'run' && process.env.HMS_TEST_FAIL_START) process.exit(1);
    if (a[0] === 'agent' && a[1] === 'prompt' && a[2] === 'w1:child' && a.includes('--wait') && process.env.HMS_TEST_STALLED) {
      console.error(JSON.stringify({error:{code:'agent_prompt_stalled',message:'no first prompt activity'}}));
      process.exit(1);
    }
    if (a[0] === 'agent' && a[1] === 'prompt') {
      if (a[2] === 'w1:parent') {
        appendPromptInput(${JSON.stringify(dir)}, 'codex', 'main-session', a[3]);
      }
      result = {type:'agent_prompted'};
    }
    if (a[0] === 'agent' && a[1] === 'get') {
      if (a[2] !== 'w1:child' && a[2] !== 'w1:parent') process.exit(1);
      if (a[2] === 'w1:child' && process.env.HMS_TEST_FAIL_START) process.exit(1);
      const child = a[2] === 'w1:child';
      result = {agent:{agent:child ? (process.env.HMS_TEST_CHILD_AGENT || 'mock') : 'codex',
        agent_status:child ? (process.env.HMS_TEST_CHILD_STATUS || 'idle') : 'idle',pane_id:a[2],workspace_id:'w1',tab_id:'w1:tab-parent',
        terminal_id:child ? 'term-child' : 'term-parent',
        agent_session:child && process.env.HMS_TEST_NO_HERDR_ID ? undefined : {value:child ? 'visible-session' : 'main-session'},
        agent_model:{value:child ? 'observed-model' : 'host-model'},agent_effort:{value:child ? 'high' : 'max'}}};
    }
    if (a[0] === 'pane' && a[1] === 'split') result = {pane:{pane_id:'w1:child',workspace_id:'w1',tab_id:'w1:tab-parent',terminal_id:'term-child'}};
    if (a[0] === 'tab' && a[1] === 'create') result = {root_pane:'w1:child',tab:{tab_id:'w1:tab'}};
    console.log(JSON.stringify({result}));`, { mode: 0o755 });
  const config = path.join(project, '.agents/herdr/routing.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({
    active: true, defaultMode: 'complex', docsDir: 'legacy-session', runDir: 'legacy-runtime',
    tools: { mock: { interactive: [process.execPath, agent, '{model}', '{effort}'], headless: [process.execPath, agent, '{model}', '{effort}', '{prompt}'],
      model: ['--model', '{value}'], effort: ['--effort', '{value}'], metadata: 'codex', ...tool } },
    roles: {
      secretary: { tool: 'current', model: 'inherit', effort: 'inherit', carrier: 'current' },
      searcher: { tool: 'mock', model: 'requested-alias', effort: 'max', carrier: 'background', ...role },
      frontend: { tool: 'mock', model: 'requested-alias', effort: 'max', carrier: 'herdr', place: 'tab' },
      pm: { tool: 'mock', model: 'requested-alias', effort: 'max', carrier: 'herdr' },
    },
  }));
  const env = { ...process.env, HOME: dir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HERDR_ENV: '1', XDG_STATE_HOME: path.join(dir, 'state'),
    HERDR_SOCKET_PATH: socket, HERDR_PANE_ID: 'w1:other', HERDR_WORKSPACE_ID: 'w1', CODEX_THREAD_ID: 'main-session' };
  delete env.HERDR_SESSION;
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  const command = args => [hms, ...args, '--project', project];
  const run = (args, expected = 0) => {
    const res = spawnSync(process.execPath, command(args), { cwd: project, env, encoding: 'utf8' });
    assert.equal(res.status, expected, res.stderr || res.stdout);
    return expected === 0 || res.stdout ? JSON.parse(res.stdout) : res;
  };
  const init = (extra = []) => run(['init', '--title', '排障信息',
    '--host', 'codex', '--host-model', 'host-model', '--host-effort', 'max', '--session-id', 'main-session', ...extra]);
  const team = (extra = []) => init(['--mode', 'complex', ...extra]);
  const read = r => {
    const index = fs.readFileSync(r.record, 'utf8');
    return index.slice(index.indexOf(header));
  };
  const sent = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { dir, project, agent, config, calls, socket, env, command, run, init, team, read, sent, ref: id => loadRef(env, id) };
}

test('每轮团队只有一份含执行方式的会话索引，确认与参数预览沿用此表', t => {
  const f = fixture(t);
  const r = f.team();
  assert.match(path.basename(r.record), /^\d{8}-\d{6}-排障信息\.md$/);
  assert.equal(path.dirname(r.record), path.join(f.project, '.agents/herdr/session'));
  assert.equal(f.read(r), teamStart);
  assert.match(r.round, /^rnd:[A-Za-z0-9_-]{12}$/);
  const index = fs.readFileSync(r.record, 'utf8');
  assert.equal(index, `# HMS 会话索引\n\n轮次 \`${r.round}\`\n\n${teamStart}`);
  assert.equal(fs.readFileSync(stateFile(f.project)).subarray(0, 16).toString(), 'SQLite format 3\u0000');
  const confirmed = f.run(['record', 'confirm', '--context', r.context, '--confirmed', '同意当前配置']);
  assert.equal(confirmed.record, r.record);
  assert.notEqual(confirmed.context, r.context);
  assert.equal(f.ref(r.context).confirmed, false);
  assert.equal(f.ref(confirmed.context).confirmed, true);
  f.run(['argv', 'searcher', '--context', confirmed.context, '--headless']);
  assert.deepEqual(files(f.project), teamFiles(f, r.record));
  fs.unlinkSync(r.record);
  assert.equal(f.run(['ls', '--round', r.round]).context, confirmed.context);
  assert.equal(fs.readFileSync(r.record, 'utf8'), index);
});

test('短 context 跨工作目录读取同一快照，缺失的短 ID 在派工前报错', t => {
  const f = fixture(t);
  const { context } = f.init(['--on', 'frontend', '--confirmed', '核对配置']);
  const snap = f.ref(context);
  const oldContext = Buffer.from(JSON.stringify(snap)).toString('base64url');
  assert.equal(f.run(['record', 'init', '--context', oldContext]).context, context);

  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  config.roles.frontend.model = 'changed-model';
  fs.writeFileSync(f.config, JSON.stringify(config));
  const elsewhere = spawnSync(process.execPath, [hms, 'argv', 'frontend', '--context', context], {
    cwd: f.dir, env: f.env, encoding: 'utf8',
  });
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
  assert.equal(JSON.parse(elsewhere.stdout).model, snap.roleConfig.frontend.model);

  const missingContext = 'ctx:xxxxxxxxxxxx';
  const missingPane = 'hms:xxxxxxxxxxxx';
  fs.rmSync(f.calls, { force: true });
  const spawn = args => f.run(['spawn', 'frontend', '--task', 'short-id', '--prompt', '测试', ...args], 1);
  assert.match(spawn(['--context', missingContext]).stderr, /找不到 HMS 短 ID ctx:/);
  assert.match(spawn(['--context', context, '--parent', missingPane]).stderr, /找不到 HMS 短 ID hms:/);
  assert.match(f.run(['prompt', missingPane, '--prompt', '测试'], 1).stderr, /找不到 HMS 短 ID hms:/);
  assert.deepEqual(f.sent(), []);
});

test('本地状态无法写入时，团队初始化不留下无法引用的会话表', t => {
  const f = fixture(t);
  fs.writeFileSync(f.env.XDG_STATE_HOME, '状态目录不可用');
  f.run(['init', '--mode', 'complex', '--title', '无法初始化'], 1);
  assert.deepEqual(files(f.project), [f.config]);
});

test('Codex 的旧路由与旧 context 均启动 codex，重复 setup 保留保存的路由', t => {
  const f = fixture(t);
  const wrapper = 'project-codex-wrapper';
  const bin = path.join(f.dir, 'bin');
  fs.writeFileSync(path.join(bin, wrapper), `#!${process.execPath}\nprocess.exit(97);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-test-session' }));
  `, { mode: 0o755 });
  const { tools: { codex } } = JSON.parse(fs.readFileSync(path.join(skillsDir, 'herdr-setup/templates/routing.json'), 'utf8'));
  const oldAdapter = {
    ...codex,
    preferredExecutables: { codex: wrapper },
    fallbackExecutables: [wrapper],
    aliases: [wrapper],
    options: { headless: { headless: [wrapper, ...codex.headless.slice(1)] } },
  };
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  config.schemaVersion = 6;
  config.tools.codex = oldAdapter;
  config.roles.frontend.tool = wrapper;
  config.roles.searcher.tool = wrapper;
  fs.writeFileSync(f.config, JSON.stringify(config));

  const { context } = f.team();
  const snapshot = f.ref(context);
  assert.equal(snapshot.roleConfig.frontend.tool, 'codex');
  assert.ok(!JSON.stringify(snapshot.tools.codex).includes(wrapper));
  const legacyContext = Buffer.from(JSON.stringify({
    ...snapshot,
    tools: { ...snapshot.tools, codex: oldAdapter },
    roleConfig: config.roles,
  })).toString('base64url');
  for (const token of [context, legacyContext]) {
    assert.deepEqual(f.run(['argv', 'frontend', '--context', token]).argv,
      ['codex', '--model', 'requested-alias', '-c', 'model_reasoning_effort="max"']);
    assert.deepEqual(f.run(['argv', 'searcher', '--headless', '--context', token]).argv.slice(0, 2), ['codex', 'exec']);
  }
  const result = f.run(['run', 'searcher', '--context', legacyContext, '--task', '回归测试', '--prompt', '测试']);
  assert.equal(result.sessionId, 'codex-test-session');

  const previous = fs.readFileSync(f.config, 'utf8');
  const saved = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], {
    input: '{"roles":{}}', encoding: 'utf8',
  });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(fs.readFileSync(f.config, 'utf8'), previous);
});

test('setup 回显已有路由，补填缺失身份时保留未激活配置及闲置适配', t => {
  const f = fixture(t);
  const previous = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  previous.active = false;
  previous.schemaVersion = 5;
  previous.tools.unused = { interactive: ['custom-cli'], options: { headless: { env: { PROFILE: 'custom' } } } };
  previous.roles.reviewer = { inherit: 'searcher', carrier: 'auto', enabled: false };
  fs.writeFileSync(f.config, JSON.stringify(previous));

  const form = spawnSync(process.execPath, [setup, 'form', '--project', f.project], { encoding: 'utf8' });
  assert.equal(form.status, 0, form.stderr);
  assert.ok(form.stdout.includes('| frontend | — | mock | requested-alias | max |'));
  assert.ok(form.stdout.includes('| reviewer（停用） | — | 同 searcher | 同 searcher | 同 searcher |'));
  assert.ok(form.stdout.includes('| prototype | — |  |  |  |'));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config, 'utf8')), previous);

  const input = JSON.stringify({ roles: { 'prototype': { tool: 'mock', model: 'spec-model' } } });
  const apply = () => {
    const result = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], { input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  apply();
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config, 'utf8')), {
    ...previous, active: true, roles: {
      ...previous.roles,
      'prototype': { tool: 'mock', model: 'spec-model', effort: 'high', carrier: 'herdr' },
    },
  });
  const time = new Date('2000-01-01T00:00:00Z');
  fs.utimesSync(f.config, time, time);
  apply();
  assert.equal(fs.statSync(f.config).mtimeMs, time.valueOf());
  assert.deepEqual(files(f.project), [f.config]);
});

test('从路由模板启用一个身份时，其余空行可保留待填', t => {
  const f = fixture(t);
  const template = fs.readFileSync(path.join(skillsDir, 'herdr-setup/templates/routing.json'), 'utf8');
  fs.writeFileSync(f.config, template);
  const result = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], {
    input: JSON.stringify({ roles: { frontend: { tool: 'claude', model: 'frontend-model' } } }), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const { roles, tools } = JSON.parse(template);
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  assert.deepEqual(config.roles['prototype'], roles['prototype']);
  assert.deepEqual(config.tools, tools);
  assert.equal(f.run(['config']).active, true);
  const { context } = f.init();
  assert.equal(f.run(['argv', 'frontend', '--context', context]).model, 'frontend-model');
  assert.equal(Object.hasOwn(f.ref(context).roleConfig, 'prototype'), false);
});

test('grill 默认由用户选一位，多人访谈和旧的无主名单都需点名主 grill', t => {
  const f = fixture(t);
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  config.roles = { secretary: config.roles.secretary, grill: { ...config.roles.frontend, skills: ['fixture-review'] } };
  fs.writeFileSync(f.config, JSON.stringify(config));
  const unconfirmed = f.init(['--mode', 'simple', '--on', 'grill']);
  assert.match(f.run(['spawn', 'grill', '--context', unconfirmed.context, '--task', 'q1', '--prompt', '访谈'], 1).stderr, /用户选择 grill/);
  const legacy = f.init(['--on', 'grill', '--confirmed', '单模型']);
  const candidates = {
    codex: { tool: 'mock', model: 'model-one', effort: 'max' },
    claude: { tool: 'claude', model: 'model-two', effort: 'high' },
    other: { tool: 'mock', model: 'model-three', effort: 'high' },
  };
  const applied = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], {
    input: JSON.stringify({ roles: { grill: { candidates } } }), encoding: 'utf8',
  });
  assert.equal(applied.status, 0, applied.stderr);
  const saved = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  assert.deepEqual(saved.roles.grill.candidates.claude, { ...candidates.claude, tool: 'claude-code' });
  assert.deepEqual(saved.roles.grill.skills, ['fixture-review']);
  assert.equal(saved.roles.grill.tool, undefined);
  assert.equal(saved.roles.grill.selected, undefined);
  assert.ok(saved.tools['claude-code']);
  assert.equal(f.run(['config']).active, true);
  const form = spawnSync(process.execPath, [setup, 'form', 'grill', '--project', f.project], { encoding: 'utf8' });
  assert.equal(form.status, 0, form.stderr);
  assert.match(form.stdout, /\| grill \| codex \| mock \| model-one \| max/);
  assert.match(form.stdout, /\| grill \| claude \| claude-code \| model-two \| high/);

  const preview = spawnSync(process.execPath, f.command(['resolve', '--on', 'grill']), { cwd: f.project, env: f.env, encoding: 'utf8' });
  assert.equal(preview.status, 2);
  assert.match(preview.stdout, /\| grill \| other \|.*默认一位，待用户选择/);
  assert.match(preview.stderr, /grill.selected/);
  assert.match(f.run(['init', '--on', 'grill', '--confirmed', '未指定候选'], 1).stderr, /grill.selected/);
  const selection = 'grill.selected=claude,codex';
  const incomplete = f.run(['resolve', '--on', 'grill', '--set', selection, '--json'], 2);
  assert.equal(incomplete.roles.grill.contact, undefined);
  assert.equal(incomplete.roles.grill.tool, undefined);
  assert.match(f.run(['init', '--on', 'grill', '--set', selection, '--confirmed', '启用两位'], 1).stderr, /grill.contact.*主 grill/);
  const lead = 'grill.contact=claude';
  assert.match(f.run(['init', '--mode', 'simple', '--on', 'grill', '--set', selection, '--set', lead, '--confirmed', '启用两位'], 1).stderr, /--mode complex/);
  const team = f.init(['--on', 'grill', '--set', selection, '--set', lead, '--confirmed', 'Claude 负责提问']);
  assert.deepEqual(f.ref(team.context).roleConfig.grill.selected, ['claude', 'codex']);
  assert.equal(f.ref(team.context).roleConfig.grill.contact, 'claude');
  const old = f.ref(team.context);
  delete old.roleConfig.grill.contact;
  const oldContext = Buffer.from(JSON.stringify(old)).toString('base64url');
  assert.match(f.run(['spawn', 'grill', '--context', oldContext, '--task', 'q1', '--prompt', '调研'], 1).stderr, /grill.contact/);
  assert.match(f.run(['argv', 'grill', '--candidate', 'codex', '--context', oldContext], 1).stderr, /grill.contact/);
  const repaired = f.run(['record', 'update', '--context', oldContext, '--set', lead, '--confirmed', 'Claude 负责提问']);
  assert.equal(f.ref(repaired.context).roleConfig.grill.contact, 'claude');
  const primary = f.run(['argv', 'grill', '--context', team.context]);
  const review = f.run(['argv', 'grill', '--context', team.context, '--candidate', 'codex']);
  assert.deepEqual([primary.candidate, primary.review, primary.tool, primary.model], ['claude', false, 'claude-code', 'model-two']);
  assert.deepEqual([review.candidate, review.review, review.tool, review.model], ['codex', true, 'mock', 'model-one']);
  assert.match(f.run(['argv', 'grill', '--context', team.context, '--candidate', 'other'], 1).stderr, /未在本轮启用/);
  assert.match(f.run(['resolve', '--on', 'grill', '--set', 'grill.selected=claude,claude'], 1).stderr, /互不重复/);
  assert.match(f.run(['record', 'update', '--context', team.context, '--set', 'grill.selected=other'], 1).stderr, /缺少 --confirmed/);
  const single = f.run(['record', 'update', '--context', team.context, '--set', 'grill.selected=other', '--confirmed', '只选 other']);
  const solo = f.run(['argv', 'grill', '--context', single.context]);
  assert.deepEqual([solo.candidate, solo.review], ['other', false]);
  const upgraded = f.run(['record', 'update', '--context', legacy.context, '--on', 'grill', '--set', selection, '--set', lead, '--confirmed', '改为两位']);
  assert.deepEqual(f.ref(upgraded.context).roleConfig.grill.selected, ['claude', 'codex']);
  assert.equal(f.ref(legacy.context).roleConfig.grill.model, config.roles.grill.model);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config, 'utf8')), saved);
});

test('单套 grill 可在本轮新增候选并单独变更对接人和模型', t => {
  const f = fixture(t);
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  const original = { tool: 'mock', model: 'original', effort: 'max' };
  config.roles.grill = { ...original, carrier: 'herdr', skills: ['fixture-review'] };
  fs.writeFileSync(f.config, JSON.stringify(config));
  const candidates = { codex: original, agy: { tool: 'agy', model: 'neon', effort: 'xhigh' } };
  const routeFlags = ['--on', 'grill', '--set', 'grill.contact=agy', '--set', 'grill.selected=codex,agy',
    '--set', `grill.candidates=${JSON.stringify(candidates, null, 2)}`];
  const preview = spawnSync(process.execPath, f.command(['resolve', ...routeFlags]), { cwd: f.project, env: f.env, encoding: 'utf8' });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /\| grill \| agy \|.*gemini \| neon \| xhigh \|.*主 grill（对接用户）/);
  assert.match(preview.stdout, /\| grill \| codex \|.*original \| max \|.*从 grill（回报 agy）/);
  assert.match(f.run(['init', ...routeFlags, '--set', 'grill.contact=unused', '--confirmed', '不在名单'], 1).stderr, /grill.contact.*本轮启用/);
  const { context } = f.init([...routeFlags, '--confirmed', 'agy 对接，codex 参与调研']);
  assert.equal(f.ref(context).roleConfig.grill.contact, 'agy');
  assert.deepEqual(f.ref(context).roleConfig.grill.skills, ['fixture-review']);

  const change = ['--set', 'grill.contact=codex', '--set', `grill.candidates=${JSON.stringify({ codex: { ...original, model: 'adjusted' } })}`];
  const update = ['record', 'update', '--context', context, ...change];
  assert.match(f.run(update, 1).stderr, /缺少 --confirmed/);
  const updated = f.run([...update, '--confirmed', 'codex 用 adjusted 并接手对接']);
  const primary = f.run(['argv', 'grill', '--context', updated.context]);
  assert.deepEqual([primary.candidate, primary.review, primary.model], ['codex', false, 'adjusted']);
  assert.equal(f.run(['argv', 'grill', '--context', updated.context, '--candidate', 'agy']).model, 'neon');
  assert.equal(f.run(['argv', 'grill', '--context', context]).candidate, 'agy');
  const single = f.run(['record', 'update', '--context', updated.context, '--set', 'grill.selected=agy', '--confirmed', '只留 agy']);
  assert.equal(f.run(['argv', 'grill', '--context', single.context]).candidate, 'agy');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config, 'utf8')), config);
});

test('开工时为自定义身份指定多个技能，派工时按本轮选择引用', t => {
  const f = fixture(t);
  const role = 'custom-panel';
  const skills = ['fixture-a', 'fixture-b'];
  const config = JSON.parse(fs.readFileSync(f.config, 'utf8'));
  const binding = config.roles.frontend;
  config.roles = { secretary: config.roles.secretary, grill: binding };
  const original = JSON.stringify(config);
  fs.writeFileSync(f.config, original);
  const apply = roles => {
    const result = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], {
      input: JSON.stringify({ roles }), encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  };
  const preview = (context, names) => spawnSync(process.execPath,
    f.command(['resolve', '--context', context, '--on', names]), { cwd: f.project, env: f.env, encoding: 'utf8' });

  const secretary = f.init(['--confirmed', '启用 HMS']);
  assert.equal(f.ref(secretary.context).scoped, true);
  assert.deepEqual(f.ref(secretary.context).required, []);
  assert.match(f.run(['spawn', 'grill', '--context', secretary.context, '--task', '需求', '--prompt', '访谈'], 1).stderr, /核对本阶段/);
  const team = f.init(['--on', 'grill', '--set', `${role}.skills=${skills.join(',')}`, '--confirmed', '确认本轮身份表']);
  assert.deepEqual(f.ref(team.context).required, ['grill']);
  const pending = preview(team.context, role);
  assert.equal(pending.status, 2);
  assert.match(pending.stderr, /herdr-setup/);
  const pendingRow = pending.stdout.split('\n').find(line => line.startsWith(`| ${role} |`));
  assert.ok(pendingRow.includes('待填写') && pendingRow.includes(skills.join(', ')));
  assert.doesNotMatch(pending.stdout, /\| grill \|/);
  assert.equal(fs.readFileSync(f.config, 'utf8'), original);
  assert.equal(f.ref(f.init(['--on', 'grill']).context).roleConfig[role], undefined);

  const defaults = ['fixture-default'];
  apply({ [role]: { skills: defaults } });
  const form = spawnSync(process.execPath, [setup, 'form', role, '--project', f.project], { encoding: 'utf8' });
  assert.equal(form.status, 0, form.stderr);
  assert.ok(form.stdout.split('\n').some(line => line.startsWith(`| ${role} |`) && line.includes(defaults[0])));
  assert.doesNotMatch(form.stdout, /\| (?:pm|grill) \|/);
  apply({ [role]: { tool: binding.tool, model: binding.model }, backend: binding, pm: binding });
  const active = f.run(['record', 'update', '--context', team.context, '--on', role, '--set', `${role}.carrier=herdr`, '--confirmed', '开窗口']);
  assert.deepEqual(active.changed, [role]);
  assert.deepEqual(f.ref(active.context).roleConfig[role].skills, skills);
  const panel = f.run(['spawn', role, '--context', active.context, '--task', '任务', '--prompt', '处理本次任务']);
  assert.ok(panel.delivered);
  const first = f.sent().find(args => args[0] === 'agent' && args[1] === 'prompt' && args[2] === panel.pane)[3];
  assert.ok(first.split('\n').includes(skills.map(name => '$' + name).join(' ')));
  assert.ok(!first.includes('$' + defaults[0]));
  const later = f.init(['--on', role]);
  assert.deepEqual(f.ref(later.context).roleConfig[role].skills, defaults);
  const cleared = f.run(['record', 'update', '--context', active.context, '--set', `${role}.skills=`, '--confirmed', '本轮清空']);
  assert.deepEqual(f.ref(cleared.context).roleConfig[role].skills, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config, 'utf8')).roles[role].skills, defaults);

  const development = preview(active.context, 'backend');
  assert.equal(development.status, 0, development.stderr);
  assert.match(development.stdout, /\| backend \|/);
  assert.match(development.stdout, /\| pm \|/);
  assert.doesNotMatch(development.stdout, /\| grill \|/);
  assert.ok(!development.stdout.includes(`| ${role} |`));
});

test('首次 setup 可先保存技能，补齐首个受派身份再激活', t => {
  const f = fixture(t);
  fs.rmSync(f.config);
  const configure = roles => {
    const result = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], { input: JSON.stringify({ roles }), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  configure({ member: { skills: ['fixture-a'] }, secretary: { skills: ['fixture-b'] } });
  assert.equal(f.run(['config']).active, false);
  configure({ grill: { tool: 'claude', model: 'default' } });
  assert.equal(f.run(['config']).active, true);
  const { context } = f.init(['--on', 'grill']);
  assert.deepEqual(f.ref(context).roleConfig.member.skills, ['fixture-a']);
  assert.deepEqual(f.ref(context).roleConfig.secretary.skills, ['fixture-b']);
});

test('显式面板通过 Herdr 直接收到原文并登记原生 ID，不用派工文件', t => {
  const f = fixture(t);
  const r = f.team(['--confirmed', '同意当前配置']);
  const body = "核实入口\n包含 '引号'、`代码` 和 $(这不是命令)";
  const legacyContext = Buffer.from(JSON.stringify(f.ref(r.context))).toString('base64url');
  const result = f.run(['spawn', 'frontend', '--context', legacyContext, '--name', 'fresh-worker', '--task', '781', '--prompt', body]);
  assert.match(result.address, /^hms:[A-Za-z0-9_-]{12}$/);
  assert.equal(result.sessionId, 'visible-session');
  assert.equal(result.recorded, true);
  assert.equal(result.herdrSocket, f.socket);
  assert.equal(result.workspace, 'w1');
  assert.equal(result.tab, 'w1:tab-parent');
  assert.equal(result.pane, 'w1:child');
  assert.ok(f.sent().some(c => c[0] === 'pane' && c[1] === 'split' && c.includes('w1:parent')));
  assert.ok(!f.sent().some(c => c[0] === 'tab' && c[1] === 'create'));
  const dispatched = f.sent().find(c => c[0] === 'agent' && c[1] === 'prompt');
  assert.ok(dispatched[3].endsWith(body));
  assert.ok(dispatched[3].includes(`--context ${r.context}`));
  assert.match(dispatched[3], /不要自行开关显式面板/);
  assert.match(dispatched[3], /严禁联系秘书代问/);
  assert.match(dispatched[3], /--to hms:[A-Za-z0-9_-]{12}\s/);
  assert.ok(!dispatched[3].includes(legacyContext));
  assert.match(dispatched[3], /纯前端票由你主责/);
  assert.doesNotMatch(dispatched[3], /roles\/frontend\.md/);
  assert.ok(!dispatched[3].includes('读取派工文件'));
  assert.ok(dispatched.includes('--wait') && dispatched.includes('working'));
  assert.ok(f.read(r).includes('| visible-session | mock | observed-model | high | frontend（前端实现） | 显式 |'));
  assert.deepEqual(files(f.project), teamFiles(f, r.record));
});

test('匿名 CLI 成功后登记身份，退出非零时保留诊断和退出码', t => {
  for (const fail of [false, true]) {
    const f = fixture(t, { fail });
    const r = f.team();
    const body = "报告结论直接返回\n保留 '原文'";
    const result = f.run(['run', 'searcher', '--context', r.context, '--task', 'research', '--prompt', body], fail ? 7 : 0);
    assert.equal(result.exit, fail ? 7 : 0);
    assert.equal(result.recorded, !fail);
    assert.ok(result.stdout.includes('anonymous-session'));
    const events = result.stdout.trim().split('\n').map(JSON.parse);
    const prompt = events.at(-1).item.text;
    assert.ok(prompt.endsWith(body));
    assert.match(prompt, /承担搜索、代码探索或 research/);
    assert.doesNotMatch(prompt, /roles\/searcher\.md/);
    const member = '| anonymous-session | mock | actual-model | high | searcher（搜索与研究） | 匿名 |\n';
    assert.equal(f.read(r), teamStart + (fail ? '' : member));
    const tracked = f.run(['ls', '--round', r.round, '--run', result.run]);
    assert.equal(tracked.status, fail ? 'failed' : 'completed');
    assert.equal(tracked.prompt, body);
    assert.deepEqual(files(f.project), teamFiles(f, r.record));
  }
});

test('PM 保留配置确认边界，显式启动失败不登记', t => {
  const f = fixture(t);
  const r = f.team();
  f.run(['spawn', 'pm', '--context', r.context, '--name', 'new-pm', '--task', 'implement', '--prompt', '执行已批准任务'], 1);
  assert.ok(!f.sent().some(c => c[0] === 'pane' && c[1] === 'split'));
  const confirmed = f.run(['record', 'confirm', '--context', r.context, '--confirmed', '同意当前配置']);
  f.env.HMS_TEST_FAIL_START = '1';
  f.run(['spawn', 'pm', '--context', confirmed.context, '--name', 'new-pm', '--task', 'implement', '--prompt', '执行已批准任务'], 1);
  assert.equal(f.read(r), teamStart);
  assert.deepEqual(files(f.project), teamFiles(f, r.record));
});

test('Claude 原生结果记录实际模型映射，未核实的 effort 不冒充实际值', t => {
  for (const failed of [false, true]) {
    const f = fixture(t, { tool: { metadata: 'claude-code' }, output: `console.log(JSON.stringify({
      type:'result',session_id:'claude-session',is_error:${failed},modelUsage:{'deepseek-v4.1-flash':{}}
    }));` });
    const r = f.team();
    const result = f.run(['run', 'searcher', '--context', r.context, '--task', 'claude', '--prompt', '只读']);
    assert.equal(result.recorded, !failed);
    const row = '| claude-session | mock | deepseek-v4.1-flash | 未核实 | searcher（搜索与研究） | 匿名 |\n';
    assert.equal(f.read(r), teamStart + (failed ? '' : row));
  }
});

test('启动失败或没有返回原生 ID 的 CLI 不登记', t => {
  const f = fixture(t, { tool: { headless: ['/nonexistent/hms-agent', '--session-id', '{sessionId}', '{model}', '{effort}', '{prompt}'] } });
  const r = f.team();
  const result = f.run(['run', 'searcher', '--context', r.context, '--task', 'missing', '--prompt', '只读'], 1);
  assert.equal(result.sessionId, null);
  assert.equal(result.recorded, false);
  assert.equal(f.read(r), teamStart);
  assert.deepEqual(files(f.project), teamFiles(f, r.record));
  const idless = fixture(t, { output: "console.log('ok');" });
  const team = idless.team();
  const success = idless.run(['run', 'searcher', '--context', team.context, '--task', 'no-id', '--prompt', '只读']);
  assert.equal(success.exit, 0);
  assert.equal(success.recorded, false);
  assert.equal(idless.read(team), teamStart);
});

test('原生执行和无 run 的会话均可补登记，保留已核实的执行方式', t => {
  const f = fixture(t);
  const r = f.team(['--set', 'reviewer.tool=codex', '--set', 'reviewer.model=host-model', '--set', 'reviewer.carrier=native']);
  const { run } = f.run(['native', 'reviewer', '--context', r.context, '--caller', 'codex', '--task', 'review', '--prompt', '审查']);
  f.run(['record', 'add', '--context', r.context, '--run', run, '--role', 'reviewer', '--tool', 'codex', '--session-id', 'native-session', '--model', 'host-model', '--effort', 'high']);
  assert.equal(f.run(['record', 'add', '--record', r.record, '--tool', 'dsh']).added, false);
  const add = ['record', 'add', '--mode', 'complex', '--record', r.record, '--role', 'searcher', '--tool', 'dsh'];
  assert.equal(f.run(add).added, false);
  assert.equal(f.run([...add, '--session-id', '未取得']).added, false);
  assert.equal(f.run([...add, '--session-id', 'dsh-session']).added, true);
  assert.ok(f.read(r).includes('| native-session | codex | host-model | high | reviewer（审查） | 匿名 |'));
  assert.ok(f.read(r).includes('| dsh-session | dsh | 未核实 | 未核实 | searcher（搜索与研究） | 未核实 |'));
  assert.deepEqual(files(f.project), teamFiles(f, r.record));
});

test('显式面板有 ID 但首条任务没有开始时不登记', t => {
  const f = fixture(t);
  const r = f.team(['--confirmed', '同意当前配置']);
  f.env.HMS_TEST_STALLED = '1';
  const result = f.run(['spawn', 'frontend', '--context', r.context, '--task', 'draft', '--prompt', '测试'], 1);
  assert.match(result.stderr, /无法确认首条任务已开始/);
  assert.equal(f.read(r), teamStart);
  const { runs, sessions } = f.run(['ls', '--round', r.round]);
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0].task, runs[0].startup, runs[0].sessionId], ['draft', 'unconfirmed', null]);
  assert.deepEqual(sessions.map(row => row[0]), ['main-session']);
});

test('启动时等待交互的面板在补发确认后登记一次', t => {
  const f = fixture(t);
  const r = f.team(['--confirmed', '同意当前配置']);
  f.env.HMS_TEST_CHILD_STATUS = 'blocked';
  const pending = f.run(['spawn', 'frontend', '--context', r.context, '--task', 'blocked', '--prompt', '测试']);
  assert.equal(pending.delivered, false);
  assert.equal(pending.recorded, false);
  assert.equal(f.read(r), teamStart);

  delete f.env.HMS_TEST_CHILD_STATUS;
  const sent = f.run(['prompt', pending.address, '--prompt', pending.prompt]);
  assert.equal(sent.recorded, true);
  assert.equal(sent.sessionId, 'visible-session');
  f.run(['prompt', pending.address, '--prompt', '后续问题']);
  assert.equal(f.read(r), teamStart + '| visible-session | mock | observed-model | high | frontend（前端实现） | 显式 |\n');
});

test('面板已有任务活动但无原生 ID 时返回未登记，表中没有占位行', t => {
  const f = fixture(t);
  const r = f.team(['--confirmed', '同意当前配置']);
  f.env.HMS_TEST_NO_HERDR_ID = '1';
  const result = f.run(['spawn', 'frontend', '--context', r.context, '--task', 'no-id', '--prompt', '测试']);
  assert.equal(result.delivered, true);
  assert.equal(result.recorded, false);
  assert.equal(result.sessionId, null);
  assert.equal(f.read(r), teamStart);
});

test('Herdr 未上报 ID 时，Codex 状态栏与 Claude 面板的原生进程记录可以补齐', t => {
  const uuid = '01a1f458-da69-7191-95ee-1a17b52f0b33';
  for (const agent of ['codex', 'claude']) {
    const f = fixture(t);
    const r = f.team(['--confirmed', '同意当前配置']);
    f.env.HMS_TEST_CHILD_AGENT = agent;
    f.env.HMS_TEST_NO_HERDR_ID = '1';
    if (agent === 'codex') {
      f.env.HMS_TEST_CODEX_FOOTER = `  gpt-test · Context 71% left · ${uuid}\n  status`;
    } else {
      f.env.CLAUDE_CONFIG_DIR = path.join(f.dir, 'claude');
      f.env.HMS_TEST_CHILD_PID = String(process.pid);
      const sessions = path.join(f.env.CLAUDE_CONFIG_DIR, 'sessions');
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, `${process.pid}.json`),
        JSON.stringify({ pid: process.pid, sessionId: uuid, kind: 'interactive' }));
    }
    const result = f.run(['spawn', 'frontend', '--context', r.context, '--task', agent, '--prompt', '测试']);
    assert.equal(result.sessionId, uuid);
    assert.equal(result.recorded, true);
    assert.ok(f.read(r).includes(`| ${uuid} | ${agent} | observed-model | high | frontend（前端实现） | 显式 |`));
  }
});

test('派工补发、回报与关闭全部直接走 Herdr，不创建 inbox 或回执', t => {
  const f = fixture(t);
  f.run(['prompt', 'w1:child', '--prompt', '继续核实，不另写报告']);
  const address = 'hms:' + Buffer.from(JSON.stringify({ pane: 'w1:parent', task: '780' })).toString('base64url');
  const receipt = f.run(['notify', '--to', address, '--task', '780', '--role', 'wayfinder', '--status', 'completed', '--summary', '已确认，直接回报']);
  assert.match(f.run(['notify', '--to', address, '--task', '781', '--role', 'wayfinder', '--status', 'completed', '--summary', '错票'], 1).stderr, /不符/);
  f.run(['close', 'w1:child', '--takeover']);
  const prompts = f.sent().filter(c => c[0] === 'agent' && c[1] === 'prompt');
  assert.equal(prompts[0][3], '继续核实，不另写报告');
  assert.equal(prompts[1][3], `HERDR_RESULT task=780 status=completed role=wayfinder summary=已确认，直接回报\n\n[HMS_DELIVERY ${receipt.deliveryId}]`);
  assert.deepEqual(files(f.project), [f.config]);
});

test('回报无法送达时明确失败，不创建回执或擅自关闭子会话', t => {
  const f = fixture(t);
  const result = f.run(['notify', '--to', 'missing-parent', '--task', '780', '--role', 'wayfinder', '--status', 'completed', '--summary', '结果正文'], 1);
  assert.match(result.stderr, /未送达/);
  assert.ok(!f.sent().some(c => c[0] === 'pane' && c[1] === 'close'));
  assert.deepEqual(files(f.project), [f.config]);
});

test('并行调用只追加同一表，跨 worktree 仍使用父任务记录', async t => {
  const f = fixture(t, { output: `console.log(JSON.stringify({type:'thread.started',thread_id:process.argv.at(-1).match(/任务-(\\d+)/)[0]}));` });
  const r = f.team();
  const worktree = path.join(f.dir, 'worktree');
  fs.mkdirSync(worktree);
  await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, f.command(['run', 'searcher', '--context', r.context, '--task', `task-${i}`, '--prompt', `任务-${i}`, '--cwd', worktree]), { cwd: worktree, env: f.env });
    let err = '';
    child.stdout.resume();
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(err)));
  })));
  assert.equal(f.read(r).trim().split('\n').length, 11);
  for (let i = 0; i < 8; i++) assert.ok(f.read(r).includes(`| 任务-${i} |`));
  assert.deepEqual(files(f.project), teamFiles(f, r.record));
  assert.deepEqual(files(worktree), []);
});

test('旧文件通信参数及没有 context 的派工会失败，不创建文件或窗口', t => {
  const f = fixture(t);
  for (const flag of ['write', 'snapshot', 'brief', 'out', 'inbox', 'file']) {
    f.run(['resolve', `--${flag}`, path.join(f.project, 'unexpected.md')], 1);
  }
  f.run(['run', 'searcher', '--task', 'research', '--prompt', '只读'], 1);
  assert.deepEqual(files(f.project), [f.config]);
  assert.deepEqual(f.sent(), []);
});

test('DSH 无头与交互命令均能读取本次启动的补丁，简单模式只保留路由配置', t => {
  const f = fixture(t, { tool: { interactive: [process.execPath, '', '{patch}'], headless: [process.execPath, '', '{patch}', '{prompt}'], patch: {
    flag: '--patch', template: 'provider: {provider}\nmodel: {modelId}\neffort: {effortValue}\n',
  } }, role: { model: 'provider/actual-model' }, output: `import fs from 'node:fs';
    const patch = fs.readFileSync(process.argv[process.argv.indexOf('--patch')+1], 'utf8');
    console.log(JSON.stringify({type:'result',session_id:'dsh-session',result:patch}));` });
  const config = JSON.parse(fs.readFileSync(f.config));
  config.tools.mock.headless[1] = f.agent;
  config.tools.mock.interactive[1] = f.agent;
  for (const role of Object.values(config.roles)) if (role.tool === 'mock') role.model = 'provider/actual-model';
  fs.writeFileSync(f.config, JSON.stringify(config));
  const r = f.init(['--mode', 'simple']);
  const result = f.run(['run', 'searcher', '--context', r.context, '--task', 'patch', '--prompt', '只读']);
  assert.equal(JSON.parse(result.stdout).result, 'provider: provider\nmodel: actual-model\neffort: max\n');
  const preview = f.run(['argv', 'frontend', '--context', r.context]);
  const interactive = spawnSync(preview.argv[0], preview.argv.slice(1), { encoding: 'utf8' });
  assert.equal(interactive.status, 0, interactive.stderr);
  assert.equal(JSON.parse(interactive.stdout).result, 'provider: provider\nmodel: actual-model\neffort: max\n');
  assert.deepEqual(files(f.project), [f.config]);
});

test('只读取原生元数据，不从模型回答中猜测会话和模型', () => {
  assert.deepEqual(executionMetadata(JSON.stringify({ type: 'item.completed', item: { text: 'model: invented\nsession id: invented' } })), {});
  assert.deepEqual(executionMetadata('', 'model: observed\nreasoning effort: high\nsession id: actual-id\n'), {
    model: 'observed', effort: 'high', sessionId: 'actual-id',
  });
});

test('只换 CLI 取项目唯一具体型号，有歧义或无型号就要求补选', () => {
  const tools = { a: {}, b: { aliases: ['bee'] } };
  const roles = { frontend: { tool: 'a', model: 'old' }, reviewer: { tool: 'b', model: 'new' } };
  const options = { sets: ['frontend.tool=bee'] };
  assert.equal(makeSnapshot({ tools, roles }, options).roles.frontend.model, 'new');
  const ambiguous = { ...roles, designer: { tool: 'b', model: 'other' } };
  assert.throws(() => makeSnapshot({ tools, roles: ambiguous }, options), /请用户选一次型号/);
  assert.throws(() => makeSnapshot({ tools, roles: { frontend: roles.frontend } }, options), /项目尚无候选/);
  assert.equal(makeSnapshot({ tools, roles: ambiguous }, { sets: [...options.sets, 'frontend.model=default'] }).roles.frontend.model, 'default');
});

test('归并旧身份时优先显式 grill，其他成员仍可继承原 spec-writer 型号', () => {
  const wayfinder = { tool: 'planner', model: 'discussion', carrier: 'herdr' };
  const writer = { tool: 'writer', model: 'specs', carrier: 'herdr' };
  const roles = { wayfinder, 'spec-writer': writer, reviewer: { inherit: 'spec-writer', carrier: 'auto' } };
  const snapshot = extra => makeSnapshot({ roles: { ...roles, ...extra }, tools: { planner: {}, writer: {} } });
  assert.equal(snapshot().roles.grill.model, 'discussion');
  const updated = snapshot({ grill: { ...wayfinder, model: 'selected' } });
  assert.equal(updated.roles.grill.model, 'selected');
  assert.equal(updated.roles.reviewer.model, 'specs');
  assert.equal(updated.roles['spec-writer'], undefined);
});

test('简单模式的显式、无头、原生调用和补登记均不写成员表', t => {
  const f = fixture(t);
  const simple = f.init(['--mode', 'simple', '--set', 'reviewer.tool=codex', '--set', 'reviewer.model=host-model', '--set', 'reviewer.carrier=native']);
  const task = ['--context', simple.context, '--task', 'simple', '--prompt', '直接返回'];
  assert.equal(simple.record, null);
  assert.equal(f.run(['spawn', 'frontend', ...task]).sessionId, 'visible-session');
  assert.equal(f.run(['run', 'searcher', ...task]).sessionId, 'anonymous-session');
  assert.equal(f.run(['native', 'reviewer', '--caller', 'codex', ...task]).record, null);
  assert.equal(f.run(['record', 'add', '--context', simple.context, '--tool', 'codex', '--session-id', 'native-session']).added, false);
  assert.equal(f.run(['record', 'init', '--context', simple.context]).context, simple.context);
  assert.deepEqual(files(f.project), [f.config]);
});

test('转团队时首次建表，保留临时配置，重试升级复用本团队的表', t => {
  const f = fixture(t);
  const simple = f.init(['--mode', 'simple', '--set', 'frontend.effort=high']);
  const panel = f.run(['spawn', 'frontend', '--context', simple.context, '--task', 'before-team', '--prompt', '前端任务']);
  const promote = ['--context', simple.context, '--mode', 'complex'];
  f.run(['resolve', ...promote, '--json']);
  assert.deepEqual(files(f.project), [f.config]);
  const team = f.run(['record', 'update', ...promote]);
  assert.equal(f.run(['record', 'update', ...promote]).record, team.record);
  const snap = f.ref(team.context);
  assert.equal(team.confirmed, false);
  assert.equal(snap.roleConfig.frontend.effort, 'high');
  assert.deepEqual(snap.previousPanels.frontend, [panel.name]);
  assert.equal(f.run(['record', 'confirm', '--context', team.context, '--on', 'frontend', '--confirmed', '纯前端']).record, team.record);
  assert.match(f.run(['record', 'confirm', '--context', team.context, '--on', 'backend', '--confirmed', '跨端'], 1).stderr, /需要 backend/);
  assert.equal(f.read(team), teamStart);
  assert.deepEqual(files(f.project), teamFiles(f, team.record));
});

test('继续确认和补登旧路径团队表时沿用同一份表', t => {
  const f = fixture(t);
  const simple = f.init(['--mode', 'simple']);
  const promote = ['record', 'update', '--context', simple.context, '--mode', 'complex'];
  const snap = f.ref(simple.context);
  const suffix = crypto.createHash('sha256').update(snap.roundId).digest('hex').slice(0, 12);
  const legacy = path.join(path.dirname(f.config), `${stamp(new Date(snap.createdAt))}-${snap.title}-${suffix}.md`);
  const oldTable = `${legacyHeader}\n| --- | --- | --- | --- |\n| main-session | codex | host-model | max |\n| 未取得 | dsh | 未核实 | 未核实 |\n`;
  fs.writeFileSync(legacy, oldTable);

  const team = f.run(promote);
  assert.equal(team.record, legacy);
  const context = Buffer.from(JSON.stringify(f.ref(team.context))).toString('base64url');
  const confirmed = f.run(['record', 'confirm', '--context', context, '--confirmed', '同意当前配置']);
  assert.equal(confirmed.record, legacy);
  f.run(['record', 'add', '--context', confirmed.context, '--tool', 'codex', '--session-id', 'native-session']);
  assert.equal(f.run(['record', 'add', '--mode', 'complex', '--record', legacy, '--tool', 'dsh']).added, false);
  assert.equal(f.read(team), teamStart + '| native-session | codex | 未核实 | 未核实 | 未核实 | 未核实 |\n');
  assert.deepEqual(f.run(['ls', '--record', legacy]).sessions.map(row => row[0]), ['main-session', 'native-session']);
  assert.deepEqual(files(f.project), teamFiles(f, legacy));
});

test('旧五列索引可导入，重建六列索引时保留已有执行方式', t => {
  const f = fixture(t);
  const dir = path.join(path.dirname(f.config), 'session');
  fs.mkdirSync(dir);
  const previous = path.join(dir, '20261118-000000-旧索引.md');
  fs.writeFileSync(previous, `# HMS 会话索引\n\n轮次 \`rnd:history\`\n\n秘书恢复命令\n\n${identityHeader}\n| --- | --- | --- | --- | --- |\n| history | codex | former-model | high | frontend（前端实现） |\n`);
  const imported = f.run(['ls', '--record', previous]);
  assert.equal(imported.record, previous);
  assert.equal(f.read(imported), `${header}\n| --- | --- | --- | --- | --- | --- |\n| history | codex | former-model | high | frontend（前端实现） | 未核实 |\n`);
  assert.doesNotMatch(fs.readFileSync(previous, 'utf8'), /秘书恢复命令/);

  const record = path.join(dir, '20261118-000001-新索引.md');
  const table = teamStart + '| review | codex | actual-model | high | reviewer（审查） | 匿名 |\n';
  fs.writeFileSync(record, table);
  const { round } = f.run(['ls', '--record', record]);
  fs.unlinkSync(record);
  f.run(['ls', '--round', round]);
  assert.equal(f.read({ record }), table);
});

test('旧简单 context 停止追加历史表，转团队另起一表', t => {
  const f = fixture(t);
  const old = f.ref(f.init(['--mode', 'simple']).context);
  delete old.roundId;
  delete old.title;
  old.schemaVersion = 5;
  old.record = path.join(path.dirname(f.config), '20261118-000000-旧任务.md');
  const history = `${legacyHeader}\n| --- | --- | --- | --- |\n| old-frontend | claude | 实际型号 | high |\n`;
  fs.writeFileSync(old.record, history);
  const args = ['--context', Buffer.from(JSON.stringify(old)).toString('base64url'), '--record', old.record];
  assert.equal(f.run(['record', 'add', ...args, '--tool', 'codex']).added, false);
  assert.equal(f.run(['run', 'searcher', ...args, '--task', 'legacy', '--prompt', '直接返回']).record, null);
  const team = f.run(['record', 'update', ...args, '--mode', 'complex']);
  assert.notEqual(team.record, old.record);
  assert.ok(!f.read(team).includes('old-frontend'));
  assert.equal(fs.readFileSync(old.record, 'utf8'), history);
});

test('dst 的等级覆盖保留默认路由，完整型号作为结构化配置传递', () => {
  const { tools } = JSON.parse(fs.readFileSync(path.join(skillsDir, 'herdr-setup/templates/routing.json')));
  const effortOnly = { model: 'default', effort: 'high' };
  assert.deepEqual(commandProblems(tools.dsh, 'interactive', effortOnly), []);
  const patch = JSON.parse(renderPatch(tools.dsh, effortOnly));
  assert.deepEqual(patch[0].insert[0].config, { reasoningEffort: 'high' });
  const role = { model: 'project/model:b', effort: 'high' };
  assert.deepEqual(JSON.parse(renderPatch(tools.dsh, role, 'headless')), [
    { id: 'agent-default-model', config: { provider: 'project', model: 'model:b', reasoningEffort: 'high' } },
  ]);
  assert.ok(commandProblems(tools.dsh, 'interactive', { ...role, model: 'no-provider' }).length);
});

test('agy 只登记根 conversation_id，普通文本 CLI 的回答不作为身份凭证', () => {
  const printed = JSON.stringify({ conversation_id: 'root', status: 'ok', response: 'model: guess' });
  assert.deepEqual(executionMetadata(printed, '', 'gemini'), { sessionId: 'root' });
  assert.deepEqual(executionMetadata('{"type":"turn_context","payload":{"model":"guess"}}', '', 'goose'), {});
});

function multiSessionFixture(t, { sessions, roles = {}, env: extraEnv = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hms-multi-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(project);
  fs.mkdirSync(bin);
  const sockets = {
    default: path.join(dir, 'herdr-default.sock'),
    main: path.join(dir, 'herdr-main.sock'),
  };
  const agent = path.join(dir, 'agent.mjs');
  fs.writeFileSync(agent, `console.log(JSON.stringify({type:'thread.started',thread_id:'mock-headless'}));`);
  const stateFile = path.join(dir, 'herdr-state.json');
  const callsFile = path.join(dir, 'herdr-calls.jsonl');
  const initialSessions = Object.fromEntries(Object.entries(sessions).map(([name, cfg]) => [name, {
    socket: sockets[name] ?? path.join(dir, `herdr-${name}.sock`),
    running: cfg.running !== false,
    seq: 0,
    splitIds: [...(cfg.splitIds ?? [])],
    launches: cfg.launches,
    panes: cfg.panes.map(p => ({ cwd: project, foreground_cwd: project, closed: false, ...p })),
  }]));
  fs.writeFileSync(stateFile, JSON.stringify({ sessions: initialSessions }, null, 2));
  fs.writeFileSync(path.join(bin, 'herdr'), `#!${process.execPath}
    import fs from 'node:fs';
    import { appendPromptInput } from ${JSON.stringify(new URL('./fixtures/prompt-history.mjs', import.meta.url).href)};
    const stateFile = ${JSON.stringify(stateFile)};
    const callsFile = ${JSON.stringify(callsFile)};
    const a = process.argv.slice(2);
    fs.appendFileSync(callsFile, JSON.stringify({
      socket: process.env.HERDR_SOCKET_PATH ?? null,
      herdrSession: process.env.HERDR_SESSION ?? null,
      args: a,
    }) + '\\n');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    const fail = (code, message) => {
      process.stderr.write(JSON.stringify({ error: { code, message } }) + '\\n');
      process.exit(1);
    };
    if (a[0] === 'session' && a[1] === 'list') {
      console.log(JSON.stringify({
        sessions: Object.entries(state.sessions).map(([name, s]) => ({
          name, default: name === 'default', running: s.running !== false, socket_path: s.socket,
        })),
      }));
      process.exit(0);
    }
    const entries = Object.entries(state.sessions);
    const chosen = process.env.HERDR_SOCKET_PATH
      ? entries.find(([, s]) => s.socket === process.env.HERDR_SOCKET_PATH)
      : process.env.HERDR_SESSION
        ? entries.find(([name]) => name === process.env.HERDR_SESSION)
        : entries.find(([name]) => name === 'default');
    if (!chosen || chosen[1].running === false) fail('session_unavailable', 'session unavailable');
    const [sessionName, session] = chosen;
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
    } else if (a[0] === 'pane' && a[1] === 'list') {
      result = { panes: livePanes() };
    } else if (a[0] === 'pane' && a[1] === 'process-info') {
      const pane = findPane(a[a.indexOf('--pane') + 1]);
      if (!pane) fail('pane_not_found', 'pane not found');
      result = { process_info: {
        shell_pid: pane.matchCaller ? process.ppid : (pane.shell_pid ?? 999999),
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
      const lines = Number(a[a.indexOf('--lines') + 1]);
      const visible = pane.visibleReads?.shift() ?? pane.visible;
      if (pane.visibleReads) save();
      console.log((visible ?? '').split('\\n').slice(-lines).join('\\n'));
      process.exit(0);
    } else if (a[0] === 'pane' && a[1] === 'report-agent-session') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      const option = name => a.includes(name) ? a[a.indexOf(name) + 1] : undefined;
      if (option('--source') === 'herdr:codex' && option('--agent') === pane.agent && !pane.ignoreReport) {
        pane.agent_session = { source: 'herdr:codex', agent: 'codex', kind: 'id', value: option('--agent-session-id') };
        save();
      }
    } else if (a[0] === 'pane' && a[1] === 'split') {
      const parent = findPane(a[a.indexOf('--pane') + 1]);
      if (!parent) fail('pane_not_found', 'parent pane not found');
      const cwdIdx = a.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? a[cwdIdx + 1] : parent.cwd;
      const paneId = session.splitIds.length ? session.splitIds.shift() : parent.workspace_id + ':p-split-' + (++session.seq);
      const created = {
        pane_id: paneId, workspace_id: parent.workspace_id, tab_id: parent.tab_id,
        terminal_id: 'term-' + sessionName + '-' + paneId, cwd, foreground_cwd: cwd,
        agent: null, agent_status: 'unknown', closed: false,
      };
      session.panes.push(created);
      save();
      result = { pane: created };
    } else if (a[0] === 'tab' && a[1] === 'create') {
      result = { root_pane: { pane_id: 'unexpected:tab' }, tab: { tab_id: 'unexpected:t' } };
    } else if (a[0] === 'pane' && a[1] === 'run') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      const launch = session.launches?.[a[3].split(' ', 1)[0]];
      pane.agent = launch?.agent ?? 'codex';
      pane.agent_status = 'idle';
      const words = a[3].split(' ');
      const resumed = words[1] === 'resume' ? words.at(-1) : words[1] === '--resume' ? words[2] : null;
      if (launch?.visible !== undefined) pane.visible = launch.visible;
      else if (resumed || pane.agent !== 'agy') pane.agent_session = { value: resumed ?? ('session-' + sessionName + '-' + pane.pane_id) };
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
      if (pane.blockOnce) {
        pane.blockOnce = false;
        save();
        fail('agent_blocked', 'agent_blocked');
      }
      (pane.prompts ??= []).push(a[3]);
      if (pane.agent === 'agy' && !pane.agent_session) pane.agent_session = { value: 'session-' + sessionName + '-' + pane.pane_id };
      if (!pane.dropInput) appendPromptInput(${JSON.stringify(dir)}, pane.agent, pane.agent_session?.value, a[3], { queued: pane.agent_status === 'working' });
      save();
      result = { type: 'agent_prompted' };
    } else if (a[0] === 'agent' && a[1] === 'wait') {
      const pane = findAgent(a[2]);
      if (pane) { pane.agent_status = 'idle'; save(); }
      result = { status: 'idle' };
    } else if (a[0] === 'pane' && a[1] === 'close') {
      const pane = findPane(a[2]);
      if (!pane) fail('pane_not_found', 'pane not found');
      pane.closed = true;
      save();
      result = { closed: pane.pane_id };
    }
    console.log(JSON.stringify({ result }));`, { mode: 0o755 });

  const config = path.join(project, '.agents/herdr/routing.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({
    active: true,
    tools: {
      mock: {
        interactive: [process.execPath, agent, '{model}', '{effort}'],
        headless: [process.execPath, agent, '{model}', '{effort}', '{prompt}'],
        model: ['--model', '{value}'],
        effort: ['--effort', '{value}'],
        metadata: 'codex',
      },
    },
    roles: {
      secretary: { tool: 'current', model: 'inherit', effort: 'inherit', carrier: 'current' },
      pm: { tool: 'mock', model: 'requested-alias', effort: 'max', carrier: 'herdr', place: 'tab' },
      wayfinder: { tool: 'mock', model: 'requested-alias', effort: 'max', carrier: 'herdr', place: 'split' },
      frontend: { tool: 'mock', model: 'requested-alias', effort: 'max', carrier: 'herdr', place: 'tab' },
      backend: { tool: 'mock', model: 'requested-alias', effort: 'max', carrier: 'herdr', place: 'tab' },
      ...roles,
    },
  }));
  const baseEnv = { ...process.env, HOME: dir, PATH: `${bin}${path.delimiter}${process.env.PATH}`, HERDR_ENV: '1', XDG_STATE_HOME: path.join(dir, 'state') };
  for (const key of ['HERDR_SESSION', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'CODEX_THREAD_ID', 'CLAUDE_SESSION_ID', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    delete baseEnv[key];
  }
  Object.assign(baseEnv, extraEnv);
  const run = (args, { expected = 0, env: overrideEnv = {}, script = hms, input, stderrMatches } = {}) => {
    const merged = { ...baseEnv, ...overrideEnv };
    for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
    const res = spawnSync(process.execPath, [script, ...args, '--project', project], { cwd: project, env: merged, encoding: 'utf8', input });
    assert.equal(res.status, expected, res.stderr || res.stdout);
    if (stderrMatches) assert.match(res.stderr, stderrMatches);
    return expected === 0 || res.stdout ? JSON.parse(res.stdout) : res;
  };
  const calls = () => fs.existsSync(callsFile) ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const clearCalls = () => fs.rmSync(callsFile, { force: true });
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const mutateState = fn => {
    const s = state();
    fn(s);
    fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
  };
  return { dir, project, sockets, run, calls, clearCalls, state, mutateState, ref: id => loadRef(baseEnv, id) };
}

test('同轮补配 grill，规格与工单的回报可交给 PM', t => {
  const secretary = { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-secretary',
    agent: 'codex', agent_status: 'idle', agent_session: { value: 'secretary-thread' }, matchCaller: true };
  const specModel = 'spec-model';
  const f = multiSessionFixture(t, { sessions: { main: {
    panes: [secretary], launches: { claude: { agent: 'claude', model: specModel, effort: 'high' } },
  } } });
  const routing = path.join(f.project, '.agents/herdr/routing.json');
  const config = JSON.parse(fs.readFileSync(routing, 'utf8'));
  delete config.roles.wayfinder;
  fs.writeFileSync(routing, JSON.stringify(config));
  const env = { CODEX_THREAD_ID: 'secretary-thread', HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: secretary.pane_id };
  const team = f.run(['init', '--title', '规格与工单', '--set', 'pm.effort=high'], { env });
  const preview = ['resolve', '--context', team.context, '--on', 'grill', '--json'];
  f.run(preview, { expected: 2, env });
  const temporary = f.run([...preview, '--set', 'grill.tool=mock', '--set', 'grill.model=temporary-model'], { env });
  assert.equal(temporary.roles['grill'].carrier, 'herdr');

  const applied = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], {
    input: JSON.stringify({ roles: { 'grill': { tool: 'claude', model: specModel } } }), encoding: 'utf8',
  });
  assert.equal(applied.status, 0, applied.stderr);
  const updated = f.run(['record', 'update', '--context', team.context, '--on', 'grill', '--confirmed', '确认需求对齐面板'], { env });
  assert.equal(updated.round, team.round);
  assert.equal(updated.record, team.record);
  assert.notEqual(updated.context, team.context);
  assert.equal(f.ref(updated.context).roleConfig.pm.effort, 'high');
  assert.equal(Object.hasOwn(f.ref(team.context).roleConfig, 'grill'), false);

  const task = 'spec-and-tickets';
  const body = '使用 grill-with-docs 在这里和用户确认需求';
  const worker = f.run(['spawn', 'grill', '--context', updated.context, '--task', task, '--prompt', body], { env });
  assert.equal(worker.tool, 'claude-code');
  assert.equal(worker.model, specModel);
  assert.equal(worker.recorded, true);
  const prompt = f.state().sessions.main.panes.find(p => p.pane_id === worker.pane).prompts[0];
  assert.match(prompt, /`to-spec`[\s\S]*`to-tickets`/);
  assert.ok(prompt.endsWith(body));
  assert.ok(prompt.includes(`--context ${updated.context}`));
  assert.ok(fs.readFileSync(team.record, 'utf8').includes(`| ${worker.sessionId} | claude | ${specModel} | high | grill（需求对齐、规格与工单） | 显式 |`));
  const reply = /notify --to (hms:[A-Za-z0-9_-]+)/.exec(prompt)[1];
  const next = '在本会话执行 to-spec 和 to-tickets';
  f.run(['prompt', worker.address, '--prompt', next], { env });
  assert.deepEqual(f.state().sessions.main.panes.find(p => p.pane_id === worker.pane).prompts, [prompt, next]);
  const refs = '规格 .scratch/feature/spec.md，工单 .scratch/feature/issues/';
  const notified = f.run(['notify', '--to', reply, '--task', task, '--role', 'grill', '--status', 'completed', '--summary', refs], { env });
  assert.equal(notified.to, secretary.pane_id);
  assert.equal(notified.silent, true);
  assert.equal(notified.delivered, false);
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === secretary.pane_id).prompts, undefined);
  const result = f.run(['ls', '--round', team.round, '--run', worker.run], { env });
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, refs);

  assert.match(f.run(['spawn', 'pm', '--context', updated.context, '--task', 'implementation', '--prompt', '开发'],
    { expected: 1, env }).stderr, /核对本阶段/);
  const confirmed = f.run(['record', 'update', '--context', updated.context, '--on', 'pm', '--confirmed', '按 implement-spec 开发'], { env });
  const pm = f.run(['spawn', 'pm', '--context', confirmed.context, '--task', 'implement', '--prompt', `执行 implement-spec。${result.summary}`], { env });
  assert.notEqual(pm.pane, worker.pane);
  assert.equal(pm.record, worker.record);
  const pmPrompt = f.state().sessions.main.panes.find(p => p.pane_id === pm.pane).prompts[0];
  assert.match(pmPrompt, /开发期面向用户的业务、技术或行为分歧[\s\S]*直接在本面板/);
  assert.match(pmPrompt, /严禁向秘书发送业务确认请求/);
  assert.match(pmPrompt, /ops spawn \/ .*ops close/);
  assert.ok(pmPrompt.endsWith(`执行 implement-spec。${refs}`));
});

test('普通 Wayfinder 票各开新 grill，原型独立，兼容旧票的路由', t => {
  const wayfinder = { tool: 'codex', model: 'test-grilling-model', effort: 'high', carrier: 'herdr' };
  const frontend = { tool: 'claude-code', model: 'test-prototype-model', effort: 'max', carrier: 'herdr', place: 'tab' };
  const f = multiSessionFixture(t, {
    roles: { wayfinder, frontend, prototype: { ...frontend } },
    sessions: { main: {
      panes: [{ pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-secretary',
        agent: 'codex', agent_status: 'idle', agent_session: { value: 'secretary-thread' }, matchCaller: true }],
      launches: { claude: { ...frontend, agent: 'claude' }, codex: { ...wayfinder, agent: 'codex' } },
    } },
  });
  const { tools } = JSON.parse(fs.readFileSync(path.join(skillsDir, 'herdr-setup/templates/routing.json'), 'utf8'));
  const routing = path.join(f.project, '.agents/herdr/routing.json');
  const config = JSON.parse(fs.readFileSync(routing, 'utf8'));
  Object.assign(config.tools, { codex: tools.codex, 'claude-code': tools['claude-code'] });
  fs.writeFileSync(routing, JSON.stringify(config));
  const env = { CODEX_THREAD_ID: 'secretary-thread', HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: 'w1:p4' };
  const team = f.run(['init', '--mode', 'complex', '--on', 'grill,prototype', '--off', 'frontend', '--confirmed', '确认团队配置',
    '--set', 'frontend.model=round-frontend-model', '--host-model', 'secretary-model', '--host-effort', 'high'], { env });
  const original = f.ref(team.context);
  assert.equal(original.roleConfig.frontend.enabled, false);
  const context = ['--context', team.context];
  const route = ['--route-from', 'frontend'];

  const prototype = f.run(['argv', 'prototype', ...context]);
  assert.equal(f.run(['argv', 'wayfinder', ...context, ...route]).role, 'prototype');
  assert.match(prototype.argv[2], /^[\da-f-]{36}$/);
  assert.deepEqual(prototype.argv, ['claude', '--session-id', prototype.argv[2], '--model', frontend.model, '--effort', frontend.effort]);
  const page = f.run(['spawn', 'prototype', ...context, '--task', 'prototype', '--prompt', '讨论页面交互原型'], { env });

  const grilling = f.run(['argv', 'grill', ...context]);
  assert.deepEqual(grilling.argv, ['codex', '--model', wayfinder.model, '-c', `model_reasoning_effort="${wayfinder.effort}"`]);
  const discussion = f.run(['spawn', 'grill', ...context, '--task', 'grilling', '--prompt', '讨论普通决策票'], { env });

  assert.notEqual(page.pane, discussion.pane);
  const stripGeneratedId = command => command.replace(/--session-id [\da-f-]{36}\b/, '--session-id <id>');
  const launches = f.calls().map(c => c.args).filter(([area, action]) => area === 'pane' && action === 'run');
  assert.deepEqual(launches.map(([, , pane, command]) => [pane, stripGeneratedId(command)]),
    [[page.pane, stripGeneratedId(prototype.shell)], [discussion.pane, grilling.shell]]);
  const table = fs.readFileSync(team.record, 'utf8').split('\n');
  for (const [worker, preview, executable] of [[page, prototype, 'claude'], [discussion, grilling, 'codex']]) {
    const { role, tool, model, effort } = preview;
    const isPrototype = worker === page;
    assert.equal(role, isPrototype ? 'prototype' : 'grill');
    assert.deepEqual([worker.role, worker.tool, worker.model, worker.effort, worker.record, worker.recorded, worker.delivered],
      [role, tool, model, effort, team.record, true, true]);
    assert.ok(table.includes(`| ${worker.sessionId} | ${executable} | ${model} | ${effort} | ${role}（${isPrototype ? '原型验证' : '需求对齐、规格与工单'}） | 显式 |`));
    const pane = f.state().sessions.main.panes.find(p => p.pane_id === worker.pane);
    assert.ok(pane.prompts[0].startsWith(role + ' · '));
    assert.doesNotMatch(pane.prompts[0], /ops spawn grill --discuss|召集所有从 grill/);
    assert.ok(pane.prompts[0].includes(`--context ${team.context}`));
    assert.ok(pane.prompts[0].includes(`--role ${role} --status completed`));
  }
  const nextTicket = f.run(['spawn', 'grill', ...context, '--task', 'map-ticket-2', '--prompt', '使用 wayfinder 处理同一 map 的下一张票'], { env });
  assert.notEqual(nextTicket.pane, discussion.pane);
  assert.notEqual(nextTicket.sessionId, discussion.sessionId);
  const legacy = structuredClone(original);
  legacy.roleConfig.wayfinder = legacy.roleConfig.grill;
  delete legacy.roleConfig.grill;
  delete legacy.roleConfig.prototype;
  delete legacy.scoped;
  legacy.required = ['wayfinder'];
  const legacyRoute = f.run(['argv', 'wayfinder', '--context', Buffer.from(JSON.stringify(legacy)).toString('base64url'), ...route]);
  assert.deepEqual([legacyRoute.role, legacyRoute.model], ['prototype', frontend.model]);
  assert.deepEqual(f.ref(team.context), original);
  assert.deepEqual(fs.readdirSync(path.dirname(team.record)), [path.basename(team.record)]);
});

test('主 grill 与两位从 grill 连续讨论两轮，每次提问都要收齐各自的回报', t => {
  const candidates = {
    codex: { tool: 'codex', model: 'codex-model', effort: 'max' },
    agy: { tool: 'gemini', model: 'agy-model', effort: 'xhigh' },
    spare: { tool: 'codex', model: 'spare-model', effort: 'high' },
  };
  const claude = { tool: 'claude', model: 'claude-model', effort: 'max' };
  const secretary = { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-sec',
    agent: 'codex', agent_status: 'idle', agent_session: { value: 'sec-thread' }, matchCaller: true };
  const f = multiSessionFixture(t, { roles: { grill: { carrier: 'herdr', candidates } }, sessions: {
    main: { panes: [secretary], launches: {
      codex: { ...candidates.codex, agent: 'codex' }, agy: { ...candidates.agy, agent: 'agy' }, claude: { ...claude, agent: 'claude' },
    } },
  } });
  const routing = path.join(f.project, '.agents/herdr/routing.json');
  const config = JSON.parse(fs.readFileSync(routing, 'utf8'));
  const { tools } = JSON.parse(fs.readFileSync(path.join(skillsDir, 'herdr-setup/templates/routing.json'), 'utf8'));
  Object.assign(config.tools, { codex: tools.codex, gemini: tools.gemini });
  fs.writeFileSync(routing, JSON.stringify(config));
  const secEnv = { CODEX_THREAD_ID: 'sec-thread', HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: secretary.pane_id };
  const team = f.run(['init', '--mode', 'complex', '--on', 'grill', '--set', 'grill.selected=codex,agy,claude',
    '--set', 'grill.contact=agy', '--set', `grill.candidates=${JSON.stringify({ claude })}`,
    '--confirmed', 'codex、agy、claude 都开，agy 对接'], { env: secEnv });
  const context = ['--context', team.context];
  const before = f.run(['spawn', 'grill', ...context, '--candidate', 'codex', '--task', 'q1', '--prompt', '调研'], { env: secEnv, expected: 1 });
  assert.match(before.stderr, /回报必须发给本轮主 grill agy/);
  const lead = f.run(['spawn', 'grill', ...context, '--task', 'interview', '--prompt', '需求访谈'], { env: secEnv });
  assert.deepEqual([lead.role, lead.candidate, lead.review, lead.tool, lead.model], ['grill', 'agy', false, 'gemini', 'agy-model']);
  const getPane = pane => f.state().sessions.main.panes.find(p => p.pane_id === pane);
  const primaryPrompt = getPane(lead.pane).prompts[0];
  assert.match(primaryPrompt, /从 grill 有 codex（codex \/ codex-model \/ max）、claude（claude-code \/ claude-model \/ max）/);
  assert.match(primaryPrompt, /从第一次提问起，每轮/);
  assert.match(primaryPrompt, /ops spawn grill --discuss .*--reply-to hms:/);
  assert.match(primaryPrompt, /ready 为 true 且讨论已确定要问的问题后，才向用户提问/);
  const paneEnv = pane => ({ HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: pane });
  const leadEnv = paneEnv(lead.pane);
  const selectCaller = pane => f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === pane; }); });
  selectCaller(lead.pane);
  assert.match(f.run(['ops', 'spawn', 'grill', ...context, '--candidate', 'spare', '--task', 'not-selected', '--prompt', '审查'], { env: leadEnv, expected: 1 }).stderr, /未在本轮启用/);
  const replies = task => f.run(['grill', 'replies', ...context, '--task', task], { env: leadEnv });
  const first = '用户要支持退款。请查已有退款规则，提出需要用户决定的问题。';
  const discuss = ['ops', 'spawn', 'grill', '--discuss', ...context, '--task', 'q1', '--prompt', first];
  assert.match(f.run([...discuss, '--reply-to', 'secretary'], { env: leadEnv, expected: 1 }).stderr, /回报必须发给本轮主 grill/);
  const queued = f.run(discuss, { env: leadEnv });
  assert.equal(queued.count, 2);
  assert.deepEqual(queued.ops.map(op => [op.role, op.candidate, op.review, op.model, op.task]), [
    ['grill', 'codex', true, 'codex-model', 'q1/codex'],
    ['grill', 'claude', true, 'claude-model', 'q1/claude'],
  ]);
  const retry = f.run(discuss, { env: leadEnv });
  assert.deepEqual(retry.ops.map(op => op.op), queued.ops.map(op => op.op));
  assert.ok(retry.ops.every(op => op.deduped));
  assert.equal(replies('q1').ready, false);
  selectCaller(secretary.pane_id);
  const drained = f.run(['ops', 'drain', '--round', team.round], { env: secEnv });
  assert.deepEqual(drained.results.map(result => result.status), ['completed', 'completed']);
  const members = drained.results.map(({ result }) => result);
  assert.equal(new Set([lead.pane, ...members.map(r => r.pane)]).size, 3);
  const replyAddress = prompt => /notify --to (hms:[A-Za-z0-9_-]+)/.exec(prompt)[1];
  for (const [i, member] of members.entries()) {
    const { candidate, model, task } = queued.ops[i];
    assert.deepEqual([member.role, member.candidate, member.review, member.model, member.replyTo], ['grill', candidate, true, model, lead.pane]);
    const prompt = getPane(member.pane).prompts[0];
    assert.ok(prompt.includes(`你是从 grill ${candidate}`));
    assert.match(prompt, /你的主 grill 是 agy，.*hms:/);
    assert.match(prompt, /只读查阅代码、文档及工单/);
    assert.doesNotMatch(prompt, /ops spawn grill --discuss/);
    assert.ok(prompt.endsWith(first));
    assert.ok(f.calls().some(({ args }) => args[0] === 'pane' && args[1] === 'run' && args[2] === member.pane && args[3].includes(`--model ${model}`)));
    selectCaller(member.pane);
    const env = paneEnv(member.pane);
    const notify = ['notify', '--to', replyAddress(prompt), '--task', task, '--role', 'grill', '--status', 'completed', '--summary', `${candidate} 建议确认退款期限`];
    assert.match(f.run([...notify, '--silent'], { env, expected: 1 }).stderr, /从 grill 必须.*主 grill/);
    assert.match(f.run(['send', '--kind', 'grill', '--message', '退款期限？'], {
      env, script: path.join(skillsDir, 'herdr-translator/scripts/translator.mjs'), expected: 1,
    }).stderr, /从 grill.*主 grill/);
    const reported = f.run(notify, { env });
    assert.equal(reported.delivered, true);
    assert.equal(reported.to, lead.pane);
    const result = getPane(lead.pane).prompts.at(-1);
    assert.ok(result.includes(`HERDR_RESULT task=${task} status=completed role=grill candidate=${candidate}`));
    const from = /from=(hms:[\w-]+)/.exec(result)[1];
    assert.equal(f.ref(from).pane, member.pane);
    selectCaller(lead.pane);
    const collected = replies('q1');
    assert.equal(collected.ready, i === members.length - 1);
    assert.equal(collected.replies[i].address, from);
    assert.equal(collected.replies[i].summary, `${candidate} 建议确认退款期限`);
  }
  assert.ok(getPane(secretary.pane_id).prompts.every(prompt => !prompt.includes('HERDR_RESULT')));
  const tab = f.run(['tab', ...context], { env: leadEnv });
  for (const w of [lead, ...members]) assert.ok(tab.panes.some(p => p.pane === w.pane && p.role === 'grill' && p.candidate === w.candidate && p.review === w.review));

  const second = '用户答复退款期限是七天。请查七天的起算时间。';
  f.run(['ops', 'spawn', 'grill', '--discuss', ...context, '--task', 'q2', '--prompt', second], { env: leadEnv });
  assert.deepEqual(replies('q2').replies.map(r => r.status), ['pending', 'pending']);
  selectCaller(secretary.pane_id);
  const next = f.run(['ops', 'drain', '--round', team.round], { env: secEnv });
  for (const [i, { result }] of next.results.entries()) {
    assert.equal(result.reused, true);
    assert.equal(result.pane, members[i].pane);
    assert.notEqual(result.run, members[i].run);
    const prompt = getPane(result.pane).prompts.at(-1);
    assert.ok(prompt.endsWith(second));
    selectCaller(result.pane);
    const notify = ['notify', '--to', replyAddress(prompt), '--task', result.task, '--role', 'grill'];
    f.run([...notify, '--status', 'blocked', '--summary', '待核实支付时间'], { env: paneEnv(result.pane) });
    selectCaller(lead.pane);
    assert.equal(replies('q2').ready, false);
    selectCaller(result.pane);
    f.run([...notify, '--status', 'completed', '--summary', '支付记录有时间戳，建议确认是否从支付起算'], { env: paneEnv(result.pane) });
    const oldReceipt = f.run([...notify, '--status', 'blocked', '--summary', '待核实支付时间'], { env: paneEnv(result.pane) });
    assert.equal(oldReceipt.reused, true);
  }
  selectCaller(lead.pane);
  assert.equal(replies('q2').ready, true);
  assert.equal(replies('q1').replies[0].summary, 'codex 建议确认退款期限');

  // 同组人选也可办理另一张票。同名的第一问单独收回复。
  selectCaller(secretary.pane_id);
  const otherLead = f.run(['spawn', 'grill', ...context, '--task', 'another-ticket', '--prompt', '核对另一张票'], { env: secEnv });
  selectCaller(otherLead.pane);
  const otherEnv = paneEnv(otherLead.pane);
  assert.equal(f.run(['grill', 'replies', ...context, '--task', 'q1'], { env: otherEnv }).ready, false);
  assert.match(f.run([...discuss, '--reply-to', lead.address], { env: otherEnv, expected: 1 }).stderr, /本次访谈的主 grill/);
  const otherBatch = f.run(discuss, { env: otherEnv });
  assert.ok(otherBatch.ops.every(op => !op.deduped));
  selectCaller(secretary.pane_id);
  const otherMembers = f.run(['ops', 'drain', '--round', team.round], { env: secEnv });
  assert.ok(otherMembers.results.every(({ result }) => !result.reused && result.replyTo === otherLead.pane));

  // 旧的草稿派工命令也发给全部从 grill。更换主 grill 后，队列消费时重新核对收件人。
  selectCaller(lead.pane);
  f.run(['ops', 'spawn', 'grill', '--review', ...context, '--task', 'map-v1', '--prompt', '第一版地图'], { env: leadEnv });
  selectCaller(secretary.pane_id);
  f.run(['record', 'update', ...context, '--set', 'grill.contact=codex', '--confirmed', '换 codex 对接'], { env: secEnv });
  const failed = f.run(['ops', 'drain', '--round', team.round], { env: secEnv });
  assert.deepEqual(failed.results.map(r => r.status), ['failed', 'failed']);
  assert.match(failed.results[0].error, /选型已变更/);
  assert.match(failed.results[1].error, /回报必须发给本轮主 grill/);
  assert.match(f.run(['spawn', 'grill', ...context, '--task', 'stale', '--prompt', '访谈'], { env: secEnv, expected: 1 }).stderr, /最新 context/);
  selectCaller(lead.pane);
  assert.match(f.run(discuss, { env: leadEnv, expected: 1 }).stderr, /最新 context/);
  assert.equal(f.calls().filter(c => c.args[0] === 'pane' && c.args[1] === 'split').length, 6);
});

test('重启后秘书恢复 Codex 和 Claude 的未完工会话，原回报地址跟随已核实的发起者', t => {
  const secretary = { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'old-secretary',
    agent: 'codex', agent_status: 'idle', agent_session: { value: 'secretary-thread' }, matchCaller: true };
  const pm = { tool: 'codex', model: 'pm-model', effort: 'high', carrier: 'herdr' };
  const frontend = { tool: 'claude-code', model: 'worker-model', effort: 'max', carrier: 'herdr' };
  const f = multiSessionFixture(t, { roles: { pm, frontend }, sessions: {
    main: { panes: [secretary], launches: { codex: { ...pm, agent: 'codex' }, claude: { ...frontend, agent: 'claude' } } },
    default: { panes: [{ ...secretary, terminal_id: 'decoy', agent_session: { value: 'unrelated-thread' }, matchCaller: false }] },
  } });
  for (const exe of ['codex', 'claude']) fs.writeFileSync(path.join(f.dir, 'bin', exe), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const { tools } = JSON.parse(fs.readFileSync(path.join(skillsDir, 'herdr-setup/templates/routing.json'), 'utf8'));
  const routing = path.join(f.project, '.agents/herdr/routing.json');
  const config = JSON.parse(fs.readFileSync(routing, 'utf8'));
  Object.assign(config.tools, { codex: tools.codex, 'claude-code': tools['claude-code'] });
  fs.writeFileSync(routing, JSON.stringify(config));
  const env = { CODEX_THREAD_ID: 'secretary-thread', HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: secretary.pane_id };
  const team = f.run(['init', '--mode', 'complex', '--title', '重启恢复', '--confirmed', '同意',
    '--set', 'pm.skills=fixture-a', '--set', 'frontend.skills=fixture-b,fixture-c'], { env });
  const spawn = (role, task) => ['spawn', role, '--context', team.context, '--task', task, '--prompt', `处理 ${task}`];
  const parent = f.run(spawn('pm', '协调'), { env });
  const parentEnv = { ...env, HERDR_PANE_ID: parent.pane, CODEX_THREAD_ID: parent.sessionId };
  f.mutateState(s => {
    s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === parent.pane; });
  });
  // 非秘书（PM）直接 spawn 默认被拦，改由 hms ops spawn 入队、秘书 drain 消费且 --reply-to 直绑 PM。
  assert.match(f.run(spawn('frontend', '实现'), { env: parentEnv, expected: 1 }).stderr, /由秘书队列统一消费/);
  f.run(['ops', 'spawn', 'frontend', '--context', team.context, '--task', '实现', '--prompt', '处理 实现'], { env: parentEnv });
  f.run(['ops', 'spawn', 'wayfinder', '--context', team.context, '--task', '已完成', '--prompt', '处理 已完成'], { env: parentEnv });
  f.mutateState(s => {
    s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === secretary.pane_id; });
  });
  const drained = f.run(['ops', 'drain', '--round', team.round], { env });
  assert.equal(drained.processed, 2);
  const child = drained.results[0].result;
  const done = drained.results[1].result;
  assert.equal(child.replyTo, parent.pane);
  assert.equal(done.replyTo, parent.pane);
  const firstPrompt = worker => f.state().sessions.main.panes.find(p => p.pane_id === worker.pane).prompts[0];
  assert.deepEqual(firstPrompt(parent).match(/\$fixture-[abc]/g), ['$fixture-a']);
  assert.deepEqual(firstPrompt(child).match(/\$fixture-[abc]/g), ['$fixture-b', '$fixture-c']);
  assert.doesNotMatch(firstPrompt(done), /\$fixture-/);
  const reply = worker => /notify --to (hms:[A-Za-z0-9_-]+)/.exec(firstPrompt(worker))[1];
  const notify = (worker, status, summary) => ['notify', '--to', reply(worker), '--task', worker.task,
    '--role', worker.role, '--status', status, '--summary', summary, '--wait-ms', '0'];
  const doneNotified = f.run(notify(done, 'completed', '已确认'), { env });
  assert.equal(doneNotified.delivered, true);
  assert.equal(doneNotified.to, parent.pane);

  const afterRestart = { ...secretary, pane_id: 'w1:p9', tab_id: 'w1:t9', terminal_id: 'new-secretary' };
  f.mutateState(s => {
    s.sessions.main.panes.forEach(p => { p.closed = true; });
    s.sessions.main.panes.push(afterRestart);
  });
  const resumedEnv = { ...env, HERDR_PANE_ID: afterRestart.pane_id };
  const resultText = "结果待交接\n含管道 | 和单引号 '";
  const report = notify(child, 'blocked', resultText);
  assert.match(f.run(report, { env: resumedEnv, expected: 1 }).stderr, /未送达/);
  fs.unlinkSync(refFile({ XDG_STATE_HOME: path.join(f.dir, 'state') }, team.context));

  f.clearCalls();
  const recover = ['recover', '--round', team.round];
  const recovered = f.run(recover, { env: resumedEnv });
  assert.equal(recovered.context, team.context);
  assert.deepEqual(recovered.workers.map(w => [w.sessionId, w.state]), [[parent.sessionId, 'resumed'], [child.sessionId, 'resumed']]);
  assert.deepEqual(recovered.manual, []);
  assert.deepEqual(recovered.pendingReports.map(r => [r.run, r.summary]), [[child.run, resultText]]);
  const launches = f.calls().filter(c => c.args[0] === 'pane' && c.args[1] === 'run').map(c => c.args[3]);
  assert.match(launches[0], /^codex resume --model pm-model /);
  assert.ok(launches[0].endsWith(parent.sessionId));
  assert.equal(launches[1], `claude --resume ${child.sessionId} --model worker-model --effort max`);
  assert.ok(!f.calls().some(c => c.args[0] === 'agent' && c.args[1] === 'prompt'));
  const resumedParent = f.ref(recovered.workers[0].address);
  assert.notEqual(resumedParent.pane, parent.pane);
  assert.equal(f.run(report, { env: resumedEnv }).to, resumedParent.pane);
  assert.equal(f.run(report, { env: resumedEnv }).reused, true);
  const prompts = f.state().sessions.main.panes.find(p => p.pane_id === resumedParent.pane).prompts;
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(resultText));

  f.clearCalls();
  const repeated = f.run(recover, { env: resumedEnv });
  assert.deepEqual(repeated.pendingReports, []);
  assert.ok(repeated.workers.every(w => w.state === 'live'));
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));
});

test('手动 Codex 的启动 hook 和 HMS 从实时状态栏核对自身，在共享 app-server 下也只在自己的标签页分屏', t => {
  const mainThread = '01a10000-0000-7000-8000-000000000001';
  const defaultThread = '01a10000-0000-7000-8000-000000000002';
  const footer = (...fields) => `› Ask Codex to do anything\n\n  ${fields.join(' · ')}\n  ← for agents · ? for shortcuts`;
  const defaultFooter = footer('gpt-test', defaultThread, 'Context 71% left');
  const codex = { pane_id: 'w1:p4', workspace_id: 'w1', agent: 'codex', agent_status: 'idle' };
  const f = multiSessionFixture(t, { sessions: {
    default: { panes: [{ ...codex, tab_id: 'w1:t4', terminal_id: 'term-default',
      agent_session: { value: mainThread }, visible: defaultFooter }] },
    main: { panes: [{ ...codex, tab_id: 'w1:t9', terminal_id: 'term-main',
      agent_session: { value: defaultThread }, visible: footer(mainThread, 'gpt-test', 'Context 71% left') }] },
  } });
  const env = { CODEX_THREAD_ID: mainThread, HERDR_SOCKET_PATH: f.sockets.default,
    HERDR_SESSION: 'default', HERDR_PANE_ID: 'w1:p4', HERDR_TAB_ID: 'w1:t4' };
  const team = f.run(['init', '--mode', 'complex', '--title', '核对秘书面板', '--confirmed', '选用项目里的单人 grill'], { env });
  const spawn = ['spawn', 'wayfinder', '--context', team.context, '--task', 'coordinates', '--prompt', '验证位于发起面板旁'];
  const where = f.run(['where'], { env });
  assert.deepEqual([where.herdrSession, where.herdrSocket, where.workspace, where.tab, where.pane, where.terminalId, where.sessionId],
    ['main', f.sockets.main, 'w1', 'w1:t9', 'w1:p4', 'term-main', mainThread]);
  assert.equal(f.ref(where.address).session, undefined);
  const child = f.run(spawn, { env });
  assert.deepEqual([child.herdrSocket, child.workspace, child.tab], [f.sockets.main, 'w1', 'w1:t9']);
  const split = f.calls().find(c => c.args[0] === 'pane' && c.args[1] === 'split');
  assert.deepEqual([split.socket, split.herdrSession, ...split.args.slice(2, 6)],
    [f.sockets.main, null, '--pane', 'w1:p4', '--direction', 'right']);
  const notifyAddress = /notify --to (hms:[A-Za-z0-9_-]+)/.exec(f.state().sessions.main.panes.find(p => p.pane_id === child.pane).prompts[0])[1];
  assert.equal(f.run(['notify', '--to', notifyAddress, '--task', 'coordinates', '--role', 'grill', '--status', 'completed', '--summary', '完成'], { env }).to, 'w1:p4');

  const script = path.join(path.dirname(hms), 'codex-session-start.mjs');
  const hookInput = JSON.stringify({ hook_event_name: 'SessionStart', session_id: mainThread });
  const hook = f.run([], { script, input: hookInput, env: { ...env, CODEX_THREAD_ID: defaultThread } });
  assert.match(hook.hookSpecificOutput.additionalContext, /会话 main，工作区 w1，标签页 w1:t9，面板 w1:p4，终端 term-main/);
  const defaultWhere = f.run(['where'], { env: { ...env, CODEX_THREAD_ID: defaultThread, HERDR_SOCKET_PATH: f.sockets.main, HERDR_SESSION: 'main' } });
  assert.deepEqual([defaultWhere.herdrSocket, defaultWhere.tab, defaultWhere.sessionId], [f.sockets.default, 'w1:t4', defaultThread]);

  f.clearCalls();
  assert.match(f.run([...spawn, '--herdr-session', 'default', '--parent', 'w1:p4'], { expected: 1, env }).stderr, /不一致/);
  assert.match(f.run([...spawn, '--session-id', defaultThread], { expected: 1, env }).stderr, /不一致/);
  f.mutateState(s => { s.sessions.default.panes[0].visible = footer(mainThread); });
  assert.match(f.run(spawn, { expected: 1, env }).stderr, /匹配多个 Herdr 面板/);
  assert.deepEqual(f.run([], { script, input: hookInput, env }), {});
  f.mutateState(s => {
    s.sessions.default.panes[0].visible = `${mainThread}\n${defaultFooter}`;
    s.sessions.main.panes[0].visible = footer('gpt-test', `${mainThread.slice(0, 29)}...`);
  });
  assert.match(f.run([...spawn, '--herdr-session', 'default', '--parent', 'w1:p4'], { expected: 1, env }).stderr, /终端标题和状态栏均未匹配当前 Codex 线程/);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));
});

test('SessionStart 只向已核对的具名会话登记秘书，状态栏收起后仍能收到开窗委托', t => {
  const thread = '01a23697-4e2c-7b53-a47b-62968834c0ff';
  const other = '01a236ab-202b-7373-aef4-29e9b321a59a';
  const pane = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'codex', agent_status: 'idle' };
  const worker = { ...pane, pane_id: 'w1:p2', terminal_id: 'worker', agent: 'claude', agent_session: { value: 'worker-session' } };
  const f = multiSessionFixture(t, { sessions: {
    default: { panes: [{ ...pane, terminal_id: 'other-terminal', visible: other }] },
    main: { panes: [{ ...pane, terminal_id: 'secretary', visible: thread, visibleReads: ['', '', thread] }, worker] },
  } });
  const env = { CODEX_THREAD_ID: other, HERDR_SESSION: 'default', HERDR_SOCKET_PATH: f.sockets.default, HERDR_PANE_ID: pane.pane_id };
  const script = path.join(path.dirname(hms), 'codex-session-start.mjs');
  const hook = (source, sessionId = thread) => f.run([], { script, env,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: sessionId, source }) });
  const reports = () => f.calls().filter(c => c.args[1] === 'report-agent-session');
  hook('startup');
  assert.equal(f.state().sessions.main.panes[0].agent_session?.value, thread);
  assert.equal(f.state().sessions.default.panes[0].agent_session, undefined);
  const [report] = reports();
  assert.equal(report.socket, f.sockets.main);
  assert.equal(report.herdrSession, null);
  assert.equal(report.args[2], pane.pane_id);
  assert.equal(report.args[report.args.indexOf('--session-start-source') + 1], 'startup');
  assert.match(report.args[report.args.indexOf('--seq') + 1], /^\d{19}$/);
  assert.match(hook('resume').hookSpecificOutput.additionalContext, /会话 main/);
  assert.equal(reports().length, 1);

  const team = f.run(['init', '--mode', 'complex', '--title', '秘书登记', '--confirmed', '确认团队'],
    { env: { ...env, CODEX_THREAD_ID: thread } });
  f.mutateState(s => {
    s.sessions.main.panes[0].visible = '';
    s.sessions.main.panes[1].matchCaller = true;
  });
  const queued = f.run(['ops', 'spawn', 'pm', '--context', team.context, '--task', 'dispatch', '--prompt', '启动 PM'], {
    env: { HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: worker.pane_id, CLAUDE_SESSION_ID: 'worker-session' },
  });
  assert.equal(queued.notifiedSecretary, true);
  assert.equal(f.state().sessions.main.panes[0].prompts.length, 1);
  assert.equal(f.state().sessions.default.panes[0].prompts, undefined);
});

test('独立配置没有启动 Hook 时，HMS 在开工和派工时分别补登记秘书和成员', t => {
  const thread = '01a23697-4e2c-7b53-a47b-62968834c0ff';
  const workerThread = '01a236ab-202b-7373-aef4-29e9b321a59a';
  const pane = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'codex', agent_status: 'idle' };
  const f = multiSessionFixture(t, { sessions: {
    default: { panes: [{ ...pane, terminal_id: 'other-terminal' }] },
    main: { panes: [{ ...pane, terminal_id: 'secretary', visible: thread }],
      launches: { [process.execPath]: { agent: 'codex', visible: workerThread } } },
  } });
  const env = { CODEX_THREAD_ID: thread, HERDR_PANE_ID: pane.pane_id, HERDR_SOCKET_PATH: f.sockets.default };
  const team = f.run(['init', '--mode', 'complex', '--title', '秘书开工', '--confirmed', '确认团队'], { env });
  assert.equal(f.state().sessions.main.panes[0].agent_session?.value, thread);
  const child = f.run(['spawn', 'pm', '--context', team.context, '--task', 'dispatch', '--prompt', '启动 PM'], { env });
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === child.pane).agent_session?.value, workerThread);
  assert.equal(f.state().sessions.default.panes[0].agent_session, undefined);
});

test('SessionStart 在同一终端切换线程或线程不唯一时不登记旧 ID', t => {
  const thread = '01a23697-4e2c-7b53-a47b-62968834c0ff';
  const newer = '01a236ab-202b-7373-aef4-29e9b321a59a';
  const pane = { pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'codex', agent_status: 'idle' };
  const f = multiSessionFixture(t, { sessions: {
    main: { panes: [{ ...pane, terminal_id: 'secretary', visible: newer, visibleReads: [thread] }] },
    default: { panes: [{ ...pane, terminal_id: 'other-terminal', visible: '' }] },
  } });
  const script = path.join(path.dirname(hms), 'codex-session-start.mjs');
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: thread, source: 'resume' });
  assert.deepEqual(f.run([], { script, input }), {});
  f.mutateState(s => { for (const session of Object.values(s.sessions)) session.panes[0].visible = thread; });
  assert.deepEqual(f.run([], { script, input }), {});
  assert.ok(!f.calls().some(c => c.args[1] === 'report-agent-session'));
});

test('Herdr 接受命令但未更新 ID 时，Hook 保留已核对的坐标并说明登记失败', t => {
  const thread = '01a23697-4e2c-7b53-a47b-62968834c0ff';
  const previous = '01a236ab-202b-7373-aef4-29e9b321a59a';
  const f = multiSessionFixture(t, { sessions: { main: { panes: [{
    pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', agent: 'codex', agent_status: 'idle',
    terminal_id: 'term-main', visible: thread, agent_session: { value: previous }, ignoreReport: true,
  }] } } });
  const script = path.join(path.dirname(hms), 'codex-session-start.mjs');
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: thread, source: 'resume' });
  const hook = f.run([], { script, input, stderrMatches: /未从 main\/w1:p1 读回/ });
  assert.match(hook.hookSpecificOutput.additionalContext, /会话 main/);
  assert.equal(f.state().sessions.main.panes[0].agent_session.value, previous);
  f.mutateState(s => { s.sessions.main.panes[0].ignoreReport = false; });
  f.run([], { script, input });
  assert.equal(f.state().sessions.main.panes[0].agent_session.value, thread);
});

test('窄分屏中 Codex 通过终端标题核对发起面板', t => {
  const thread = '01a10000-0000-7000-8000-123450000001';
  const otherThread = '01a10000-0000-7000-8000-987650000002';
  const title = `${thread.slice(0, 29)}... | Stella`;
  const pane = { pane_id: 'w1:p4', workspace_id: 'w1', agent: 'codex', agent_status: 'idle',
    visible: '› Ask Codex to do anything\n  gpt-test · /project · Sta…\n  ? for shortcuts' };
  const f = multiSessionFixture(t, { sessions: {
    default: { panes: [{ ...pane, tab_id: 'w1:t4', terminal_id: 'term-default',
      agent_session: { value: thread }, terminal_title: `${otherThread.slice(0, 29)}... | Stella` }] },
    main: { panes: [{ ...pane, tab_id: 'w1:t9', terminal_id: 'term-main',
      terminal_title_stripped: title }] },
  } });
  const env = { CODEX_THREAD_ID: thread, HERDR_SOCKET_PATH: f.sockets.default, HERDR_PANE_ID: pane.pane_id };
  const where = f.run(['where'], { env });
  assert.deepEqual([where.herdrSession, where.tab, where.pane, where.terminalId, where.sessionId],
    ['main', 'w1:t9', pane.pane_id, 'term-main', thread]);
  const translator = path.join(skillsDir, 'herdr-translator/scripts/translator.mjs');
  assert.equal(f.run(['tab', '--herdr-session', 'main', '--parent', where.address], { env, script: translator }).tab, 'w1:t9');

  f.mutateState(s => { s.sessions.default.panes[0].terminal_title = title; });
  assert.match(f.run(['where'], { env, expected: 1 }).stderr, /匹配多个 Herdr 面板/);

  f.mutateState(s => { s.sessions.default.panes[0].visible = `  gpt-test · ${otherThread}\n  ? for shortcuts`; });
  assert.equal(f.run(['where'], { env }).herdrSession, 'main');
});

test('双会话共存时按目标 socket 分屏启动 wayfinder，允许跨会话同名面板与同名 agent', t => {
  const f = multiSessionFixture(t, {
    sessions: {
      default: {
        splitIds: ['w1:p99'],
        panes: [
          { pane_id: 'w3:p19', workspace_id: 'w3', tab_id: 'w3:tA', terminal_id: 'term-def-p19', agent: 'codex', agent_status: 'idle', name: 'dup-wayfinder', agent_session: { value: 'stella-thread' } },
          { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t-def', terminal_id: 'term-def-p4', agent: 'codex', agent_status: 'idle', agent_session: { value: 'def-thread' } },
        ],
      },
      main: {
        splitIds: ['w1:p99'],
        panes: [
          { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-main-p4', agent: 'codex', agent_status: 'idle' },
        ],
      },
    },
  });
  const detachedDefaultEnv = {
    HERDR_SOCKET_PATH: f.sockets.default,
    HERDR_SESSION: 'default',
    HERDR_PANE_ID: 'w3:p19',
    HERDR_WORKSPACE_ID: 'w3',
    CODEX_THREAD_ID: 'main-demo-thread',
  };
  const team = f.run(['init', '--mode', 'complex', '--title', '双会话验证', '--confirmed', '选用项目里的单人 grill',
    '--host', 'codex', '--host-model', 'host-model', '--host-effort', 'max', '--session-id', 'main-demo-thread'], { env: detachedDefaultEnv });

  // 脱离面板时，不指定会话或仅传裸 --parent 必须在创建面板前报错。
  f.clearCalls();
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--task', 't0', '--prompt', '检查'], { expected: 1, env: detachedDefaultEnv }).stderr, /无法确认发起面板/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--parent', 'w3:p19', '--task', 't0', '--prompt', '检查'], { expected: 1, env: detachedDefaultEnv }).stderr, /无法确认发起面板/);
  assert.ok(!f.calls().some(c => (c.args[0] === 'pane' && c.args[1] === 'split') || (c.args[0] === 'tab' && c.args[1] === 'create')));

  // 显式定位 main/w1:p4，使用与 default 重名的 dup-wayfinder，验证分屏在 main/w1/w1:t4 且不干扰 default。
  f.clearCalls();
  const mainSpawn = f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'main', '--parent', 'w1:p4',
    '--name', 'dup-wayfinder', '--task', 't-main', '--prompt', '执行 main 票'], { env: detachedDefaultEnv });
  assert.equal(mainSpawn.herdrSocket, f.sockets.main);
  assert.equal(mainSpawn.workspace, 'w1');
  assert.equal(mainSpawn.tab, 'w1:t4');
  assert.equal(mainSpawn.pane, 'w1:p99');
  const mainChildAddr = f.ref(mainSpawn.address);
  assert.equal(mainChildAddr.socket, f.sockets.main);
  assert.equal(mainChildAddr.pane, 'w1:p99');
  assert.equal(mainChildAddr.terminal, 'term-main-w1:p99');
  assert.equal(mainChildAddr.managed, true);

  const mainWrites = f.calls().filter(c => ['split', 'run', 'rename', 'prompt'].includes(c.args[1]));
  assert.equal(mainWrites.length, 4);
  for (const call of mainWrites) {
    assert.equal(call.socket, f.sockets.main);
    assert.equal(call.herdrSession, null);
  }
  assert.ok(!f.calls().some(c => c.args[0] === 'tab' && c.args[1] === 'create'));

  // 同一会话内重复 agent 名在创建面板前报错。
  f.clearCalls();
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'main', '--parent', 'w1:p4',
    '--name', 'dup-wayfinder', '--task', 't-dup', '--prompt', '重复'], { expected: 1, env: detachedDefaultEnv }).stderr, /已使用/);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));

  // 从 default 再验证一次（即使进程环境被污染为 main，且两边同为 w1:p4 / w1:p99）。
  const poisonedMainEnv = {
    HERDR_SOCKET_PATH: f.sockets.main,
    HERDR_SESSION: 'main',
    HERDR_PANE_ID: 'w1:p4',
    CODEX_THREAD_ID: 'def-thread',
  };
  f.clearCalls();
  const defSpawn = f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'default', '--parent', 'w1:p4',
    '--direct', '--name', 'wf-default', '--task', 't-def', '--prompt', '执行 default 票'], { env: poisonedMainEnv });
  assert.equal(defSpawn.herdrSocket, f.sockets.default);
  assert.equal(defSpawn.workspace, 'w1');
  assert.equal(defSpawn.tab, 'w1:t-def');
  assert.equal(defSpawn.pane, 'w1:p99');
  const defChildAddr = f.ref(defSpawn.address);
  assert.equal(defChildAddr.socket, f.sockets.default);
  assert.equal(defChildAddr.terminal, 'term-default-w1:p99');
  const defWrites = f.calls().filter(c => ['split', 'run', 'rename', 'prompt'].includes(c.args[1]));
  assert.equal(defWrites.length, 4);
  for (const call of defWrites) {
    assert.equal(call.socket, f.sockets.default);
    assert.equal(call.herdrSession, null);
  }
});

test('prompt、notify、close 与再派工全程钉在绑定地址的 socket，不串会话且拒绝跨会话冲突', t => {
  const f = multiSessionFixture(t, {
    sessions: {
      default: {
        splitIds: ['w1:p99'],
        panes: [
          { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t-def', terminal_id: 'term-def-p4', agent: 'codex', agent_status: 'idle', agent_session: { value: 'def-thread' } },
        ],
      },
      main: {
        splitIds: ['w1:p99', 'w1:p100'],
        panes: [
          { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-main-p4', agent: 'codex', agent_status: 'idle', blockOnce: true },
        ],
      },
    },
  });
  const detachedDefaultEnv = {
    HERDR_SOCKET_PATH: f.sockets.default,
    HERDR_SESSION: 'default',
    HERDR_PANE_ID: 'w1:p4',
    CODEX_THREAD_ID: 'main-demo-thread',
  };
  const team = f.run(['init', '--mode', 'complex', '--title', '地址绑定', '--confirmed', '选用项目里的单人 grill',
    '--host', 'codex', '--host-model', 'host-model', '--host-effort', 'max', '--session-id', 'main-demo-thread'], { env: detachedDefaultEnv });

  const mainChild = f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'main', '--parent', 'w1:p4',
    '--name', 'wf-main', '--task', 't-main', '--prompt', '主任务'], { env: detachedDefaultEnv });
  const defChild = f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'default', '--parent', 'w1:p4',
    '--direct', '--name', 'wf-def', '--task', 't-def', '--prompt', '默认任务'], { env: { ...detachedDefaultEnv, CODEX_THREAD_ID: 'def-thread' } });

  const mainDispatchPrompt = f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p99').prompts[0];
  const notifyTo = /notify --to (hms:[A-Za-z0-9_-]+)/.exec(mainDispatchPrompt)[1];
  const selfReply = /--reply-to (hms:[A-Za-z0-9_-]+)/.exec(mainDispatchPrompt)[1];
  assert.match(mainDispatchPrompt, /交接唯一 PM 用 --reply-to secretary/);
  assert.equal(f.ref(notifyTo).socket, f.sockets.main);
  assert.equal(f.ref(notifyTo).pane, 'w1:p4');
  assert.equal(f.ref(selfReply).socket, f.sockets.main);
  assert.equal(f.ref(selfReply).pane, 'w1:p99');

  // prompt 在进程环境指向 default 时仍严格命中 main 的 w1:p99。
  f.clearCalls();
  f.run(['prompt', mainChild.address, '--prompt', '仅发给 main'], { env: detachedDefaultEnv });
  const promptCalls = f.calls().filter(c => c.args[0] === 'agent' && c.args[1] === 'prompt');
  assert.equal(promptCalls.length, 1);
  assert.equal(promptCalls[0].socket, f.sockets.main);
  assert.equal(promptCalls[0].herdrSession, null);
  assert.deepEqual(f.state().sessions.default.panes.find(p => p.pane_id === 'w1:p99').prompts.length, 1);

  // 目标为秘书的 notify 静默入库，不唤醒 main/w1:p4，也不串到 default/w1:p4。
  f.clearCalls();
  const silentReport = f.run(['notify', '--to', notifyTo, '--task', 't-main', '--role', 'grill', '--status', 'completed', '--summary', '已完成'], { env: detachedDefaultEnv });
  assert.equal(silentReport.silent, true);
  assert.equal(silentReport.delivered, false);
  assert.equal(f.calls().filter(c => c.args[0] === 'agent' && c.args[1] === 'prompt').length, 0);
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p4').prompts, undefined);
  assert.equal(f.state().sessions.default.panes.find(p => p.pane_id === 'w1:p4').prompts, undefined);

  // 秘书用 --reply-to 指向 main/w1:p99（非秘书协调者）开子面板，notify（含 agent_blocked 重试）全部钉在 main socket。
  f.mutateState(s => {
    s.sessions.main.panes.find(p => p.pane_id === 'w1:p99').blockOnce = true;
  });
  f.clearCalls();
  const grandchild = f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'main', '--parent', 'w1:p4',
    '--reply-to', selfReply, '--name', 'wf-grandchild', '--task', 't-sub', '--prompt', '子派工'], { env: detachedDefaultEnv });
  assert.equal(grandchild.herdrSocket, f.sockets.main);
  assert.equal(grandchild.tab, 'w1:t4');
  assert.equal(grandchild.pane, 'w1:p100');
  const subPrompt = f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p100').prompts[0];
  const subNotifyTo = /notify --to (\S+)/.exec(subPrompt)[1];
  assert.equal(f.ref(subNotifyTo).socket, f.sockets.main);
  assert.equal(f.ref(subNotifyTo).pane, 'w1:p99');
  f.clearCalls();
  const subNotified = f.run(['notify', '--to', subNotifyTo, '--task', 't-sub', '--role', 'grill', '--status', 'completed', '--summary', '子任务完成'], { env: detachedDefaultEnv });
  assert.equal(subNotified.delivered, true);
  assert.equal(subNotified.to, 'w1:p99');
  const notifyCalls = f.calls().filter(c => c.args[0] === 'agent' && c.args[1] === 'prompt');
  assert.equal(notifyCalls.length, 2);
  for (const call of notifyCalls) {
    assert.equal(call.socket, f.sockets.main);
    assert.equal(call.herdrSession, null);
  }
  assert.equal(f.state().sessions.default.panes.find(p => p.pane_id === 'w1:p99').prompts.length, 1);

  // 地址与显式 --herdr-session 冲突、或脱离面板使用裸面板 ID 时拒绝执行。
  f.clearCalls();
  assert.match(f.run(['prompt', mainChild.address, '--herdr-session', 'default', '--prompt', '冲突'], { expected: 1, env: detachedDefaultEnv }).stderr, /不一致/);
  assert.match(f.run(['prompt', 'w1:p99', '--prompt', '裸ID'], { expected: 1, env: detachedDefaultEnv }).stderr, /无法确认面板/);
  assert.match(f.run(['close', 'w1:p99', '--takeover'], { expected: 1, env: detachedDefaultEnv }).stderr, /无法确认面板/);
  assert.ok(!f.calls().some(c => (c.args[0] === 'agent' && c.args[1] === 'prompt') || (c.args[0] === 'pane' && c.args[1] === 'close')));

  // close 仅关闭各自绑定 socket 的 w1:p99，不误关另一会话同名面板。
  f.clearCalls();
  f.run(['close', mainChild.address], { env: detachedDefaultEnv });
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p99').closed, true);
  assert.equal(f.state().sessions.default.panes.find(p => p.pane_id === 'w1:p99').closed, false);
  f.run(['close', defChild.address], { env: { ...detachedDefaultEnv, HERDR_SOCKET_PATH: f.sockets.main, HERDR_SESSION: 'main' } });
  assert.equal(f.state().sessions.default.panes.find(p => p.pane_id === 'w1:p99').closed, true);
});

test('进程归属、显式会话与原生会话 ID 冲突时均在创建面板前报错，脱离面板拒绝被污染的全局定位', t => {
  const f = multiSessionFixture(t, {
    sessions: {
      default: {
        panes: [
          // 模拟共享 app-server 的 herdr:codex hook 将 main 的 thread ID 污染登记到了 default/w3:p19。
          { pane_id: 'w3:p19', workspace_id: 'w3', tab_id: 'w3:tA', terminal_id: 'term-def-p19', agent: 'codex', agent_status: 'idle', agent_session: { value: 'main-demo-thread' } },
        ],
      },
      main: {
        panes: [
          { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-main-p4', agent: 'codex', agent_status: 'idle' },
          { pane_id: 'w1:p5', workspace_id: 'w1', tab_id: 'w1:t5', terminal_id: 'term-main-p5', agent: 'codex', agent_status: 'idle', agent_session: { value: 'unique-main-thread' } },
          { pane_id: 'w1:p6', workspace_id: 'w1', tab_id: 'w1:t6', terminal_id: 'term-main-p6', agent: 'codex', agent_status: 'idle', agent_session: { value: 'dup-thread' } },
          { pane_id: 'w1:p7', workspace_id: 'w1', tab_id: 'w1:t7', terminal_id: 'term-main-p7', agent: 'codex', agent_status: 'idle', agent_session: { value: 'dup-thread' } },
        ],
      },
    },
  });
  const poisonedEnv = {
    HERDR_SOCKET_PATH: f.sockets.default,
    HERDR_SESSION: 'default',
    HERDR_PANE_ID: 'w3:p19',
    CODEX_THREAD_ID: 'main-demo-thread',
  };
  const team = f.run(['init', '--mode', 'complex', '--title', '冲突校验', '--confirmed', '选用项目里的单人 grill',
    '--host', 'codex', '--host-model', 'host-model', '--host-effort', 'max', '--session-id', 'main-demo-thread'], { env: poisonedEnv });

  // 脱离面板：即使 default/w3:p19 被污染了相同的 CODEX_THREAD_ID，也绝不自动命中 default/w3:p19。
  f.clearCalls();
  assert.match(f.run(['where'], { expected: 1, env: poisonedEnv }).stderr, /无法确认发起面板/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--task', 't1', '--prompt', '禁止误投'], { expected: 1, env: poisonedEnv }).stderr, /无法确认发起面板/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'default', '--task', 't1a', '--prompt', '仅指定会话不凭env误投'], { expected: 1, env: poisonedEnv }).stderr, /无法确认发起面板/);
  // 显式指定会话但原生会话 ID 冲突或同会话内有多个匹配，或会话不存在，均在创建面板前报错。
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--session', 'main', '--parent', 'w1:p4',
    '--task', 't1b', '--prompt', '误用--session'], { expected: 1, env: poisonedEnv }).stderr, /--herdr-session/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'default', '--parent', 'w3:p19',
    '--session-id', 'other-thread', '--task', 't2', '--prompt', '冲突'], { expected: 1, env: poisonedEnv }).stderr, /不一致/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'main', '--parent', 'w1:p4',
    '--session-id', 'unique-main-thread', '--task', 't3', '--prompt', '冲突'], { expected: 1, env: poisonedEnv }).stderr, /不一致/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'main',
    '--session-id', 'dup-thread', '--task', 't4', '--prompt', '歧义'], { expected: 1, env: poisonedEnv }).stderr, /匹配多个面板/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'nonexistent', '--parent', 'w1:p4',
    '--task', 't5', '--prompt', '不存在'], { expected: 1, env: poisonedEnv }).stderr, /未运行或不可用/);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));

  // 显式指定 main 后，可按该会话内唯一的原生会话 ID 定位到 w1:p5 并分屏（非秘书身份需显式 --direct）。
  const byNative = f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'main',
    '--direct', '--session-id', 'unique-main-thread', '--task', 't-native', '--prompt', '按原生ID定位'], { env: poisonedEnv });
  assert.equal(byNative.herdrSocket, f.sockets.main);
  assert.equal(byNative.tab, 'w1:t5');

  // 真实本地面板（PID 归属 main/w1:p4）：即使继承环境被污染到 default，where 仍定位到 main/w1:p4，冲突参数在分屏前报错。
  f.mutateState(s => {
    const p4 = s.sessions.main.panes.find(p => p.pane_id === 'w1:p4');
    p4.matchCaller = true;
    p4.agent_session = { value: 'main-demo-thread' };
  });
  const where = f.run(['where'], { env: poisonedEnv });
  assert.equal(where.herdrSession, 'main');
  assert.equal(where.herdrSocket, f.sockets.main);
  assert.equal(where.workspace, 'w1');
  assert.equal(where.tab, 'w1:t4');
  assert.equal(where.pane, 'w1:p4');
  assert.equal(where.sessionId, 'main-demo-thread');
  assert.equal(f.ref(where.address).socket, f.sockets.main);

  f.clearCalls();
  const defAddr = 'hms:' + Buffer.from(JSON.stringify({ socket: f.sockets.default, pane: 'w3:p19' })).toString('base64url');
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--herdr-session', 'default', '--task', 'c1', '--prompt', '冲突'], { expected: 1, env: poisonedEnv }).stderr, /不一致/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--parent', 'w1:p5', '--task', 'c2', '--prompt', '冲突'], { expected: 1, env: poisonedEnv }).stderr, /不一致/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--parent', defAddr, '--task', 'c3', '--prompt', '冲突'], { expected: 1, env: poisonedEnv }).stderr, /不一致/);
  assert.match(f.run(['spawn', 'wayfinder', '--context', team.context, '--session-id', 'wrong-id', '--task', 'c4', '--prompt', '冲突'], { expected: 1, env: poisonedEnv }).stderr, /不一致/);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));
});

test('强制同标签页分屏，兼容旧 place=tab，拒绝 --place tab，singleton 与旧面板按 socket 和标签页隔离', t => {
  const f = multiSessionFixture(t, {
    sessions: {
      default: {
        panes: [
          { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t-def', terminal_id: 'term-def-p4', agent: 'codex', agent_status: 'idle' },
        ],
      },
      main: {
        panes: [
          { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-main-p4', agent: 'codex', agent_status: 'idle', matchCaller: true, agent_session: { value: 'main-thread' } },
          { pane_id: 'w1:p8', workspace_id: 'w1', tab_id: 'w1:t8', terminal_id: 'term-main-p8', agent: 'codex', agent_status: 'idle' },
        ],
      },
    },
  });
  const mainEnv = { HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: 'w1:p4', CODEX_THREAD_ID: 'main-thread' };
  const team = f.run(['init', '--mode', 'complex', '--title', '同标签分屏', '--confirmed', '同意',
    '--host', 'codex', '--host-model', 'host-model', '--host-effort', 'max', '--session-id', 'main-thread'], { env: mainEnv });

  // 显式 --place tab 必须在创建面板前报错。
  f.clearCalls();
  assert.match(f.run(['spawn', 'pm', '--context', team.context, '--place', 'tab', '--task', 'p0', '--prompt', '禁止建tab'], { expected: 1, env: mainEnv }).stderr, /--place 仅支持 split/);
  assert.ok(!f.calls().some(c => (c.args[0] === 'pane' && c.args[1] === 'split') || (c.args[0] === 'tab' && c.args[1] === 'create')));

  // 旧配置中的 pm (place=tab) 在 main/w1:t4 正常以 split 启动，随后将同名 singleton 放进 default 验证不串会话。
  const pmFirst = f.run(['spawn', 'pm', '--context', team.context, '--task', 'p1', '--prompt', '首次开 PM'], { env: mainEnv });
  assert.equal(pmFirst.herdrSocket, f.sockets.main);
  assert.equal(pmFirst.tab, 'w1:t4');
  assert.equal(pmFirst.reused, false);
  assert.ok(!f.calls().some(c => c.args[0] === 'tab' && c.args[1] === 'create'));

  // 同会话同标签页再次 spawn pm 直接复用，不新增 split。
  f.clearCalls();
  const pmReuse = f.run(['spawn', 'pm', '--context', team.context, '--task', 'p2', '--prompt', '复用 PM'], { env: mainEnv });
  assert.equal(pmReuse.reused, true);
  assert.equal(pmReuse.pane, pmFirst.pane);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));

  // 同会话另一标签页存在同名 singleton 时报错并给出带 socket 的管理地址；跨会话 default 有同名 singleton 不阻止 main 启动。
  f.mutateState(s => {
    const mainPm = s.sessions.main.panes.find(p => p.pane_id === pmFirst.pane);
    mainPm.tab_id = 'w1:t-other';
  });
  f.clearCalls();
  const crossTabErr = f.run(['spawn', 'pm', '--context', team.context, '--task', 'p3', '--prompt', '跨tab'], { expected: 1, env: mainEnv }).stderr;
  assert.match(crossTabErr, /已在标签页 w1:t-other/);
  const mgmtAddr = /(hms:[A-Za-z0-9_-]+)/.exec(crossTabErr)[1];
  assert.equal(f.ref(mgmtAddr).socket, f.sockets.main);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));

  // 关闭 main 的 PM，仅在 default 保留同名 singleton；main 应忽略 default 并新建分屏。
  f.mutateState(s => {
    s.sessions.main.panes.find(p => p.pane_id === pmFirst.pane).closed = true;
    s.sessions.default.panes.push({
      pane_id: 'w1:p-def-pm', workspace_id: 'w1', tab_id: 'w1:t-def', terminal_id: 'term-def-pm',
      name: pmFirst.name, agent: 'mock', agent_status: 'idle', closed: false,
    });
  });
  const pmFreshInMain = f.run(['spawn', 'pm', '--context', team.context, '--task', 'p4', '--prompt', '仅在 main 重开'], { env: mainEnv });
  assert.equal(pmFreshInMain.reused, false);
  assert.equal(pmFreshInMain.herdrSocket, f.sockets.main);
  assert.equal(pmFreshInMain.tab, 'w1:t4');

  // previousPanels（旧配置面板）同样按目标 socket 隔离：default 的旧面板不拦 main，main 的旧面板拦截并给带 socket 的 close 地址。
  const updated = f.run(['record', 'update', '--context', team.context, '--set', 'pm.effort=high', '--confirmed', '改等级'], { env: mainEnv });
  f.mutateState(s => {
    s.sessions.main.panes.find(p => p.pane_id === pmFreshInMain.pane).closed = true;
  });
  // 此时只有 default 里还挂着 pmFirst.name，main 可以直接按新配置启动。
  const pmNewConfig = f.run(['spawn', 'pm', '--context', updated.context, '--task', 'p5', '--prompt', '新配置 PM'], { env: mainEnv });
  assert.equal(pmNewConfig.reused, false);
  assert.equal(pmNewConfig.herdrSocket, f.sockets.main);

  // 如果 main 里仍存在旧配置面板，则必须在分屏前拦截并给出 main socket 的 close 地址。
  f.mutateState(s => {
    s.sessions.main.panes.find(p => p.pane_id === pmFreshInMain.pane).closed = false;
  });
  f.clearCalls();
  const formerErr = f.run(['spawn', 'pm', '--context', updated.context, '--task', 'p6', '--prompt', '被旧面板拦截'], { expected: 1, env: mainEnv }).stderr;
  assert.match(formerErr, /旧面板/);
  assert.equal(f.ref(/(hms:[A-Za-z0-9_-]+)/.exec(formerErr)[1]).socket, f.sockets.main);
  assert.ok(!f.calls().some(c => c.args[0] === 'pane' && c.args[1] === 'split'));
});

test('hms ops 批量委托、业务回报直达、按原单报障及延迟关窗保护', t => {
  const secretary = { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-sec',
    agent: 'codex', agent_status: 'idle', agent_session: { value: 'sec-thread' }, matchCaller: true };
  const f = multiSessionFixture(t, {
    roles: {
      pm: { tool: 'mock', model: 'pm-model', effort: 'high', carrier: 'herdr' },
      frontend: { tool: 'mock', model: 'fe-model', effort: 'high', carrier: 'herdr' },
      backend: { tool: 'mock', model: 'be-model', effort: 'high', carrier: 'herdr' },
    },
    sessions: { main: { panes: [secretary] } },
  });
  const secEnv = { CODEX_THREAD_ID: 'sec-thread', HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: 'w1:p4' };
  const team = f.run(['init', '--mode', 'complex', '--title', '队列调度', '--on', 'pm,frontend,backend', '--confirmed', '同意'], { env: secEnv });
  const pm = f.run(['spawn', 'pm', '--context', team.context, '--task', 'dev-lead', '--prompt', '担任技术总监'], { env: secEnv });
  const pmPrompt = f.state().sessions.main.panes.find(p => p.pane_id === pm.pane).prompts[0];
  const secAddr = /--secretary (hms:[A-Za-z0-9_-]+)/.exec(pmPrompt)[1];
  const pmSelf = /--reply-to (hms:[A-Za-z0-9_-]+)/.exec(pmPrompt)[1];
  const pmEnv = { CODEX_THREAD_ID: pm.sessionId, HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: pm.pane };
  const wtBe = path.join(f.dir, 'wt-be');
  const wtFe = path.join(f.dir, 'wt-fe');
  const wtTest = path.join(f.dir, 'wt-test');
  for (const d of [wtBe, wtFe, wtTest]) fs.mkdirSync(d);

  // PM 批量入队 3 个面板（含本轮新确认的自定义显式 tester），长正文只存 SQLite、秘书仅收 1 行短单号唤醒。
  const longPrompt = "实现复杂 API\n含 '单引号'、`反引号` 与 $(不执行) 以及多行验收标准";
  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === pm.pane; }); });
  const batch = JSON.stringify({
    items: [
      { role: 'backend', task: 'be-1', cwd: wtBe, fresh: true, prompt: longPrompt },
      { role: 'frontend', task: 'fe-1', cwd: wtFe, fresh: true, prompt: '实现前端页面' },
      { role: 'tester', task: 'qa-1', cwd: wtTest, fresh: true, prompt: '执行集成回归测试' },
    ],
  });
  const queued = f.run([
    'ops', 'spawn', '--context', team.context, '--batch', '--secretary', secAddr, '--reply-to', pmSelf,
    '--request-id', 'plan-v1',
    '--on', 'tester', '--set', 'tester.tool=mock', '--set', 'tester.model=qa-model', '--set', 'tester.carrier=herdr',
    '--confirmed', 'PM 面板确认新增显式 tester',
  ], { env: pmEnv, input: batch });
  assert.equal(queued.count, 3);
  assert.equal(queued.notifiedSecretary, true);
  assert.equal(queued.secretaryPane, 'w1:p4');
  const secPrompts = f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p4').prompts;
  assert.equal(secPrompts.length, 1);
  assert.match(secPrompts[0], /^HMS_OPS round=rnd:[A-Za-z0-9_-]{12} action=spawn count=3 /);
  assert.ok(!secPrompts[0].includes(longPrompt));

  // 非秘书执行 ops drain 必须被拦。
  assert.match(f.run(['ops', 'drain', '--round', team.round], { env: pmEnv, expected: 1 }).stderr, /由秘书队列统一消费/);

  // 秘书消费队列后在自己的命令输出拿到运维结果，任务正文照原样投递。
  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === 'w1:p4'; }); });
  const drained = f.run(['ops', 'drain', '--round', team.round], { env: secEnv });
  assert.equal(drained.processed, 3);
  assert.notEqual(drained.context, team.context);
  assert.deepEqual(drained.receipts, []);

  const [beRes, feRes, qaRes] = drained.results.map(r => r.result);
  assert.deepEqual([beRes.cwd, feRes.cwd, qaRes.cwd], [wtBe, wtFe, wtTest]);
  assert.deepEqual([beRes.replyTo, feRes.replyTo, qaRes.replyTo], [pm.pane, pm.pane, pm.pane]);
  const bePane = f.state().sessions.main.panes.find(p => p.pane_id === beRes.pane);
  assert.ok(bePane.prompts[0].endsWith(longPrompt));
  const beNotifyTo = /notify --to (hms:[A-Za-z0-9_-]+)/.exec(bePane.prompts[0])[1];
  f.mutateState(s => { s.sessions.main.panes.find(p => p.pane_id === pm.pane).dropInput = true; });
  const beReport = ['notify', '--to', beNotifyTo, '--task', 'be-1', '--role', 'backend', '--status', 'completed', '--summary', '接口完成'];
  const pending = f.run(beReport, { env: pmEnv });
  assert.equal(pending.submitted, true);
  assert.equal(pending.deliveryStatus, 'unconfirmed');
  assert.deepEqual(pendingReports(f.project, team.round).map(r => r.id), [pending.report]);
  const pmPane = f.state().sessions.main.panes.find(p => p.pane_id === pm.pane);
  const submitted = pmPane.prompts.at(-1);
  appendPromptInput(f.dir, pmPane.agent, pmPane.agent_session.value, submitted);
  const beNotified = f.run(beReport, { env: pmEnv });
  assert.equal(beNotified.delivered, true);
  assert.equal(beNotified.to, pm.pane);
  assert.equal(beNotified.deliveryId, pending.deliveryId);
  assert.equal(beNotified.reused, true);
  assert.match(submitted, /HERDR_RESULT[\s\S]*接口完成/);
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === pm.pane).prompts.length, pmPane.prompts.length);
  assert.deepEqual(pendingReports(f.project, team.round), []);
  f.mutateState(s => { delete s.sessions.main.panes.find(p => p.pane_id === pm.pane).dropInput; });
  // 秘书面板仍只有当初那 1 条 HMS_OPS 唤醒，未被实现者回报打扰。
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p4').prompts.length, 1);

  // 过期基准 ctx 携带冲突配置差量入队后，drain 拒绝覆盖。
  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === pm.pane; }); });
  const stale = f.run([
    'ops', 'spawn', 'tester', '--context', team.context, '--task', 'qa-conflict', '--prompt', '冲突测试',
    '--secretary', secAddr, '--on', 'tester', '--set', 'tester.tool=mock', '--set', 'tester.model=stale-model',
    '--set', 'tester.carrier=herdr', '--confirmed', '基于旧 ctx 改 tester',
  ], { env: pmEnv });
  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === 'w1:p4'; }); });
  const conflictDrain = f.run(['ops', 'drain', '--round', team.round], { env: secEnv });
  assert.equal(conflictDrain.results[0].status, 'failed');
  assert.match(conflictDrain.results[0].error, /冲突变更/);
  const failedOp = stale.ops[0].op;
  const failedRecord = f.run(['ops', 'status', failedOp], { env: secEnv });
  assert.equal(failedRecord.status, 'failed');

  // 实际使用时发现开窗失败，PM 按原单通知秘书，失败记录继续可查。
  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === pm.pane; }); });
  const problem = '验收时没有找到测试面板';
  const followUp = f.run(['ops', 'follow-up', failedOp, '--reason', problem], { env: pmEnv });
  assert.deepEqual(followUp, { round: team.round, op: failedOp, notifiedSecretary: true, secretaryPane: 'w1:p4' });
  const followUpPrompt = f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p4').prompts.at(-1);
  assert.ok(followUpPrompt.includes(`action=follow-up count=1 ops=${failedOp}`));
  assert.ok(followUpPrompt.includes(`ops status ${failedOp}`));
  assert.ok(followUpPrompt.includes(problem));
  assert.deepEqual(f.run(['ops', 'status', failedOp], { env: pmEnv }), failedRecord);

  // 业务收尾时按原开窗单号取得管理地址。延迟的关窗委托仍会保护已经复用的面板。
  const feAddress = f.run(['ops', 'status', queued.ops[1].op], { env: pmEnv }).result.address;
  f.run(['ops', 'close', feAddress, '--round', team.round, '--secretary', secAddr], { env: pmEnv });
  f.run(['ops', 'close', pm.address, '--round', team.round, '--secretary', secAddr], { env: pmEnv });
  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === 'w1:p4'; }); });
  // 在消费关闭队列前，先在单例 PM 面板上派一个新任务，验证延迟关闭不会误杀新任务。
  const pmNext = f.run(['spawn', 'pm', '--context', drained.context, '--task', 'dev-lead-2', '--prompt', '继续下一阶段'], { env: secEnv });
  assert.equal(pmNext.reused, true);
  const closeDrain = f.run(['ops', 'drain', '--round', team.round], { env: secEnv });
  assert.equal(closeDrain.results[0].status, 'completed');
  assert.equal(closeDrain.results[0].result.closed, feRes.pane);
  assert.equal(closeDrain.results[1].status, 'failed');
  assert.match(closeDrain.results[1].error, /已开始更新的任务/);
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === pm.pane).closed, false);
  assert.ok(!f.calls().some(c => c.args[0] === 'agent' && c.args[1] === 'prompt' && c.args[3]?.startsWith('HMS_OPS_RESULT ')));
});

test('CLI 硬护栏拦截非秘书直接 spawn/close 与对秘书普通 prompt，严格解析 --direct 且静默回报不进 pendingReports', t => {
  const secretary = { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'term-sec',
    agent: 'codex', agent_status: 'idle', agent_session: { value: 'sec-thread' }, matchCaller: true };
  const f = multiSessionFixture(t, {
    roles: {
      pm: { tool: 'mock', model: 'pm-model', effort: 'high', carrier: 'herdr' },
      frontend: { tool: 'mock', model: 'fe-model', effort: 'high', carrier: 'herdr' },
    },
    sessions: { main: { panes: [secretary] } },
  });
  const secEnv = { CODEX_THREAD_ID: 'sec-thread', HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: 'w1:p4' };
  const team = f.run(['init', '--mode', 'complex', '--title', '护栏测试', '--on', 'pm,frontend', '--confirmed', '同意'], { env: secEnv });
  const pm = f.run(['spawn', 'pm', '--context', team.context, '--task', 'implement', '--prompt', '实施'], { env: secEnv });
  const pmPrompt = f.state().sessions.main.panes.find(p => p.pane_id === pm.pane).prompts[0];
  const secAddr = /--secretary (hms:[A-Za-z0-9_-]+)/.exec(pmPrompt)[1];
  const pmNotifyTo = /notify --to (hms:[A-Za-z0-9_-]+)/.exec(pmPrompt)[1];
  const pmEnv = { CODEX_THREAD_ID: pm.sessionId, HERDR_SOCKET_PATH: f.sockets.main, HERDR_PANE_ID: pm.pane };
  const fe = f.run(['spawn', 'frontend', '--context', team.context, '--task', 'ui', '--prompt', '写界面', '--reply-to', pm.address], { env: secEnv });

  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === pm.pane; }); });
  // 非秘书直接 spawn / --direct=false / --direct false / 非法布尔值均拦截。
  assert.match(f.run(['spawn', 'frontend', '--context', team.context, '--task', 'x', '--prompt', '直开'], { env: pmEnv, expected: 1 }).stderr, /由秘书队列统一消费/);
  assert.match(f.run(['spawn', 'frontend', '--context', team.context, '--task', 'x', '--prompt', '直开', '--direct=false'], { env: pmEnv, expected: 1 }).stderr, /由秘书队列统一消费/);
  assert.match(f.run(['spawn', 'frontend', '--context', team.context, '--task', 'x', '--prompt', '直开', '--direct', 'false'], { env: pmEnv, expected: 1 }).stderr, /由秘书队列统一消费/);
  assert.match(f.run(['spawn', 'frontend', '--context', team.context, '--task', 'x', '--prompt', '直开', '--direct=maybe'], { env: pmEnv, expected: 1 }).stderr, /布尔值/);
  // 非秘书直接 close / --direct=false / --direct false 均拦截。
  assert.match(f.run(['close', fe.address], { env: pmEnv, expected: 1 }).stderr, /由秘书队列统一消费/);
  assert.match(f.run(['close', fe.address, '--direct=false'], { env: pmEnv, expected: 1 }).stderr, /由秘书队列统一消费/);
  assert.match(f.run(['close', fe.address, '--direct', 'false'], { env: pmEnv, expected: 1 }).stderr, /由秘书队列统一消费/);
  // 彻底堵死 429 路径：非秘书对秘书面板发普通 prompt（无论用短地址还是裸 pane ID）均硬拒绝。
  assert.match(f.run(['prompt', secAddr, '--prompt', '请帮我转问用户 429 分歧'], { env: pmEnv, expected: 1 }).stderr, /禁止非秘书成员向秘书发送普通 prompt/);
  assert.match(f.run(['prompt', 'w1:p4', '--prompt', '请帮我转问用户 429 分歧'], { env: pmEnv, expected: 1 }).stderr, /禁止非秘书成员向秘书发送普通 prompt/);
  // 但 PM 对 frontend 的点对点 prompt 正常放行。
  assert.equal(f.run(['prompt', fe.address, '--prompt', '继续调整按钮文案'], { env: pmEnv }).delivered, true);

  // PM 对秘书 notify 自动静默写库、不唤醒秘书，且不进入 recover 的 pendingReports。
  const silent = f.run(['notify', '--to', pmNotifyTo, '--task', 'implement', '--role', 'pm', '--status', 'completed', '--summary', '阶段完成'], { env: pmEnv });
  assert.equal(silent.silent, true);
  assert.equal(silent.delivered, false);
  assert.equal(f.state().sessions.main.panes.find(p => p.pane_id === 'w1:p4').prompts, undefined);
  f.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === 'w1:p4'; }); });
  assert.deepEqual(f.run(['recover', '--round', team.round], { env: secEnv }).pendingReports, []);

  // 秘书处于 blocked 时，PM 调 ops spawn 仍安全入队不丢单，提示用户处理或授权 --direct。
  f.mutateState(s => {
    s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === pm.pane; });
    s.sessions.main.panes.find(p => p.pane_id === 'w1:p4').agent_status = 'blocked';
  });
  const blockedQueue = f.run(['ops', 'spawn', 'frontend', '--context', team.context, '--task', 'ui-2', '--prompt', '等秘书恢复', '--secretary', secAddr], { env: pmEnv });
  assert.equal(blockedQueue.notifiedSecretary, false);
  assert.equal(blockedQueue.reason, 'secretary_blocked');
  assert.match(blockedQueue.note, /已入队.*暂未唤醒秘书/);
  assert.equal(f.run(['ops', 'status', blockedQueue.ops[0].op], { env: pmEnv }).status, 'pending');

  // 仅当用户明确授权传 --direct 时，应急直关放行；附 --op 可同步结单避免秘书恢复后重关。
  const closeQueued = f.run(['ops', 'close', fe.address, '--round', team.round, '--request-id', 'close-fe-1'], { env: pmEnv });
  assert.equal(closeQueued.notifiedSecretary, false);
  const directClosed = f.run(['close', fe.address, '--direct', '--op', closeQueued.ops[0].op], { env: pmEnv });
  assert.equal(directClosed.closed, fe.pane);
  assert.equal(directClosed.op, closeQueued.ops[0].op);
  assert.equal(f.run(['ops', 'status', closeQueued.ops[0].op], { env: pmEnv }).status, 'completed');
  // 已关面板按原 request-id 重提 ops close 幂等返回，不报面板离线。
  const closeDedup = f.run(['ops', 'close', fe.address, '--round', team.round, '--request-id', 'close-fe-1'], { env: pmEnv });
  assert.equal(closeDedup.ops[0].deduped, true);
  assert.equal(closeDedup.ops[0].status, 'completed');
});

test('队列原子批量校验、差量自重试不冲突、重启重绑待办面板、简单模式回报直达与 claimOp 互斥', async t => {
  const storeMod = await import('../skills/herdr-mattpocock-skills/scripts/store.mjs');

  // 1. 简单模式 spawn + notify 走 Herdr 直达，不被静默吞掉。
  const simpleF = fixture(t);
  const simpleInit = simpleF.init(['--mode', 'simple']);
  const simpleSpawn = simpleF.run(['spawn', 'frontend', '--context', simpleInit.context, '--task', 'simple-ui', '--prompt', '简单模式任务']);
  const simplePrompt = simpleF.sent().find(c => c[0] === 'agent' && c[1] === 'prompt')[3];
  const simpleReplyTo = /notify --to (hms:[A-Za-z0-9_-]+)/.exec(simplePrompt)[1];
  const simpleNotified = simpleF.run(['notify', '--to', simpleReplyTo, '--task', 'simple-ui', '--role', 'frontend', '--status', 'completed', '--summary', '直达发起者']);
  assert.equal(simpleNotified.delivered, true);
  assert.equal(simpleNotified.silent, undefined);
  assert.equal(simpleSpawn.record, null);

  // 2. 批量入队第二项校验失败时整批回滚不留脏数据；携带 configDelta 首次 recorded: false 后重试不自判冲突；claimOp 互斥不双认领。
  const f = fixture(t);
  const r = f.team(['--confirmed', '同意当前配置']);
  const badBatch = JSON.stringify([
    { role: 'frontend', task: 'ok-1', prompt: '正常项' },
    { role: 'frontend', task: 'bad-2', fresh: true, prompt: '缺 cwd 应整批失败' },
  ]);
  const badRes = spawnSync(process.execPath, [...f.command(['ops', 'spawn', '--context', r.context, '--batch'])], {
    cwd: f.project, env: f.env, encoding: 'utf8', input: badBatch,
  });
  assert.equal(badRes.status, 1);
  assert.deepEqual(f.run(['ops', 'status', '--round', r.round]).ops, []);

  const deltaQueued = f.run([
    'ops', 'spawn', 'tester', '--context', r.context, '--task', 'qa-retry', '--prompt', '带差量重试',
    '--on', 'tester', '--set', 'tester.tool=mock', '--set', 'tester.model=qa-v1', '--set', 'tester.carrier=herdr',
    '--confirmed', '确认新增 tester',
  ]);
  const opId = deltaQueued.ops[0].op;
  // claimOp 互斥：二次认领返回 null（不双消费）。
  const claimed1 = storeMod.claimOp(f.project, opId);
  assert.equal(claimed1?.status, 'running');
  assert.equal(storeMod.claimOp(f.project, opId), null);
  storeMod.updateOp(f.project, opId, { status: 'pending' });

  // 首次 drain 应用 configDelta 后遇到 recorded: false；重跑 ops apply 不自判冲突且认回原 run。
  f.env.HMS_TEST_NO_HERDR_ID = '1';
  const d1 = f.run(['ops', 'drain', '--round', r.round]);
  assert.equal(d1.results[0].status, 'failed');
  const firstRun = d1.results[0].result.run;
  delete f.env.HMS_TEST_NO_HERDR_ID;
  const d2 = f.run(['ops', 'apply', opId, '--round', r.round]);
  assert.equal(d2.results[0].status, 'completed');
  assert.equal(d2.results[0].result.run, firstRun);
  assert.equal(d2.results[0].result.recoveredRun, true);

  // 3. 重启恢复后，未消费的 ops_queue 自动将新成员的业务回报绑到新 PM 面板。
  const sec = { pane_id: 'w1:p4', workspace_id: 'w1', tab_id: 'w1:t4', terminal_id: 'old-sec',
    agent: 'codex', agent_status: 'idle', agent_session: { value: 'sec-thread' }, matchCaller: true };
  const pmCfg = { tool: 'codex', model: 'pm-m', effort: 'high', carrier: 'herdr' };
  const feCfg = { tool: 'claude-code', model: 'fe-m', effort: 'high', carrier: 'herdr' };
  const mf = multiSessionFixture(t, {
    roles: { pm: pmCfg, frontend: feCfg },
    sessions: { main: { panes: [sec], launches: { codex: { ...pmCfg, agent: 'codex' }, claude: { ...feCfg, agent: 'claude' } } } },
  });
  for (const exe of ['codex', 'claude']) fs.writeFileSync(path.join(mf.dir, 'bin', exe), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const tplTools = JSON.parse(fs.readFileSync(path.join(skillsDir, 'herdr-setup/templates/routing.json'), 'utf8')).tools;
  const routingFile = path.join(mf.project, '.agents/herdr/routing.json');
  const cfg = JSON.parse(fs.readFileSync(routingFile, 'utf8'));
  Object.assign(cfg.tools, { codex: tplTools.codex, 'claude-code': tplTools['claude-code'] });
  fs.writeFileSync(routingFile, JSON.stringify(cfg));
  const secEnv = { CODEX_THREAD_ID: 'sec-thread', HERDR_SOCKET_PATH: mf.sockets.main, HERDR_PANE_ID: 'w1:p4' };
  const team = mf.run(['init', '--mode', 'complex', '--title', '队列恢复重绑', '--on', 'pm,frontend', '--confirmed', '同意'], { env: secEnv });
  const pm = mf.run(['spawn', 'pm', '--context', team.context, '--task', 'lead', '--prompt', 'PM 协调'], { env: secEnv });
  const pmEnv = { ...secEnv, HERDR_PANE_ID: pm.pane, CODEX_THREAD_ID: pm.sessionId };
  mf.mutateState(s => { s.sessions.main.panes.forEach(p => { p.matchCaller = p.pane_id === pm.pane; }); });
  // PM 入队一个 frontend（未消费前发生重启）。
  mf.run(['ops', 'spawn', 'frontend', '--context', team.context, '--task', 'after-restart', '--prompt', '重启后派工'], { env: pmEnv });

  // 模拟重启：所有旧面板关闭，秘书在新面板 w1:p9 恢复并执行 recover，随后消费旧待办。
  const newSec = { ...sec, pane_id: 'w1:p9', tab_id: 'w1:t9', terminal_id: 'new-sec', matchCaller: true };
  mf.mutateState(s => {
    s.sessions.main.panes.forEach(p => { p.closed = true; p.matchCaller = false; });
    s.sessions.main.panes.push(newSec);
  });
  const resumedSecEnv = { ...secEnv, HERDR_PANE_ID: 'w1:p9' };
  const rec = mf.run(['recover', '--round', team.round], { env: resumedSecEnv });
  const resumedPmPane = mf.ref(rec.workers[0].address).pane;
  assert.notEqual(resumedPmPane, pm.pane);
  const drainedAfterRestart = mf.run(['ops', 'drain', '--round', team.round], { env: resumedSecEnv });
  assert.equal(drainedAfterRestart.results[0].status, 'completed');
  assert.equal(drainedAfterRestart.results[0].result.replyTo, resumedPmPane);
  assert.deepEqual(drainedAfterRestart.receipts, []);
});

test('队列 request-id 幂等去重，delivered: true, recorded: false 重试认回原 run 不重复开 PM', t => {
  const f = fixture(t);
  const r = f.team(['--confirmed', '同意当前配置']);
  const first = f.run(['ops', 'spawn', 'pm', '--context', r.context, '--task', 'lead', '--prompt', '接管开发', '--request-id', 'open-pm-1']);
  const dup = f.run(['ops', 'spawn', 'pm', '--context', r.context, '--task', 'lead', '--prompt', '接管开发', '--request-id', 'open-pm-1']);
  assert.equal(dup.ops[0].op, first.ops[0].op);
  assert.equal(dup.ops[0].deduped, true);

  // 首次 drain 时模拟面板已送达但暂未上报原生 ID（delivered: true, recorded: false）。
  f.env.HMS_TEST_NO_HERDR_ID = '1';
  const drain1 = f.run(['ops', 'drain', '--round', r.round]);
  assert.equal(drain1.results[0].status, 'failed');
  assert.equal(drain1.results[0].result.delivered, true);
  assert.equal(drain1.results[0].result.recorded, false);
  const originalRun = drain1.results[0].result.run;
  const splitCountAfterFirst = f.sent().filter(c => c[0] === 'pane' && c[1] === 'split').length;
  assert.equal(splitCountAfterFirst, 1);

  // 原生 ID 就绪后按单号重跑 ops apply：认回原 run 与面板完成补登，绝不二次分屏。
  delete f.env.HMS_TEST_NO_HERDR_ID;
  const drain2 = f.run(['ops', 'apply', first.ops[0].op, '--round', r.round]);
  assert.equal(drain2.results[0].status, 'completed');
  assert.equal(drain2.results[0].result.run, originalRun);
  assert.equal(drain2.results[0].result.recoveredRun, true);
  assert.equal(drain2.results[0].result.recorded, true);
  assert.equal(f.sent().filter(c => c[0] === 'pane' && c[1] === 'split').length, splitCountAfterFirst);
  assert.ok(f.read(r).includes('| visible-session | mock | observed-model | high | pm（团队派工与收尾） | 显式 |'));
});

test('自定义 checker 与 tester 在 setup、resolve --set、record update 和 argv --context 间完整往返不丢失', t => {
  const f = fixture(t);
  // setup apply 允许 checker 与 tester，且支持显式 carrier=herdr。
  const applied = spawnSync(process.execPath, [setup, 'apply', '--project', f.project], {
    input: JSON.stringify({
      roles: {
        checker: { tool: 'mock', model: 'checker-model', effort: 'medium' },
        tester: { tool: 'mock', model: 'tester-model', effort: 'high', carrier: 'herdr' },
      },
    }),
    encoding: 'utf8',
  });
  assert.equal(applied.status, 0, applied.stderr);
  const team = f.run(['init', '--on', 'checker,tester', '--confirmed', '确认自定义身份']);
  assert.equal(f.ref(team.context).roleConfig.checker.model, 'checker-model');
  assert.equal(f.ref(team.context).roleConfig.tester.carrier, 'herdr');
  assert.equal(f.run(['argv', 'checker', '--context', team.context, '--headless']).model, 'checker-model');
  assert.equal(f.run(['argv', 'tester', '--context', team.context]).model, 'tester-model');

  // 临时通过 resolve --set 与 record update 覆盖 checker，回读 context 后依然保留。
  const preview = f.run(['resolve', '--context', team.context, '--set', 'checker.model=round-checker', '--json']);
  assert.equal(preview.roles.checker.model, 'round-checker');
  const updated = f.run(['record', 'update', '--context', team.context, '--set', 'checker.model=round-checker', '--confirmed', '临时换 checker 型号']);
  assert.equal(f.ref(updated.context).roleConfig.checker.model, 'round-checker');
  assert.equal(f.run(['argv', 'checker', '--context', updated.context, '--headless']).model, 'round-checker');
});
