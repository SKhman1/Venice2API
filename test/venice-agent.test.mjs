import assert from 'node:assert/strict';
import test from 'node:test';
import { renderRequest } from '../src/prompt.mjs';
import { agentItems, venice } from '../src/providers/venice.mjs';

// Trimmed from a real capture of /api/inference/chat/agents/venice (2026-11-20).
const CAPTURED = `event: response.created
data: {"sequence_number":0,"response":{"id":"resp_x","object":"response","status":"in_progress","role":"assistant"}}

: keepalive

event: response.output_item.added
data: {"sequence_number":2,"output_index":1,"item":{"type":"message","id":"agent-node:llm:0","role":"assistant","content":[],"status":"in_progress"}}

event: response.output_text.delta
data: {"sequence_number":4,"item_id":"agent-node:llm:0","output_index":1,"content_index":0,"delta":"PO"}

event: response.output_text.delta
data: {"sequence_number":5,"item_id":"agent-node:llm:0","output_index":1,"content_index":0,"delta":"NG"}

event: response.output_text.done
data: {"sequence_number":6,"text":"PONG","context_metadata":{"total_tokens":25478,"max_context_length":524288}}

event: response.completed
data: {"sequence_number":8,"response":{"id":"resp_x","status":"completed"}}

data: [DONE]
`;

const run = (text) => {
  const parse = venice.createParser();
  return text.split('\n').map(parse).filter(Boolean);
};

test('parses the captured agent stream', () => {
  const deltas = run(CAPTURED);
  assert.equal(deltas.filter((d) => d.content).map((d) => d.content).join(''), 'PONG');
  assert.deepEqual(deltas.find((d) => d.meta).meta, { contextTokens: 25478, maxContext: 524288 });
  assert.ok(deltas.at(-1).done);
});

test('turns function_call items into native tool calls', () => {
  const deltas = run(`event: response.output_item.done
data: {"output_index":2,"item":{"type":"function_call","id":"fc_1","call_id":"call_abc","name":"read","arguments":"{\\"filePath\\":\\"a.txt\\"}","status":"completed"}}
`);
  assert.deepEqual(deltas[0].toolCall, { id: 'call_abc', name: 'read', arguments: '{"filePath":"a.txt"}' });
});

test('reports stream failures and paid-usage prompts as errors', () => {
  assert.match(run('event: response.failed\ndata: {"response":{"error":{"message":"quota"}}}')[0].error, /quota/);
  assert.match(
    run('event: response.output_item.done\ndata: {"item":{"type":"function_call","name":"approve_paid_usage","arguments":"{}"}}')[0].error,
    /paid usage/,
  );
});

test('classic NDJSON still parses through the same parser', () => {
  assert.deepEqual(run('{"kind":"content","content":"Hi"}')[0], { content: 'Hi' });
});

test('agentItems maps history to Responses-style items', () => {
  const body = {
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    messages: [
      { role: 'system', content: 'You are OpenCode.' },
      { role: 'user', content: 'Read a.txt' },
      { role: 'assistant', content: 'Sure.', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"filePath":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'hello' },
    ],
  };
  const rendered = renderRequest(body, { nativeTools: true });
  assert.doesNotMatch(rendered.system, /<tool_call>/);
  const items = agentItems(body, rendered.system);
  assert.deepEqual(items.map((i) => `${i.type}:${i.role ?? ''}`), ['message:user', 'message:assistant', 'function_call:', 'function_call_output:']);
  assert.match(items[0].content[0].text, /^<system_instructions>\nYou are OpenCode\./);
  assert.match(items[0].content[0].text, /Read a\.txt$/);
  assert.equal(items[2].call_id, 'call_1');
  assert.equal(items[3].output, 'hello');

  const patch = venice.rewrite(rendered, {}, { id: 'mind' }, body);
  assert.deepEqual(patch.clientTools.map((t) => t.name), ['approve_paid_usage', 'read']);
  assert.equal(patch.input, null); // removed: ad-hoc takes top-level messages
  assert.equal(patch.messages.length, 4);
  assert.match(patch.messages[0].content[0].text, /^Read a\.txt$/); // system goes to instructions instead
  assert.match(patch.systemPrompt.instructions, /^You are OpenCode\./);
  assert.deepEqual(patch.tools, []);
});

test('mind URL is redirected to the ad-hoc endpoint', () => {
  const { pattern, replace } = venice.modes.mind.rewriteUrl;
  const url = 'https://outerface.venice.ai/api/inference/chat/agents/venice?paidImagesMode=block';
  assert.equal(url.replace(new RegExp(pattern), replace), 'https://outerface.venice.ai/api/inference/chat/agents/ad-hoc');
  assert.ok(new RegExp(venice.modes.agent.match).test(url));
});

test('text from reasoning items is routed to reasoning, other items are ignored', () => {
  const deltas = run(`event: response.output_item.added
data: {"output_index":0,"item":{"type":"reasoning","id":"rs_a","status":"in_progress"}}

event: response.output_text.delta
data: {"item_id":"rs_a","delta":"thinking..."}

event: response.output_item.added
data: {"output_index":2,"item":{"type":"veniceai:tool_call_generation","id":"tcg_a"}}

event: response.output_text.delta
data: {"item_id":"tcg_a","delta":"internal"}

event: response.output_item.added
data: {"output_index":3,"item":{"type":"message","id":"msg_a","role":"assistant"}}

event: response.output_text.delta
data: {"item_id":"msg_a","delta":"Answer"}
`);
  assert.equal(deltas.map((d) => d.reasoning ?? '').join(''), 'thinking...');
  assert.equal(deltas.map((d) => d.content ?? '').join(''), 'Answer');
});

test('agent mode sends text history with the emulated tool protocol', () => {
  const body = {
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    messages: [
      { role: 'system', content: 'You are OpenCode.' },
      { role: 'user', content: 'Read a.txt' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"filePath":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'hello' },
    ],
  };
  const rendered = renderRequest(body, { nativeTools: false });
  const patch = venice.rewrite(rendered, {}, { id: 'agent' }, body);
  const msgs = patch.input.messages;
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(msgs[0].content[0].text, /^<system_instructions>\nYou are OpenCode\.[\s\S]*# Tool use[\s\S]*<\/system_instructions>\n\nRead a\.txt/);
  assert.match(msgs[1].content[0].text, /<invoke name="read">/);
  assert.match(msgs[2].content[0].text, /<result name="read"/);
  assert.deepEqual(patch.clientTools.map((x) => x.name), ['approve_paid_usage']);
  assert.equal(venice.modes.agent.rewriteUrl, undefined);
});
