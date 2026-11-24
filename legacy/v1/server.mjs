import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { loadConfig } from './config.mjs';
import { extractToolCalls, looksLikeToolCall } from './parse.mjs';
import { renderPrompt } from './prompt.mjs';
import { VeniceAccount } from './venice.mjs';

const config = loadConfig();
const accounts = new Map(
  config.accounts.map((accountConfig) => [accountConfig.id, new VeniceAccount(accountConfig)]),
);

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_PROMPT_CHARS = 160000;

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
  });
  res.end(payload);
}

function fail(res, status, message, code = 'error') {
  json(res, status, { error: { message, type: 'invalid_request_error', code } });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('Request body too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function authorised(req) {
  if (!config.token) return true;
  const header = req.headers.authorization ?? '';
  return header === `Bearer ${config.token}` || header === config.token;
}

function pickAccount(modelName) {
  const id = String(modelName ?? '').replace(/^venice-web\//, '');
  if (id === 'auto' || id === '') return accounts.values().next().value;
  return accounts.get(id) ?? null;
}

function modelList(account) {
  return {
    id: account.config.id,
    object: 'model',
    created: 0,
    owned_by: 'venice-web',
    name: account.config.label,
  };
}

function tokenCount(text) {
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function chatChunk({ id, created, model, delta, finishReason = null }) {
  return `data: ${JSON.stringify({
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function completion({ id, created, model, content, toolCalls, reasoningContent, prompt, reply }) {
  const message = toolCalls
    ? { role: 'assistant', content: null, tool_calls: toolCalls, reasoning_content: reasoningContent }
    : { role: 'assistant', content, reasoning_content: reasoningContent };
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
      },
    ],
    usage: {
      prompt_tokens: tokenCount(prompt),
      completion_tokens: tokenCount(reply),
      total_tokens: tokenCount(prompt) + tokenCount(reply),
    },
  };
}

async function handleChat(req, res) {
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(res, 400, 'Request body is not valid JSON.', 'invalid_json');
  }

  const account = pickAccount(body.model);
  if (!account) {
    return fail(
      res,
      404,
      `Unknown model "${body.model}". Configured models: ${config.accounts.map((item) => `${item.id}`).join(', ')}`,
      'model_not_found',
    );
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (messages.length === 0) return fail(res, 400, 'messages must not be empty.', 'invalid_messages');

  const tools = Array.isArray(body.tools) ? body.tools : [];
  const prompt = renderPrompt(messages, tools, body.tool_choice);
  if (prompt.length > MAX_PROMPT_CHARS) {
    return fail(
      res,
      413,
      `Rendered prompt is ${prompt.length} characters, over the ${MAX_PROMPT_CHARS} limit. Start a new session or compact.`,
      'prompt_too_large',
    );
  }

  const allowedNames = new Set(
    tools.filter((tool) => tool?.function?.name).map((tool) => tool.function.name),
  );
  const id = `chatcmpl_${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const modelId = account.config.id;
  const stream = body.stream === true;

  // Convert OpenAI messages to Venice format
  const veniceMessages = messages.map(m => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
  }));

  if (!stream) {
    try {
      const responseBody = await account.chat(veniceMessages, tools);
      const { content, reasoningContent, toolCalls } = await parseVeniceStream(responseBody, allowedNames);
      return json(res, 200, completion({ id, created, model: modelId, content, reasoningContent, toolCalls, prompt, reply: content }));
    } catch (error) {
      return fail(res, error.message.includes('expired') || error.message.includes('authenticate') ? 401 : 502, error.message, error.code ?? 'upstream_error');
    }
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  const write = (value) => {
    if (!res.writableEnded) res.write(value);
  };

  write(chatChunk({ id, created, model: modelId, delta: { role: 'assistant' } }));

  let fullContent = '';
  let fullReasoning = '';
  let streamedToolCalls = null;
  let finished = false;

  try {
    const responseBody = await account.chat(veniceMessages, tools);
    const reader = responseBody.getReader();
    const decoder = new TextDecoder();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      const lines = chunk.split('\n');
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') continue;
        try {
          const event = JSON.parse(data);
          // Handle Venice SSE events
          if (event.type === 'text' || event.type === 'content') {
            const text = event.text || event.delta || '';
            fullContent += text;
            write(chatChunk({ id, created, model: modelId, delta: { content: text } }));
          } else if (event.type === 'reasoning' || event.type === 'thinking') {
            const text = event.text || event.delta || '';
            fullReasoning += text;
            write(chatChunk({ id, created, model: modelId, delta: { reasoning_content: text } }));
          } else if (event.type === 'tool_call' || event.type === 'tool_calls') {
            const calls = Array.isArray(event.tool_calls) ? event.tool_calls : [event.tool_call];
            streamedToolCalls = calls.map((call, index) => ({
              index,
              id: call.id || `call_${randomUUID()}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments || {}) },
            }));
            write(chatChunk({
              id, created, model: modelId,
              delta: { tool_calls: streamedToolCalls },
            }));
          } else if (event.type === 'done' || event.type === 'complete') {
            finished = true;
          }
        } catch {
          // Ignore parse errors
        }
      }
    }

    if (!finished && !streamedToolCalls && fullContent) {
      // Stream ended without explicit done
    }

    write(chatChunk({ id, created, model: modelId, delta: {}, finishReason: streamedToolCalls ? 'tool_calls' : 'stop' }));
    write('data: [DONE]\n\n');
    res.end();
  } catch (error) {
    const message = error.message ?? String(error);
    write(`data: ${JSON.stringify({ error: { message, type: 'upstream_error', code: error.code ?? 'upstream_error' } })}\n\n`);
    write('data: [DONE]\n\n');
    res.end();
  }
}

async function parseVeniceStream(body, allowedNames) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let fullContent = '';
  let fullReasoning = '';
  let toolCalls = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    const lines = chunk.split('\n');
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6).trim();
      if (data === '[DONE]') continue;
      try {
        const event = JSON.parse(data);
        if (event.type === 'text' || event.type === 'content') {
          fullContent += event.text || event.delta || '';
        } else if (event.type === 'reasoning' || event.type === 'thinking') {
          fullReasoning += event.text || event.delta || '';
        } else if (event.type === 'tool_call' || event.type === 'tool_calls') {
          const calls = Array.isArray(event.tool_calls) ? event.tool_calls : [event.tool_call];
          toolCalls = calls.map(call => ({
            id: call.id || `call_${randomUUID()}`,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.arguments || {}) },
          })).filter(call => !allowedNames || allowedNames.has(call.function.name));
        }
      } catch {
        // Ignore
      }
    }
  }

  return { content: fullContent, reasoningContent: fullReasoning || undefined, toolCalls };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    return res.end();
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, 200, {
      ok: true,
      service: 'venice-web-bridge',
      port: config.port,
      accounts: config.accounts.map(({ id, label }) => ({ id, label })),
    });
  }

  if (!authorised(req)) return fail(res, 401, 'Missing or invalid bearer token.', 'unauthorized');

  try {
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return json(res, 200, {
        object: 'list',
        data: [...accounts.values()].map(modelList),
      });
    }

    if (req.method === 'GET' && url.pathname === '/admin/accounts') {
      if (url.searchParams.get('probe') !== '1') {
        return json(res, 200, {
          probed: false,
          accounts: config.accounts.map(({ id, label, profile }) => ({ id, label, profile })),
        });
      }
      const results = [];
      for (const account of accounts.values()) {
        try {
          // Check if tokens are loaded
          const hasTokens = !!(account.veniceToken && account.attestationToken);
          results.push({ id: account.config.id, label: account.config.label, authenticated: hasTokens });
        } catch (error) {
          results.push({ id: account.config.id, label: account.config.label, authenticated: false, error: error.message });
        }
      }
      return json(res, 200, { probed: true, accounts: results });
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      return await handleChat(req, res);
    }

    return fail(res, 404, `No route for ${req.method} ${url.pathname}.`, 'not_found');
  } catch (error) {
    console.error(error);
    return fail(res, 500, error.message ?? 'Internal error.', 'internal_error');
  }
});

server.listen(config.port, '127.0.0.1', () => {
  console.error(`venice-web-bridge listening on http://127.0.0.1:${config.port}/v1`);
  console.error(`models: ${config.accounts.map((account) => account.id).join(', ')}`);
});

async function shutdown() {
  console.error('shutting down');
  server.close();
  await Promise.allSettled([...accounts.values()].map((account) => account.stop()));
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);