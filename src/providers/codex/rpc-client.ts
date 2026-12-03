import type { Subprocess } from "bun";
import { nonempty, record } from "./discovery.ts";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_FRAME_CHARS = 32 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 512;
const STOP_GRACE_MS = 500;

type CodexProcess = Subprocess<"pipe", "pipe", "pipe">;

interface PendingRequest {
  method: string;
  timer: ReturnType<typeof setTimeout>;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export interface CodexAccountStatus {
  authenticated: boolean;
  authRequired: boolean;
  authMode?: string;
}

export class CodexRpcError extends Error {
  constructor(readonly method: string, readonly code: number | undefined, message: string) {
    super(`Codex ${method}: ${message}`);
    this.name = "CodexRpcError";
  }
}

export class CodexRpcTimeoutError extends Error {
  constructor(readonly method: string, readonly timeoutMs: number) {
    super(`Codex ${method} request timed out after ${timeoutMs} ms.`);
    this.name = "CodexRpcTimeoutError";
  }
}

export interface CodexAppServerClientOptions {
  command: string[];
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
}

interface ThreadListener {
  notification(method: string, params: Record<string, unknown>): void;
  disconnected(error: Error): void;
}

export function codexChildEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  if (env.CODEX_ALLOW_API_KEY !== "1") {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "OPENAI_API_KEY" || key.toUpperCase() === "CODEX_API_KEY") delete env[key];
    }
  }
  return env;
}

/** A lease on one process generation. Requests on a lost lease never reach its replacement. */
export class CodexConnection {
  readonly #pending = new Map<number, PendingRequest>();
  readonly #listeners = new Map<string, Set<ThreadListener>>();
  readonly #process: CodexProcess;
  readonly #requestTimeoutMs: number;
  #nextId = 1;
  #closedError?: Error;
  #terminating?: Promise<void>;
  #account?: CodexAccountStatus;

  constructor(command: string[], env: NodeJS.ProcessEnv, requestTimeoutMs: number) {
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#process = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
    // Drain stderr without buffering or exposing potentially sensitive CLI diagnostics.
    void this.#drainStderr();
    void this.#readStdout();
    void this.#process.exited.then((code) => {
      this.#close(new Error(`Codex app-server exited with code ${code}.`));
    }, () => this.#close(new Error("Codex app-server process failed.")));
  }

  get closed(): boolean {
    return this.#closedError !== undefined;
  }

  get account(): CodexAccountStatus {
    if (!this.#account) throw this.#closedError ?? new Error("Codex app-server has not initialized.");
    return this.#account;
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      clientInfo: { name: "agy_leader", title: "AGY Leader", version: "0.3.0" },
      capabilities: null,
    });
    this.#write({ method: "initialized" });
    await this.readAccount();
  }

  async readAccount(): Promise<CodexAccountStatus> {
    const reply = record(await this.request("account/read", { refreshToken: false }));
    if (!reply || typeof reply.requiresOpenaiAuth !== "boolean" || !("account" in reply)) {
      throw new Error("Codex account/read returned an invalid account status.");
    }
    const authMode = nonempty(record(reply.account)?.type);
    this.#account = {
      authenticated: authMode !== undefined,
      authRequired: reply.requiresOpenaiAuth,
      authMode,
    };
    return this.#account;
  }

  request(method: string, params?: object, timeoutMs = this.#requestTimeoutMs): Promise<unknown> {
    if (this.#closedError) return Promise.reject(this.#closedError);
    if (this.#pending.size >= MAX_PENDING_REQUESTS) return Promise.reject(new Error("Codex app-server request limit reached."));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CodexRpcTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.#pending.set(id, { method, timer, resolve, reject });
      try {
        this.#write({ id, method, params });
      } catch {
        void this.terminate(new Error("Could not write to Codex app-server stdin."));
      }
    });
  }

  subscribe(threadId: string, listener: ThreadListener): () => void {
    if (this.#closedError) throw this.#closedError;
    let listeners = this.#listeners.get(threadId);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(threadId, listeners);
    }
    const subscribed = listeners;
    subscribed.add(listener);
    return () => {
      subscribed.delete(listener);
      if (!subscribed.size && this.#listeners.get(threadId) === subscribed) this.#listeners.delete(threadId);
    };
  }

  terminate(error = new Error("Codex app-server connection closed.")): Promise<void> {
    this.#close(error);
    this.#terminating ??= this.#stopProcess();
    return this.#terminating;
  }

  async #stopProcess(): Promise<void> {
    try {
      const ended = this.#process.stdin.end();
      if (typeof ended !== "number") void ended.catch(() => undefined);
    } catch { /* Pipe already closed. */ }
    if (this.#process.exitCode !== null) return;
    try { this.#process.kill("SIGTERM"); } catch { /* Process already exited. */ }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const terminated = await Promise.race([
        this.#process.exited.then(() => true, () => true),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), STOP_GRACE_MS); }),
      ]);
      if (!terminated) {
        try { this.#process.kill("SIGKILL"); } catch { /* Process already exited. */ }
        await this.#process.exited.catch(() => undefined);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  #close(error: Error): void {
    if (this.#closedError) return;
    this.#closedError = error;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    const listeners = [...this.#listeners.values()];
    this.#listeners.clear();
    for (const thread of listeners) {
      for (const listener of thread) listener.disconnected(error);
    }
  }

  #write(frame: object): void {
    if (this.#closedError) throw this.#closedError;
    const stdin = this.#process.stdin;
    this.#watchPipe(stdin.write(`${JSON.stringify(frame)}\n`));
    this.#watchPipe(stdin.flush());
  }

  #watchPipe(result: number | Promise<number>): void {
    if (typeof result !== "number") {
      void result.catch(() => {
        if (!this.closed) void this.terminate(new Error("Could not write to Codex app-server stdin."));
      });
    }
  }

  async #drainStderr(): Promise<void> {
    const reader = this.#process.stderr.getReader();
    try {
      while (!(await reader.read()).done) { /* Drain to keep the subprocess writable. */ }
    } catch {
      // A closed stderr stream should not affect active RPC calls.
    } finally {
      reader.releaseLock();
    }
  }

  async #readStdout(): Promise<void> {
    const reader = this.#process.stdout.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let remainder = "";
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        const data = remainder + decoder.decode(value, { stream: true });
        let beginning = 0;
        for (let end = data.indexOf("\n"); end !== -1; end = data.indexOf("\n", beginning)) {
          this.#acceptLine(data.slice(beginning, end));
          beginning = end + 1;
        }
        remainder = data.slice(beginning);
        if (remainder.length > MAX_FRAME_CHARS) throw new Error("Codex app-server response exceeded the frame limit.");
      }
      if (!this.closed) {
        const final = remainder + decoder.decode();
        if (final) this.#acceptLine(final);
        void this.terminate(new Error("Codex app-server stdout closed."));
      }
    } catch {
      if (!this.closed) void this.terminate(new Error("Codex app-server emitted invalid JSONL or its stdout pipe failed."));
    } finally {
      reader.releaseLock();
    }
  }

  #acceptLine(line: string): void {
    if (line.length > MAX_FRAME_CHARS) throw new Error("Codex app-server response exceeded the frame limit.");
    if (!line.trim()) return;
    const frame = record(JSON.parse(line));
    if (!frame) throw new Error("Expected a Codex JSON-RPC object.");
    const method = nonempty(frame.method);
    if (typeof frame.id === "number" || typeof frame.id === "string") {
      if (method) {
        this.#write({ id: frame.id, error: { code: -32601, message: "Method not supported by the MCP bridge" } });
      } else if (typeof frame.id === "number") {
        this.#resolveRequest(frame.id, frame);
      }
      return;
    }
    const params = record(frame.params);
    if (method === "account/updated" && this.#account && params && "authMode" in params) {
      const authMode = nonempty(params.authMode);
      this.#account = { ...this.#account, authenticated: authMode !== undefined, authMode };
    }
    const threadId = nonempty(params?.threadId);
    if (!method || !threadId || !params) return;
    const listeners = this.#listeners.get(threadId);
    if (!listeners) return;
    for (const listener of listeners) listener.notification(method, params);
  }

  #resolveRequest(id: number, frame: Record<string, unknown>): void {
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if ("error" in frame) {
      const error = record(frame.error);
      const code = typeof error?.code === "number" ? error.code : undefined;
      pending.reject(new CodexRpcError(pending.method, code, nonempty(error?.message)?.slice(0, 1024) ?? "RPC error"));
    } else if ("result" in frame) {
      pending.resolve(frame.result);
    } else {
      pending.reject(new Error("Codex app-server returned a response without a result or error."));
    }
  }
}

