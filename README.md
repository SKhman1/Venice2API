# Harnessport

An OpenAI-compatible local bridge that lets **OpenCode** use web AI chats you are already signed in to, with OpenCode's agent loop, tool calls and compaction. Venice is the main target; ChatGPT, Gemini and Grok are optional.

- No API keys. It drives the real chat website in **your normal Chrome**, through a small companion extension.
- Tool calls are emulated: OpenCode's tools are described in the system prompt, the model replies with `<opencode_call tool="read">{json args}</opencode_call>` blocks, and the bridge turns them into real OpenAI `tool_calls`. The tag is deliberately not `<tool_call>`: Venice's agent swallows that syntax as its own native tool call.
- OpenCode compaction works through a custom summary template (`prompts/compaction.md`).

## How it works

```
OpenCode ──HTTP /v1/chat/completions──▶ bridge (127.0.0.1:8787)
                                           │  WebSocket /relay
                                           ▼
                         Harnessport extension in your Chrome profile
                                           │  chrome.debugger (DevTools protocol)
                                           ▼
                         venice.ai tab in a "Harnessport" window
                             fetch hook rewrites the chat request,
                             tees the streamed reply back to the bridge
```

For **Venice** the bridge types a short placeholder and presses send. Then an in-page `fetch` hook replaces the request body with OpenCode's real system prompt and message history before it leaves the page. The page still mints its own auth and attestation tokens, so the bridge never handles credentials. The streamed reply is copied back to the bridge as it arrives.

- **Agentic Chat** (`/chat/agent`): `POST /api/inference/chat/agents/venice` gets an OpenAI-Responses-style `input.messages`. Venice's thinking is streamed as `reasoning_content`, and its own tool activity is hidden.
- **Classic** (`/chat/classic`): `POST /api/inference/chat` gets `prompt[]` + `systemPrompt`. The NDJSON reply is served as `text/html`.

For other modes and sites the bridge types the whole conversation as one transcript and reads the reply from the network stream, or from the page when no stream can be parsed.

## Setup

Requirements: Node.js 22+, Google Chrome, OpenCode 2.x.

```powershell
npm install
npm start            # bridge on http://127.0.0.1:8787/v1, relay on ws://127.0.0.1:8787/relay
```

Install the extension once **in each Chrome profile** that holds an account:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose this repo's `extension/` folder.
3. Click the Harnessport toolbar icon and set **Account id** to the matching id in `accounts.json` (here `aetheracc`, `progmeracc`, `tessaacc`, `baconacc`). Leave the token as `local`, then click **Save & connect**. The badge shows **ON**. A profile's extension only runs while that profile has a Chrome window open.
4. Sign in to venice.ai in that profile if you aren't already.

Check everything:

```powershell
npm run status
```

Then in OpenCode run `/models` and pick a `harnessport/*` model.

While the bridge works, Chrome shows a "Harnessport Bridge started debugging this browser" bar. That is the `chrome.debugger` permission, and it only applies to the tabs the extension opens in its own window.

## Models

| OpenCode model | Accounts | Venice mode |
| --- | --- | --- |
| **`harnessport/venice-agent`** | all four, with failover | Agentic Chat (**recommended**) |
| `harnessport/venice-classic` | all four, with failover | Classic chat |
| `harnessport/venice-<id>-agent` | one account | Agentic Chat |
| `harnessport/venice-<id>` | one account | Classic chat |

Verified live on 2026-11-20: OpenCode completed multi-step read/glob/grep tasks on `venice-agent`.

**Pools.** A model with `"accounts": [...]` tries its accounts in order. On a daily-limit 429, a signed-out account, or a disconnected extension, it moves to the next account before anything is streamed. An account that hit its limit is skipped for the rest of the day. Free Venice accounts allow only a handful of Agentic requests per day, and every agent step is one request, so the pool is what makes real sessions possible.

**Swallowed calls.** Venice's agent sometimes still turns a call into its own native function call ("Tool not found"). The bridge detects that in the stream and stops it. It then retries the turn once with a note telling the model to write the call as text. That retry costs one extra request.

Models live in `accounts.json` → `models`. Each model points at an `account` or a pool of `accounts`, plus a mode. Per model you can also set:

- `modelId` — force a Venice model id, e.g. `"deepseek-v4-1-flash-uncensored"`. By default Venice's router picks.
- `web: true` — allow Venice web search.
- `reasoning` — turn on Venice's reasoning toggle.
- `placeholder` — the text typed into the box. It becomes the chat title in your Venice sidebar.

Each OpenCode model also needs a matching entry in the **global** OpenCode config, `~/.config/opencode/opencode.jsonc` → `providers.harnessport.models`, so the models are available in every folder. Run `opencode reload` after editing it.

### Venice Agentic Chat notes

