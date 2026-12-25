/**
 * The part of the Rex codemode tools that needs the SDK. `pi/index.ts` imports this module on the
 * first operation call, so pi's startup never loads the SDK, Effect, or the wire schemas.
 */
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Cause, Effect, Option, type Layer } from "effect";
import { RexConfigurationError, RexSdk, rexSdkLayerFromOptions } from "../src/index.ts";
import { rexToolOperations, type RexToolOperation } from "./rex-tool-operations.ts";
import {
  makeRexToolProgram,
  RexToolError,
  RexToolRuntime,
  toRexToolResult,
} from "./rex-tool-runtime.ts";

export { RexToolRuntime };

const EXTENSION_VERSION = "0.1.0";

/** The SDK Layer the tools use unless the caller supplies one. */
export function defaultRexSdkLayer(): Layer.Layer<RexSdk, unknown> {
  return rexSdkLayerFromOptions({
    client: { kind: "agent", name: "pi-rex-codemode", version: EXTENSION_VERSION },
  });
}

const operationsByName = new Map<string, RexToolOperation>(
  rexToolOperations.map((operation) => [operation.name, operation]),
);

function paramsObject(params: unknown): { readonly [key: string]: unknown } {
  return typeof params === "object" && params !== null ? { ...params } : {};
}

/** How long `rex_search` waits for the server to say which session holds pi's block. */
const HERE_LOOKUP_TIMEOUT = "2 seconds";

/**
 * The session that holds a block, or null when it can't be found for any reason: `rex_search` uses
 * it, and discovery must work without a server.
 */
export async function findRexSessionForBlock(
  runtime: RexToolRuntime,
  blockId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const exit = await runtime.run(
    Effect.gen(function* () {
      const rex = yield* RexSdk;
      return yield* rex.targets.sessionForBlock(rex.ids.block(blockId), {
        timeout: HERE_LOOKUP_TIMEOUT,
      });
    }),
    signal,
  );
  if (exit._tag === "Success") return Option.getOrNull(exit.value);
  // As below: only a cached configuration failure needs a rebuild. Disposing for any other failure
  // would interrupt calls that share the runtime.
  const error = Cause.findErrorOption(exit.cause);
  if (Option.isSome(error) && error.value instanceof RexConfigurationError) await runtime.dispose();
  return null;
}

/** Runs the operation `name` (such as `terminals_writeLine`) on the shared runtime. */
export async function callRexToolOperation(
  runtime: RexToolRuntime,
  name: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<AgentToolResult<undefined>> {
  const operation = operationsByName.get(name);
  if (operation === undefined) {
    throw new Error(
      `rex_${name} is in pi/generated/rex-tool-manifest.ts but not in rexToolOperations. Run \`vp run generate\`.`,
    );
  }
  const exit = await runtime.run(
    makeRexToolProgram(operation, paramsObject(params), runtime.marks),
    signal,
  );
  try {
    return toRexToolResult(exit);
  } catch (error) {
    // A configuration failure is cached by the runtime's Layer; rebuild it on the next call.
    if (error instanceof RexToolError && error.tag === "RexConfigurationError") {
      await runtime.dispose();
    }
    throw error;
  }
}
