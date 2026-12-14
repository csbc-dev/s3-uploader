import { _getInternalConfig, getRemoteCoreUrl } from "../config.js";
import {
  IWcBindable, S3Progress, S3ObjectMetadata, PresignedUpload,
  MultipartInit, MultipartPart, MultipartPartUrl,
} from "../types.js";
import type { WcsS3AnyError } from "../types.js";
import { S3Core, S3_FULL_CLIENT_DECLARATION } from "../core/S3Core.js";
import { retryWithBackoff, defaultPutRetryPolicy, PutHttpError } from "../retry.js";
import { normaliseError } from "../normaliseError.js";
import {
  createRemoteCoreProxy,
  WebSocketClientTransport,
  PENDING_LIMIT_ERROR_CODE,
  SHELL_PENDING_LIMIT_ERROR_CODE,
  type RemoteCoreProxy,
  type ClientTransport,
  type ServerMessage,
} from "@wc-bindable/remote";
import { bind } from "@wc-bindable/core";
import { doPutOnce, cancelXhrs } from "./xhrUploader.js";
import { validateRemoteCoreUrl } from "./remoteConnection.js";

type S3ElementError = WcsS3AnyError;

/**
 * Drop trailing `undefined` arguments before a command goes over the proxy.
 *
 * `@wc-bindable/remote` ≥ 0.10 validates `invoke` arguments as strict
 * JsonValue and rejects the call before sending it
 * (`WC_BINDABLE_INVALID_JSON_VALUE`) if any of them is `undefined` — 0.7
 * sent such an argument as `null`. The Shell's optional trailing arguments
 * are exactly that case: `requestUpload(key, size, contentType)` with no
 * `content-type` attribute and a `File` whose `type` is empty (the default
 * for an unrecognised extension, and for every example in this repo). An
 * omitted trailing argument arrives at the Core as `undefined`, the same
 * value an in-process `core.requestUpload(key, size)` call sees, so no Core
 * signature needs to learn about `null`. A non-trailing `undefined` is
 * still sent and rejected: no current call site produces one, and if one
 * appears it surfaces through `_setRpcErrorState` instead of vanishing.
 */
function trimTrailingUndefined(args: readonly unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end--;
  return args.slice(0, end);
}

/**
 * The code namespace the wc-bindable protocol reserves for itself, and the one
 * code in it that can stand for a failure inside the Core.
 */
const PROTOCOL_CODE_PREFIX = "WC_BINDABLE_";
const REMOTE_THROW_CODE = "WC_BINDABLE_REMOTE_THROW";

/**
 * The two codes `@wc-bindable/remote` uses, outside the reserved namespace,
 * for a call it declined at a pending-call limit without starting it: the
 * consumer's `maxPendingInvocations` (`WCB_REMOTE_PENDING_LIMIT`, the call is
 * never sent) and the producer's `maxPendingCalls`
 * (`WCB_REMOTE_SHELL_PENDING_LIMIT`, answered before the Core is touched).
 * Both limits are on by default since remote 0.13 (1 024 each), and a
 * server may set `maxPendingCalls` lower. (Same set as the Stripe Shell's.)
 */
const PENDING_LIMIT_CODES: ReadonlySet<string> = new Set([
  PENDING_LIMIT_ERROR_CODE,
  SHELL_PENDING_LIMIT_ERROR_CODE,
]);

/**
 * `true` when a rejected RPC failed in the remote layer itself rather than
 * inside a Core command — i.e. the Core never ran `_setError` for it, so no
 * `error` update is coming through the `bind()` mirror.
 *
 * Decided from `err.code`, which `@wc-bindable/remote` ≥ 0.10 always sets on
 * the errors it synthesizes and reserves the `WC_BINDABLE_` prefix for:
 *   - consumer-only codes raised by `RemoteCoreProxy` before / instead of a
 *     round-trip — `WC_BINDABLE_TIMEOUT`, `_ABORTED`, `_DISPOSED`,
 *     `_TERMINAL_FAILURE`, `_PRE_SYNC_QUEUE_FULL`, `_SYNC_TIMEOUT` (no
 *     `sync` response within `syncTimeoutMs`), `_INVALID_ACK_OPTIONS`, plus
 *     `_PROTOCOL_ERROR` for a refused `sync` response or a malformed reply
 *     and `_INVALID_JSON_VALUE` for an argument rejected before sending;
 *   - codes `RemoteShellProxy` answers with without the Core publishing
 *     anything — `_INVALID_JSON_VALUE` / `_PROTOCOL_ERROR` /
 *     `_RESERVED_NAME` / `_UNDECLARED_COMMAND` / `_UNDECLARED_INPUT`
 *     (rejected before the Core is touched) and `_INVALID_RETURN_VALUE` (the
 *     command succeeded; only its result could not be sent).
 * The exception is `WC_BINDABLE_REMOTE_THROW`: the producer substitutes it
 * when the Core throws an error whose own code is in the reserved namespace,
 * and the consumer substitutes it for a consumer-only code arriving in a
 * `throw` envelope — so it can be a Core failure.
 *
 * The pending-call limits added in 0.13 reject with implementation codes
 * outside that namespace (`PENDING_LIMIT_CODES`: `WCB_REMOTE_PENDING_LIMIT`
 * on the consumer, `WCB_REMOTE_SHELL_PENDING_LIMIT` from the producer). The
 * call is declined before the Core is touched, so they answer `true` too.
 * Settled by observation instead, such a refusal went unreported whenever
 * another command's publish landed in its window.
 *
 * A `false` here does NOT mean the mirror delivered the failure: an
 * application code (`AccessDenied`, …) or no code at all is a Core failure
 * that may or may not have been published — a provider / hook rejection
 * runs `_setError(e)` before rethrowing, but an argument / state validation
 * throw (`raiseError` before any state change: no bucket, key mismatch, no
 * active upload) and a superseded generation publish nothing.
 * `_setRpcErrorState` settles that case by observation
 * (`_coreErrorPublishedSince`).
 */
function isRemoteLayerFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code !== "string") return false;
  if (PENDING_LIMIT_CODES.has(code)) return true;
  return code.startsWith(PROTOCOL_CODE_PREFIX) && code !== REMOTE_THROW_CODE;
}

/** Names a server may or may not have opened — see `S3Core.withClientAccess`. */
const OPTIONAL_INPUTS = namesOnlyIn(S3_FULL_CLIENT_DECLARATION.inputs, S3Core.wcBindable.inputs);
const OPTIONAL_COMMANDS = namesOnlyIn(S3_FULL_CLIENT_DECLARATION.commands, S3Core.wcBindable.commands);

function namesOnlyIn(
  wide: ReadonlyArray<{ readonly name: string }> = [],
  narrow: ReadonlyArray<{ readonly name: string }> = [],
): readonly string[] {
  const known = new Set(narrow.map(entry => entry.name));
  return wide.map(entry => entry.name).filter(name => !known.has(name));
}

/**
 * The Shell's proxy declares the widest surface a server can open, and most
 * servers open less. That difference is configuration, not a version mismatch,
 * so the optional names are filled in before the proxy compares fingerprints;
 * otherwise every correctly locked-down server would log a "fingerprint
 * mismatch" warning per connection. Any other difference still warns.
 */
function withOptionalSurface(message: ServerMessage): ServerMessage {
  const fingerprint = (message as { declarationFingerprint?: { inputs?: unknown; commands?: unknown } }).declarationFingerprint;
  if (!fingerprint || !Array.isArray(fingerprint.inputs) || !Array.isArray(fingerprint.commands)) return message;
  const fill = (names: unknown[], optional: readonly string[]): unknown[] => [...new Set([...names, ...optional])].sort();
  return {
    ...message,
    declarationFingerprint: {
      ...fingerprint,
      inputs: fill(fingerprint.inputs, OPTIONAL_INPUTS),
      commands: fill(fingerprint.commands, OPTIONAL_COMMANDS),
    },
  } as ServerMessage;
}

const UNDECLARED_INPUT_CODE = "WC_BINDABLE_UNDECLARED_INPUT";

/** Say what a refused `bucket` / `prefix` means, keeping the code. */
function explainRefusedInput(name: string, error: unknown): unknown {
  if ((error as { code?: unknown } | null)?.code !== UNDECLARED_INPUT_CODE || !OPTIONAL_INPUTS.includes(name)) return error;
  return Object.assign(
    new Error(
      `[@csbc-dev/s3-uploader] the server does not let the browser set "${name}"; its own value stays in effect. `
      + `Remove the attribute, or open the input on the server with S3Core.withClientAccess().`,
    ),
    { code: UNDECLARED_INPUT_CODE },
  );
}

/**
 * One `upload()` from start to settlement. Everything that stops or accounts
 * for an upload hangs off this object rather than off the element, so a run
 * that was cancelled stays cancelled. Element-level flags cannot guarantee
 * that: re-inserting the element used to reset them, and the old run — asleep
 * in a retry backoff — woke up, saw no abort, and PUT its file over the new one.
 */
interface UploadRun {
  readonly window: ErrorWindow;
  /** Stops the data plane: no new XHR, no further retry, no backoff sleep. */
  readonly stop: AbortController;
  readonly xhrs: Set<XMLHttpRequest>;
  /** Bytes sent per part, for the total progress of a multipart upload. */
  readonly loaded: Map<number, number>;
  /** Settles the run's promise without waiting for the server. */
  readonly cancel: (reason: Error) => void;
  /** `abort()` or a disconnect ended the run; nothing it does later counts. */
  cancelled: boolean;
  /** The Core command in flight whose outcome decides the run, if any. */
  awaiting: "request" | "complete" | null;
  /**
   * Set once the outcome has been (or is being) announced, while the promise
   * has not settled yet. A start requested then is for the NEXT upload.
   */
  outcome: "completed" | "failed" | null;
}

