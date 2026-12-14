import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import {
  RemoteShellProxy,
  createRemoteCoreProxy,
  type ClientMessage,
  type ClientTransport,
  type ServerMessage,
  type ServerTransport,
} from "@wc-bindable/remote";
import { S3 } from "../src/components/S3";
import { S3Core, S3_FULL_CLIENT_DECLARATION } from "../src/core/S3Core";
import type { IS3Provider, S3RequestOptions } from "../src/types";

/**
 * What a browser may reach through the connection. `bucket` / `prefix` confine
 * a client to its own files, and `requestDownload` / `deleteObject` act on any
 * key the caller names — so a Core opens none of them unless the server says so.
 */

function pairedTransports(): { client: ClientTransport; server: ServerTransport } {
  let clientHandler: ((m: ServerMessage) => void) | null = null;
  let serverHandler: ((m: ClientMessage) => void) | null = null;
  return {
    client: {
      send: (m) => { const f = JSON.stringify(m); queueMicrotask(() => serverHandler?.(JSON.parse(f) as ClientMessage)); },
      onMessage: (h) => { clientHandler = h; },
    },
    server: {
      send: (m) => { const f = JSON.stringify(m); queueMicrotask(() => clientHandler?.(JSON.parse(f) as ServerMessage)); },
      onMessage: (h) => { serverHandler = h; },
    },
  };
}

class RecordingProvider implements IS3Provider {
  calls: Array<{ op: string; key: string; bucket: string; prefix?: string }> = [];
  private _record(op: string, key: string, o: S3RequestOptions): void {
    this.calls.push({ op, key, bucket: o.bucket, prefix: o.prefix });
  }
  async presignUpload(k: string, o: S3RequestOptions) { this._record("put", k, o); return { url: "u", method: "PUT" as const, expiresAt: 1 }; }
  async presignDownload(k: string, o: S3RequestOptions) { this._record("get", k, o); return { url: "d", method: "GET" as const, expiresAt: 1 }; }
  async deleteObject(k: string, o: S3RequestOptions) { this._record("delete", k, o); }
  async initiateMultipart() { return { uploadId: "mp" }; }
  async presignPart() { return { url: "p", method: "PUT" as const, expiresAt: 1 }; }
  async completeMultipart() { return { etag: "e" }; }
  async abortMultipart() {}
}

/** The README's server wiring: the server seeds bucket and prefix. */
function serve(Core: typeof S3Core = S3Core) {
  const provider = new RecordingProvider();
  const core = new Core(provider);
  core.bucket = "my-uploads";
  core.prefix = "user/123/";
  const { client, server } = pairedTransports();
  const warn = vi.fn();
  new RemoteShellProxy(core, server, { logger: { warn, error: warn } });
  return { provider, core, client };
}

const tick = (): Promise<void> => new Promise(r => setTimeout(r, 5));

beforeAll(() => {
  if (!customElements.get("s3-uploader")) customElements.define("s3-uploader", S3);
});
afterEach(() => { document.body.innerHTML = ""; vi.restoreAllMocks(); });

describe("S3Core — what a connection can reach by default", () => {
  // A hostile client is not limited to what our own proxy would send.
  const hostile = (client: ClientTransport) => createRemoteCoreProxy(S3_FULL_CLIENT_DECLARATION, client);

  it("refuses bucket and prefix from the client and keeps the server's", async () => {
    const { provider, core, client } = serve();
    const proxy = hostile(client);
    await expect(proxy.setWithAck("prefix", "user/456/")).rejects.toMatchObject({ code: "WC_BINDABLE_UNDECLARED_INPUT" });
    await expect(proxy.setWithAck("bucket", "other-bucket")).rejects.toMatchObject({ code: "WC_BINDABLE_UNDECLARED_INPUT" });
    await proxy.invoke("requestUpload", "a.txt", 1);
    expect(core.prefix).toBe("user/123/");
    expect(provider.calls).toEqual([{ op: "put", key: "a.txt", bucket: "my-uploads", prefix: "user/123/" }]);
  });

  it("refuses requestDownload and deleteObject from the client", async () => {
    const { provider, client } = serve();
    const proxy = hostile(client);
    await expect(proxy.invoke("requestDownload", "secret.txt")).rejects.toMatchObject({ code: "WC_BINDABLE_UNDECLARED_COMMAND" });
    await expect(proxy.invoke("deleteObject", "secret.txt")).rejects.toMatchObject({ code: "WC_BINDABLE_UNDECLARED_COMMAND" });
    expect(provider.calls).toEqual([]);
  });

  it("leaves both commands available to server code", async () => {
    const { core, provider } = serve();
    await core.requestDownload("a.txt");
    await core.deleteObject("a.txt");
    expect(provider.calls.map(c => c.op)).toEqual(["get", "delete"]);
  });
});

