import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function loadConfig() {
  const path = process.env.VENICE_WEB_CONFIG
    ? resolve(process.env.VENICE_WEB_CONFIG)
    : resolve(ROOT, 'accounts.json');

  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(
      `Cannot read ${path}: ${err.message}. Copy accounts.example.json to accounts.json and edit it.`,
    );
  }

  const accounts = (raw.accounts ?? []).map((account) => {
    if (!account.id) throw new Error('Every account needs an id.');
    const profile = isAbsolute(account.profile)
      ? account.profile
      : resolve(ROOT, account.profile ?? `./profiles/${account.id}`);
    return {
      id: account.id,
      label: account.label ?? account.id,
      profile,
      headless: account.headless ?? false,
    };
  });

  if (accounts.length === 0) throw new Error('accounts.json has no accounts.');

  const ids = new Set();
  for (const account of accounts) {
    if (ids.has(account.id)) throw new Error(`Duplicate account id: ${account.id}`);
    ids.add(account.id);
  }

  return {
    path,
    port: Number(process.env.VENICE_WEB_PORT ?? raw.port ?? 8787),
    token: process.env.VENICE_WEB_TOKEN ?? raw.token ?? 'local',
    accounts,
  };
}

export function findAccount(config, id) {
  const account = config.accounts.find((item) => item.id === id);
  if (!account) {
    throw new Error(
      `Unknown account "${id}". Known: ${config.accounts.map((item) => item.id).join(', ')}`,
    );
  }
  return account;
}
