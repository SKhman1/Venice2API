// Harnessport Bridge — connects this Chrome profile to the local bridge and relays
// DevTools-protocol commands for the tabs the bridge opens. It only ever attaches to
// tabs it created itself, inside a dedicated "Harnessport" window.

const DEFAULTS = { account: '', url: 'ws://127.0.0.1:8787/relay', token: 'local', enabled: true };

let ws = null;
let state = 'starting';
let reconnectTimer = null;
const ownedTabs = new Set();
let workWindowId = null;

async function settings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
}

function setState(next) {
  state = next;
  const badge = { connected: 'ON', disconnected: 'OFF', 'not configured': 'SET' }[next] ?? '';
  chrome.action.setBadgeText({ text: badge }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: next === 'connected' ? '#2f855a' : '#9b2c2c' }).catch(() => {});
}

function send(message) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

async function connect() {
  const s = await settings();
  if (!s.enabled || !s.account) {
    setState('not configured');
    return;
  }
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const url = new URL(s.url);
  url.searchParams.set('token', s.token);
  url.searchParams.set('account', s.account);
  try {
    ws = new WebSocket(url.href);
  } catch {
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    setState('connected');
    send({ op: 'hello', account: s.account, version: chrome.runtime.getManifest().version });
  };
  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    handle(message);
  };
  ws.onclose = () => {
    ws = null;
    setState('disconnected');
    scheduleReconnect();
  };
  ws.onerror = () => {};
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 3000);
}

async function ensureWorkWindow(url) {
  if (workWindowId !== null) {
    try {
      await chrome.windows.get(workWindowId);
      const tab = await chrome.tabs.create({ windowId: workWindowId, url, active: true });
      return tab;
    } catch {
      workWindowId = null;
    }
  }
  // Hidden working window. Chrome forbids fully off-screen windows ("bounds must be >=50% on
  // screen"), so we create it MINIMIZED — off your desktop, no visible window. The page is driven
  // by the DevTools protocol (CDP) and the network fetch-hook, which keep working while minimized;
  // nothing here depends on page timers that Chrome would throttle.
  const win = await chrome.windows.create({ url, focused: false, state: 'minimized' });
  if (win.state !== 'minimized') {
    try {
      await chrome.windows.update(win.id, { state: 'minimized' });
    } catch {
      // if minimize is refused, the window stays visible but still works
    }
  }
  workWindowId = win.id;
  return (win.tabs && win.tabs[0]) || (await chrome.tabs.query({ windowId: win.id }))[0];
}

async function handle(message) {
  const reply = (result, error) => send({ id: message.id, ok: !error, result, error });
  try {
    switch (message.op) {
      case 'openTab': {
        const tab = await ensureWorkWindow(message.url || 'about:blank');
        await chrome.debugger.attach({ tabId: tab.id }, '1.3');
        ownedTabs.add(tab.id);
        return reply({ tabId: tab.id });
      }
      case 'cdp': {
        if (!ownedTabs.has(message.tabId)) throw new Error('Tab is not owned by Harnessport.');
        const result = await chrome.debugger.sendCommand({ tabId: message.tabId }, message.method, message.params || {});
        return reply(result ?? {});
      }
      case 'closeTab': {
        ownedTabs.delete(message.tabId);
        await chrome.debugger.detach({ tabId: message.tabId }).catch(() => {});
        await chrome.tabs.remove(message.tabId).catch(() => {});
        return reply({});
      }
      case 'ping':
        return reply({ pong: true });
      default:
        throw new Error(`Unknown op ${message.op}`);
    }
  } catch (error) {
    reply(undefined, String(error?.message ?? error));
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (ownedTabs.has(source.tabId)) send({ op: 'event', tabId: source.tabId, method, params });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (ownedTabs.delete(source.tabId)) send({ op: 'detached', tabId: source.tabId, reason });
});
chrome.tabs.onRemoved.addListener((tabId) => {
  if (ownedTabs.delete(tabId)) send({ op: 'detached', tabId, reason: 'tab closed' });
});
chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === workWindowId) workWindowId = null;
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'status') {
    settings().then((s) => sendResponse({ state, account: s.account, url: s.url, tabs: ownedTabs.size }));
    return true;
  }
  if (message?.type === 'reconnect') {
    try {
      ws?.close();
    } catch {
      // ignore
    }
    ws = null;
    connect().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

// Keep the service worker alive while connected, and retry when it wakes up.
chrome.alarms.create('harnessport-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
setInterval(() => send({ op: 'ping' }), 20000);
connect();
