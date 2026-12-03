import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  hashBytes, initializeAccelerator, isWasmActive, parseNdjsonBatch, truncateUtf8Bytes, typescriptAccelerator,
} from "../src/core/accelerator.ts";

const encoder = new TextEncoder();
const vectors = [
  ["", "da39a3ee5e6b4b0d3255bfef95601890afd80709"],
  ["abc", "a9993e364706816aba3e25717850c26c9cd0d89d"],
] as const;

test("TypeScript accelerator fingerprints binary and text inputs consistently", () => {
  for (const [input, digest] of vectors) {
    expect(typescriptAccelerator.hashBytes(encoder.encode(input))).toBe(digest);
  }
  expect(typescriptAccelerator.hashBytes(new Uint8Array([0, 255, 10, 127])))
    .not.toBe(typescriptAccelerator.hashBytes(new Uint8Array([0, 255, 10, 126])));
});

test("TypeScript truncation handles UTF-8 boundaries, zero and lone surrogates", () => {
  const truncate = typescriptAccelerator.truncateUtf8Bytes;
  expect(truncate("A中🦀B", 0)).toBe("");
  expect(truncate("A中🦀B", 3)).toBe("A");
  expect(truncate("A中🦀B", 7)).toBe("A中");
  expect(truncate("A中🦀B", 8)).toBe("A中🦀");
  expect(truncate("A中🦀B", Number.POSITIVE_INFINITY)).toBe("A中🦀B");
  expect(truncate("\uFEFF\uD800中", 6)).toBe("\uFEFF\uFFFD");
});

test("NDJSON ignores blank lines, preserves JSON values and reports malformed physical lines", () => {
  const parse = typescriptAccelerator.parseNdjsonBatch;
  expect(parse("\r\n {\"text\":\"本地\"}\r\n\t\n[1,2]\nnull\ntrue")).toEqual([
    { text: "本地" }, [1, 2], null, true,
  ]);
  expect(() => parse("{}\n \n1,2")).toThrow(new SyntaxError("Invalid NDJSON at line 3"));
});

test("accelerator loader activates real artifacts when available and preserves fallback parity", async () => {
  const [glueExists, wasmExists] = await Promise.all(["accel_wasm.js", "accel_wasm_bg.wasm"].map((name) =>
    Bun.file(fileURLToPath(new URL(`../src/wasm/${name}`, import.meta.url))).exists()
  ));
  const firstInitialization = initializeAccelerator();
  expect(initializeAccelerator()).toBe(firstInitialization);
  await firstInitialization;
  expect(isWasmActive()).toBe(Boolean(glueExists && wasmExists));

  const bytes = new Uint8Array([0, 255, 10, 127]);
  expect(hashBytes(bytes)).toBe(typescriptAccelerator.hashBytes(bytes));
  for (const limit of [-1, 0, 3, 4, 7, 8, 9, 12, Number.POSITIVE_INFINITY]) {
    const text = "A中🦀\uD800\uFEFFB";
    expect(truncateUtf8Bytes(text, limit)).toBe(typescriptAccelerator.truncateUtf8Bytes(text, limit));
  }
  const batch = '{"__proto__":{"x":1},"value":"\\ud800"}\r\n\t\n[null,1e309,9007199254740993]\n';
  expect(parseNdjsonBatch(batch)).toEqual(typescriptAccelerator.parseNdjsonBatch(batch));
  expect(() => parseNdjsonBatch("{}\n[1,]")).toThrow(new SyntaxError("Invalid NDJSON at line 2"));
});
