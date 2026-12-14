import {
  IS3Provider, S3RequestOptions, PresignedUpload, PresignedDownload, MultipartPart, S3ObjectHead,
} from "../types.js";
import { presignS3Url, SigV4Credentials } from "../signing/sigv4.js";
import { resolveObjectKey } from "../objectKey.js";
import { retryWithBackoff } from "../retry.js";
import { raiseError } from "../raiseError.js";
import { readProcessEnv } from "../processEnv.js";

/**
 * Decode the five XML predefined entities plus numeric character references.
 * S3-compatible servers can entity-escape user-controlled fields embedded in
 * `<Code>`, `<Message>`, `<Resource>`, etc. — and an `Error.Message` field
 * containing the raw `&amp;` / `&lt;` text instead of the decoded character
 * is misleading at best, broken integrity checks at worst. This is the
 * minimum-viable decoder for the well-formed payloads we actually see; a
 * truly hostile XML body still warrants DOMParser.
 */
function decodeXmlEntities(s: string): string {
  return s.replace(/&(#x?[0-9A-Fa-f]+|[a-zA-Z]+);/g, (m, ent: string) => {
    if (ent === "amp")   return "&";
    if (ent === "lt")    return "<";
    if (ent === "gt")    return ">";
    if (ent === "quot")  return '"';
    if (ent === "apos")  return "'";
    if (ent[0] === "#") {
      // Numeric character reference: &#NN; (decimal) or &#xNN; (hex).
      const isHex = ent[1] === "x" || ent[1] === "X";
      const num = parseInt(ent.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isFinite(num) && num >= 0 && num <= 0x10FFFF) {
        try { return String.fromCodePoint(num); } catch { return m; }
      }
    }
    return m;
  });
}

/**
 * Tolerant single-tag XML extractor. S3 namespaces the tags but the local
 * name is unique enough. Handles namespace-prefixed forms (`<x:tag>...`),
 * optional XML attributes on the opening tag (`<tag attr="...">`), values
 * that span newlines (pretty-printed XML), and the five XML predefined
 * entities + numeric character references in the captured value.
 *
 * LIMITATIONS: this is strictly regex-based. It does NOT handle:
 *   - CDATA sections (`<tag><![CDATA[...]]></tag>`) — the inner `]]>` and
 *     `<![CDATA[` markers will leak into the returned value.
 *   - Nested tags with the same local name — the lazy `.*?` grabs the first
 *     closing tag, which for well-formed S3 responses is always the intended
 *     one but would mis-parse a hand-crafted pathological document.
 *
 * Real S3 responses for the operations we call (CreateMultipartUpload,
 * CompleteMultipartUpload, error bodies) never use CDATA. If a future
 * S3-compatible provider emits CDATA or pathologically nested tags, swap
 * this to a DOMParser-based extraction.
 */
function extractTag(xml: string, tag: string): string | null {
  // Match `<tag>value</tag>` allowing namespace-prefixed forms (`<x:tag>...`)
  // AND optional XML attributes on the opening tag (`<tag attr="...">`). The
  // previous regex required `>` immediately after the tag name, which meant
  // any S3-compatible server that emitted e.g. `<UploadId xmlns="...">` would
  // silently fail extraction. Also switched to `[\s\S]*?` for the value so
  // tags whose content spans newlines (pretty-printed XML) are captured.
  const re = new RegExp(`<(?:[A-Za-z0-9_]+:)?${tag}(?:\\s+[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?${tag}>`);
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]) : null;
}

function buildCompleteXml(parts: MultipartPart[]): string {
  // S3 expects parts in ascending PartNumber order; the wrapper sorts to be
  // resilient to parallel-upload completion order from the browser.
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const items = sorted.map(p => {
    // ETag must be the quoted form S3 returned. If the caller stripped the
    // outer quotes, re-wrap to keep S3 happy.
    const etag = /^".*"$/.test(p.etag) ? p.etag : `"${p.etag}"`;
    return `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${etag}</ETag></Part>`;
  }).join("");
  return `<CompleteMultipartUpload>${items}</CompleteMultipartUpload>`;
}

/**
 * Failure of a control-plane request. The message carries S3's `Code` /
 * `Message` only: it is what the Core publishes to the browser. The raw body
 * stays on `responseBody`, readable server-side through
 * `S3Core.originalError` (extra fields never cross the wire).
 */
