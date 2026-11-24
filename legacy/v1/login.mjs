import { loadConfig, findAccount } from './config.mjs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const config = loadConfig();
const wanted = process.argv[2];
const account = wanted ? findAccount(config, wanted) : config.accounts[0];

console.log(`Venice Web Bridge - Account Login`);
console.log(`=================================\n`);
console.log(`Account: ${account.label} (${account.id})`);
console.log(`Profile: ${account.profile}\n`);
console.log(`STEP 1: Open this URL in your preferred browser:`);
console.log(`  https://venice.ai/chat\n`);
console.log(`STEP 2: Sign in to Venice normally.`);
console.log(`STEP 3: After signing in, open DevTools (F12) → Application → Local Storage → https://venice.ai`);
console.log(`        Find the key "__clerk_client_<hash>" or "__clerk_session" and copy its value.`);
console.log(`        Or: In DevTools → Network, filter by "clerk", find a request to "clerk.venice.ai/v1/client" or similar,`);
console.log(`        copy the "session" or "token" from the response.\n`);
console.log(`STEP 4: Paste the Clerk session token here (or press Enter to skip):`);

const rl = createInterface({ input: process.stdin, output: process.stdout });
rl.question('Clerk session token: ', async (clerkToken) => {
  rl.close();

  if (!clerkToken.trim()) {
    console.log('\nSkipped. You can also provide the token later via the /admin/token endpoint.');
    process.exit(0);
  }

  console.log('\nValidating token and minting Venice credentials...');

  const API_BASE = 'https://outerface.venice.ai';
  const CLIENT_VERSION = '2025.43.0';

  async function fetchJson(url, options) {
    const res = await fetch(url, options);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return res.json();
  }

  try {
    // Get Venice token
    const { token: veniceToken } = await fetchJson(`${API_BASE}/api/user/session`, {
      headers: {
        'Authorization': `Bearer ${clerkToken.trim()}`,
        'x-venice-middleface-version': CLIENT_VERSION,
        'x-venice-request-timestamp-ms': String(Date.now()),
        'X-Venice-Version': '1',
      },
    });
    console.log('✓ Venice token obtained');

    // Mint attestation
    const { token: attestationToken, expiresAt } = await fetchJson(`${API_BASE}/api/app/user/client_attestation/mint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${clerkToken.trim()}`,
        'x-venice-middleface-version': CLIENT_VERSION,
        'x-venice-request-timestamp-ms': String(Date.now()),
        'X-Venice-Version': '1',
      },
      body: JSON.stringify({ count: 1, env: { nativeIntegrityOk: true, reactStateHash: '', sentryVersion: '', unexpectedGlobalsCount: 0, webdriver: false } }),
    });
    console.log('✓ Attestation token minted (expires ' + new Date(expiresAt * 1000).toLocaleString() + ')');

    // Save to account profile dir
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const tokenDir = join(account.profile, '.venice-tokens');
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, 'clerk-token.txt'), clerkToken.trim());
    writeFileSync(join(tokenDir, 'venice-token.txt'), veniceToken);
    writeFileSync(join(tokenDir, 'attestation-token.txt'), attestationToken);
    writeFileSync(join(tokenDir, 'attestation-expiry.txt'), String(expiresAt * 1000));

    console.log(`\n✓ Tokens saved to ${tokenDir}`);
    console.log(`\nYou can now start the bridge: npm start`);
    console.log(`Then in OpenCode: /models → select "Venice Web — ${account.label}"`);

    process.exit(0);
  } catch (error) {
    console.error('\n✗ Failed:', error.message);
    process.exit(1);
  }
});