- `agents/venice` ignores custom `clientTools`, which is why tools are emulated in text.
- A `mind` mode also exists. It redirects to `/api/inference/chat/agents/ad-hoc` (the endpoint behind Venice "Minds": your own system prompt, no Venice tools, **native** tool calls). It needs Venice creator access; free accounts get `403 creator_access_required`. To use it, add a model with `"mode": "mind"`.
- When Venice changes its web app, capture its traffic again. `npm run discover -- <id> agent 60` opens a tab and records what the page sends and receives while you type, into `logs/discover-*.json`. Add `&send=Hello` to the `/admin/discover` URL to send a message automatically.
- Debugging: `logs/stream-<id>.log` holds per-turn events and the final reply text, `logs/raw-<id>.txt` holds the last turn's full raw stream, and `GET /admin/screenshot?account=<id>` returns a screenshot of that account's tab.

### Optional: ChatGPT, Gemini, Grok

Add an account per site, plus a model. `chrome` is the extension's account id in the Chrome profile that is signed in to that site, so several sites can share one profile:

```json
{ "id": "gpt", "provider": "chatgpt", "chrome": "main" },
{ "id": "gem", "provider": "gemini", "chrome": "main" },
{ "id": "grok", "provider": "grok", "chrome": "alt" }
```

```json
{ "id": "chatgpt-web", "account": "gpt" }
```

These drive the page DOM only. Their selectors in `src/providers/web.mjs` come from the public UIs and have **not** been verified. Override any of them per account with `"selectors": { "input": "...", "submit": "...", "reply": "...", "busy": "..." }`.
## Compaction

The global config `~/.config/opencode/opencode.jsonc` sets:

- `providers.harnessport.settings.compaction = { "type": "summary" }`: OpenCode summarizes the conversation through the model itself.
- `agents.compaction.system = "{file:<absolute path>/prompts/compaction.md}"`: a summary template that suits web-chat models (goal, state, decisions, files, facts, next steps; no tool calls). Being global, it applies to every model you use in OpenCode. Delete the `agents.compaction` entry to go back to OpenCode's built-in template.

This repo's own `opencode.json` only adds `compaction.buffer = 12000` for sessions run inside this folder.

The bridge reports estimated `usage` on every reply (about 3.6 characters per token), so OpenCode's context meter and auto-compaction work. Requests over `maxPromptChars` (400,000 by default) are rejected with `context_length_exceeded`, which tells OpenCode to compact.

## Saving your daily quota

Free Venice accounts get a small daily chat limit, and every agent step is one web request. The bridge answers OpenCode's **title** and **session-summary** requests locally (`localShortcuts` in `accounts.json`), so they cost nothing. When Venice says the daily limit is reached, the bridge returns HTTP 429 with Venice's message. Switch models to another account in `/models`.

## Separate-profile mode (fallback)

Set `"browser": "profile"` (and optionally `"profile": "./profiles/main"`) on an account to launch a dedicated Chrome on a separate user-data dir with a debugging port. This is the original v1 approach. That profile has no logins until you sign in once with `npm run login -- <id>`. Chrome does not allow remote debugging on your **default** profile (since Chrome 136), which is why the extension exists.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Models and connected extensions (no auth) |
| `GET /v1/models` | Configured models |
| `POST /v1/chat/completions` | Chat, streaming or not, with emulated tools |
| `GET /admin/accounts?probe=1` | Relay status and live sign-in check per account |
| `POST /admin/discover?account=&mode=&seconds=` | Capture a page's traffic while you use it |

Auth is `Bearer local` by default. Change `token` in `accounts.json` and in each extension popup.

## Tests

```powershell
npm test                          # parser, prompt and stream-filter unit tests
node test/e2e-mock.mjs            # real Chrome + mock Venice page, separate-profile transport
node test/e2e-mock.mjs --relay    # same, through the extension relay protocol
```

The end-to-end tests use a local page that mimics Venice classic chat, so they spend no quota.

## Limits

- One request per account at a time. Requests queue.
- Emulated tool calls are less reliable than a native tool API. Expect an occasional malformed call on long sessions. The parser repairs common JSON mistakes.
- Text only. Images and attachments are replaced with a placeholder note.
- Site redesigns break selectors. Fix them in `src/providers/*.mjs` or override them in `accounts.json`.
- Automating a web chat may break the site's terms, and heavy agent loops trip rate limits. Use a secondary account if that matters.

## Files

| Path | Purpose |
| --- | --- |
| `accounts.json` | Port, token, accounts, models (`accounts.local.json` overrides it and is git-ignored) |
| `~/.config/opencode/opencode.jsonc` | (outside the repo) OpenCode provider, models, compaction template; global |
| `opencode.json` | Project-only compaction buffer |
| `prompts/compaction.md` | Compaction summary template |
| `extension/` | Companion Chrome extension (MV3) |
| `src/server.mjs` | OpenAI-compatible HTTP server, streaming, tool calls, local shortcuts |
| `src/runner.mjs` | One chat turn: navigate, arm hook, type, submit, stream |
| `src/session.mjs` | Per-account tab over the extension relay or a separate Chrome |
| `src/hook.mjs` | In-page fetch hook (body rewrite + response tee) |
| `src/relay.mjs` | WebSocket hub for the extension |
| `src/prompt.mjs` | Messages and tools → system prompt + turns or transcript |
| `src/parse.mjs` | Tool-call extraction, streaming filters |
| `src/providers/` | Venice, ChatGPT, Gemini and Grok definitions |
| `legacy/v1/` | The previous token-replay version, kept as it was |
