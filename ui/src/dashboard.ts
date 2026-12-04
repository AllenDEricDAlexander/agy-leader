import type { ProjectTrace, SessionTrace, TraceQuery, TraceSnapshot, TraceStatus, TurnTrace } from "../../src/core/trace-types.ts";
import type { TaskIntensity } from "../../src/core/model-config.ts";
import type { IconName } from "./components.ts";
import { byId, compactTimeLabel, count, detailSection, duration, el, empty, feedback, fileList, icon, phaseName, providerName, providerPill, renderConnection, replaceKeepingDetails, replaceKeepingFocus, stageLine, statusPill, stepList, timeLabel, worktreePill } from "./components.ts";
import { createMonitor } from "./monitor.ts";

const metrics = byId("metrics");
const projectTree = byId("project-tree");
const treeHeading = byId("project-tree-heading");
const sessionDetail = byId("session-detail");
const sessionPagination = byId("session-pagination");
const providerFilter = byId<HTMLSelectElement>("provider-filter");
const statusFilter = byId<HTMLSelectElement>("status-filter");
const resetFilters = byId<HTMLButtonElement>("reset-filters");
const archiveButtons = [...byId("archive-filters").querySelectorAll<HTMLButtonElement>("button")];
const healthButton = byId<HTMLButtonElement>("health-button");
const healthPanel = byId("health-result");
const healthContent = byId("health-content");
const overviewView = byId("overview-view");
const modelsView = byId("models-view");
const overviewTab = byId<HTMLButtonElement>("open-overview");
const modelsTab = byId<HTMLButtonElement>("open-models");

type ArchiveScope = NonNullable<TraceQuery["archived"]>;
let archiveScope: ArchiveScope = "active";
let full: TraceSnapshot | undefined;
let current: TraceSnapshot | undefined;
let selectedSessionKey: string | undefined;
const expandedProjects = new Set<string>();
let tracePending = true;
let archivePending = false;
let checkingHealth = false;
let offset = 0;
const pageSize = 100;

interface SessionPage {
  result?: TraceSnapshot;
  pending?: boolean;
  failedOffset?: number;
}
let sessionPage: SessionPage | undefined;

const configProviders = ["codex", "claude-code"] as const;
const taskTiers = ["high", "medium", "low"] as const satisfies readonly TaskIntensity[];
type ConfigProvider = typeof configProviders[number];
type ModelTiers = Record<TaskIntensity, { model: string; reasoning_effort: string }>;
interface ModelConfiguration {
  providers: Record<ConfigProvider, ModelTiers>;
  defaults: Record<ConfigProvider, ModelTiers>;
  reasoning_effort_options: Record<ConfigProvider, string[]>;
}
interface ModelPanel {
  tab: HTMLButtonElement;
  panel: HTMLElement;
  form: HTMLFormElement;
  fields: Record<TaskIntensity, { model: HTMLInputElement; effort: HTMLSelectElement }>;
  status: HTMLElement;
  save: HTMLButtonElement;
  reset: HTMLButtonElement;
  retry: HTMLButtonElement;
  pending: boolean;
  saved?: ModelTiers;
}
let activeProvider: ConfigProvider = "codex";
let modelConfigConnected = false;
let modelConfigLoading = false;

function createModelPanel(provider: ConfigProvider): ModelPanel {
  const tab = byId<HTMLButtonElement>(`model-tab-${provider}`);
  const panel = el("section", "model-provider-panel");
  panel.id = `model-panel-${provider}`;
  panel.setAttribute("role", "tabpanel");
  panel.setAttribute("aria-labelledby", tab.id);
  panel.hidden = provider !== activeProvider;
  const template = byId<HTMLTemplateElement>("model-provider-form");
  const form = template.content.querySelector("form")!.cloneNode(true) as HTMLFormElement;
  const fields = Object.fromEntries(taskTiers.map((tier) => [tier, {
    model: form.elements.namedItem(`${tier}-model`) as HTMLInputElement,
    effort: form.elements.namedItem(`${tier}-effort`) as HTMLSelectElement,
  }])) as ModelPanel["fields"];
  const save = form.querySelector<HTMLButtonElement>(".model-config-save")!;
  const reset = form.querySelector<HTMLButtonElement>(".model-config-reset")!;
  const retry = form.querySelector<HTMLButtonElement>(".model-config-retry")!;
  save.prepend(icon("check"));
  reset.prepend(icon("reset"));
  retry.prepend(icon("reset"));
  const status = form.querySelector<HTMLElement>(".model-config-status")!;
  panel.append(form);
  byId("model-panels").append(panel);
  return { tab, panel, form, fields, status, save, reset, retry, pending: false };
}

