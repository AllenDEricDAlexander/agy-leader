import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ui = new URL("../ui/", import.meta.url);
const assets = new URL("../assets/", import.meta.url);
const views = {
  sidebar: "icon-trace.png",
  dashboard: "icon-app.png",
} as const;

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
const documents = await Promise.all(Object.entries(views).map(async ([view, icon]) => {
  const [template, script, iconBytes] = await Promise.all([
    Bun.file(new URL(`src/${view}.html`, ui)).text(),
    bundle(`${view}.ts`),
    Bun.file(new URL(icon, assets)).arrayBuffer(),
  ]);
  if (!["<!-- app-styles -->", "<!-- app-script -->", "{{brand-icon}}"].every((marker) => template.includes(marker))) {
    throw new Error(`Missing inline asset markers for ${view}`);
  }
  const html = template
    .replace("{{brand-icon}}", `data:image/png;base64,${Buffer.from(iconBytes).toString("base64")}`)
    .replace("<!-- app-styles -->", () => `<style>${escapeClosingTag(style, "style")}</style>`)
    .replace("<!-- app-script -->", () => `<script>${escapeClosingTag(script, "script")}</script>`);
  return { view, html };
}));
await mkdir(new URL("dist/", ui), { recursive: true });
await Promise.all(documents.map(({ view, html }) => Bun.write(new URL(`dist/${view}.html`, ui), html)));
console.log("Built ui/dist/sidebar.html and ui/dist/dashboard.html");
