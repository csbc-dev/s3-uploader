import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import {
  RemoteShellProxy,
  type ClientMessage,
  type ClientTransport,
  type ServerMessage,
  type ServerTransport,
} from "@wc-bindable/remote";
import { S3 } from "../src/components/S3";
import { S3Core } from "../src/core/S3Core";
import { setConfig } from "../src/config";
import type {
  IS3Provider, MultipartPart, PresignedDownload, PresignedUpload, S3RequestOptions,
} from "../src/types";

/**
 * Where one upload ends and the next begins: starting the next file from an
 * event of the previous one, cancelling a run the server holds up, a run that
 * outlives its element's place in the document, and a connection that dropped
 * in between. Driven through the real proxies, frames JSON-stringified like
 * WebSocket text frames (harness taken from s3RemoteErrorDispatch.test.ts).
 */

const MIB = 1024 * 1024;

function pairedTransports(): { client: ClientTransport; server: ServerTransport; sent: ServerMessage[] } {
  let clientHandler: ((m: ServerMessage) => void) | null = null;
  let serverHandler: ((m: ClientMessage) => void) | null = null;
  const sent: ServerMessage[] = [];
  return {
    sent,
    client: {
      send: (m) => {
        const frame = JSON.stringify(m);
        queueMicrotask(() => serverHandler?.(JSON.parse(frame) as ClientMessage));
      },
      onMessage: (h) => { clientHandler = h; },
    },
    server: {
      send: (m) => {
        sent.push(m);
        const frame = JSON.stringify(m);
        queueMicrotask(() => clientHandler?.(JSON.parse(frame) as ServerMessage));
      },
      onMessage: (h) => { serverHandler = h; },
    },
  };
}

class TestProvider implements IS3Provider {
  calls: string[] = [];
  expiresIn = 900_000;
  async presignUpload(key: string, _o: S3RequestOptions): Promise<PresignedUpload> {
    return { url: `https://s3/${key}`, method: "PUT", expiresAt: Date.now() + this.expiresIn };
  }
  async presignDownload(key: string, _o: S3RequestOptions): Promise<PresignedDownload> {
    return { url: `https://s3/get/${key}`, method: "GET", expiresAt: Date.now() + this.expiresIn };
  }
  async deleteObject(_k: string, _o: S3RequestOptions): Promise<void> {}
  async initiateMultipart(_k: string, _o: S3RequestOptions): Promise<{ uploadId: string }> {
    return { uploadId: "mp-1" };
  }
  async presignPart(_k: string, _u: string, partNumber: number, _o: S3RequestOptions): Promise<PresignedUpload> {
    this.calls.push(`sign:${partNumber}`);
    return { url: `https://s3/part/${partNumber}`, method: "PUT", expiresAt: Date.now() + this.expiresIn };
  }
  async completeMultipart(_k: string, _u: string, parts: MultipartPart[], _o: S3RequestOptions): Promise<{ etag: string }> {
    this.calls.push(`complete:${parts.length}`);
    return { etag: "merged" };
  }
  async abortMultipart(_k: string, _u: string, _o: S3RequestOptions): Promise<void> {
    this.calls.push("abort");
  }
}

type PutOutcome = { status: number; etag?: string };
/** `null` leaves the PUT unanswered until it is aborted. */
let answerPut: (url: string) => PutOutcome | Promise<PutOutcome> | null;
/** Every PUT that was sent, with its body, in order. */
let puts: Array<{ url: string; body: Blob }>;
const ok = (): PutOutcome => ({ status: 200, etag: '"tag"' });