/** A start requested after the current run's outcome was announced. */
interface QueuedStart {
  file: Blob | null;
  readonly triggered: boolean;
  cancelled: boolean;
  promise: Promise<string | null>;
}

const uploadAborted = (): Error => new Error("[@csbc-dev/s3-uploader] upload aborted.");
const noop = (): void => {};

/**
 * Per-connection state the Shell needs to tell the producer's `sync`
 * snapshot apart from live `update` frames. Written by the transport
 * wrapper `S3._observeSyncFrames`; read by the `bind()` mirror. (Same
 * structure and names as the Stripe Shell's.)
 */
interface RemoteSession {
  /**
   * True once the `sync` response on this connection has been applied —
   * or, while it is still being handled, once the proxy has started to send
   * the calls it held back until then (see `_observeSyncFrames`).
   */
  synced: boolean;
  /**
   * True only while the proxy dispatches what a `sync` response delivers:
   * the snapshot, then any `update` it held while applying it. Cleared
   * before the first held call goes out.
   */
  applyingSync: boolean;
}

/**
 * Where `S3._remoteErrorSeq` stood when an RPC was made, and on which
 * connection. See `S3._coreErrorWindow` / `_coreErrorPublishedSince`.
 */
interface CoreErrorWindow {
  readonly session: RemoteSession | null;
  readonly coreErrors: number;
}

/**
 * Where the Shell's two "this failure has already been reported" signals
 * stood when an operation began — see `_setRpcErrorState`. The
 * `CoreErrorWindow` part is the RPC's own; `connectionFailures` may be the
 * whole upload run's (see `_errorWindow`).
 */
interface ErrorWindow extends CoreErrorWindow {
  /**
   * `S3._connectionFailureSeq` at the start of the upload run (or of a
   * standalone `setWithAck`): the WebSocket failure handler has reported a
   * drop since then iff the counter moved.
   */
  readonly connectionFailures: number;
}

/**
 * A part the server has not signed yet. `expiresAt: 0` makes `_putPart` fetch
 * its URL before the first PUT, the way it refreshes one that has expired.
 */
function unsignedPart(index: number, partSize: number, totalSize: number): MultipartPartUrl {
  const start = index * partSize;
  return { partNumber: index + 1, url: "", range: [start, Math.min(start + partSize, totalSize)], expiresAt: 0 };
}

/**
 * Browser shell. Selects a file (via the `file` JS property) and uploads it
 * **directly** to S3 using a presigned URL obtained from the Core. The
 * payload never crosses the WebSocket — only signing requests, progress
 * reports, and completion notifications do.
 */
