/** A subprocess fixture speaking the official app-server's headerless JSONL dialect. */
import { createInterface } from "node:readline";

interface ActiveTurn {
  id: string;
  threadId: string;
  prompt: string;
  timer?: ReturnType<typeof setTimeout>;
  heartbeat?: ReturnType<typeof setInterval>;
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Set<string>();
const turns = new Map<string, ActiveTurn>();
const received: { method: string; params?: Record<string, unknown> }[] = [];
const callbacks: { id: unknown; code: unknown }[] = [];
let initialized = false;
let nextThread = 1;
let nextTurn = 1;

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function write(frame: object): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function result(id: unknown, value: unknown = {}): void { write({ id, result: value }); }

function error(id: unknown, message: string): void { write({ id, error: { code: -32602, message } }); }

function note(method: string, params: Record<string, unknown>): void { write({ method, params }); }

function turnPayload(turn: ActiveTurn, status: string, items: object[] = [], error?: object) {
  return { id: turn.id, status, items, error: error ?? null };
}

function turnItem(turn: ActiveTurn, method: "item/started" | "item/completed", item: object): void {
  note(method, { threadId: turn.threadId, turnId: turn.id, item });
}

function stop(turn: ActiveTurn, status = "completed", item?: object, failure?: object): void {
  clearTimeout(turn.timer);
  clearInterval(turn.heartbeat);
  turns.delete(turn.threadId);
  note("turn/completed", {
    threadId: turn.threadId,
    turn: turnPayload(turn, status, item ? [item] : [], failure),
  });
}

function finish(turn: ActiveTurn): void {
  const item = { id: "output", type: "agentMessage", phase: "final_answer", text: `Answer: ${turn.prompt} 中文` };
  turnItem(turn, "item/completed", item);
  note("thread/tokenUsage/updated", {
    threadId: turn.threadId,
    turnId: turn.id,
    tokenUsage: { total: { inputTokens: 7, cachedInputTokens: 3, outputTokens: 5, reasoningOutputTokens: 1, totalTokens: 12 } },
  });
  stop(turn, "completed", item);
}

function launch(turn: ActiveTurn, id: unknown): void {
  note("turn/started", { threadId: turn.threadId, turn: turnPayload(turn, "inProgress") });
  result(id, { turn: turnPayload(turn, "inProgress") });
  turnItem(turn, "item/started", { type: "commandExecution", id: "exec" });
  if (turn.prompt === "silent" || turn.prompt === "delayed-start" || turn.prompt === "ignore-interrupt") return;
  if (turn.prompt === "pulse" || turn.prompt === "hard") {
    turn.heartbeat = setInterval(() => note("item/reasoning/summaryTextDelta", {
      threadId: turn.threadId, turnId: turn.id, itemId: "reasoning", delta: ".",
    }), 25);
    if (turn.prompt === "pulse") turn.timer = setTimeout(() => finish(turn), 275);
    return;
  }
  if (turn.prompt === "callback") {
    write({ id: "server-approval", method: "item/commandExecution/requestApproval", params: { threadId: turn.threadId } });
    return;
  }
  if (turn.prompt === "failure") {
    stop(turn, "failed", undefined, { message: "fixture turn failure" });
    return;
  }
  turn.timer = setTimeout(() => finish(turn), turn.prompt.startsWith("slow") ? 145 : 15);
}

function startTurn(id: unknown, params: Record<string, unknown>): void {
  const threadId = params.threadId;
  const input = Array.isArray(params.input) ? object(params.input[0]) : undefined;
  if (typeof threadId !== "string" || !sessions.has(threadId) || typeof input?.text !== "string") {
    error(id, "malformed turn/start");
    return;
  }
  if (turns.has(threadId)) { error(id, "a turn is already active"); return; }
  const turn = { id: `turn-${nextTurn++}`, prompt: input.text, threadId };
  turns.set(threadId, turn);
  if (turn.prompt === "delayed-start") {
    const active: ActiveTurn = turn;
    active.timer = setTimeout(() => launch(active, id), 120);
    return;
  }
  if (turn.prompt === "before-response") {
    const event = {
      method: "item/agentMessage/delta",
      params: { threadId, turnId: turn.id, itemId: "output", delta: "拼接中文" },
    };
    const chunk = Buffer.from(`${JSON.stringify(event)}\n`);
    const split = chunk.indexOf("拼") + 1;
    process.stdout.write(chunk.subarray(0, split));
    setTimeout(() => {
      process.stdout.write(chunk.subarray(split));
      for (let i = 0; i < 80; ++i) {
        note("item/reasoning/summaryTextDelta", { threadId, turnId: turn.id, delta: "." });
      }
      stop(turn);
      result(id, { turn: turnPayload(turn, "inProgress") });
    }, 15);
    return;
  }
  launch(turn, id);
}

reader.on("line", (line) => {
  const message = object(JSON.parse(line));
  if (!message) return;
  const { method, id } = message;
  const params = object(message.params) ?? {};
  if (method === undefined) {
    callbacks.push({ id, code: object(message.error)?.code });
    if (id === "server-approval") {
      for (const turn of turns.values()) if (turn.prompt === "callback") finish(turn);
    }
    return;
  }
  if (typeof method !== "string") return;
  received.push({ method, params });
  switch (method) {
    case "initialize":
      if (message.jsonrpc !== undefined || object(params.clientInfo)?.name !== "agy_leader") {
        error(id, "malformed initialize");
      } else {
        result(id, { userAgent: "mock-codex/1.0", platformFamily: "unix" });
      }
      break;
    case "initialized":
      initialized = true;
      break;
    case "account/read":
      if (!initialized || params.refreshToken !== false) { error(id, "expected initialized"); break; }
      result(id, { account: { type: "chatgpt", email: "private@mock.invalid" }, userId: "private", requiresOpenaiAuth: true });
      break;
    case "model/list":
      result(id, params.cursor ? {
        data: [{ model: "mock-alt", displayName: "Alternate", supportedReasoningEfforts: [], defaultReasoningEffort: "low" }],
        nextCursor: null,
      } : {
        data: [{
          model: "mock-default", displayName: "Default",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
          defaultReasoningEffort: "medium", isDefault: true,
        }],
        nextCursor: "other-models",
      });
      break;
    case "thread/start":
    case "thread/resume": {
      const threadId = typeof params.threadId === "string" ? params.threadId : `thread-${nextThread++}`;
      sessions.add(threadId);
      result(id, { thread: { id: threadId, status: { type: turns.has(threadId) ? "active" : "idle" } },
        model: params.model ?? "mock-default", reasoningEffort: "medium" });
      break;
    }
    case "thread/list":
      result(id, { data: [...sessions].map((id) => ({ id, cwd: process.cwd(), preview: "Example" })), nextCursor: null });
      break;
    case "thread/unsubscribe":
      result(id, { status: sessions.has(String(params.threadId)) ? "unsubscribed" : "notSubscribed" });
      break;
    case "turn/start":
      startTurn(id, params);
      break;
    case "turn/interrupt": {
      const turn = turns.get(String(params.threadId));
      if (!turn || turn.id !== params.turnId) { error(id, "turn not active"); break; }
      result(id);
      if (turn.prompt !== "ignore-interrupt") stop(turn, "interrupted");
      break;
    }
    case "test/stats":
      result(id, { pid: process.pid, argv: process.argv.slice(2), received, callbacks });
      break;
    case "test/env":
      result(id, { openai: "OPENAI_API_KEY" in process.env, codex: "CODEX_API_KEY" in process.env });
      break;
    case "test/gate":
      break;
    case "test/auth-changed":
      note("account/updated", { authMode: params.authMode, planType: null, reason: null });
      result(id);
      break;
    case "test/stop-reading":
      reader.pause();
      result(id);
      setTimeout(() => process.exit(24), 100);
      break;
    case "test/delay":
      setTimeout(() => result(id, params.value), Number(params.ms));
      break;
    case "test/exit":
      process.exit(23);
    default:
      error(id, "unsupported");
  }
});
