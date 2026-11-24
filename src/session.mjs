import path from 'node:path';
import { CDP, createTab, launchChrome, sleep } from './chrome.mjs';
import { BINDING, HOOK_SOURCE } from './hook.mjs';

/** Minimal async queue so hook events can be consumed with `for await`. */
class EventQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }
  push(item) {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }
  next(timeoutMs) {
    if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
    if (this.closed) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => {
      let timer;
      const waiter = (result) => {
        clearTimeout(timer);
        resolve(result);
      };
      this.waiters.push(waiter);
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          resolve({ value: { type: 'timeout' }, done: false });
        }, timeoutMs);
      }
    });
  }
}

let armSequence = 0;

/**
 * One working tab per account, shared by every request for that account.
 *
 * browser: "extension" (default) — a tab in your normal Chrome profile, via the companion extension.
 * browser: "profile"             — a separate Chrome launched on ./profiles/<id> with a debugging port.
 */
export class BrowserSession {
  constructor(account, rootDir, { hub, home } = {}) {
    this.account = account;
    this.useExtension = (account.browser ?? 'extension') === 'extension';
    this.profileDir = this.useExtension ? null : path.resolve(rootDir, account.profile ?? `./profiles/${account.id}`);
    this.hub = hub;
    this.home = home ?? 'about:blank';
    this.cdp = null;
    this.chrome = null;
    this.streams = new Map();
    this.starting = null;
  }

  get alive() {
    if (!this.cdp || this.cdp.closed) return false;
    return this.useExtension ? true : Boolean(this.chrome && this.chrome.child.exitCode === null);
  }

  async ensure() {
    if (this.alive) return;
    if (!this.starting) {
      this.starting = this.#start().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  async #start() {
    this.close();
    if (this.useExtension) {
      if (!this.hub) throw new Error('Extension relay is not running.');
      // `chrome` names the extension instance (Chrome profile); several sites can share one.
      this.cdp = await this.hub.openTab(this.account.chrome ?? this.account.id, this.home);
    } else {
      this.chrome = await launchChrome({ profileDir: this.profileDir, headless: Boolean(this.account.headless) });
      const { wsUrl } = await createTab(this.chrome.port, 'about:blank');
      this.cdp = new CDP(wsUrl);
      await this.cdp.connect();
    }
    await this.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Runtime.addBinding', { name: BINDING });
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: HOOK_SOURCE });
    this.cdp.on('Runtime.bindingCalled', ({ name, payload }) => {
      if (name !== BINDING) return;
      let message;
      try {
        message = JSON.parse(payload);
      } catch {
        return;
      }
      this.streams.get(message.id)?.push(message);
    });
    this.cdp.on('close', () => {
      for (const queue of this.streams.values()) queue.push({ type: 'error', message: 'Chrome tab closed.' });
    });
  }

  close() {
    try {
      this.cdp?.close();
    } catch {
      // ignore
    }
    try {
      if (!this.useExtension) this.chrome?.child.kill();
    } catch {
      // ignore
    }
    this.cdp = null;
    this.chrome = null;
  }

  evaluate(expression) {
    return this.cdp.evaluate(expression);
  }

  async navigate(url, { waitFor, timeoutMs = 45000 } = {}) {
    await this.cdp.send('Page.navigate', { url });
    if (waitFor) await this.waitFor(waitFor, timeoutMs);
    // Make sure the hook is present even if the page was already loaded.
    await this.evaluate(HOOK_SOURCE);
  }

  async waitFor(selector, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.evaluate(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return Boolean(el && el.getClientRects().length > 0); })()`,
      ).catch(() => false);
      if (found) return true;
      await sleep(250);
    }
    throw new Error(`Timed out waiting for ${selector} on ${this.account.id}.`);
  }

  /** Put text into a textarea or contenteditable the way React/ProseMirror expect. */
  async fill(selector, text) {
    const state = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'missing';
      el.focus();
      if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(text)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return el.value.length === ${text.length} ? 'ok' : 'retry';
      }
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      return 'editable';
    })()`);
    if (state === 'missing') throw new Error(`Input ${selector} not found on ${this.account.id}.`);
    if (state !== 'ok') {
      await this.cdp.send('Input.insertText', { text });
    }
    await sleep(250);
  }

  async pressEnter() {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key });
    await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  async submit(submitSelector) {
    if (submitSelector) {
      const clicked = await this.evaluate(`(() => {
        const btn = document.querySelector(${JSON.stringify(submitSelector)});
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      if (clicked) return;
    }
    await this.pressEnter();
  }

  /** Arm the fetch hook. Returns an id and an event queue for the matched request(s). */
  async arm({ match, rewrite = null, rewriteUrl = null, multi = false, capture = false }) {
    const id = `hp${Date.now().toString(36)}${(armSequence += 1)}`;
    const queue = new EventQueue();
    this.streams.set(id, queue);
    await this.evaluate(
      `(window.__hp || {}).armed = ${JSON.stringify({ id, match, rewrite, rewriteUrl, multi, capture })}; Boolean(window.__hp)`,
    );
    return { id, queue };
  }

  async disarm(id) {
    this.streams.get(id)?.close();
    this.streams.delete(id);
    await this.evaluate(`window.__hp && window.__hp.armed && window.__hp.armed.id === ${JSON.stringify(id)} && (window.__hp.armed = null)`).catch(() => {});
  }

  /** Stop whatever the page is generating by leaving it. */
  async abort() {
    try {
      await this.cdp?.send('Page.navigate', { url: 'about:blank' });
    } catch {
      // ignore
    }
  }
}
