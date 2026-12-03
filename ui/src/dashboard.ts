import type { ProjectTrace, SessionTrace, TraceSnapshot, TraceStatus, TurnTrace } from "../../src/core/trace-types.ts";
import type { ModelConfig, TaskIntensity } from "../../src/core/model-config.ts";
import type { IconName } from "./components.ts";
import { byId, count, detailSection, duration, el, empty, feedback, fileList, icon, phaseName, providerName, providerPill, renderConnection, replaceKeepingDetails, replaceKeepingFocus, stageLine, statusPill, stepList, timeLabel, worktreePill } from "./components.ts";
import { createMonitor } from "./monitor.ts";

const metrics = byId("metrics");
const projects = byId("projects");
const sessions = byId("sessions");
const sessionPagination = byId("session-pagination");
const projectFilter = byId<HTMLSelectElement>("project-filter");
const providerFilter = byId<HTMLSelectElement>("provider-filter");
const statusFilter = byId<HTMLSelectElement>("status-filter");
const resetProject = byId<HTMLButtonElement>("reset-project");
const resetFilters = byId<HTMLButtonElement>("reset-filters");
const clearButton = byId<HTMLButtonElement>("clear-button");
const clearDialog = byId<HTMLDialogElement>("clear-dialog");
const healthButton = byId<HTMLButtonElement>("health-button");
const healthPanel = byId("health-result");
const healthContent = byId("health-content");
const modelConfigForm = byId<HTMLFormElement>("model-config-form");
const modelConfigStatus = byId("model-config-status");
const saveModelButton = byId<HTMLButtonElement>("model-config-save");
const resetModelButton = byId<HTMLButtonElement>("model-config-reset");
const retryModelButton = byId<HTMLButtonElement>("model-config-retry");
const modelInputs: Record<TaskIntensity, HTMLInputElement> = {
  high: byId<HTMLInputElement>("model-high"),
  medium: byId<HTMLInputElement>("model-medium"),
  low: byId<HTMLInputElement>("model-low"),
};
type ModelTiers = ModelConfig["tiers"];
interface ModelConfiguration extends ModelConfig { defaults: ModelTiers }
let modelConfigLoaded = false;
let modelConfigPending = false;
let modelConfigConnected = false;
let full: TraceSnapshot | undefined;
let current: TraceSnapshot | undefined;
let clearing = false;
let checkingHealth = false;
let offset = 0;
const pageSize = 100;

interface SessionPage {
  result?: TraceSnapshot;
  pending?: boolean;
  failed?: boolean;
}
const sessionPages = new Map<string, SessionPage>();

function modelConfigMessage(text: string, kind = "notice"): void {
  modelConfigStatus.textContent = text;
  modelConfigStatus.dataset.kind = kind;
}

function updateModelControls(): void {
  modelConfigForm.setAttribute("aria-busy", String(modelConfigPending));
  for (const input of Object.values(modelInputs)) {
    input.disabled = !modelConfigLoaded;
    input.readOnly = modelConfigPending;
  }
  saveModelButton.disabled = resetModelButton.disabled = !modelConfigLoaded || modelConfigPending || !modelConfigConnected;
  retryModelButton.disabled = modelConfigPending || !modelConfigConnected;
}

function validModelTiers(value: unknown): value is ModelTiers {
  if (!value || typeof value !== "object") return false;
  const tiers = value as Partial<ModelTiers>;
  return Object.keys(modelInputs).every((key) => {
    const model = tiers[key as keyof ModelTiers];
    return typeof model === "string" && model.trim().length > 0 && model.length <= 256;
  });
}

function applyModelConfiguration(value: unknown): void {
  const config = value as Partial<ModelConfiguration> | undefined;
  if (!config || !validModelTiers(config.tiers) || !validModelTiers(config.defaults)) throw new Error("Invalid model configuration");
  for (const tier of Object.keys(modelInputs) as (keyof ModelTiers)[]) {
    modelInputs[tier].value = config.tiers[tier];
    modelInputs[tier].placeholder = config.defaults[tier];
    modelInputs[tier].setCustomValidity("");
  }
  modelConfigLoaded = true;
  retryModelButton.hidden = true;
}

