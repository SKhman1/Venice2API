import { venice } from './venice.mjs';
import { chatgpt, gemini, grok } from './web.mjs';

const PROVIDERS = { venice, chatgpt, gemini, grok };

export function getProvider(id) {
  const provider = PROVIDERS[id ?? 'venice'];
  if (!provider) throw new Error(`Unknown provider "${id}". Known: ${Object.keys(PROVIDERS).join(', ')}.`);
  return provider;
}

/** Resolve the mode for a model target, applying per-account selector overrides. */
export function resolveMode(provider, account, modeId) {
  const id = modeId ?? provider.defaultMode;
  const base = provider.modes[id];
  if (!base) {
    throw new Error(`Provider ${provider.id} has no mode "${id}". Known: ${Object.keys(provider.modes).join(', ')}.`);
  }
  return { id, ...base, ...(account.selectors ?? {}), ...(account.modes?.[id] ?? {}) };
}

export const providerIds = Object.keys(PROVIDERS);
