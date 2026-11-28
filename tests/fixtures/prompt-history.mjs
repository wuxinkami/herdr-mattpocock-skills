import fs from 'node:fs';
import path from 'node:path';

export function appendPromptInput(profile, tool, sessionId, text, { queued = false, time = Date.now(), codexResponseItem = false } = {}) {
  if (!sessionId) return;
  const timestamp = new Date(time).toISOString();
  let file, row;
  if (tool === 'agy') {
    file = path.join(profile, '.gemini', 'antigravity-cli', 'history.jsonl');
    row = { display: text, timestamp: time, conversationId: sessionId };
  } else if (tool === 'codex') {
    file = path.join(profile, '.codex', 'sessions', `rollout-fixture-${sessionId}.jsonl`);
    row = codexResponseItem
      ? { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } }
      : { timestamp, type: 'event_msg', payload: { type: 'user_message', message: text } };
  } else if (tool === 'claude' || tool === 'claude-code') {
    file = path.join(profile, '.claude', 'projects', 'fixture', `${sessionId}.jsonl`);
    row = queued ? { timestamp, sessionId, type: 'queue-operation', operation: 'enqueue', content: text }
      : { timestamp, sessionId, type: 'user', message: { role: 'user', content: text } };
  } else {
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + '\n');
}