async function loadModelConfiguration(): Promise<void> {
  if (modelConfigPending || modelConfigLoaded || !modelConfigConnected) return;
  modelConfigPending = true;
  updateModelControls();
  modelConfigMessage("正在读取模型配置…");
  try {
    applyModelConfiguration(await monitor.call("agent_app_get_model_config"));
    modelConfigMessage("配置已加载，可输入自定义模型 ID。");
  } catch {
    retryModelButton.hidden = false;
    modelConfigMessage("读取失败，请重新读取后编辑。", "error");
  } finally {
    modelConfigPending = false;
    updateModelControls();
  }
}

async function saveModelConfiguration(reset = false): Promise<void> {
  if (modelConfigPending || !modelConfigLoaded || !modelConfigConnected) return;
  const tiers = {} as ModelTiers;
  for (const tier of Object.keys(modelInputs) as (keyof ModelTiers)[]) {
    const input = modelInputs[tier];
    tiers[tier] = input.value.trim();
    input.setCustomValidity(reset || tiers[tier] ? "" : "请输入模型 ID。");
  }
  if (!reset && !modelConfigForm.reportValidity()) return;
  const focused = document.activeElement;
  modelConfigPending = true;
  updateModelControls();
  modelConfigMessage(reset ? "正在恢复默认配置…" : "正在保存模型配置…");
  try {
    applyModelConfiguration(await monitor.call("agent_app_set_model_config", reset ? { reset: true } : { tiers }));
    modelConfigMessage(reset ? "已恢复默认，对后续调用生效。" : "配置已保存，对后续调用生效。", "success");
  } catch {
    modelConfigMessage(reset ? "恢复默认失败，请重试。" : "保存失败，请重试。", "error");
  } finally {
    modelConfigPending = false;
    updateModelControls();
    if (document.activeElement === document.body && focused instanceof HTMLElement) focused.focus();
  }
}

function metric(label: string, value: string | Node, symbol: IconName, hint: string, active = false): HTMLElement {
  const node = el("article", "metric");
  node.dataset.metric = symbol;
  node.dataset.active = String(active);
  const header = el("div", "metric-head");
  const glyph = el("span", "metric-icon");
  glyph.append(icon(symbol, 16));
  header.append(el("p", "metric-label", label), glyph);
  const body = typeof value === "string" ? el("div", "metric-number", value) : value;
  node.append(header, body, el("p", "metric-hint", hint));
  return node;
}

function showMetrics(summary?: TraceSnapshot["summary"]): void {
  const providerCounts = el("div", "provider-counts");
  const counts = Object.entries(summary?.provider_counts ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [provider, total] of counts) {
    const row = el("div", "provider-count");
    row.append(providerPill(provider), el("strong", "", count(total)));
    providerCounts.append(row);
  }
  const success = summary?.success_rate;
  const average = summary?.average_elapsed_ms;
  const active = (summary?.active_count ?? 0) > 0;
  const idleHint = summary ? "当前无运行中任务" : "等待链路数据";
  metrics.replaceChildren(
    metric("活跃链路", summary ? count(summary.active_count) : "—", "activity", active ? "正在执行的 Agent 任务" : idleHint, active),
    metric("纳管 Project", summary ? count(summary.project_count) : "—", "folder", "按工作目录归组"),
    metric("MCP Session", summary ? count(summary.session_count) : "—", "layers", "累计会话记录"),
    metric("Provider 调用", counts.length ? providerCounts : "—", "network", counts.length ? "累计调用次数" : "等待首次调用"),
    metric("成功率", success == null ? "—" : `${(success * 100).toFixed(1)}%`, "check", "已结束任务的完成比例"),
    metric("平均耗时", average == null ? "—" : duration(average), "clock", "单次调用平均时长"),
  );
  metrics.setAttribute("aria-busy", String(!summary));
}

