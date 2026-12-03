/** Deterministic subprocess fixture for the official Claude Code stream-json shapes. */
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const path = process.env.BRIDGE_TEST_CLAUDE_LOG;
function log(type: string, data: object): void {
  if (path) appendFileSync(path, `${JSON.stringify({ type, pid: process.pid, ...data })}\n`);
}
function value(flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
}
function settings(): Record<string, unknown> {
  try {
    const explicit = value("--settings");
    if (explicit) return JSON.parse(explicit.startsWith("{") ? explicit : readFileSync(explicit, "utf8"));
    if (args.includes("--restricted")) return {};
    return JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR ??
      join(process.env.HOME ?? process.env.USERPROFILE ?? homedir(), ".claude"), "settings.json"), "utf8"));
  } catch { return {}; }
}
const config = settings();
const env: NodeJS.ProcessEnv = {};
if (config.env && typeof config.env === "object" && !Array.isArray(config.env)) {
  for (const [key, value] of Object.entries(config.env)) if (typeof value === "string" && value.trim()) env[key] = value;
}
for (const [key, value] of Object.entries(process.env)) if (value?.trim()) env[key] = value;
function authMethod(): string {
  if ([env.CLAUDE_CODE_USE_BEDROCK, env.CLAUDE_CODE_USE_VERTEX, env.CLAUDE_CODE_USE_FOUNDRY].some((flag) => flag === "1" || flag === "true")) return "third_party";
  if (env.ANTHROPIC_AUTH_TOKEN) return "oauth_token";
  if (env.ANTHROPIC_API_KEY) return "api_key";
  if (typeof config.apiKeyHelper === "string" && config.apiKeyHelper.trim()) return "api_key_helper";
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return "oauth_token";
  return env.BRIDGE_TEST_CLAUDE_LOGGED_OUT === "yes" ? "none" : "claude.ai";
}
if (args[0] === "--version") {
  console.log(`${process.env.BRIDGE_TEST_CLAUDE_VERSION ?? "2.1.330"} (Claude Code)`);
  process.exit(0);
}
const authIndex = args.indexOf("auth");
if (authIndex >= 0 && args[authIndex + 1] === "status" && args[authIndex + 2] === "--json") {
  // Real Claude requires root flags before the subcommand, even though --help accepts more.
  if (args.length !== authIndex + 3) process.exit(1);
  if (env.BRIDGE_TEST_CLAUDE_AUTH_INVALID === "yes") {
    console.log("private malformed authentication details");
    process.exit(1);
  }
  const method = env.BRIDGE_TEST_CLAUDE_AUTH_METHOD ?? authMethod();
  const loggedIn = method !== "none";
  console.log(JSON.stringify({ loggedIn, authMethod: method, email: "private@example.invalid" }));
  process.exit(env.BRIDGE_TEST_CLAUDE_AUTH_EXIT_ONE === "yes" ? 1 : loggedIn ? 0 : 1);
}

const prompt = await new Response(Bun.stdin.stream()).text();
const thread = value("--resume") ?? value("--session-id");
const observedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(?:ANTHROPIC_|CLAUDE_CODE_|AWS_|CLOUD_ML_REGION$|PATH$|NODE_OPTIONS$|LD_PRELOAD$|DYLD_)/.test(key)));
const settingsPath = value("--settings");
log("start", { prompt, thread, args, cwd: process.cwd(), env: observedEnv,
  settings_fields: Object.keys(config), helper_present: typeof config.apiKeyHelper === "string",
  settings_mode: settingsPath && !settingsPath.startsWith("{") ? statSync(settingsPath).mode & 0o777 : undefined });
function event(record: object): void {
  process.stdout.write(`${JSON.stringify({ session_id: thread, parent_tool_use_id: null, ...record })}\n`);
}
function apiFailure(code: string, includeAssistant = true): void {
  const details = env.BRIDGE_TEST_CLAUDE_PRIVATE_DETAILS ?? "private result details";
  if (includeAssistant) event({ type: "assistant", is_api_error_message: true, error: code,
    model: details, effort: details, message: { model: details, content: [{ type: "text", text: details }] } });
  event({ type: "result", subtype: "success", is_error: true, terminal_reason: "api_error",
    api_error_status: code === "authentication_failed" || code === "unknown-then-401" ? 401 : 500,
    model: details, effort: details, result: details });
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

if (authMethod() === "none" || prompt.startsWith("api failure ") || prompt === "api result only") {
  apiFailure(prompt.startsWith("api failure ") ? prompt.slice("api failure ".length) : "authentication_failed", prompt !== "api result only");
  process.exit(1);
}

if (prompt === "silent-before-init") {
  await Bun.sleep(20_000);
  process.exit(0);
}

const configuredModel = env.BRIDGE_TEST_CLAUDE_CONFIG_MODELS === "yes" ? value("--model") ?? env.ANTHROPIC_MODEL ?? config.model : undefined;
const configuredEffort = env.CLAUDE_CODE_EFFORT_LEVEL ?? value("--effort") ?? config.effortLevel;
event({ type: "system", subtype: "init", model: configuredModel ?? "claude-fixture-model", effort: configuredEffort, cwd: process.cwd() });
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
event({ type: "assistant", message: { model: configuredModel ?? "claude-fixture-serving-model", content: [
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
