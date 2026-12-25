/**
 * Filesystem blocks: copy files and directories to and from the server's machine as tars.
 *
 * A filesystem block has no program and no pane; it reads and writes files where it runs, without
 * the terminal that `terminals.download` needs. Rex sends and receives whole trees as one tar over
 * a byte stream (`rex.data.bytes.v1`). The SDK carries the tar's bytes and doesn't build or unpack
 * them. Tickets stay inside this module.
 *
 * @since 0.1.0
 */
import { Context, Effect, Layer, Scope, Stream } from "effect";
import { RexAttachments } from "./rex-attachments.ts";
import {
  confirmRexUpload,
  defaultRexDownloadStallTimeout,
  newRexTransferRef,
  openRexBytesStream,
  type RexBytesStreamLimits,
} from "./rex-bytes-stream.ts";
import { RexConfig, rexConfigLayer } from "./rex-config.ts";
import { RexControl, type RexRequestOptions } from "./rex-control.ts";
import { rexCoreLayerWithoutDependencies } from "./rex-core.ts";
import { rexDataHelloFromTicket } from "./rex-data-connection.ts";
import type { SessionId } from "./rex-domain.ts";
import type {
  RexBytesStreamError,
  RexConfigurationError,
  RexDataError,
  RexOperationError,
} from "./rex-errors.ts";
import { FsFsOptions } from "./generated/rex-wire-schemas.ts";
import {
  encodeRexInput,
  rexBlockMethodOperation,
  rexMethodOperation,
  type RexBlockMethodArgs,
  type RexBlockTarget,
  type RexMethodResult,
} from "./rex-operation.ts";

/**
 * The flavor of a filesystem block.
 *
 * @category constants
 * @since 0.1.0
 */
export const REX_FILESYSTEM_FLAVOR = "com.superlogical.fs.fs";

/**
 * Arguments of {@link IFileService.create}.
 *
 * @category models
 * @since 0.1.0
 */
export interface RexCreateFilesystemInput {
  /** The session to create the block in. */
  readonly sessionId: SessionId;
  /** The block's label; defaults to the flavor's short name. */
  readonly label?: string;
  /** The directory relative paths start from; defaults to the home directory. */
  readonly options?: FsFsOptions;
}

/**
 * A tar on its way from the server's machine.
 *
 * @category models
 * @since 0.1.0
 */
export interface RexTarDownload {
  /** How many top-level entries the tar holds. */
  readonly roots: number;
  /** How many files, directories, and symbolic links the tar holds in all. */
  readonly entries: number;
  /** How many bytes of file content the tar holds; the tar itself is larger. */
  readonly size: number;
  /**
   * The tar's bytes. Completes only when the whole tar arrived; read it once, within the scope of
   * the download. Entry names come from the server's machine: check them before writing any file.
   */
  readonly tar: Stream.Stream<Uint8Array, RexBytesStreamError>;
}

/**
 * A tar to unpack on the server's machine, with the totals Rex checks it against.
 *
 * @category models
 * @since 0.1.0
 */
export interface RexTarUpload<E = never> extends Omit<
  RexBlockMethodArgs<"com.superlogical.fs.upload_begin">,
  "ref"
> {
  /** The tar's bytes. */
  readonly tar: Stream.Stream<Uint8Array, E>;
}

/**
 * Filesystem block operations.
 *
 * @category services
 * @since 0.1.0
 */
export interface IFileService {
  /**
   * `session.new_block` with the filesystem flavor: creates a detached filesystem block. It stays
   * until `blocks.close` closes it or its session ends.
   */
  readonly create: (
    input: RexCreateFilesystemInput,
    options?: RexRequestOptions,
  ) => Effect.Effect<RexMethodResult<"session.new_block">, RexOperationError>;
  /**
   * Downloads files and directories as one tar. `paths` may be patterns; directories need
   * `recursive`. Closing the scope cancels the download. Stops with `RexTransferStalled` after 30
   * seconds without bytes unless `stallTimeout` is set.
   */
  readonly downloadTar: (
    target: RexBlockTarget,
    input: Omit<RexBlockMethodArgs<"com.superlogical.fs.download_begin">, "ref">,
    limits?: RexBytesStreamLimits,
    options?: RexRequestOptions,
  ) => Effect.Effect<RexTarDownload, RexOperationError | RexDataError, Scope.Scope>;
  /**
   * Uploads one tar and unpacks it at `path`, succeeding once every file is in place. Resolves to
   * the destination's absolute path.
   */
  readonly uploadTar: <E = never>(
    target: RexBlockTarget,
    upload: RexTarUpload<E>,
    options?: RexRequestOptions,
  ) => Effect.Effect<{ readonly path: string }, RexOperationError | RexBytesStreamError | E>;
}

