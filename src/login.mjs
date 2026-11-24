// Sign in to Venice (or other site) accounts that use a separate Chrome profile (`browser: "profile"`).
//
//   npm run login            -> sign in to every profile account that is not already signed in,
//                               one window at a time (skips ones already signed in)
//   npm run login -- <id>    -> just that account
//   npm run login -- <id> --force  -> re-sign-in even if already signed in
//
// Each sign-in opens a visible Chrome window once; after that the account runs headless (no window).
import path from 'node:path';
import { launchChrome, createTab, CDP, sleep, closeBrowserGracefully } from './chrome.mjs';
import { loadConfig, ROOT } from './config.mjs';
import { getProvider } from './providers/index.mjs';

const config = loadConfig();
const args = process.argv.slice(2);
const force = args.includes('--force');
const wanted = args.find((a) => !a.startsWith('--'));

const profileAccounts = [...config.accounts.values()].filter((a) => (a.browser ?? 'extension') === 'profile');
let targets;
if (wanted) {
  const account = config.accounts.get(wanted);
  if (!account) {
    console.error(`Unknown account "${wanted}". Known: ${[...config.accounts.keys()].join(', ')}`);
    process.exit(1);
  }
  if ((account.browser ?? 'extension') !== 'profile') {
    console.log(`"${wanted}" uses the Chrome extension, not a separate profile; no login step needed.`);
    process.exit(0);
  }
  targets = [account];
} else {
  targets = profileAccounts;
  if (!targets.length) {
    console.log('No accounts use a separate Chrome profile (browser: "profile"); nothing to log in.');
    process.exit(0);
  }
}

/** Launch Chrome on a profile, navigate, and return the signed-in probe result (true/false/null). */
async function probe(account, headless) {
  const provider = getProvider(account.provider);
  const profileDir = path.resolve(ROOT, account.profile ?? `./profiles/${account.id}`);
  const { child, port } = await launchChrome({ profileDir, headless });
  const { wsUrl } = await createTab(port, provider.home);
  const cdp = new CDP(wsUrl);
  await cdp.connect();
  return { provider, profileDir, child, port, cdp };
}

async function loginOne(account) {
  const provider = getProvider(account.provider);

  // 1) Quick headless check: already signed in? Skip (unless --force).
  if (!force) {
    const h = await probe(account, true);
    let signed = null;
    for (let i = 0; i < 10; i += 1) {
      signed = await h.cdp.evaluate(provider.signedInProbe).catch(() => null);
      if (signed && signed.signedIn !== null) break;
      await sleep(600);
    }
    h.cdp.close();
    await closeBrowserGracefully(h.port, h.child);
    if (signed?.signedIn === true) {
      console.log(`✓ ${account.id.padEnd(12)} already signed in (${signed.detail}) — skipping`);
      return true;
    }
    await sleep(1000); // let the profile lock release before reopening
  }

  // 2) Interactive sign-in in a visible window.
  console.log(`\n→ ${account.id}: opening a Chrome window. Sign in to ${provider.id} there. Waiting up to 10 min…`);
  const w = await probe(account, false);
  const deadline = Date.now() + 10 * 60000;
  while (Date.now() < deadline) {
    await sleep(3000);
    const state = await w.cdp.evaluate(provider.signedInProbe).catch(() => null);
    if (state?.signedIn === true) {
      console.log(`✓ ${account.id}: signed in (${state.detail}). Saving session…`);
      w.cdp.close();
      await sleep(1500);
      await closeBrowserGracefully(w.port, w.child);
      await sleep(1000);
      return true;
    }
  }
  console.error(`✗ ${account.id}: timed out waiting for sign-in.`);
  w.cdp.close();
  await closeBrowserGracefully(w.port, w.child);
  return false;
}

let ok = 0;
for (const account of targets) {
  try {
    if (await loginOne(account)) ok += 1;
  } catch (error) {
    console.error(`✗ ${account.id}: ${error.message}`);
  }
}
console.log(`\nDone: ${ok}/${targets.length} account(s) signed in. Start the bridge with: npm start`);
process.exit(ok === targets.length ? 0 : 1);