function projectCard(project: ProjectTrace): HTMLButtonElement {
  const button = el("button", "project");
  button.type = "button";
  button.id = `project-${encodeURIComponent(project.project_path)}`;
  button.title = project.project_path;
  button.setAttribute("aria-pressed", String(project.project_path === projectFilter.value));
  const meta = el("div", "inline project-meta");
  meta.append(el("span", "project-stat", `${count(project.session_count)} Session`), el("span", "project-stat", `${count(project.active_count)} 活跃`));
  meta.append(el("span", "project-stat", `${count(project.changed_files.length)}${project.changed_files_truncated ? "+" : ""} 改动文件`));
  const recent = el("span", "project-recent");
  recent.append(icon("clock"), timeLabel(project.recent_activity_at));
  meta.append(recent);
  const providers = el("div", "inline project-providers");
  providers.append(...project.providers.map(providerPill));
  const path = el("div", "project-path", project.project_path);
  const name = el("div", "project-name");
  name.append(icon("folder", 16), el("span", "", project.project_name));
  button.append(name, path, meta, providers);
  button.addEventListener("click", () => {
    projectFilter.value = projectFilter.value === project.project_path ? "" : project.project_path;
    updateQuery();
  });
  return button;
}

function showProjects(values: ProjectTrace[]): void {
  resetProject.hidden = !projectFilter.value;
  byId("project-count").textContent = count(full?.summary.project_count ?? values.length);
  replaceKeepingFocus(projects, ...(values.length ? values.map(projectCard) : [empty("暂无项目", "发起 Agent 任务后，项目会按工作目录自动归组。", "folder")]));
}

function setOptions(select: HTMLSelectElement, first: string, values: [string, string][]): void {
  const selected = select.value;
  const options = [["", first] as [string, string], ...values];
  if (selected && !options.some(([id]) => id === selected)) options.push([selected, selected]);
  const same = options.length === select.options.length && options.every(([id, label], index) => {
    const option = select.options[index];
    return option?.value === id && option.text === label;
  });
  if (!same) select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
  select.value = selected;
  select.disabled = false;
}

function renderTurn(trace: TurnTrace, round?: number): HTMLElement {
  const turn = el("li", "turn");
  const header = el("header", "turn-head");
  const status = el("div", "inline");
  status.append(el("strong", "", round === undefined ? "Turn" : `第 ${count(round)} 轮`), statusPill(trace.status), el("span", "duration", duration(trace.elapsed_ms)));
  header.append(status, timeLabel(trace.started_at));
  turn.append(header, el("p", "trace-caption", [trace.tool, trace.model, trace.reasoning_effort, trace.phase && phaseName(trace.phase)].filter(Boolean).join(" · ")));
  const worktree = worktreePill(trace);
  if (worktree) turn.append(worktree);
  if (trace.prompt_preview) turn.append(el("p", "prompt", trace.prompt_preview));
  turn.append(stageLine(trace));
  if (trace.error) turn.append(el("p", "notice", trace.error));
  turn.append(stepList(trace.steps), fileList(trace.changed_files, {
    diff: trace.diff_stat,
    key: `diff:${trace.trace_id}`,
    filesTruncated: trace.changed_files_truncated,
    diffTruncated: trace.diff_stat_truncated,
  }));
  return turn;
}

function pagination(container: HTMLElement, page: TraceSnapshot["pagination"], change: (offset: number) => void, pending = false): void {
  const start = page.returned_turns ? page.offset + 1 : 0;
  const label = el("span", "", `Turn ${count(start)}–${count(page.offset + page.returned_turns)} / ${count(page.total_turns)}`);
  const previous = el("button", "button ghost", "上一页");
  const next = el("button", "button ghost", "下一页");
  previous.type = next.type = "button";
  previous.disabled = pending || page.offset === 0;
  next.disabled = pending || !page.has_more;
  previous.addEventListener("click", () => change(Math.max(0, page.offset - page.limit)));
  next.addEventListener("click", () => change(page.offset + (page.returned_turns || page.limit)));
  container.replaceChildren(label, previous, next);
}

async function loadSessionPage(session: SessionTrace, offset: number): Promise<void> {
  const key = session.session_key;
  const existing = sessionPages.get(key);
  if (existing?.pending) return;
  const request: SessionPage = { result: existing?.result, pending: true };
  sessionPages.set(key, request);
  if (current) showSessions(current);
  try {
    const data = await monitor.call("agent_app_traces", { session_key: key, offset, limit: pageSize }) as TraceSnapshot | undefined;
    if (!data?.pagination || !data.sessions.find((entry) => entry.session_key === key)) throw new Error("Missing session");
    if (sessionPages.get(key) === request) sessionPages.set(key, { result: data });
  } catch {
    if (sessionPages.get(key) === request) sessionPages.set(key, { result: request.result, failed: true });
  } finally {
    if (current) showSessions(current);
  }
}

