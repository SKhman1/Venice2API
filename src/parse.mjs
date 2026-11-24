import { randomBytes } from 'node:crypto';
import { CALL_MARKERS } from './prompt.mjs';

const callId = () => `call_${randomBytes(9).toString('base64url')}`;

/** Escape raw control characters that appear inside JSON strings (a common LLM mistake). */
function escapeControlCharsInStrings(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      } else if (ch === '\n') {
        out += '\\n';
        continue;
      } else if (ch === '\r') {
        out += '\\r';
        continue;
      } else if (ch === '\t') {
        out += '\\t';
        continue;
      }
    } else if (ch === '"') {
      inString = true;
    }
    out += ch;
  }
  return out;
}

/** Cut the first balanced {...} object out of text. */
function firstObject(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function lenientJson(raw) {
  if (raw == null) return undefined;
  let text = String(raw).trim();
  text = text.replace(/^```(?:json|javascript|js)?\s*/i, '').replace(/```\s*$/, '').trim();
  const attempts = [text];
  const object = firstObject(text);
  if (object && object !== text) attempts.push(object);
  for (const candidate of [...attempts]) {
    attempts.push(escapeControlCharsInStrings(candidate));
    attempts.push(escapeControlCharsInStrings(candidate).replace(/,\s*([}\]])/g, '$1'));
  }
  for (const candidate of attempts) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try next
    }
  }
  return undefined;
}

function normalizeCall(value, nameHint) {
  if (!value || typeof value !== 'object') return null;
  const fn = value.function && typeof value.function === 'object' ? value.function : value;
  const name = fn.name ?? fn.tool ?? fn.tool_name ?? nameHint;
  if (!name || typeof name !== 'string') return null;
  let args = fn.arguments ?? fn.args ?? fn.parameters ?? fn.input ?? fn.params;
  if (args === undefined && nameHint) args = value;
  if (typeof args === 'string') args = lenientJson(args) ?? { input: args };
  if (args == null || typeof args !== 'object') args = {};
  return { name, args };
}

/** Name comes from the tag attribute; the body is the arguments (or a full {name, arguments} object). */
function attributeCall(value, name) {
  if (value == null) return { name, args: {} };
  if (typeof value !== 'object' || Array.isArray(value)) return { name, args: { input: value } };
  const wrapped = value.arguments ?? value.args ?? value.parameters;
  if (wrapped && typeof wrapped === 'object' && (!value.name || value.name === name) && Object.keys(value).length <= 2) {
    return { name, args: wrapped };
  }
  return { name, args: value };
}

/** Coerce a string parameter value to number/bool/null/JSON where it clearly is one. */
function coerceValue(v) {
  const t = v.trim();
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d+\.\d+$/.test(t)) return Number(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    const parsed = lenientJson(t);
    if (parsed !== undefined) return parsed;
  }
  return v;
}

/** Anthropic-style args: <parameter name="k">value</parameter> … inside an invoke block. */
function parseParameterTags(body) {
  if (!/<parameter\b/i.test(body)) return null;
  const args = {};
  const re = /<parameter\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/parameter>/gi;
  let m;
  while ((m = re.exec(body))) args[m[1]] = coerceValue(m[2]);
  return Object.keys(args).length ? args : null;
}

/** A non-JSON body (e.g. just a path) goes to the tool's single required / only parameter. */
function bareBodyArgs(body, schema) {
  const props = Object.keys(schema?.properties ?? {});
  const required = schema?.required ?? [];
  const key = required.length === 1 ? required[0] : props.length === 1 ? props[0] : required[0] ?? props[0] ?? 'input';
  return { [key]: body };
}

function resolveName(name, known) {
  if (!known.size) return name;
  if (known.has(name)) return name;
  const lower = name.toLowerCase();
  for (const candidate of known) if (candidate.toLowerCase() === lower) return candidate;
  const stripped = lower.replace(/^(functions?|tools?)[.:]/, '');
  for (const candidate of known) if (candidate.toLowerCase() === stripped) return candidate;
  return name;
}

/**
 * Extract emulated tool calls from a reply.
 * Returns { content, toolCalls } in OpenAI shape.
 */
