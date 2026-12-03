import type { AgentProvider } from "./provider.ts";
import type { ProviderCapabilities, ProviderHealth } from "./types.ts";

export interface ProviderSummary {
  id: string;
  display_name: string;
  capabilities: ProviderCapabilities;
  health: ProviderHealth;
}

const HEALTH_TIMEOUT_MS = 10_000;

async function checkHealth(provider: AgentProvider): Promise<ProviderHealth> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<ProviderHealth>((resolve) => {
      timer = setTimeout(() => resolve({
        healthy: false,
        message: "Provider health check timed out.",
      }), HEALTH_TIMEOUT_MS);
    });
    return await Promise.race([provider.healthCheck(), timeout]);
  } catch (error) {
    return {
      healthy: false,
      message: error instanceof Error ? error.message : "Provider health check failed.",
    };
  } finally {
    clearTimeout(timer);
  }
}

export class ProviderRegistry {
  readonly defaultProviderId: string;
  readonly #providers = new Map<string, AgentProvider>();
  #disposal?: Promise<void>;

  constructor(defaultProviderId = process.env.DEFAULT_AGENT_PROVIDER?.trim() || "codex") {
    this.defaultProviderId = defaultProviderId;
  }

  register(provider: AgentProvider): this {
    this.#ensureOpen();
    if (!provider.id.trim() || provider.id !== provider.id.trim()) {
      throw new Error("Provider ID must be nonempty and unpadded.");
    }
    if (this.#providers.has(provider.id)) {
      throw new Error(`Provider "${provider.id}" is already registered.`);
    }
    this.#providers.set(provider.id, provider);
    return this;
  }

  get(id = this.defaultProviderId): AgentProvider {
    this.#ensureOpen();
    const provider = this.#providers.get(id);
    if (!provider) {
      const available = [...this.#providers.keys()].join(", ") || "(none)";
      throw new Error(`Unknown provider "${id}". Registered providers: ${available}.`);
    }
    return provider;
  }

  async list(id?: string): Promise<ProviderSummary[]> {
    this.#ensureOpen();
    const providers = id === undefined ? [...this.#providers.values()] : [this.get(id)];
    return await Promise.all(providers.map(async (provider) => ({
      id: provider.id,
      display_name: provider.displayName,
      capabilities: {
        ...provider.capabilities,
        supportedSandboxes: [...provider.capabilities.supportedSandboxes],
      },
      health: await checkHealth(provider),
    })));
  }

  dispose(): Promise<void> {
    return this.#disposal ??= Promise.resolve().then(() => this.#dispose());
  }

  async #dispose(): Promise<void> {
    const providers = [...this.#providers.values()];
    const results = await Promise.allSettled(providers.map(async (provider) => provider.dispose()));
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        console.error(`[registry] Could not dispose provider "${providers[index]?.id}".`);
      }
    }
  }

  #ensureOpen(): void {
    if (this.#disposal) throw new Error("Provider registry is closed.");
  }
}