function sessionBody(session: SessionTrace): HTMLElement {
  const body = el("div", "session-body");
  if (session.thread_id) {
    const identity = el("p", "identity muted", "Session ID");
    identity.append(el("code", "", session.thread_id));
    body.append(identity);
  }
  body.append(fileList(session.changed_files, { filesTruncated: session.changed_files_truncated }));
  const timeline = detailSection("Turn 时间线");
  const turns = el("ol", "turns");
  const page = sessionPages.get(session.session_key);
  const paged = page?.result?.sessions.find((entry) => entry.session_key === session.session_key);
  const latest = new Map(session.turns.map((trace) => [trace.trace_id, trace]));
  const ordered = (paged?.turns ?? session.turns).map((trace) => latest.get(trace.trace_id) ?? trace)
    .sort((a, b) => a.started_at - b.started_at);
  const numbersKnown = paged !== undefined || !session.turns_truncated;
  const hiddenNewer = page?.result?.pagination.offset ?? 0;
  const firstRound = Math.max(1, session.turn_count - hiddenNewer - ordered.length + 1);
  turns.append(...ordered.map((trace, i) => renderTurn(trace, numbersKnown ? firstRound + i : undefined)));
  if (page?.failed) timeline.append(el("p", "notice", "无法读取会话的其他轮次，请重试。"));
  if (page?.result) {
    const nav = el("nav", "pagination");
    nav.setAttribute("aria-label", "会话轮次分页");
    pagination(nav, page.result.pagination, (offset) => void loadSessionPage(session, offset), page.pending);
    timeline.append(nav);
  } else if (session.turns_truncated) {
    const nav = el("div", "pagination");
    nav.append(el("span", "", `当前显示 ${count(ordered.length)} / ${count(session.turn_count)} 轮`));
    const browse = el("button", "button ghost", page?.pending ? "加载中" : "浏览全部轮次");
    browse.type = "button";
    browse.disabled = Boolean(page?.pending);
    browse.addEventListener("click", () => void loadSessionPage(session, 0));
    nav.append(browse);
    timeline.append(nav);
  }
  timeline.append(turns);
  body.append(timeline);
  return body;
}

function sessionRow(session: SessionTrace, opened: ReadonlySet<string | undefined>): HTMLDetailsElement {
  const details = el("details", "session");
  const key = `session:${session.session_key}`;
  details.dataset.disclosure = key;
  details.dataset.status = session.status;
  const summary = el("summary");
  summary.id = `session-${encodeURIComponent(session.session_key)}`;
  const chevron = el("span", "chevron");
  chevron.setAttribute("aria-hidden", "true");
  chevron.append(icon("chevron"));
  const identity = el("div", "session-primary");
  identity.append(el("strong", "", session.project_name), timeLabel(session.recent_activity_at));
  identity.title = session.project_path;
  const model = el("div", "session-model");
  model.append(providerPill(session.provider));
  if (session.model) model.append(el("span", "muted", session.model));
  const worktree = worktreePill(session);
  if (worktree) model.append(worktree);
  const stats = el("div", "session-stat", `${count(session.turn_count)} 轮`);
  stats.append(el("span", "duration", duration(session.total_elapsed_ms)));
  summary.append(chevron, identity, model, statusPill(session.status), stats);
  details.append(summary);
  if (opened.has(key)) details.append(sessionBody(session));
  details.addEventListener("toggle", () => {
    if (details.open && details.childElementCount === 1) details.append(sessionBody(session));
    if (details.isConnected && !details.open) {
      const body = details.lastElementChild;
      if (body?.classList.contains("session-body")) body.remove();
      sessionPages.delete(session.session_key);
    }
  });
  return details;
}