const modelPanels: Record<ConfigProvider, ModelPanel> = {
  codex: createModelPanel("codex"),
  "claude-code": createModelPanel("claude-code"),
};

function bindTabs(tabs: readonly HTMLButtonElement[], select: (tab: HTMLButtonElement) => void): void {
  const first = tabs[0];
  const last = tabs.at(-1);
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      let next: HTMLButtonElement | undefined;
      if (event.key === "Home") next = first;
      if (event.key === "End") next = last;
      if (event.key === "ArrowLeft") next = tabs[index - 1] ?? last;
      if (event.key === "ArrowRight") next = tabs[index + 1] ?? first;
      if (next) {
        event.preventDefault();
        select(next);
        next.focus();
      }
    });
  });
}

function showView(tab: HTMLButtonElement): void {
  const showModels = tab === modelsTab;
  overviewView.hidden = healthButton.hidden = showModels;
  modelsView.hidden = !showModels;
  setTabSelected(overviewTab, !showModels);
  setTabSelected(modelsTab, showModels);
  if (showModels) void loadModelConfiguration();
}

function setTabSelected(tab: HTMLButtonElement, selected: boolean): void {
  tab.setAttribute("aria-selected", String(selected));
  tab.tabIndex = selected ? 0 : -1;
}

function selectProvider(provider: ConfigProvider): void {
  activeProvider = provider;
  for (const id of configProviders) {
    const item = modelPanels[id];
    const active = id === provider;
    setTabSelected(item.tab, active);
    item.panel.hidden = !active;
  }
}

function modelMessage(item: ModelPanel, message: string, kind = "notice"): void {
  item.status.textContent = message;
  item.status.dataset.kind = kind;
}

function modelDraftChanged(item: ModelPanel): boolean {
  return Boolean(item.saved && taskTiers.some((tier) =>
    item.fields[tier].model.value.trim() !== item.saved?.[tier].model ||
    item.fields[tier].effort.value !== item.saved?.[tier].reasoning_effort));
}

function updateModelControls(item: ModelPanel): void {
  const busy = modelConfigLoading || item.pending;
  item.form.setAttribute("aria-busy", String(busy));
  for (const { model, effort } of Object.values(item.fields)) {
    model.disabled = !item.saved;
    model.readOnly = busy;
    effort.disabled = !item.saved || busy;
  }
  item.reset.disabled = !item.saved || busy || !modelConfigConnected;
  item.save.disabled = item.reset.disabled || !modelDraftChanged(item);
  item.retry.disabled = busy || !modelConfigConnected;
}

function validTiers(value: unknown, options: string[]): value is ModelTiers {
  if (!value || typeof value !== "object") return false;
  const tiers = value as Partial<ModelTiers>;
  return taskTiers.every((tier) => {
    const entry = tiers[tier];
    return Boolean(entry && typeof entry.model === "string" && entry.model.trim().length > 0 &&
      entry.model.length <= 256 && options.includes(entry.reasoning_effort));
  });
}

function validateModelConfiguration(value: unknown): ModelConfiguration {
  const response = value as Partial<ModelConfiguration> | undefined;
  if (!response || !configProviders.every((provider) => {
    const options = response.reasoning_effort_options?.[provider];
    return Array.isArray(options) && options.every((option) => typeof option === "string") &&
      validTiers(response.providers?.[provider], options) && validTiers(response.defaults?.[provider], options);
  })) throw new Error("Invalid model configuration");
  return response as ModelConfiguration;
}

