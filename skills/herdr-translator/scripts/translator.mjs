#!/usr/bin/env node
// herdr-translator 的机械操作脚本：查询同标签页身份与翻译者、手动登记翻译者、
// 发言方投递待译正文、翻译者将用户回复准确回传原面板。
import fs from 'node:fs';
import {
  agentInfo, deliverPanelPrompt, herdr, inspectTab, isMainModule, nowIso, observePanelPrompt, paneDisplay, panelSessionId, senderPanel,
} from '../../herdr-mattpocock-skills/scripts/hms.mjs';
import {
  clearTabTranslator, markTabMessageReplied, readTabState, recordTabMessage, registerTabTranslator, resolveReplyTarget, updateTabState,
} from '../../herdr-mattpocock-skills/scripts/tab-state.mjs';

const BOOL = new Set(['replace', 'help']);
const STATUS_MAP = {
  waiting_reply: 'waiting_reply',
  waiting: 'waiting_reply',
  reply: 'waiting_reply',
  pending: 'waiting_reply',
  等待回复: 'waiting_reply',
  completed: 'completed',
  done: 'completed',
  已完成: 'completed',
};
const STATUS_LABEL = { waiting_reply: '等待回复', completed: '已完成' };
const KINDS = new Set(['final', 'grill', 'retroactive']);

const out = data => process.stdout.write(`${typeof data === 'string' ? data : JSON.stringify(data, null, 2)}\n`);

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    const name = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (BOOL.has(key)) { o[name] = true; continue; }
    const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (val === undefined) throw new Error(`--${key} 缺少值`);
    o[name] = val;
  }
  return o;
}

function readMessage(o) {
  let msg = o.message ?? o.text;
  if (msg === undefined && !process.stdin.isTTY) msg = fs.readFileSync(0, 'utf8');
  if (typeof msg !== 'string' || !msg.trim()) {
    throw new Error('缺少消息正文（请传 --message 或通过标准输入传入）');
  }
  return msg.replace(/\r\n/g, '\n').trimEnd();
}

function normalizeStatus(raw) {
  const key = String(raw ?? 'waiting_reply').trim().toLowerCase();
  const mapped = STATUS_MAP[key] ?? STATUS_MAP[String(raw ?? '').trim()];
  if (!mapped) throw new Error('--status 仅支持 waiting_reply 或 completed');
  return mapped;
}

function tabWithConfirmedTranslations(o) {
  const tab = inspectTab(o);
  const { translator, herdrSocket: socket, workspace } = tab;
  if (!translator) return tab;
  const state = readTabState(socket, workspace, tab.tab);
  const pending = Object.entries(state.pendingDeliveries).filter(([, attempt]) =>
    attempt.translation && !attempt.acceptance && attempt.pane === translator.pane &&
    attempt.terminal === translator.terminal && attempt.tool === translator.tool);
  if (!pending.length) return tab;
  const live = agentInTab(tab, translator);
  if (!live) return tab;
  const accepted = pending.flatMap(([key, attempt]) => {
    const acceptance = observePanelPrompt(socket, live, attempt);
    return acceptance ? [{ key, attempt, acceptance }] : [];
  });
  if (!accepted.length) return tab;
  updateTabState(socket, workspace, tab.tab, current => {
    for (const { key, attempt, acceptance } of accepted) {
      const original = current.pendingDeliveries[key];
      if (original?.id !== attempt.id) continue;
      original.acceptance = acceptance;
      recordTabMessage(current, original.translation);
    }
  });
  return inspectTab(o);
}

function cmdTab(o) {
  out(tabWithConfirmedTranslations(o));
}

