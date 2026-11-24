import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import net from 'node:net';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

export function chromePath() {
  const found = CANDIDATES.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error('Chrome not found. Set CHROME_PATH to a Chrome or Chromium executable.');
  }
  return found;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function launchChrome({ profileDir, headless = false }) {
  mkdirSync(profileDir, { recursive: true });
  const port = await freePort();

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1280,900',
    ...(headless ? ['--headless=new', '--disable-gpu'] : []),
    'about:blank',
  ];

  const child = spawn(chromePath(), args, { stdio: 'ignore' });

  for (let attempt = 0; attempt < 160; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(
        `Chrome exited immediately (code ${child.exitCode}). Close any Chrome window already using ${profileDir}, then retry.`,
      );
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return { child, port };
    } catch {
      // not up yet
    }
    await sleep(250);
  }

  child.kill();
  throw new Error('Chrome did not open its debugging port in time.');
}

export async function createTab(port, url) {
  const response = await fetch(
    `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
    { method: 'PUT' },
  );
  if (!response.ok) throw new Error(`Could not create a Chrome tab (${response.status}).`);
  const tab = await response.json();
  return { targetId: tab.id, wsUrl: tab.webSocketDebuggerUrl };
}

export async function closeTab(port, targetId) {
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`);
  } catch {
    // already gone
  }
}

/**
 * Shut Chrome down cleanly so it flushes cookies, Clerk session storage and IndexedDB to the
 * profile dir before exiting. A hard child.kill() can lose a just-completed sign-in. Falls back
 * to killing the process if the graceful path does not finish in time.
 */
export async function closeBrowserGracefully(port, child, timeoutMs = 8000) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`);
    const { webSocketDebuggerUrl } = await response.json();
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error('browser socket failed'));
    });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await Promise.race([exited, sleep(timeoutMs)]);
  } catch {
    // fall through to kill
  }
  if (child.exitCode === null) {
    child.kill();
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(2000)]);
  }
}

export class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error('Could not connect to the Chrome debugging socket.'));
    });
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
        return;
      }
      if (message.method) {
        for (const handler of this.listeners.get(message.method) ?? []) {
          try {
            handler(message.params);
          } catch (error) {
            console.error(`[cdp] ${message.method} handler failed:`, error);
          }
        }
      }
    };
    this.ws.onclose = () => {
      this.closed = true;
      for (const handler of this.listeners.get('close') ?? []) handler();
      for (const { reject } of this.pending.values()) reject(new Error('Chrome tab closed.'));
      this.pending.clear();
    };
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('Chrome tab closed.'));
    const id = (this.id += 1);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text;
      throw new Error(`Page script failed: ${description}`);
    }
    return result.result?.value;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}
