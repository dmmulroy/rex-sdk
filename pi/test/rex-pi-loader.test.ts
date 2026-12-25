/**
 * Loads the extension with pi's own loader (jiti), whose `import()` differs from vitest's: an
 * import that overlaps a module's first load gets a half-evaluated module.
 *
 * This suite has its own file because Effect reads the environment once per process. `REX_SERVER`
 * must be stubbed before anything reads it, or the extension dials the user's real Rex server.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { Effect, Exit, Scope } from "effect";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { startRexTestServer, type IRexTestServer } from "../../src/testing/rex-test-server.ts";

let scope: Scope.Closeable;
let server: IRexTestServer;
let directory: string;

beforeAll(async () => {
  scope = await Effect.runPromise(Scope.make());
  server = await Effect.runPromise(startRexTestServer().pipe(Scope.provide(scope)));
  server.handle("session.list", () => Effect.succeed({ sessions: [] }));
  directory = mkdtempSync(join(tmpdir(), "rex-pi-loader-"));
  vi.stubEnv("PI_REX_CODEMODE", "1");
  vi.stubEnv("REX_SERVER", server.socketPath);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
  await Effect.runPromise(Scope.close(scope, Exit.void));
});

test.each([1, 3])("the first %i overlapping operation calls succeed", async (overlapping) => {
  const received = () => server.requestsFor("session.list").length;
  const before = received();
  const { extensions, errors } = await discoverAndLoadExtensions(
    [join(import.meta.dirname, "../index.ts")],
    directory,
    directory,
  );
  expect(errors).toEqual([]);
  const extension = extensions[0];
  const definition = extension?.tools.get("rex_sessions_list")?.definition;
  if (extension === undefined || definition === undefined) {
    throw new Error("rex_sessions_list is not registered");
  }
  const execute: unknown = Reflect.get(definition, "execute");
  if (typeof execute !== "function") throw new Error("rex_sessions_list has no execute");
  try {
    const results: ReadonlyArray<unknown> = await Promise.all(
      Array.from({ length: overlapping }, () =>
        Reflect.apply(execute, definition, ["call-1", {}, undefined]),
      ),
    );
    for (const result of results) {
      expect(result).toMatchObject({ structuredContent: { sessions: [] } });
    }
    // The calls reached the test server, not a Rex server that happens to run on this machine.
    expect(received() - before).toBe(overlapping);
    expect(server.violations()).toEqual([]);
  } finally {
    for (const handler of extension.handlers.get("session_shutdown") ?? []) {
      await Reflect.apply(handler, undefined, []);
    }
  }
});
