import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/app-with-deps";
import type { TraceQuery, TraceSnapshot } from "../../src/core/trace-types.ts";

export type Connection = "connecting" | "live" | "stale" | "unavailable";
type ToolArguments = Record<string, unknown>;

interface MonitorOptions {
  name: string;
  limit: number;
  overviewIncludesArchived?: boolean;
  initialQuery?: TraceQuery;
  onReady?: () => void;
  onSnapshot: (visible: TraceSnapshot, all: TraceSnapshot) => void;
  onConnection: (connection: Connection) => void;
}

function traceSnapshot(content: unknown): TraceSnapshot {
  if (content && typeof content === "object") {
    const value = content as Partial<TraceSnapshot>;
    if (Array.isArray(value.active_traces) && Array.isArray(value.projects) && Array.isArray(value.sessions) && value.summary && value.pagination) {
      return value as TraceSnapshot;
    }
  }
  throw new Error("Missing trace snapshot");
}

function applyTheme(context: McpUiHostContext | undefined): void {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

export function createMonitor(options: MonitorOptions) {
  const app = new App({ name: options.name, version: "0.3.0" });
  let state: Connection = "connecting";
  let query: TraceQuery = options.initialQuery ?? {};
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;
  let ready = false;
  let stopped = false;

  function connection(next: Connection): void {
    if (state === next) return;
    state = next;
    options.onConnection(next);
  }

  function pause(): void {
    clearTimeout(timer);
    inFlight?.abort();
  }

  function dispose(): void {
    stopped = true;
    pause();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", dispose);
  }

  async function call(name: string, args: ToolArguments = {}, signal?: AbortSignal): Promise<unknown> {
    if (!ready || stopped) throw new Error("MCP App disconnected");
    const result = await app.callServerTool({ name, arguments: args }, { timeout: name === "agent_app_health" ? 15_000 : 8_000, signal });
    if (result.isError) {
      const error = result.structuredContent?.error;
      const message = result.content.find((item) => item.type === "text")?.text;
      throw new Error(typeof error === "string" ? error : message ?? "MCP tool failed");
    }
    return result.structuredContent;
  }

  async function refresh(): Promise<void> {
    clearTimeout(timer);
    if (!ready || stopped || document.hidden || inFlight) return;
    const current = revision;
    const aborter = new AbortController();
    inFlight = aborter;
    let active = false;
    try {
      const overviewScope = options.overviewIncludesArchived ? "all" : "active";
      const scope = query.archived ?? "active";
      const filtered = Boolean(query.project_path || query.provider || query.status || query.offset || scope !== overviewScope);
      const limit = options.limit;
      const all = call("agent_app_traces", { archived: overviewScope, limit: filtered ? 1 : limit }, aborter.signal).then(traceSnapshot);
      const visible = filtered ? call("agent_app_traces", { ...query, limit }, aborter.signal).then(traceSnapshot) : all;
      const [full, result] = await Promise.all([all, visible]);
      if (stopped || aborter.signal.aborted || current !== revision) return;
      active = full.summary.active_count > 0;
      connection("live");
      options.onSnapshot(result, full);
    } catch {
      if (!stopped && !aborter.signal.aborted && current === revision) connection("stale");
      // Cancel an outstanding sibling request if either half of a filtered poll failed.
      aborter.abort();
    } finally {
      inFlight = undefined;
      if (!stopped && !document.hidden) {
        timer = setTimeout(() => void refresh(), current !== revision ? 0 : active ? 1_600 : 4_500);
      }
    }
  }

  function invalidate(): void {
    ++revision;
    inFlight?.abort();
    void refresh();
  }

  function onVisibility(): void {
    if (document.hidden) pause();
    else invalidate();
  }

  app.onhostcontextchanged = () => applyTheme(app.getHostContext());
  app.onteardown = () => {
    dispose();
    return {};
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", dispose, { once: true });

  void (async () => {
    if (window.parent === window) {
      connection("unavailable");
      return;
    }
    try {
      await app.connect(undefined, { timeout: 8_000 });
      if (stopped) return;
      ready = true;
      applyTheme(app.getHostContext());
      options.onReady?.();
      await refresh();
    } catch {
      if (!stopped) connection("unavailable");
    }
  })();

  return {
    call,
    refresh: invalidate,
    setQuery(next: TraceQuery) {
      query = next;
      invalidate();
    },
  };
}