class S3ControlPlaneError extends Error {
  readonly status: number;
  readonly responseBody: string;
  /** Whether S3 said, in effect, "try the same request again". */
  readonly transient: boolean;
  constructor(operation: string, status: number, body: string, detail?: string) {
    const code = extractTag(body, "Code");
    const message = extractTag(body, "Message");
    const reason = detail ?? [code, message].filter(Boolean).join(" ");
    super(`[@csbc-dev/s3-uploader] ${operation} failed (${status})${reason ? `: ${reason}` : ""}`);
    this.status = status;
    this.responseBody = body;
    // S3 can report these inside a 200 response as well, once it has started
    // to answer a long-running CompleteMultipartUpload.
    this.transient = status >= 500 || status === 429
      || code === "InternalError" || code === "SlowDown" || code === "ServiceUnavailable";
  }
}

/** Retries of a CompleteMultipartUpload that S3 answered with a transient error. */
const COMPLETE_RETRIES = 3;
/** Largest delay a timer can hold; anything above fires immediately. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Validate a timeout option. `0` disables; too large a value is capped, not wrapped. */
function resolveTimeout(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || Number.isNaN(value) || value < 0) {
    raiseError(`${name} must be a non-negative number of milliseconds, got ${value}.`);
  }
  if (value === 0 || value === Infinity) return 0;
  return Math.min(Math.max(1, Math.trunc(value)), MAX_TIMER_MS);
}

export interface AwsS3ProviderOptions {
  region?: string;
  /**
   * Optional explicit credentials. When omitted, env vars are read. Either way
   * they are read once, here: with expiring credentials, create a new provider
   * when they rotate.
   */
  credentials?: SigV4Credentials;
  /** Custom endpoint for S3-compatible stores (R2, MinIO, Wasabi). */
  endpoint?: string;
  /** Force path-style URLs (required for MinIO, optional for AWS). */
  forcePathStyle?: boolean;
  /** Default presigned URL lifetime, in seconds. */
  defaultExpiresInSeconds?: number;
  /**
   * Timeout (ms) for the provider's own control-plane HTTP calls —
   * headObject, deleteObject, initiateMultipart, abortMultipart.
   * completeMultipart has its own, `completeMultipartTimeoutMs`.
   * Does NOT apply to the data-plane PUTs the browser runs against the
   * presigned URLs (those are not issued by this provider). Protects
   * against a stalled S3 endpoint / misrouted DNS hanging the server
   * worker forever. Default 30 000 ms (30 s). Set to `0` to disable the
   * timeout (not recommended outside tests).
   */
  controlPlaneTimeoutMs?: number;
  /**
   * Timeout (ms) for one CompleteMultipartUpload request. Separate from
   * `controlPlaneTimeoutMs` because S3 assembles the object while the request
   * is open, which can take minutes for a large one; giving up early reports a
   * failure for an upload that succeeds. Default 600 000 ms (10 min). `0`
   * disables the timeout.
   */
  completeMultipartTimeoutMs?: number;
  /**
   * `Content-Disposition` for every presigned GET, e.g. `"attachment"` so a
   * browser downloads the file instead of rendering it whatever its stored
   * content type. Default: not set.
   */
  downloadContentDisposition?: string;
  /**
   * Refuse to replace an existing object: sends a signed `If-None-Match: *`
   * with the single PUT and with CompleteMultipartUpload, so S3 answers 412
   * when the key is taken. This also makes a presigned PUT URL useless once the
   * object exists. A PUT that is retried after its response was lost fails with
   * 412 too, although the object is the one just sent. Default `false`.
   */
  preventOverwrite?: boolean;
}

function resolveCredentials(opts: AwsS3ProviderOptions): SigV4Credentials {
  if (opts.credentials) return opts.credentials;
  const accessKeyId = readProcessEnv("AWS_ACCESS_KEY_ID");
  const secretAccessKey = readProcessEnv("AWS_SECRET_ACCESS_KEY");
  // An empty AWS_SESSION_TOKEN (e.g. shell `export AWS_SESSION_TOKEN=`)
  // must be treated as "unset", not as the literal empty string. Passing ""
  // through to SigV4Credentials would cause presignS3Url to emit an empty
  // `X-Amz-Security-Token` query parameter — which some S3-compatible servers
  // hard-reject, and which confuses AWS telemetry as "STS token present but
  // empty". Coercing falsy to `undefined` matches the accessKeyId/secretAccessKey
  // emptiness semantics below.
  const sessionTokenRaw = readProcessEnv("AWS_SESSION_TOKEN");
  const sessionToken = sessionTokenRaw || undefined;
  if (!accessKeyId || !secretAccessKey) {
    raiseError("AWS credentials not found. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY env vars, or pass credentials option.");
  }
  return { accessKeyId, secretAccessKey, sessionToken };
}