class FakeXHR {
  upload = { addEventListener: (_n: string, _fn: (e: ProgressEvent) => void) => {} };
  status = 0;
  responseText = "";
  statusText = "";
  private _listeners: Record<string, Array<(e: Event) => void>> = {};
  private _url = "";
  private _etag: string | null = null;
  private _settled = false;
  open(_method: string, url: string): void { this._url = url; }
  setRequestHeader(): void {}
  addEventListener(name: string, fn: (e: Event) => void): void { (this._listeners[name] ??= []).push(fn); }
  getResponseHeader(): string | null { return this._etag; }
  send(body: Blob): void {
    puts.push({ url: this._url, body });
    const outcome = answerPut(this._url);
    if (outcome === null) return;
    void Promise.resolve(outcome).then((o) => {
      if (this._settled) return;
      this._settled = true;
      this.status = o.status;
      this._etag = o.etag ?? null;
      this._fire("load");
    });
  }
  abort(): void {
    if (this._settled) return;
    this._settled = true;
    this._fire("abort");
  }
  private _fire(name: string): void { for (const fn of this._listeners[name] ?? []) fn({} as Event); }
}

const tick = (ms = 0): Promise<void> => new Promise(r => setTimeout(r, ms));
const settled = async (p: Promise<unknown>, ms = 200): Promise<string> => Promise.race([
  p.then(v => `ok:${String(v)}`, (e: Error) => `error:${e.message.replace("[@csbc-dev/s3-uploader] ", "")}`),
  tick(ms).then(() => "pending"),
]);

let mounted: S3[] = [];

async function mount(provider = new TestProvider(), attrs: Record<string, string> = {}): Promise<{
  el: S3; core: S3Core; provider: TestProvider; errors: string[]; triggers: boolean[]; sent: ServerMessage[];
}> {
  const el = document.createElement("s3-uploader") as S3;
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  const errors: string[] = [];
  const triggers: boolean[] = [];
  el.addEventListener("s3-uploader:error", (e) => {
    const detail = (e as CustomEvent).detail as { message: string } | null;
    if (detail) errors.push(detail.message.replace("[@csbc-dev/s3-uploader] ", ""));
  });
  el.addEventListener("s3-uploader:trigger-changed", (e) => triggers.push((e as CustomEvent).detail));
  document.body.appendChild(el);
  mounted.push(el);
  const { core, sent } = connect(el, provider);
  await tick();
  return { el, core, provider, errors, triggers, sent };
}

function connect(el: S3, provider: TestProvider): { core: S3Core; sent: ServerMessage[] } {
  const { client, server, sent } = pairedTransports();
  const core = new S3Core(provider);
  core.bucket = "b";
  new RemoteShellProxy(core, server);
  el._connectRemote(client);
  return { core, sent };
}

const file = (name: string, content = name): File => new File([content], name);

