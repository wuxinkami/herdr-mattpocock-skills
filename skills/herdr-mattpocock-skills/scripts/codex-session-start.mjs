import { readFileSync } from 'node:fs';
import { registerCodexSession } from './hms.mjs';

const input = JSON.parse(readFileSync(0, 'utf8'));
let output = {};
if (input.hook_event_name === 'SessionStart' && typeof input.session_id === 'string') {
  const panel = registerCodexSession(input.session_id, { source: input.source, waitForReady: true });
  if (panel) {
    const { live, herdrSession, socket } = panel;
    output = { hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: `当前 Herdr 坐标：会话 ${herdrSession}，工作区 ${live.workspace_id}，标签页 ${live.tab_id}，面板 ${live.pane_id}，终端 ${live.terminal_id}，socket ${socket}。使用 HMS 开面板前，运行技能里的 hms where 重新核对。`,
    } };
  }
}
console.log(JSON.stringify(output));
