import type { ProjectTrace, SessionTrace, TraceSnapshot, TraceStatus, TurnTrace } from "../../src/core/trace-types.ts";
import { byId, count, detailSection, duration, el, empty, feedback, fileList, phaseName, providerName, providerPill, renderConnection, replaceKeepingDetails, replaceKeepingFocus, stageLine, statusPill, stepList, timeLabel, worktreePill } from "./components.ts";
import { createMonitor } from "./monitor.ts";

const metrics = byId("metrics");
const projects = byId("projects");
const sessions = byId("sessions");
const sessionPagination = byId("session-pagination");
const projectFilter = byId<HTMLSelectElement>("project-filter");
const providerFilter = byId<HTMLSelectElement>("provider-filter");
const statusFilter = byId<HTMLSelectElement>("status-filter");
const resetProject = byId<HTMLButtonElement>("reset-project");
const clearButton = byId<HTMLButtonElement>("clear-button");
const clearDialog = byId<HTMLDialogElement>("clear-dialog");
const healthButton = byId<HTMLButtonElement>("health-button");
const healthPanel = byId("health-result");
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

function metric(label: string, value: string | Node, accent = false): HTMLElement {
  const node = el("article", "metric");
  const body = typeof value === "string" ? el("div", accent ? "metric-number accent" : "metric-number", value) : value;
  node.append(el("p", "metric-label", label), body);
  return node;
}

function showMetrics(summary?: TraceSnapshot["summary"]): void {
  const providerCounts = el("div", "provider-counts");
  const counts = Object.entries(summary?.provider_counts ?? {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [provider, total] of counts) {
    const row = el("div", "provider-count");
    row.append(el("span", "", providerName(provider)), el("strong", "", count(total)));
    providerCounts.append(row);
  }
  const success = summary?.success_rate;
  const average = summary?.average_elapsed_ms;
  metrics.replaceChildren(
    metric("活跃链路", summary ? count(summary.active_count) : "—", true),
    metric("纳管 Project", summary ? count(summary.project_count) : "—"),
    metric("MCP Session", summary ? count(summary.session_count) : "—"),
    metric("Provider 调用", counts.length ? providerCounts : "—"),
    metric("成功率", success == null ? "—" : `${(success * 100).toFixed(1)}%`),
    metric("平均耗时", average == null ? "—" : duration(average)),
  );
  metrics.setAttribute("aria-busy", "false");
}

function projectCard(project: ProjectTrace): HTMLButtonElement {
  const button = el("button", "project");
  button.type = "button";
  button.id = `project-${encodeURIComponent(project.project_path)}`;
  button.title = project.project_path;
  button.setAttribute("aria-pressed", String(project.project_path === projectFilter.value));
  const meta = el("div", "inline project-meta");
  meta.append(el("span", "", `${count(project.session_count)} 个 Session`), el("span", "", `${count(project.active_count)} 条活跃链路`));
  if (project.changed_files.length) {
    meta.append(el("span", "", `${count(project.changed_files.length)}${project.changed_files_truncated ? "+" : ""} 个改动文件`));
  }
  meta.append(timeLabel(project.recent_activity_at));
  const providers = el("div", "inline project-providers");
  providers.append(...project.providers.map(providerPill));
  const path = el("div", "project-path", project.project_path);
  button.append(el("div", "project-name", project.project_name), path, meta, providers);
  button.addEventListener("click", () => {
    projectFilter.value = projectFilter.value === project.project_path ? "" : project.project_path;
    updateQuery();
  });
  return button;
}

function showProjects(values: ProjectTrace[]): void {
  resetProject.hidden = !projectFilter.value;
  replaceKeepingFocus(projects, ...(values.length ? values.map(projectCard) : [empty("暂无项目", "任务会按 Git 工作树或工作目录归组。")]));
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
  const summary = el("summary");
  summary.id = `session-${encodeURIComponent(session.session_key)}`;
  const chevron = el("span", "chevron");
  chevron.setAttribute("aria-hidden", "true");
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
  byId("session-count").textContent = `本页 ${count(matches.length)} 个 · 共 ${count(measure)} 个 Session`;
  const opened = new Set(Array.from(sessions.querySelectorAll<HTMLDetailsElement>("details[open]"), (node) => node.dataset.disclosure));
  replaceKeepingDetails(sessions, ...(matches.length
    ? matches.map((session) => sessionRow(session, opened))
    : [empty("暂无符合条件的 Session", "可调整筛选，或发起新的 Agent 任务。")]));
  sessionPagination.hidden = !result.pagination.has_more && result.pagination.offset === 0;
  pagination(sessionPagination, result.pagination, goToPage);
}

function goToPage(next: number): void {
  offset = next;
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
  providers: { id: string; display_name: string; health: { healthy: boolean } }[];
  wasm_active: boolean;
  ui: Record<"sidebar" | "dashboard", { built: boolean }>;
}

async function showHealth(): Promise<void> {
  if (checkingHealth) return;
  checkingHealth = true;
  healthButton.disabled = true;
  healthPanel.hidden = false;
  healthPanel.textContent = "正在检查本地 Provider 与面板资源…";
  try {
    const result = await monitor.call("agent_app_health") as AppHealth | undefined;
    if (!result || !Array.isArray(result.providers) || !result.ui) throw new Error("Missing health report");
    const list = el("ul");
    for (const { id, display_name, health } of result.providers) {
      list.append(el("li", "", `${display_name || providerName(id)} · ${health.healthy ? "可用" : "未就绪"}`));
    }
    list.append(
      el("li", "", `加速器 · ${result.wasm_active ? "WASM" : "TypeScript"}`),
      el("li", "", `面板 · ${result.ui.sidebar.built && result.ui.dashboard.built ? "资源已构建" : "缺少资源"}`),
    );
    healthPanel.replaceChildren(list);
  } catch {
    healthPanel.textContent = "无法读取运行诊断，请重试。";
  } finally {
    checkingHealth = false;
    healthButton.disabled = false;
  }
}

showMetrics();
projects.append(empty("等待项目数据"));
sessions.append(empty("等待会话数据"));
clearButton.addEventListener("click", () => { clearDialog.returnValue = ""; clearDialog.showModal(); });
clearDialog.addEventListener("close", () => { if (clearDialog.returnValue === "clear") void clearHistory(); });
healthButton.addEventListener("click", () => void showHealth());
resetProject.addEventListener("click", () => { projectFilter.value = ""; updateQuery(); projectFilter.focus(); });
projectFilter.addEventListener("change", updateQuery);
providerFilter.addEventListener("change", updateQuery);
statusFilter.addEventListener("change", updateQuery);

const monitor = createMonitor({
  name: "AGY Leader · Monitor",
  limit: pageSize,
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
    if (state === "live" && !checkingHealth) healthButton.disabled = false;
    if (!full && state !== "live" && state !== "connecting") {
      projects.replaceChildren(empty("暂无项目数据"));
      sessions.replaceChildren(empty("暂无会话数据"));
    }
  },
});
