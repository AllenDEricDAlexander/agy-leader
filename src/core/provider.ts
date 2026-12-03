import type { ModelListResult, ProviderCapabilities, ProviderHealth, ThreadActionResult, TurnRequest, TurnResult, UnifiedEvent } from "./types.ts";

/** The only backend contract consumed by the scheduler and MCP transport. */
export interface AgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  healthCheck(): Promise<ProviderHealth>;
  listModels(): Promise<ModelListResult>;
  executeTurn(req: TurnRequest, onEvent?: (ev: UnifiedEvent) => void): Promise<TurnResult>;
  interrupt(threadId: string, turnId?: string): Promise<void>;
  manageThreads(action: "list" | "close" | "reset", threadId?: string): Promise<ThreadActionResult>;
  dispose(): Promise<void>;
}
