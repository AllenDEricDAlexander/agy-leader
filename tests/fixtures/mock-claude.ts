/** Deterministic subprocess fixture for the official Claude Code stream-json shapes. */
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const path = process.env.BRIDGE_TEST_CLAUDE_LOG;
function log(type: string, data: object): void {
  if (path) appendFileSync(path, `${JSON.stringify({ type, pid: process.pid, ...data })}\n`);
}
function value(flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}
if (args[0] === "--version") {
  console.log(`${process.env.BRIDGE_TEST_CLAUDE_VERSION ?? "2.1.330"} (Claude Code)`);
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status" && args[2] === "--json") {
  const loggedIn = process.env.BRIDGE_TEST_CLAUDE_LOGGED_OUT !== "yes";
  console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? "claude.ai" : "none", email: "private@example.invalid" }));
  process.exit(loggedIn ? 0 : 1);
}

const prompt = await new Response(Bun.stdin.stream()).text();
const thread = value("--resume") ?? value("--session-id");
log("start", { prompt, thread, args, cwd: process.cwd() });
function event(record: object): void {
  process.stdout.write(`${JSON.stringify({ session_id: thread, parent_tool_use_id: null, ...record })}\n`);
}
function finish(): void {
  event({ type: "result", subtype: "success", is_error: false, result: `回答 ${prompt}`, total_cost_usd: 0.21,
    usage: { input_tokens: 5 } });
  log("end", { prompt, thread });
}
process.on("SIGTERM", () => {
  log("sigterm", { prompt, thread });
  if (prompt !== "stubborn") process.exit(143);
});

if (prompt === "silent-before-init") {
  await Bun.sleep(20_000);
  process.exit(0);
}

event({ type: "system", subtype: "init", model: "claude-fixture-model", cwd: process.cwd() });
if (prompt === "silent" || prompt === "stubborn") {
  await Bun.sleep(20_000);
  process.exit(0);
}
if (prompt === "wrong id") {
  event({ type: "system", subtype: "init", session_id: "00000000-0000-0000-0000-000000000000" });
  process.exit(0);
}
if (prompt === "malformed") {
  process.stdout.write("{not valid json}\n");
  await Bun.sleep(20_000);
  process.exit(0);
}
if (prompt === "no result") process.exit(0);
if (prompt === "error result") {
  event({ type: "result", subtype: "error_during_execution", is_error: true, result: "private result details" });
  process.exit(1);
}
if (prompt === "heartbeat" || prompt === "hard limit") {
  const pulse = setInterval(() => event({ type: "stream_event", event: { delta: { type: "thinking_delta", thinking: "not retained" } } }), 30);
  if (prompt === "hard limit") {
    await Bun.sleep(20_000);
  } else {
    await Bun.sleep(320);
  }
  clearInterval(pulse);
}
if (prompt.startsWith("slow")) await Bun.sleep(120);
const tools = value("--permission-mode") === "plan" ? ["Read", "Grep"] : ["Read", "Edit", "Bash"];
event({ type: "assistant", message: { model: "claude-fixture-serving-model", content: [
  { type: "thinking", thinking: "not retained" },
  ...tools.map((name, index) => ({ type: "tool_use", name, id: `tool-${index}`, input: { secret: "not retained" } })),
  { type: "text", text: "intermediate" },
] } });
const partial = Buffer.from(`${JSON.stringify({ type: "stream_event", session_id: thread, event: { delta: { type: "text_delta", text: "增量" } } })}\n`);
const split = partial.indexOf("增") + 1;
process.stdout.write(partial.subarray(0, split));
await Bun.sleep(5);
process.stdout.write(partial.subarray(split));
finish();
