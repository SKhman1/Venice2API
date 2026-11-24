// Small client for the running bridge.
//   node src/cli.mjs status            -> relay connections + live sign-in probe per account
//   node src/cli.mjs discover <account> [mode] [seconds]
import { loadConfig } from './config.mjs';

const config = loadConfig();
const base = `http://127.0.0.1:${config.port}`;
const headers = { authorization: `Bearer ${config.token}` };
const [command, ...args] = process.argv.slice(2);

async function call(method, path) {
  let response;
  try {
    response = await fetch(base + path, { method, headers });
  } catch {
    console.error(`Bridge is not running on ${base}. Start it with: npm start`);
    process.exit(1);
  }
  const body = await response.json();
  if (!response.ok) {
    console.error(body.error?.message ?? body);
    process.exit(1);
  }
  return body;
}

if (command === 'status') {
  const health = await call('GET', '/health');
  const { accounts } = await call('GET', '/admin/accounts?probe=1');
  const used = new Set(accounts.map((a) => a.chrome ?? a.id));
  const stray = health.relay.map((r) => r.account).filter((id) => !used.has(id));
  if (stray.length) {
    console.log(`Connected extension ids not in accounts.json: ${stray.join(', ')}`);
    console.log('  → add them to accounts.json (and opencode.json), then restart the bridge.\n');
  }
  for (const a of accounts) {
    const relay = a.browser === 'extension' ? (a.relay ? 'extension connected' : 'extension NOT connected') : 'separate profile';
    const state = a.error ? `error: ${a.error}` : a.signedIn ? `signed in (${a.detail})` : `NOT signed in (${a.detail})`;
    console.log(`${a.id.padEnd(10)} ${a.provider.padEnd(8)} ${relay.padEnd(24)} ${state}`);
    if (a.warning) console.log(`${''.padEnd(10)} ⚠ ${a.warning}`);
  }
} else if (command === 'discover') {
  const [account, mode = '', seconds = '120'] = args;
  if (!account) {
    console.error('Usage: npm run discover -- <account> [mode] [seconds]');
    process.exit(1);
  }
  console.log(`A Harnessport tab opens for "${account}". Type a message there yourself within ${seconds}s…`);
  const result = await call('POST', `/admin/discover?account=${encodeURIComponent(account)}&mode=${encodeURIComponent(mode)}&seconds=${seconds}`);
  console.log(`Captured ${result.events} events → ${result.file}`);
  for (const url of result.urls) console.log(`  ${url}`);
} else {
  console.error('Usage: node src/cli.mjs status | discover <account> [mode] [seconds]');
  process.exit(1);
}