function cmdRegister(o) {
  const tab = inspectTab(o);
  const { socket, live } = senderPanel(o);
  const livePanes = tab.panes.map(p => ({ pane_id: p.pane, terminal_id: p.terminal }));
  const otherHmsTranslator = tab.translators.find(p =>
    p.source === 'hms' && (p.pane !== live.pane_id || p.terminal !== live.terminal_id));
  if (otherHmsTranslator && !o.replace) {
    throw new Error(`当前标签页已有 HMS 翻译者面板 ${otherHmsTranslator.pane}（${otherHmsTranslator.tool}）；若要接管请加 --replace`);
  }
  const sessionId = panelSessionId(socket, live) ?? null;
  const { result } = registerTabTranslator(socket, live.workspace_id, live.tab_id, {
    pane: live.pane_id,
    terminal: live.terminal_id,
    tool: live.agent,
    sessionId,
    source: 'manual',
    registeredAt: nowIso(),
  }, { replace: Boolean(o.replace), livePanes });

  let name = live.name ?? null;
  if (!name || !name.startsWith('hms-')) {
    const desired = `hms-translator-${live.pane_id.replace(/[^a-z0-9_-]/gi, '-')}`.slice(0, 32);
    const renamed = herdr(['agent', 'rename', live.pane_id, desired], { socket, allowFail: true });
    if (renamed) name = desired;
  }
  out({
    registered: true,
    alreadyRegistered: result.alreadyRegistered,
    replaced: result.replaced?.pane ?? null,
    pane: live.pane_id,
    terminal: live.terminal_id,
    tool: live.agent,
    sessionId,
    workspace: live.workspace_id,
    tab: live.tab_id,
    herdrSocket: socket,
    name,
  });
}

function cmdUnregister(o) {
  const { socket, live } = senderPanel(o);
  const cleared = clearTabTranslator(socket, live.workspace_id, live.tab_id, {
    pane: live.pane_id,
    terminal: live.terminal_id,
  });
  out({ unregistered: cleared, pane: live.pane_id, workspace: live.workspace_id, tab: live.tab_id });
}

function agentInTab(tab, target) {
  const live = agentInfo(tab.herdrSocket, target.pane);
  if (live && live.terminal_id === target.terminal && live.workspace_id === tab.workspace && live.tab_id === tab.tab) return live;
  return null;
}

function cmdSend(o) {
  const message = readMessage(o);
  const status = normalizeStatus(o.status);
  const kind = o.kind ?? 'final';
  if (!KINDS.has(kind)) throw new Error('--kind 仅支持 final、grill 或 retroactive');

  const tab = inspectTab(o);
  const selfPane = tab.panes.find(p => p.self);
  if (!selfPane) throw new Error('无法确认当前发言面板');
  if (selfPane.role === 'grill' && selfPane.review) {
    throw new Error('从 grill 请用本轮派工的 notify 地址向主 grill 回报。由主 grill 汇总后向用户提问');
  }
  if (tab.translatorConflict) {
    const panes = tab.translators.map(t => t.display).join('、');
    throw new Error(`当前标签页存在多个翻译者面板（${panes}），请先在目标翻译者面板运行 register --replace 确定唯一翻译者`);
  }
  if (!tab.translator) {
    throw new Error(`当前标签页（${tab.tab}）未找到翻译者面板`);
  }
  if (tab.translator.pane === selfPane.pane && tab.translator.terminal === selfPane.terminal) {
    throw new Error('当前面板就是翻译者自身，不能向自己发送待译消息');
  }

  const liveTranslator = agentInTab(tab, tab.translator);
  const translatorDisplay = tab.translator.display;
  if (!liveTranslator) {
    throw new Error(`面板 ${translatorDisplay} 已关闭或会话身份已变更，消息未送达`);
  }
  const label = o.label?.trim() || selfPane.role || selfPane.label;
  const receipt = deliverPanelPrompt(tab.herdrSocket, liveTranslator, message, {
    scope: ['translate', selfPane.pane, selfPane.terminal, selfPane.sessionId, selfPane.role, label, status, kind],
    expectedSession: tab.translator.sessionId,
    targetDisplay: translatorDisplay,
    translation: { pane: selfPane.pane, terminal: selfPane.terminal, role: selfPane.role, label,
      tool: selfPane.tool, sessionId: selfPane.sessionId, status, kind },
    format: (body, attempt) => [
      '[HERDR_TRANSLATE_IN]',
      `message_num: #${attempt.translation.num}`,
      // 已加载旧版技能的翻译者仍从 source_num 取展示编号。
      `source_num: #${attempt.translation.num}`,
      `source_role: ${selfPane.role ?? label}`,
      `source_label: ${label}`,
      `source_tool: ${selfPane.tool}`,
      `source_pane: ${selfPane.pane}`,
      `source_terminal: ${selfPane.terminal}`,
      `status: ${STATUS_LABEL[status]}`,
      `kind: ${kind}`,
      `delivery_id: ${attempt.id}`,
      '',
      body,
      '[/HERDR_TRANSLATE_IN]',
    ].join('\n'),
    onAccepted: (state, attempt) => recordTabMessage(state, attempt.translation),
  });
  out({
    ...receipt,
    sourceNum: receipt.messageNum,
    sourceLabel: label,
    sourceRole: selfPane.role,
    sourcePane: selfPane.pane,
    sourceDisplay: selfPane.display,
    translatorPane: liveTranslator.pane_id,
    translatorDisplay,
    translatorTool: liveTranslator.agent,
    status,
    kind,
  });
}

