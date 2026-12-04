/**
 * Exposes rex-sdk to pi codemode scripts as `tools.rex_*` tools.
 *
 * Like Cloudflare's Code Mode MCP server, only a search tool is listed in the codemode description:
 * `rex_search` returns the usage instructions and matching tools, `describeTool(name)` gives a
 * signature, and every operation tool is deferred (callable, never listed). Tools register from a
 * static manifest so pi startup never loads the SDK or Effect; the execution module is imported on
 * the first tool call.
 */
import type {
  AgentToolResult,
  ExtensionAPI,
  ToolDefinition,
  ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import type { Effect, Layer } from "effect";
import type { TSchema } from "typebox";
import type { RexSdk } from "../src/index.ts";
import { rexToolManifest } from "./generated/rex-tool-manifest.ts";
import type { RexToolManifestEntry } from "./rex-tool-manifest.ts";
import type { RexToolRuntime } from "./rex-tool-runtime.ts";
import {
  readSearchInput,
  rexSearchToolDefinition,
  rexToolInstructions,
  searchRexTools,
  type RexSearchHere,
} from "./rex-tool-search.ts";

export const rexToolNamespace: ToolNamespace = {
  name: "rex",
  description: "Rex sessions, windows, blocks (panes), terminals, and events.",
  instructions: rexToolInstructions,
};

/** A registered tool and the function its `execute` delegates to, for callers without a pi context. */
export interface RexCodemodeTool {
  readonly definition: ToolDefinition<TSchema, undefined>;
  readonly call: (params: unknown, signal?: AbortSignal) => Promise<AgentToolResult<undefined>>;
}

type RexToolExecutionModule = typeof import("./rex-tool-execution.ts");

/** Lazily loads `pi/rex-tool-execution.ts` and the SDK runtime on the first call. */
export class LazyRexToolRuntime {
  readonly #makeLayer: (() => Layer.Layer<RexSdk, unknown>) | undefined;
  readonly #loadModule: () => Promise<RexToolExecutionModule>;
  #modulePromise: Promise<RexToolExecutionModule> | undefined;
  #runtime: RexToolRuntime | undefined;

  constructor(
    makeLayer?: () => Layer.Layer<RexSdk, unknown>,
    loadModule: () => Promise<RexToolExecutionModule> = () => import("./rex-tool-execution.ts"),
  ) {
    this.#makeLayer = makeLayer;
    this.#loadModule = loadModule;
  }

  async #ensure(): Promise<{
    readonly execution: RexToolExecutionModule;
    readonly runtime: RexToolRuntime;
  }> {
    if (this.#modulePromise === undefined) {
      this.#modulePromise = this.#loadModule().catch((error: unknown) => {
        this.#modulePromise = undefined;
        throw error;
      });
    }
    const execution = await this.#modulePromise;
    this.#runtime ??= execution.createRuntime(this.#makeLayer);
    return { execution, runtime: this.#runtime };
  }

  async run<A>(effect: Effect.Effect<A, unknown, RexSdk>, signal: AbortSignal | undefined) {
    const { runtime } = await this.#ensure();
    return runtime.run(effect, signal);
  }

  async callOperation(
    name: string,
    params: { readonly [key: string]: unknown },
    signal: AbortSignal | undefined,
  ): Promise<AgentToolResult<undefined>> {
    const { execution, runtime } = await this.#ensure();
    return execution.callOperation(runtime, name, params, signal);
  }

  async callSearch(
    params: unknown,
    here: RexSearchHere,
    signal: AbortSignal | undefined,
  ): Promise<AgentToolResult<undefined>> {
    const { execution, runtime } = await this.#ensure();
    return execution.callSearch(runtime, rexToolManifest, params, here, signal);
  }

  async dispose(): Promise<void> {
    const runtime = this.#runtime;
    this.#runtime = undefined;
    await runtime?.dispose();
  }
}

function paramsObject(params: unknown): { readonly [key: string]: unknown } {
  return typeof params === "object" && params !== null ? { ...params } : {};
}

function toRexCodemodeTool(
  entry: RexToolManifestEntry,
  runtime: LazyRexToolRuntime,
): RexCodemodeTool {
  const call = (params: unknown, signal?: AbortSignal) =>
    runtime.callOperation(entry.name, paramsObject(params), signal);
  return {
    call,
    definition: {
      name: `rex_${entry.name}`,
      label: `rex ${entry.name.replaceAll("_", ".")}`,
      description: entry.description,
      parameters: entry.parameters,
      outputSchema: entry.outputSchema,
      exposure: "deferred",
      namespace: rexToolNamespace,
      annotations: entry.annotations,
      execute: (_toolCallId, params, signal) => call(params, signal),
    },
  };
}

/** Whether this pi process should register Rex tools: inside a Rex terminal, or when forced on. */
export function shouldRegisterRexTools(env: NodeJS.ProcessEnv): boolean {
  if (env.PI_REX_CODEMODE === "0") return false;
  return (
    env.PI_REX_CODEMODE === "1" ||
    env.REX_SESSION !== undefined ||
    env.REX_BLOCK !== undefined ||
    env.REX_SERVER !== undefined
  );
}

/** The session and block pi runs in, as Rex sets them for its terminals. */
export function rexHereFromEnv(env: NodeJS.ProcessEnv): RexSearchHere {
  return { sessionId: env.REX_SESSION ?? null, blockId: env.REX_BLOCK ?? null };
}

/** The part of pi's ExtensionAPI the Rex tools use. */
export interface RexToolRegistrar {
  registerTool(tool: ToolDefinition<TSchema, undefined>): void;
  on(event: "session_shutdown", handler: () => unknown): unknown;
}

/**
 * Registers `rex_search` and every Rex operation tool from the static manifest. The SDK and
 * runtime are loaded on the first call and disposed with the session.
 */
export function registerRexCodemodeTools(
  pi: RexToolRegistrar,
  options: {
    readonly makeLayer?: () => Layer.Layer<RexSdk, unknown>;
    readonly here?: RexSearchHere;
  } = {},
): { readonly runtime: LazyRexToolRuntime; readonly tools: ReadonlyMap<string, RexCodemodeTool> } {
  const runtime = new LazyRexToolRuntime(options.makeLayer);
  const here = options.here ?? rexHereFromEnv(process.env);
  const callSearch = (
    params: unknown,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<undefined>> => {
    const result = searchRexTools(rexToolManifest, readSearchInput(params), here);
    if (!("here" in result) || here.sessionId !== null || here.blockId === null) {
      return Promise.resolve({
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: Object.fromEntries(Object.entries(result)),
        details: undefined,
      });
    }
    return runtime.callSearch(params, here, signal);
  };
  const searchDefinition: ToolDefinition<TSchema, undefined> = {
    ...rexSearchToolDefinition,
    namespace: rexToolNamespace,
    execute: (_toolCallId, params, signal) => callSearch(params, signal),
  };
  const tools = new Map<string, RexCodemodeTool>([
    [
      searchDefinition.name,
      {
        definition: searchDefinition,
        call: callSearch,
      },
    ],
  ]);
  for (const entry of rexToolManifest) {
    const tool = toRexCodemodeTool(entry, runtime);
    tools.set(tool.definition.name, tool);
  }
  for (const tool of tools.values()) pi.registerTool(tool.definition);
  pi.on("session_shutdown", () => runtime.dispose());
  return { runtime, tools };
}

export default function rexCodemodeExtension(pi: ExtensionAPI) {
  if (!shouldRegisterRexTools(process.env)) return;
  registerRexCodemodeTools(pi);
}
