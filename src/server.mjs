import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { loadConfig, ROOT } from './config.mjs';
import { extractToolCalls, ThinkSplitter, ToolTextFilter } from './parse.mjs';
import { estimateTokens, renderRequest, textOf } from './prompt.mjs';
import { getProvider, resolveMode } from './providers/index.mjs';
import { RelayHub } from './relay.mjs';
import { BridgeError, runTurn } from './runner.mjs';
import { BrowserSession } from './session.mjs';

const config = loadConfig();
const hub = new RelayHub({
  token: config.token,
  known: [...config.accounts.values()].filter((a) => a.browser === 'extension').map((a) => a.chrome ?? a.id),
});
const sessions = new Map();
const locks = new Map();

function sessionFor(accountId) {
  if (!sessions.has(accountId)) {
    const account = config.accounts.get(accountId);
    const provider = getProvider(account.provider);
    sessions.set(accountId, new BrowserSession(account, ROOT, { hub, home: provider.home }));
  }
  return sessions.get(accountId);
}

/** One request per account at a time; web chats cannot run two turns in one tab. */
async function withLock(accountId, fn) {
  const previous = locks.get(accountId) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  locks.set(accountId, previous.then(() => current));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

// ---------------------------------------------------------------------------
// Local shortcuts: OpenCode's title/summary agents would each burn a web request.

const TITLE_MARKER = /You name conversations so the user can find them/i;
const SUMMARY_MARKER = /Summarize what was done in this conversation\. Write like a pull request description/i;

function localShortcut(body) {
  const system = (body.messages ?? []).filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
  if (config.localShortcuts.title && TITLE_MARKER.test(system)) {
    const firstUser = textOf(body.messages.find((m) => m.role === 'user')?.content ?? '');
    const line = firstUser.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const words = line.split(' ').slice(0, 8).join(' ');
    return (words.length > 60 ? `${words.slice(0, 57)}...` : words) || 'New session';
  }
  if (config.localShortcuts.summary && SUMMARY_MARKER.test(system)) {
    const lastAssistant = [...body.messages].reverse().find((m) => m.role === 'assistant' && textOf(m.content).trim());
    const text = textOf(lastAssistant?.content ?? '').replace(/\s+/g, ' ').trim();
    return text.split(/(?<=[.!?])\s/).slice(0, 2).join(' ').slice(0, 400) || 'Worked on the task in this session.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Account pools: skip accounts that hit their daily limit today, fail over on 429 / not signed in /
// extension not connected.

const exhausted = new Map(); // accountId -> day key when it returned 429
const dayKey = () => new Date().toDateString();

function orderCandidates(accountIds) {
  const today = dayKey();
  const fresh = accountIds.filter((id) => exhausted.get(id) !== today);
  const spent = accountIds.filter((id) => exhausted.get(id) === today);
  return [...fresh, ...spent];
}

function failoverStatus(error) {
  if (error instanceof BridgeError && [401, 402, 429].includes(error.status)) return error.status;
  if (/No Chrome extension connected|Relay for .*disconnected/i.test(error.message)) return 503;
  return null;
}

/** Retry note for when the site turned a text tool call into its own (failed) native call. */
function withCorrection(rendered, tools) {
  const note =
    `\n\n(Harness note: your previous attempt used the website's native function calling for ${tools.map((t) => `"${t}"`).join(', ')}. ` +
    'That channel is disabled here and always fails with "Tool not found". Write the call as plain text instead, e.g. ' +
    `<opencode_call tool="${tools[0]}">{…arguments…}</opencode_call>, then stop.)`;
  const messages = rendered.messages.map((m, i) => (i === rendered.messages.length - 1 ? { ...m, content: m.content + note } : m));
  return { ...rendered, messages };
}

// ---------------------------------------------------------------------------
// HTTP helpers

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sendError(res, status, message, code) {
  const type = status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error';
  sendJson(res, status, { error: { message, type, code: code ?? type } });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function authorized(req) {
  if (!config.token) return true;
  const header = req.headers.authorization ?? '';
  return header === `Bearer ${config.token}` || req.headers['x-api-key'] === config.token;
}

// ---------------------------------------------------------------------------
// Chat completions

async function chatCompletions(req, res) {
  const body = await readBody(req);
  const target = config.models.get(body.model);
  if (!target) {
    return sendError(res, 404, `Unknown model "${body.model}". Known: ${[...config.models.keys()].join(', ')}`, 'model_not_found');
  }
  // A model is either one account or a pool of accounts (same provider + mode) with failover.
  const candidates = orderCandidates(target.accounts ?? [target.account]);
  const firstAccount = config.accounts.get(candidates[0]);
  const provider = getProvider(firstAccount.provider);
  const mode = resolveMode(provider, firstAccount, target.mode);
  const id = `chatcmpl-${randomBytes(12).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  const stream = Boolean(body.stream);

  const rendered = renderRequest(body, { descriptionLimit: config.toolDescriptionLimit, nativeTools: Boolean(mode.nativeTools), nativeCallTrap: Boolean(mode.nativeCallTrap) });
  const promptChars = rendered.system.length + rendered.messages.reduce((n, m) => n + m.content.length, 0);
  const promptTokens = estimateTokens(rendered.system) + rendered.messages.reduce((n, m) => n + estimateTokens(m.content), 0);

  const shortcut = localShortcut(body);
  if (promptChars > config.maxPromptChars && !shortcut) {
    return sendError(
      res,
      400,
      `This conversation is ${promptChars} characters, above the bridge limit of ${config.maxPromptChars}. Run /compact in OpenCode or start a new session. (context_length_exceeded)`,
      'context_length_exceeded',
    );
  }

  // --- output plumbing (lazy SSE headers so early failures keep their HTTP status)
  let headersSent = false;
  let pingTimer = null;
  const openStream = () => {
    if (headersSent) return;
    headersSent = true;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    pingTimer = setInterval(() => res.write(': ping\n\n'), 15000);
  };
  const chunk = (delta, finishReason = null, extra = {}) => {
    openStream();
    res.write(
      `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })}\n\n`,
    );
  };
  const commitTimer = stream ? setTimeout(openStream, 20000) : null;

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });

  const think = new ThinkSplitter();
  const filter = new ToolTextFilter(rendered.toolsActive);
  let content = '';
  let reasoning = '';
  const nativeCalls = [];
  let contextTokens = null;
  let sentRole = false;
  const emitContent = (text) => {
    if (!text) return;
    content += text;
    const visible = filter.push(text);
    if (stream && visible) {
      chunk(sentRole ? { content: visible } : { role: 'assistant', content: visible });
      sentRole = true;
    }
  };
  const emitReasoning = (text) => {
    if (!text) return;
    reasoning += text;
    if (stream) {
      chunk(sentRole ? { reasoning_content: text } : { role: 'assistant', reasoning_content: text });
      sentRole = true;
    }
  };

  let label = `${body.model} (${candidates.length > 1 ? `pool ${candidates.join('|')}` : candidates[0]}/${provider.id}:${mode.id})`;
  const startedAt = Date.now();
  console.log(
    `[${new Date().toISOString()}] ${label} ← ${rendered.messages.length} turns, ${promptChars} chars, ${rendered.tools.length} tools${shortcut ? ' [local shortcut]' : ''}`,
  );

  /** One turn on one account; retries once with a correction if the site swallowed a tool call. */
  const runOn = async (account, turnRendered, attempt = 0) => {
    const accountMode = resolveMode(provider, account, target.mode);
    try {
      await withLock(account.id, async () => {
        const session = sessionFor(account.id);
        for await (const delta of runTurn({
          session,
          provider,
          mode: accountMode,
          target,
          rendered: turnRendered,
          body,
          signal: controller.signal,
          logDir: config.logDir,
        })) {
          if (delta.meta?.contextTokens) contextTokens = delta.meta.contextTokens;
          if (delta.toolCall) nativeCalls.push(delta.toolCall);
          if (delta.reasoning) emitReasoning(delta.reasoning);
          if (delta.content) {
            const split = think.push(delta.content);
            emitReasoning(split.reasoning);
            emitContent(split.content);
          }
        }
        const rest = think.flush();
        emitReasoning(rest.reasoning);
        emitContent(rest.content);
      });
    } catch (error) {
      // Retry even if a short preamble was already streamed; repeating one sentence is harmless.
      if (error.code === 'intercepted' && attempt < 1 && !controller.signal.aborted) {
        console.warn(`[${new Date().toISOString()}] ${label} ↻ native call intercepted (${error.tools.join(', ')}); retrying with a correction`);
        return runOn(account, withCorrection(turnRendered, error.tools), attempt + 1);
      }
      throw error;
    }
  };

  try {
    if (shortcut) {
      emitContent(shortcut);
    } else {
      const skipped = [];
      for (const [index, accountId] of candidates.entries()) {
        const account = config.accounts.get(accountId);
        try {
          await runOn(account, rendered);
          if (candidates.length > 1) label = `${body.model} (${accountId}/${provider.id}:${mode.id})`;
          break;
        } catch (error) {
          const status = failoverStatus(error);
          const last = index === candidates.length - 1;
          if (!status || last || content || reasoning || controller.signal.aborted) {
            if (skipped.length && error instanceof BridgeError) {
              error.message += ` (also skipped: ${skipped.join('; ')})`;
            }
            throw error;
          }
          if (status === 429) exhausted.set(accountId, dayKey());
          skipped.push(`${accountId} ${status}`);
          console.warn(`[${new Date().toISOString()}] ${body.model}: ${accountId} unavailable (${status}): ${error.message} → trying next account`);
        }
      }
    }
  } catch (error) {
    clearTimeout(commitTimer);
    clearInterval(pingTimer);
    const status = error instanceof BridgeError ? error.status : 502;
    console.error(`[${new Date().toISOString()}] ${label} ✗ ${status} ${error.message}`);
    if (controller.signal.aborted) return;
    if (headersSent) {
      res.write(`data: ${JSON.stringify({ error: { message: error.message, type: 'server_error', code: status } })}\n\n`);
      return res.end();
    }
    return sendError(res, status, error.message);
  }
  clearTimeout(commitTimer);
  if (controller.signal.aborted) return;

  // --- finish: tool calls, usage
  const tail = filter.flush();
  if (stream && tail) chunk({ content: tail });
  let parsed = rendered.toolsActive ? extractToolCalls(content, rendered.tools) : { content, toolCalls: [] };
  if (nativeCalls.length) {
    // Native tool calls (Venice agent clientTools) win over any text-emulated ones.
    parsed = {
      content: parsed.content,
      toolCalls: nativeCalls.map((call) => ({
        id: call.id || `call_${randomBytes(9).toString('base64url')}`,
        type: 'function',
        function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) },
      })),
    };
  }
  const completionTokens = estimateTokens(content) + estimateTokens(reasoning);
  // Prefer the site's real context count (it includes the site's own system prompt and tools).
  const inputTokens = contextTokens ? Math.max(contextTokens - completionTokens, promptTokens) : promptTokens;
  const usage = {
    prompt_tokens: inputTokens,
    completion_tokens: completionTokens,
    total_tokens: inputTokens + completionTokens,
  };
  const finishReason = parsed.toolCalls.length ? 'tool_calls' : 'stop';
  console.log(
    `[${new Date().toISOString()}] ${label} → ${content.length} chars, ${parsed.toolCalls.length} tool call(s) [${parsed.toolCalls.map((c) => c.function.name).join(', ')}] in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`,
  );

  if (stream) {
    if (!sentRole) chunk({ role: 'assistant', content: '' });
    parsed.toolCalls.forEach((call, index) => {
      chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: call.function }] });
    });
    chunk({}, finishReason);
    openStream();
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: body.model, choices: [], usage })}\n\n`);
    res.write('data: [DONE]\n\n');
    clearInterval(pingTimer);
    return res.end();
  }

  const message = { role: 'assistant', content: parsed.toolCalls.length ? parsed.content || null : parsed.content };
  if (reasoning) message.reasoning_content = reasoning;
  if (parsed.toolCalls.length) message.tool_calls = parsed.toolCalls;
  sendJson(res, 200, {
    id,
    object: 'chat.completion',
    created,
    model: body.model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  });
}

