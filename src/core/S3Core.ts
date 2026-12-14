import { raiseError } from "../raiseError.js";
import {
  IWcBindable, IS3Provider, S3RequestOptions, PresignedUpload, PresignedDownload,
  S3ObjectMetadata, S3Progress, PostProcessHook, PostProcessContext, PostProcessOptions,
  MultipartInit, MultipartPartUrl, MultipartPart,
} from "../types.js";
import type {
  SerializedError, S3CoreOptions, S3ClientAccess, S3RestrictedInput, S3RestrictedCommand,
} from "../types.js";
import { resolveObjectKey } from "../objectKey.js";
import { normaliseError, toError, toSerializedError } from "../normaliseError.js";

/** S3 minimum part size (5 MiB) — last part is exempt. */
const S3_MIN_PART_SIZE = 5 * 1024 * 1024;
/** AWS hard cap on parts per upload. */
const S3_MAX_PARTS = 10000;
/** Default part size: 8 MiB. Auto-scaled upward to fit S3_MAX_PARTS. */
const DEFAULT_PART_SIZE = 8 * 1024 * 1024;
/**
 * How many part URLs `requestMultipartUpload` signs and returns. The result is
 * one WebSocket frame, and `@wc-bindable/remote` drops an inbound frame above
 * 1 MiB — silently for the caller, which then waits forever. A part costs about
 * 600 bytes with long-term credentials and 2 KB with a session token, plus up
 * to 3 KB for a long key in percent-encoding, so 100 stay well below the limit
 * in every case. The Shell signs the rest with `signMultipartPart`, each when
 * its turn comes.
 */
const INITIAL_SIGNED_PARTS = 100;

/**
 * Compute a part size that:
 *   - meets S3's 5 MiB minimum (except the last part),
 *   - keeps the total part count <= 10000,
 *   - prefers the configured default for small/medium uploads.
 */
function computePartSize(totalSize: number, requested: number = DEFAULT_PART_SIZE): number {
  const requiredForCap = Math.ceil(totalSize / (S3_MAX_PARTS - 1));
  return Math.max(S3_MIN_PART_SIZE, requested, requiredForCap);
}

/**
 * Shallow copy of `value` with every `undefined`-valued own key dropped.
 *
 * Whatever the Core publishes as a property value or returns from a command
 * crosses the WebSocket, and `@wc-bindable/remote` ≥ 0.10 validates it as a
 * strict JsonValue: an object member that is `undefined` is not omitted, it
 * rejects the WHOLE value — a property `update` is dropped (the browser
 * keeps its stale value) and a command return becomes a
 * `WC_BINDABLE_INVALID_RETURN_VALUE` rejection. 0.7 serialised with
 * `JSON.stringify`, which silently dropped such keys, so optional fields
 * filled from optional inputs (`contentType: x || undefined`) and provider
 * results with an unset optional member (`headers: undefined`, a wrapper
 * that forgot `expiresAt`) used to work by accident. Dropping the key here
 * reproduces exactly that old wire result — and keeps the in-process
 * object identical to what a remote consumer receives.
 */
function withoutUndefined<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

/**
 * Build the `metadata` snapshot without `undefined`-valued members (see
 * `withoutUndefined`): `size` is optional on `requestUpload`, and
 * `contentType` is absent whenever neither the caller nor the `contentType`
 * input supplied one — the default for an `<s3-uploader>` with no
 * `content-type` attribute and a `File` whose `type` is empty.
 */
function buildMetadata(size: number | undefined, contentType: string | undefined): S3ObjectMetadata {
  return withoutUndefined({ size, contentType });
}

/**
 * Wire-safe copy of a provider presign result (see `withoutUndefined`).
 * `headers` gets the same treatment one level down, because a wrapper that
 * builds it conditionally (`{ "x-amz-…": opts.sse }`) is the common way an
 * `undefined` sneaks in. Any other non-JSON member (a `Date` `expiresAt`,
 * `NaN`, a class instance) is a violation of the `IS3Provider` contract and
 * is left to fail loudly as `WC_BINDABLE_INVALID_RETURN_VALUE`.
 */
function wireSafePresign<T extends PresignedUpload | PresignedDownload>(presigned: T): T {
  const copy = withoutUndefined(presigned);
  const headers = (copy as Partial<PresignedUpload>).headers;
  if (headers && typeof headers === "object") {
    (copy as Partial<PresignedUpload>).headers = withoutUndefined(headers);
  }
  return copy;
}

/**
 * Names of the observable properties Core publishes. Paired with the event
 * naming convention (`s3-uploader:<prop>-changed`) to build the wcBindable
 * property table via `propertiesFromNames` rather than repeating the string
 * twice per entry — the prior hand-written list made typos at either end
 * silent (one event would just not be forwarded) and made adding a new
 * property an exercise in careful string matching.
 */
const CORE_PROPERTY_NAMES = [
  "url",
  "key",
  "objectKey",
  "etag",
  "progress",
  "loading",
  "uploading",
  "completed",
  "metadata",
] as const;

/**
 * Names of the inputs a browser may set by default. `bucket` and `prefix` are
 * NOT among them: they decide whose files a connection can reach, and a value
 * the server seeded must not be replaceable by the client it is meant to
 * confine. `S3Core.withClientAccess` opens them deliberately.
 */
const CORE_INPUT_NAMES = ["contentType"] as const;
const RESTRICTED_INPUT_NAMES: readonly S3RestrictedInput[] = ["bucket", "prefix"];

/**
 * Names of the async / sync commands Core exposes over wc-bindable.
 * `async` is explicit per command (not derived from name) because
 * `reportProgress` and `abort` are intentionally sync and a generic name
 * convention would either mis-flag them or force inconsistent naming.
 *
 * These are what the Shell needs to run an upload. `requestDownload` and
 * `deleteObject` act on any key the caller names, the Shell never calls them,
 * and so they are server-side methods unless `withClientAccess` opens them.
 */
const CORE_COMMANDS = [
  { name: "requestUpload", async: true },
  { name: "reportProgress" },
  { name: "complete", async: true },
  { name: "abort" },
  { name: "requestMultipartUpload", async: true },
  { name: "signMultipartPart", async: true },
  { name: "completeMultipart", async: true },
  { name: "abortMultipart", async: true },
] as const satisfies ReadonlyArray<{ readonly name: string; readonly async?: boolean }>;

const RESTRICTED_COMMAND_NAMES: readonly S3RestrictedCommand[] = ["requestDownload", "deleteObject"];

function buildCoreWcBindable(access: S3ClientAccess = {}): IWcBindable {
  return {
    protocol: "wc-bindable",
    version: 1,
    properties: [
      ...CORE_PROPERTY_NAMES.map(name => ({ name, event: `s3-uploader:${name}-changed` })),
      // `error` uses the unsuffixed event name so external listeners match the
      // DOM convention for errors (not "error-changed").
      { name: "error", event: "s3-uploader:error" },
    ],
    inputs: [...CORE_INPUT_NAMES, ...(access.inputs ?? [])].map(name => ({ name })),
    commands: [
      ...CORE_COMMANDS.map(c => ({ ...c })),
      ...(access.commands ?? []).map(name => ({ name, async: true })),
    ],
  };
}

/**
 * The widest surface a server can open. The Shell builds its proxy from this,
 * so that a `bucket` / `prefix` attribute reaches the server and is accepted
 * or refused THERE; it is not a statement about what any server allows.
 * @internal
 */
export const S3_FULL_CLIENT_DECLARATION: IWcBindable = buildCoreWcBindable({
  inputs: RESTRICTED_INPUT_NAMES,
  commands: RESTRICTED_COMMAND_NAMES,
});

/**
 * Headless S3 blob-store core.
 *
 * Lives server-side. Holds AWS credentials (via the IS3Provider it owns),
 * issues presigned URLs, tracks per-upload progress reported back from the
 * browser, and runs registered post-process hooks once the browser confirms
 * the upload completed.
 *
 * The blob payload itself never crosses this Core — the browser PUTs the
 * bytes directly to S3 using the presigned URL.
 */
export class S3Core extends EventTarget {
  static wcBindable: IWcBindable = buildCoreWcBindable();