function applyProviderConfiguration(provider: ConfigProvider, config: ModelConfiguration): void {
  const item = modelPanels[provider];
  for (const tier of taskTiers) {
    const { model, effort } = item.fields[tier];
    const entry = config.providers[provider][tier];
    model.value = entry.model;
    model.placeholder = config.defaults[provider][tier].model;
    model.setCustomValidity("");
    effort.replaceChildren(...config.reasoning_effort_options[provider].map((option) => new Option(option || "Provider 默认", option)));
    effort.value = entry.reasoning_effort;
  }
  item.saved = config.providers[provider];
  item.retry.hidden = true;
}

async function loadModelConfiguration(): Promise<void> {
  if (modelConfigLoading || modelPanels.codex.saved || !modelConfigConnected) return;
  modelConfigLoading = true;
  for (const item of Object.values(modelPanels)) {
    modelMessage(item, "正在读取模型配置…");
    updateModelControls(item);
  }
  const focused = document.activeElement;
  try {
    const config = validateModelConfiguration(await monitor.call("agent_app_get_model_config"));
    for (const provider of configProviders) {
      applyProviderConfiguration(provider, config);
      modelMessage(modelPanels[provider], "配置已加载。");
    }
  } catch {
    for (const item of Object.values(modelPanels)) {
      item.retry.hidden = false;
      modelMessage(item, "读取失败，请重新读取后编辑。", "error");
    }
  } finally {
    modelConfigLoading = false;
    for (const item of Object.values(modelPanels)) updateModelControls(item);
    if (document.activeElement === document.body && focused instanceof HTMLElement && !modelsView.hidden) {
      modelPanels[activeProvider].tab.focus();
    }
  }
}

async function saveModelConfiguration(provider: ConfigProvider, reset = false): Promise<void> {
  const item = modelPanels[provider];
  if (item.pending || !item.saved || !modelConfigConnected) return;
  const tiers = {} as ModelTiers;
  for (const tier of taskTiers) {
    const { model, effort } = item.fields[tier];
    tiers[tier] = { model: model.value.trim(), reasoning_effort: effort.value };
    model.setCustomValidity(reset || tiers[tier].model ? "" : "请输入模型 ID。");
  }
  if (!reset && !item.form.reportValidity()) return;
  const focused = document.activeElement;
  item.pending = true;
  updateModelControls(item);
  modelMessage(item, reset ? "正在恢复默认配置…" : "正在保存模型配置…");
  try {
    const args = reset ? { provider, reset_to_defaults: true } : { provider, tiers };
    const config = validateModelConfiguration(await monitor.call("agent_app_set_model_config", args));
    applyProviderConfiguration(provider, config);
    modelMessage(item, reset ? "已恢复默认，对后续调用生效。" : "配置已保存，对后续调用生效。", "success");
  } catch {
    modelMessage(item, reset ? "恢复默认失败，请重试。" : `保存失败，请检查模型 ID 与推理强度是否适用于 ${providerName(provider)} 后重试。`, "error");
  } finally {
    item.pending = false;
    updateModelControls(item);
    if (document.activeElement === document.body && focused instanceof HTMLElement && !modelsView.hidden && activeProvider === provider) {
      if (focused === item.reset || (focused === item.save && !item.save.disabled)) focused.focus();
      else if (focused === item.save) item.fields.high.model.focus();
    }
  }
}

function setOptions(select: HTMLSelectElement, first: string, values: [string, string][]): void {
  const selected = select.value;
  const options = [["", first] as [string, string], ...values];
  if (selected && !options.some(([id]) => id === selected)) options.push([selected, providerName(selected)]);
  const same = options.length === select.options.length && options.every(([id, label], index) => {
    const option = select.options[index];
    return option?.value === id && option.text === label;
  });
  if (!same) select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
  select.value = selected;
  select.disabled = false;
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
  const files = fileList(trace.changed_files, {
    diff: trace.diff_stat,
    key: `diff:${trace.trace_id}`,
    filesTruncated: trace.changed_files_truncated,
    diffTruncated: trace.diff_stat_truncated,
  });
  const summary = files.querySelector("summary");
  if (summary) summary.id = `diff-${encodeURIComponent(trace.trace_id)}`;
  turn.append(stepList(trace.steps), files);
  return turn;
}