export class S3 extends HTMLElement {
  /**
   * wcBindable declaration for the Shell.
   *
   * Properties and inputs are forwarded from the Core: the Shell proxies
   * every observable output and every configurable input, so consumers that
   * read metadata can bind the same way as they would against the Core.
   *
   * Commands are DELIBERATELY NOT forwarded. Core's `requestUpload`,
   * `reportProgress`, `complete`, `completeMultipart`, `abortMultipart`, etc.
   * are internal coordination RPCs between Shell and Core — invoking them
   * from outside the Shell would bypass the XHR pipeline and leave state
   * inconsistent. At the element level we only expose the two high-level
   * orchestration methods that are actually implemented as public members:
   * `upload()` (which runs the full request→PUT→complete flow) and
   * `abort()`. A generic wc-bindable tool that introspects `wcBindable`
   * and calls `element[name](...)` must see exactly those two to avoid
   * runtime method-not-found failures. (Same pattern ai-agent's `<ai-agent>`
   * uses: declares `send` + `abort`, not the full Core command surface.)
   */
  static wcBindable: IWcBindable = {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      ...S3Core.wcBindable.properties,
      { name: "trigger", event: "s3-uploader:trigger-changed" },
    ],
    // The element's own inputs, not a statement about the server: a remote
    // Core refuses `bucket` / `prefix` unless the server opened them.
    //
    // `trigger` is written by bindings, so it is an input too: a binder may
    // treat a member found only in `properties` as output-only. `key` can be
    // set as well but is left out on purpose — it reads back as the key of the
    // current upload, and a two-way binding would pin the next file to it.
    inputs: [...(S3_FULL_CLIENT_DECLARATION.inputs ?? []), { name: "trigger" }],
    commands: [
      { name: "upload", async: true },
      { name: "abort" },
    ],
  };
  static get observedAttributes(): string[] {
    // Only the attributes whose change must propagate immediately into the
    // Core (bucket/prefix/contentType) are observed. The numeric tuning
    // attributes (`multipart-threshold`, `multipart-concurrency`,
    // `put-retries`, `put-stall-timeout`) are read on-demand from their getters at upload start,
    // so observing them would just allocate `attributeChangedCallback`
    // invocations the runtime then no-ops on. They were previously listed
    // here without a matching callback branch, which read as "we sync
    // these too" — misleading for any future maintainer wiring a handler.
    return ["bucket", "prefix", "content-type"];
  }

  /** Default cutoff between single PUT and multipart, in bytes. 8 MiB. */
  static DEFAULT_MULTIPART_THRESHOLD = 8 * 1024 * 1024;
  /** Default parallel part uploads. */
  static DEFAULT_MULTIPART_CONCURRENCY = 4;
  /** Default per-PUT retry budget (on top of the initial attempt). */
  static DEFAULT_PUT_RETRIES = 3;

  private _core: S3Core | null = null;
  private _proxy: RemoteCoreProxy | null = null;
  private _remoteValues: Record<string, unknown> = {};
  private _unbind: (() => void) | null = null;
  private _ws: WebSocket | null = null;
  private _trigger: boolean = false;
  private _file: Blob | null = null;
  private _explicitKey: string = "";
  private _errorState: S3ElementError = null;
  private _hasLocalError: boolean = false;
  /**
   * Monotonic count of non-null `error` values the remote Core PUBLISHED —
   * i.e. delivered by an `update` frame after the current connection's
   * initial `sync` snapshot was applied (see `_countsAsCorePublish`).
   *
   * An RPC snapshots it when made (`_coreErrorWindow`), so on rejection
   * `_coreErrorPublishedSince` lets `_setRpcErrorState` tell "the Core
   * already published this failure" (the counter moved on the same
   * connection: `RemoteShellProxy` forwards the `update` synchronously from
   * `_setError`, ahead of the command's `throw` on the FIFO channel) from
   * "the Core rejected without publishing" (it did not).
   *
   * What is NOT counted, and why (same rule as the Stripe Shell's counter):
   * - `null`. The Core clears its slot (`_setError(null)`) at the start of a
   *   command; that is not a reported failure.
   * - The `sync` snapshot, and the `update`s the proxy delivers with it
   *   (those it held while applying the snapshot). They describe Core state
   *   from BEFORE the producer processed anything this connection sent: the
   *   proxy sends no call until it has applied the snapshot. Yet an RPC can
   *   take its window before the snapshot arrives — the input `setWithAck`s
   *   of `_connectRemote`, an `upload()` started right after connecting (the
   *   pre-sync window, see `_observeSyncFrames`) — so an error they carry
   *   would look like that RPC's publish. Counting them did exactly that,
   *   and a Core validation rejection, which publishes nothing, went
   *   unreported. (An `update` that arrives before the `sync` response never
   *   reaches the mirror: `@wc-bindable/remote` ≥ 0.12 drops it.)
   *
   * Never reset: a reset could make a pre-reset publish look unseen to a
   * window taken before it. Windows are scoped to their `RemoteSession`
   * instead, so a publish on one connection never pairs with an RPC of
   * another (`_endRemoteSession`).
   *
   * The bind mirror still dispatches every non-null delivery — snapshot
   * included — as `s3-uploader:error`; this counter only decides whether the
   * Shell adds a dispatch of its own for a rejected RPC.
   */
  private _remoteErrorSeq: number = 0;
  /**
   * Sync bookkeeping for the current remote connection; `null` while no
   * proxy is attached. Replaced (never reused) by every `_connectRemote`,
   * so a late frame from a torn-down transport cannot mark the new
   * connection synced, and a window taken on one connection never matches
   * an error published on the next.
   */
  private _remoteSession: RemoteSession | null = null;
  /**
   * Monotonic count of WebSocket failures the `onFail` handler reported.
   * Everything an in-flight upload run or `setWithAck` fails with after
   * that — the RPCs `_disposeRemote` rejects with `WC_BINDABLE_DISPOSED`,
   * the cancelled XHRs' "upload aborted." — is a consequence of the drop
   * that has already been reported, so it must not add a second event.
   */
  private _connectionFailureSeq: number = 0;
  /** The currently-running upload(), if any. Used to serialize re-entry. */
  private _currentUpload: Promise<string | null> | null = null;
  /** State of the run behind `_currentUpload`. */
  private _run: UploadRun | null = null;
  /** The next upload, requested after the current run's outcome was announced. */
  private _queued: QueuedStart | null = null;
  /** Resolves once the current run has let go of its slot and of `trigger`. */
  private _tail: Promise<void> = Promise.resolve();
  /**
   * Monotonic counter bumped on every `upload()` start. The `.then(cleanup)`
   * guard uses this (in addition to Promise identity) to determine whether
   * the slot it is clearing is really its own — Promise-identity alone is
   * not enough when a failed upload's rejection can be dispatched AFTER a
   * newer upload has already overwritten `_currentUpload` but BEFORE the
   * new one resolves. Without the generation check, the older promise's
   * `clear` sees `this._currentUpload === promise` is false and correctly
   * skips; but the older promise's handler could still clobber the slot
   * in a contended re-entry scenario. The counter makes the ownership
   * check deterministic.
   */
  private _uploadGeneration: number = 0;
  /**
   * The `onFail` handler currently wired to the active WebSocket, if any.
   * We stash it here (instead of closing over a local `const` only) so
   * `_disposeRemote()` can detach it before calling `ws.close()` — without
   * this, the async `close` event fires after our teardown and re-enters
   * `onFail`, which then tries to set an error on a half-disposed instance
   * and re-dispatches a spurious `s3-uploader:error` event. The `{ once: true }`
   * listener flag also prevented re-entry, but only once per event kind;
   * `error` + `close` still cross-fired.
   */
  private _currentOnFail: (() => void) | null = null;

  private get _isRemote(): boolean {
    return this._proxy !== null;
  }

  constructor() {
    super();
    // In remote mode the Core lives on the server. The browser only ever
    // talks to it through the proxy, so we never instantiate a local S3Core.

    // `completed` is announced while the run's promise is still pending (the
    // command's reply follows the property update). Note it before any
    // listener of the page runs, so that "next file on completed" starts the
    // next file instead of being taken for a repeated click.
    //
    // Only a run that waits for its completion can have completed: the `true`
    // of an upload the user aborted a moment too late can still arrive after
    // the next one has started.
    this.addEventListener("s3-uploader:completed-changed", (e) => {
      const run = this._run;
      if (e.target !== this || (e as CustomEvent).detail !== true) return;
      if (run?.awaiting === "complete") run.outcome = "completed";
    }, { capture: true });
  }

  private _initRemote(): void {
    const url = getRemoteCoreUrl();
    // URL validation (empty, unparseable, wrong scheme) is extracted to a
    // helper in `./remoteConnection.ts` (C7-#2) so the element method below
    // stays focused on wiring up the WebSocket + proxy + bind chain. The
    // helper throws descriptive errors that `connectedCallback`'s try/catch
    // forwards through `_setErrorState`.
    validateRemoteCoreUrl(url);
    const ws = new WebSocket(url);
    this._ws = ws;
    let opened = false;
    let failed = false;
    ws.addEventListener("open", () => { opened = true; }, { once: true });
    const onFail = () => {
      if (failed) return;
      failed = true;
      if (this._ws !== ws) return;
      // Hard-stop any in-flight upload: stop its workers and retries and
      // cancel every running XHR.
      // Without this, a WS drop mid-multipart leaves the browser PUTting
      // parts to S3 over a dead control channel — the bandwidth waste is bad
      // enough, but the real problem is that completeMultipart() eventually
      // fails and we cannot signal abortMultipart through the dead proxy,
      // so S3 keeps the orphan parts. Server-side cleanup (Core.abort on
      // ws.close — see README) does the actual S3 cancellation; this path
      // just stops the client from making it worse.
      if (this._run) {
        this._stopDataPlane(this._run);
        if (!this._run.cancelled) this._run.outcome = "failed";
      }
      // This drop is the one failure reported for whatever is in flight:
      // the cancelled XHRs reject with "upload aborted.", and
      // `_disposeRemote()` below rejects every pending RPC / `setWithAck`
      // with `WC_BINDABLE_DISPOSED`. Their handlers compare this counter
      // with their `ErrorWindow` and stay silent, so the event subscribers
      // get is the one below — it names the cause and the URL, which the
      // consequential rejections do not.
      this._connectionFailureSeq++;
      this._setErrorState(new Error(
        `[@csbc-dev/s3-uploader] WebSocket connection ${opened ? "lost" : "failed"}: ${url}`
      ));
      this._resetRemoteBusyState();
      // Tear the remote machinery down in place. Without this, `_proxy`
      // stays non-null — so `_isRemote` stays true, subsequent upload() calls
      // route to the dead proxy with `timeoutMs: 0`, and the caller waits
      // forever for an ack that will never come. Disposing here flips the
      // element into a well-defined "remote unavailable" state, from which
      // the next upload() (`_reconnectIfDropped`) or a disconnect/reconnect
      // DOM cycle cleanly re-enters `_initRemote()`.
      this._disposeRemote();
    };
    this._currentOnFail = onFail;
    ws.addEventListener("error", onFail, { once: true });
    ws.addEventListener("close", onFail, { once: true });
    const transport = new WebSocketClientTransport(ws);
    this._connectRemote(transport);
  }

  /**
   * Tear down the remote proxy + bind subscription + WebSocket so `_isRemote`
   * flips back to false. Safe to call when nothing is attached (no-op).
   * Reached from both the failure handler (`onFail`) and the normal DOM
   * teardown (`disconnectedCallback`).
   */
  private _disposeRemote(): void {
    if (this._unbind) {
      this._unbind();
      this._unbind = null;
    }
    if (this._proxy) {
      try { this._proxy.dispose(); } catch { /* already disposed */ }
      this._proxy = null;
    }
    this._remoteValues = {};
    this._endRemoteSession();
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      // Detach the `onFail` listeners BEFORE closing. `ws.close()` dispatches
      // the `close` event asynchronously; if the listener is still attached
      // at dispatch time, it re-runs `_setErrorState`, `_resetRemoteBusyState`,
      // and the teardown recursion, which double-dispatches
      // `s3-uploader:error` to subscribers and transiently re-flips
      // loading/uploading. The `{ once: true }` flag is per-event-kind, so an
      // earlier `error` event does not stop the subsequent `close` handler
      // from firing. Explicit detachment is the only way to guarantee a
      // single failure dispatch per socket.
      const onFail = this._currentOnFail;
      if (onFail) {
        try { ws.removeEventListener("error", onFail); } catch { /* noop */ }
        try { ws.removeEventListener("close", onFail); } catch { /* noop */ }
      }
      this._currentOnFail = null;
      try { ws.close(); } catch { /* already closed */ }
    } else {
      this._currentOnFail = null;
    }
  }

  private _resetRemoteBusyState(): void {
    if (this._remoteValues.loading) {
      this._remoteValues.loading = false;
      this.dispatchEvent(new CustomEvent("s3-uploader:loading-changed", { detail: false, bubbles: true }));
    }
    if (this._remoteValues.uploading) {
      this._remoteValues.uploading = false;
      this.dispatchEvent(new CustomEvent("s3-uploader:uploading-changed", { detail: false, bubbles: true }));
    }
  }

  private _setErrorState(error: unknown): void {
    // Normalise to something that satisfies the typed error union. Non-Error
    // throws (strings, plain objects, nullish values) are re-wrapped by the
    // shared helper so consumers receive a stable interface regardless of
    // how the provider / remote transport phrased the rejection. Core uses
    // the same helper, so local and remote consumers observe identical shape.
    const normalised: S3ElementError = normaliseError(error);
    this._errorState = normalised;
    this._hasLocalError = true;
    this.dispatchEvent(new CustomEvent("s3-uploader:error", { detail: normalised, bubbles: true }));
  }

  private _clearErrorState(): void {
    if (!this._hasLocalError) return;
    this._hasLocalError = false;
    this._errorState = null;
    // Dispatch `null` as detail rather than `this.error` (which, in remote
    // mode, would re-read `_remoteValues.error` and could surface the
    // remote-side error a second time — duplicating an event the bind()
    // mirror already delivered). The semantic of this method is "this Shell
    // is no longer the source of an error"; the only honest detail for that
    // signal is `null`. If the remote Core still holds a non-null error
    // value, its own `s3-uploader:error` (delivered through the bind mirror)
    // remains the authoritative event for that state — and `this.error`
    // continues to reflect that remote value for any consumer that polls
    // the property after this clear. The remote-aware getter logic in
    // `get error()` (which prefers `_remoteValues.error` once
    // `_hasLocalError` flips to false) keeps the read side consistent
    // without forcing this clear to re-emit the remote's signal.
    this.dispatchEvent(new CustomEvent("s3-uploader:error", { detail: null, bubbles: true }));
  }

  /**
   * Snapshot the "already reported" signals for an operation starting now.
   * Pass the upload run's own window as `run` for an RPC inside that run, so
   * a WebSocket drop is matched against the whole run (every later failure
   * of the run is its consequence) while a Core publish is matched against
   * this RPC alone.
   */
  private _errorWindow(run?: ErrorWindow): ErrorWindow {
    return {
      connectionFailures: run ? run.connectionFailures : this._connectionFailureSeq,
      ...this._coreErrorWindow(),
    };
  }

  /**
   * Wrap a client transport so the Shell can see which deliveries are the
   * producer's `sync` snapshot. `@wc-bindable/remote` (≥ 0.13) handles a
   * `sync` response synchronously inside the handler call, in this order:
   * it dispatches the snapshot's values, then the `update`s that arrived
   * while it did so, then sends the calls made before the response, which
   * it has held back until now. Flagging the session from the start of that
   * call until the first of those sends marks exactly the snapshot
   * deliveries.
   *
   * Why the Shell needs to know: an `error` value carried by `sync` is the
   * Core's state from before the producer processed anything this
   * connection sent. The input `setWithAck`s `_connectRemote` makes, and an
   * `upload()` started right after connecting, are made before the snapshot
   * arrives and take their error window then, but go out only after it has
   * been applied. So the moment a command's Core publish can start is
   * "after the snapshot", which is what `_countsAsCorePublish` encodes. The
   * flag is dropped at the first held call, not when the handler returns:
   * on a transport that delivers the producer's reply synchronously, that
   * call's publish arrives before the handler returns, and it must count.
   * (Same wrapper as the Stripe Shell's.)
   *
   * Transparent otherwise: `send` / `onClose` / `dispose` delegate as
   * method calls (so `this` binding inside the transport is preserved).
   */
  private _observeSyncFrames(transport: ClientTransport, session: RemoteSession): ClientTransport {
    const observed: ClientTransport = {
      send: (message) => {
        // A send while a `sync` response is being handled is the first call
        // the proxy held for it: the snapshot has been dispatched.
        if (session.applyingSync) {
          session.applyingSync = false;
          session.synced = true;
        }
        transport.send(message);
      },
      onMessage: (handler) => transport.onMessage((message) => {
        if (message.type !== "sync") {
          handler(message);
          return;
        }
        session.applyingSync = true;
        try {
          handler(withOptionalSurface(message));
        } finally {
          session.applyingSync = false;
          session.synced = true;
        }
      }),
    };
    if (typeof transport.onClose === "function") {
      observed.onClose = (handler) => transport.onClose!(handler);
    }
    if (typeof transport.dispose === "function") {
      observed.dispose = () => transport.dispose!();
    }
    return observed;
  }

  /**
   * True when an `error` delivery on `session` is a Core publish that
   * `_remoteErrorSeq` counts: a live `update` frame on the current
   * connection, after its `sync` snapshot was applied.
   */
  private _countsAsCorePublish(session: RemoteSession): boolean {
    return session === this._remoteSession && session.synced && !session.applyingSync;
  }

  /**
   * Snapshot taken when an RPC is made (see `_remoteErrorSeq`). With an
   * in-process Core there is no `bind()` mirror; the window then has no
   * session and `_coreErrorPublishedSince` always answers `false`.
   */
  private _coreErrorWindow(): CoreErrorWindow {
    return { session: this._remoteSession, coreErrors: this._remoteErrorSeq };
  }

  /**
   * Whether the remote Core published an `error` on the same connection
   * after `since` was taken. Neither the `sync` snapshot nor an error that
   * was already there when the RPC was made counts (see `_remoteErrorSeq`).
   * If the connection was torn down or replaced in between, the answer is
   * `false`: whatever the old Core published can no longer be paired with
   * the call. (The Stripe Shell's method of the same name returns the
   * published error, whose `code` it needs; this Shell only needs to know
   * whether there was one.)
   */
  private _coreErrorPublishedSince(since: CoreErrorWindow): boolean {
    if (since.session === null || since.session !== this._remoteSession) return false;
    return this._remoteErrorSeq !== since.coreErrors;
  }

  /**
   * Close the books on the current remote connection. The counter itself
   * stays monotonic; dropping the session is what keeps a window taken on
   * this connection from pairing with a publish on the next one.
   */
  private _endRemoteSession(): void {
    this._remoteSession = null;
  }

  /** @internal — visible for testing */
  _connectRemote(transport: ClientTransport): void {
    // Defend against dual-attached state. If a caller (test, integration
    // harness, external mutator) has already wired a local Core via
    // `attachLocalCore`, the element would otherwise operate in an
    // undefined mix: `_isRemote` would return true because `_proxy` is
    // being installed, but attribute-sync and `upload()` dispatch also
    // consult `_core` — leading to inconsistent duplicated state changes
    // and duplicate S3 requests.
    if (this._core) {
      throw new Error("[@csbc-dev/s3-uploader] _connectRemote() called while a local Core is already attached. Call disconnectedCallback / detach first.");
    }
    // Fresh per connection (see `_remoteSession`). Assigned after the proxy
    // so a throwing `createRemoteCoreProxy` (its initial `sync` send can
    // fail) leaves neither field set.
    const session: RemoteSession = { synced: false, applyingSync: false };
    this._proxy = createRemoteCoreProxy(S3_FULL_CLIENT_DECLARATION, this._observeSyncFrames(transport, session));
    this._remoteSession = session;
    this._unbind = bind(this._proxy, (name, value) => {
      this._remoteValues[name] = value;
      if (name === "error" && value != null) {
        // Count a Core publish (see `_remoteErrorSeq` for what is left out:
        // `null`, the `sync` snapshot and the updates delivered with it).
        if (this._countsAsCorePublish(session)) {
          this._remoteErrorSeq++;
          // While the run waits for a command, the Core's error is that
          // command's: the rejection follows, and the run is over.
          if (this._run?.awaiting && !this._run.cancelled) this._run.outcome = "failed";
        }
        // A non-null remote error — published or synced — supersedes an
        // older local error so `el.error` agrees with the event dispatched
        // below; otherwise the getter's `_hasLocalError` branch would keep
        // returning, say, the previous run's PUT failure. A `null` delivery
        // (the Core clearing its slot as a command starts) leaves the local
        // layer alone. Same rule as the Stripe Shell's mirror.
        this._hasLocalError = false;
        this._errorState = null;
      }
      const prop = S3.wcBindable.properties.find(p => p.name === name);
      /* v8 ignore start -- bind callback names always come from declared wcBindable properties */
      if (prop) {
        this.dispatchEvent(new CustomEvent(prop.event, { detail: value, bubbles: true }));
      }
      /* v8 ignore stop */
    });
    // Push attribute-derived inputs to the server so the Core knows which
    // bucket/prefix/contentType to sign against. The server decides: unless it
    // opened `bucket` / `prefix` (`S3Core.withClientAccess`) it refuses them
    // and keeps its own values, and the refusal is dispatched as an error.
    //
    // Sync is gated on `hasAttribute`, NOT on the value being truthy. An
    // explicit `prefix=""` is a legitimate way to override a server-side
    // default (e.g. Core.prefix pre-seeded to "user/123/") back to empty,
    // and silently skipping it would let the server's seeded prefix leak
    // through after the client connects. `attributeChangedCallback` fires
    // before `_proxy` exists (during upgrade), so the empty-string sync
    // must happen here or not at all.
    //
    // These acks are made before the `sync` response arrives, and the proxy
    // holds them until it has applied the snapshot. A socket that never
    // opens therefore rejects all of them with `WC_BINDABLE_DISPOSED` right
    // after `onFail` reported the failed connection — `_setRpcErrorState`
    // (not `_setErrorState`) keeps that to the one event. Being made
    // pre-sync is also why a stale `error` in the snapshot must not count as
    // their Core publish: a Core subclass whose input setter refuses the
    // value publishes nothing, and its rejection must still be dispatched
    // (see `_remoteErrorSeq`).
    const since = this._errorWindow();
    if (this.hasAttribute("bucket")) {
      this._proxy!.setWithAck("bucket", this.bucket).catch((e: unknown) => this._setRpcErrorState(explainRefusedInput("bucket", e), since));
    }
    if (this.hasAttribute("prefix")) {
      this._proxy!.setWithAck("prefix", this.prefix).catch((e: unknown) => this._setRpcErrorState(explainRefusedInput("prefix", e), since));
    }
    if (this.hasAttribute("content-type")) {
      this._proxy!.setWithAck("contentType", this.contentType).catch((e: unknown) => this._setRpcErrorState(e, since));
    }
  }

  /** @internal — used by tests / advanced setups to inject a local Core */
  attachLocalCore(core: S3Core): void {
    // Mirror of `_connectRemote`'s guard. A Shell with `_proxy` set already
    // has a RemoteCoreProxy handling its method dispatch; installing a
    // second, local Core on top would duplicate every attribute-sync write
    // and every upload() side-effect between the two pipes.
    if (this._proxy) {
      throw new Error("[@csbc-dev/s3-uploader] attachLocalCore() called while a remote proxy is already attached. Call disconnectedCallback / detach first.");
    }
    this._core = core;
    // Sync gating mirrors `_connectRemote`'s `hasAttribute` rule (NOT a
    // truthy-value rule). An explicit empty-string attribute (`prefix=""`,
    // `bucket=""`) is a legitimate way to override a Core that was
    // pre-seeded server-side or by a previous attach — silently skipping
    // empty strings here would let the seeded value leak through. Symmetry
    // with the remote path also keeps `attachLocalCore` as a true drop-in
    // alternative for tests / advanced setups.
    if (this.hasAttribute("bucket")) this._core.bucket = this.bucket;
    if (this.hasAttribute("prefix")) this._core.prefix = this.prefix;
    if (this.hasAttribute("content-type")) this._core.contentType = this.contentType;
  }

  // --- Input attributes ---

  /**
   * DOM-reflected input attributes. The setter routes null/undefined through
   * `removeAttribute` instead of letting `setAttribute(name, null)` stringify
   * the value to the literal `"null"` — which would roundtrip through the
   * getter as the string "null" (a legitimate-looking bucket/prefix name
   * that AWS would then sign as-is). Matches DOMString reflection idioms:
   * `el.title = null` clears the attribute rather than setting `title="null"`.
   */
  get bucket(): string { return this.getAttribute("bucket") || ""; }
  set bucket(value: string | null | undefined) {
    if (value == null) this.removeAttribute("bucket");
    else this.setAttribute("bucket", value);
  }

  get prefix(): string { return this.getAttribute("prefix") || ""; }
  set prefix(value: string | null | undefined) {
    if (value == null) this.removeAttribute("prefix");
    else this.setAttribute("prefix", value);
  }

  get contentType(): string { return this.getAttribute("content-type") || ""; }
  set contentType(value: string | null | undefined) {
    if (value == null) this.removeAttribute("content-type");
    else this.setAttribute("content-type", value);
  }

  /** Bytes; uploads larger than this go through multipart. */
  get multipartThreshold(): number {
    const v = this.getAttribute("multipart-threshold");
    const n = v != null ? Number(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : S3.DEFAULT_MULTIPART_THRESHOLD;
  }
  set multipartThreshold(value: number) {
    this.setAttribute("multipart-threshold", String(value));
  }

  /** Parallel part uploads when in multipart mode. */
  get multipartConcurrency(): number {
    const v = this.getAttribute("multipart-concurrency");
    const n = v != null ? Number(v) : NaN;
    return Number.isInteger(n) && n > 0 ? n : S3.DEFAULT_MULTIPART_CONCURRENCY;
  }
  set multipartConcurrency(value: number) {
    this.setAttribute("multipart-concurrency", String(value));
  }

  /** Retries per PUT (single or part) on top of the initial attempt. 0 disables retry. */
  get putRetries(): number {
    const v = this.getAttribute("put-retries");
    if (v == null) return S3.DEFAULT_PUT_RETRIES;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : S3.DEFAULT_PUT_RETRIES;
  }
  set putRetries(value: number) {
    this.setAttribute("put-retries", String(value));
  }

  /**
   * Milliseconds without any upload progress after which a PUT is given up and
   * retried. 0 (the default) waits for as long as the browser does.
   */
  get putStallTimeout(): number {
    const v = this.getAttribute("put-stall-timeout");
    const n = v != null ? Number(v) : NaN;
    // Above 2^31 - 1 a timer fires at once instead of late.
    return Number.isFinite(n) && n > 0 ? Math.min(n, 2 ** 31 - 1) : 0;
  }
  set putStallTimeout(value: number) {
    this.setAttribute("put-stall-timeout", String(value));
  }

  // --- JS-only properties ---

  get file(): Blob | null { return this._file; }
  set file(value: Blob | null) { this._file = value; }

  private _requestedKey(): string {
    return this._explicitKey || this.getAttribute("key") || "";
  }

  /**
   * Optional explicit object key. When unset, we derive one from the file
   * name (if available) or fall back to a timestamp-based key.
   */
  get key(): string {
    if (this._isRemote) {
      const resolved = this._remoteValues.key;
      if (typeof resolved === "string" && resolved) return resolved;
    } else {
      const resolved = this._core?.key;
      if (resolved) return resolved;
    }
    return this._requestedKey();
  }
  set key(value: string | null | undefined) {
    // Accept null/undefined symmetrically with the bucket / prefix /
    // contentType setters so callers can clear an explicit key by writing
    // `el.key = null` rather than the somewhat surprising `el.key = ""`.
    // Internally stores as the empty string to keep `_requestedKey()`'s
    // truthy-test branching simple.
    this._explicitKey = value || "";
  }

  // --- Output state ---

  /** Where the object is stored: the server's prefix and the key. */
  get objectKey(): string {
    if (this._isRemote) return (this._remoteValues.objectKey as string) ?? "";
    return this._core?.objectKey ?? "";
  }

  get url(): string {
    if (this._isRemote) return (this._remoteValues.url as string) ?? "";
    return this._core?.url ?? "";
  }

  get etag(): string {
    if (this._isRemote) return (this._remoteValues.etag as string) ?? "";
    return this._core?.etag ?? "";
  }

  get progress(): S3Progress {
    if (this._isRemote) {
      return (this._remoteValues.progress as S3Progress) ?? { loaded: 0, total: 0, phase: "idle" };
    }
    return this._core?.progress ?? { loaded: 0, total: 0, phase: "idle" };
  }

  get loading(): boolean {
    if (this._isRemote) return (this._remoteValues.loading as boolean) ?? false;
    return this._core?.loading ?? false;
  }

  get uploading(): boolean {
    if (this._isRemote) return (this._remoteValues.uploading as boolean) ?? false;
    return this._core?.uploading ?? false;
  }

  get completed(): boolean {
    if (this._isRemote) return (this._remoteValues.completed as boolean) ?? false;
    return this._core?.completed ?? false;
  }

  get metadata(): S3ObjectMetadata | null {
    if (this._isRemote) return (this._remoteValues.metadata as S3ObjectMetadata | null) ?? null;
    return this._core?.metadata ?? null;
  }

  get error(): S3ElementError {
    if (this._isRemote) {
      if (this._hasLocalError) return this._errorState;
      // Has the remote Core ever published an `error` value on this
      // connection? `_remoteValues` is initialised as an empty object and
      // the `bind()` callback only writes keys for properties the server
      // has actually emitted — so the `in` check is our explicit sentinel
      // for "remote Core has delivered an error snapshot (including an
      // explicit null-clear), prefer it". When the remote side has never
      // spoken about errors, fall through to the local error state so
      // pre-remote failures (e.g. `_initRemote` itself threw) remain
      // visible. Using `in` rather than `!== undefined` guarantees the
      // behaviour survives future `_remoteValues` initialisation shape
      // changes that might default the slot to `undefined`.
      return "error" in this._remoteValues
        ? (this._remoteValues.error as S3ElementError)
        : this._errorState;
    }
    // In-process Core: read the original exception (`core.originalError`),
    // not the plain `{ name, message }` projection `core.error` publishes
    // for the wire, so a local element keeps exposing the real `Error`
    // instance (class, `stack`) exactly as it did before the projection
    // existed.
    return this._core?.originalError ?? this._errorState;
  }

  // --- Trigger ---

  get trigger(): boolean { return this._trigger; }

  /**
   * Setter for the `trigger` edge-driven command.
   *
   * `trigger` is an edge-driven command, NOT a piece of synchronised state:
   * only the rising edge from `false` to `true` at a moment when no upload
   * is in flight starts a fresh upload. Assigning `true` in any of these
   * cases is a silent no-op — no state change, no `s3-uploader:trigger-changed`
   * event, no duplicate `upload()` call:
   *
   *   1. An upload is already in flight (`_currentUpload` is non-null).
   *   2. `trigger` is already `true` (flip from true→true).
   *
   * An upload whose outcome has been announced is not "in flight" in this
   * sense: `trigger = true` from a `completed` or `error` listener starts the
   * next upload as soon as the finished one has settled (see `_queueNext`).
   *
   * Assigning `false` is always a no-op for the command side (the falling
   * edge is reserved for the completion handler below to reset the flag).
   *
   * This asymmetry is deliberate: consumers binding `trigger` to a reactive
   * framework expect "please upload" idempotency, i.e. rapid repeated
   * `trigger=true` writes should not cancel the in-flight upload and start
   * a second one, and should not leak a second `s3-uploader:trigger-changed`
   * event pair. If you need "cancel the in-flight upload and start a new
   * one", call `abort()` + `upload()` explicitly (see `upload()`'s JSDoc
   * for the correct sequence); `trigger` does not offer that escape hatch.
   *
   * When `trigger=true` is set with no `file` selected, `trigger` briefly
   * flips true→false as the no-op `upload()` rejects; the failure is reported
   * only via the `s3-uploader:error` event, not by `trigger` staying high.
   */
  set trigger(value: boolean) {
    const v = !!value;
    if (v) {
      // If an upload is already in flight, swallow the re-trigger rather than
      // firing a second upload() that would abort the first. The prior
      // behavior called upload() unconditionally, so a rapid `trigger=true;
      // trigger=true;` from a bound checkbox would race the first upload
      // into a cancel before it had a chance to make progress — even though
      // the consumer's intent was "please upload", which is already happening.
      // Fall-through remains: a trigger flip from true-to-true is a no-op,
      // and the falling edge does nothing (upload start happens on the
      // rising edge only).
      //
      // No `s3-uploader:trigger-changed` event is dispatched on the no-op path.
      // That event signals an observable state transition of the trigger
      // property; since the property value does not change (and no fresh
      // upload is started), emitting it would be misleading. This is
      // documented in the README's `<s3-uploader>` property table.
      if (this._queued) return;
      if (this._currentUpload) {
        if (this._run?.outcome) this._queueNext(true).catch(noop);
        return;
      }
      this._startTriggered(() => this.upload()).catch(noop);
    }
  }

  /** Run `start` with `trigger` raised until the upload settles. */
  private _startTriggered(start: () => Promise<string | null>): Promise<string | null> {
    this._trigger = true;
    this.dispatchEvent(new CustomEvent("s3-uploader:trigger-changed", { detail: true, bubbles: true }));
    const promise = start();
    this._tail = promise.then(noop, noop).then(() => {
      this._trigger = false;
      this.dispatchEvent(new CustomEvent("s3-uploader:trigger-changed", { detail: false, bubbles: true }));
    });
    return promise;
  }

  // --- Methods ---

  private _deriveKey(file: Blob): string {
    const requested = this._requestedKey();
    if (requested) return requested;
    const name = (file as File).name;
    if (name) return name;
    return `upload-${Date.now()}`;
  }

  /**
   * Unified local/remote async dispatcher. `local` is a function that runs
   * against the already-resolved local Core; `remoteName` is the Core-side
   * wc-bindable command name invoked through the proxy. Async commands
   * disable the proxy timeout (`timeoutMs: 0`) because long uploads routinely
   * outlive the 30s default — presign itself is fast but the surrounding
   * flow holds the proxy slot until the PUT + post-process finish.
   *
   * Collapses seven formerly-duplicated `if (this._isRemote) … else …`
   * templates into one call shape (C7-#8). The `local` arg is a thunk over
   * `this._core` so TypeScript can type-check the `Core.method(args…)` call
   * at each call site; the remote branch is typed as `Promise<unknown>` and
   * cast once at the return — matching the raw proxy API shape, which is
   * string-indexed RPC.
   *
   * Trailing `undefined` arguments are dropped before they reach the proxy
   * (see `trimTrailingUndefined`); the local branch passes them through as
   * ordinary omitted optionals.
   */
  private async _dispatchAsync<T>(
    remoteName: string,
    remoteArgs: readonly unknown[],
    local: (core: S3Core) => Promise<T>,
  ): Promise<T> {
    if (this._isRemote) {
      return await this._proxy!.invokeWithOptions(remoteName, trimTrailingUndefined(remoteArgs), { timeoutMs: 0 }) as T;
    }
    if (!this._core) throw new Error("[@csbc-dev/s3-uploader] no core attached.");
    return await local(this._core);
  }

  /**
   * Fire-and-forget variant for commands whose return value the Shell does
   * not consume (progress reports, abortMultipart cleanup, and the abort()
   * RPC itself). Proxy errors are swallowed because the commands are
   * advisory — a transport hiccup on `reportProgress` is noise, and the
   * abort cleanup path has no recovery handler the caller could usefully
   * react to.
   *
   * IMPORTANT: the remote branch uses `proxy.invoke(name, ...args)` which is
   * *variadic*, not array-taking. Passing an array as a single argument would
   * arrive server-side as one array-typed value; `Core.reportProgress` /
   * `Core.abortMultipart` would then fail their `Number.isFinite` / `if
   * (!key || !uploadId)` guards and the bug would be silently swallowed by
   * the `.catch(() => {})` below. Spreading `...remoteArgs` preserves the
   * expected call shape.
   *
   * Pre-attach / pre-connect calls (no `_proxy`, no `_core`) silently no-op.
   * The Shell only wires through `_dispatchFireAndForget` from inside its
   * own upload pipeline (`_reportProgress`, `_abortMultipartFireAndForget`,
   * `_abortFireAndForget`), all of which presuppose an active upload — so
   * the only way the no-op branch is reached is from an `abort()` issued
   * before `connectedCallback` ever ran (no upload to abort) or after
   * `disconnectedCallback` tore down the proxy/Core. Both are valid no-op
   * cases — there is nothing to advise — and treating them as warnings would
   * spam the console for normal teardown.
   */
  private _dispatchFireAndForget(
    remoteName: string,
    remoteArgs: readonly unknown[],
    local: (core: S3Core) => void,
  ): void {
    if (this._isRemote) {
      this._proxy!.invoke(remoteName, ...trimTrailingUndefined(remoteArgs)).catch(() => {});
      return;
    }
    if (this._core) local(this._core);
  }

  private _requestUpload(key: string, size: number, contentType?: string): Promise<PresignedUpload> {
    return this._dispatchAsync(
      "requestUpload",
      [key, size, contentType],
      (core) => core.requestUpload(key, size, contentType),
    );
  }

  private _requestMultipart(key: string, size: number, contentType?: string): Promise<MultipartInit> {
    return this._dispatchAsync(
      "requestMultipartUpload",
      [key, size, contentType],
      (core) => core.requestMultipartUpload(key, size, contentType),
    );
  }

  private _reportProgress(loaded: number, total: number): void {
    this._dispatchFireAndForget(
      "reportProgress",
      [loaded, total],
      (core) => core.reportProgress(loaded, total),
    );
  }

  private _complete(key: string, etag?: string): Promise<string> {
    return this._dispatchAsync(
      "complete",
      [key, etag],
      (core) => core.complete(key, etag),
    );
  }

  private _completeMultipart(key: string, uploadId: string, parts: MultipartPart[]): Promise<string> {
    return this._dispatchAsync(
      "completeMultipart",
      [key, uploadId, parts],
      (core) => core.completeMultipart(key, uploadId, parts),
    );
  }

  /**
   * Number of seconds of remaining TTL below which we eagerly re-sign a part
   * URL before using it. The default 900 s presign window is shorter than a
   * single slow part can take on a thin link, so for upload runs that exceed
   * the initial window the tail parts would 403 at PUT time. 60 s is enough
   * margin for the PUT handshake + any clock skew between browser and S3.
   */
  private static readonly _PART_URL_REFRESH_MARGIN_MS = 60_000;

  private _signMultipartPart(key: string, uploadId: string, partNumber: number): Promise<PresignedUpload> {
    return this._dispatchAsync(
      "signMultipartPart",
      [key, uploadId, partNumber],
      (core) => core.signMultipartPart(key, uploadId, partNumber),
    );
  }

  private _abortMultipartFireAndForget(key: string, uploadId: string): void {
    this._dispatchFireAndForget(
      "abortMultipart",
      [key, uploadId],
      // Core.abortMultipart is async, but we ignore the returned promise —
      // the whole point of fire-and-forget is that the Shell does not wait
      // for S3's cleanup ack. Swallow the rejection to match the remote
      // branch's silent-drop behaviour.
      (core) => { core.abortMultipart(key, uploadId).catch(() => {}); },
    );
  }

  /**
   * Run the full upload flow. Routes through multipart automatically when
   * `file.size > multipartThreshold`. Resolves with the final download URL.
   *
   * Re-entry is no-op: if a previous upload() is still in flight when this
   * is called (e.g. a rapid double-trigger, or `trigger=true` firing twice
   * from a bound checkbox), we return the existing in-flight promise rather
   * than abort-and-replace. This matches the `trigger=true` setter's
   * semantics and prevents two uploads from sharing the Core's single upload
   * session or leaking a half-initialised multipart
   * uploadId on S3 (Core's `_multipart` slot is single-valued).
   *
   * The exception is a call made once the outcome has been announced — from a
   * `completed` or `error` listener, typically. The promise of that run is
   * still pending for a moment, but the call can only mean the next upload, so
   * it is started right after (`_queueNext`) and gets a promise of its own.
   *
   * Consumers who genuinely want to cancel an in-flight upload and restart
   * with new inputs MUST await the in-flight promise's settlement before
   * calling `upload()` again — `abort()` does not synchronously null the
   * slot (see `abort()`'s JSDoc), so an immediate `upload()` right after
   * `abort()` would still observe the aborting promise and return it
   * instead of starting a fresh run. The correct pattern is:
   *
   * ```
   * const p = el.upload();
   * // …later…
   * el.abort();
   * await p.catch(() => {}); // let the prior run unwind & clear the slot
   * await el.upload();       // now starts fresh
   * ```
   *
   * Or, equivalently, capture the returned promise from `upload()` once and
   * reuse the `await … .catch(() => {})` pattern above before each fresh start.
   */
  async upload(): Promise<string | null> {
    if (this._queued) return this._queued.promise;
    if (this._currentUpload) {
      if (this._run?.outcome) return this._queueNext(false);
      // Return the in-flight promise directly. The caller's expectation
      // "please upload" is already satisfied by the in-flight run; duplicate
      // re-entry should resolve to the same outcome, not blow away and
      // restart (which used to race XHR state and leak multipart uploadIds).
      return this._currentUpload;
    }
    return this._start(this._file);
  }

  /**
   * Start the upload requested after the current run's outcome was announced,
   * once that run has settled. The file is taken now, because the caller has just set it.
   * One upload is queued at most; asking again returns the same promise.
   */
  private _queueNext(triggered: boolean): Promise<string | null> {
    const queued = { file: this._file, triggered, cancelled: false } as QueuedStart;
    queued.promise = this._tail.then(() => {
      if (queued.cancelled) throw uploadAborted();
      this._queued = null;
      const start = (): Promise<string | null> => this._start(queued.file);
      return triggered ? this._startTriggered(start) : start();
    });
    this._queued = queued;
    return queued.promise;
  }

  /**
   * Open a new connection if the previous one dropped. Dropping disposes the
   * proxy (`onFail`), and nothing else brings it back short of re-inserting the
   * element — an idle socket cut by a proxy would leave the page unable to
   * upload for good. Only an upload does this, not a timer: the element has
   * nothing to say to the server in between.
   */
  private _reconnectIfDropped(): void {
    if (this._isRemote || this._core || !this.isConnected) return;
    if (!_getInternalConfig().remote.enableRemote) return;
    this._initRemote();
  }

  private async _start(file: Blob | null): Promise<string | null> {
    if (!file) {
      const err = new Error("[@csbc-dev/s3-uploader] file is required. Set the .file property before triggering upload.");
      this._setErrorState(err);
      throw err;
    }
    // A failure the Shell reported (a PUT, say) belongs to the run it ended.
    this._clearErrorState();
    try {
      this._reconnectIfDropped();
    } catch (e: unknown) {
      this._setErrorState(e);
      throw e;
    }
    const key = this._deriveKey(file);
    const contentType = this.contentType || file.type || undefined;

    // Capture this run's generation. The cleanup guard below re-checks it so
    // a reject from an older upload (fired after a newer upload has already
    // taken ownership of the slot) does not blow away the newer slot. Pure
    // Promise-identity comparison was nearly sufficient but relied on the
    // assumption that every reject path would race the overwrite correctly —
    // the generation counter makes the ownership test deterministic.
    const myGen = ++this._uploadGeneration;
    let cancel!: (reason: Error) => void;
    const cancelled = new Promise<never>((_resolve, reject) => { cancel = reject; });
    const run: UploadRun = {
      // A failure of this run is reported at most once (see
      // `_setRpcErrorState` / `_setTransferErrorState`).
      window: this._errorWindow(),
      stop: new AbortController(),
      xhrs: new Set(),
      loaded: new Map(),
      cancel,
      cancelled: false,
      awaiting: null,
      outcome: null,
    };
    this._run = run;
    const work = (file.size > this.multipartThreshold)
      ? this._doMultipart(key, file, contentType, run)
      : this._doSingle(key, file, contentType, run);
    // `abort()` settles the promise at once. The work may be stuck behind a
    // command the server never answers (a post-process hook that hangs), and
    // waiting for it would keep the slot, and with it the element, unusable.
    const promise = Promise.race([work, cancelled]);
    this._currentUpload = promise;
    // Use .then(cleanup, cleanup) — NOT .finally() — for the bookkeeping
    // chain. promise.finally(cb) returns a *new* promise that mirrors the
    // original's rejection; since nobody handles that one, every failed
    // upload would otherwise surface as an unhandledrejection. The two-arg
    // .then form runs cleanup on both branches and returns a promise that
    // resolves with undefined regardless of the original outcome.
    const clear = (): void => {
      // Only clear the slot if it still points at us AND our generation is
      // still the active one. A re-entrant upload() may have already replaced
      // both; a stale reject should NOT clear the newer slot.
      if (this._currentUpload === promise && this._uploadGeneration === myGen) {
        this._currentUpload = null;
        this._run = null;
      }
    };
    this._tail = promise.then(clear, clear);
    return promise;
  }

  /** Stop a run's XHRs, retries and backoff sleeps. Its promise is left alone. */
  private _stopDataPlane(run: UploadRun): void {
    run.stop.abort();
    cancelXhrs(run.xhrs);
  }

  /**
   * End the current run (and drop a queued one) on behalf of `abort()` or a
   * disconnect: settle its promise now and report it, unless a failure of the
   * run has been reported already. A completed run is left to settle as such.
   */
  private _cancelRun(): void {
    if (this._queued) {
      this._queued.cancelled = true;
      this._queued = null;
    }
    const run = this._run;
    if (!run || run.cancelled || run.outcome === "completed") return;
    run.cancelled = true;
    this._stopDataPlane(run);
    const err = uploadAborted();
    run.cancel(err);
    if (run.outcome === null) this._setTransferErrorState(err, run.window);
  }

  /**
   * Report a failure that ends `run`. Silent for a cancelled run: `_cancelRun`
   * has reported it, and what fails afterwards is only its consequence.
   */
  private _failRun(run: UploadRun, report: () => void): void {
    if (run.cancelled) return;
    run.outcome = "failed";
    report();
  }

  /** Await a Core command whose outcome decides the run. */
  private async _decidedByCore<T>(run: UploadRun, command: "request" | "complete", reply: Promise<T>): Promise<T> {
    run.awaiting = command;
    try {
      const result = await reply;
      // The upload goes on after all: the error that arrived meanwhile was not
      // this command's (an earlier upload's, say, or server code's own).
      if (command === "request") run.outcome = null;
      return result;
    } finally {
      run.awaiting = null;
    }
  }

  /**
   * Report a rejected RPC (a Core command or a `setWithAck`) exactly once:
   * dispatch it locally unless something already delivered an
   * `s3-uploader:error` for this failure. `since` is the `ErrorWindow` taken
   * when the operation started. In order:
   *
   * 1. The WebSocket failure handler (`onFail`) reported a drop since the
   *    run / `setWithAck` began → stay silent. The rejection (typically
   *    `WC_BINDABLE_DISPOSED` from `_disposeRemote`) is that drop's
   *    consequence, and the drop's own event is the more informative one.
   * 2. A remote-layer failure (`isRemoteLayerFailure`: a timeout, a disposed
   *    / failed proxy, an argument or return value refused by the 0.10
   *    JsonValue gate, …) → dispatch. The Core never published anything for
   *    it, so deferring to the mirror would leave `el.error` null and fire
   *    no event — and with `trigger = true`, whose `upload().catch(() => {})`
   *    swallows the rejection, the failure would be completely silent.
   * 3. Otherwise it is a Core failure, which the Core may or may not have
   *    published. A provider / hook rejection runs `_setError(e)` before
   *    rethrowing, and `RemoteShellProxy` forwards that `update` the moment
   *    it is dispatched — ahead of the command's `throw` on the FIFO
   *    channel — so the mirror has dispatched it before this catch runs:
   *    the Core published a non-null `error` on this connection since the
   *    RPC was made (`_coreErrorPublishedSince`) → stay silent (dispatching
   *    again broke the one-failure-one-event contract). Only an `update`
   *    applied after the connection's initial `sync` counts: the snapshot
   *    predates every RPC of the connection — one made before the snapshot
   *    arrived included (see `_remoteErrorSeq`).
   * 4. Nothing was published: the Core rejected without publishing — an
   *    argument / state validation throw (`raiseError`: no bucket, key
   *    mismatch, no active upload; a Core subclass's input setter refusing
   *    a `setWithAck` value) or a superseded generation → dispatch.
   *    Deferring to the mirror here is what used to make these failures as
   *    silent as step 2 describes — and so did counting a stale error that
   *    the initial `sync` delivered after a pre-sync RPC was made.
   *
   * With an in-process Core there is no `bind()` mirror, no session and no
   * WebSocket, so steps 1 and 3 never apply and every failure is dispatched
   * here, as it always was.
   *
   * Local-failure paths (`_putBlob`, `_putPart`, the aborted-multipart
   * bookkeeping) go through `_setTransferErrorState` instead — the Core has
   * no way to know an XHR failed on the client, so only step 1 applies.
   */
  private _setRpcErrorState(error: unknown, since: ErrorWindow): void {
    if (this._connectionFailureSeq !== since.connectionFailures) return;
    if (!isRemoteLayerFailure(error) && this._coreErrorPublishedSince(since)) return;
    this._setErrorState(error);
  }

  /**
   * Report a failure of the Shell's own data-plane work (a PUT, a part PUT,
   * a part re-sign, an aborted multipart) for the upload run whose window is
   * `run`. The Core never publishes these — it cannot see an XHR, and
   * `signMultipartPart` deliberately does not `_setError` — so the Shell is
   * the only source of the event, except when the WebSocket failure handler
   * already reported the drop that aborted the run (step 1 of
   * `_setRpcErrorState`).
   */
  private _setTransferErrorState(error: unknown, run: ErrorWindow): void {
    if (this._connectionFailureSeq !== run.connectionFailures) return;
    this._setErrorState(error);
  }

  private async _doSingle(key: string, file: Blob, contentType: string | undefined, run: UploadRun): Promise<string | null> {
    let presigned: PresignedUpload;
    const requestWindow = this._errorWindow(run.window);
    try {
      presigned = await this._decidedByCore(run, "request", this._requestUpload(key, file.size, contentType));
    } catch (e: unknown) {
      this._failRun(run, () => this._setRpcErrorState(e, requestWindow));
      throw e;
    }
    let etag = "";
    try {
      etag = await this._putBlob(presigned, file, run);
    } catch (e: unknown) {
      // Local XHR failure — the remote Core has no idea the PUT failed, so
      // the Shell is the only source of the error event here (unless a
      // WebSocket drop cancelled the PUT and has already been reported).
      this._failRun(run, () => this._setTransferErrorState(e, run.window));
      // Notify the Core so it can drop uploading state. Best-effort. A
      // cancelled run has sent its abort already, and by now the Core may be
      // working for the next one.
      if (!run.cancelled) this._abortFireAndForget();
      throw e;
    }
    const completeWindow = this._errorWindow(run.window);
    try {
      const downloadUrl = await this._decidedByCore(run, "complete", this._complete(key, etag));
      if (!run.cancelled) this._clearErrorState();
      return downloadUrl;
    } catch (e: unknown) {
      this._failRun(run, () => this._setRpcErrorState(e, completeWindow));
      throw e;
    }
  }

  private async _doMultipart(key: string, file: Blob, contentType: string | undefined, run: UploadRun): Promise<string | null> {
    let init: MultipartInit;
    const requestWindow = this._errorWindow(run.window);
    try {
      init = await this._decidedByCore(run, "request", this._requestMultipart(key, file.size, contentType));
    } catch (e: unknown) {
      this._failRun(run, () => this._setRpcErrorState(e, requestWindow));
      throw e;
    }
    const totalSize = file.size;
    // The server signs the first parts only; a Core older than `partCount`
    // sent all of them.
    const partCount = init.partCount ?? init.parts.length;

    // Worker pool: pull part indices from a shared cursor. Limits in-flight
    // XHRs to `multipartConcurrency` regardless of part count.
    const completed: MultipartPart[] = new Array(partCount);
    const concurrency = Math.min(this.multipartConcurrency, partCount);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (!run.stop.signal.aborted) {
        const idx = cursor++;
        if (idx >= partCount) return;
        const part = init.parts[idx] ?? unsignedPart(idx, init.partSize, totalSize);
        const blobSlice = file.slice(part.range[0], part.range[1]);
        const etag = await this._putPart(init.uploadId, init.key, part, blobSlice, totalSize, run);
        completed[idx] = { partNumber: part.partNumber, etag };
      }
    };

    try {
      // Rejects with the first part that fails for good. The others are
      // stopped rather than awaited: they may sit in a PUT that S3 never
      // answers, and the failure would never be reported.
      await Promise.all(Array.from({ length: concurrency }, worker));
      if (run.stop.signal.aborted) throw uploadAborted();
    } catch (e: unknown) {
      const err = e instanceof Error ? e : new Error(String(e));
      this._stopDataPlane(run);
      // Tell the server to clean up. Every failure that lands here is the
      // Shell's own: a part PUT, or a part signing (`signMultipartPart` never
      // publishes on the Core's `error`), or an abort. When a WebSocket drop is
      // what stopped the run, `onFail` has already reported it — and that event
      // names the real cause, which a generic "upload aborted" would hide — so
      // `_setTransferErrorState` stays silent then. We still throw so the
      // upload promise rejects.
      if (!run.cancelled) this._abortMultipartFireAndForget(key, init.uploadId);
      this._failRun(run, () => this._setTransferErrorState(err, run.window));
      throw err;
    }

    const completeWindow = this._errorWindow(run.window);
    try {
      const downloadUrl = await this._decidedByCore(run, "complete", this._completeMultipart(key, init.uploadId, completed));
      if (!run.cancelled) this._clearErrorState();
      return downloadUrl;
    } catch (e: unknown) {
      this._failRun(run, () => this._setRpcErrorState(e, completeWindow));
      throw e;
    }
  }

  /** Single-PUT path. Returns the ETag with quotes stripped. */
  private async _putBlob(presigned: PresignedUpload, file: Blob, run: UploadRun): Promise<string> {
    const raw = await retryWithBackoff(
      () => this._doPutOnce(run, presigned.method, presigned.url, presigned.headers ?? {}, file,
        (loaded, total) => this._reportProgress(loaded, total)),
      {
        maxRetries: this.putRetries,
        isRetriable: defaultPutRetryPolicy,
        signal: run.stop.signal,
      },
    );
    return raw.replace(/^"|"$/g, "");
  }

  /** One part PUT. Returns the raw quoted ETag (S3 needs it quoted in the Complete XML). */
  private async _putPart(
    uploadId: string,
    key: string,
    part: MultipartPartUrl,
    blob: Blob,
    totalSize: number,
    run: UploadRun,
  ): Promise<string> {
    // Mutable copy of the URL + expiry + headers for this part. Signed on
    // first use when the server left it out, refreshed lazily when its
    // remaining TTL drops below the margin, or on a 403 from S3 (which is the
    // only signal we get that the signature expired mid-flight — AWS returns
    // 403 AccessDenied, not 401, for expired presigns). Headers are kept in
    // lockstep with url/expiresAt because some providers rotate signed headers
    // (e.g. SSE-C key material) on each presign call; reusing stale headers
    // against a fresh URL would fail signature validation even though the URL
    // itself is valid.
    let url = part.url;
    let expiresAt = part.expiresAt;
    let headers = part.headers ?? {};
    // Set once per outer retry attempt when we've already consumed our single
    // "re-sign on 403" allowance. If the refreshed URL 403s again, it is a
    // real deny — stop retrying and surface the error to the caller.
    let refreshedOnce = false;

    const sign = async (): Promise<void> => {
      const refreshed = await this._signMultipartPart(key, uploadId, part.partNumber);
      // The run may have been stopped while the signature was on its way. A
      // PUT started now would escape the cancellation that has already swept
      // the running XHRs.
      if (run.stop.signal.aborted) throw uploadAborted();
      url = refreshed.url;
      expiresAt = refreshed.expiresAt;
      headers = refreshed.headers ?? {};
      refreshedOnce = true;
    };

    const refreshIfNearExpiry = async (): Promise<void> => {
      const remaining = expiresAt - Date.now();
      if (remaining > S3._PART_URL_REFRESH_MARGIN_MS) return;
      // Consumes the "re-sign on 403" allowance — we have already spent a
      // re-presign RTT for this attempt, so if the fresh URL still 403s it is
      // a genuine deny, not an expiry race. Without that, a near-expiry
      // refresh immediately followed by a 403 would trigger a second,
      // redundant presign RTT before surfacing the deny to the caller.
      await sign();
    };

    const report = (loaded: number): void => {
      run.loaded.set(part.partNumber, loaded);
      let total = 0;
      for (const v of run.loaded.values()) total += v;
      this._reportProgress(total, totalSize);
    };

    const attemptOnce = (): Promise<string> =>
      // On success, force the per-part tally to the full slice size in
      // case the browser batched the final progress event with `load`.
      this._doPutOnce(run, "PUT", url, headers, blob, report, () => report(blob.size));

    return await retryWithBackoff(
      async (attempt) => {
        // On retry, reset our tally for this part so progress does not double-count
        // bytes from the failed attempt. Fixes a UI glitch where the bar would
        // briefly show >100% during retry.
        if (attempt > 0) run.loaded.set(part.partNumber, 0);
        refreshedOnce = false;
        await refreshIfNearExpiry();
        try {
          return await attemptOnce();
        } catch (e: unknown) {
          // 403 can mean either "signature expired" or "genuinely denied".
          // defaultPutRetryPolicy does not retry 4xx (won't fix itself),
          // so we handle the expiry case inline: re-sign once and retry
          // immediately. Second 403 falls through to the retry policy,
          // which correctly classifies it as terminal.
          if (
            e instanceof PutHttpError && e.status === 403
            && !refreshedOnce && !run.stop.signal.aborted
          ) {
            await sign();
            run.loaded.set(part.partNumber, 0);
            return await attemptOnce();
          }
          throw e;
        }
      },
      {
        maxRetries: this.putRetries,
        isRetriable: defaultPutRetryPolicy,
        signal: run.stop.signal,
      },
    );
  }

  /**
   * Perform a single PUT attempt. Delegates to the extracted `doPutOnce`
   * helper (see `./xhrUploader.ts`) so the large XHR-plumbing block lives
   * outside the element class. The helper registers the XHR against the
   * run's `xhrs` Set so `_stopDataPlane()` still reaches every in-flight
   * request.
   */
  private _doPutOnce(
    run: UploadRun,
    method: string,
    url: string,
    headers: Record<string, string>,
    body: Blob,
    onProgress?: (loaded: number, total: number) => void,
    onLoad?: () => void,
  ): Promise<string> {
    return doPutOnce(method, url, headers, body, run.xhrs, onProgress, onLoad, this.putStallTimeout);
  }

  /**
   * Cancel any in-flight upload. Stops its XHRs and retries, rejects its
   * promise, and tells the active Core (local or remote) to abort its own
   * state machine. The rejection does not wait for the server: a command that
   * is still running there (a post-process hook) runs on, unobserved.
   *
   * Note on `_currentUpload`: the slot is not nulled synchronously. The
   * rejected promise goes through `.then(clear, clear)` like any other
   * outcome, so a re-entrant `upload()` in the same tick still returns the
   * aborted promise. Consumers who want a fresh run await that settlement
   * first — see `upload()`'s JSDoc for the
   * `abort(); await prior.catch(() => {}); await el.upload();` pattern.
   */
  abort(): void {
    this._cancelRun();
    this._abortFireAndForget();
  }

  /**
   * Dispatch `abort` against either the remote proxy or the local Core. The
   * remote branch returns a promise we deliberately ignore (and swallow any
   * rejection) — server-side abort handles both single and multipart cleanup
   * (multipart triggers an abortMultipart on the active uploadId), and the
   * caller has no recovery strategy for a dead proxy at abort time. The
   * local branch is sync and returns void, so the shapes unify cleanly.
   */
  private _abortFireAndForget(): void {
    this._dispatchFireAndForget(
      "abort",
      [],
      (core) => core.abort(),
    );
  }

  // --- Lifecycle ---

  connectedCallback(): void {
    this.style.display = "none";
    if (_getInternalConfig().remote.enableRemote && !this._isRemote) {
      try {
        this._initRemote();
        // Clear any local error left over from a prior failed session. Just
        // zeroing `_errorState` here (the previous behavior) left
        // `_hasLocalError === true`, so the error getter's remote branch
        // short-circuited to the (now null) local slot forever and hid real
        // server-side errors. `_clearErrorState()` resets both flags and
        // dispatches `s3-uploader:error` so subscribers see the transition to
        // the clean state. It is a no-op on the very first connect (when no
        // prior error has ever been set), so we do not spuriously dispatch.
        this._clearErrorState();
      } catch (error) {
        this._setErrorState(error);
      }
    }
  }

  attributeChangedCallback(name: string, _oldValue: string | null, newValue: string | null): void {
    // Mirror DOM-driven input changes into the active Core (local or remote).
    if (name === "bucket" || name === "prefix") {
      this._syncInput(name, newValue || "");
    } else if (name === "content-type") {
      this._syncInput("contentType", newValue || "");
    }
  }

  /**
   * Names of the mutable inputs we forward between the attribute layer and
   * the underlying Core. Keeping this tight (instead of letting any string
   * through) means a typo at the call site is a TS error, and no arbitrary
   * field on `this._core` can be reassigned via the attribute-sync path —
   * which previously relied on an `as any` cast.
   */
  private static readonly _SYNC_INPUTS = ["bucket", "prefix", "contentType"] as const;

  private _syncInput(name: typeof S3._SYNC_INPUTS[number], value: string): void {
    // Pre-connect / pre-upgrade attribute changes (custom-element upgrade
    // ordering can fire `attributeChangedCallback` before
    // `connectedCallback` instantiates the proxy or Core) are intentionally
    // dropped here — there is no Core to sync to yet. The eventual
    // `_connectRemote` / `attachLocalCore` path re-flushes every observed
    // attribute via `hasAttribute(...)` reads, so the most recent attribute
    // value is delivered exactly once when the Core actually exists. This is
    // the contract: attribute mutations land in the Core synchronously
    // *while connected*, and at the next connect transition *while
    // disconnected*.
    if (this._isRemote && this._proxy) {
      const since = this._errorWindow();
      this._proxy.setWithAck(name, value).catch((e: unknown) => this._setRpcErrorState(explainRefusedInput(name, e), since));
    } else if (this._core) {
      // `_SYNC_INPUTS` members are literal keys of the relevant S3Core props
      // (all `string` typed). The `switch` lets TS narrow the assignment by
      // name, so no `as any` is needed.
      switch (name) {
        case "bucket":      this._core.bucket = value; break;
        case "prefix":      this._core.prefix = value; break;
        case "contentType": this._core.contentType = value; break;
      }
    }
  }

  disconnectedCallback(): void {
    this._cancelRun();
    if (this._isRemote) {
      // Fire-and-forget server abort before dropping the channel — after
      // `_disposeRemote()` the proxy is gone and the remote branch of the
      // dispatcher would no-op.
      this._abortFireAndForget();
      this._disposeRemote();
    } else if (this._core) {
      this._core.abort();
    }
    // Drop the in-flight slot eagerly. The cancellation above rejects the
    // original promise and our normal `.then(clear, clear)` chain would then
    // null `_currentUpload` — but that resolution is asynchronous, so a quick
    // disconnect → reconnect → upload() round-trip can land before it
    // completes and observe the still-settling promise as "in flight",
    // returning the aborted promise instead of starting a fresh run.
    // Bumping the generation makes the still-pending `clear` callback
    // recognise itself as stale and skip touching the slot, so a freshly
    // started upload after reconnect cannot be clobbered by the prior
    // upload's late settlement.
    this._uploadGeneration++;
    this._currentUpload = null;
    this._run = null;
  }
}