let origXhr: typeof XMLHttpRequest;
beforeAll(() => {
  if (!customElements.get("s3-uploader")) customElements.define("s3-uploader", S3);
});
beforeEach(() => {
  origXhr = globalThis.XMLHttpRequest;
  (globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXHR;
  answerPut = ok;
  puts = [];
});
afterEach(() => {
  for (const el of mounted) el.remove();
  mounted = [];
  globalThis.XMLHttpRequest = origXhr;
});

describe("the next upload, started from an event of the previous one", () => {
  it("trigger = true inside a `completed` listener uploads every file of a queue", async () => {
    const { el, errors, triggers } = await mount();
    const queue = [file("1.txt"), file("2.txt"), file("3.txt")];
    const next = (): void => {
      const f = queue.shift();
      if (f) { el.file = f; el.trigger = true; }
    };
    el.addEventListener("s3-uploader:completed-changed", (e) => { if ((e as CustomEvent).detail) next(); });
    next();
    await tick(50);

    expect(puts.map(p => p.url)).toEqual(["https://s3/1.txt", "https://s3/2.txt", "https://s3/3.txt"]);
    expect(errors).toEqual([]);
    // `trigger` falls before it rises again, so a binding sees every edge.
    expect(triggers).toEqual([true, false, true, false, true, false]);
    expect(el.trigger).toBe(false);
  });

  it("upload() inside a `completed` listener returns the new upload's own promise", async () => {
    const { el } = await mount();
    let second: Promise<string | null> | undefined;
    el.addEventListener("s3-uploader:completed-changed", (e) => {
      if (!(e as CustomEvent).detail || second) return;
      el.file = file("second.txt");
      second = el.upload();
      // Asking twice for the same next upload does not start two.
      expect(el.upload()).toBeInstanceOf(Promise);
    });
    el.file = file("first.txt");

    expect(await el.upload()).toBe("https://s3/get/first.txt");
    expect(await second).toBe("https://s3/get/second.txt");
    expect(puts).toHaveLength(2);
  });

  it("trigger = true inside an `error` listener retries, for a browser-side and a server-side failure", async () => {
    const provider = new TestProvider();
    const { el, errors } = await mount(provider);
    let answers = 0;
    answerPut = () => (answers++ === 0 ? { status: 403 } : ok());
    const presign = provider.presignUpload.bind(provider);
    let presigns = 0;
    provider.presignUpload = async (k, o) => {
      if (++presigns === 2) throw new Error("throttled");
      return presign(k, o);
    };
    el.addEventListener("s3-uploader:error", (e) => { if ((e as CustomEvent).detail) el.trigger = true; });
    el.file = file("retry.txt");
    el.trigger = true;
    await tick(50);

    expect(errors).toEqual(["PUT failed (403).", "throttled"]);
    expect(el.completed).toBe(true);
    expect(el.error).toBeNull();
  });

  it("works with an in-process Core too", async () => {
    const el = document.createElement("s3-uploader") as S3;
    const core = new S3Core(new TestProvider(), el);
    core.bucket = "b";
    document.body.appendChild(el);
    mounted.push(el);
    el.attachLocalCore(core);
    let n = 0;
    el.addEventListener("s3-uploader:completed-changed", (e) => {
      if ((e as CustomEvent).detail && ++n === 1) { el.file = file("b.txt"); el.trigger = true; }
    });
    el.file = file("a.txt");
    el.trigger = true;
    await tick(50);
    expect(puts.map(p => p.url)).toEqual(["https://s3/a.txt", "https://s3/b.txt"]);
    expect(core.loading).toBe(false);
  });

  it("a repeated trigger while the upload runs is still ignored", async () => {
    const { el, triggers } = await mount();
    let release!: (o: PutOutcome) => void;
    answerPut = () => new Promise<PutOutcome>(r => { release = r; });
    el.file = file("a.txt");
    el.trigger = true;
    await tick();
    el.file = file("b.txt");
    el.trigger = true;
    release(ok());
    await tick(20);
    expect(puts.map(p => p.url)).toEqual(["https://s3/a.txt"]);
    expect(triggers).toEqual([true, false]);
  });

  it("abort() drops an upload that was queued but not started", async () => {
    const { el } = await mount();
    let second: Promise<string | null> | undefined;
    el.addEventListener("s3-uploader:completed-changed", (e) => {
      if (!(e as CustomEvent).detail) return;
      el.file = file("second.txt");
      second = el.upload();
      el.abort();
    });
    el.file = file("first.txt");
    // The first upload has succeeded by then, and says so.
    expect(await el.upload()).toBe("https://s3/get/first.txt");
    expect(await settled(second!)).toBe("error:upload aborted.");
    expect(puts).toHaveLength(1);
  });

  it("a local failure is cleared when the next upload starts, not when it succeeds", async () => {
    const { el } = await mount();
    answerPut = () => ({ status: 403 });
    el.file = file("a.txt");
    await settled(el.upload());
    expect(el.error).not.toBeNull();

    answerPut = () => null;
    const pending = el.upload();
    await tick();
    expect(el.uploading).toBe(true);
    expect(el.error).toBeNull();
    el.abort();
    await settled(pending);
  });
});

describe("abort()", () => {
  it("settles at once while the server is stuck, and the element can upload again", async () => {
    const { el, core, errors } = await mount();
    const dispose = core.registerPostProcess(() => new Promise<void>(() => {}));
    el.file = file("a.txt");
    const pending = el.upload();
    await tick(10);
    expect(el.progress.phase).toBe("completing");

    el.abort();
    expect(await settled(pending)).toBe("error:upload aborted.");
    expect(errors).toEqual(["upload aborted."]);

    dispose();
    el.file = file("b.txt");
    expect(await settled(el.upload())).toBe("ok:https://s3/get/b.txt");
    expect(errors).toEqual(["upload aborted."]);
  });

  it("rejects when hooks are running, and lets them finish on the server", async () => {
    const { el, core, errors } = await mount();
    const ran: string[] = [];
    core.registerPostProcess(async () => { ran.push("scan"); await tick(20); });
    core.registerPostProcess(() => { ran.push("insert"); });
    el.file = file("a.txt");
    const pending = el.upload();
    await tick(10);
    el.abort();
    expect(await settled(pending)).toBe("error:upload aborted.");
    await tick(40);
    expect(ran).toEqual(["scan", "insert"]);
    expect(el.completed).toBe(false);
    expect(errors).toEqual(["upload aborted."]);
  });

  it("does not sit out a retry backoff", async () => {
    const { el } = await mount();
    answerPut = () => ({ status: 503 });
    el.file = file("a.txt");
    const pending = el.upload();
    await tick(10);
    const t = Date.now();
    el.abort();
    expect(await settled(pending)).toBe("error:upload aborted.");
    expect(Date.now() - t).toBeLessThan(100);
    await tick(300);
    expect(puts).toHaveLength(1);
  });

  it("starts no PUT for a part whose signature arrives afterwards", async () => {
    const provider = new TestProvider();
    provider.expiresIn = 30_000; // below the refresh margin: every part is re-signed
    const { el } = await mount(provider, { "multipart-threshold": "1" });
    const presign = provider.presignPart.bind(provider);
    let slow = false;
    provider.presignPart = async (...args) => { if (slow) await tick(20); return presign(...args); };
    el.addEventListener("s3-uploader:uploading-changed", (e) => { if ((e as CustomEvent).detail) slow = true; });
    el.file = file("a.bin");
    const pending = el.upload();
    await tick(10);
    el.abort();
    expect(await settled(pending)).toBe("error:upload aborted.");
    await tick(60);
    expect(puts).toHaveLength(0);
  });
});

describe("what a previous upload still has to say", () => {
  it("a late `completed` of an aborted upload does not end the next one", async () => {
    const { el } = await mount();
    el.file = file("a.txt");
    const first = el.upload();
    await tick();
    el.abort();
    await settled(first);
    answerPut = () => null;
    el.file = file("b.txt");
    const second = el.upload();
    // The Core finished the first upload just before the abort reached it.
    el.dispatchEvent(new CustomEvent("s3-uploader:completed-changed", { detail: true }));
    await tick();
    el.abort();
    expect(await settled(second)).toBe("error:upload aborted.");
  });

  it("an event from a nested <s3-uploader> is not its own", async () => {
    const { el } = await mount();
    const inner = document.createElement("s3-uploader");
    el.appendChild(inner);
    answerPut = () => null;
    el.file = file("a.txt");
    const pending = el.upload();
    await tick();
    inner.dispatchEvent(new CustomEvent("s3-uploader:completed-changed", { detail: true, bubbles: true }));
    const again = el.upload(); // re-entry, not the next upload
    el.abort();
    expect(await settled(pending)).toBe("error:upload aborted.");
    expect(await settled(again)).toBe("error:upload aborted.");
    expect(puts).toHaveLength(1);
  });

  it("an error the server publishes on its own account does not end the upload", async () => {
    const provider = new TestProvider();
    provider.deleteObject = async () => { throw new Error("cleanup failed"); };
    const { el, core } = await mount(provider);
    const presign = provider.presignUpload.bind(provider);
    provider.presignUpload = async (k, o) => { await tick(20); return presign(k, o); };
    answerPut = () => null;
    el.file = file("a.txt");
    const pending = el.upload();
    await tick(5);
    await core.deleteObject("other").catch(() => {});
    await tick(40);
    expect(puts).toHaveLength(1);
    el.abort();
    expect(await settled(pending)).toBe("error:upload aborted.");
  });
});

describe("an element that leaves the document mid-upload", () => {
  it("does not resume the old upload when it is inserted again", async () => {
    const { el, provider, errors } = await mount();
    answerPut = () => null;
    el.file = file("doc.txt", "VERSION-1");
    const first = el.upload();
    await tick();
    expect(puts).toHaveLength(1);

    // Moved: removed and re-inserted in one go, then a new version right away.
    const elsewhere = document.createElement("div");
    document.body.appendChild(elsewhere);
    elsewhere.appendChild(el);
    connect(el, provider);
    answerPut = ok;
    el.file = file("doc.txt", "VERSION-2");
    expect(await settled(el.upload())).toBe("ok:https://s3/get/doc.txt");
    expect(await settled(first)).toBe("error:upload aborted.");

    await tick(400); // longer than the first backoff step
    expect(await Promise.all(puts.map(p => p.body.text()))).toEqual(["VERSION-1", "VERSION-2"]);
    expect(errors).toEqual(["upload aborted."]);
    expect(el.completed).toBe(true);
  });
});

describe("multipart", () => {
  /** A File that claims `size` bytes; the PUT bodies do not matter here. */
  function hugeFile(size: number): File {
    const f = file("huge.bin");
    Object.defineProperty(f, "size", { value: size });
    return f;
  }

  it("keeps the opening reply below the 1 MiB frame limit and signs later parts on demand", async () => {
    const provider = new TestProvider();
    // Long URLs, as with a session token and a long key.
    provider.presignPart = async (_k, _u, n) => {
      provider.calls.push(`sign:${n}`);
      return { url: `https://s3/part/${n}?${"x".repeat(5000)}`, method: "PUT", expiresAt: Date.now() + 900_000 };
    };
    const { el, sent } = await mount(provider);
    el.file = hugeFile(250 * 8 * MIB); // 250 parts
    expect(await settled(el.upload(), 3000)).toBe("ok:https://s3/get/huge.bin");

    expect(Math.max(...sent.map(m => JSON.stringify(m).length))).toBeLessThan(MIB);
    expect(puts).toHaveLength(250);
    expect(new Set(provider.calls.filter(c => c.startsWith("sign:"))).size).toBe(250);
    expect(provider.calls.at(-1)).toBe("complete:250");
  });

  it("reports a part that fails for good without waiting for the others", async () => {
    const { el, provider, errors } = await mount(undefined, { "multipart-threshold": "1" });
    answerPut = (url) => (url.endsWith("/1") ? { status: 403 } : null); // part 2 never answers
    el.file = hugeFile(20 * MIB);
    expect(await settled(el.upload())).toBe("error:PUT failed (403).");
    expect(errors).toEqual(["PUT failed (403)."]);
    await tick(10);
    expect(provider.calls).toContain("abort");
  });

  it("still uploads everything when an older Core sends all parts and no partCount", async () => {
    const { el, core, provider } = await mount(undefined, { "multipart-threshold": "1" });
    const request = core.requestMultipartUpload.bind(core);
    core.requestMultipartUpload = async (...args) => {
      const { partCount: _omitted, ...init } = await request(...args);
      return init as Awaited<ReturnType<typeof request>>;
    };
    el.file = hugeFile(20 * MIB);
    expect(await settled(el.upload())).toBe("ok:https://s3/get/huge.bin");
    expect(provider.calls.at(-1)).toBe("complete:3");
  });
});

describe("put-stall-timeout", () => {
  it("gives up a silent PUT and retries it", async () => {
    const { el } = await mount(undefined, { "put-stall-timeout": "30" });
    let n = 0;
    answerPut = () => (n++ === 0 ? null : ok());
    el.file = file("a.txt");
    expect(await settled(el.upload(), 1000)).toBe("ok:https://s3/get/a.txt");
    expect(puts).toHaveLength(2);
  });

  it("names the stall when retries are used up", async () => {
    const { el } = await mount(undefined, { "put-stall-timeout": "30", "put-retries": "0" });
    answerPut = () => null;
    el.file = file("a.txt");
    expect(await settled(el.upload(), 1000)).toBe("error:no progress for 30 ms during PUT.");
  });

  it("is off by default and ignores values that are not a positive number", () => {
    const el = document.createElement("s3-uploader") as S3;
    expect(el.putStallTimeout).toBe(0);
    for (const bad of ["0", "-1", "abc", "30s", "Infinity"]) {
      el.setAttribute("put-stall-timeout", bad);
      expect(el.putStallTimeout).toBe(0);
    }
    el.putStallTimeout = 2 ** 40;
    expect(el.putStallTimeout).toBe(2 ** 31 - 1);
  });
});

describe("a dropped connection", () => {
  class BridgedWebSocket extends EventTarget {
    static instances: BridgedWebSocket[] = [];
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    readyState = 0;
    private _toServer: ((m: ClientMessage) => void) | null = null;
    constructor(readonly url: string) { super(); BridgedWebSocket.instances.push(this); }
    readonly server: ServerTransport = {
      send: (m) => {
        const data = JSON.stringify(m);
        queueMicrotask(() => { if (this.readyState === 1) this.dispatchEvent(Object.assign(new Event("message"), { data })); });
      },
      onMessage: (h) => { this._toServer = h; },
    };
    send(data: string): void { queueMicrotask(() => this._toServer?.(JSON.parse(data) as ClientMessage)); }
    open(): void { this.readyState = 1; this.dispatchEvent(new Event("open")); }
    drop(): void { this.readyState = 3; this.dispatchEvent(new Event("close")); }
    close(): void { this.readyState = 3; }
  }

  const origWs = globalThis.WebSocket;
  beforeEach(() => {
    BridgedWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = BridgedWebSocket;
    setConfig({ remote: { enableRemote: true, remoteSettingType: "config", remoteCoreUrl: "ws://test.invalid/s3" } });
  });
  afterEach(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
    setConfig({ remote: { enableRemote: false, remoteSettingType: "config", remoteCoreUrl: "" } });
  });

  it("is re-opened by the next upload()", async () => {
    const el = document.createElement("s3-uploader") as S3;
    el.setAttribute("content-type", "text/plain");
    document.body.appendChild(el);
    mounted.push(el);
    const serve = (ws: BridgedWebSocket): S3Core => {
      const core = new S3Core(new TestProvider());
      core.bucket = "b";
      new RemoteShellProxy(core, ws.server);
      ws.open();
      return core;
    };
    serve(BridgedWebSocket.instances[0]);
    await tick();
    BridgedWebSocket.instances[0].drop(); // idle: nothing in flight
    expect(el.error).not.toBeNull();
    expect(BridgedWebSocket.instances).toHaveLength(1); // no timer, no reconnect of its own

    el.file = file("a.txt");
    const pending = el.upload();
    expect(BridgedWebSocket.instances).toHaveLength(2);
    const core = serve(BridgedWebSocket.instances[1]);
    expect(await settled(pending)).toBe("ok:https://s3/get/a.txt");
    expect(el.error).toBeNull();
    // The new Core got the element's inputs, like the first one.
    expect(core.contentType).toBe("text/plain");
  });

  it("reports a configuration error from the attempt to reconnect", async () => {
    const el = document.createElement("s3-uploader") as S3;
    document.body.appendChild(el);
    mounted.push(el);
    BridgedWebSocket.instances[0].drop();
    setConfig({ remote: { remoteCoreUrl: "" } });
    const errors = vi.fn();
    el.addEventListener("s3-uploader:error", (e) => { if ((e as CustomEvent).detail) errors(); });
    el.file = file("a.txt");
    expect(await settled(el.upload())).toMatch(/remoteCoreUrl is empty/);
    expect(errors).toHaveBeenCalledTimes(1);
  });
});
