import { loadConfig } from './config.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const API_BASE = 'https://outerface.venice.ai';
const CLIENT_VERSION = '2025.43.0';

export class VeniceAccount {
  constructor(config) {
    this.config = config;
    this.queue = Promise.resolve();
    this.veniceToken = null;
    this.attestationToken = null;
    this.attestationExpiry = 0;
    this.clerkToken = null;
    this.loadTokens();
  }

  loadTokens() {
    const tokenDir = join(this.config.profile, '.venice-tokens');
    try {
      if (existsSync(join(tokenDir, 'venice-token.txt'))) {
        this.veniceToken = readFileSync(join(tokenDir, 'venice-token.txt'), 'utf8').trim();
      }
      if (existsSync(join(tokenDir, 'attestation-token.txt'))) {
        this.attestationToken = readFileSync(join(tokenDir, 'attestation-token.txt'), 'utf8').trim();
      }
      if (existsSync(join(tokenDir, 'attestation-expiry.txt'))) {
        this.attestationExpiry = parseInt(readFileSync(join(tokenDir, 'attestation-expiry.txt'), 'utf8').trim(), 10);
      }
      if (existsSync(join(tokenDir, 'clerk-token.txt'))) {
        this.clerkToken = readFileSync(join(tokenDir, 'clerk-token.txt'), 'utf8').trim();
      }
    } catch {
      // Ignore missing tokens
    }
  }

  run(task) {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  async getTokens() {
    if (this.veniceToken && this.attestationToken && Date.now() < this.attestationExpiry - 60000) {
      return { veniceToken: this.veniceToken, attestationToken: this.attestationToken };
    }
    if (this.clerkToken) {
      return await this.refreshTokens(this.clerkToken);
    }
    throw new Error(`Venice account "${this.config.id}" not authenticated. Run: npm run login -- ${this.config.id}`);
  }

  async refreshTokens(clerkToken) {
    this.clerkToken = clerkToken;

    // Get Venice token
    const sessionRes = await fetch(`${API_BASE}/api/user/session`, {
      headers: this.baseHeaders(clerkToken),
    });
    if (!sessionRes.ok) throw new Error(`Failed to get Venice token: ${sessionRes.status}`);
    const { token: veniceToken } = await sessionRes.json();
    this.veniceToken = veniceToken;

    // Mint attestation
    const attRes = await fetch(`${API_BASE}/api/app/user/client_attestation/mint`, {
      method: 'POST',
      headers: { ...this.baseHeaders(clerkToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 1, env: { nativeIntegrityOk: true, reactStateHash: '', sentryVersion: '', unexpectedGlobalsCount: 0, webdriver: false } }),
    });
    if (!attRes.ok) throw new Error(`Failed to mint attestation: ${attRes.status}`);
    const { token: attestationToken, expiresAt } = await attRes.json();
    this.attestationToken = attestationToken;
    this.attestationExpiry = expiresAt * 1000;

    // Save tokens
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const tokenDir = join(this.config.profile, '.venice-tokens');
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, 'clerk-token.txt'), clerkToken);
    writeFileSync(join(tokenDir, 'venice-token.txt'), veniceToken);
    writeFileSync(join(tokenDir, 'attestation-token.txt'), attestationToken);
    writeFileSync(join(tokenDir, 'attestation-expiry.txt'), String(expiresAt * 1000));

    return { veniceToken, attestationToken };
  }

  baseHeaders(token) {
    return {
      'Authorization': `Bearer ${token}`,
      'x-venice-middleface-version': CLIENT_VERSION,
      'x-venice-request-timestamp-ms': String(Date.now()),
      'X-Venice-Version': '1',
    };
  }

  async chat(messages, tools = [], options = {}) {
    return this.run(async () => {
      const { veniceToken, attestationToken } = await this.getTokens();

      const body = {
        messages,
        modelId: options.modelId || 'default',
        reasoningMode: options.reasoningMode || 'adaptive',
        systemPrompt: { instructions: options.systemPrompt || '' },
        tools: tools.map(t => ({ name: t.function.name, description: t.function.description, inputSchema: t.function.parameters })),
        conversationType: 'text',
        enableStructuredSystemPrompt: true,
        includeVeniceSystemPrompt: true,
      };

      const res = await fetch(`${API_BASE}/api/inference/chat/agents/ad-hoc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${veniceToken}`,
          'x-venice-client-attestation': attestationToken,
          'x-venice-middleface-version': CLIENT_VERSION,
          'x-venice-request-timestamp-ms': String(Date.now()),
          'X-Venice-Version': '1',
          'Accept': 'text/event-stream',
        },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const err = await res.text();
        if (res.status === 401) {
          // Try refreshing once
          if (this.clerkToken) {
            this.veniceToken = null;
            this.attestationToken = null;
            return this.chat(messages, tools, options);
          }
        }
        throw new Error(`Venice API error ${res.status}: ${err}`);
      }

      return res.body;
    });
  }

  stop() {}
}

export async function getClerkTokenFromProfile(profileDir) {
  const tokenDir = join(profileDir, '.venice-tokens');
  try {
    if (existsSync(join(tokenDir, 'clerk-token.txt'))) {
      return readFileSync(join(tokenDir, 'clerk-token.txt'), 'utf8').trim();
    }
  } catch {}
  return null;
}