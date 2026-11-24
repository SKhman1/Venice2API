// LIVE check against a real account (spends 2 messages of its daily quota):
//   node test/live-agent.mjs <model>      e.g. venice-baconacc-agent
// Step 1 expects a native tool call; step 2 feeds the tool result back and expects an answer.
const model = process.argv[2] ?? 'venice-baconacc-agent';
const base = 'http://127.0.0.1:8787/v1/chat/completions';
const headers = { authorization: 'Bearer local', 'content-type': 'application/json' };

const tools = [
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a file from the local filesystem. Returns its contents.',
      parameters: { type: 'object', properties: { filePath: { type: 'string', description: 'Absolute path' } }, required: ['filePath'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Run a shell command.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  },
];

async function turn(messages) {
  const started = Date.now();
  const res = await fetch(base, { method: 'POST', headers, body: JSON.stringify({ model, stream: true, tools, messages }) });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${text}`);
  const events = text.split('\n\n').filter((b) => b.startsWith('data: ') && !b.includes('[DONE]')).map((b) => JSON.parse(b.slice(6)));
  const error = events.find((e) => e.error);
  if (error) throw new Error(error.error.message);
  const deltas = events.flatMap((e) => (e.choices ?? []).map((c) => c.delta));
  return {
    seconds: ((Date.now() - started) / 1000).toFixed(1),
    content: deltas.map((d) => d.content ?? '').join(''),
    reasoning: deltas.map((d) => d.reasoning_content ?? '').join(''),
    toolCalls: deltas.flatMap((d) => d.tool_calls ?? []),
    finish: events.flatMap((e) => (e.choices ?? []).map((c) => c.finish_reason)).filter(Boolean),
    usage: events.find((e) => e.usage)?.usage,
  };
}

const messages = [
  { role: 'system', content: 'You are OpenCode, an interactive CLI coding agent. Use the provided tools to inspect files. Be concise.' },
  { role: 'user', content: 'What does C:/work/notes.txt say? Read it, then answer in one sentence.' },
];

const first = await turn(messages);
console.log('STEP 1', JSON.stringify(first, null, 2));
if (!first.toolCalls.length) {
  console.log('No tool call in step 1.');
  process.exit(1);
}
const call = first.toolCalls[0];
messages.push({ role: 'assistant', content: first.content || null, tool_calls: [{ id: call.id, type: 'function', function: call.function }] });
messages.push({ role: 'tool', tool_call_id: call.id, content: 'Meeting moved to Thursday 3pm. Bring the Harnessport demo.' });

const second = await turn(messages);
console.log('STEP 2', JSON.stringify(second, null, 2));
process.exit(/thursday/i.test(second.content) ? 0 : 1);