function showSessions(result: TraceSnapshot): void {
  current = result;
  const matches = result.sessions;
  const measure = result.summary.session_count;
  byId("session-count").textContent = matches.length === measure ? count(measure) : `本页 ${count(matches.length)} / ${count(measure)}`;
  const opened = new Set(Array.from(sessions.querySelectorAll<HTMLDetailsElement>("details[open]"), (node) => node.dataset.disclosure));
  replaceKeepingDetails(sessions, ...(matches.length
    ? matches.map((session) => sessionRow(session, opened))
    : [resetFilters.hidden
      ? empty("暂无会话", "发起 Agent 任务后，可在这里查看每一轮调用。", "layers")
      : empty("暂无符合条件的 Session", "调整筛选条件，或重置筛选以查看全部会话。", "layers")]));
  sessionPagination.hidden = !result.pagination.has_more && result.pagination.offset === 0;
  pagination(sessionPagination, result.pagination, goToPage);
}

function goToPage(next: number): void {
  offset = next;
  resetFilters.hidden = !projectFilter.value && !providerFilter.value && !statusFilter.value;
  sessionPages.clear();
  sessions.setAttribute("aria-busy", "true");
  if (full) showProjects(full.projects);
  monitor.setQuery({
    project_path: projectFilter.value || undefined,
    provider: providerFilter.value || undefined,
    status: (statusFilter.value || undefined) as TraceStatus | undefined,
    offset,
  });
}

function updateQuery(): void { goToPage(0); }

async function clearHistory(): Promise<void> {
  if (clearing) return;
  clearing = true;
  clearButton.disabled = true;
  feedback();
  try {
    await monitor.call("agent_app_clear_traces");
    feedback("已清空本地调用历史");
    goToPage(0);
  } catch {
    feedback("清空历史失败，请重试。", "error");
    clearButton.disabled = false;
  } finally {
    clearing = false;
  }
}

interface AppHealth {
  providers: { id: string; display_name: string; health: { healthy: boolean; message?: string; auth_mode?: string } }[];
  wasm_active: boolean;
  ui: Record<"sidebar" | "dashboard", { built: boolean }>;
}

function healthDescription(health: AppHealth["providers"][number]["health"]): string {
  // A CLI error can contain credentials even when it is returned as a health message.
  const credential = /\b(?:bearer\s+\S+|sk-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)|(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*\S|:\/\/[^/\s@]+:[^/\s@]+@/i;
  const message = typeof health.message === "string" && !credential.test(health.message) ? health.message : "";
  const mode = health.auth_mode;
  const auth = mode && /^[\w.-]{1,32}$/.test(mode) && !credential.test(mode) ? `认证方式 · ${mode}` : "";
  return [message, auth].filter(Boolean).join("\n");
}

function diagnosticChip(label: string, status: string, state: string, description?: string): HTMLLIElement {
  const chip = el("li", "diagnostic-chip");
  chip.dataset.state = state;
  const dot = el("span", "diagnostic-dot");
  dot.setAttribute("aria-hidden", "true");
  const copy = el("div", "diagnostic-copy");
  copy.append(el("strong", "", label), el("span", "", status));
  chip.append(dot, copy);
  if (description) chip.title = description;
  return chip;
}

async function showHealth(): Promise<void> {
  if (checkingHealth) return;
  checkingHealth = true;
  healthButton.disabled = true;
  healthPanel.hidden = false;
  healthButton.setAttribute("aria-expanded", "true");
  healthContent.setAttribute("aria-busy", "true");
  healthContent.replaceChildren(el("p", "trace-caption", "正在检查本地 Provider 与面板资源…"));
  try {
    const result = await monitor.call("agent_app_health") as AppHealth | undefined;
    if (!result || !Array.isArray(result.providers) || !result.ui) throw new Error("Missing health report");
    const list = el("ul", "diagnostic-list");
    for (const { id, display_name, health } of result.providers) {
      list.append(diagnosticChip(display_name || providerName(id), health.healthy ? "可用" : "未就绪", health.healthy ? "success" : "warning", healthDescription(health)));
    }
    const built = result.ui.sidebar.built && result.ui.dashboard.built;
    list.append(
      diagnosticChip("加速器", result.wasm_active ? "WASM" : "TypeScript", result.wasm_active ? "success" : "info"),
      diagnosticChip("面板", built ? "资源已构建" : "缺少资源", built ? "success" : "error", `Monitor · ${result.ui.dashboard.built ? "已构建" : "缺少资源"}\nTrace · ${result.ui.sidebar.built ? "已构建" : "缺少资源"}`),
    );
    healthContent.replaceChildren(list);
  } catch {
    healthContent.replaceChildren(el("p", "trace-caption", "无法读取运行诊断，请重试。"));
  } finally {
    checkingHealth = false;
    healthContent.setAttribute("aria-busy", "false");
    healthButton.disabled = false;
  }
}

healthButton.prepend(icon("diagnostic"));
clearButton.prepend(icon("trash"));
resetProject.prepend(icon("folder"));
resetFilters.prepend(icon("reset"));
byId("close-health").append(icon("close"));
for (const wrapper of document.querySelectorAll(".select-wrap")) wrapper.append(icon("chevron"));
clearDialog.querySelector('button[value="cancel"]')?.prepend(icon("back"));
clearDialog.querySelector('button[value="clear"]')?.prepend(icon("trash"));
saveModelButton.prepend(icon("check"));
resetModelButton.prepend(icon("reset"));
retryModelButton.prepend(icon("reset"));

modelConfigForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void saveModelConfiguration();
});
resetModelButton.addEventListener("click", () => void saveModelConfiguration(true));
retryModelButton.addEventListener("click", () => void loadModelConfiguration());
for (const input of Object.values(modelInputs)) {
  input.addEventListener("input", () => {
    input.setCustomValidity("");
    modelConfigMessage("有未保存的修改。");
  });
}