describe("S3Core.withClientAccess", () => {
  it("opens exactly what is listed", async () => {
    const { core, client, provider } = serve(S3Core.withClientAccess({ inputs: ["prefix"], commands: ["requestDownload"] }));
    const proxy = createRemoteCoreProxy(S3_FULL_CLIENT_DECLARATION, client);
    await proxy.setWithAck("prefix", "shared/");
    expect(core.prefix).toBe("shared/");
    await proxy.invoke("requestDownload", "a.txt");
    expect(provider.calls).toEqual([{ op: "get", key: "a.txt", bucket: "my-uploads", prefix: "shared/" }]);
    await expect(proxy.setWithAck("bucket", "x")).rejects.toMatchObject({ code: "WC_BINDABLE_UNDECLARED_INPUT" });
    await expect(proxy.invoke("deleteObject", "a.txt")).rejects.toMatchObject({ code: "WC_BINDABLE_UNDECLARED_COMMAND" });
  });

  it("does not change S3Core itself, and returns a real subclass", () => {
    const before = JSON.stringify(S3Core.wcBindable);
    const Open = S3Core.withClientAccess({ inputs: ["bucket", "bucket"] });
    expect(JSON.stringify(S3Core.wcBindable)).toBe(before);
    expect(new Open(new RecordingProvider())).toBeInstanceOf(S3Core);
    expect(Open.wcBindable.inputs?.map(i => i.name)).toEqual(["contentType", "bucket"]);
  });

  it("rejects names it does not know", () => {
    expect(() => S3Core.withClientAccess({ inputs: ["key" as never] })).toThrow(/unknown input "key"/);
    expect(() => S3Core.withClientAccess({ commands: ["abort" as never] })).toThrow(/unknown command "abort"/);
  });
});

describe("<s3-uploader> against a server that keeps bucket / prefix to itself", () => {
  function mount(attrs: Record<string, string>, Core?: typeof S3Core) {
    const served = serve(Core);
    const el = document.createElement("s3-uploader") as S3;
    for (const [n, v] of Object.entries(attrs)) el.setAttribute(n, v);
    const errors: Array<Error & { code?: string }> = [];
    el.addEventListener("s3-uploader:error", (e) => { if ((e as CustomEvent).detail) errors.push((e as CustomEvent).detail); });
    document.body.appendChild(el);
    el._connectRemote(served.client);
    return { ...served, el, errors };
  }

  it("says so when the element carries a prefix attribute", async () => {
    const { core, errors } = mount({ prefix: "user/456/" });
    await tick();
    expect(core.prefix).toBe("user/123/");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/does not let the browser set "prefix"/);
    expect(errors[0].code).toBe("WC_BINDABLE_UNDECLARED_INPUT");
  });

  it("keeps the server's prefix when the attribute is set and removed again", async () => {
    const { core, el } = mount({});
    el.setAttribute("prefix", "x/");
    el.removeAttribute("prefix");
    await tick();
    expect(core.prefix).toBe("user/123/");
  });

  it("passes the attribute on to a server that opened it", async () => {
    const { core, errors } = mount({ prefix: "album/" }, S3Core.withClientAccess({ inputs: ["prefix"] }));
    await tick();
    expect(core.prefix).toBe("album/");
    expect(errors).toEqual([]);
  });

  it.each([
    ["the default Core", undefined],
    ["a Core that opened everything", S3Core.withClientAccess({ inputs: ["bucket", "prefix"], commands: ["requestDownload", "deleteObject"] })],
  ])("logs no fingerprint mismatch against %s", async (_name, Core) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mount({}, Core);
    await tick();
    expect(warn).not.toHaveBeenCalled();
  });

  it("still logs a real declaration mismatch", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    class Other extends S3Core {
      static override wcBindable = { ...S3Core.wcBindable, commands: [{ name: "somethingElse" }] };
    }
    mount({}, Other);
    await tick();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/fingerprint mismatch.*somethingElse/s));
  });
});