  /**
   * A Core class that also lets the browser set `bucket` / `prefix` or invoke
   * `requestDownload` / `deleteObject`:
   *
   * ```ts
   * const OpenCore = S3Core.withClientAccess({ inputs: ["prefix"] });
   * const core = new OpenCore(provider);
   * ```
   *
   * `RemoteShellProxy` accepts exactly what the class declares, so this is the
   * whole switch. Everything opened here is under the control of whoever holds
   * the connection: with `prefix` open a client can read, overwrite and delete
   * under any prefix the credentials reach, whatever the server seeded.
   */
  static withClientAccess(access: S3ClientAccess): typeof S3Core {
    for (const name of access.inputs ?? []) {
      if (!RESTRICTED_INPUT_NAMES.includes(name)) raiseError(`withClientAccess(): unknown input "${name}".`);
    }
    for (const name of access.commands ?? []) {
      if (!RESTRICTED_COMMAND_NAMES.includes(name)) raiseError(`withClientAccess(): unknown command "${name}".`);
    }
    return class S3CoreWithClientAccess extends this {
      static override wcBindable: IWcBindable = buildCoreWcBindable({
        inputs: [...new Set(access.inputs ?? [])],
        commands: [...new Set(access.commands ?? [])],
      });
    };
  }

  private _target: EventTarget;
  private _provider: IS3Provider;
  private _verifyObject: boolean;
  private _bucket: string = "";
  private _prefix: string = "";
  private _contentType: string = "";

  private _url: string = "";
  private _key: string = "";
  private _objectKey: string = "";
  private _etag: string = "";
  private _progress: S3Progress = { loaded: 0, total: 0, phase: "idle" };
  private _loading: boolean = false;
  private _uploading: boolean = false;
  private _completed: boolean = false;
  private _metadata: S3ObjectMetadata | null = null;
  /**
   * What the `error` property publishes: the plain `{ name, message }`
   * projection of `_errorSource` (see `toSerializedError`). Kept separately
   * because it is wire-visible twice — `RemoteShellProxy` forwards the
   * `s3-uploader:error` detail as the `update` and reads `this.error`
   * directly for `sync` — and both must be a strict JsonValue.
   */
  private _error: SerializedError | null = null;
  /**
   * The exception behind `_error` — the provider's / hook's own `Error`
   * instance (class, `stack`, `cause`, extra fields), or the `Error` the
   * Core rethrew in place of a non-`Error` rejection. In-process only; see
   * `originalError`.
   */
  private _errorSource: Error | null = null;

  private _flushScheduled: boolean = false;
  private _rafId: number | ReturnType<typeof setTimeout> | 0 = 0;
  /**
   * True when `_rafId` holds a `setTimeout` handle (the rAF-unavailable
   * fallback path), false when it holds a real rAF id. We cannot reliably
   * infer this from `typeof _rafId` alone: in non-browser environments
   * `setTimeout` returns a Node `Timeout` object (type `"object"`), but in
   * browser environments it returns a plain number — identical in shape to
   * a real rAF id. Cancelling through the wrong API (e.g.
   * `cancelAnimationFrame(timeoutId)`) is a silent no-op, leaving a stale
   * timer that fires the progress flush for a generation the consumer has
   * already told us to treat as stale. This flag makes the cancel path
   * branch deterministic regardless of host.
   */
  private _rafIdIsTimeout: boolean = false;
  /** Monotonically incremented per requestUpload. Stale reports are dropped. */
  private _generation: number = 0;
  private _postProcessHooks: { hook: PostProcessHook; fatal: boolean }[] = [];
  /**
   * Active multipart upload state. Captures both `key` AND the full
   * S3RequestOptions snapshot taken at init time, so cleanup / complete
   * always target the bucket/prefix the upload was actually started against
   * — even if `this.bucket` or `this.prefix` were mutated afterward.
   */
  private _multipart: {
    uploadId: string;
    gen: number;
    key: string;
    options: S3RequestOptions;
    /**
     * size / contentType are snapshotted here (not just read from
     * `this._metadata` at completion time) because `deleteObject()` clears
     * `_metadata` when its key matches — and there is no reason to couple
     * the post-process context to that side channel. Keeping the values on
     * the snapshot means a mid-upload delete, a racing Shell reset, or a
     * future mutation of `_metadata` cannot silently corrupt what the
     * registerPostProcess hook sees.
     */
    size: number;
    contentType?: string;
    /** How many parts make up the object; a completion must bring all of them. */
    partCount: number;
    /**
     * Set once S3 has merged the parts. The uploadId is spent then, so a later
     * `abort()` (or a new request) must not send an abortMultipart for it.
     */
    merged?: boolean;
  } | null = null;
  /**
   * Generation whose `complete()` / `completeMultipart()` is running, or
   * `null`. The snapshot stays in place until the hooks are done, so without
   * this a second completion of the same upload — a duplicated or hostile RPC —
   * would pass validation and run every hook again.
   */
  private _finalizing: number | null = null;
  /**
   * Active single-PUT upload state. Same snapshot rationale as `_multipart`:
   * `complete()` consults this so the post-process hook sees the bucket the
   * bytes actually live in, and the GET presign points to the right path.
   * `key` is captured here (not just read from the mutable `this._key` slot)
   * because `requestDownload` also calls `_setKey()` and can clobber
   * `this._key` mid-upload — letting a valid `complete(originalKey, ...)`
   * fail with a spurious "key mismatch". `size` / `contentType` are
   * captured for the same reason `_multipart` captures them: `deleteObject`
   * clears `this._metadata` on key match, which would otherwise leak
   * `undefined` into the post-process ctx even though the upload itself
   * completed successfully. There is no S3-side cleanup needed for single
   * PUTs (no orphan equivalent of UploadId), so this is purely a snapshot
   * used for validation and post-process routing.
   */
  private _singleUpload: {
    key: string;
    options: S3RequestOptions;
    size?: number;
    contentType?: string;
  } | null = null;

  constructor(provider: IS3Provider, target?: EventTarget, options: S3CoreOptions = {}) {
    super();
    if (!provider) raiseError("provider is required.");
    this._verifyObject = options.verifyObject === true;
    if (this._verifyObject && typeof provider.headObject !== "function") {
      raiseError("verifyObject needs a provider that implements headObject().");
    }
    this._provider = provider;
    this._target = target ?? this;
  }

  // --- Inputs ---

  get bucket(): string { return this._bucket; }
  set bucket(value: string) { this._bucket = value || ""; }

  get prefix(): string { return this._prefix; }
  set prefix(value: string) { this._prefix = value || ""; }

  get contentType(): string { return this._contentType; }
  set contentType(value: string) { this._contentType = value || ""; }

  // --- Output state ---

  get url(): string { return this._url; }
  /** The key as requested — without the prefix. Commands take this form. */
  get key(): string { return this._key; }
  /** Where the object is stored: prefix and key. */
  get objectKey(): string { return this._objectKey; }
  get etag(): string { return this._etag; }
  get progress(): S3Progress { return { ...this._progress }; }
  get loading(): boolean { return this._loading; }
  get uploading(): boolean { return this._uploading; }
  get completed(): boolean { return this._completed; }
  /**
   * Returns a shallow clone of the current metadata snapshot. A shallow
   * clone is sufficient today because `S3ObjectMetadata` holds only
   * primitives (`size`, `contentType`). If the type is ever extended with a
   * non-primitive member (arrays of tags, a Headers map, a Date instance,
   * etc.) this getter MUST be upgraded to a deep clone — the current spread
   * would otherwise leak a mutable reference to internal state and let
   * consumers mutate `_metadata` via the returned object, silently
   * undermining the immutability contract of the public getter.
   */
  get metadata(): S3ObjectMetadata | null {
    return this._metadata ? { ...this._metadata } : null;
  }
  /**
   * The current failure as a plain `{ name, message }` object (or `null`).
   * Never an `Error` instance: this getter is what `RemoteShellProxy` reads
   * for `sync`, and `@wc-bindable/remote` ≥ 0.10 rejects class instances
   * there regardless of `toJSON`. Returns a copy, like `metadata`, so a
   * caller mutating it cannot reach the internal slot. Server code that
   * needs the original exception reads `originalError`.
   */
  get error(): SerializedError | null { return this._error ? { ...this._error } : null; }

  /**
   * The exception behind `error`, as the Core caught it — for server-side
   * logging and monitoring. It is the provider's or `registerPostProcess`
   * hook's own `Error` instance, with its class, `stack`, `cause` and any
   * extra fields (an AWS SDK `$metadata`, …) intact; for a rejection that
   * was not an `Error`, it is the `Error` the Core rethrew in its place
   * (same `name` / `message`, see `toError`). `null` exactly when `error` is
   * `null`.
   *
   * It is set before the Core dispatches `s3-uploader:error`, so a listener
   * on the Core (or on the `target` it was constructed with) can read it:
   *
   * ```ts
   * core.addEventListener("s3-uploader:error", () => {
   *   if (core.originalError) log.error(core.originalError);
   * });
   * ```
   *
   * This is what a remote setup needs: `RemoteShellProxy` catches a failed
   * command's rejection itself and answers the client, so server code never
   * sees it. Only failures the Core publishes on `error` appear here; an
   * argument / state validation rejection (`raiseError` before any state
   * change) or a superseded request leaves `error` — and this — untouched.
   *
   * Deliberately NOT a declared `wcBindable` property: `RemoteShellProxy`
   * reads, forwards and accepts only what the declaration names, so this
   * value never reaches a `sync`, an `update` or a command, and the browser
   * keeps receiving the plain `{ name, message }` of `error`. (The failed
   * command's own `throw` reply is unaffected: `RemoteShellProxy` builds it
   * from the rethrown `Error` as before.) Returned as-is, not copied — it is
   * the exception object itself. An in-process `<s3-uploader>`
   * (`attachLocalCore`) reads it for its own `error`.
   */
  get originalError(): Error | null { return this._errorSource; }

