export interface ITagNames {
  readonly s3: string;
  readonly s3Callback: string;
}

export interface IWritableTagNames {
  s3?: string;
  s3Callback?: string;
}

export interface IRemoteConfig {
  readonly enableRemote: boolean;
  readonly remoteSettingType: "env" | "config";
  readonly remoteCoreUrl: string;
}

export interface IWritableRemoteConfig {
  enableRemote?: boolean;
  remoteSettingType?: "env" | "config";
  remoteCoreUrl?: string;
}

export interface IConfig {
  readonly tagNames: ITagNames;
  readonly remote: IRemoteConfig;
}

export interface IWritableConfig {
  tagNames?: IWritableTagNames;
  remote?: IWritableRemoteConfig;
}

export interface IWcBindableProperty {
  readonly name: string;
  readonly event: string;
}

export interface IWcBindableInput {
  readonly name: string;
  readonly attribute?: string;
}

export interface IWcBindableCommand {
  readonly name: string;
  readonly async?: boolean;
}

export interface IWcBindable {
  readonly protocol: "wc-bindable";
  readonly version: 1;
  readonly properties: IWcBindableProperty[];
  readonly inputs?: IWcBindableInput[];
  readonly commands?: IWcBindableCommand[];
}

/**
 * Object metadata exchanged between Shell and Core.
 * `size` is the byte length of the blob; `contentType` is the MIME type.
 */
export interface S3ObjectMetadata {
  size?: number;
  contentType?: string;
}

/**
 * Progress snapshot. `phase` distinguishes between sign/upload/postprocess
 * so the UI can show distinct labels without inspecting other state.
 */
export interface S3Progress {
  loaded: number;
  total: number;
  phase: "idle" | "signing" | "uploading" | "completing" | "done";
}

/**
 * Presigned PUT URL plus any extra headers the browser must echo back when
 * uploading. SigV4 unsigned-payload presign needs no extra headers, but other
 * providers (e.g. server-side encryption) may require them.
 */
export interface PresignedUpload {
  url: string;
  method: "PUT";
  headers?: Record<string, string>;
  expiresAt: number; // epoch ms
}

export interface PresignedDownload {
  url: string;
  method: "GET";
  expiresAt: number;
}

export interface S3RequestOptions {
  bucket: string;
  prefix?: string;
  contentType?: string;
  /**
   * Byte length the browser declared for the file being uploaded, on
   * `presignUpload` and `initiateMultipart` — so a provider wrapper can refuse
   * an oversized upload before a URL is minted. It is the client's claim, not a
   * measurement: pair it with `S3CoreOptions.verifyObject` when the limit must
   * hold against a client that lies.
   */
  size?: number;
  /**
   * `Content-Disposition` S3 should answer the presigned GET with (signed into
   * the URL as `response-content-disposition`). Overrides
   * `AwsS3ProviderOptions.downloadContentDisposition`. Like
   * `expiresInSeconds`, `S3Core` never sets it.
   */
  responseContentDisposition?: string;
  /**
   * Presigned-URL lifetime in seconds. Honoured by `AwsS3Provider`, but NOT
   * driven by `S3Core` — `S3Core._baseRequestOptions()` never sets it, so in
   * the standard Shell→Core flow the provider's `defaultExpiresInSeconds`
   * always applies. This field is for provider-wrapper code that constructs
   * `S3RequestOptions` directly (e.g. a wrapper that shortens lifetimes for
   * sensitive prefixes).
   */
  expiresInSeconds?: number;
}

/**
 * One part of a multipart upload as exposed to the browser.
 * `range` is a [startByteInclusive, endByteExclusive) slice into the source blob.
 * `expiresAt` lets the Shell refresh near-expiry URLs before the PUT.
 * `headers` mirrors the single-PUT path: providers that require per-request
 * headers (SSE-C, custom auth, etc.) return them via `IS3Provider.presignPart`
 * and the Shell echoes them on the part PUT. Empty/absent means no extra
 * headers, matching the default `AwsS3Provider` behavior.
 */
export interface MultipartPartUrl {
  partNumber: number;
  url: string;
  range: [number, number];
  expiresAt: number;
  headers?: Record<string, string>;
}

/**
 * Server response for a multipart-init request.
 *
 * `parts` holds signed URLs for the FIRST parts only (`parts.length` may be
 * smaller than `partCount`): the whole list for a large file does not fit the
 * 1 MiB frame limit of `@wc-bindable/remote`, and the tail of it would expire
 * before its turn anyway. The browser derives the remaining parts from
 * `partSize` / `partCount` and signs each through `signMultipartPart` when its
 * turn comes.
 */
export interface MultipartInit {
  uploadId: string;
  partSize: number;
  /** Number of parts the upload consists of. `completeMultipart` requires all of them. */
  partCount: number;
  parts: MultipartPartUrl[];
  /** The key as requested — without the prefix. */
  key: string;
}

/** What `IS3Provider.headObject` reports about a stored object. */
export interface S3ObjectHead {
  size: number;
  /** ETag with the surrounding quotes stripped. */
  etag?: string;
  contentType?: string;
}

/**
 * Browser-reported ETag per part — fed back to the server's completeMultipart.
 * ETags are kept as the server returned them (with quotes); the server
 * re-emits the quoted form into the CompleteMultipartUpload XML body.
 */
export interface MultipartPart {
  partNumber: number;
  etag: string;
}

/**
 * Provider abstraction. Implementations sign requests against the underlying
 * blob store. AwsS3Provider is the default; S3-compatible stores (R2, MinIO)
 * can supply their own implementation or reuse it with a custom endpoint.
 */
