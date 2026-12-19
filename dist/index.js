#!/usr/bin/env node
// MCP-сервер SeeParfum (stdio). stdout занят протоколом — всё служебное только в stderr, токен не печатается никогда.
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createClient } from "./client.js";
import { readConfig } from "./url.js";
import { registerTools, VERSION } from "./tools.js";
const cfg = readConfig(process.env);
if ("error" in cfg) {
    console.error(cfg.error);
    process.exit(1);
}
const server = new McpServer({ name: "seeparfum", version: VERSION });
registerTools(server, createClient({ ...cfg, session: `local-${randomUUID()}` }));
await server.connect(new StdioServerTransport());
console.error(`seeparfum-mcp ${VERSION}: готов, кабинет ${cfg.workspace}`);
