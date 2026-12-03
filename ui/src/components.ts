import type { TraceStageName, TraceStageStatus, TraceStatus, TurnTrace } from "../../src/core/trace-types.ts";
import type { Phase, Step } from "../../src/core/types.ts";
import type { Connection } from "./monitor.ts";

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element ${id}`);
  return node as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const providerNames: Record<string, string> = { codex: "Codex", "claude-code": "Claude Code" };
const statusNames: Record<TraceStatus, string> = { running: "运行中", completed: "已完成", failed: "失败", cancelled: "已取消" };
const phaseNames: Record<Phase, string> = { connecting: "连接中", thinking: "思考中", coding: "编辑中", executing: "执行中", completed: "已完成", failed: "失败" };
const stageNames: Record<TraceStageName, string> = { agy_dispatch: "AGY 派发", mcp_prepare: "MCP 调度", cli_execute: "CLI 执行", audit_return: "Git 回传" };
const stageStates: Record<TraceStageStatus, string> = { pending: "待执行", active: "运行中", done: "已完成", failed: "失败", cancelled: "已取消" };
const number = new Intl.NumberFormat("zh-CN");
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dateTime = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function providerName(id: string): string { return Object.hasOwn(providerNames, id) ? providerNames[id]! : id; }
export function phaseName(phase: Phase): string { return phaseNames[phase]; }
export function count(n: number): string { return number.format(n); }

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.floor(ms / 1000);
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)} h ${Math.floor(seconds / 60) % 60} m`;
  return `${Math.floor(seconds / 60)} m ${seconds % 60} s`;
}

export function timeLabel(ts: number, short = false): HTMLTimeElement {
  const date = new Date(ts);
  if (Number.isNaN(date.valueOf())) return el("time", "", "—");
  const entry = el("time", "", (short ? clock : dateTime).format(date));
  entry.dateTime = date.toISOString();
  return entry;
}

export function statusPill(value: TraceStatus): HTMLElement {
  const pill = el("span", "pill pill-dot", statusNames[value]);
  pill.dataset.status = value;
  return pill;
}

export function providerPill(value: string): HTMLElement {
  return el("span", "pill provider", providerName(value));
}

export function worktreePill(trace: Pick<TurnTrace, "isolated_worktree" | "worktree_id">): HTMLElement | undefined {
  if (!trace.isolated_worktree && !trace.worktree_id) return undefined;
  const pill = el("span", "pill worktree", "Worktree");
  if (trace.worktree_id) {
    pill.append(el("code", "", trace.worktree_id));
    pill.title = trace.worktree_id;
  }
  return pill;
}

export function empty(title: string, hint?: string): HTMLElement {
  const box = el("div", "empty");
  box.append(el("strong", "", title));
  if (hint) box.append(el("p", "", hint));
  return box;
}

export function renderConnection(state: Connection): void {
  const labels: Record<Connection, string> = { connecting: "连接中", live: "实时更新", stale: "更新中断", unavailable: "未连接" };
  const messages: Partial<Record<Connection, string>> = {
    stale: "无法刷新链路，正在重试。",
    unavailable: "请从支持 MCP Apps 的宿主打开此面板。",
  };
  const connection = byId("connection");
  connection.textContent = labels[state];
  connection.dataset.state = state;
  const notice = byId("notice");
  const text = messages[state];
  notice.textContent = text ?? "";
  notice.hidden = text === undefined;
  notice.dataset.kind = state === "stale" ? "error" : "notice";
}

export function feedback(text?: string, kind = "success"): void {
  const message = byId("action-message");
  message.hidden = text === undefined;
  message.textContent = text ?? "";
  message.dataset.kind = kind;
}

export function stageLine(trace: TurnTrace): HTMLOListElement {
  const line = el("ol", "stages");
  line.setAttribute("aria-label", "四阶段调用链路");
  for (const stage of Object.keys(stageNames) as TraceStageName[]) {
    const timing = trace.stages[stage];
    const label = stage === "cli_execute" ? providerName(trace.provider) : stageNames[stage];
    const item = el("li", "stage");
    item.dataset.state = timing.status;
    const elapsed = timing.status === "pending" ? "—" : duration(timing.elapsed_ms);
    item.setAttribute("aria-label", `${label}，${stageStates[timing.status]}，${elapsed}`);
    item.title = stageStates[timing.status];
    if (trace.active_stage === stage) item.setAttribute("aria-current", "step");
    const dot = el("span", "stage-dot");
    dot.setAttribute("aria-hidden", "true");
    item.append(dot, el("span", "stage-label", label), el("span", "duration", elapsed));
    line.append(item);
  }
  return line;
}

export function detailSection(heading: string): HTMLElement {
  const node = el("section");
  node.append(el("h3", "", heading));
  return node;
}

export function stepList(steps: Step[]): HTMLElement {
  const section = detailSection("关键步骤");
  if (!steps.length) {
    section.append(el("p", "trace-caption", "暂无步骤"));
    return section;
  }
  const list = el("ol", "steps");
  for (const step of steps) {
    const item = el("li");
    item.append(el("span", "", step.label), timeLabel(step.ts, true));
    list.append(item);
  }
  section.append(list);
  return section;
}

export function fileList(files: string[], options: {
  diff?: string;
  key?: string;
  filesTruncated?: boolean;
  diffTruncated?: boolean;
} = {}): HTMLElement {
  const section = detailSection(`改动文件 · ${count(files.length)}${options.filesTruncated ? "+" : ""}`);
  if (files.length) {
    const list = el("ul", "files");
    for (const path of files) {
      const item = el("li");
      item.append(el("code", "", path));
      list.append(item);
    }
    section.append(list);
  }
  if (options.diff) {
    const details = el("details", "file-details");
    if (options.key) details.dataset.disclosure = options.key;
    details.append(el("summary", "", options.diffTruncated ? "Git diff 统计（部分）" : "Git diff 统计"), el("pre", "", options.diff));
    section.append(details);
  }
  return section;
}

export function replaceKeepingFocus(container: Element, ...children: Node[]): void {
  const focused = document.activeElement;
  const restoreId = focused?.id && container.contains(focused) ? focused.id : undefined;
  const selection = restoreId && focused instanceof HTMLInputElement
    ? [focused.selectionStart, focused.selectionEnd] as const
    : undefined;
  container.replaceChildren(...children);
  const replacement = restoreId ? document.getElementById(restoreId) : undefined;
  if (replacement && container.contains(replacement)) {
    replacement.focus({ preventScroll: true });
    if (replacement instanceof HTMLInputElement && selection?.[0] != null && selection[1] != null) {
      replacement.setSelectionRange(...selection);
    }
  }
}

export function replaceKeepingDetails(container: Element, ...children: Node[]): void {
  const opened = new Set(Array.from(container.querySelectorAll<HTMLDetailsElement>("details[open][data-disclosure]"), (node) => node.dataset.disclosure));
  for (const child of children) {
    if (!(child instanceof Element)) continue;
    if (child instanceof HTMLDetailsElement) child.open = opened.has(child.dataset.disclosure);
    for (const node of child.querySelectorAll<HTMLDetailsElement>("details[data-disclosure]")) {
      node.open = opened.has(node.dataset.disclosure);
    }
  }
  replaceKeepingFocus(container, ...children);
}
