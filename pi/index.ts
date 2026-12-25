/**
 * Exposes rex-sdk to pi codemode scripts as `tools.rex_*` tools.
 *
 * Like Cloudflare's Code Mode MCP server, only a search tool is listed in the codemode description:
 * `rex_search` returns the usage instructions and matching tools, `describeTool(name)` gives a
 * signature, and every operation tool is deferred (callable, never listed).
 */
import type {
  AgentToolResult,
  ExtensionAPI,
  ToolDefinition,
  ToolNamespace,
} from "@earendil-works/pi-coding-agent";
import type { Layer } from "effect";
import type { TSchema } from "typebox";
// Startup imports stay light: no SDK, no Effect, no wire schemas. `test/rex-tool-manifest.test.ts`
// enforces it; everything that needs the SDK is in ./rex-tool-execution.ts, loaded on first call.
import type { RexSdk } from "../src/index.ts";
import { rexToolManifest } from "./generated/rex-tool-manifest.ts";
import type { RexToolManifestEntry } from "./rex-tool-manifest.ts";
import type { RexToolRuntime } from "./rex-tool-runtime.ts";
import {
  isRexSearchContents,
  rexToolInstructions,
  runRexSearch,
  toRexSearchToolDefinition,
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

let rexToolExecution: Promise<typeof import("./rex-tool-execution.ts")> | undefined;

/**
 * Loads the SDK side of the extension once. Every caller must share this promise: pi loads
 * extensions with jiti, which answers an `import()` that overlaps the module's first load with a
 * half-evaluated module (native `import()` waits).
 */
function loadRexToolExecution() {
  rexToolExecution ??= import("./rex-tool-execution.ts").catch((error: unknown) => {
    // A failed import is not cached: the next call tries again.
    rexToolExecution = undefined;
    throw error;
  });
  return rexToolExecution;
}

/**
 * The SDK runtime the Rex tools share. The SDK and the runtime load on the first `get()`, which
 * the first operation call makes; `dispose()` before that loads nothing.
 */
export class LazyRexToolRuntime {
  #runtime: Promise<RexToolRuntime> | undefined;
  readonly #makeLayer: (() => Layer.Layer<RexSdk, unknown>) | undefined;

  constructor(makeLayer?: () => Layer.Layer<RexSdk, unknown>) {
    this.#makeLayer = makeLayer;
  }

  get(): Promise<RexToolRuntime> {
    this.#runtime ??= loadRexToolExecution()
      .then(
        (execution) =>
          new execution.RexToolRuntime(this.#makeLayer ?? execution.defaultRexSdkLayer),
      )
      .catch((error: unknown) => {
        // No failure is cached, from the import or the constructor: the next call tries again.
        this.#runtime = undefined;
        throw error;
      });
    return this.#runtime;
  }

  async dispose(): Promise<void> {
    const runtime = await this.#runtime?.catch(() => undefined);
    await runtime?.dispose();
  }
}

/** Builds the pi tool for one Rex operation from its manifest entry. */
export function toRexCodemodeTool(
  entry: RexToolManifestEntry,
  runtime: LazyRexToolRuntime,
): RexCodemodeTool {
  const call = async (params: unknown, signal?: AbortSignal) => {
    const [execution, loaded] = await Promise.all([loadRexToolExecution(), runtime.get()]);
    return execution.callRexToolOperation(loaded, entry.name, params, signal);
  };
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
 * Registers `rex_search` and every Rex operation tool from the generated manifest. The SDK loads
 * and its runtime is built on the first operation call; the runtime is disposed with the session.
 */
export function registerRexCodemodeTools(
  pi: RexToolRegistrar,
  options: {
    readonly makeLayer?: () => Layer.Layer<RexSdk, unknown>;
    readonly here?: RexSearchHere;
  } = {},
): {
  readonly runtime: LazyRexToolRuntime;
  readonly tools: ReadonlyMap<string, RexCodemodeTool>;
} {
  const runtime = new LazyRexToolRuntime(options.makeLayer);
  const here = options.here ?? rexHereFromEnv(process.env);
  // Only the table of contents reports `here`, so no other search loads the SDK or sends anything.
  const callSearch = async (params: unknown, signal?: AbortSignal) => {
    if (here.sessionId !== null || here.blockId === null || !isRexSearchContents(params)) {
      return runRexSearch(rexToolManifest, params, here);
    }
    const [execution, loaded] = await Promise.all([loadRexToolExecution(), runtime.get()]);
    const sessionId = await execution.findRexSessionForBlock(loaded, here.blockId, signal);
    return runRexSearch(rexToolManifest, params, { ...here, sessionId });
  };
  const searchDefinition = {
    ...toRexSearchToolDefinition(callSearch),
    namespace: rexToolNamespace,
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
