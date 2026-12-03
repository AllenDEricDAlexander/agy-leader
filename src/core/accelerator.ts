import { readFile } from "node:fs/promises";

interface Accelerator {
  hashBytes(data: Uint8Array): string;
  truncateUtf8Bytes(input: string, maxBytes: number): string;
  parseNdjsonBatch(chunk: string): unknown[];
}

interface WasmModule {
  default(options: { module_or_path: Uint8Array }): Promise<unknown>;
  hash_bytes(data: Uint8Array): string;
  truncate_utf8_bytes(input: string, maxBytes: number): string;
  parse_ndjson_batch(chunk: string): unknown[];
}

const encoder = new TextEncoder();
const maxWasmByteLimit = 0xffff_ffff;

function normalizeLimit(maxBytes: number): number {
  return maxBytes > 0 ? Math.min(maxWasmByteLimit, Math.floor(maxBytes)) : 0;
}

export const typescriptAccelerator: Accelerator = {
  hashBytes(data) {
    return new Bun.CryptoHasher("sha1").update(data).digest("hex");
  },
  truncateUtf8Bytes(input, maxBytes) {
    const limit = normalizeLimit(maxBytes);
    if (limit === 0) return "";
    // Each UTF-16 code unit contributes at most three UTF-8 bytes.
    if (limit >= input.length * 3) return input.toWellFormed();
    const { read } = encoder.encodeInto(input, new Uint8Array(limit));
    return input.slice(0, read).toWellFormed();
  },
  parseNdjsonBatch(chunk) {
    const result: unknown[] = [];
    for (const [index, raw] of chunk.toWellFormed().split("\n").entries()) {
      const line = raw.replace(/^[ \t\r]+|[ \t\r]+$/g, "");
      if (!line) continue;
      try {
        result.push(JSON.parse(line));
      } catch {
        throw new SyntaxError(`Invalid NDJSON at line ${index + 1}`);
      }
    }
    return result;
  },
};

let accelerator = typescriptAccelerator;
let initialization: Promise<void> | undefined;

export function initializeAccelerator(): Promise<void> {
  initialization ??= loadWasm();
  return initialization;
}

async function loadWasm(): Promise<void> {
  try {
    const glueUrl = new URL("../wasm/accel_wasm.js", import.meta.url);
    const wasmUrl = new URL("../wasm/accel_wasm_bg.wasm", import.meta.url);
    // Local bytes avoid fetch(file:) and the generated glue is optional at build time.
    const bytes = await readFile(wasmUrl);
    const wasm = await import(glueUrl.href) as Partial<WasmModule>;
    if (typeof wasm.default !== "function" || typeof wasm.hash_bytes !== "function" ||
        typeof wasm.truncate_utf8_bytes !== "function" || typeof wasm.parse_ndjson_batch !== "function") {
      throw new Error("WASM accelerator exports do not match the bridge");
    }
    await wasm.default({ module_or_path: bytes });
    accelerator = {
      hashBytes: wasm.hash_bytes,
      truncateUtf8Bytes: wasm.truncate_utf8_bytes,
      parseNdjsonBatch: wasm.parse_ndjson_batch,
    };
  } catch {
    console.error("[agy-leader] WASM accelerator unavailable. Using TypeScript. Run bun run build:wasm to generate it.");
  }
}

export function isWasmActive(): boolean {
  return accelerator !== typescriptAccelerator;
}

export function hashBytes(data: Uint8Array): string {
  return accelerator.hashBytes(data);
}

export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  return accelerator.truncateUtf8Bytes(input, normalizeLimit(maxBytes));
}

export function parseNdjsonBatch(chunk: string): unknown[] {
  return accelerator.parseNdjsonBatch(chunk);
}
