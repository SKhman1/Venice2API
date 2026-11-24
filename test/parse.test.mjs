import assert from 'node:assert/strict';
import test from 'node:test';
import { extractToolCalls, lenientJson, ThinkSplitter, ToolTextFilter } from '../src/parse.mjs';
import { renderRequest } from '../src/prompt.mjs';
import { venice } from '../src/providers/venice.mjs';

const tools = [
  { type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { filePath: { type: 'string' } } } } },
  { type: 'function', function: { name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
];

test('extracts multiple tool_call blocks and keeps the lead-in text', () => {
  const reply = 'Looking now.\n<tool_call>\n{"name":"read","arguments":{"filePath":"a.txt"}}\n</tool_call>\n<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>';
  const { content, toolCalls } = extractToolCalls(reply, tools);
  assert.equal(content, 'Looking now.');
  assert.deepEqual(toolCalls.map((c) => c.function.name), ['read', 'bash']);
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { filePath: 'a.txt' });
  assert.match(toolCalls[0].id, /^call_/);
});

test('repairs raw newlines, fences, trailing commas and a missing close tag', () => {
  const reply = '<tool_call>\n```json\n{"name":"bash","arguments":{"command":"echo a\necho b",},}\n```';
  const { toolCalls } = extractToolCalls(reply, tools);
  assert.equal(toolCalls.length, 1);
  assert.equal(JSON.parse(toolCalls[0].function.arguments).command, 'echo a\necho b');
});

test('drops hallucinated tool results and resolves name case', () => {
  const reply = '<tool_call>{"name":"Read","arguments":{"filePath":"x"}}</tool_call>\n<tool_result>fake</tool_result>';
  const { content, toolCalls } = extractToolCalls(reply, tools);
  assert.equal(content, '');
  assert.equal(toolCalls[0].function.name, 'read');
});

test('falls back to a bare JSON reply naming a known tool', () => {
  const { toolCalls } = extractToolCalls('```json\n{"tool_calls":[{"name":"bash","arguments":{"command":"pwd"}}]}\n```', tools);
  assert.equal(toolCalls[0].function.name, 'bash');
});

test('plain answers are not mistaken for calls', () => {
  const { content, toolCalls } = extractToolCalls('{"answer": 42}', tools);
  assert.equal(toolCalls.length, 0);
  assert.equal(content, '{"answer": 42}');
  assert.equal(lenientJson('{"a":1,}').a, 1);
});

test('parses <opencode_call tool="..."> blocks (args body, or wrapped)', () => {
  const reply =
    'Checking.\n<opencode_call tool="read">\n{"filePath":"a.txt"}\n</opencode_call>\n' +
    '<opencode_call tool="bash">{"name":"bash","arguments":{"command":"ls"}}</opencode_call>\n' +
    "<opencode_call tool='Read'>{\"filePath\":\"b\",\n}";
  const { content, toolCalls } = extractToolCalls(reply, tools);
  assert.equal(content, 'Checking.');
  assert.deepEqual(toolCalls.map((c) => [c.function.name, JSON.parse(c.function.arguments)]), [
    ['read', { filePath: 'a.txt' }],
    ['bash', { command: 'ls' }],
    ['read', { filePath: 'b' }],
  ]);
});

test('accepts arguments as attributes, self-closing tags and bare bodies', () => {
  const readTool = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' }, limit: { type: 'number' } }, required: ['path'] } } }];
  const { toolCalls } = extractToolCalls(
    '<opencode_call tool="read" path="package.json"/>\n' +
      '<opencode_call tool="read">src/server.mjs</opencode_call>\n' +
      '<opencode_call tool="read" path="a.txt">{"limit": 5}</opencode_call>',
    readTool,
  );
  assert.deepEqual(toolCalls.map((c) => JSON.parse(c.function.arguments)), [
    { path: 'package.json' },
    { path: 'src/server.mjs' },
    { path: 'a.txt', limit: 5 },
  ]);
});

test('ToolTextFilter hides a split <opencode_call tag', () => {
  const f = new ToolTextFilter(true);
  const out = ['Sure <open', 'code_ca', 'll tool="read">{}'].map((d) => f.push(d)).join('') + f.flush();
  assert.equal(out, 'Sure ');
});