// ---------------------------------------------------------------------------

async function accountsReport(probe) {
  const report = [];
  for (const account of config.accounts.values()) {
    const provider = getProvider(account.provider);
    const entry = {
      id: account.id,
      chrome: account.chrome ?? account.id,
      provider: provider.id,
      browser: account.browser,
      relay: account.browser === 'extension' ? hub.connected(account.chrome ?? account.id) : null,
    };
    if (probe) {
      try {
        await withLock(account.id, async () => {
          const session = sessionFor(account.id);
          await session.ensure();
          await session.navigate(provider.home, { waitFor: 'body' });
          // Give the app time to render its account UI, then probe sign-in and any limit banner.
          let probe = null;
          for (let i = 0; i < 20 && !probe?.signedIn; i += 1) {
            await new Promise((r) => setTimeout(r, 750));
            probe = await session.evaluate(provider.signedInProbe).catch(() => null);
          }
          Object.assign(entry, probe ?? { signedIn: false, detail: 'page did not load' });
          const limit = provider.pageErrorProbe ? await session.evaluate(provider.pageErrorProbe).catch(() => null) : null;
          if (limit) entry.warning = limit;
          if (exhausted.get(account.id) === dayKey()) entry.warning = entry.warning ?? 'hit the daily limit earlier today';
        });
      } catch (error) {
        entry.error = error.message;
      }
    }
    report.push(entry);
  }
  return report;
}