function resolveRegion(opts: AwsS3ProviderOptions): string {
  const region = opts.region ?? readProcessEnv("AWS_REGION") ?? readProcessEnv("AWS_DEFAULT_REGION");
  if (!region) raiseError("AWS region not found. Set AWS_REGION env var or pass region option.");
  return region;
}

/**
 * Default S3 provider. Generates presigned URLs server-side using SigV4.
 * The browser uploads / downloads / deletes directly against S3 — the Core
 * never touches the blob payload.
 */
export class AwsS3Provider implements IS3Provider {
  private _credentials: SigV4Credentials;
  private _region: string;
  private _endpoint?: string;
  private _forcePathStyle?: boolean;
  private _defaultExpires: number;
  private _controlPlaneTimeoutMs: number;
  private _completeTimeoutMs: number;
  private _downloadContentDisposition?: string;
  private _preventOverwrite: boolean;

  constructor(options: AwsS3ProviderOptions = {}) {
    this._credentials = resolveCredentials(options);
    this._region = resolveRegion(options);
    this._endpoint = options.endpoint;
    this._forcePathStyle = options.forcePathStyle;
    this._defaultExpires = options.defaultExpiresInSeconds ?? 900; // 15 min
    // Default 30 s — matches the AWS SDK's default socket timeout and is
    // well above typical control-plane latency (p99 for CreateMultipartUpload
    // is under 1 s). 0 disables the timeout — test code uses this to avoid
    // racing with the mock server.
    this._controlPlaneTimeoutMs = resolveTimeout("controlPlaneTimeoutMs", options.controlPlaneTimeoutMs, 30_000);
    this._completeTimeoutMs = resolveTimeout("completeMultipartTimeoutMs", options.completeMultipartTimeoutMs, 600_000);
    this._downloadContentDisposition = options.downloadContentDisposition || undefined;
    this._preventOverwrite = options.preventOverwrite === true;
  }

