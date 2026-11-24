import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sleep } from './chrome.mjs';

export class BridgeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const DEFAULT_PLACEHOLDER = 'Continue.';

function domReader(session, selector) {
  return `(() => {
    const nodes = document.querySelectorAll(${JSON.stringify(selector)});
    const last = nodes[nodes.length - 1];
    return { count: nodes.length, text: last ? last.innerText : '' };
  })()`;
}

/**
 * Run one chat turn on a browser session. Yields { content } / { reasoning } deltas.
 * Throws BridgeError on site errors (rate limits, plan walls, sign-in problems).
 */
export async function* runTurn({ session, provider, mode, target, rendered, body, signal, logDir }) {
  const debugFile = logDir ? path.join(logDir, `stream-${session.account.id}.log`) : null;
  const debug = (line) => {
    if (!debugFile) return;
    try {
      mkdirSync(logDir, { recursive: true });
      appendFileSync(debugFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // logging is best effort
    }
  };

  await session.ensure();
  await session.navigate(mode.url, { waitFor: mode.input, timeoutMs: 60000 });

  // The account-UI can render a beat after the input. Poll the sign-in probe for a few seconds and
  // only fail on a CONFIRMED signed-out (signedIn === false); treat "can't tell yet" (null) as fine
  // so a slow page load is never mistaken for being logged off.
  let signed = null;
  for (let i = 0; i < 8; i += 1) {
    signed = await session.evaluate(provider.signedInProbe).catch(() => null);
    if (signed && signed.signedIn === true) break;
    if (signed && signed.signedIn === false) {
      throw new BridgeError(401, `${session.account.id} is not signed in to ${provider.id} (${signed.detail}). Open that Chrome profile and sign in to Venice.`);
    }
    await sleep(500);
  }
  if (!signed || signed.signedIn !== true) {
    debug(`sign-in state unconfirmed (${signed?.detail ?? 'no probe result'}); proceeding anyway`);
  }

  const rewrite = mode.strategy === 'rewrite';
  const armed = mode.match
    ? await session.arm({ match: mode.match, rewrite: rewrite ? provider.rewrite(rendered, target, mode, body) : null,
        rewriteUrl: rewrite ? mode.rewriteUrl ?? null : null, multi: !rewrite })
    : null;

  const baseline = mode.reply ? await session.evaluate(domReader(session, mode.reply)).catch(() => ({ count: 0 })) : { count: 0 };
  const typed = rewrite ? target.placeholder ?? DEFAULT_PLACEHOLDER : rendered.transcript;
  await session.fill(mode.input, typed);
  await session.submit(mode.submit);
  debug(`submitted mode=${mode.id} strategy=${mode.strategy} chars=${typed.length}`);

  const started = Date.now();
  const firstByteMs = target.firstByteTimeoutMs ?? 120000;
  const totalMs = target.timeoutMs ?? 15 * 60000;
  const stableMs = target.stableMs ?? 3000;

  const lineBuffers = new Map();
  const parsers = new Map();
  const failed = new Map(); // url -> { status, body }
  let netContent = '';
  let netProduced = false;
  let lastProbe = 0;
  let domText = '';
  let domChangedAt = 0;
  let sawAnything = false;
  let rawSeen = 0;

  const rawDump = [];
  let rawSample = '';

  const parseChunk = (url, text, flush = false) => {
    const out = [];
    let buffer = (lineBuffers.get(url) ?? '') + text;
    const lines = buffer.split(/\r?\n/);
    buffer = flush ? '' : lines.pop();
    if (flush && lines.length === 0 && buffer) lines.push(buffer);
    lineBuffers.set(url, buffer);
    for (const line of lines) {
      if (!parsers.has(url)) parsers.set(url, provider.createParser ? provider.createParser() : provider.parseLine);
      const delta = parsers.get(url)?.(line);
      if (!delta) continue;
      out.push(delta);
    }
    return out;
  };

  // Turns parsed deltas into yielded events; shared by chunk and end handling.
  function* emit(deltas) {
    for (const delta of deltas) {
      if (delta.error) throw new BridgeError(/limit|quota/i.test(delta.error) ? 429 : 502, `${provider.id}: ${delta.error}`);
      if (delta.meta) {
        debug(`meta ${JSON.stringify(delta.meta)}`);
        if (delta.meta.intercepted) {
          // The site turned the model's call into its own native call ("Tool not found"); the model
          // would loop on it, so stop now. The server retries once with a correction note.
          const error = new BridgeError(
            502,
            `${provider.id} swallowed the model's tool call as its own native call (${delta.meta.intercepted.join(', ')}: "Tool not found"). Retry the turn; if it keeps happening, use the classic model.`,
          );
          error.code = 'intercepted';
          error.tools = delta.meta.intercepted;
          session.abort().catch(() => {}); // leave the page so Venice stops its retry loop
          throw error;
        }
        yield { meta: delta.meta };
      }
      if (delta.reasoning) yield { reasoning: delta.reasoning };
      if (delta.toolCall) {
        netProduced = true;
        yield { toolCall: delta.toolCall };
      }
      if (delta.content) {
        let piece = delta.content;
        // Some streams send the whole text so far instead of a delta.
        if (netContent.length >= 20 && piece.length > netContent.length && piece.startsWith(netContent)) {
          piece = piece.slice(netContent.length);
        }
        netContent += piece;
        netProduced = true;
        yield { content: piece };
      }
    }
  }

  try {
    for (;;) {
      if (signal?.aborted) {
        await session.abort();
        return;
      }
      const elapsed = Date.now() - started;
      if (elapsed > totalMs) throw new BridgeError(504, `No complete reply from ${provider.id} after ${Math.round(totalMs / 1000)}s.`);
      if (!sawAnything && elapsed > firstByteMs) {
        throw new BridgeError(504, `${provider.id} did not start replying within ${Math.round(firstByteMs / 1000)}s.`);
      }

      // Page-level errors (plan walls, daily limits).
      if (provider.pageErrorProbe && Date.now() - lastProbe > 1500) {
        lastProbe = Date.now();
        const pageError = await session.evaluate(provider.pageErrorProbe).catch(() => null);
        if (pageError) throw new BridgeError(/limit/i.test(pageError) ? 429 : 402, pageError);
      }

      // Network stream.
      if (armed) {
        const { value: event } = await armed.queue.next(300);
        if (event && event.type !== 'timeout') {
          const url = event.url ?? 'main';
          if (event.type === 'request') {
            debug(`request ${url}${event.sentUrl ? ` -> ${event.sentUrl}` : ''}`);
          } else if (event.type === 'warn') {
            debug(`warn ${event.message}`);
          } else if (event.type === 'response') {
            debug(`response ${event.status} ${event.contentType} ${url}`);
            if (event.status >= 400) failed.set(url, { status: event.status, body: '' });
          } else if (event.type === 'chunk') {
            sawAnything = true;
            if (failed.has(url)) {
              failed.get(url).body += event.text;
            } else {
              rawSeen += event.text.length;
              rawDump.push(event.text);
              if (rawSample.length < 1500) rawSample += event.text.slice(0, 1500 - rawSample.length);
              if (netContent.length < 2000) debug(`chunk ${JSON.stringify(event.text.slice(0, 400))}`);
              yield* emit(parseChunk(url, event.text));
            }
          } else if (event.type === 'end') {
            if (failed.has(url)) {
              const { status, body } = failed.get(url);
              if (rewrite || !netProduced) {
                const detail = body.trim().slice(0, 500) || '(empty body)';
                const hint =
                  status === 429
                    ? ' Rate limit or daily quota reached for this account.'
                    : /creator_access_required/.test(body)
                      ? ' This account has no Venice creator access, so "mind" mode is unavailable; use the -agent model instead.'
                      : '';
                throw new BridgeError(status, `${provider.id} returned HTTP ${status}: ${detail}.${hint}`);
              }
            } else {
              yield* emit(parseChunk(url, '', true));
              if (netProduced) return;
              if (rewrite && !mode.reply) {
                throw new BridgeError(
                  502,
                  `${provider.id} stream ended but no text could be parsed (${rawSeen} bytes received). First bytes: ${JSON.stringify(rawSample.slice(0, 300))}. See logs/stream-${session.account.id}.log.`,
                );
              }
            }
          } else if (event.type === 'error') {
            throw new BridgeError(502, `${provider.id} stream failed: ${event.message}`);
          }
          continue;
        }
      } else {
        await sleep(300);
      }

      // DOM fallback: only when the network side has produced nothing.
      if (mode.reply && !netProduced && Date.now() - started > 1500) {
        const state = await session.evaluate(domReader(session, mode.reply)).catch(() => null);
        if (state && state.count > baseline.count) {
          sawAnything = true;
          const text = state.text ?? '';
          if (text !== domText) {
            if (text.startsWith(domText)) {
              const piece = text.slice(domText.length);
              if (piece) yield { content: piece };
            } else {
              debug('dom text was rewritten in place; streaming only appended text');
            }
            domText = text.length >= domText.length ? text : domText;
            domChangedAt = Date.now();
          } else if (domText && Date.now() - domChangedAt > stableMs) {
            const busy = mode.busy
              ? await session.evaluate(`Boolean(document.querySelector(${JSON.stringify(mode.busy)}))`).catch(() => false)
              : false;
            if (!busy) return;
          }
        }
      }
    }
  } finally {
    if (netContent) debug(`reply ${JSON.stringify(netContent.slice(0, 4000))}`);
    if (armed) await session.disarm(armed.id).catch(() => {});
    if (logDir && rawDump.length) {
      try {
        writeFileSync(path.join(logDir, `raw-${session.account.id}.txt`), rawDump.join(''));
      } catch {
        // best effort
      }
    }
  }
}