/**
 * Capture what a chat page sends and receives while YOU use it by hand, so a new mode
 * (e.g. Venice Agentic Chat) can be mapped. Nothing is sent automatically.
 */
async function discover(accountId, modeId, seconds, sendText = null) {
  const account = config.accounts.get(accountId);
  if (!account) throw new BridgeError(404, `Unknown account "${accountId}".`);
  const provider = getProvider(account.provider);
  const mode = resolveMode(provider, account, modeId);
  const hostPattern = provider.hosts.map((h) => `([a-z0-9-]+\\.)*${h.replace(/\./g, '\\.')}`).join('|');
  return withLock(account.id, async () => {
    const session = sessionFor(account.id);
    await session.ensure();
    await session.navigate(mode.url, { waitFor: mode.input, timeoutMs: 60000 });
    const armed = await session.arm({ match: `^https://(${hostPattern})/(?!i/v0|flags|monitoring|cdn-cgi)`, multi: true, capture: true });
    if (sendText) {
      await session.fill(mode.input, sendText);
      await session.submit(mode.submit);
      console.log(`[discover] ${account.id}:${mode.id} — sent a test message, capturing for ${seconds}s.`);
    } else {
      console.log(`[discover] ${account.id}:${mode.id} — type a message in the Harnessport tab within ${seconds}s.`);
    }
    const events = [];
    const until = Date.now() + seconds * 1000;
    while (Date.now() < until) {
      const { value } = await armed.queue.next(1000);
      if (value && value.type !== 'timeout') events.push(value);
    }
    await session.disarm(armed.id);
    // Merge chunks per URL so the stream format is readable.
    const merged = [];
    for (const event of events) {
      const last = merged.at(-1);
      if (event.type === 'chunk' && last?.type === 'chunk' && last.url === event.url) last.text += event.text;
      else merged.push({ ...event });
    }
    for (const event of merged) if (event.text) event.text = event.text.slice(0, 20000);
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(config.logDir, { recursive: true });
    const file = `${config.logDir}/discover-${account.id}-${mode.id}-${Date.now()}.json`;
    writeFileSync(file, JSON.stringify(merged, null, 2));
    return { file, events: merged.length, urls: [...new Set(merged.map((e) => e.url).filter(Boolean))] };
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { ok: true, models: [...config.models.keys()], relay: hub.describe() });
    }
    if (!authorized(req)) return sendError(res, 401, 'Bad bearer token.', 'unauthorized');
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: [...config.models.values()].map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: `harnessport:${(m.accounts ?? [m.account]).join("|")}` })),
      });
    }
    if (req.method === 'GET' && url.pathname === '/admin/accounts') {
      return sendJson(res, 200, { accounts: await accountsReport(url.searchParams.get('probe') === '1') });
    }
    if (req.method === 'GET' && url.pathname === '/admin/screenshot') {
      const accountId = url.searchParams.get('account');
      if (!config.accounts.has(accountId)) return sendError(res, 404, `Unknown account "${accountId}".`);
      const session = sessionFor(accountId);
      if (!session.alive) return sendError(res, 409, `No open tab for ${accountId} yet.`);
      const { data } = await session.cdp.send('Page.captureScreenshot', { format: 'png' });
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(Buffer.from(data, 'base64'));
    }
    if (req.method === 'POST' && url.pathname === '/admin/discover') {
      const seconds = Math.min(Number(url.searchParams.get('seconds') ?? 120), 900);
      return sendJson(
        res,
        200,
        await discover(url.searchParams.get('account'), url.searchParams.get('mode'), seconds, url.searchParams.get('send')),
      );
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      return await chatCompletions(req, res);
    }
    return sendError(res, 404, `No route for ${req.method} ${url.pathname}`, 'not_found');
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendError(res, error instanceof BridgeError ? error.status : 500, error.message);
    else res.end();
  }
});

hub.attach(server);
server.listen(config.port, '127.0.0.1', () => {
  console.log(`Harnessport bridge on http://127.0.0.1:${config.port}/v1  (config: ${config.file})`);
  for (const model of config.models.values()) {
    const ids = model.accounts ?? [model.account];
    const account = config.accounts.get(ids[0]);
    const via = ids.length > 1 ? `pool [${ids.join(', ')}]` : `${account.browser} "${account.id}"`;
    console.log(`  model ${model.id.padEnd(24)} → ${account.provider}:${model.mode} via ${via}`);
  }
  console.log(`  extension relay: ws://127.0.0.1:${config.port}/relay`);
});

const shutdown = () => {
  for (const session of sessions.values()) session.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
