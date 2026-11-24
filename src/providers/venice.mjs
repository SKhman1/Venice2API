// Venice web (venice.ai). Two modes, both verified 2026-11-20 by network capture:
//
//  agent    /chat/agent — Venice "Agentic Chat" (works on free accounts, within the daily limit).
//           The page POSTs outerface.venice.ai/api/inference/chat/agents/venice with an OpenAI
//           Responses-style body: { clientTools: [{name, description, inputSchema}], input: { messages: [items] } }
//           and streams Responses-style SSE (response.output_text.delta, response.output_item.done, ...).
//           That endpoint drops custom clientTools and adds Venice's own toolset, so in `agent` mode
//           OpenCode's tools use the <tool_call> text protocol, and Venice's reasoning items are routed
//           to reasoning_content.
//
//  mind     Same page, but the hook REDIRECTS the request to /api/inference/chat/agents/ad-hoc
//           (what Venice "Minds" use): { messages, systemPrompt: { instructions }, tools: [],
//           clientTools, modelId?, reasoningMode }, giving NATIVE tool calls. Requires Venice creator
//           access; free accounts get 403 creator_access_required.
//
//  classic  /chat/classic — the page POSTs outerface.venice.ai/api/inference/chat with
//           { prompt: [...messages], systemPrompt, modelId, ... } and streams NDJSON (served as text/html).
//           Tools are emulated with <tool_call> text blocks.
//
// In both modes we type a short placeholder and the in-page fetch hook swaps in the real request body.

import { randomBytes } from 'node:crypto';
import { textOf } from '../prompt.mjs';

const itemId = () => randomBytes(10).toString('base64url').slice(0, 14);

// Venice's own client tool. Keep it so paid-usage prompts behave like the website.
const APPROVE_PAID_USAGE = {
  name: 'approve_paid_usage',
  description: 'Asks the user to approve spending credits on paid usage. Venice calls this itself; never call it.',
  inputSchema: { type: 'object', properties: {} },
};

const message = (role, text) => ({
  type: 'message',
  id: itemId(),
  role,
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

/** OpenAI chat messages -> Venice agent (Responses-style) input items. */
export function agentItems(body, systemText) {
  const items = [];
  const pendingUser = [];
  const flushUser = () => {
    if (pendingUser.length) items.push(message('user', pendingUser.splice(0).join('\n\n')));
  };
  if (systemText) pendingUser.push(`<system_instructions>\n${systemText}\n</system_instructions>`);

  for (const m of body.messages ?? []) {
    if (m.role === 'system' || m.role === 'developer') continue;
    if (m.role === 'user') {
      const text = textOf(m.content);
      if (text) pendingUser.push(text);
    } else if (m.role === 'assistant') {
      flushUser();
      const text = textOf(m.content).trim();
      if (text) items.push(message('assistant', text));
      for (const call of m.tool_calls ?? []) {
        items.push({
          type: 'function_call',
          id: `fc_${itemId()}`,
          call_id: call.id,
          name: call.function?.name,
          arguments: call.function?.arguments || '{}',
          status: 'completed',
        });
      }
    } else if (m.role === 'tool' || m.role === 'function') {
      flushUser();
      items.push({ type: 'function_call_output', call_id: m.tool_call_id, output: textOf(m.content) || '(no output)' });
    }
  }
  flushUser();
  return items;
}

/** A stateful parser for one response stream. Handles Responses-style SSE and classic NDJSON. */
function createParser() {
  let event = null;
  const itemTypes = new Map();
  return (rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) return null;
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
      return null;
    }
    if (event) {
      if (!line.startsWith('data:')) return null;
      const payload = line.slice(5).trim();
      const name = event;
      event = null;
      if (payload === '[DONE]') return { done: true };
      let obj;
      try {
        obj = JSON.parse(payload);
      } catch {
        return null;
      }
      if (obj.item?.id && obj.item?.type) itemTypes.set(obj.item.id, obj.item.type);
      return responsesEvent(name, obj, itemTypes);
    }
    return parseClassicLine(line);
  };
}

