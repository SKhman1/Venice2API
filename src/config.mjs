import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProvider, resolveMode } from './providers/index.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * accounts.json (or accounts.local.json, which wins and is git-ignored):
 * {
 *   "port": 8787, "token": "local",
 *   "accounts": [ { "id": "main", "provider": "venice", "browser": "extension" } ],
 *   "models":   [ { "id": "venice-agent", "account": "main", "mode": "agent" } ]
 * }
 */
export function loadConfig() {
  const local = path.join(ROOT, 'accounts.local.json');
  const file = process.env.HARNESSPORT_CONFIG ?? (existsSync(local) ? local : path.join(ROOT, 'accounts.json'));
  const raw = JSON.parse(readFileSync(file, 'utf8'));

  const accounts = new Map();
  for (const account of raw.accounts ?? []) {
    if (!account.id) throw new Error(`${file}: every account needs an "id".`);
    const provider = getProvider(account.provider ?? 'venice');
    accounts.set(account.id, { browser: 'extension', ...account, provider: provider.id });
  }

  const models = new Map();
  const modelList = raw.models ?? [...accounts.values()].map((a) => ({ id: a.id, account: a.id }));
  for (const model of modelList) {
    // "account": "x" for one account, or "accounts": ["x", "y"] for a failover pool.
    const ids = model.accounts ?? [model.account];
    if (!ids.length || ids.some((id) => !accounts.has(id))) {
      throw new Error(`${file}: model "${model.id}" points at unknown account(s): ${ids.filter((id) => !accounts.has(id)).join(', ') || '(none)'}.`);
    }
    const providers = new Set(ids.map((id) => accounts.get(id).provider));
    if (providers.size > 1) throw new Error(`${file}: pool model "${model.id}" mixes providers (${[...providers].join(', ')}).`);
    const provider = getProvider([...providers][0]);
    for (const id of ids) resolveMode(provider, accounts.get(id), model.mode); // validate early
    models.set(model.id, { ...model, mode: model.mode ?? provider.defaultMode });
  }

  return {
    file,
    port: Number(process.env.HARNESSPORT_PORT ?? raw.port ?? 8787),
    token: process.env.HARNESSPORT_TOKEN ?? process.env.VENICE_WEB_TOKEN ?? raw.token ?? 'local',
    maxPromptChars: raw.maxPromptChars ?? 400000,
    toolDescriptionLimit: raw.toolDescriptionLimit ?? 1500,
    localShortcuts: { title: true, summary: true, ...(raw.localShortcuts ?? {}) },
    logDir: path.resolve(ROOT, raw.logDir ?? 'logs'),
    accounts,
    models,
  };
}