/** Open one app-server per client and reconnect lazily after an exit. */
export class CodexAppServerClient {
  readonly #options: CodexAppServerClientOptions;
  #session?: CodexConnection;
  #connecting?: Promise<CodexConnection>;
  #stopping?: Promise<void>;
  #disposed = false;
  #generation = 0;

  constructor(options: CodexAppServerClientOptions) {
    this.#options = { ...options, command: [...options.command] };
  }

  connect(): Promise<CodexConnection> {
    if (this.#disposed) return Promise.reject(new Error("Codex app-server client is disposed."));
    if (this.#connecting) return this.#connecting;
    if (this.#session && !this.#session.closed) return Promise.resolve(this.#session);

    const connecting = this.#connect(this.#generation);
    this.#connecting = connecting;
    const clear = () => {
      if (this.#connecting === connecting) this.#connecting = undefined;
    };
    void connecting.then(clear, clear);
    return connecting;
  }

  async #connect(generation: number): Promise<CodexConnection> {
    if (this.#stopping) await this.#stopping;
    if (this.#disposed || generation !== this.#generation) throw new Error("Codex app-server was reset.");
    if (this.#session) await this.#session.terminate();
    if (this.#disposed || generation !== this.#generation) throw new Error("Codex app-server was reset.");

    const env = codexChildEnvironment(this.#options.env ?? process.env);
    const session = new CodexConnection(this.#options.command, env, this.#options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.#session = session;
    try {
      await session.initialize();
      if (session.closed) throw new Error("Codex app-server exited during its handshake.");
      return session;
    } catch (error) {
      await session.terminate();
      throw error;
    }
  }

  async request(method: string, params?: object): Promise<unknown> {
    return (await this.connect()).request(method, params);
  }

  reset(): Promise<void> {
    ++this.#generation;
    this.#connecting = undefined;
    if (this.#session) {
      this.#stopping = this.#session.terminate(new Error("Codex app-server was reset."));
      this.#session = undefined;
    }
    return this.#stopping ?? Promise.resolve();
  }

  dispose(): Promise<void> {
    this.#disposed = true;
    return this.reset();
  }
}
