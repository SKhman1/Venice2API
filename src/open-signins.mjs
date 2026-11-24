// Open one visible Chrome window per profile account, all at once, each labeled with a banner
// telling you which account to sign into. Each window polls Venice and, once it sees you signed
// in, saves that profile's session and closes ITSELF. Windows you have not finished stay open.
//
//   npm run signin           -> all profile accounts
//   npm run signin -- a b    -> only accounts a and b
//
// Keeps running until every targeted account is signed in (or 20 minutes pass). Ctrl+C to stop.
import path from 'node:path';
import { launchChrome, createTab, CDP, sleep, closeBrowserGracefully } from './chrome.mjs';
import { loadConfig, ROOT } from './config.mjs';
import { getProvider } from './providers/index.mjs';

const config = loadConfig();
const pick = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const accounts = [...config.accounts.values()].filter(
  (a) => (a.browser ?? 'extension') === 'profile' && (!pick.length || pick.includes(a.id)),
);
if (!accounts.length) {
  console.error('No matching profile accounts to sign in.');
  process.exit(1);
}

const banner = (id, color) => `(() => {
  const draw = () => {
    if (document.getElementById('hp-banner')) return;
    const bar = document.createElement('div');
    bar.id = 'hp-banner';
    bar.textContent = 'Harnessport: sign in to the  ' + ${JSON.stringify(id.toUpperCase())} + '  account in THIS window';
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:${color};color:#fff;' +
      'font:600 15px/40px system-ui,sans-serif;text-align:center;height:40px;pointer-events:none;' +
      'box-shadow:0 2px 8px rgba(0,0,0,.4);letter-spacing:.3px;';
    (document.body || document.documentElement).appendChild(bar);
  };
  draw();
  new MutationObserver(draw).observe(document.documentElement, { childList: true, subtree: true });
})()`;

const colors = ['#c026d3', '#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed'];

async function openOne(account, color) {
  const provider = getProvider(account.provider);
  const profileDir = path.resolve(ROOT, account.profile ?? `./profiles/${account.id}`);
  const { child, port } = await launchChrome({ profileDir, headless: false });
  const { wsUrl } = await createTab(port, provider.home);
  const cdp = new CDP(wsUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: banner(account.id, color) });
  await cdp.evaluate(banner(account.id, color)).catch(() => {});
  return { provider, child, port, cdp };
}

console.log(`Opening ${accounts.length} windows. Sign in to each labeled account; each closes itself when done.\n`);
const done = new Set();
const deadline = Date.now() + 20 * 60000;

const runners = accounts.map(async (account, i) => {
  let w;
  try {
    w = await openOne(account, colors[i % colors.length]);
  } catch (error) {
    console.error(`✗ ${account.id}: could not open (${error.message})`);
    return;
  }
  while (Date.now() < deadline) {
    await sleep(2500);
    const state = await w.cdp.evaluate(w.provider.signedInProbe).catch(() => null);
    if (state?.signedIn === true) {
      console.log(`✓ ${account.id}: signed in (${state.detail}). Saving…`);
      w.cdp.close();
      await sleep(1500);
      await closeBrowserGracefully(w.port, w.child);
      done.add(account.id);
      return;
    }
    if (w.child.exitCode !== null) {
      console.log(`… ${account.id}: window was closed before sign-in — reopening`);
      try {
        w = await openOne(account, colors[i % colors.length]);
      } catch {
        return;
      }
    }
  }
  console.error(`✗ ${account.id}: timed out.`);
});

await Promise.all(runners);
console.log(`\nDone: ${done.size}/${accounts.length} signed in (${[...done].join(', ') || 'none'}).`);
console.log('Next: npm start, then pick harnessport/venice-agent in OpenCode.');
process.exit(0);
