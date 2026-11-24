// In-page fetch interceptor. Installed before the web app's own scripts run.
//
// Node "arms" it with a URL pattern. The next matching POST (or every matching POST,
// for capture mode) is optionally rewritten, and its response body is teed back to
// Node chunk-by-chunk through the CDP binding `__hpEmit`. The page keeps handling
// auth, attestation and cookies itself; we never touch tokens.

export const BINDING = '__hpEmit';

export const HOOK_SOURCE = String.raw`(() => {
  if (window.__hp) return;
  const hp = (window.__hp = { armed: null });
  const emit = (message) => {
    try { window.${BINDING}(JSON.stringify(message)); } catch (_) {}
  };

  const merge = (target, patch) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete target[key];
      else target[key] = value;
    }
    return target;
  };

  const originalFetch = window.fetch;
  window.fetch = async function hookedFetch(input, init) {
    const armed = hp.armed;
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input && input.url;
    let url = rawUrl;
    try { url = new URL(rawUrl, location.href).href; } catch (_) {}
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (!armed || method !== 'POST' || !url || !new RegExp(armed.match).test(url)) {
      // After our one-shot request, block the page's own follow-ups to the same endpoint
      // (e.g. Venice trying to answer a client tool call it does not know). Each turn loads
      // a fresh page, so this only lasts for the current turn.
      if (hp.blocked && method === 'POST' && url && new RegExp(hp.blocked.match).test(url)) {
        emit({ id: hp.blocked.id, type: 'warn', message: 'blocked follow-up request ' + url });
        return Promise.reject(new TypeError('Harnessport: follow-up request blocked'));
      }
      return originalFetch.apply(this, arguments);
    }
    if (!armed.multi) {
      hp.armed = null;
      hp.blocked = { match: armed.match, id: armed.id };
    }
    const id = armed.id;

    let bodyText = init && init.body;
    if (bodyText == null && input instanceof Request) bodyText = await input.clone().text();

    let sentUrl = url;
    if (armed.rewriteUrl) {
      sentUrl = url.replace(new RegExp(armed.rewriteUrl.pattern), armed.rewriteUrl.replace);
    }

    if (armed.rewrite && typeof bodyText === 'string') {
      try {
        bodyText = JSON.stringify(merge(JSON.parse(bodyText), armed.rewrite));
      } catch (error) {
        emit({ id, type: 'warn', message: 'body rewrite failed: ' + error });
      }
    }
    if (armed.rewrite || sentUrl !== url) {
      if (input instanceof Request) {
        input = new Request(sentUrl, {
          method: input.method, headers: input.headers, body: bodyText, credentials: input.credentials,
          mode: input.mode, signal: (init && init.signal) || input.signal,
        });
      } else {
        input = sentUrl;
        init = Object.assign({}, init, { body: bodyText });
      }
    }

    emit({
      id,
      type: 'request',
      url,
      sentUrl: sentUrl !== url ? sentUrl : undefined,
      body: armed.capture && typeof bodyText === 'string' ? bodyText.slice(0, 20000) : undefined,
    });

    let response;
    try {
      response = await originalFetch.call(this, input, init);
    } catch (error) {
      emit({ id, type: 'error', message: String(error) });
      throw error;
    }

    const contentType = response.headers.get('content-type') || '';
    emit({ id, type: 'response', url, status: response.status, contentType });
    // Venice streams its chat reply as text/html, so tee every matched body regardless of type
    // (only explicitly armed URLs ever get here).
    if (!response.body) {
      emit({ id, type: 'end', url });
      return response;
    }

    const [forApp, forUs] = response.body.tee();
    (async () => {
      const reader = forUs.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          emit({ id, type: 'chunk', url, text: decoder.decode(value, { stream: true }) });
        }
        emit({ id, type: 'end', url });
      } catch (error) {
        emit({ id, type: 'error', url, message: String(error) });
      }
    })();

    return new Response(forApp, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
})();`;
