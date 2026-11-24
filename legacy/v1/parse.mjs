function stripFences(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  return trimmed
    .replace(/^```[a-zA-Z0-9_-]*\s*\n?/, '')
    .replace(/\n?```\s*$/, '')
    .trim();
}

function objectSlice(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }

  return null;
}

function normaliseArguments(value) {
  if (value == null) return '{}';
  if (typeof value === 'string') {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify({ value });
    }
  }
  return JSON.stringify(value);
}

export function extractToolCalls(text, allowedNames = null) {
  if (!text || !text.includes('tool_calls')) return null;

  const clean = stripFences(text);
  const keyIndex = clean.indexOf('"tool_calls"');
  if (keyIndex === -1) return null;

  const start = clean.lastIndexOf('{', keyIndex);
  if (start === -1) return null;

  const slice = objectSlice(clean, start);
  if (!slice) return null;

  let parsed;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return null;
  }

  const rawCalls = Array.isArray(parsed) ? parsed : parsed.tool_calls;
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return null;

  const calls = [];
  for (const raw of rawCalls) {
    const name = raw?.name ?? raw?.function?.name;
    if (!name) continue;
    if (allowedNames && !allowedNames.has(name)) continue;
    const args = raw?.arguments ?? raw?.function?.arguments ?? {};
    calls.push({
      id: `call_${Math.random().toString(36).slice(2, 10)}`,
      type: 'function',
      function: { name, arguments: normaliseArguments(args) },
    });
  }

  return calls.length > 0 ? calls : null;
}

export function looksLikeToolCall(text) {
  const head = text.trimStart().slice(0, 120);
  return head.startsWith('{') || head.startsWith('[') || head.startsWith('```json');
}