function pagination(container: HTMLElement, page: TraceSnapshot["pagination"], change: (offset: number) => void, pending = false): void {
  const start = page.returned_turns ? page.offset + 1 : 0;
  const label = el("span", "", `Turn ${count(start)}–${count(page.offset + page.returned_turns)} / ${count(page.total_turns)}`);
  const previous = el("button", "button ghost", "上一页");
  const next = el("button", "button ghost", "下一页");
  previous.type = next.type = "button";
  previous.id = `${container.id}-previous`;
  next.id = `${container.id}-next`;
  previous.disabled = page.offset === 0;
  next.disabled = !page.has_more;
  previous.setAttribute("aria-disabled", String(pending || previous.disabled));
  next.setAttribute("aria-disabled", String(pending || next.disabled));
  previous.addEventListener("click", () => { if (!pending) change(Math.max(0, page.offset - page.limit)); });
  next.addEventListener("click", () => { if (!pending) change(page.offset + (page.returned_turns || page.limit)); });
  replaceKeepingFocus(container, label, previous, next);
}

async function loadSessionPage(session: SessionTrace, start: number): Promise<void> {
  if (tracePending || sessionPage?.pending || selectedSessionKey !== session.session_key) return;
  const request: SessionPage = { result: sessionPage?.result, pending: true };
  sessionPage = request;
  showSelectedSession();
  try {
    const data = await monitor.call("agent_app_traces", {
      session_key: session.session_key, archived: "all", offset: start, limit: pageSize,
    }) as TraceSnapshot | undefined;
    if (!data?.pagination || !data.sessions.some((entry) => entry.session_key === session.session_key)) throw new Error("Missing session");
    if (sessionPage === request) sessionPage = { result: data };
  } catch {
    if (sessionPage === request) sessionPage = { result: request.result, failedOffset: start };
  } finally {
    if (selectedSessionKey === session.session_key) showSelectedSession();
  }
}

function sessionBody(session: SessionTrace): HTMLElement {
  const body = el("div", "session-body");
  const identity = el("p", "identity muted", "Session ID");
  identity.append(el("code", "", session.thread_id ?? session.session_key));
  body.append(identity, fileList(session.changed_files, { filesTruncated: session.changed_files_truncated }));
  const timeline = detailSection("Turn 时间线");
  const turns = el("ol", "turns");
  const page = sessionPage;
  const paged = page?.result?.sessions.find((entry) => entry.session_key === session.session_key);
  const latest = new Map(session.turns.map((trace) => [trace.trace_id, trace]));
  const ordered = (paged?.turns ?? session.turns).map((trace) => latest.get(trace.trace_id) ?? trace)
    .sort((a, b) => a.started_at - b.started_at);
  const numbersKnown = paged !== undefined || !session.turns_truncated;
  const hiddenNewer = page?.result?.pagination.offset ?? 0;
  const firstRound = Math.max(1, session.turn_count - hiddenNewer - ordered.length + 1);
  turns.append(...ordered.map((trace, i) => renderTurn(trace, numbersKnown ? firstRound + i : undefined)));
  if (page?.failedOffset !== undefined) {
    const error = el("p", "notice", "无法读取会话的其他轮次，请重试。");
    error.dataset.kind = "error";
    error.setAttribute("role", "status");
    timeline.append(error);
  }
  if (page?.result) {
    const nav = el("nav", "pagination");
    nav.id = "turn-pagination";
    nav.setAttribute("aria-label", "会话轮次分页");
    pagination(nav, page.result.pagination, (next) => void loadSessionPage(session, next), page.pending);
    timeline.append(nav);
  } else if (session.turns_truncated) {
    const nav = el("div", "pagination");
    nav.append(el("span", "", `当前显示 ${count(ordered.length)} / ${count(session.turn_count)} 轮`));
    const browse = el("button", "button ghost", page?.pending ? "加载中…" : "浏览全部轮次");
    browse.id = "browse-turns";
    browse.type = "button";
    browse.setAttribute("aria-disabled", String(Boolean(page?.pending)));
    browse.addEventListener("click", () => void loadSessionPage(session, 0));
    nav.append(browse);
    timeline.append(nav);
  }
  timeline.append(turns);
  body.append(timeline);
  return body;
}

