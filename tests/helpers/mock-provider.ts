import type { AgentProvider } from "../../src/core/provider.ts";
import type {
  ModelListResult, ProviderCapabilities, ProviderHealth, ThreadActionResult, TurnRequest, TurnResult, UnifiedEvent,
} from "../../src/core/types.ts";

export class MockProvider implements AgentProvider {
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities = {
    supportsPersistentSession: true,
    supportsReasoningEffort: true,
    supportsInterrupt: true,
    supportsQuota: false,
    supportedSandboxes: ["read-only", "workspace-write"],
  };
  readonly calls: TurnRequest[] = [];
  readonly interrupts: Array<{ threadId: string; turnId?: string }> = [];
  disposed = 0;
  healthChecks = 0;
  healthError?: Error;

  constructor(
    readonly id: string,
    readonly run?: (req: TurnRequest, emit?: (event: UnifiedEvent) => void) => Promise<TurnResult>,
  ) {
    this.displayName = `Mock ${id}`;
  }

  async healthCheck(): Promise<ProviderHealth> {
    this.healthChecks++;
    if (this.healthError) throw this.healthError;
    return { healthy: true };
  }

  async listModels(): Promise<ModelListResult> {
    return { provider: this.id, source: "live", models: [] };
  }

  async executeTurn(req: TurnRequest, emit?: (event: UnifiedEvent) => void): Promise<TurnResult> {
    this.calls.push(req);
    return this.run ? await this.run(req, emit) : turnResult(this.id, req);
  }

  async interrupt(threadId: string, turnId?: string): Promise<void> {
    this.interrupts.push({ threadId, turnId });
  }

  async manageThreads(action: ThreadActionResult["action"], threadId?: string): Promise<ThreadActionResult> {
    return { provider: this.id, action, thread_id: threadId };
  }

  async dispose(): Promise<void> {
    this.disposed++;
  }
}

export function turnResult(provider: string, req: TurnRequest): TurnResult {
  return {
    provider,
    thread_id: req.thread_id ?? "thread-1",
    turn_id: "turn-1",
    status: "completed",
    model: req.model ?? "mock-model",
    text: "Mock reply.",
    elapsed_ms: 1,
  };
}
