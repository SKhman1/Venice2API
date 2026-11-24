// End-to-end check without touching Venice: a local page that behaves like Venice classic
// chat (textarea -> POST /api/inference/chat -> NDJSON stream) driven by the real bridge
// in a real Chrome (separate temp profile). Run: node test/e2e-mock.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOCK_PORT = 18901;
const BRIDGE_PORT = 18902;
const received = [];
let limitedHits = 0;

const PAGE = `<!doctype html><html><body>
<div data-testid="account-menu">Tester 0 Credits</div>
<textarea placeholder="Ask anything privately..."></textarea>
<button aria-label="Submit chat">send</button>
<div id="out"></div>
<script>
document.querySelector('button').onclick = async () => {
  const text = document.querySelector('textarea').value;
  const res = await fetch('/api/inference/chat' + location.search, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: [{ role: 'user', content: text }], systemPrompt: '', modelId: 'mock-model', includeVeniceSystemPrompt: true, webEnabled: true }) });
  const reader = res.body.getReader(); const dec = new TextDecoder();
  for (;;) { const { done, value } = await reader.read(); if (done) break; document.getElementById('out').textContent += dec.decode(value); }
};
</script></body></html>`;

const REPLY = [
  '{"kind":"meta","model":"mock"}\n',
  '{"kind":"content","content":"<think>need the file</think>I will read it.\\n<tool_"}\n',
  '{"kind":"content","content":"call>\\n{\\"name\\":\\"read\\",\\"arguments\\":{\\"filePath\\":\\"a.txt\\"}}\\n</tool_call>"}\n',
];

const mock = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/html' });
    return res.end(PAGE);
  }
  let body = '';
  for await (const c of req) body += c;
  if (req.url.includes('limited')) {
    limitedHits += 1;
    res.writeHead(429, { 'content-type': 'application/json' });
    return res.end('{}');
  }
  received.push(JSON.parse(body));
  res.writeHead(200, { 'content-type': 'text/html' }); // real Venice streams as text/html
  for (const line of REPLY) {
    res.write(line);
    await new Promise((r) => setTimeout(r, 150));
  }
  res.end();
});
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

const USE_RELAY = process.argv.includes('--relay');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'harnessport-e2e-'));
const configFile = path.join(tmp, 'accounts.json');
writeFileSync(
  configFile,
  JSON.stringify({
    port: BRIDGE_PORT,
    token: 'test',
    logDir: path.join(tmp, 'logs'),
    accounts: [
      {
        id: 'mock',
        provider: 'venice',
        browser: USE_RELAY ? 'extension' : 'profile',
        profile: path.join(tmp, 'profile'),
        headless: true,
        modes: { classic: { url: `http://127.0.0.1:${MOCK_PORT}/chat`, match: `127\\.0\\.0\\.1:${MOCK_PORT}/api/inference/chat` } },
      },
      // An account whose site always answers 429 (daily limit), for pool failover.
      {
        id: 'limited',
        provider: 'venice',
        browser: 'profile',
        profile: path.join(tmp, 'profile-limited'),
        headless: true,
        modes: { classic: { url: `http://127.0.0.1:${MOCK_PORT}/chat?limited=1`, match: `127\\.0\\.0\\.1:${MOCK_PORT}/api/inference/chat` } },
      },
    ],
    models: [
      { id: 'mock-classic', account: 'mock', mode: 'classic' },
      { id: 'mock-pool', accounts: ['limited', 'mock'], mode: 'classic' },
    ],
  }),
);

