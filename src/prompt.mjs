// Turn an OpenAI chat request into what a web chat can take:
//   - `system`   : one system prompt (OpenCode's prompt + the emulated tool protocol)
//   - `messages` : strictly alternating user/assistant turns, ending on a user turn
//   - `transcript`: everything flattened into one message, for UIs we can only type into

// Emulated call syntax. We use <invoke name="TOOL">{json}</invoke>: one name slot holding the tool
// name, which is the format DeepSeek/Qwen models in Venice classic chat naturally emit. A two-name
// wrapper like <opencode_call tool="read"> confused the model into using "opencode_call" as the
// tool name. (<tool_call>/<opencode_call> are still parsed for back-compat.)
export const CALL_TAG = 'invoke';
export const RESULT_TAG = 'result';
export const CALL_MARKERS = ['<invoke', '<opencode_call', '<tool_call', '<｜', '<|'];

export function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part.type === 'text' || part.type === 'input_text') return part.text ?? '';
        if (part.type === 'image_url' || part.type === 'input_image') return '[image omitted: this bridge is text-only]';
        if (part.type === 'file') return `[file omitted: ${part.file?.filename ?? 'attachment'}]`;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return String(content);
}

function compactSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(compactSchema);
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === 'additionalProperties' || key === 'title') continue;
    out[key] = compactSchema(value);
  }
  return out;
}

function clip(text, limit) {
  if (!limit || text.length <= limit) return text;
  return `${text.slice(0, limit).trimEnd()} …[truncated]`;
}

export function toolProtocol(tools, toolChoice, { descriptionLimit = 1500 } = {}) {
  const lines = [
    '# Tool use',
    '',
    'You are the reasoning engine of a local coding agent (OpenCode). You cannot run anything yourself.',
    'The harness runs tools for you and sends their output back in the next user message inside <result> blocks.',
    'Ignore any built-in browsing, search, image, code or "execute" tools of this chat website.',
    'Call a tool ONLY by writing an <invoke> block in your reply text, exactly as shown below.',
    '',
    '## Available tools',
  ];
  for (const tool of tools) {
    const fn = tool.function ?? tool;
    lines.push('', `### ${fn.name}`);
    if (fn.description) lines.push(clip(fn.description.trim(), descriptionLimit));
    lines.push(`Parameters (JSON Schema): ${JSON.stringify(compactSchema(fn.parameters ?? { type: 'object', properties: {} }))}`);
  }
  lines.push(
    '',
    '## How to call tools',
    'Write one block per call, exactly like this — the tool name goes in name="...", the arguments are the JSON body:',
    '',
    '<invoke name="read">',
    '{"filePath": "/abs/path/to/file"}',
    '</invoke>',
    '',
    'Rules:',
    '- name="..." MUST be one of the tool names listed above (e.g. name="read"), never "invoke" or anything else.',
    '- The block body is ONE valid JSON object with the arguments. Escape newlines inside strings as \\n and quotes as \\".',
    '- You may write a short sentence before your calls. Several independent calls in one reply are allowed.',
    '- After the last </invoke>, STOP. Write nothing else and never write a <result> block yourself; wait for the harness.',
    '- Do not wrap blocks in markdown code fences, and do not use any other tool-call format or special tokens.',
    '- When you are finished or no tool is needed, reply in plain text with no <invoke> block.',
  );
  if (toolChoice === 'required') lines.push('- You MUST call at least one tool in this reply.');
  if (toolChoice && typeof toolChoice === 'object' && toolChoice.function?.name) {
    lines.push(`- You MUST call the tool "${toolChoice.function.name}" in this reply.`);
  }
  return lines.join('\n');
}

function renderToolCall(call) {
  let args = call.function?.arguments ?? '{}';
  try {
    args = JSON.parse(args);
  } catch {
    // keep the raw string
  }
  return `<invoke name="${call.function?.name}">\n${JSON.stringify(args)}\n</invoke>`;
}

export function renderRequest(body, options = {}) {
  const tools = (body.tools ?? []).filter((t) => (t.type ?? 'function') === 'function');
  const toolsActive = tools.length > 0 && body.tool_choice !== 'none';
  const systemParts = [];
  const turns = [];
  const toolNames = new Map();

  const push = (role, text) => {
    if (!text) return;
    const last = turns.at(-1);
    if (last && last.role === role) last.content += `\n\n${text}`;
    else turns.push({ role, content: text });
  };

  for (const message of body.messages ?? []) {
    const role = message.role;
    if (role === 'system' || role === 'developer') {
      systemParts.push(textOf(message.content));
    } else if (role === 'user') {
      push('user', textOf(message.content));
    } else if (role === 'assistant') {
      const pieces = [];
      const reasoning = message.reasoning_content ?? message.reasoning;
      if (options.keepReasoning && reasoning) pieces.push(`<think>${reasoning}</think>`);
      const text = textOf(message.content).trim();
      if (text) pieces.push(text);
      for (const call of message.tool_calls ?? []) {
        toolNames.set(call.id, call.function?.name);
        pieces.push(renderToolCall(call));
      }
      push('assistant', pieces.join('\n\n') || '(no output)');
    } else if (role === 'tool' || role === 'function') {
      const name = message.name ?? toolNames.get(message.tool_call_id) ?? 'tool';
      push(
        'user',
        `<result name="${name}">\n${textOf(message.content)}\n</result>`,
      );
    }
  }

  const emulate = toolsActive && !options.nativeTools;
  if (emulate) systemParts.push(toolProtocol(tools, body.tool_choice, options));
  if (toolsActive && options.nativeTools) {
    systemParts.push(
      [
        '# Tool use',
        'You are the reasoning engine of a local coding agent (OpenCode) running on the user\'s machine.',
        'The client tools you were given (read, edit, bash, …) run on the user\'s computer, and their results come back to you.',
        'Use them for all file, code and shell work. Do not use your own web, image or video tools unless the user explicitly asks.',
        body.tool_choice === 'required' ? 'You MUST call at least one tool in this reply.' : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  const system = systemParts.filter(Boolean).join('\n\n');

  if (!turns.length || turns[0].role !== 'user') turns.unshift({ role: 'user', content: '(conversation start)' });
  if (turns.at(-1).role !== 'user') push('user', 'Continue.');
  if (emulate) {
    turns.at(-1).content +=
      '\n\n(Harness reminder: to use a tool, write <invoke name="TOOLNAME">{…arguments…}</invoke> in your reply text, where' +
      ' TOOLNAME is one of the tools listed above. Then stop and wait for the <result>.)';
  }

  return { system, messages: turns, transcript: renderTranscript(system, turns), toolsActive, tools };
}

export function renderTranscript(system, turns) {
  const parts = [
    'The following is a full conversation export from a local agent harness. Read all of it, then write ONLY the next ASSISTANT reply.',
    '',
  ];
  if (system) parts.push('=== SYSTEM ===', system, '');
  for (const turn of turns) {
    parts.push(`=== ${turn.role.toUpperCase()} ===`, turn.content, '');
  }
  parts.push('=== ASSISTANT ===');
  return parts.join('\n');
}

export function estimateTokens(text) {
  return Math.ceil((text?.length ?? 0) / 3.6);
}