type ArchiveTarget = { project_path: string } | { session_key: string };

function archiveAction(target: ArchiveTarget, label: string, archived: boolean, parentArchived = false, inDetail = false): HTMLButtonElement {
  const verb = archived ? "恢复" : "归档";
  const action = el("button", inDetail ? "button ghost archive-action" : "icon-action archive-action");
  const key = "project_path" in target ? target.project_path : target.session_key;
  action.id = `archive-${"project_path" in target ? "project" : "session"}-${encodeURIComponent(key)}${inDetail ? "-detail" : ""}`;
  action.type = "button";
  action.title = verb;
  action.setAttribute("aria-label", `${verb} ${label}`);
  action.setAttribute("aria-disabled", String(archivePending || tracePending));
  action.append(icon(archived ? "unarchive" : "archive", inDetail ? 14 : 13));
  if (inDetail) action.append(el("span", "", verb));
  action.addEventListener("click", (event) => {
    event.stopPropagation();
    void setArchived(target, !archived, parentArchived);
  });
  return action;
}

function setTracePending(pending: boolean): void {
  tracePending = pending;
  projectTree.setAttribute("aria-busy", String(pending));
  sessionDetail.setAttribute("aria-busy", String(pending || Boolean(sessionPage?.pending)));
  for (const action of document.querySelectorAll(".archive-action")) {
    action.setAttribute("aria-disabled", String(archivePending || tracePending));
  }
}

async function setArchived(target: ArchiveTarget, archived: boolean, parentArchived: boolean): Promise<void> {
  if (archivePending || tracePending) return;
  const label = "project_path" in target ? "Project" : "Session";
  archivePending = true;
  setTracePending(false);
  feedback(`${archived ? "正在归档" : "正在恢复"} ${label}…`, "notice");
  try {
    await monitor.call("agent_app_set_archived", { ...target, archived });
    feedback(archived ? `已归档 ${label}。` : parentArchived
      ? "已恢复 Session 的独立归档状态。Project 仍处于归档状态。"
      : `已恢复 ${label}。`);
    setTracePending(true);
    monitor.refresh();
  } catch {
    feedback(`${archived ? "归档" : "恢复"} ${label}失败，请重试。`, "error");
  } finally {
    archivePending = false;
    setTracePending(tracePending);
  }
}

function sessionIdentity(session: SessionTrace): string {
  return session.thread_id ?? session.session_key;
}

function sessionTitle(session: SessionTrace): string {
  const ordered = [...session.turns].sort((a, b) => a.started_at - b.started_at);
  const prompt = ordered.find((turn) => turn.prompt_preview?.trim())?.prompt_preview;
  if (prompt) return prompt.replace(/\s+/g, " ").trim();
  const id = sessionIdentity(session);
  return id.length > 12 ? id.slice(0, 8) : id;
}

function archivedPill(): HTMLElement {
  return el("span", "pill archive-pill", "已归档");
}

function statusDot(status: TraceStatus): HTMLElement {
  const dot = el("span", "status-dot");
  dot.dataset.status = status;
  dot.setAttribute("aria-hidden", "true");
  return dot;
}