function cmdReply(o) {
  const message = readMessage(o);
  const tab = tabWithConfirmedTranslations(o);
  const target = resolveReplyTarget(tab.senders, o.to);
  const liveTarget = agentInTab(tab, target);
  const toDisplay = paneDisplay(target.pane, target.role);
  if (!liveTarget) {
    throw new Error(`译文 #${target.num} 的来源面板 ${toDisplay} 已关闭或会话身份已变更，回复未送达`);
  }
  const receipt = deliverPanelPrompt(tab.herdrSocket, liveTarget, message, {
    scope: ['translation-reply', target.num],
    expectedSession: target.sessionId,
    targetDisplay: toDisplay,
    format: (body, attempt) => `[来自用户（经翻译者转述，回复译文 #${target.num}）]\n[HMS_DELIVERY ${attempt.id}]\n${body}`,
    onAccepted: state => markTabMessageReplied(state, target.num, nowIso()),
  });
  out({
    ...receipt,
    toNum: target.num,
    toLabel: target.label,
    toRole: target.role,
    toPane: liveTarget.pane_id,
    toDisplay,
    toTool: liveTarget.agent,
  });
}

const HELP = `translator — Herdr 同标签页翻译者通信

  tab [--herdr-session NAME] [--parent PANE或地址] [--session-id ID] [--round R | --context C] [--project DIR]
                                                         查看当前标签页的存活面板、翻译者与译文状态
  register [--replace] [--herdr-session NAME] [--parent PANE或地址] [--session-id ID]
                                                         将当前面板登记为本标签页的翻译者
  unregister [--herdr-session NAME] [--parent PANE或地址] [--session-id ID]
                                                         取消当前面板的翻译者登记
  send [--status waiting_reply|completed] [--kind final|grill|retroactive] [--label 名称] [--message 正文]
                                                         向同标签页翻译者投递待译正文（也支持从标准输入读取）
  reply [--to #编号|身份|面板ID] [--message 正文]         将用户回复回传给对应发言面板（也支持从标准输入读取）`;

export function main(argv) {
  const o = parseArgs(argv);
  const cmd = o._[0];
  if (!cmd || o.help || cmd === 'help') return out(HELP);
  const table = { tab: cmdTab, register: cmdRegister, unregister: cmdUnregister, send: cmdSend, reply: cmdReply };
  if (!table[cmd]) throw new Error(`未知命令 ${cmd}；运行 translator help 查看用法`);
  return table[cmd](o);
}

if (isMainModule(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) {
    process.stderr.write(`herdr-translator: ${e.message}\n`);
    process.exitCode = 1;
  }
}
