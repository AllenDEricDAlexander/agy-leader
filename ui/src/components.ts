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

const iconPaths = {
  back: "m11 5-7 7 7 7M4 12h16",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  folder: "M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z",
  layers: "m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5",
  network: "M12 7v5M5 17v-5h14v5M9 3h6v4H9V3ZM2 17h6v4H2v-4Zm14 0h6v4h-6v-4Z",
  check: "m5 12 4 4L19 6",
  clock: "M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z",
  close: "m6 6 12 12M6 18 18 6",
  reset: "M3 10a9 9 0 1 1 2 8M3 4v6h6",
  chevron: "m6 9 6 6 6-6",
  copy: "M9 9h12v12H9V9ZM15 9V3H3v12h6",
  stop: "M7 7h10v10H7V7Z",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
  diagnostic: "m9 3-6 9h7l-1 9 12-13h-8l2-5H9Z",
  trace: "M4 5h6l4 14h6M4 19h5l6-14h5",
  loading: "M21 12a9 9 0 1 1-9-9",
  archive: "M3 5h18v4H3V5Zm2 4v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9m-9 4h4",
  unarchive: "M3 5h18v4H3V5Zm2 4v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9m-7 8v-5m0 0-2.5 2.5M12 12l2.5 2.5",
} as const;

export type IconName = keyof typeof iconPaths;

/** Fixed local paths keep icon construction independent of provider content. */
export function icon(name: IconName, size = 14): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", iconPaths[name]);
  svg.append(path);
  return svg;
}

const providerNames: Record<string, string> = { codex: "Codex", "claude-code": "Claude Code" };
const statusNames: Record<TraceStatus, string> = { running: "运行中", completed: "已完成", failed: "失败", cancelled: "已取消" };
const phaseNames: Record<Phase, string> = { connecting: "连接中", thinking: "思考中", coding: "编辑中", executing: "执行中", completed: "已完成", failed: "失败" };
const stageNames: Record<TraceStageName, string> = { agy_dispatch: "AGY 派发", mcp_prepare: "MCP 调度", cli_execute: "CLI 执行", audit_return: "Git 回传" };
const stageStates: Record<TraceStageStatus, string> = { pending: "待执行", active: "运行中", done: "已完成", failed: "失败", cancelled: "已取消" };
const number = new Intl.NumberFormat("zh-CN");
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const compactClock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
const compactDate = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });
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

export function compactTimeLabel(ts: number): HTMLTimeElement {
  const date = new Date(ts);
  if (Number.isNaN(date.valueOf())) return el("time", "", "—");
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const entry = el("time", "", (sameDay ? compactClock : compactDate).format(date));
  entry.dateTime = date.toISOString();
  entry.title = dateTime.format(date);
  return entry;
}

export function statusPill(value: TraceStatus): HTMLElement {
  const pill = el("span", "pill pill-dot", statusNames[value]);
  pill.dataset.status = value;
  return pill;
}

export function providerPill(value: string): HTMLElement {
  const pill = el("span", "pill provider", providerName(value));
  pill.dataset.provider = value;
  return pill;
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

export function empty(title: string, hint?: string, kind: "folder" | "layers" | "trace" | "loading" = "trace"): HTMLElement {
  const box = el("div", "empty");
  box.dataset.kind = kind;
  const visual = el("span", "empty-icon");
  visual.append(icon(kind, 20));
  box.append(visual, el("strong", "", title));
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
    if (timing.status === "done") dot.append(icon("check", 9));
    if (timing.status === "failed") dot.append(icon("close", 9));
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