/**
 * Yieldable filesystem block service.
 *
 * @category services
 * @since 0.1.0
 */
export class FileService extends Context.Service<FileService, IFileService>()(
  "rex-sdk/FileService",
) {}

/**
 * Constructs filesystem block operations over the shared control connection.
 *
 * @category constructors
 * @since 0.1.0
 */
export const makeFileService = Effect.gen(function* () {
  const config = yield* RexConfig;
  const control = yield* RexControl;
  const attachments = yield* RexAttachments;
  const newBlock = rexMethodOperation(control, attachments, "session.new_block");
  const downloadBegin = rexBlockMethodOperation(
    control,
    attachments,
    "com.superlogical.fs.download_begin",
  );
  const uploadBegin = rexBlockMethodOperation(
    control,
    attachments,
    "com.superlogical.fs.upload_begin",
  );

  return FileService.of({
    create: Effect.fn("FileService.create")(function* (input, options) {
      const encoded = yield* encodeRexInput("FileService.create", FsFsOptions, input.options ?? {});
      return yield* newBlock(
        {
          sessionId: input.sessionId,
          flavor: REX_FILESYSTEM_FLAVOR,
          options: encoded,
          ...(input.label === undefined ? {} : { label: input.label }),
        },
        options,
      );
    }),
    downloadTar: (target, input, limits = {}, options) =>
      Effect.gen(function* () {
        const reply = yield* downloadBegin(
          target,
          { ...input, ref: newRexTransferRef("download") },
          options,
        );
        const hello = yield* rexDataHelloFromTicket(
          "com.superlogical.fs.download_begin",
          reply.ticket,
        );
        const stallTimeout = limits.stallTimeout ?? defaultRexDownloadStallTimeout;
        const stream = yield* openRexBytesStream(config, hello, target.blockId, {
          maxBytes: limits.maxBytes,
          stallTimeout,
          closeTimeout: limits.closeTimeout ?? stallTimeout,
        });
        return {
          roots: reply.roots,
          entries: reply.entries,
          size: reply.size,
          tar: stream.incoming.pipe(Stream.concat(Stream.fromEffectDrain(stream.done))),
        } satisfies RexTarDownload;
      }).pipe(Effect.withSpan("FileService.downloadTar")),
    uploadTar: (target, upload, options) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { tar, ...input } = upload;
          const reply = yield* uploadBegin(
            target,
            { ...input, ref: newRexTransferRef("upload") },
            options,
          );
          const hello = yield* rexDataHelloFromTicket(
            "com.superlogical.fs.upload_begin",
            reply.ticket,
          );
          const stream = yield* openRexBytesStream(config, hello, target.blockId);
          yield* Stream.runForEach(tar, stream.write);
          yield* confirmRexUpload(stream, target.blockId);
          return { path: reply.path };
        }),
      ).pipe(Effect.withSpan("FileService.uploadTar")),
  });
});

/**
 * Filesystem block operations, leaving the control connection requirements visible.
 *
 * @category layers
 * @since 0.1.0
 */
export const fileServiceLayerWithoutDependencies: Layer.Layer<
  FileService,
  never,
  RexControl | RexAttachments | RexConfig
> = Layer.effect(FileService, makeFileService);

/**
 * Filesystem block operations over a control connection configured from the environment.
 *
 * @category layers
 * @since 0.1.0
 */
export const fileServiceLayer: Layer.Layer<FileService, RexConfigurationError> =
  fileServiceLayerWithoutDependencies.pipe(
    Layer.provide(rexCoreLayerWithoutDependencies),
    Layer.provide(rexConfigLayer),
  );
