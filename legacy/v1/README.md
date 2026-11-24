# Venice Web → OpenCode bridge

An OpenAI-compatible local server that drives **your signed-in Venice web account** in Chrome. No Venice API key, no Docker, no webchat2api.

Each Venice account gets its own Chrome profile, so switching accounts is switching models in OpenCode.

## Why not webchat2api

webchat2api supports ChatGPT, Grok, and Gemini only. It has no Venice provider, and it is Docker-first. This is the same contract — `GET /v1/models`, `POST /v1/chat/completions`, SSE streaming — with a Venice adapter and profile-per-account switching.

## Requirements

- Node.js 22 or newer
- Google Chrome
- One or more signed-in Venice accounts

## Setup

1. Sign in to the first account:

   ```powershell
   npm run login -- main
   ```

   A Chrome window opens at `https://venice.ai/chat`. Sign in normally. The process detects the Clerk session and saves it in `profiles/main`.

2. Sign in to the second account:

   ```powershell
   npm run login -- alt
   ```

   If you only have one account, delete the `alt` entry from `accounts.json` and from `opencode.json`.

3. Check both profiles:

   ```powershell
   npm run status
   ```

4. Start the bridge:

   ```powershell
   npm start
   ```

   It listens on `http://127.0.0.1:8787/v1` and leaves the Chrome windows open so the sessions stay warm.

5. Open this project in OpenCode and run `/models`. Pick **Venice Web — main** or **Venice Web — alt**.

OpenCode reloads `opencode.json` automatically; no restart is needed.

## Switching accounts

- In `/models`, choose the other `venice-web/*` model.
- To add a third account, add an entry to `accounts.json`, add the matching model to `opencode.json`, then run `npm run login -- <id>`.

## Endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Bridge and account list |
| `GET /v1/models` | One model per Venice account |
| `GET /admin/accounts?probe=1` | Live sign-in check per account |
| `POST /v1/chat/completions` | Chat, with or without `stream: true` |

Bearer token is `local` by default. Change `token` in `accounts.json` (or set `VENICE_WEB_TOKEN`) if you want the loopback port protected.

## How it works

For each request the bridge:

1. Opens a new Venice chat in that account's Chrome profile.
2. Renders the whole OpenCode conversation into one text transcript.
3. Types it into `textarea[aria-label="Chat message input"]` and presses Enter.
4. Polls the assistant bubble, emits new text as SSE deltas, and stops when the text is stable.
5. Returns plain text, or a `tool_calls` response when the model used the tool protocol.

Because Venice's web UI has no function-calling API, tools are **emulated**: the bridge appends a JSON tool protocol to the prompt and parses `{"tool_calls":[...]}` out of the reply. This works, but it is less reliable than a real tool API — expect occasional malformed calls on long sessions.

## Limits

- **One request per account at a time.** Requests queue per account.
- **No token-level streaming.** Deltas follow the DOM as Venice renders them, which is close but not exact.
- **UI changes break selectors.** The input and message selectors are the fragile part; fix them in `src/venice.mjs` if Venice redesigns.
- **Context is a single prompt.** Long OpenCode sessions are rendered into one message; the bridge rejects prompts over 160,000 characters. Compact or start a new session.
- **Attachments, images, and the model picker are not wired.** Each account uses whatever model is selected in its Venice UI.
- **Account risk.** Venice's terms may not allow automation of the web chat, and heavy agent loops can trip rate limits. Use a secondary account if that matters.

## Files

| Path | Purpose |
| --- | --- |
| `accounts.json` | Port, token, account id/label/profile |
| `opencode.json` | OpenCode provider and model entries |
| `src/server.mjs` | HTTP server and OpenAI protocol |
| `src/venice.mjs` | Chrome/DOM automation per account |
| `src/prompt.mjs` | Transcript and tool-protocol rendering |
| `src/parse.mjs` | Tool-call extraction |
| `src/login.mjs` | Interactive sign-in |
| `src/status.mjs` | Sign-in check |
