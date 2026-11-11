/**
 * Builds the MCP server and registers the generic tools over the generated registry.
 * The tools capability is declared up front so `tools/list` always answers.
 */
import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WxccClient } from "./client.js";
import type { AppConfig } from "./config.js";
import { registryFor, type SchemaLoaders } from "./registry-select.js";
import type { RegistryEntry } from "./registry-types.js";
import { Catalog } from "./tools/catalog.js";
import type { ToolContext } from "./tools/exec.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { PendingPlans } from "./write/confirm.js";
import { createFileProcessor, type FileProcessor } from "./write/files.js";
import { OperationLog } from "./write/oplog.js";
import { SnapshotStore } from "./write/snapshot.js";

const pkg = createRequire(import.meta.url)("../package.json") as { version: string };

export const SERVER_NAME = "webexccconfig-mcp";
export const SERVER_VERSION = pkg.version;

export interface ServerDeps {
  config: AppConfig;
  client: WxccClient;
  /** Defaults to a log in config.logDir. */
  oplog?: OperationLog;
  /** Defaults to the generated registry for the config's channel (stable or early access). */
  registry?: readonly RegistryEntry[];
  /** Schema loaders for describe_resource; default to the channel's generated ones. */
  schemas?: SchemaLoaders;
  /** Defaults to ffmpeg/TTS-based processing from config.audio. */
  files?: FileProcessor;
  /** Defaults to a real timer; tests pass an instant one. */
  sleep?: (ms: number) => Promise<void>;
}

export function buildServer(deps: ServerDeps): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );
  const selected = registryFor(deps.config.earlyAccess);
  const ctx: ToolContext = {
    config: deps.config,
    client: deps.client,
    catalog: new Catalog(deps.registry ?? selected.entries, deps.config),
    schemas: deps.schemas ?? selected.schemas,
    ...(deps.config.earlyAccess ? { earlyAccessSpecDate: selected.earlyAccessSpecDate } : {}),
    oplog:
      deps.oplog ??
      new OperationLog({ dir: deps.config.logDir, ...(deps.config.earlyAccess ? { channel: "early-access" as const } : {}) }),
    snapshots: new SnapshotStore(deps.config.snapshotDir),
    pending: new PendingPlans(),
    files: deps.files ?? createFileProcessor(deps.config.audio),
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
  registerReadTools(server, ctx);
  if (deps.config.mode === "read-write") registerWriteTools(server, ctx);
  return server;
}
