// Relay for the companion Chrome extension (extension/). Lets the bridge drive tabs in your
// normal, already-signed-in Chrome profiles: the extension attaches chrome.debugger to a tab
// it opens and forwards DevTools-protocol commands and events over a local WebSocket.
//
// Each Chrome profile runs its own copy of the extension and announces an account id
// (set in the extension popup), so one profile == one account in accounts.json.

import { WebSocketServer } from 'ws';
import { CDP } from './chrome.mjs';

class RelayTab extends CDP {
  constructor(hub, account, tabId) {
    super(null);
    this.hub = hub;
    this.account = account;
    this.tabId = tabId;
  }
  async connect() {}
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('Chrome tab closed.'));
    return this.hub.call(this.account, 'cdp', { tabId: this.tabId, method, params });
  }
  emit(method, params) {
    for (const handler of this.listeners.get(method) ?? []) {
      try {
        handler(params);
      } catch (error) {
        console.error(`[relay] ${method} handler failed:`, error);
      }
    }
  }
  markClosed() {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.listeners.get('close') ?? []) handler();
  }
  close() {
    if (this.closed) return;
    this.markClosed();
    this.hub.call(this.account, 'closeTab', { tabId: this.tabId }).catch(() => {});
  }
}

export class RelayHub {
  constructor({ token, known = [] }) {
    this.token = token;
    this.known = new Set(known);
    this.clients = new Map(); // account -> { ws, pending, nextId, tabs, info }
    this.wss = new WebSocketServer({ noServer: true });
  }

  attach(server) {
    server.on('upgrade', (request, socket, head) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname !== '/relay') return socket.destroy();
      if (this.token && url.searchParams.get('token') !== this.token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        return socket.destroy();
      }
      const origin = request.headers.origin ?? '';
      if (origin && !origin.startsWith('chrome-extension://')) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        return socket.destroy();
      }
      const account = url.searchParams.get('account');
      if (!account) return socket.destroy();
      this.wss.handleUpgrade(request, socket, head, (ws) => this.#register(account, ws));
    });
  }

  #register(account, ws) {
    const previous = this.clients.get(account);
    if (previous) {
      console.warn(`[relay] ${account} reconnected; dropping the old connection.`);
      this.#drop(account, previous, 'replaced by a new connection');
    }
    const client = { ws, pending: new Map(), nextId: 0, tabs: new Map(), info: {}, since: new Date() };
    this.clients.set(account, client);
    console.log(`[relay] extension connected for account "${account}"`);
    if (this.known.size && !this.known.has(account)) {
      console.warn(
        `[relay] WARNING: "${account}" is not used by any account in accounts.json (known: ${[...this.known].join(', ')}). ` +
          'Add it there (and a model in opencode.json), or change the id in the extension popup.',
      );
    }

    ws.on('message', (data) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.op === 'hello') {
        client.info = message;
        return;
      }
      if (message.op === 'event') {
        client.tabs.get(message.tabId)?.emit(message.method, message.params);
        return;
      }
      if (message.op === 'detached') {
        client.tabs.get(message.tabId)?.markClosed();
        client.tabs.delete(message.tabId);
        return;
      }
      if (message.id && client.pending.has(message.id)) {
        const { resolve, reject, timer } = client.pending.get(message.id);
        clearTimeout(timer);
        client.pending.delete(message.id);
        if (message.ok) resolve(message.result);
        else reject(new Error(message.error ?? 'relay call failed'));
      }
    });
    ws.on('close', () => {
      if (this.clients.get(account) === client) this.#drop(account, client, 'extension disconnected');
    });
  }

  #drop(account, client, reason) {
    for (const { reject, timer } of client.pending.values()) {
      clearTimeout(timer);
      reject(new Error(`Relay for ${account}: ${reason}.`));
    }
    client.pending.clear();
    for (const tab of client.tabs.values()) tab.markClosed();
    client.tabs.clear();
    try {
      client.ws.close();
    } catch {
      // ignore
    }
    if (this.clients.get(account) === client) this.clients.delete(account);
  }

  connected(account) {
    return this.clients.has(account);
  }

  describe() {
    return [...this.clients.entries()].map(([account, client]) => ({
      account,
      since: client.since,
      tabs: client.tabs.size,
      extension: client.info.version ?? null,
    }));
  }

  call(account, op, payload = {}, timeoutMs = 60000) {
    const client = this.clients.get(account);
    if (!client) {
      return Promise.reject(
        new Error(
          `No Chrome extension connected for account "${account}". Open that Chrome profile, and in the Harnessport extension popup set the account id to "${account}".`,
        ),
      );
    }
    const id = (client.nextId += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.pending.delete(id);
        reject(new Error(`Relay call ${op} timed out for ${account}.`));
      }, timeoutMs);
      client.pending.set(id, { resolve, reject, timer });
      client.ws.send(JSON.stringify({ id, op, ...payload }));
    });
  }

  async openTab(account, url) {
    const { tabId } = await this.call(account, 'openTab', { url });
    const tab = new RelayTab(this, account, tabId);
    this.clients.get(account)?.tabs.set(tabId, tab);
    return tab;
  }
}
