import { loadConfig } from './config.mjs';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const config = loadConfig();

for (const account of config.accounts) {
  const tokenDir = join(account.profile, '.venice-tokens');
  const hasVenice = existsSync(join(tokenDir, 'venice-token.txt'));
  const hasAttestation = existsSync(join(tokenDir, 'attestation-token.txt'));
  const hasClerk = existsSync(join(tokenDir, 'clerk-token.txt'));
  let expiry = null;
  try { expiry = parseInt(readFileSync(join(tokenDir, 'attestation-expiry.txt'), 'utf8'), 10); } catch {}

  const now = Date.now();
  const valid = hasVenice && hasAttestation && expiry && now < expiry;

  console.log(`${account.id.padEnd(12)} ${valid ? 'authenticated' : 'needs login'}  ${valid ? '(valid until ' + new Date(expiry).toLocaleString() + ')' : ''}`);
  if (!valid) {
    console.log(`  venice: ${hasVenice ? 'yes' : 'no'}, attestation: ${hasAttestation ? 'yes' : 'no'}, clerk: ${hasClerk ? 'yes' : 'no'}`);
  }
}

const missing = config.accounts.filter(acc => {
  const tokenDir = join(acc.profile, '.venice-tokens');
  const hasVenice = existsSync(join(tokenDir, 'venice-token.txt'));
  const hasAttestation = existsSync(join(tokenDir, 'attestation-token.txt'));
  const expiry = parseInt(readFileSync(join(tokenDir, 'attestation-expiry.txt'), 'utf8'), 10) || 0;
  return !hasVenice || !hasAttestation || now >= expiry;
});

if (missing.length > 0) {
  console.log('\nTo authenticate:');
  for (const acc of missing) {
    console.log(`  npm run login -- ${acc.id}`);
  }
  process.exitCode = 1;
}