test('ToolTextFilter never leaks a split <tool_call tag', () => {
  const f = new ToolTextFilter(true);
  const out = ['Hi there <to', 'ol_ca', 'll>{"name":"x"}', ' more'].map((d) => f.push(d)).join('') + f.flush();
  assert.equal(out, 'Hi there ');
  const g = new ToolTextFilter(true);
  assert.equal(g.push('a < b <t') + g.flush(), 'a < b <t');
});

test('ThinkSplitter routes <think> text to reasoning across chunk borders', () => {
  const s = new ThinkSplitter();
  const parts = ['<thi', 'nk>plan', ' it</th', 'ink>Answer'].map((d) => s.push(d));
  parts.push(s.flush());
  assert.equal(parts.map((p) => p.reasoning).join(''), 'plan it');
  assert.equal(parts.map((p) => p.content).join(''), 'Answer');
});

test('renderRequest alternates roles and renders tool history', () => {
  const r = renderRequest({
    tools,
    messages: [
      { role: 'system', content: 'You are OpenCode.' },
      { role: 'user', content: [{ type: 'text', text: 'Read a.txt' }] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"filePath":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'hello' },
      { role: 'tool', tool_call_id: 'c2', content: 'second' },
    ],
  });
  assert.deepEqual(r.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(r.messages[1].content, /<invoke name="read">\n\{"filePath":"a.txt"\}\n<\/invoke>/);
  assert.match(r.messages[2].content, /<result name="read">\nhello/);
  assert.doesNotMatch(r.system, /<tool_call>\n\{/); // never teach the syntax agentic sites intercept
  assert.match(r.system, /^You are OpenCode\.[\s\S]*# Tool use[\s\S]*### bash/);
  assert.match(r.transcript, /=== ASSISTANT ===$/);
});

test('no tools (e.g. compaction) means no tool protocol', () => {
  const r = renderRequest({ messages: [{ role: 'system', content: 'Summarize.' }, { role: 'user', content: 'x' }] });
  assert.equal(r.toolsActive, false);
  assert.doesNotMatch(r.system, /Tool use/);
  assert.doesNotMatch(r.messages.at(-1).content, /Harness reminder/);
});

test('venice line parser handles NDJSON, SSE and OpenAI chunks', () => {
  assert.deepEqual(venice.parseLine('{"kind":"content","content":"Hi"}'), { content: 'Hi' });
  assert.deepEqual(venice.parseLine('data: {"choices":[{"delta":{"content":"A"}}]}'), { content: 'A', reasoning: '' });
  assert.deepEqual(venice.parseLine('{"kind":"reasoning","content":"hm"}'), { reasoning: 'hm' });
  assert.equal(venice.parseLine('{"kind":"meta","usage":{}}'), null);
  assert.deepEqual(venice.parseLine('data: [DONE]'), { done: true });
  assert.ok(venice.parseLine('{"error":"quota"}').error);
});

test('parses DeepSeek DSML / invoke-style native tool calls (classic mode)', () => {
  const reply = '\n\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="read">\n{"path": "C:/work/notes.txt"}\n</opencode_call>';
  const { content, toolCalls } = extractToolCalls(reply, tools);
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].function.name, 'read');
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { filePath: undefined, path: 'C:/work/notes.txt' }.path ? { path: 'C:/work/notes.txt' } : {});
  assert.doesNotMatch(content, /DSML|invoke/);
});

test('invoke-style only fires on known tool names', () => {
  const { toolCalls } = extractToolCalls('I will invoke name="imagine" {"q":1}', tools);
  assert.equal(toolCalls.length, 0);
});

test('parses Anthropic <parameter> tags inside invoke (the empty-{} bug)', () => {
  const reply = 'Running it.\n<invoke name="bash">\n<parameter name="command">ls -la</parameter>\n</invoke>';
  const { toolCalls } = extractToolCalls(reply, tools);
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].function.name, 'bash');
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { command: 'ls -la' });
});

test('coerces <parameter> values and handles multiple params', () => {
  const t = [{ type: 'function', function: { name: 'write', parameters: { type: 'object', properties: { path: {}, lines: {}, overwrite: {} } } } }];
  const reply = '<invoke name="write"><parameter name="path">a.txt</parameter><parameter name="lines">5</parameter><parameter name="overwrite">true</parameter></invoke>';
  const { toolCalls } = extractToolCalls(reply, t);
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { path: 'a.txt', lines: 5, overwrite: true });
});