export interface IS3Provider {
  presignUpload(key: string, opts: S3RequestOptions): Promise<PresignedUpload>;
  presignDownload(key: string, opts: S3RequestOptions): Promise<PresignedDownload>;
  deleteObject(key: string, opts: S3RequestOptions): Promise<void>;
  initiateMultipart(key: string, opts: S3RequestOptions): Promise<{ uploadId: string }>;
  presignPart(key: string, uploadId: string, partNumber: number, opts: S3RequestOptions): Promise<PresignedUpload>;
  completeMultipart(key: string, uploadId: string, parts: MultipartPart[], opts: S3RequestOptions): Promise<{ etag: string }>;
  abortMultipart(key: string, uploadId: string, opts: S3RequestOptions): Promise<void>;
  /**
   * Look at the stored object. Optional; required only by
   * `S3CoreOptions.verifyObject`. Rejects when the object does not exist.
   */
  headObject?(key: string, opts: S3RequestOptions): Promise<S3ObjectHead>;
  /**
   * The full object key a request for `key` is stored under. Optional: without
   * it `S3Core` joins `opts.prefix` and `key` with one slash, as
   * `AwsS3Provider` does. Implement it if your provider maps keys differently.
   */
  resolveKey?(key: string, opts: S3RequestOptions): string;
}

/**
 * Context passed to post-process hooks after the browser confirms upload.
 * Hooks run server-side and may perform DB inserts, virus scans, thumbnailing, etc.
 *
 * `etag` (single PUT), `size` and `contentType` are what the browser REPORTED,
 * unless the Core was created with `verifyObject: true` — then they are read
 * from the stored object.
 */
export interface PostProcessContext {
  bucket: string;
  /** The key as requested — without the prefix. Feed this to Core commands. */
  key: string;
  /** Where the object is stored: prefix and key. Use this outside the Core. */
  objectKey: string;
  etag?: string;
  size?: number;
  contentType?: string;
}

export type PostProcessHook = (ctx: PostProcessContext) => Promise<void> | void;

/**
 * Options for `S3Core.registerPostProcess`.
 *
 * `fatal` (default `true`) controls what happens when the hook throws.
 * Fatal hooks abort the rest of the chain and reject the `complete` /
 * `completeMultipart` RPC — the canonical behavior for hooks that gate
 * the upload (DB insert, virus scan, content-type allowlist).
 *
 * `fatal: false` is for ancillary hooks (audit log, notification, telemetry)
 * whose failure must not invalidate the upload. A non-fatal throw is
 * surfaced via a `s3-uploader:postprocess-warning` event on the Core's target
 * and the chain continues.
 */
export interface PostProcessOptions {
  fatal?: boolean;
}

/** Options for the `S3Core` constructor. */
export interface S3CoreOptions {
  /**
   * Look at the stored object (`IS3Provider.headObject`) before running the
   * post-process hooks, and hand them its real size, ETag and content type.
   * The upload is rejected when the object is missing or its size differs from
   * the declared one. Costs one request per upload and needs `s3:GetObject`.
   * Default `false`.
   */
  verifyObject?: boolean;
}

/** Core inputs a browser may not set unless the server opts in. */
export type S3RestrictedInput = "bucket" | "prefix";
/** Core commands a browser may not invoke unless the server opts in. */
export type S3RestrictedCommand = "requestDownload" | "deleteObject";

/** What `S3Core.withClientAccess` opens to the browser. */
export interface S3ClientAccess {
  inputs?: readonly S3RestrictedInput[];
  commands?: readonly S3RestrictedCommand[];
}

export interface S3Error {
  code?: string;
  message: string;
  status?: number;
}

/**
 * Plain-object error shape — never a class instance.
 *
 * `S3Core.error` and its `s3-uploader:error` detail are always exactly
 * `{ name, message }` in this shape (see `S3Core._setError`): that value
 * crosses the WebSocket, `@wc-bindable/remote` ≥ 0.10 only transmits a
 * strict JsonValue (an `Error` is rejected by prototype, `toJSON` or not),
 * and `stack` is withheld from the untrusted browser. It is therefore also
 * what a remote `<s3-uploader>.error` holds for any failure inside the
 * Core. `stack` is only ever present on the in-process side, when the
 * `normaliseError` helper projects a plain-object rejection that carried a
 * string `stack`.
 */
export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

/**
 * Canonical union for any error surfaced via `S3Core.error` / `<s3-uploader>.error`
 * / `WcsS3CoreValues.error`. A single alias keeps the union spelled out once:
 *   - `S3Error` covers protocol-level errors (provider/HTTP fault with code).
 *   - `Error` covers runtime exceptions: failures the Shell raises itself
 *     (`PutHttpError`, `MissingEtagError`, a dropped WebSocket, an RPC the
 *     remote layer rejected — these keep their class and `code`), and every
 *     failure of an in-process (`attachLocalCore`) Core.
 *   - `SerializedError` covers failures inside a Core — `S3Core.error`
 *     itself, and what a remote Shell mirrors from it (`{ name, message }`;
 *     class identity, `stack` and extra fields do not cross the wire) — as
 *     well as plain-object throws that `normaliseError` projects onto this
 *     shape.
 *   - `null` is the cleared / never-had-error state.
 * Consumers narrow with `instanceof Error` + shape checks; the alias itself
 * does not imply a discriminated union. To discriminate a Core-side failure,
 * match on `name` — it is the one identifying field that survives the wire.
 */
export type WcsS3AnyError = S3Error | Error | SerializedError | null;

export interface WcsS3CoreValues {
  url: string;
  key: string;
  objectKey: string;
  etag: string;
  progress: S3Progress;
  loading: boolean;
  uploading: boolean;
  completed: boolean;
  metadata: S3ObjectMetadata | null;
  error: WcsS3AnyError;
}

export interface WcsS3Values extends WcsS3CoreValues {
  trigger: boolean;
}
