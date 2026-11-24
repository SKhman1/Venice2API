const DEFAULTS = { account: '', url: 'ws://127.0.0.1:8787/relay', token: 'local' };
const $ = (id) => document.getElementById(id);

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null);
  $('state').textContent = status
    ? `${status.state}${status.account ? ` as "${status.account}"` : ''} · ${status.tabs} tab(s)`
    : 'background not running';
}

(async () => {
  const s = { ...DEFAULTS, ...(await chrome.storage.local.get(Object.keys(DEFAULTS))) };
  for (const key of Object.keys(DEFAULTS)) $(key).value = s[key];
  refresh();
})();

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    account: $('account').value.trim(),
    url: $('url').value.trim() || DEFAULTS.url,
    token: $('token').value.trim(),
    enabled: true,
  });
  await chrome.runtime.sendMessage({ type: 'reconnect' }).catch(() => {});
  setTimeout(refresh, 800);
});