export function extractToolCalls(text, tools = []) {
  const known = new Set(tools.map((t) => (t.function ?? t).name));
  const calls = [];
  let content = text;

  // 1) <opencode_call tool="x" [k="v" ...]>{args}</opencode_call>, self-closing <opencode_call tool="x" k="v"/>,
  //    or legacy <tool_call>{"name","arguments"}</tool_call>. Closing tag optional at the very end.
  const blockRe = /<(invoke|opencode_call|tool_call)((?:\s+[\w-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(?:\/>|>([\s\S]*?)(?:<\/\1>|$))/g;
  const schemas = new Map(tools.map((t) => [(t.function ?? t).name, (t.function ?? t).parameters]));
  if (CALL_MARKERS.some((marker) => text.includes(marker))) {
    let match;
    const kept = [];
    let last = 0;
    while ((match = blockRe.exec(text))) {
      kept.push(text.slice(last, match.index));
      last = match.index + match[0].length;
      const attrs = Object.fromEntries([...match[2].matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [a[1], a[2] ?? a[3]]));
      const name = attrs.tool ?? attrs.name;
      delete attrs.tool;
      delete attrs.name;
      const body = (match[3] ?? '').trim();
      const paramArgs = parseParameterTags(body);
      const parsed = paramArgs ? undefined : body ? lenientJson(body) : undefined;
      if (name) {
        let call;
        if (paramArgs) call = { name, args: paramArgs };
        else if (parsed !== undefined) call = attributeCall(parsed, name);
        else if (body) call = { name, args: bareBodyArgs(body.replace(/<\/?parameter[^>]*>/gi, '').trim(), schemas.get(resolveName(name, known))) };
        else call = { name, args: {} };
        call.args = { ...attrs, ...call.args }; // arguments may also be given as attributes
        calls.push(call);
      } else {
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          const call = normalizeCall(item);
          if (call) calls.push(call);
        }
      }
      if (!match[0].endsWith(`</${match[1]}>`) && !match[0].endsWith('/>')) break;
    }
    kept.push(text.slice(last));
    content = kept.join('');
  }

  // 1b) Model-native tool syntaxes (DeepSeek DSML, Anthropic-style invoke, Qwen, etc.). Classic
  //     mode leaves these in the text, e.g. `<｜DSML｜ invoke name="read">\n{"path":"x"}`,
  //     `<｜tool▁sep｜>read\n{...}`, or `<invoke name="read">{...}`. Gated on known tool names.
  if (!calls.length && known.size) {
    const nameRe = /(?:invoke\s+name|tool▁sep[｜|>\s]*|name|tool)\s*[=:]?\s*["']?([A-Za-z0-9_.-]+)["']?\s*>?/gu;
    let m;
    const spans = [];
    while ((m = nameRe.exec(text))) {
      const name = m[1];
      if (!known.has(resolveName(name, known))) continue;
      const rest = text.slice(m.index + m[0].length).replace(/^\s*```(?:json)?\s*/i, '');
      // Prefer <parameter> tags (up to the closing invoke/tool tag), else the first JSON object.
      const until = rest.search(/<\/(?:invoke|opencode_call|tool_call)>|<｜|<\|/u);
      const paramArgs = parseParameterTags(until >= 0 ? rest.slice(0, until) : rest);
      let args = paramArgs;
      if (!args) {
        const obj = firstObject(rest);
        args = obj ? lenientJson(obj) : {};
      }
      calls.push({ name, args: args && typeof args === 'object' && !Array.isArray(args) ? args : {} });
      spans.push(m.index);
    }
    if (calls.length) {
      // Cut the visible text at the earliest tool-call wrapper token, not just at the name.
      let cut = Math.min(...spans);
      const wrapper = text.slice(0, cut).search(/<\s*[｜|]?\s*(?:DSML|invoke|tool[▁_])|<\|?invoke|<｜/iu);
      if (wrapper >= 0) cut = wrapper;
      content = text.slice(0, cut).trim();
    }
  }

  // 2) Fallback: a reply that is basically just JSON describing calls.
  if (!calls.length && known.size) {
    const stripped = text.trim();
    const fenced = stripped.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
    const candidate = fenced ? fenced[1] : stripped;
    if (candidate.startsWith('{') || candidate.startsWith('[')) {
      const parsed = lenientJson(candidate);
      const list = Array.isArray(parsed) ? parsed : parsed?.tool_calls ?? (parsed ? [parsed] : []);
      for (const item of list) {
        const call = normalizeCall(item);
        if (call && known.has(resolveName(call.name, known))) calls.push(call);
      }
      if (calls.length) content = '';
    }
  }

  // Drop anything hallucinated after the calls, e.g. fake result blocks.
  content = content.replace(/<(tool_result|opencode_result)[\s\S]*$/i, '').trim();

  return {
    content,
    toolCalls: calls.map((call) => ({
      id: callId(),
      type: 'function',
      function: { name: resolveName(call.name, known), arguments: JSON.stringify(call.args) },
    })),
  };
}

/**
 * Streaming filter: passes text through until a <tool_call> tag starts, holding back
 * any trailing partial tag so it never leaks into the visible answer.
 */
export class ToolTextFilter {
  constructor(active) {
    this.active = active;
    this.pending = '';
    this.stopped = false;
  }
  push(delta) {
    if (!this.active) return delta;
    if (this.stopped) return '';
    const text = this.pending + delta;
    const hits = CALL_MARKERS.map((marker) => text.indexOf(marker)).filter((i) => i >= 0);
    if (hits.length) {
      this.stopped = true;
      this.pending = '';
      return text.slice(0, Math.min(...hits));
    }
    // hold back a suffix that could be the start of a call marker
    let keep = 0;
    for (const marker of CALL_MARKERS) {
      for (let k = Math.min(marker.length - 1, text.length); k > keep; k -= 1) {
        if (marker.startsWith(text.slice(-k))) {
          keep = k;
          break;
        }
      }
    }
    this.pending = keep ? text.slice(-keep) : '';
    return keep ? text.slice(0, -keep) : text;
  }
  flush() {
    const rest = this.stopped ? '' : this.pending;
    this.pending = '';
    return rest;
  }
}

/** Splits <think>...</think> out of a content stream into reasoning. */
export class ThinkSplitter {
  constructor() {
    this.inThink = false;
    this.buffer = '';
  }
  push(delta) {
    let text = this.buffer + delta;
    this.buffer = '';
    const out = { content: '', reasoning: '' };
    while (text) {
      const tag = this.inThink ? '</think>' : '<think>';
      const at = text.indexOf(tag);
      if (at >= 0) {
        out[this.inThink ? 'reasoning' : 'content'] += text.slice(0, at);
        text = text.slice(at + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      let keep = 0;
      for (let k = Math.min(tag.length - 1, text.length); k > 0; k -= 1) {
        if (tag.startsWith(text.slice(-k))) {
          keep = k;
          break;
        }
      }
      out[this.inThink ? 'reasoning' : 'content'] += text.slice(0, text.length - keep);
      this.buffer = text.slice(text.length - keep);
      text = '';
    }
    return out;
  }
  flush() {
    const out = { content: '', reasoning: '' };
    out[this.inThink ? 'reasoning' : 'content'] = this.buffer;
    this.buffer = '';
    return out;
  }
}