function treeSession(session: SessionTrace): HTMLLIElement {
  const row = el("li", "tree-session");
  const selected = session.session_key === selectedSessionKey;
  if (selected) row.dataset.selected = "true";
  const button = el("button", "tree-session-button");
  button.id = `session-${encodeURIComponent(session.session_key)}`;
  button.type = "button";
  const topic = sessionTitle(session);
  button.title = `${topic}\n${sessionIdentity(session)}`;
  if (selected) button.setAttribute("aria-current", "true");

  const top = el("span", "tree-session-top");
  const titleWrap = el("span", "tree-session-title-wrap");
  titleWrap.append(statusDot(session.status), el("span", "tree-session-title", topic));
  const time = compactTimeLabel(session.recent_activity_at);
  time.className = "tree-session-time";
  top.append(titleWrap, time);

  const sub = el("span", "tree-session-sub");
  const providerTag = el("span", "tree-provider-tag", providerName(session.provider));
  providerTag.dataset.provider = session.provider;
  const metaParts = [sessionModelLabel(session), `${count(session.turn_count)} 轮`].join(" · ");
  const metaText = el("span", "tree-session-meta-text", metaParts);
  metaText.title = metaParts;
  sub.append(providerTag, metaText);
  if (session.archived) sub.append(archivedPill());

  button.append(top, sub);
  button.addEventListener("click", () => selectSession(session));
  row.append(button);
  if (session.archive_source !== "project") {
    row.append(archiveAction({ session_key: session.session_key }, `Session ${sessionIdentity(session)}`,
      Boolean(session.archived), isProjectArchived(session)));
  }
  return row;
}

function isProjectArchived(session: SessionTrace): boolean {
  return Boolean(session.project_archived);
}

function sessionModelLabel(session: SessionTrace): string {
  return `${session.model || "默认模型"} · ${session.reasoning_effort || "默认推理强度"}`;
}

function treeProject(project: ProjectTrace | undefined, sessions: SessionTrace[], path: string): HTMLLIElement {
  const group = el("li", "tree-project");
  const row = el("div", "tree-project-row");
  const toggle = el("button", "tree-project-button");
  const key = encodeURIComponent(path);
  const name = project?.project_name ?? sessions[0]?.project_name ?? path;
  const archived = project?.archived ?? sessions.some(isProjectArchived);
  toggle.id = `project-${key}`;
  toggle.type = "button";
  toggle.title = path;
  const children = el("ul", "tree-sessions");
  children.id = `project-sessions-${key}`;
  toggle.setAttribute("aria-controls", children.id);
  const heading = el("span", "tree-project-name");
  heading.append(el("strong", "", name), el("span", "tree-project-count", count(project?.session_count ?? sessions.length)));
  if (archived) heading.append(archivedPill());
  const title = el("span", "tree-project-title");
  title.append(heading, el("span", "project-path", path));
  toggle.append(icon("chevron"), icon("folder", 16), title);
  function renderExpansion(): void {
    const open = expandedProjects.has(path);
    toggle.setAttribute("aria-expanded", String(open));
    children.hidden = !open;
  }
  toggle.addEventListener("click", () => {
    if (expandedProjects.has(path)) expandedProjects.delete(path);
    else expandedProjects.add(path);
    renderExpansion();
  });
  row.append(toggle, archiveAction({ project_path: path }, `Project ${name}`, archived));
  children.append(...sessions.map(treeSession));
  group.append(row, children);
  renderExpansion();
  return group;
}

function summarizeSession(session: SessionTrace): HTMLElement {
  const header = el("header", "session-detail-header");
  const main = el("div", "session-detail-identity");
  const title = el("h3", "", sessionTitle(session));
  title.id = "session-title";
  title.tabIndex = -1;
  main.append(title, el("p", "session-project-path", session.project_path));
  header.append(main);
  if (session.archive_source !== "project") {
    header.append(archiveAction({ session_key: session.session_key }, "当前 Session", Boolean(session.archived), isProjectArchived(session), true));
  }
  const facts = el("div", "session-detail-facts");
  facts.append(statusPill(session.status), providerPill(session.provider));
  if (session.archived) facts.append(archivedPill());
  const worktree = worktreePill(session);
  if (worktree) facts.append(worktree);
  facts.append(el("span", "session-model-label", sessionModelLabel(session)));
  const recent = el("span", "session-activity", "最后活动 ");
  recent.append(timeLabel(session.recent_activity_at));
  facts.append(el("span", "", `${count(session.turn_count)} 轮`), el("span", "duration", duration(session.total_elapsed_ms)), recent);
  const wrapper = el("div", "session-detail-summary");
  wrapper.append(header, facts);
  if (session.archive_source === "project") {
    wrapper.append(el("p", "trace-caption", "此 Session 随 Project 归档。可在对应 Project 上恢复。"));
  }
  return wrapper;
}