  // --- Post-process hook registration (server-side only API) ---

  /**
   * Register a server-side hook that runs after the browser confirms upload
   * completion. Returns a disposer.
   *
   * `options.fatal` (default `true`): when the hook throws, abort the rest of
   * the chain and reject the `complete` / `completeMultipart` RPC. Pass
   * `{ fatal: false }` for ancillary hooks (audit log, notification,
   * telemetry) whose failure must not invalidate the upload — non-fatal
   * throws emit a `s3-uploader:postprocess-warning` event on the Core's target
   * and the chain continues with the next hook.
   *
   * Duplicate registrations of the same hook function are intentionally
   * permitted. Each call returns its own disposer that splices out only that
   * specific entry, and the same function may legitimately want to be
   * registered twice with different `fatal` flags (e.g. once as a fatal
   * gate, once as a non-fatal observer for a different observability lane).
   * Callers that want "register-once" semantics must dedupe at their own
   * call site — comparing function identity inside this method would also
   * silently break the disposer-per-call contract.
   */
  registerPostProcess(hook: PostProcessHook, options: PostProcessOptions = {}): () => void {
    if (typeof hook !== "function") raiseError("hook must be a function.");
    const entry = { hook, fatal: options.fatal !== false };
    this._postProcessHooks.push(entry);
    return () => {
      const idx = this._postProcessHooks.indexOf(entry);
      if (idx >= 0) this._postProcessHooks.splice(idx, 1);
    };
  }

  // --- Setters / dispatch ---

  private _setUrl(url: string): void {
    this._url = url;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:url-changed", { detail: url, bubbles: true }));
  }

  private _setKey(key: string, objectKey: string): void {
    this._key = key;
    this._objectKey = objectKey;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:key-changed", { detail: key, bubbles: true }));
    this._target.dispatchEvent(new CustomEvent("s3-uploader:objectKey-changed", { detail: objectKey, bubbles: true }));
  }

  private _resolveObjectKey(key: string, opts: S3RequestOptions): string {
    return this._provider.resolveKey ? this._provider.resolveKey(key, opts) : resolveObjectKey(key, opts.prefix);
  }

  private _setEtag(etag: string): void {
    this._etag = etag;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:etag-changed", { detail: etag, bubbles: true }));
  }

  private _setProgress(progress: S3Progress): void {
    this._progress = progress;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:progress-changed", { detail: { ...progress }, bubbles: true }));
  }

  private _setLoading(v: boolean): void {
    this._loading = v;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:loading-changed", { detail: v, bubbles: true }));
  }

  private _setUploading(v: boolean): void {
    this._uploading = v;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:uploading-changed", { detail: v, bubbles: true }));
  }

  private _setCompleted(v: boolean): void {
    this._completed = v;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:completed-changed", { detail: v, bubbles: true }));
  }

  private _setMetadata(m: S3ObjectMetadata | null): void {
    this._metadata = m;
    this._target.dispatchEvent(new CustomEvent("s3-uploader:metadata-changed", { detail: m ? { ...m } : null, bubbles: true }));
  }

  private _setError(err: unknown): void {
    // `null` / `undefined` clears the slot. Anything else becomes a real
    // `Error` — the same instance when it already is one (every caller
    // passes the `Error` it is about to rethrow, so `originalError` and the
    // command's rejection are one object) — so `_errorSource` never holds a
    // bare string or an arbitrary plain object, and its `Error` type is an
    // honest description of the runtime contents. A provider that rejects
    // with a string or an AWS-SDK-shaped payload keeps its `name` /
    // `message` (see `toError`).
    const source = err == null ? null : toError(err);

    // Idempotent no-op when the error slot is already null and the caller
    // is clearing it again. Every `request*` / `deleteObject` entry calls
    // `_setError(null)` to discard a prior failure before the new attempt;
    // without this guard, a normal start-of-upload sequence dispatches a
    // spurious `s3-uploader:error` (detail=null) on every run, forcing
    // every consumer to filter null detail values explicitly. Skipping only
    // the null→null transition also preserves the Shell's
    // `_remoteValues.error != null` check, which already collapses "Core
    // published null" and "Core never published" into the same branch.
    if (source === null && this._error === null) return;

    // Publish the plain `{ name, message }` projection, never the instance.
    // The `error` getter and this event's detail are both wire-visible
    // (`sync` reads the getter, `update` forwards the detail) and
    // `@wc-bindable/remote` ≥ 0.10 accepts only a strict JsonValue there: an
    // `Error` is rejected by prototype — the previous non-enumerable
    // `toJSON` patch no longer helps, the validator ignores `toJSON` — and
    // so is a `stack: undefined` member. A rejected value is dropped with a
    // server-side warning only, so the mirror never delivers it: the browser
    // saw no `s3-uploader:error` at all while the Shell deferred every
    // Core-side failure to this mirror, and since it dispatches failures it
    // did not see published it gets only the bare RPC rejection instead.
    // The original stays in `_errorSource`, readable in-process through
    // `originalError` — set before the dispatch, so a listener on the Core
    // can already read it.
    this._errorSource = source;
    this._error = toSerializedError(source);
    this._target.dispatchEvent(new CustomEvent("s3-uploader:error", { detail: this.error, bubbles: true }));
  }

  // --- rAF batching for progress events ---

  private _scheduleProgressFlush(): void {
    if (this._flushScheduled) return;
    this._flushScheduled = true;
    // Snapshot the generation so a flush scheduled before an abort() does not
    // fire a stale progress event after `abort()` reset the state to idle.
    // Without the snapshot, the rAF callback re-dispatches `this._progress`
    // as-is (a racy read that may itself have been mutated) and re-sets
    // `_flushScheduled = false` without having actually been cancelled — a
    // subsequent reportProgress would see `_flushScheduled === false` and
    // re-schedule another flush of values the consumer has already been told
    // to treat as stale.
    const gen = this._generation;
    const callback = () => {
      this._flushScheduled = false;
      this._rafId = 0;
      this._rafIdIsTimeout = false;
      if (gen !== this._generation || !this._uploading) return;
      this._setProgress(this._progress);
    };
    if (typeof globalThis.requestAnimationFrame === "function") {
      this._rafIdIsTimeout = false;
      this._rafId = globalThis.requestAnimationFrame(callback);
    } else {
      // No rAF available (non-browser environment, headless test runner with
      // rAF deliberately disabled, etc.). Fall back to a 16ms setTimeout —
      // same cadence as 60fps rAF. The rAF signature expects a `number`
      // timestamp argument but the callback above ignores its arguments, so
      // the shape mismatch (setTimeout invokes with no args) is benign.
      this._rafIdIsTimeout = true;
      this._rafId = setTimeout(callback, 16);
    }
  }