function responsesEvent(name, obj, itemTypes = new Map()) {
  if (name === 'response.output_text.delta') {
    const type = itemTypes.get(obj.item_id) ?? (String(obj.item_id ?? '').startsWith('rs_') ? 'reasoning' : 'message');
    if (type === 'reasoning') return { reasoning: obj.delta ?? '' };
    if (type !== 'message') return null;
    return { content: obj.delta ?? '' };
  }
  if (/reasoning.*\.delta$/.test(name)) return { reasoning: obj.delta ?? '' };
  if (name === 'response.output_item.done' && obj.item?.type === 'function_call') {
    const item = obj.item;
    if (item.name === APPROVE_PAID_USAGE.name) {
      return { error: 'Venice asked to approve paid usage (credits). Pick a free model or approve it on venice.ai.' };
    }
    return { toolCall: { id: item.call_id ?? item.id, name: item.name, arguments: item.arguments || '{}' } };
  }
  if (name === 'veniceai:tool_call_generation.in_progress' && Array.isArray(obj.detected_tools)) {
    const unrecognized = obj.detected_tools.filter((t) => t.type === 'Unrecognized').map((t) => t.name);
    return unrecognized.length ? { meta: { intercepted: unrecognized } } : null;
  }
  if (name === 'response.output_text.done' && obj.context_metadata) {
    return { meta: { contextTokens: obj.context_metadata.total_tokens, maxContext: obj.context_metadata.max_context_length } };
  }
  if (name === 'response.failed' || name === 'error' || name === 'response.error' || name === 'response.incomplete') {
    const detail = obj.response?.error?.message ?? obj.error?.message ?? obj.message ?? obj.response?.incomplete_details?.reason;
    return { error: detail ?? `Venice agent stream reported ${name}` };
  }
  return null;
}

function parseClassicLine(line) {
  let text = line;
  if (text.startsWith('data:')) text = text.slice(5).trim();
  if (text === '[DONE]') return { done: true };
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    return null;
  }
  if (obj == null || typeof obj !== 'object') return null;
  if (obj.error) return { error: typeof obj.error === 'string' ? obj.error : obj.error.message ?? JSON.stringify(obj.error) };
  const delta = obj.choices?.[0]?.delta;
  if (delta) return { content: delta.content ?? '', reasoning: delta.reasoning_content ?? delta.reasoning ?? '' };
  const kind = String(obj.kind ?? obj.type ?? '');
  const value = obj.content ?? obj.text ?? obj.delta ?? obj.token;
  if (/reason|think/i.test(kind)) return typeof value === 'string' ? { reasoning: value } : null;
  if (/error/i.test(kind)) return { error: String(value ?? obj.message ?? 'Venice reported an error') };
  if (kind && !/content|text|delta|token|message|answer|output/i.test(kind)) return null;
  return typeof value === 'string' ? { content: value } : null;
}

