const MAX_TOOL_DESCRIPTION = 400;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.type === 'text') return part.text ?? '';
        if (part?.type === 'image_url') return '[image omitted: text-only bridge]';
        return '';
      })
      .join('\n')
      .trim();
  }
  return content == null ? '' : String(content);
}

function renderTools(tools) {
  return tools
    .filter((tool) => tool?.type === 'function' && tool.function?.name)
    .map((tool) => ({
      name: tool.function.name,
      description: (tool.function.description ?? '').slice(0, MAX_TOOL_DESCRIPTION),
      parameters: tool.function.parameters ?? { type: 'object', properties: {} },
    }));
}

export function renderPrompt(messages, tools = [], toolChoice = undefined) {
  const systemParts = [];
  const transcript = [];

  for (const message of messages) {
    const role = message.role;
    if (role === 'system' || role === 'developer') {
      systemParts.push(textOf(message.content));
      continue;
    }
    if (role === 'user') {
      transcript.push(`USER:\n${textOf(message.content)}`);
      continue;
    }
    if (role === 'assistant') {
      const content = textOf(message.content);
      if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        transcript.push(
          [
            'ASSISTANT TOOL CALLS:',
            JSON.stringify(message.tool_calls.map((call) => ({
              name: call.function?.name ?? call.name,
              arguments: call.function?.arguments ?? call.arguments ?? '{}',
            }))),
            ...(content ? [`ASSISTANT TEXT:\n${content}`] : []),
          ].join('\n'),
        );
      } else {
        transcript.push(`ASSISTANT:\n${content}`);
      }
      continue;
    }
    if (role === 'tool') {
      transcript.push(`TOOL RESULT${message.name ? ` (${message.name})` : ''}:\n${textOf(message.content)}`);
      continue;
    }
    transcript.push(`${String(role).toUpperCase()}:\n${textOf(message.content)}`);
  }

  const available = renderTools(tools);
  const toolsDisabled = toolChoice === 'none' || available.length === 0;

  const header = [
    'You are the language model behind an autonomous coding agent harness.',
    'The harness talks to you through a plain text chat window, so the transcript below uses labels instead of chat roles.',
    'Follow the labels, never repeat the transcript, and write only the next assistant message.',
  ];

  if (!toolsDisabled) {
    header.push(
      '',
      'TOOL PROTOCOL',
      'You can call the tools listed below. To call one or more tools, reply with exactly one JSON object and nothing else:',
      '{"tool_calls":[{"name":"<tool name>","arguments":{...}}]}',
      'Do not wrap it in code fences. Do not add prose before or after it.',
      'If no tool is needed, reply with normal text instead.',
      '',
      'AVAILABLE TOOLS',
      JSON.stringify(available),
    );
  }

  const system = systemParts.filter(Boolean).join('\n\n');
  const body = transcript.join('\n\n');

  return [
    ...header,
    ...(system ? ['', 'HARNESS SYSTEM PROMPT', system] : []),
    '',
    '=== TRANSCRIPT ===',
    body,
    '=== END TRANSCRIPT ===',
    '',
    'Write the next ASSISTANT message only.',
  ].join('\n');
}
