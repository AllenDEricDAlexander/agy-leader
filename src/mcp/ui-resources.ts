import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { fileURLToPath } from "node:url";

export const UI_RESOURCES = {
  sidebar: "ui://agy-leader/sidebar.html",
  dashboard: "ui://agy-leader/dashboard.html",
} as const;

const files = {
  sidebar: fileURLToPath(new URL("../../ui/dist/sidebar.html", import.meta.url)),
  dashboard: fileURLToPath(new URL("../../ui/dist/dashboard.html", import.meta.url)),
};

export async function getUiBuildStatus() {
  async function status(path: string) {
    const file = Bun.file(path);
    return { built: await file.exists() && file.size > 0, path };
  }
  const [sidebar, dashboard] = await Promise.all([status(files.sidebar), status(files.dashboard)]);
  return { sidebar, dashboard };
}

export function registerUiResources(server: McpServer): void {
  for (const key of ["sidebar", "dashboard"] as const) {
    const uri = UI_RESOURCES[key];
    const ui = { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } };
    registerAppResource(server, key === "sidebar" ? "AGY Leader · Trace" : "AGY Leader · Monitor", uri, {
      description: key === "sidebar" ? "Live MCP agent call chain" : "Local Project and Session trace dashboard",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui },
    }, async () => {
      const file = Bun.file(files[key]);
      if (!(await file.exists())) throw new Error("MCP App assets are missing. Run bun run build:ui from the AGY Leader repository root.");
      return { contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await file.text(), _meta: { ui } }] };
    });
  }
}