showMetrics();
projects.append(empty("等待项目数据", "正在连接本地监控服务。", "loading"));
sessions.append(empty("等待会话数据", "连接后自动显示调用记录。", "loading"));
clearButton.addEventListener("click", () => { clearDialog.returnValue = ""; clearDialog.showModal(); });
clearDialog.addEventListener("close", () => { if (clearDialog.returnValue === "clear") void clearHistory(); });
healthButton.addEventListener("click", () => void showHealth());
byId("close-health").addEventListener("click", () => {
  healthPanel.hidden = true;
  healthButton.setAttribute("aria-expanded", "false");
  if (healthButton.disabled) {
    const heading = document.querySelector("h1");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  } else healthButton.focus();
});
resetFilters.addEventListener("click", () => {
  projectFilter.value = providerFilter.value = statusFilter.value = "";
  projectFilter.focus();
  updateQuery();
});
resetProject.addEventListener("click", () => { projectFilter.value = ""; updateQuery(); projectFilter.focus(); });
projectFilter.addEventListener("change", updateQuery);
providerFilter.addEventListener("change", updateQuery);
statusFilter.addEventListener("change", updateQuery);

const monitor = createMonitor({
  name: "AGY Leader · Monitor",
  limit: pageSize,
  onReady() {
    modelConfigConnected = true;
    updateModelControls();
    void loadModelConfiguration();
  },
  onSnapshot(visible, all) {
    full = all;
    sessions.setAttribute("aria-busy", "false");
    setOptions(projectFilter, "全部项目", all.projects.map(({ project_path, project_name }) => [project_path, project_name]));
    setOptions(providerFilter, "全部 Provider", Object.keys(all.summary.provider_counts).sort().map((id) => [id, providerName(id)]));
    statusFilter.disabled = false;
    clearButton.disabled = clearing || all.summary.turn_count <= all.summary.active_count;
    showMetrics(all.summary);
    showProjects(all.projects);
    const projectLimit = byId("projects-limit");
    projectLimit.hidden = !all.projects_truncated;
    projectLimit.textContent = `显示最近 ${count(all.projects.length)} / ${count(all.summary.project_count)} 个项目`;
    if (offset > 0 && visible.pagination.returned_turns === 0) {
      goToPage(0);
      return;
    }
    showSessions(visible);
  },
  onConnection(state) {
    renderConnection(state);
    if (state === "unavailable") {
      modelConfigConnected = false;
      updateModelControls();
    }
    if (state === "live" && !checkingHealth) healthButton.disabled = false;
    if (!full && state !== "live" && state !== "connecting") {
      projects.replaceChildren(empty("暂无项目数据", "连接后自动同步本地项目。", "folder"));
      sessions.replaceChildren(empty("暂无会话数据", "连接后自动同步调用记录。", "layers"));
    }
  },
});
