import { fileURLToPath } from "node:url";

const wasmPack = Bun.which("wasm-pack");
const cargo = Bun.which("cargo");
if (!wasmPack || !cargo) {
  console.error(`Missing WASM build tools: ${[!cargo && "cargo", !wasmPack && "wasm-pack"].filter(Boolean).join(", ")}. Install Rust/Cargo, then run cargo install wasm-pack and retry bun run build:wasm. The bridge can use TypeScript until then.`);
  process.exit(1);
}

const root = fileURLToPath(new URL("../", import.meta.url));
const output = fileURLToPath(new URL("../src/wasm", import.meta.url));

const child = Bun.spawn([
  wasmPack, "build", "crates/accel-wasm", "--target", "web", "--out-dir", output,
  "--out-name", "accel_wasm", "--release",
], { cwd: root, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exitCode = await child.exited;