function showSelectedSession(): void {
  const session = current?.sessions.find(({ session_key }) => session_key === selectedSessionKey);
  sessionDetail.setAttribute("aria-busy", String(tracePending || Boolean(sessionPage?.pending)));
  const focused = document.activeElement;
  const detailWasFocused = sessionDetail.contains(focused);
  if (session) replaceKeepingDetails(sessionDetail, summarizeSession(session), sessionBody(session));
  else sessionDetail.replaceChildren(empty("暂无 Session 详情", "选择 Project 下的 Session 后，可查看每轮调用。", "trace"));
  if (detailWasFocused && document.activeElement === document.body) {
    const fallback = document.getElementById("turn-pagination-next") ?? document.getElementById("session-title") ?? treeHeading;
    fallback.focus({ preventScroll: true });
    if (document.activeElement === document.body) document.getElementById("session-title")?.focus({ preventScroll: true });
  }
}

function selectSession(session: SessionTrace): void {
  if (tracePending || selectedSessionKey === session.session_key) return;
  selectedSessionKey = session.session_key;
  sessionPage = undefined;
  projectTree.querySelector("[aria-current]")?.removeAttribute("aria-current");
  projectTree.querySelector("[data-selected]")?.removeAttribute("data-selected");
  const next = byId(`session-${encodeURIComponent(session.session_key)}`);
  next.setAttribute("aria-current", "true");
  next.closest<HTMLElement>(".tree-session")?.setAttribute("data-selected", "true");
  showSelectedSession();
  if (window.matchMedia("(max-width: 760px)").matches) byId("session-title").focus();
}

function showTraceBrowser(result: TraceSnapshot): void {
  current = result;
  const { sessions, projects, summary } = result;
  const selected = sessions.find(({ session_key }) => session_key === selectedSessionKey);
  if (!selected) {
    const first = sessions.find((session) => !session.archived) ?? sessions[0];
    selectedSessionKey = first?.session_key;
    sessionPage = undefined;
    if (first) expandedProjects.add(first.project_path);
  }
  const sessionGroups = new Map<string, SessionTrace[]>();
  for (const session of sessions) {
    const siblings = sessionGroups.get(session.project_path) ?? [];
    siblings.push(session);
    sessionGroups.set(session.project_path, siblings);
  }
  const projectsByPath = new Map(projects.map((project) => [project.project_path, project]));
  const rows = [...sessionGroups].map(([path, entries]) => treeProject(projectsByPath.get(path), entries, path));
  const noSessions = archiveScope === "archived"
    ? empty("暂无已归档的会话", "归档的历史会话会显示在此处。", "layers")
    : empty("暂无符合条件的会话", providerFilter.value || statusFilter.value ? "调整筛选条件后重试。" : "发起 Agent 任务后，即可查看调用记录。", "layers");
  const focused = document.activeElement;
  const treeWasFocused = projectTree.contains(focused);
  if (rows.length) {
    const list = el("ul", "tree-projects");
    list.append(...rows);
    replaceKeepingFocus(projectTree, list);
  } else projectTree.replaceChildren(noSessions);
  if (treeWasFocused && document.activeElement === document.body) treeHeading.focus({ preventScroll: true });

  const countLabel = byId("tree-count");
  countLabel.textContent = summary.session_count
    ? `${count(summary.project_count)} 项 · ${count(summary.session_count)} 会话`
    : "";
  const projectLimit = byId("projects-limit");
  projectLimit.hidden = !result.projects_truncated;
  projectLimit.textContent = "部分 Project 的 Session 数仅统计本页。";
  sessionPagination.hidden = !result.pagination.has_more && result.pagination.offset === 0;
  if (!sessionPagination.hidden) pagination(sessionPagination, result.pagination, goToPage);
  showSelectedSession();
}

function updateArchiveFilters(): void {
  for (const button of archiveButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.archive === archiveScope));
  }
  resetFilters.hidden = !providerFilter.value && !statusFilter.value && archiveScope === "active";
}

