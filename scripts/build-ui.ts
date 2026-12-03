import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ui = new URL("../ui/", import.meta.url);
const views = ["sidebar", "dashboard"] as const;

async function bundle(entry: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(new URL(`src/${entry}`, ui))],
    target: "browser",
    format: "iife",
    minify: true,
    drop: ["console.debug"],
  });
  if (!result.success) throw new Error(`Cannot bundle ${entry}: ${result.logs.join("\n")}`);
  if (result.outputs.length !== 1 || !result.outputs[0]) {
    throw new Error(`Expected one inline bundle for ${entry}`);
  }
  return result.outputs[0].text();
}

function escapeClosingTag(source: string, tag: "script" | "style"): string {
  return source.replace(new RegExp(`</${tag}`, "gi"), (match) => match.replace("/", "\\/"));
}

const style = await bundle("monitor.css");
const documents = await Promise.all(views.map(async (view) => {
  const [template, script] = await Promise.all([
    Bun.file(new URL(`src/${view}.html`, ui)).text(),
    bundle(`${view}.ts`),
  ]);
  if (!template.includes("<!-- app-styles -->") || !template.includes("<!-- app-script -->")) {
    throw new Error(`Missing inline asset markers for ${view}`);
  }
  return template
    .replace("<!-- app-styles -->", () => `<style>${escapeClosingTag(style, "style")}</style>`)
    .replace("<!-- app-script -->", () => `<script>${escapeClosingTag(script, "script")}</script>`);
}));
await mkdir(new URL("dist/", ui), { recursive: true });
await Promise.all(views.map((view, index) => Bun.write(new URL(`dist/${view}.html`, ui), documents[index]!)));
console.log("Built ui/dist/sidebar.html and ui/dist/dashboard.html");