export const venice = {
  id: 'venice',
  home: 'https://venice.ai/chat/agent',
  hosts: ['venice.ai'],
  defaultMode: 'agent',

  modes: {
    // Agentic Chat as-is (works on free accounts). agents/venice drops custom clientTools,
    // so OpenCode's tools travel as the <tool_call> text protocol inside the conversation.
    agent: {
      url: 'https://venice.ai/chat/agent',
      input: 'textarea[aria-label="Chat message input"]',
      submit: null,
      match: 'outerface\\.venice\\.ai/api/inference/chat/agents/',
      strategy: 'rewrite',
      nativeCallTrap: true, // Venice's agent intercepts native-looking tool calls
    },
    // Agentic Chat redirected to the "Minds" ad-hoc endpoint: own system prompt, no Venice
    // tools, NATIVE client tool calls. Needs Venice creator access (else 403 creator_access_required).
    mind: {
      url: 'https://venice.ai/chat/agent',
      input: 'textarea[aria-label="Chat message input"]',
      submit: null,
      match: 'outerface\\.venice\\.ai/api/inference/chat/agents/',
      rewriteUrl: { pattern: 'agents/venice(\\?[^#]*)?$', replace: 'agents/ad-hoc' },
      strategy: 'rewrite',
      nativeTools: true,
    },
    classic: {
      url: 'https://venice.ai/chat/classic',
      input: 'textarea[placeholder], textarea.chakra-textarea',
      submit: 'button[aria-label="Submit chat"]',
      match: 'outerface\\.venice\\.ai/api/inference/chat(\\?|$)',
      strategy: 'rewrite',
    },
  },

  /** Body patch applied by the in-page hook. `null` deletes a key. */
  rewrite(rendered, target, mode, body) {
    if (mode.id === 'agent') {
      // Text-only history (tool calls/results already rendered as <tool_call>/<tool_result> text),
      // with OpenCode's system prompt + tool protocol at the top of the first user turn.
      const items = rendered.messages.map((m, index) =>
        message(
          m.role,
          index === 0 && rendered.system
            ? `<system_instructions>\n${rendered.system}\n</system_instructions>\n\n${m.content}`
            : m.content,
        ),
      );
      return { input: { messages: items }, clientTools: [APPROVE_PAID_USAGE] };
    }
    if (mode.id === 'mind') {
      return {
        input: null,
        messages: agentItems(body, null),
        systemPrompt: { instructions: rendered.system },
        tools: target.serverTools ?? [],
        reasoningMode: target.reasoningMode ?? 'adaptive',
        ...(target.modelId ? { modelId: target.modelId } : {}),
        clientTools: [
          APPROVE_PAID_USAGE,
          ...rendered.tools.map((t) => {
            const fn = t.function ?? t;
            return {
              name: fn.name,
              description: fn.description ?? '',
              inputSchema: fn.parameters ?? { type: 'object', properties: {} },
            };
          }),
        ],
      };
    }
    const patch = {
      prompt: rendered.messages.map((m) => ({ role: m.role, content: m.content })),
      systemPrompt: rendered.system,
      includeVeniceSystemPrompt: target.veniceSystemPrompt ?? false,
      webEnabled: target.web ?? false,
      webScrapeEnabled: false,
      xSearchEnabled: false,
      simpleMode: false,
    };
    if (target.modelId) patch.modelId = target.modelId;
    if (target.reasoning !== undefined) patch.reasoning = Boolean(target.reasoning);
    return patch;
  },

  /** Errors that show up on the page instead of (or before) a network reply. */
  pageErrorProbe: `(() => {
    const text = document.body ? document.body.innerText : '';
    if (/exceeded the number of Chat requests you can make today|Daily limit reached/i.test(text)) {
      return 'Venice daily chat limit reached on this account. Switch to another account in /models, or wait until tomorrow.';
    }
    if (/Upgrade Your Plan/.test(text) && document.querySelector('[role="dialog"], .chakra-modal__content')) {
      return 'Venice showed "Upgrade Your Plan" (usually the daily limit, or a paid-only model). Try another account.';
    }
    return null;
  })()`,

  // signedIn: true (confirmed), false (confirmed signed out), or null (can't tell yet — page still
  // loading). Only a visible sign-in / sign-up control, or a "Guest" menu, is a confident signed-out.
  signedInProbe: `(() => {
    const menu = document.querySelector('[data-testid="account-menu"]');
    if (menu) {
      const label = menu.innerText.replace(/\\s+/g, ' ').trim();
      return { signedIn: !/\\bGuest\\b/i.test(label), detail: label || 'account menu' };
    }
    const signIn = [...document.querySelectorAll('a,button')].find((el) =>
      /^(sign in|log in|sign up|get started)$/i.test((el.innerText || '').trim()),
    );
    if (signIn) return { signedIn: false, detail: 'sign-in button visible' };
    return { signedIn: null, detail: 'account menu not rendered yet' };
  })()`,

  createParser,
  parseLine: createParser(),
};