const bridge = spawn(process.execPath, [path.join(ROOT, 'src', 'server.mjs')], {
  env: { ...process.env, HARNESSPORT_CONFIG: configFile },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let bridgeLog = '';
bridge.stdout.on('data', (d) => (bridgeLog += d));
bridge.stderr.on('data', (d) => (bridgeLog += d));

let fakeExtension = null;
const cleanup = () => {
  bridge.kill();
  mock.close();
  fakeExtension?.close();
};

/**
 * Stand-in for extension/background.js: same wire protocol, but forwards to a Chrome
 * debugging port instead of chrome.debugger (unpacked extensions cannot be auto-loaded
 * into branded Chrome from the command line).
 */
async function startFakeExtension() {
  const { launchChrome, createTab, CDP } = await import('../src/chrome.mjs');
  const chrome = await launchChrome({ profileDir: path.join(tmp, 'relay-profile'), headless: true });
  const tabs = new Map();
  const ws = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/relay?token=test&account=mock`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('fake extension could not connect'));
  });
  const send = (m) => ws.send(JSON.stringify(m));
  send({ op: 'hello', account: 'mock', version: 'fake' });
  ws.onmessage = async (event) => {
    const m = JSON.parse(event.data);
    const reply = (result, error) => send({ id: m.id, ok: !error, result, error });
    try {
      if (m.op === 'openTab') {
        const { targetId, wsUrl } = await createTab(chrome.port, m.url);
        const cdp = new CDP(wsUrl);
        await cdp.connect();
        const tabId = tabs.size + 1;
        tabs.set(tabId, { cdp, targetId });
        for (const method of ['Runtime.bindingCalled']) {
          cdp.on(method, (params) => send({ op: 'event', tabId, method, params }));
        }
        return reply({ tabId });
      }
      if (m.op === 'cdp') return reply((await tabs.get(m.tabId).cdp.send(m.method, m.params)) ?? {});
      if (m.op === 'closeTab') return reply({});
      return reply({});
    } catch (error) {
      reply(undefined, error.message);
    }
  };
  return {
    close() {
      ws.close();
      chrome.child.kill();
    },
  };
}

try {
  for (let i = 0; i < 40; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`)).ok) break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (USE_RELAY) {
    fakeExtension = await startFakeExtension();
    await new Promise((r) => setTimeout(r, 300));
    const health = await (await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`)).json();
    assert.equal(health.relay[0]?.account, 'mock', 'relay did not register the fake extension');
  }

  const request = {
    model: 'mock-classic',
    stream: true,
    tools: [{ type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { filePath: { type: 'string' } } } } }],
    messages: [
      { role: 'system', content: 'You are OpenCode, a coding agent.' },
      { role: 'user', content: 'What is in a.txt?' },
    ],
  };
  const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const events = text
    .split('\n\n')
    .filter((b) => b.startsWith('data: ') && !b.includes('[DONE]'))
    .map((b) => JSON.parse(b.slice(6)));
  const deltas = events.flatMap((e) => e.choices.map((c) => c.delta));
  const content = deltas.map((d) => d.content ?? '').join('');
  const reasoning = deltas.map((d) => d.reasoning_content ?? '').join('');
  const calls = deltas.flatMap((d) => d.tool_calls ?? []);
  const finish = events.flatMap((e) => e.choices.map((c) => c.finish_reason)).filter(Boolean);
  const usage = events.find((e) => e.usage)?.usage;

  assert.equal(content.trim(), 'I will read it.', `content was ${JSON.stringify(content)}`);
  assert.equal(reasoning, 'need the file');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'read');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { filePath: 'a.txt' });
  assert.deepEqual(finish, ['tool_calls']);
  assert.ok(usage.prompt_tokens > 0);

  // The page typed a placeholder, but the hook must have swapped in the real conversation.
  assert.equal(received.length, 1);
  const sent = received[0];
  assert.match(sent.systemPrompt, /^You are OpenCode[\s\S]*# Tool use/);
  assert.equal(sent.prompt.at(-1).role, 'user');
  assert.match(sent.prompt.at(-1).content, /What is in a\.txt\?/);
  assert.equal(sent.includeVeniceSystemPrompt, false);
  assert.equal(sent.webEnabled, false);
  assert.equal(sent.modelId, 'mock-model');

  // Local title shortcut must not touch the browser.
  const titleRes = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'mock-classic',
      messages: [
        { role: 'system', content: 'You name conversations so the user can find them later in a list of past sessions.' },
        { role: 'user', content: 'Fix the flaky login test in auth module' },
      ],
    }),
  });
  const title = await titleRes.json();
  assert.equal(title.choices[0].message.content, 'Fix the flaky login test in auth module');
  assert.equal(received.length, 1);

  // Pool failover: "limited" answers 429, so the turn must complete on "mock" without an error,
  // and the next turn must skip "limited" (marked exhausted for today).
  const poolTurn = async () => {
    const r = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ ...request, model: 'mock-pool', stream: false }),
    });
    const json = await r.json();
    assert.equal(r.status, 200, JSON.stringify(json));
    assert.equal(json.choices[0].message.tool_calls[0].function.name, 'read');
  };
  if (!USE_RELAY) {
    await poolTurn();
    assert.equal(limitedHits, 1);
    assert.equal(received.length, 2);
    await poolTurn();
    assert.equal(limitedHits, 1, 'exhausted account should be skipped');
    assert.equal(received.length, 3);
  }

  console.log(`E2E OK (${USE_RELAY ? 'extension relay' : 'separate profile'}): rewrite, streaming, <think> split, tool_calls, usage, title shortcut${USE_RELAY ? '' : ', pool failover'}`);
} catch (error) {
  console.error('E2E FAILED:', error.message);
  console.error('--- bridge log ---\n' + bridgeLog);
  process.exitCode = 1;
} finally {
  cleanup();
}