  private _cancelFlush(): void {
    if (this._rafId) {
      // Dispatch to the matching canceller based on the `_rafIdIsTimeout`
      // flag set when we scheduled. Using `typeof _rafId === "number"` to
      // decide is unreliable: in browser environments `setTimeout` also
      // returns a number, so the old heuristic would route a timeout id to
      // `cancelAnimationFrame` — which silently no-ops on an unrecognised id
      // and leaves the timer alive to fire a stale flush.
      if (this._rafIdIsTimeout) {
        clearTimeout(this._rafId as ReturnType<typeof setTimeout>);
      } else if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(this._rafId as number);
      }
      this._rafId = 0;
      this._rafIdIsTimeout = false;
    }
    // Always reset `_flushScheduled`, even when `_rafId` is already 0 —
    // otherwise an abort() that races the rAF callback's own reset can leave
    // the flag stuck at `true` and subsequent `_scheduleProgressFlush()`
    // calls would no-op forever (their early `if (this._flushScheduled)` would
    // keep short-circuiting).
    this._flushScheduled = false;
  }

  private _resolveBucket(): string {
    if (!this._bucket) raiseError("bucket is required. Set the 'bucket' input before calling commands.");
    return this._bucket;
  }

  private _baseRequestOptions(extra?: Partial<S3RequestOptions>): S3RequestOptions {
    return {
      bucket: this._resolveBucket(),
      prefix: this._prefix || undefined,
      contentType: this._contentType || undefined,
      ...extra,
    };
  }

  /**
   * If a multipart from a prior request is still tracked, fire-and-forget the
   * abortMultipart so S3 does not bill for orphaned parts. Called at the
   * start of every request* command — defends against direct re-entry into
   * Core (rapid double trigger, raw proxy calls, misuse) without relying on
   * the caller to invoke abort() first.
   *
   * Uses the snapshot captured when the multipart was started — both `key`
   * AND `options` (bucket/prefix). Otherwise mutating `this.prefix` between
   * the two requests would route the abort to the new prefix and S3 would
   * keep the orphan parts under the old one.
   */
  private _abortPriorMultipart(): void {
    const mp = this._multipart;
    if (!mp) return;
    this._multipart = null;
    if (mp.merged) return;
    this._fireAndForgetAbortMultipart(
      mp.key, mp.uploadId, mp.options, "prior-multipart",
    );
  }

  /**
   * Fire-and-forget abortMultipart that surfaces failures via the
   * `s3-uploader:abort-cleanup-warning` event channel rather than swallowing
   * them silently. Centralising this here means every "best-effort cleanup"
   * call site shares the same observability contract — without it, a
   * `.catch(() => {})` on one path and a structured warning on another would
   * leave operators blind to half the orphan-parts surface area.
   *
   * `reason` distinguishes the call site in the dispatched event detail
   * (`prior-multipart`, `presign-superseded`, `presign-failure`,
   * `complete-failure`, `abort`).
   */
  private _fireAndForgetAbortMultipart(
    key: string,
    uploadId: string,
    options: S3RequestOptions,
    reason: string,
  ): void {
    this._provider.abortMultipart(key, uploadId, options)
      .catch((error: unknown) => {
        this._target.dispatchEvent(new CustomEvent("s3-uploader:abort-cleanup-warning", {
          detail: {
            // Same projection as `s3-uploader:postprocess-warning`: listeners
            // get an `Error` that still JSON-stringifies to a populated
            // `{ name, message, stack? }` when they log or forward it —
            // see `_serialiseWarningError`.
            error: this._serialiseWarningError(error),
            ctx: {
              bucket: options.bucket,
              key,
              uploadId,
              reason,
            },
          },
          bubbles: true,
        }));
      });
  }

  // --- Commands ---

  /**
   * Issue a presigned PUT URL for the browser to upload directly to S3.
   * Resets any previous completion state and starts a new "generation" so
   * stale progress reports from a previous upload are ignored.
   */
  async requestUpload(key: string, size?: number, contentType?: string): Promise<PresignedUpload> {
    if (!key) raiseError("key is required.");
    if (size !== undefined && (!Number.isFinite(size) || size < 0)) {
      raiseError(`size must be a non-negative number, got ${size}.`);
    }
    // Resolve request options BEFORE mutating any observable state. Otherwise a
    // missing-bucket sync throw from `_baseRequestOptions()` would leave the
    // element in `loading=true` with stale key/metadata/progress published —
    // any consumer that observed the loading transition has no signal that the
    // operation never actually started, because the throw is surfaced only via
    // the awaiting caller's catch (and `_setError` was never reached). Doing
    // the validation first means a misconfigured-bucket path produces zero
    // observable state mutations, matching the "fail before any side effect"
    // contract every other early validation in this method already follows.
    const opts = this._baseRequestOptions({
      contentType: contentType || this._contentType || undefined,
      ...(size === undefined ? {} : { size }),
    });
    const objectKey = this._resolveObjectKey(key, opts);
    // Cancel any leftover multipart from a previous request before bumping
    // the generation — otherwise the orphan uploadId becomes unreachable.
    this._abortPriorMultipart();
    // Drop any prior single-upload snapshot. There is nothing to clean up on
    // S3 (single PUTs have no orphan), but the slot must not point at a
    // session that has been superseded.
    this._singleUpload = null;
    this._generation++;
    // Capture our generation after the bump, matching requestMultipartUpload.
    // A newer requestUpload / requestMultipartUpload / abort can fire while we
    // are awaiting presignUpload below, and we must not mutate uploading /
    // snapshot state on behalf of a superseded request — otherwise the newer
    // request's "uploading=false" transition would be overwritten by our
    // stale "uploading=true", and a complete() against the newer session
    // would consume our snapshot instead of its own.
    const gen = this._generation;
    this._setError(null);
    this._setLoading(true);
    this._setUploading(false);
    this._setCompleted(false);
    // The previous run's GET URL goes with its etag: left standing, a run that
    // then fails would show the old file's link next to the new file's key.
    if (this._url) this._setUrl("");
    this._setEtag("");
    this._setKey(key, objectKey);
    this._setMetadata(buildMetadata(size, contentType || this._contentType || undefined));
    this._setProgress({ loaded: 0, total: size ?? 0, phase: "signing" });
    try {
      // Normalised before either return below: this value is the RPC result
      // a remote Shell receives (see `wireSafePresign`).
      const presigned = wireSafePresign(await this._provider.presignUpload(key, opts));
      // Superseded by a newer request while we awaited the presign. Bail
      // without touching `_singleUpload`, `_uploading`, or progress — the
      // newer request owns those slots now. Reject rather than hand out a
      // URL for an upload that no `complete()` can finish any more — the same
      // answer requestMultipartUpload gives.
      if (gen !== this._generation) raiseError("requestUpload superseded.");
      // Capture the snapshot only after presign succeeds, so a failed presign
      // does not leave a stale slot that complete() would later consume.
      // Stash the key so completion can validate against the upload's
      // original key rather than `this._key`, which requestDownload() can
      // overwrite mid-flight. size/contentType are also snapshotted so a
      // mid-upload `deleteObject()` that nulls `this._metadata` does not
      // leak undefined into the post-process ctx.
      this._singleUpload = {
        key,
        options: opts,
        size,
        contentType: contentType || this._contentType || undefined,
      };
      // Intentionally do NOT publish presigned.url through `this.url`. The
      // public `url` property is documented as the post-completion GET URL
      // (see README) — surfacing the write-capable PUT URL here would both
      // violate that contract and broadcast a credential-bearing token to
      // every binding/logger subscribed to `s3-uploader:url-changed`. The Shell
      // receives the URL it needs through the return value of this command.
      // Multipart never published its part URLs for the same reason.
      this._setUploading(true);
      this._setProgress({ loaded: 0, total: size ?? 0, phase: "uploading" });
      return presigned;
    } catch (e: unknown) {
      // Rethrow a real `Error` (same instance when it already is one) so a
      // provider that rejects with a plain object / string keeps its
      // `name` / `message` across the remote hop instead of arriving as
      // `NonErrorThrow` — see `toError`. Every provider-facing catch below
      // does the same.
      const err = toError(e);
      // Only mutate state if we are still the current generation — otherwise
      // we would clobber the newer request's in-flight state with our own
      // error / loading-false transitions.
      if (gen === this._generation) {
        this._setError(err);
        this._setLoading(false);
        this._setUploading(false);
      }
      throw err;
    }
  }

  /**
   * The values the post-process hooks see. By default what the browser
   * reported; with `verifyObject`, what S3 says about the stored object, after
   * checking that it exists and has the declared size.
   */
  private async _buildHookContext(
    key: string,
    opts: S3RequestOptions,
    reported: { etag?: string; size?: number; contentType?: string },
  ): Promise<PostProcessContext> {
    const base = { bucket: opts.bucket, key, objectKey: this._resolveObjectKey(key, opts) };
    if (!this._verifyObject) return { ...base, ...reported };
    const head = await this._provider.headObject!(key, opts);
    if (reported.size !== undefined && head.size !== reported.size) {
      raiseError(`stored object has ${head.size} bytes, but ${reported.size} were declared.`);
    }
    return { ...base, etag: head.etag ?? reported.etag, size: head.size, contentType: head.contentType };
  }

  /**
   * Run the registered post-process chain with `complete()` /
   * `completeMultipart()` fatal/non-fatal semantics. Throws on the first
   * fatal hook failure, returning `true` for "continue finalization" and
   * `false` when the caller should short-circuit (a stale generation has
   * been detected). Extracted so both finalizers share one implementation.
   *
   * An abort while the chain runs does not cut it short. The object is in the
   * bucket by then, and stopping between two hooks would leave the bookkeeping
   * half done (scanned but not in the DB). Only the publishing that would
   * follow is dropped.
   */
  private async _runPostProcessHooks(ctx: PostProcessContext, gen: number): Promise<boolean> {
    // Snapshot the hook list before iterating. A hook can legitimately mutate
    // `_postProcessHooks` mid-chain — its own disposer (returned by
    // `registerPostProcess`) splices the entry out, and a hook may also
    // register a follow-on hook for the next upload. Iterating the live
    // array would then either skip the next entry (after a splice shifts
    // indices down) or re-order the chain unpredictably. The shallow copy
    // freezes the chain's membership for THIS invocation while leaving
    // disposers / new registrations correctly applied to subsequent runs.
    const hooks = [...this._postProcessHooks];
    for (const entry of hooks) {
      try {
        await entry.hook(ctx);
      } catch (e: unknown) {
        if (entry.fatal) throw e;
        // Project the thrown value through the same normaliser the error slot
        // uses, so a subscriber that logs or forwards the detail with
        // `JSON.stringify` (where a bare `Error` collapses to `{}`) gets a
        // populated `{ name, message, stack? }` shape. Subscribers still see
        // an `Error` instance.
        this._target.dispatchEvent(new CustomEvent("s3-uploader:postprocess-warning", {
          detail: { error: this._serialiseWarningError(e), ctx },
          bubbles: true,
        }));
      }
    }
    return gen === this._generation;
  }

  /**
   * Project a thrown value for the warning event channels
   * (`s3-uploader:postprocess-warning`, `s3-uploader:abort-cleanup-warning`).
   *
   * These events — like `s3-uploader:delete-during-upload-warning` — are NOT
   * declared wcBindable properties, so `RemoteShellProxy` never forwards them:
   * they reach only listeners on the Core's own target, i.e. server-side code
   * (an operator that wants them in the browser has to relay them itself).
   * Such listeners commonly log or relay the detail with `JSON.stringify`,
   * which collapses an `Error` to `{}` because the standard fields are
   * non-enumerable. A non-enumerable `toJSON` is therefore defined on the
   * original error, so `instanceof Error` and the live reference survive
   * while `JSON.stringify` emits `{ name, message, stack? }`. A frozen /
   * sealed error cannot take the property; it is replaced by a plain clone
   * of the same shape (silently — this is already a non-fatal channel).
   *
   * Unlike the `error` property this keeps `stack`: nothing here crosses the
   * wire unless the operator's own code sends it.
   */
  private _serialiseWarningError(err: unknown): unknown {
    const normalised = normaliseError(err);
    if (
      !(normalised instanceof Error)
      || Object.prototype.hasOwnProperty.call(normalised, "toJSON")
      || typeof (normalised as { toJSON?: unknown }).toJSON === "function"
    ) {
      return normalised;
    }
    const snapshot = (): SerializedError => ({
      name: normalised.name,
      message: normalised.message,
      ...(normalised.stack ? { stack: normalised.stack } : {}),
    });
    try {
      Object.defineProperty(normalised, "toJSON", {
        value: snapshot,
        enumerable: false,
        configurable: true,
        writable: true,
      });
      return normalised;
    } catch {
      return snapshot();
    }
  }

  /**
   * Browser-reported XHR progress. Coalesced via rAF so we do not flood the
   * remote transport with one event per byte chunk.
   */
  reportProgress(loaded: number, total: number): void {
    if (!this._uploading) return;
    if (!Number.isFinite(loaded) || !Number.isFinite(total)) return;
    if (loaded < 0 || total < 0) return;
    // Clamp `loaded > total` inconsistencies. Browser XHR guards this via
    // `ev.lengthComputable`, but reports arriving over the remote proxy
    // (or any custom Shell transport) are untrusted input — a buggy /
    // hostile client that sends `{loaded: 1e12, total: 1}` would otherwise
    // flow straight into `_progress` and the UI would see a >100% bar
    // with a wildly inflated byte count. Silently snap `loaded` down to
    // `total` so the progress curve stays monotonic and bounded, matching
    // the invariant every consumer assumes.
    if (total > 0 && loaded > total) loaded = total;
    this._progress = { loaded, total, phase: "uploading" };
    this._scheduleProgressFlush();
  }

  /**
   * Browser confirms upload completion. Runs server-side post-process hooks
   * (DB inserts, virus scans, thumbnailing, etc.) and then exposes a
   * download URL via the `url` property.
   */
  async complete(key: string, etag?: string): Promise<string> {
    const gen = this._generation;
    if (!this._uploading) raiseError("complete() called without an active upload.");
    // Refuse when a multipart is in flight. `complete()` is the single-PUT
    // finalizer; it does not merge parts on S3, and its options fallback
    // (`this._baseRequestOptions()` when `_singleUpload` is null) would use
    // whatever bucket/prefix the inputs hold NOW — not the snapshot the
    // multipart was initiated against. That silently misroutes the
    // post-process ctx.bucket and the download GET presign. The remedy is
    // not to "route through the multipart snapshot here" (that would
    // conflate two different finalization protocols), but to surface the
    // misuse so the caller switches to completeMultipart(). Symmetric with
    // completeMultipart()'s own `if (!this._multipart)` guard.
    if (this._multipart) raiseError("complete() called while a multipart upload is active — use completeMultipart() to finalize multipart uploads.");
    // Validate against the snapshot, not the mutable `this._key` slot.
    // `requestDownload()` (a legal public command) also calls `_setKey()` and
    // can clobber `this._key` between requestUpload and complete — which
    // would make a correct `complete(uploadKey, ...)` throw a spurious key
    // mismatch. The snapshot is the source of truth for "what key is this
    // upload targeting". Fall back to `this._key` only for the unusual case
    // where a caller drove `_uploading=true` without going through
    // requestUpload (test setups) and therefore has no snapshot.
    const snapshot = this._singleUpload;
    const expectedKey = snapshot ? snapshot.key : this._key;
    if (key !== expectedKey) raiseError(`complete() key mismatch: expected ${expectedKey}, got ${key}.`);
    if (this._finalizing === gen) raiseError("complete() is already running for this upload.");
    // Use the snapshot taken at requestUpload time so the post-process hook
    // and download presign target the bucket/prefix the bytes actually live
    // at, even if `this.bucket`/`this.prefix` were mutated mid-flight.
    const opts = snapshot?.options ?? this._baseRequestOptions();
    // Every observable mutation below is reached only after the early
    // validation block above has passed, so `complete()` honours the same
    // "fail before any side effect" contract as `requestUpload`. The
    // distinction is the failure path: when a post-process hook throws, the
    // `completing`-phase progress is left in place on purpose — it records
    // that the upload itself succeeded and the failure happened during
    // finalization, which the `error` signal then qualifies. `complete()`
    // cannot be called again for that upload (the session ends here); the
    // recovery is a fresh upload, or a server-side job over the retained object.
    //
    // Note the `completing` progress is emitted here, before the post-process
    // stale check below. A `complete()` that lost its generation (a newer
    // `requestUpload`/`abort` ran first) can therefore flash `completing` once
    // before bailing at the `!stillCurrent` return. This is intentional and
    // consistent with the "the new generation owns the slot" model: the stale
    // call observes the world as of its own generation, and the newer
    // generation's own progress events immediately overwrite the flash.
    this._finalizing = gen;
    this._cancelFlush();
    // PUT has returned successfully, so the uploading phase is "100% done".
    // Snap loaded and total to the same value so the progress bar lands at
    // 100% immediately, even if the browser never delivered a final progress
    // event that matched the full total. Prefer the snapshotted metadata size
    // (the authoritative count) and fall back to the last observed total.
    const finalTotal = this._metadata?.size ?? this._progress.total;
    this._setProgress({ loaded: finalTotal, total: finalTotal, phase: "completing" });
    if (etag) this._setEtag(etag);

    // Read from the snapshot, not `this._metadata`. `deleteObject(key)`
    // clears `_metadata` when its key matches — so an in-flight upload
    // racing a same-key delete would otherwise hand `undefined` to the
    // post-process hook even though the upload itself succeeded.
    const reported = {
      etag,
      size: snapshot?.size ?? this._metadata?.size,
      contentType: snapshot?.contentType ?? this._metadata?.contentType,
    };

    try {
      const ctx = await this._buildHookContext(key, opts, reported);
      // Hooks run sequentially; fatal hooks abort the rest so the caller sees
      // the first error rather than a Promise.all aggregate. Non-fatal hooks
      // (`{ fatal: false }`) survive their own throw — failure is surfaced via
      // `s3-uploader:postprocess-warning` and the chain continues. Use this for
      // audit / notification / telemetry hooks that must not invalidate the
      // upload because their sink is degraded.
      const stillCurrent = await this._runPostProcessHooks(ctx, gen);
      // Stale completion (an abort, or a new upload kicked off mid-hook). The
      // hooks have run, but this upload is no longer the one being reported.
      // Reject: resolving would tell the caller an aborted upload succeeded.
      if (!stillCurrent) raiseError("complete() superseded.");
      const download = await this._provider.presignDownload(key, opts);
      this._setUrl(download.url);
      // Fall back to the `completing`-phase total, not 0, so a `requestUpload`
      // with no `size` does not regress progress from N/N back to 0/0 on the
      // final phase transition.
      const doneTotal = ctx.size ?? this._progress.total;
      this._setProgress({ loaded: doneTotal, total: doneTotal, phase: "done" });
      this._setUploading(false);
      this._setCompleted(true);
      this._setLoading(false);
      return download.url;
    } catch (e: unknown) {
      const err = toError(e);
      if (gen === this._generation) {
        this._setError(err);
        this._setUploading(false);
        this._setLoading(false);
      }
      throw err;
    } finally {
      // Clear the snapshot unconditionally — success and failure paths both
      // need to drop the slot so a subsequent `requestUpload` does not see a
      // stale entry. `finally` also survives refactors that add early returns
      // or throw sites to the try body, which the previous duplicated
      // assignments in try + catch would miss.
      //
      // Clearing only when the generation is still this completion's own
      // avoids the race where a newer `requestUpload` has already populated
      // `_singleUpload` before a slow hook on this completion returns.
      if (gen === this._generation) this._singleUpload = null;
      if (this._finalizing === gen) this._finalizing = null;
    }
  }

  /**
   * Mint a presigned GET URL for an existing object and publish it on `url`.
   *
   * Unlike `deleteObject`, this does NOT drive the `loading` property. It is a
   * legal command to run while an upload is in flight, and `loading` belongs
   * to that upload's lifecycle — toggling it here would falsely signal the
   * upload had finished. The download presign is fast and side-effect-free, so
   * callers needing a busy signal can await the returned promise directly.
   */
  async requestDownload(key: string): Promise<PresignedDownload> {
    if (!key) raiseError("key is required.");
    // Capture the generation so a presign failure here cannot clobber the
    // `_error` of an upload that is concurrently in flight. `requestDownload`
    // is a legal command to run mid-upload; without the guard a failed
    // download presign would call `_setError` and spuriously fire
    // `s3-uploader:error` against the active upload's generation. Symmetric
    // with the generation guards in requestUpload / complete /
    // requestMultipartUpload / completeMultipart.
    const gen = this._generation;
    this._setError(null);
    try {
      const opts = this._baseRequestOptions();
      const result = wireSafePresign(await this._provider.presignDownload(key, opts));
      if (gen === this._generation) {
        this._setKey(key, this._resolveObjectKey(key, opts));
        this._setUrl(result.url);
      }
      return result;
    } catch (e: unknown) {
      const err = toError(e);
      if (gen === this._generation) this._setError(err);
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    if (!key) raiseError("key is required.");
    // Capture the generation so a delete that races a concurrent upload
    // cannot clobber that upload's observable state. `deleteObject` is a
    // legal command to run mid-upload (against a different key, or the same
    // key after an explicit `abort()`); without the guard a failed delete's
    // `_setError(e)` would overwrite the in-flight upload's `_error` and
    // spuriously fire `s3-uploader:error` against its generation — the same
    // race `requestDownload` already guards. The `loading` side is protected
    // separately via `driveLoading` below.
    const gen = this._generation;
    // Detect delete-during-active-upload on the SAME key before the network
    // call. Core does not attempt to automatically cancel the upload — both
    // flows are legitimate protocols the caller may have reasons to run —
    // but silently letting them race produces a broken end state:
    // complete() finalises against an object that no longer exists, the
    // Shell emits a `url-changed` pointing at a 404, and the
    // post-process hook is invoked for an orphaned upload. Surface the
    // collision via `s3-uploader:delete-during-upload-warning` so the caller
    // can decide whether to `abort()` first, and README documents the
    // expected ordering. The event is dispatched before the network call
    // so the warning fires even if the delete request itself then fails.
    const activeUploadSnapshot = this._multipart?.key === key
      ? this._multipart
      : (this._singleUpload?.key === key ? this._singleUpload : null);
    if (activeUploadSnapshot && this._uploading) {
      this._target.dispatchEvent(new CustomEvent("s3-uploader:delete-during-upload-warning", {
        detail: {
          key,
          uploadId: this._multipart?.uploadId,
          mode: this._multipart ? "multipart" : "single",
        },
        bubbles: true,
      }));
    }
    // When the delete targets the key of an active upload, route the DELETE
    // through the upload's snapshotted options (bucket/prefix). Otherwise
    // the warning says "same key" but the network call hits whatever
    // bucket/prefix `this` currently has — which, after a mid-upload
    // `core.bucket = ...`, is a different object entirely. All other ops
    // that interact with a tracked upload (complete, completeMultipart,
    // abort, abortMultipart, signMultipartPart) already consult the
    // snapshot; deleteObject must do the same for consistency and so the
    // warning is honest about what got deleted.
    const opts = activeUploadSnapshot?.options ?? this._baseRequestOptions();
    // Only drive `loading` when no upload is in flight. `loading` belongs to
    // the upload lifecycle; toggling it from a concurrent `deleteObject` would
    // overwrite an active upload's `loading=true` and then — in the `finally`
    // — publish a spurious `loading=false`, falsely signalling the upload had
    // finished. Symmetric with `requestDownload`, which skips `loading` for
    // the same reason. When there is no active upload, `deleteObject` owns the
    // busy signal and drives it as before.
    const driveLoading = !this._uploading;
    this._setError(null);
    if (driveLoading) this._setLoading(true);
    try {
      await this._provider.deleteObject(key, opts);
      // Clear url/etag if the deleted key matches the current state — but only
      // if a newer request has not superseded us mid-flight. Otherwise this
      // delete would blow away the state a concurrent upload just published.
      if (gen === this._generation && this._key === key) {
        this._setUrl("");
        this._setEtag("");
        this._setCompleted(false);
        this._setMetadata(null);
      }
    } catch (e: unknown) {
      // Only surface the error against our own generation. A newer upload
      // that started while this delete was in flight owns `_error` now;
      // overwriting it here would misattribute the delete failure to that
      // upload. The awaiting caller still sees the throw regardless.
      const err = toError(e);
      if (gen === this._generation) this._setError(err);
      throw err;
    } finally {
      if (driveLoading) this._setLoading(false);
    }
  }

  /**
   * Cancel any in-flight upload tracking. Bumps the generation counter so
   * any in-flight progress / completion reports are silently dropped.
   * Does not actually cancel the browser's XHR — that is the Shell's job.
   *
   * If a multipart upload is in flight, fire-and-forget the abortMultipart
   * call so S3 does not retain orphaned parts (and bill for them). This
   * method is deliberately sync-returning: the wc-bindable `abort` command
   * is declared non-async and remote callers invoke it without awaiting.
   * Use `abortMultipart(key, uploadId)` for the awaitable form when you
   * need to block until S3 has acknowledged the cleanup.
   */
  abort(): void {
    const mp = this._multipart;
    this._generation++;
    this._multipart = null;
    this._singleUpload = null;
    this._cancelFlush();
    if (this._uploading) this._setUploading(false);
    if (this._loading) this._setLoading(false);
    // A prior successful upload may have left `_completed=true` standing.
    // abort semantics expects the element to return to idle; leaving
    // `completed=true` misrepresents the post-abort state to any
    // state-mirroring binding (including the remote proxy mirror), which
    // would otherwise continue to report the just-aborted upload as
    // "completed" until the next `_setCompleted(false)` at the start of a
    // new run. Dispatching the `false` transition here keeps observers
    // (reactive frameworks, remote mirrors, test assertions) in sync with
    // the actual idle state immediately after `abort()` resolves.
    if (this._completed) this._setCompleted(false);
    // Symmetric cleanup of the observable outputs that a prior successful
    // upload may have left standing: `_url` (the GET URL), `_etag`, and
    // `_metadata`. Leaving these populated while `completed=false` is
    // internally inconsistent — consumers reading `el.url` / `el.etag`
    // after `abort()` would see the previous run's values and could emit
    // a stale link into their UI or mirror. This matches the clear that
    // `deleteObject(sameKey)` already performs for the same reason, and
    // makes the post-abort state indistinguishable from a freshly
    // constructed Core for every observable property.
    if (this._url) this._setUrl("");
    if (this._etag) this._setEtag("");
    if (this._metadata) this._setMetadata(null);
    this._setProgress({ loaded: 0, total: 0, phase: "idle" });
    if (mp && !mp.merged) {
      // Use the captured key + options, not the current ones — the caller may
      // have already mutated `this.bucket`/`this.prefix` since init.
      //
      // Surface cleanup failures via `s3-uploader:abort-cleanup-warning` instead
      // of a silent swallow. `abort()` is itself sync-returning (the
      // wc-bindable command is non-async) so we cannot reject the caller's
      // promise, but ops still need a signal that the orphan parts were not
      // reclaimed — otherwise S3 keeps billing for them and the only evidence
      // is a storage-report anomaly days later. The event mirrors the
      // `s3-uploader:postprocess-warning` pattern used elsewhere in Core:
      // non-fatal, structured `{ error, ctx }` detail, bubbles so host pages
      // can install a single top-level listener.
      this._fireAndForgetAbortMultipart(mp.key, mp.uploadId, mp.options, "abort");
    }
  }

  // --- Multipart upload commands ---

  /**
   * Initiate an S3 multipart upload and pre-sign the PUT URLs the browser
   * needs first. Resolves with the uploadId, partSize, partCount, and presigned
   * URLs (with their byte ranges into the source blob) for at most
   * `INITIAL_SIGNED_PARTS` parts; `signMultipartPart` signs the others.
   *
   * The Shell uses this in place of `requestUpload` when the file is larger
   * than its multipart-threshold.
   */
  async requestMultipartUpload(
    key: string,
    size: number,
    contentType?: string,
    partSize?: number,
  ): Promise<MultipartInit> {
    if (!key) raiseError("key is required.");
    if (!Number.isFinite(size) || size <= 0) raiseError(`size must be a positive number, got ${size}.`);
    if (partSize !== undefined && (!Number.isFinite(partSize) || partSize <= 0)) {
      raiseError(`partSize must be a positive number, got ${partSize}.`);
    }
    // Resolve request options BEFORE mutating observable state, mirroring
    // `requestUpload`. A missing-bucket sync throw from `_baseRequestOptions()`
    // here would otherwise leave `loading=true` published with key / metadata
    // / progress already mutated, even though no presign was ever attempted.
    const opts = this._baseRequestOptions({
      contentType: contentType || this._contentType || undefined,
      size,
    });
    const objectKey = this._resolveObjectKey(key, opts);
    // Same prior-multipart cleanup as requestUpload.
    this._abortPriorMultipart();
    // And drop any stale single-PUT snapshot — we are switching upload modes.
    this._singleUpload = null;
    this._generation++;
    const gen = this._generation;
    this._setError(null);
    this._setLoading(true);
    this._setUploading(false);
    this._setCompleted(false);
    if (this._url) this._setUrl("");
    this._setEtag("");
    this._setKey(key, objectKey);
    this._setMetadata(buildMetadata(size, contentType || this._contentType || undefined));
    this._setProgress({ loaded: 0, total: size, phase: "signing" });
    const effectivePartSize = computePartSize(size, partSize);
    const partCount = Math.ceil(size / effectivePartSize);
    if (partCount > S3_MAX_PARTS) {
      // computePartSize already guards this, but defend against integer overflow
      // or callers passing a wildly oversized requested partSize.
      const e = new Error(`[@csbc-dev/s3-uploader] computed part count ${partCount} exceeds S3 max ${S3_MAX_PARTS}.`);
      this._setError(e);
      this._setLoading(false);
      throw e;
    }

    let uploadId: string;
    try {
      ({ uploadId } = await this._provider.initiateMultipart(key, opts));
    } catch (e: unknown) {
      const err = toError(e);
      if (gen === this._generation) {
        this._setError(err);
        this._setLoading(false);
      }
      throw err;
    }

    // A newer requestUpload may have superseded us mid-init. Best-effort clean
    // up the orphaned multipart so we do not leak storage; surface failures
    // through the shared abort-cleanup-warning channel so ops are not blind.
    if (gen !== this._generation) {
      this._fireAndForgetAbortMultipart(key, uploadId, opts, "presign-superseded");
      throw new Error("[@csbc-dev/s3-uploader] requestMultipartUpload superseded.");
    }

    const parts: MultipartPartUrl[] = [];
    try {
      for (let i = 0; i < Math.min(partCount, INITIAL_SIGNED_PARTS); i++) {
        const partNumber = i + 1;
        const start = i * effectivePartSize;
        const end = Math.min(start + effectivePartSize, size);
        const presigned = wireSafePresign(await this._provider.presignPart(key, uploadId, partNumber, opts));
        // Per-part generation check: the loop takes many awaits
        // to sign, and a racing newer request (requestUpload,
        // requestMultipartUpload, abort) can easily fire mid-loop. Without
        // this check we would keep signing parts for an abandoned upload
        // only to discard them via the post-loop check — wasting credit on
        // the signing endpoint and, more importantly, leaving more room for
        // the error branch below to throw a stale error into this._error on
        // a superseded generation. Throwing here routes us into the catch
        // arm which already rolls back via abortMultipart.
        if (gen !== this._generation) {
          throw new Error("[@csbc-dev/s3-uploader] requestMultipartUpload superseded.");
        }
        parts.push(withoutUndefined<MultipartPartUrl>({
          partNumber,
          url: presigned.url,
          range: [start, end],
          // Pass the per-part expiry through to the Shell so it can refresh
          // URLs for late parts before the PUT fires. For a large multipart
          // over a slow link, the last parts can reach their turn well after
          // the 900 s default window — without an expiresAt the Shell has no
          // way to know whether to re-sign. (A provider that omits it gets
          // the key dropped rather than sent as `undefined`, which would fail
          // the whole RPC on the wire; the Shell then re-signs before every
          // PUT, exactly as it did when 0.7's JSON encoding dropped the key.)
          expiresAt: presigned.expiresAt,
          // Forward provider-supplied per-part headers (SSE-C, custom auth,
          // etc.). Symmetrical with single-PUT, which already threads
          // `PresignedUpload.headers` through to the XHR. Dropping them here
          // would silently break any non-default IS3Provider that requires
          // extra headers on part PUTs.
          ...(presigned.headers && Object.keys(presigned.headers).length > 0
            ? { headers: presigned.headers }
            : {}),
        }));
      }
    } catch (e: unknown) {
      // Roll back the just-initiated multipart so we do not leak. Surface
      // cleanup failures via the shared abort-cleanup-warning channel.
      this._fireAndForgetAbortMultipart(key, uploadId, opts, "presign-failure");
      const err = toError(e);
      if (gen === this._generation) {
        this._setError(err);
        this._setLoading(false);
      }
      throw err;
    }

    // Snapshot the options used for this multipart. completeMultipart, abort,
    // and the prior-cleanup path all consult this snapshot rather than the
    // current `this._bucket`/`this._prefix`, so mutating the inputs mid-flight
    // does not misroute the cleanup or the download presign. size /
    // contentType are carried on the snapshot for the same reason — a
    // mid-upload `deleteObject()` nulls `this._metadata`, and completeMultipart
    // must still feed accurate values into the post-process ctx.
    this._multipart = {
      uploadId,
      gen,
      key,
      options: opts,
      size,
      contentType: contentType || this._contentType || undefined,
      partCount,
    };
    this._setUploading(true);
    this._setProgress({ loaded: 0, total: size, phase: "uploading" });
    return { uploadId, partSize: effectivePartSize, partCount, parts, key };
  }

  /**
   * Presign a single part URL for an already-initiated multipart upload.
   * Used by the Shell for every part `requestMultipartUpload` did not sign, and
   * to refresh near-expiry URLs during long uploads, so a large file that runs
   * past the initial presign window (default 900 s) does not fail the tail
   * parts with 403. Uses the snapshotted options from
   * init time, so the re-signed URL targets the same bucket/prefix as the
   * original — mutating `this.bucket` / `this.prefix` between init and
   * re-sign does not misroute the PUT.
   */
  async signMultipartPart(key: string, uploadId: string, partNumber: number): Promise<PresignedUpload> {
    if (!key) raiseError("key is required.");
    if (!uploadId) raiseError("uploadId is required.");
    const mp = this._multipart;
    if (!mp) raiseError("signMultipartPart() called without an active multipart upload.");
    if (mp.uploadId !== uploadId) raiseError("signMultipartPart() uploadId mismatch.");
    if (mp.key !== key) raiseError(`signMultipartPart() key mismatch: expected ${mp.key}, got ${key}.`);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > mp.partCount) {
      raiseError(`signMultipartPart() partNumber must be an integer in [1, ${mp.partCount}], got ${partNumber}.`);
    }
    // No `_setError` here (a failed re-sign is reported by the Shell, which
    // owns the part PUT and its retry), but the value / rejection still
    // crosses the wire: same normalisation as `requestUpload`.
    try {
      return wireSafePresign(await this._provider.presignPart(key, uploadId, partNumber, mp.options));
    } catch (e: unknown) {
      throw toError(e);
    }
  }

  /**
   * Finalize a multipart upload after the browser confirms every part landed.
   * Runs the registered post-process hooks once S3 acknowledges the merge.
   */
  async completeMultipart(key: string, uploadId: string, parts: MultipartPart[]): Promise<string> {
    const gen = this._generation;
    if (!this._multipart) raiseError("completeMultipart() called without an active multipart upload.");
    if (this._multipart.uploadId !== uploadId) raiseError("completeMultipart() uploadId mismatch.");
    // Validate against the snapshot's captured key, not `this._key`.
    // `requestDownload()` also calls `_setKey()`, so a correct completion
    // of the original multipart would otherwise throw a spurious mismatch
    // if a download was issued mid-upload. Symmetric with signMultipartPart
    // above, which already uses the snapshot.
    if (key !== this._multipart.key) raiseError(`completeMultipart() key mismatch: expected ${this._multipart.key}, got ${key}.`);
    if (this._finalizing === gen) raiseError("completeMultipart() is already running for this upload.");
    if (!Array.isArray(parts) || parts.length === 0) raiseError("parts must be a non-empty array.");
    // Structural validation before handing off to S3. Previously we deferred
    // everything below "is it an array" to the server, which meant a mis-
    // shaped parts array (negative partNumber, duplicate entries, empty
    // etag) only surfaced as an S3 InvalidPart / 400 after a network
    // round-trip — harder to diagnose and opaque to the caller. Catching
    // here produces a deterministic local error with the offending index.
    const seen = new Set<number>();
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!p || typeof p !== "object") raiseError(`parts[${i}] is not an object.`);
      if (!Number.isInteger(p.partNumber) || p.partNumber < 1 || p.partNumber > 10000) {
        raiseError(`parts[${i}].partNumber must be an integer in [1, 10000], got ${p.partNumber}.`);
      }
      if (seen.has(p.partNumber)) {
        raiseError(`parts contains duplicate partNumber ${p.partNumber}.`);
      }
      seen.add(p.partNumber);
      // An empty etag here would propagate into the CompleteMultipartUpload
      // XML body as `<ETag></ETag>` and S3 rejects with InvalidPart — but
      // an S3-compatible server might not. The single-PUT path already
      // rejects missing ETags at the XHR layer (MissingEtagError); this
      // is the symmetric check for multipart at the Core boundary.
      if (typeof p.etag !== "string" || p.etag.length === 0) {
        raiseError(`parts[${i}].etag must be a non-empty string.`);
      }
    }
    // S3 merges whatever list it is given: a list with a part missing becomes a
    // shorter object and a success. A client that does not know `partCount`
    // (an `<s3-uploader>` older than this Core) sends only the parts whose
    // URLs it received, so this is what stands between it and a truncated file.
    if (parts.length !== this._multipart.partCount) {
      raiseError(`completeMultipart() expected ${this._multipart.partCount} parts, got ${parts.length}.`);
    }
    // Capture the snapshot before the await — this._multipart is null'd out
    // partway through, and we still need bucket/prefix for the GET presign at
    // the end. Using `this._baseRequestOptions()` here would silently switch
    // to whatever bucket/prefix the inputs hold *now*. size / contentType
    // are captured for the same reason we snapshot bucket/prefix: a mid-
    // upload `deleteObject()` on this key would null `this._metadata`, so
    // the post-process ctx built below must not depend on it.
    const session = this._multipart;
    const mpOptions = session.options;
    const mpSize = session.size;
    const mpContentType = session.contentType;
    this._finalizing = gen;
    this._cancelFlush();
    // Snap progress to 100% at the start of the completing phase — see the
    // matching comment in `complete()` for why loaded/total land on the same
    // value. For multipart we prefer the Core's own metadata snapshot (the
    // size the upload was initiated with), falling back to the last observed
    // total if metadata has been cleared mid-flight.
    const mpFinalTotal = this._metadata?.size ?? this._progress.total;
    this._setProgress({ loaded: mpFinalTotal, total: mpFinalTotal, phase: "completing" });

    let etag = "";
    try {
      try {
        ({ etag } = await this._provider.completeMultipart(key, uploadId, parts, mpOptions));
      } catch (e: unknown) {
        // Best-effort: if S3 rejected the merge, abort to free the parts.
        // Cleanup failures surface via the shared abort-cleanup-warning
        // channel so a "merge fail + cleanup fail" double-failure is visible
        // to ops rather than silently swallowed.
        this._fireAndForgetAbortMultipart(key, uploadId, mpOptions, "complete-failure");
        throw e;
      }
      session.merged = true;
      // A newer request owns the observable slots if it superseded this one
      // while S3 was merging.
      if (etag && gen === this._generation) this._setEtag(etag);

      // Read from the snapshot for the same reason `bucket` is: a mid-upload
      // `deleteObject(key)` clears `this._metadata`, and we want the
      // post-process ctx to always reflect the upload that actually happened.
      const ctx = await this._buildHookContext(key, mpOptions, {
        etag, size: mpSize, contentType: mpContentType,
      });

      // Fatal/non-fatal semantics match `complete()` — see the comment on
      // `_runPostProcessHooks`. Keep the two finalizers in lockstep.
      const stillCurrent = await this._runPostProcessHooks(ctx, gen);
      if (!stillCurrent) raiseError("completeMultipart() superseded.");
      // The download must point at the path the bytes actually live at.
      const download = await this._provider.presignDownload(key, mpOptions);
      this._setUrl(download.url);
      // Fall back to the `completing`-phase total, not 0, so progress does not
      // regress from N/N back to 0/0 on the final phase transition.
      const doneTotal = ctx.size ?? this._progress.total;
      this._setProgress({ loaded: doneTotal, total: doneTotal, phase: "done" });
      this._setUploading(false);
      this._setCompleted(true);
      this._setLoading(false);
      return download.url;
    } catch (e: unknown) {
      const err = toError(e);
      if (gen === this._generation) {
        this._setError(err);
        this._setUploading(false);
        this._setLoading(false);
      }
      throw err;
    } finally {
      // Clear `_multipart` in a single place so both success + every failure
      // branch drop the slot deterministically. Previously the clear was
      // duplicated across the provider-fail catch and the post-hook success
      // path, which meant a refactor that introduced another early throw
      // would silently leak the slot — and a subsequent `requestUpload`
      // would then call `abortMultipart` against the merged uploadId.
      //
      // Guard on generation so a racing newer `requestMultipartUpload` that
      // has already installed its own `_multipart` does not get its slot
      // cleared by this older completion unwinding.
      if (gen === this._generation) this._multipart = null;
      if (this._finalizing === gen) this._finalizing = null;
    }
  }

  /**
   * Explicitly abort a known multipart upload. Used by the Shell when its
   * own part PUTs fail and it has a uploadId to clean up. The general `abort()`
   * handles the implicit case (current in-flight upload).
   */
  async abortMultipart(key: string, uploadId: string): Promise<void> {
    if (!key || !uploadId) raiseError("key and uploadId are required.");
    // Drop tracking for the current upload if it matches; do this before the
    // network call so a slow abort does not block subsequent commands.
    // Capture the snapshot so the abort hits the bucket/prefix the upload
    // was started against, even if the inputs changed in the meantime.
    let opts: S3RequestOptions;
    if (this._multipart?.uploadId === uploadId) {
      // Symmetric with `signMultipartPart` and `completeMultipart`: when we
      // are identifying a tracked upload by its uploadId, the caller's key
      // must match the snapshot. Without this check, a caller passing the
      // wrong key (stale reference, copy/paste error, racing worker) causes
      // us to drop internal tracking AND ask S3 to abort a different
      // object path — so the real multipart survives and keeps billing.
      // Checked BEFORE any state mutation so a mismatched call leaves the
      // Core in a recoverable state rather than half-torn-down.
      if (this._multipart.key !== key) {
        raiseError(`abortMultipart() key mismatch: expected ${this._multipart.key}, got ${key}.`);
      }
      opts = this._multipart.options;
      this._multipart = null;
      this._generation++;
      this._cancelFlush();
      if (this._uploading) this._setUploading(false);
      if (this._loading) this._setLoading(false);
      this._setProgress({ loaded: 0, total: 0, phase: "idle" });
    } else {
      // The caller is aborting an upload we do not track (e.g. recovered
      // from external state, or a different uploadId against the same key
      // that the Core never saw). We have no snapshot, so use current
      // inputs — it is the caller's responsibility to have the right
      // bucket/prefix configured before invoking this case. A live
      // `_multipart` carrying a different uploadId is intentionally left
      // untouched: it is a separate upload and this abort does not concern it.
      opts = this._baseRequestOptions();
    }
    try {
      await this._provider.abortMultipart(key, uploadId, opts);
    } catch (e: unknown) {
      throw toError(e);
    }
  }
}
