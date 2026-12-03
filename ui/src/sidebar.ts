import type { TraceSnapshot, TurnTrace } from "../../src/core/trace-types.ts";
import { byId, detailSection, duration, el, empty, feedback, fileList, icon, phaseName, providerName, providerPill, renderConnection, replaceKeepingDetails, stageLine, statusPill, stepList, worktreePill } from "./components.ts";
import { createMonitor } from "./monitor.ts";

const mount = byId("trace");
const pendingCancellation = new Set<string>();
let snapshot: TraceSnapshot | undefined;
let selectedTraceId: string | undefined;

function traceTabId(trace: TurnTrace): string {
  return `active-trace-${encodeURIComponent(trace.trace_id)}`;
}

function focusTraceTab(trace: TurnTrace): void {
  const tab = document.getElementById(traceTabId(trace));
  tab?.focus({ preventScroll: true });
  tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function selectTrace(trace: TurnTrace): void {
  selectedTraceId = trace.trace_id;
  feedback();
  render();
  focusTraceTab(trace);
}

function renderTraceTabs(active: TurnTrace[], selected: TurnTrace): HTMLElement {
  const tabs = el("div", "trace-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "活跃调用链路");

  for (const [index, trace] of active.entries()) {
    const provider = providerName(trace.provider);
    const title = [provider, trace.project_name, trace.worktree_id].filter(Boolean).join(" · ");
    const tab = el("button", "trace-tab");
    tab.type = "button";
    tab.id = traceTabId(trace);
    tab.title = title;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-label", title);
    tab.setAttribute("aria-selected", String(trace.trace_id === selected.trace_id));
    tab.setAttribute("aria-controls", "active-trace-detail");
    tab.tabIndex = trace.trace_id === selected.trace_id ? 0 : -1;
    const indicator = el("span", "trace-tab-status");
    indicator.dataset.status = trace.status;
    indicator.setAttribute("aria-hidden", "true");
    tab.append(indicator, el("span", "trace-tab-provider", provider));
    tab.append(el("span", "trace-tab-project", trace.worktree_id ? trace.worktree_id.slice(-8) : trace.project_name));
    tab.addEventListener("click", () => selectTrace(trace));
    tab.addEventListener("keydown", (event) => {
      let next: number;
      switch (event.key) {
        case "ArrowLeft": next = (index - 1 + active.length) % active.length; break;
        case "ArrowRight": next = (index + 1) % active.length; break;
        case "Home": next = 0; break;
        case "End": next = active.length - 1; break;
        default: return;
      }
      event.preventDefault();
      const target = active[next];
      if (target) selectTrace(target);
    });
    tabs.append(tab);
  }
  return tabs;
}

async function copySession(id: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(id);
    feedback("已复制 Session ID");
  } catch {
    // Some hosts sandbox clipboard-write. Leave the ID selected for manual copy.
    const input = document.getElementById("session-id");
    if (!(input instanceof HTMLInputElement) || input.value !== id) {
      feedback("无法复制刚才的 Session ID。", "error");
      return;
    }
    input.focus();
    input.select();
    try {
      if (document.execCommand("copy")) {
        feedback("已复制 Session ID");
        return;
      }
    } catch {
      // Selection remains available when browser policy blocks programmatic copy.
    }
    feedback("已选中 Session ID。按 Ctrl+C 或 ⌘C 复制。", "notice");
  }
}

async function cancel(trace: TurnTrace): Promise<void> {
  const id = trace.job_id;
  if (!id || pendingCancellation.has(id)) return;
  pendingCancellation.add(id);
  feedback();
  render();
  try {
    await monitor.call("agent_cancel_task", { job_id: id, provider: trace.provider });
    feedback("已请求取消任务");
    monitor.refresh();
  } catch {
    pendingCancellation.delete(id);
    feedback("暂时无法取消任务，请重试。", "error");
    render();
  }
}

function renderIdentity(trace: TurnTrace): HTMLElement {
  const row = el("div", "identity");
  const actions = el("div", "identity-actions");
  if (trace.thread_id) {
    const id = trace.thread_id;
    const field = el("div", "identity-field");
    const label = el("label", "trace-caption", "Session ID");
    label.htmlFor = "session-id";
    const input = el("input");
    input.id = "session-id";
    input.value = id;
    input.readOnly = true;
    input.title = id;
    input.setAttribute("aria-label", "Session ID");
    const copy = el("button", "button ghost", "复制 ID");
    copy.type = "button";
    copy.id = "copy-id";
    copy.prepend(icon("copy"));
    copy.addEventListener("click", () => void copySession(id));
    field.append(label, input);
    row.append(field);
    actions.append(copy);
  }
  if (trace.status === "running" && trace.job_id) {
    const pending = pendingCancellation.has(trace.job_id);
    const button = el("button", "button danger", pending ? "取消中" : "取消任务");
    button.type = "button";
    button.id = "cancel-job";
    button.disabled = pending;
    button.prepend(icon(pending ? "loading" : "stop"));
    button.addEventListener("click", () => void cancel(trace));
    actions.append(button);
  }
  row.append(actions);
  return row;
}

function render(): void {
  const active = snapshot?.active_traces ?? [];
  const selected = active.find((trace) => trace.trace_id === selectedTraceId);
  if (!selected) selectedTraceId = undefined;
  const trace = selected ?? active[0] ?? snapshot?.latest_trace;
  if (!trace) {
    mount.replaceChildren(empty("暂无调用链路", "发起一次 Agent 任务后，这里会显示执行进度。", "trace"));
    return;
  }
  const card = el("article", "trace-card");
  const showTabs = active.length > 1 && active.some((entry) => entry.isolated_worktree || entry.worktree_id);
  if (showTabs) {
    card.id = "active-trace-detail";
    card.tabIndex = 0;
    card.setAttribute("role", "tabpanel");
    card.setAttribute("aria-labelledby", traceTabId(trace));
  }
  const header = el("header", "trace-head");
  const tags = el("div", "inline");
  const project = el("span", "pill trace-project", trace.project_name);
  project.prepend(icon("folder"));
  project.title = trace.project_path;
  tags.append(project, providerPill(trace.provider));
  if (trace.model) tags.append(el("span", "pill", trace.model));
  if (trace.reasoning_effort) {
    const effort = el("span", "pill", trace.reasoning_effort);
    effort.title = "推理等级";
    tags.append(effort);
  }
  header.append(tags, statusPill(trace.status));
  card.append(header);
  const worktree = worktreePill(trace);
  if (worktree) card.append(worktree);
  card.append(stageLine(trace));
  const now = detailSection("当前任务");
  const caption = [trace.phase ? phaseName(trace.phase) : undefined, trace.tool, duration(trace.elapsed_ms)].filter(Boolean).join(" · ");
  now.append(el("p", "trace-caption", caption));
  if (trace.prompt_preview) now.append(el("p", "prompt", trace.prompt_preview));
  if (trace.error) now.append(el("p", "notice", trace.error));
  card.append(now, stepList(trace.steps), fileList(trace.changed_files, {
    diff: trace.diff_stat,
    key: `diff:${trace.trace_id}`,
    filesTruncated: trace.changed_files_truncated,
    diffTruncated: trace.diff_stat_truncated,
  }));
  if (trace.thread_id || (trace.status === "running" && trace.job_id)) card.append(renderIdentity(trace));
  const previousTabs = mount.querySelector(".trace-tabs");
  const focused = document.activeElement;
  const restoreTabFocus = previousTabs?.contains(focused);
  const scrollLeft = previousTabs?.scrollLeft ?? 0;
  const tabs = showTabs ? renderTraceTabs(active, trace) : undefined;
  replaceKeepingDetails(mount, ...(tabs ? [tabs, card] : [card]));
  if (tabs) tabs.scrollLeft = scrollLeft;
  if (restoreTabFocus && !mount.contains(document.activeElement)) {
    if (tabs) focusTraceTab(trace);
    else {
      card.tabIndex = -1;
      card.focus({ preventScroll: true });
    }
  }
}

mount.append(empty("等待链路数据", "正在连接宿主并读取最近的调用。", "loading"));

const monitor = createMonitor({
  name: "AGY Leader · Trace",
  limit: 24,
  overviewIncludesArchived: true,
  initialQuery: { archived: "all" },
  onSnapshot(next) {
    const active = new Set(next.active_traces.map((trace) => trace.job_id));
    if (next.summary.active_count <= next.active_traces.length) {
      for (const id of pendingCancellation) if (!active.has(id)) pendingCancellation.delete(id);
    }
    snapshot = next;
    render();
  },
  onConnection(state) {
    renderConnection(state);
    if (!snapshot && state !== "connecting" && state !== "live") {
      mount.replaceChildren(empty("暂无链路数据", "连接宿主后，执行进度会自动出现在这里。", "trace"));
    }
  },
});