  /**
   * Build a fetch init object with an AbortSignal bound to the configured
   * control-plane timeout, merging any caller-supplied signal. Used for
   * every control-plane call (delete, initiate/complete/abort multipart) so
   * a hanging S3 endpoint cannot wedge the server worker.
   *
   * Uses `AbortSignal.timeout(ms)` when available (modern browsers + Node
   * 17.3+). Falls back to a manually wired `AbortController` + `setTimeout`
   * when it is not — we target environments where `fetch` exists, but some
   * older embedded runtimes ship fetch without the static timeout helper.
   */
  private _withTimeout(
    init: RequestInit = {},
    timeoutMs: number = this._controlPlaneTimeoutMs,
  ): { init: RequestInit; cleanup: () => void } {
    if (timeoutMs <= 0) {
      return { init, cleanup: () => {} };
    }
    if (typeof (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout === "function") {
      return {
        init: { ...init, signal: AbortSignal.timeout(timeoutMs) },
        cleanup: () => {},
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return {
      init: { ...init, signal: controller.signal },
      cleanup: () => clearTimeout(timer),
    };
  }

  private _resolveKey(key: string, prefix?: string): string {
    if (!key) raiseError("key is required.");
    // `key` may be non-empty yet normalise to "" (e.g. "/" or "///"). The
    // caller's `if (!key)` guard does not catch that, and the result would
    // be a trailing-slash object key ("prefix/") or the empty string — both
    // address a "directory" placeholder rather than an object and would have
    // S3 reject the PUT with an opaque error.
    if (!key.replace(/^\/+/, "")) raiseError("key must not be empty after stripping leading slashes.");
    return resolveObjectKey(key, prefix);
  }

  resolveKey(key: string, opts: S3RequestOptions): string {
    return resolveObjectKey(key, opts.prefix);
  }

  async presignUpload(key: string, opts: S3RequestOptions): Promise<PresignedUpload> {
    const fullKey = this._resolveKey(key, opts.prefix);
    // Every header returned here is signed, so the browser has to send it as
    // is. Content-Type in particular: S3 records whatever the PUT carries, so
    // an unsigned one would let a client that declared `image/png` (and passed
    // a wrapper's allowlist with it) store `text/html`.
    const headers: Record<string, string> = {};
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    if (this._preventOverwrite) headers["If-None-Match"] = "*";
    const result = await presignS3Url(this._credentials, {
      method: "PUT",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: opts.expiresInSeconds ?? this._defaultExpires,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
      signedHeaders: headers,
    });
    return {
      url: result.url,
      method: "PUT",
      headers,
      expiresAt: result.expiresAt,
    };
  }

  async presignDownload(key: string, opts: S3RequestOptions): Promise<PresignedDownload> {
    const fullKey = this._resolveKey(key, opts.prefix);
    const disposition = opts.responseContentDisposition ?? this._downloadContentDisposition;
    const result = await presignS3Url(this._credentials, {
      method: "GET",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: opts.expiresInSeconds ?? this._defaultExpires,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
      ...(disposition ? { extraQuery: { "response-content-disposition": disposition } } : {}),
    });
    return { url: result.url, method: "GET", expiresAt: result.expiresAt };
  }

  async headObject(key: string, opts: S3RequestOptions): Promise<S3ObjectHead> {
    const fullKey = this._resolveKey(key, opts.prefix);
    const presigned = await presignS3Url(this._credentials, {
      method: "HEAD",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: 60,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
    });
    const { init, cleanup } = this._withTimeout({ method: "HEAD" });
    let res: Response;
    try {
      res = await globalThis.fetch(presigned.url, init);
    } finally {
      cleanup();
    }
    // A HEAD response has no body to quote an error code from.
    if (!res.ok) {
      throw new S3ControlPlaneError("headObject", res.status, "", res.status === 404 ? "the object does not exist" : undefined);
    }
    const length = res.headers.get("Content-Length");
    const size = length === null ? NaN : Number(length);
    if (!Number.isFinite(size)) raiseError("headObject returned no Content-Length.");
    const etag = res.headers.get("ETag")?.replace(/^"|"$/g, "");
    const contentType = res.headers.get("Content-Type");
    return { size, ...(etag ? { etag } : {}), ...(contentType ? { contentType } : {}) };
  }

  async deleteObject(key: string, opts: S3RequestOptions): Promise<void> {
    const fullKey = this._resolveKey(key, opts.prefix);
    // Delete is performed server-side via a one-shot presigned URL. This keeps
    // the provider purely sign-based without an HTTP client of its own beyond fetch.
    const result = await presignS3Url(this._credentials, {
      method: "DELETE",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: 60,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
    });
    const { init, cleanup } = this._withTimeout({ method: "DELETE" });
    let res: Response;
    let errBody = "";
    try {
      res = await globalThis.fetch(result.url, init);
      // Read the error body inside the timeout scope: `cleanup()` clears the
      // abort timer, so a body read left until after `finally` would hang
      // unprotected if S3 stalls mid-body.
      if (!res.ok) errBody = await res.text().catch(() => "");
    } finally {
      cleanup();
    }
    if (!res.ok) throw new S3ControlPlaneError("delete", res.status, errBody);
  }

  // --- Multipart upload ---

  async initiateMultipart(key: string, opts: S3RequestOptions): Promise<{ uploadId: string }> {
    const fullKey = this._resolveKey(key, opts.prefix);
    // S3 starts a multipart upload via POST <key>?uploads. The presigned URL
    // includes `uploads=` (empty value); our SigV4 signs it as part of the
    // canonical query string.
    const presigned = await presignS3Url(this._credentials, {
      method: "POST",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: 60,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
      extraQuery: { uploads: "" },
    });
    const headers: Record<string, string> = {};
    if (opts.contentType) headers["Content-Type"] = opts.contentType;
    const { init, cleanup } = this._withTimeout({ method: "POST", headers });
    let res: Response;
    let xml: string;
    try {
      res = await globalThis.fetch(presigned.url, init);
      // Read the body inside the timeout scope — `cleanup()` clears the abort
      // timer, so a body read left until after `finally` would hang
      // unprotected if S3 stalls after the headers arrive.
      xml = await res.text();
    } finally {
      cleanup();
    }
    if (!res.ok) throw new S3ControlPlaneError("initiateMultipart", res.status, xml);
    const uploadId = extractTag(xml, "UploadId");
    if (!uploadId) throw new S3ControlPlaneError("initiateMultipart", res.status, xml, "the response has no UploadId");
    return { uploadId };
  }

  async presignPart(
    key: string,
    uploadId: string,
    partNumber: number,
    opts: S3RequestOptions,
  ): Promise<PresignedUpload> {
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      raiseError(`partNumber must be an integer between 1 and 10000, got ${partNumber}.`);
    }
    if (!uploadId) raiseError("uploadId is required.");
    const fullKey = this._resolveKey(key, opts.prefix);
    const result = await presignS3Url(this._credentials, {
      method: "PUT",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: opts.expiresInSeconds ?? this._defaultExpires,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
      extraQuery: { partNumber: String(partNumber), uploadId },
    });
    return { url: result.url, method: "PUT", headers: {}, expiresAt: result.expiresAt };
  }

  async completeMultipart(
    key: string,
    uploadId: string,
    parts: MultipartPart[],
    opts: S3RequestOptions,
  ): Promise<{ etag: string }> {
    if (!parts.length) raiseError("completeMultipart requires at least one part.");
    const fullKey = this._resolveKey(key, opts.prefix);
    // S3 documents 5xx answers to this call (and errors inside a 200) as
    // retriable. Without a retry one "SlowDown" throws away every uploaded
    // part, because the Core aborts the upload when this rejects. A transport
    // failure or timeout is NOT retried: S3 may have finished, and a second
    // request would then be answered with a misleading NoSuchUpload.
    return retryWithBackoff(
      () => this._completeOnce(fullKey, uploadId, parts, opts),
      {
        maxRetries: COMPLETE_RETRIES,
        isRetriable: (e) => e instanceof S3ControlPlaneError && e.transient,
      },
    );
  }

  private async _completeOnce(
    fullKey: string,
    uploadId: string,
    parts: MultipartPart[],
    opts: S3RequestOptions,
  ): Promise<{ etag: string }> {
    const conditional: Record<string, string> = this._preventOverwrite ? { "If-None-Match": "*" } : {};
    const presigned = await presignS3Url(this._credentials, {
      method: "POST",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: 300,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
      extraQuery: { uploadId },
      signedHeaders: conditional,
    });
    const body = buildCompleteXml(parts);
    const { init, cleanup } = this._withTimeout({
      method: "POST",
      headers: { "Content-Type": "application/xml", ...conditional },
      body,
    }, this._completeTimeoutMs);
    let res: Response;
    let xml: string;
    try {
      res = await globalThis.fetch(presigned.url, init);
      // Read the body inside the timeout scope — `cleanup()` clears the abort
      // timer, so a body read left until after `finally` would hang
      // unprotected if S3 stalls after the headers arrive.
      xml = await res.text();
    } finally {
      cleanup();
    }
    if (!res.ok) throw new S3ControlPlaneError("completeMultipart", res.status, xml);
    // S3 can return a 200 with an Error body when finalize fails after the
    // upload has been "accepted" — detect by looking for an <Error> tag.
    // Use `extractTag` so namespace-prefixed forms (`<x:Error>` from
    // S3-compatible servers that emit qualified names) match the same way
    // the body's `<Code>` / `<Message>` extraction does. The previous
    // `/<Error>/` literal-match silently skipped this branch on those
    // bodies, returning success and letting an in-band failure propagate as
    // a missing-ETag fault one line down — harder to diagnose than the
    // direct `S3 error: <code> <message>` surface.
    if (extractTag(xml, "Error") !== null) {
      throw new S3ControlPlaneError("completeMultipart", res.status, xml);
    }
    const rawEtag = extractTag(xml, "ETag");
    if (rawEtag === null || rawEtag === "") {
      // The 200-without-<Error> path is the "success" path per the S3 spec,
      // but an S3-compatible implementation or a misbehaving proxy can
      // return a malformed body that neither signals an error nor contains
      // an ETag. Treating that as success (etag: "") lets the upload pass
      // completion, silently breaks any integrity check downstream, and
      // corrupts the metadata the registerPostProcess hook hands to the
      // database. Fail loudly instead; the caller can retry or abort.
      throw new S3ControlPlaneError("completeMultipart", res.status, xml, "the response has no ETag");
    }
    const etag = rawEtag.replace(/^"|"$/g, "");
    return { etag };
  }

  async abortMultipart(key: string, uploadId: string, opts: S3RequestOptions): Promise<void> {
    if (!uploadId) raiseError("uploadId is required.");
    const fullKey = this._resolveKey(key, opts.prefix);
    const presigned = await presignS3Url(this._credentials, {
      method: "DELETE",
      region: this._region,
      bucket: opts.bucket,
      key: fullKey,
      expiresInSeconds: 60,
      endpoint: this._endpoint,
      forcePathStyle: this._forcePathStyle,
      extraQuery: { uploadId },
    });
    const { init, cleanup } = this._withTimeout({ method: "DELETE" });
    let res: Response;
    let errBody = "";
    try {
      res = await globalThis.fetch(presigned.url, init);
      // S3 returns 204 on success; 404 means it was already aborted/expired —
      // treat as success so callers can safely "abort to clean up" without
      // worrying about races with auto-expiration.
      // Read the error body inside the timeout scope: `cleanup()` clears the
      // abort timer, so a body read left until after `finally` would hang
      // unprotected if S3 stalls mid-body.
      if (!res.ok && res.status !== 404) errBody = await res.text().catch(() => "");
    } finally {
      cleanup();
    }
    if (!res.ok && res.status !== 404) {
      throw new S3ControlPlaneError("abortMultipart", res.status, errBody);
    }
  }
}
