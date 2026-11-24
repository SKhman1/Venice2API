You are compacting a long coding-agent session so it can continue in a fresh, much smaller context.
The model that continues the work (possibly a web chat model behind a bridge) sees ONLY your
summary plus the newest messages. Anything you leave out is gone for good.

Do not call tools. Do not write <opencode_call>, <tool_call> or result blocks. Reply with the
summary only, in Markdown, using exactly these sections:

## Goal
The user's overall objective in one to three sentences, in their own terms. Include hard
constraints they stated (languages, libraries, "don't touch X", style rules).

## Current state
What is done and working, what is half-done, and what is broken right now. Be concrete:
file paths, function names, commands and their last result (pass/fail with the key error line).

## Key decisions
Choices already made and why, so they are not reopened. Include approaches that were tried and
rejected, with the reason.

## Files touched
A list of `path` — one line on what changed or why it matters. Include files that were read and
are important context, marked (read).

## Facts to remember
Exact values that are expensive to rediscover: ports, URLs, env vars, config keys, versions,
IDs, schema shapes, error messages, and user preferences.

## Next steps
A numbered list of the immediate next actions, in order, specific enough to execute without
re-reading the old conversation. First item = the very next tool call to make.

Rules:
- Prefer exact identifiers over paraphrase. Quote error text verbatim when short.
- Drop chit-chat, superseded plans, and full tool outputs. Keep only their conclusions.
- Keep it under about 1,200 words unless the session is genuinely larger.