function goToPage(next: number): void {
  if (next !== offset) {
    selectedSessionKey = undefined;
    sessionPage = undefined;
  }
  offset = next;
  updateArchiveFilters();
  setTracePending(true);
  monitor.setQuery({
    provider: providerFilter.value || undefined,
    status: (statusFilter.value || undefined) as TraceStatus | undefined,
    archived: archiveScope,
    offset,
  });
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
resetFilters.prepend(icon("reset"));
byId("close-health").append(icon("close"));
for (const wrapper of document.querySelectorAll(".select-wrap")) wrapper.append(icon("chevron"));

bindTabs([overviewTab, modelsTab], showView);
bindTabs([modelPanels.codex.tab, modelPanels["claude-code"].tab],
  (tab) => selectProvider(tab === modelPanels.codex.tab ? "codex" : "claude-code"));
for (const provider of configProviders) {
  const item = modelPanels[provider];
  item.form.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveModelConfiguration(provider);
  });
  item.reset.addEventListener("click", () => void saveModelConfiguration(provider, true));
  item.retry.addEventListener("click", () => void loadModelConfiguration());
  item.form.addEventListener("input", (event) => {
    if (event.target instanceof HTMLInputElement) event.target.setCustomValidity("");
    modelMessage(item, modelDraftChanged(item) ? "有未保存的修改。" : "配置与已保存的值一致。");
    updateModelControls(item);
  });
}

showMetrics();
projectTree.append(empty("等待调用记录", "正在连接本地监控服务。", "loading"));
sessionDetail.append(empty("等待 Session 详情", undefined, "layers"));
healthButton.addEventListener("click", () => void showHealth());
byId("close-health").addEventListener("click", () => {
  healthPanel.hidden = true;
  healthButton.setAttribute("aria-expanded", "false");
  if (healthButton.disabled) overviewTab.focus();
  else healthButton.focus();
});

for (const button of archiveButtons) {
  button.addEventListener("click", () => {
    const next = button.dataset.archive as ArchiveScope;
    if (next === archiveScope) return;
    archiveScope = next;
    goToPage(0);
  });
}
resetFilters.addEventListener("click", () => {
  providerFilter.value = statusFilter.value = "";
  archiveScope = "active";
  providerFilter.focus();
  goToPage(0);
});
providerFilter.addEventListener("change", () => goToPage(0));
statusFilter.addEventListener("change", () => goToPage(0));
const monitor = createMonitor({
  name: "AGY Leader · Monitor",
  limit: pageSize,
  overviewIncludesArchived: true,
  onReady() {
    modelConfigConnected = true;
    for (const item of Object.values(modelPanels)) updateModelControls(item);
    if (!modelsView.hidden) void loadModelConfiguration();
  },
  onSnapshot(visible, all) {
    full = all;
    showMetrics(all.summary);
    const archivedCount = byId("archived-count");
    archivedCount.textContent = count(all.summary.archived_session_count);
    archivedCount.hidden = all.summary.archived_session_count === 0;
    setOptions(providerFilter, "全部 Provider", Object.keys(all.summary.provider_counts).sort().map((id) => [id, providerName(id)]));
    statusFilter.disabled = false;
    for (const button of archiveButtons) button.disabled = false;
    setTracePending(false);
    if (offset > 0 && visible.pagination.returned_turns === 0) {
      goToPage(0);
      return;
    }
    showTraceBrowser(visible);
  },
  onConnection(state) {
    renderConnection(state);
    if (state === "unavailable") {
      modelConfigConnected = false;
      for (const item of Object.values(modelPanels)) {
        modelMessage(item, "连接 Monitor 后可读取本地模型配置。");
        updateModelControls(item);
      }
    }
    if (state === "live" && !checkingHealth) healthButton.disabled = false;
    if (!full && (state === "unavailable" || state === "stale")) {
      setTracePending(false);
      projectTree.replaceChildren(empty("暂无调用记录", "连接后自动同步本地调用记录。", "folder"));
      showSelectedSession();
    }
  },
});
