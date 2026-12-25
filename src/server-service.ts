/**
 * Server identity, status, configuration reloads, Tailscale, device pairing, and macOS file access.
 *
 * @since 0.1.0
 */
import { Context, Effect, Layer } from "effect";
import { RexAttachments } from "./rex-attachments.ts";
import { RexControl } from "./rex-control.ts";
import { rexCoreLayer } from "./rex-core.ts";
import type { RexConfigurationError } from "./rex-errors.ts";
import {
  rexMethodOperation,
  rexNoInputOperation,
  type RexMethodOperation,
  type RexNoInputOperation,
} from "./rex-operation.ts";

/**
 * Server-wide operations.
 *
 * @category services
 * @since 0.1.0
 */
export interface IServerService {
  /** `server.status`: the server's identity, session count, configuration, Tailscale, and pairing. */
  readonly status: RexNoInputOperation<"server.status">;
  /** `server.version`: the Rex version the server runs and how it was built. */
  readonly version: RexNoInputOperation<"server.version">;
  /** `server.whoami`: how the server identified this client, and the account it runs as. */
  readonly whoami: RexNoInputOperation<"server.whoami">;
  /** `server.config_reload`: reloads the configuration file and tells clients to refetch keymaps. */
  readonly reloadConfig: RexNoInputOperation<"server.config_reload">;
  /** `server.stop`: shuts the server down, ending every session; with `ifIdle`, only when unused. */
  readonly stop: RexMethodOperation<"server.stop">;
  /** `help.all`: every method the server provides, with JSON Schemas, as raw JSON. */
  readonly help: RexNoInputOperation<"help.all">;
  /** Built-in Tailscale, which lets devices on a tailnet reach the server. */
  readonly tailscale: {
    /** `server.tailscale.enable`: turns built-in Tailscale on. */
    readonly enable: RexMethodOperation<"server.tailscale.enable">;
    /** `server.tailscale.disable`: turns it off, keeping its sign-in. */
    readonly disable: RexNoInputOperation<"server.tailscale.disable">;
    /** `server.tailscale.login`: asks Tailscale for a sign-in link. */
    readonly login: RexNoInputOperation<"server.tailscale.login">;
    /** `server.tailscale.logout`: signs the server out and turns Tailscale off. */
    readonly logout: RexNoInputOperation<"server.tailscale.logout">;
    /** `server.tailscale.rename`: changes the device name without signing in again. */
    readonly rename: RexMethodOperation<"server.tailscale.rename">;
  };
  /**
   * Pairing, which lets devices such as a phone reach the server without a shared network.
   *
   * Works only over the server's local socket. No event reports changes: read `status` again,
   * whose `pairing` holds any device waiting for an answer.
   */
  readonly pairing: {
    /**
     * `server.pairing.open`: lets one new device ask to pair, and returns the link to show it.
     * The link holds a one-time token: never log or save it. Starting pairing can take 30
     * seconds, so the call waits 35 unless `timeout` is set.
     */
    readonly open: RexMethodOperation<"server.pairing.open">;
    /** `server.pairing.close`: stops new devices from asking; paired devices stay paired. */
    readonly close: RexNoInputOperation<"server.pairing.close">;
    /**
     * `server.pairing.confirm`: pairs the device that asked. Call it only after a person has
     * checked that the device shows the same `code`, because it can then reach the server.
     */
    readonly confirm: RexMethodOperation<"server.pairing.confirm">;
    /** `server.pairing.reject`: turns away the device that asked. */
    readonly reject: RexMethodOperation<"server.pairing.reject">;
    /** `server.pairing.remove`: unpairs a device and closes its connections. */
    readonly remove: RexMethodOperation<"server.pairing.remove">;
  };
  /** macOS privacy permissions of the server and the programs it runs. */
  readonly apple: {
    /** `server.apple.grant_file_access`: lets the server read files a Mac app was given. */
    readonly grantFileAccess: RexMethodOperation<"server.apple.grant_file_access">;
    /** `server.apple.privacy_status`: the macOS privacy permissions the server has. */
    readonly privacyStatus: RexNoInputOperation<"server.apple.privacy_status">;
  };
}

/**
 * Yieldable server service.
 *
 * @category services
 * @since 0.1.0
 */
export class ServerService extends Context.Service<ServerService, IServerService>()(
  "rex-sdk/ServerService",
) {}

/** How long `pairing.open` waits: the server takes up to 30 seconds to bring pairing online. */
const pairingOpenTimeout = "35 seconds";

/**
 * Constructs server operations over the shared control connection.
 *
 * @category constructors
 * @since 0.1.0
 */
export const makeServerService = Effect.gen(function* () {
  const control = yield* RexControl;
  const attachments = yield* RexAttachments;
  const openPairing = rexMethodOperation(control, attachments, "server.pairing.open");
  return ServerService.of({
    status: rexNoInputOperation(control, attachments, "server.status"),
    version: rexNoInputOperation(control, attachments, "server.version"),
    whoami: rexNoInputOperation(control, attachments, "server.whoami"),
    reloadConfig: rexNoInputOperation(control, attachments, "server.config_reload"),
    stop: rexMethodOperation(control, attachments, "server.stop"),
    help: rexNoInputOperation(control, attachments, "help.all"),
    tailscale: {
      enable: rexMethodOperation(control, attachments, "server.tailscale.enable"),
      disable: rexNoInputOperation(control, attachments, "server.tailscale.disable"),
      login: rexNoInputOperation(control, attachments, "server.tailscale.login"),
      logout: rexNoInputOperation(control, attachments, "server.tailscale.logout"),
      rename: rexMethodOperation(control, attachments, "server.tailscale.rename"),
    },
    pairing: {
      open: (input, options) =>
        openPairing(input, { ...options, timeout: options?.timeout ?? pairingOpenTimeout }),
      close: rexNoInputOperation(control, attachments, "server.pairing.close"),
      confirm: rexMethodOperation(control, attachments, "server.pairing.confirm"),
      reject: rexMethodOperation(control, attachments, "server.pairing.reject"),
      remove: rexMethodOperation(control, attachments, "server.pairing.remove"),
    },
    apple: {
      grantFileAccess: rexMethodOperation(control, attachments, "server.apple.grant_file_access"),
      privacyStatus: rexNoInputOperation(control, attachments, "server.apple.privacy_status"),
    },
  });
});

/**
 * Server operations, leaving the control connection requirements visible.
 *
 * @category layers
 * @since 0.1.0
 */
export const serverServiceLayerWithoutDependencies: Layer.Layer<
  ServerService,
  never,
  RexControl | RexAttachments
> = Layer.effect(ServerService, makeServerService);

/**
 * Server operations over a control connection configured from the environment.
 *
 * @category layers
 * @since 0.1.0
 */
export const serverServiceLayer: Layer.Layer<ServerService, RexConfigurationError> =
  serverServiceLayerWithoutDependencies.pipe(Layer.provide(rexCoreLayer));
