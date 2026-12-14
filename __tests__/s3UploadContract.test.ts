import { createHash, createHmac } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { AwsS3Provider, type AwsS3ProviderOptions } from "../src/providers/AwsS3Provider";
import { presignS3Url } from "../src/signing/sigv4";
import { S3Core } from "../src/core/S3Core";
import type { IS3Provider, PostProcessContext, S3ObjectHead, S3RequestOptions } from "../src/types";

/**
 * The promises between the server and the browser / S3: what a presigned URL
 * allows, what the Core accepts as "complete", and what post-process hooks are
 * told.
 */

const CREDS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };
const MIB = 1024 * 1024;

/**
 * S3's side of SigV4, written from the specification rather than shared with
 * the signer: rebuild the canonical request from the request as received and
 * compare signatures.
 */
function accepts(method: string, rawUrl: string, sent: Record<string, string> = {}): boolean {
  const [, host, path, query] = /^https?:\/\/([^/]+)([^?]*)\?(.*)$/.exec(rawUrl)!;
  const params = query.split("&");
  const get = (name: string): string => decodeURIComponent(params.find(p => p.startsWith(`${name}=`))!.slice(name.length + 1));
  const received: Record<string, string> = { host };
  for (const [k, v] of Object.entries(sent)) received[k.toLowerCase()] = v;
  const names = get("X-Amz-SignedHeaders").split(";");
  if (names.some(n => received[n] === undefined)) return false;
  const canonical = [
    method, path, params.filter(p => !p.startsWith("X-Amz-Signature=")).sort().join("&"),
    names.map(n => `${n}:${received[n].trim().replace(/ +/g, " ")}\n`).join(""), names.join(";"), "UNSIGNED-PAYLOAD",
  ].join("\n");
  const scope = get("X-Amz-Credential").split("/").slice(1);
  const toSign = ["AWS4-HMAC-SHA256", get("X-Amz-Date"), scope.join("/"), createHash("sha256").update(canonical).digest("hex")].join("\n");
  const hmac = (k: string | Buffer, d: string): Buffer => createHmac("sha256", k).update(d).digest();
  const key = scope.reduce<string | Buffer>((k, part) => hmac(k, part), `AWS4${CREDS.secretAccessKey}`);
  return hmac(key, toSign).toString("hex") === get("X-Amz-Signature");
}

const provider = (o: AwsS3ProviderOptions = {}): AwsS3Provider =>
  new AwsS3Provider({ region: "us-east-1", credentials: CREDS, ...o });
const opts = (o: Partial<S3RequestOptions> = {}): S3RequestOptions => ({ bucket: "b", ...o });

describe("presigned URLs", () => {
  it("bind the declared Content-Type: another type is not accepted", async () => {
    const { url, headers } = await provider().presignUpload("a.png", opts({ contentType: "image/png" }));
    expect(headers).toEqual({ "Content-Type": "image/png" });
    expect(accepts("PUT", url, headers)).toBe(true);
    expect(accepts("PUT", url, { "Content-Type": "text/html" })).toBe(false);
    expect(accepts("PUT", url)).toBe(false);
  });

  it("need no Content-Type when none was declared", async () => {
    const { url } = await provider().presignUpload("a", opts());
    expect(accepts("PUT", url)).toBe(true);
  });

  it("can force a download whatever the stored type", async () => {
    const p = provider({ downloadContentDisposition: "attachment" });
    const { url } = await p.presignDownload("a.html", opts());
    expect(new URL(url).searchParams.get("response-content-disposition")).toBe("attachment");
    expect(accepts("GET", url)).toBe(true);
    const named = await p.presignDownload("a.html", opts({ responseContentDisposition: 'attachment; filename="x y.txt"' }));
    expect(new URL(named.url).searchParams.get("response-content-disposition")).toBe('attachment; filename="x y.txt"');
    expect(accepts("GET", named.url)).toBe(true);
    expect((await provider().presignDownload("a", opts())).url).not.toContain("response-content-disposition");
  });

  it("preventOverwrite makes If-None-Match part of the signature", async () => {
    const { url, headers } = await provider({ preventOverwrite: true }).presignUpload("a", opts());
    expect(headers).toEqual({ "If-None-Match": "*" });
    expect(accepts("PUT", url, headers)).toBe(true);
    expect(accepts("PUT", url)).toBe(false);
  });

  it("collapse header whitespace the way S3 does, and refuse to sign host twice", async () => {
    const base = { method: "PUT", region: "r", bucket: "b", key: "k", expiresInSeconds: 60 } as const;
    const { url } = await presignS3Url(CREDS, { ...base, signedHeaders: { "Content-Type": " text/plain;   charset=utf-8 " } });
    expect(accepts("PUT", url, { "Content-Type": "text/plain;   charset=utf-8" })).toBe(true);
    await expect(presignS3Url(CREDS, { ...base, signedHeaders: { Host: "x" } })).rejects.toThrow(/signedHeaders/);
  });

  it.each(["localhost:8080/admin?", "evil.example/x", "a#b", "a@b", "a:80", "..", "a b", "a%2Fb", ""])(
    "refuse %j as a bucket, which would move the request elsewhere", async (bucket) => {
      for (const o of [{}, { endpoint: "http://store.example" }, { endpoint: "http://store.example", forcePathStyle: false }]) {
        await expect(provider(o).presignUpload("k", opts({ bucket }))).rejects.toThrow(/bucket/);
      }
    });

  it("still accept legacy bucket names", async () => {
    const { url } = await provider({ forcePathStyle: true }).presignUpload("k", opts({ bucket: "My_Old.Bucket-1" }));
    expect(url).toContain("/My_Old.Bucket-1/k?");
  });

  it.each(["../up.txt", "a/../b", "a/./b", "a/.."])("refuse the key %j, which no URL can carry", async (key) => {
    await expect(provider().presignUpload(key, opts({ prefix: "user/1" }))).rejects.toThrow(/path segment/);
  });

  it("accept dots that are not a whole segment", async () => {
    await expect(provider().presignUpload("a..b/.hidden/c...", opts())).resolves.toBeTruthy();
  });
});

describe("AwsS3Provider control plane", () => {
  const origFetch = globalThis.fetch;
  let requests: Array<{ url: string; init: RequestInit }>;
  let answers: Array<() => Response | Promise<Response>>;
  beforeEach(() => {
    requests = [];
    answers = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return answers.length > 1 ? answers.shift()!() : answers[0]();
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = origFetch; });
  const merged = (): Response => new Response("<R><ETag>\"m-1\"</ETag></R>");
  const fail = (status: number, code: string): (() => Response) => () => new Response(`<Error><Code>${code}</Code><Message>msg</Message><HostId>internal</HostId></Error>`, { status });
  const complete = (p = provider()): Promise<{ etag: string }> => p.completeMultipart("k", "u", [{ partNumber: 1, etag: "e" }], opts());

  it("retries a completion S3 was too busy for, also when the error comes inside a 200", async () => {
    answers = [fail(503, "SlowDown"), fail(200, "InternalError"), merged];
    await expect(complete()).resolves.toEqual({ etag: "m-1" });
    expect(requests).toHaveLength(3);
  });

  it("does not retry a completion S3 refused, nor one whose answer was lost", async () => {
    answers = [fail(400, "InvalidPart")];
    await expect(complete()).rejects.toThrow("completeMultipart failed (400): InvalidPart msg");
    answers = [() => { throw new TypeError("fetch failed"); }];
    await expect(complete()).rejects.toThrow("fetch failed");
    expect(requests).toHaveLength(2);
  });

  it("gives the completion its own, longer timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    answers = [merged];
    await complete();
    await complete(provider({ completeMultipartTimeoutMs: 0 }));
    answers = [() => new Response("<R><UploadId>u</UploadId></R>")];
    await provider().initiateMultipart("k", opts());
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([600_000, 30_000]);
    timeout.mockRestore();
  });

  it("caps an oversized timeout instead of letting it fire at once, and refuses nonsense", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    answers = [merged];
    await complete(provider({ completeMultipartTimeoutMs: 2 ** 40 }));
    expect(timeout).toHaveBeenCalledWith(2 ** 31 - 1);
    timeout.mockRestore();
    expect(() => provider({ controlPlaneTimeoutMs: NaN })).toThrow(/controlPlaneTimeoutMs/);
    expect(() => provider({ completeMultipartTimeoutMs: -1 })).toThrow(/completeMultipartTimeoutMs/);
  });

  it("keeps S3's response body out of the message the browser gets, and on the error for the server", async () => {
    answers = [fail(403, "AccessDenied")];
    const core = new S3Core(provider());
    core.bucket = "b";
    await expect(core.requestMultipartUpload("k", 10 * MIB)).rejects.toThrow();
    expect(core.error?.message).toBe("[@csbc-dev/s3-uploader] initiateMultipart failed (403): AccessDenied msg");
    expect((core.originalError as Error & { responseBody: string }).responseBody).toContain("<HostId>internal");
  });

  it("headObject reads size, etag and type, and names a missing object", async () => {
    answers = [() => new Response(null, { headers: { "Content-Length": "12", ETag: '"abc"', "Content-Type": "text/plain" } })];
    await expect(provider().headObject("k", opts({ prefix: "p" }))).resolves.toEqual({ size: 12, etag: "abc", contentType: "text/plain" });
    expect(requests[0].init.method).toBe("HEAD");
    expect(accepts("HEAD", requests[0].url)).toBe(true);
    answers = [() => new Response(null, { status: 404 })];
    await expect(provider().headObject("k", opts())).rejects.toThrow(/does not exist/);
  });

  it("preventOverwrite covers the completion too", async () => {
    answers = [merged];
    await complete(provider({ preventOverwrite: true }));
    expect((requests[0].init.headers as Record<string, string>)["If-None-Match"]).toBe("*");
    expect(accepts("POST", requests[0].url, { "If-None-Match": "*" })).toBe(true);
  });
});

describe("S3Core upload session", () => {
  let aborts: string[];
  let seen: S3RequestOptions[];
  let head: S3ObjectHead | Error;
  let p: IS3Provider;
  beforeEach(() => {
    aborts = [];
    seen = [];
    head = { size: 10, etag: "real", contentType: "text/real" };
    p = {
      presignUpload: async (_k, o) => { seen.push(o); return { url: "u", method: "PUT", expiresAt: 1 }; },
      presignDownload: async () => ({ url: "d", method: "GET", expiresAt: 1 }),
      deleteObject: async () => {},
      initiateMultipart: async (_k, o) => { seen.push(o); return { uploadId: "mp" }; },
      presignPart: async (_k, _u, n) => ({ url: `p${n}`, method: "PUT", expiresAt: 1 }),
      completeMultipart: async () => ({ etag: "merged" }),
      abortMultipart: async (_k, u) => { aborts.push(u); },
      headObject: async () => { if (head instanceof Error) throw head; return head; },
    };
  });
  const make = (o = {}): S3Core => {
    const core = new S3Core(p, undefined, o);
    core.bucket = "b";
    core.prefix = "user/123/";
    return core;
  };
  const hook = (core: S3Core): PostProcessContext[] => {
    const got: PostProcessContext[] = [];
    core.registerPostProcess((ctx) => { got.push(ctx); });
    return got;
  };
  const etags = (n: number) => Array.from({ length: n }, (_, i) => ({ partNumber: i + 1, etag: "e" }));

  it("tells hooks and bindings where the object is stored, next to the key to use with the Core", async () => {
    const core = make();
    const got = hook(core);
    const events: string[] = [];
    core.addEventListener("s3-uploader:objectKey-changed", (e) => events.push((e as CustomEvent).detail));
    await core.requestUpload("/a.txt", 10);
    await core.complete("/a.txt", "e");
    expect(got[0]).toMatchObject({ bucket: "b", key: "/a.txt", objectKey: "user/123/a.txt" });
    expect(core.objectKey).toBe("user/123/a.txt");
    expect(events).toEqual(["user/123/a.txt"]);
    expect(S3Core.wcBindable.properties).toContainEqual({ name: "objectKey", event: "s3-uploader:objectKey-changed" });
  });

  it("lets a provider with its own key mapping name the object", async () => {
    p.resolveKey = (key) => `mapped-${key}`;
    const core = make();
    await core.requestUpload("a", 1);
    expect(core.objectKey).toBe("mapped-a");
  });

  it("shows the provider the declared size, for a wrapper that caps it", async () => {
    const core = make();
    await core.requestUpload("a", 10);
    await core.requestMultipartUpload("b", 20 * MIB);
    expect(seen.map(o => o.size)).toEqual([10, 20 * MIB]);
  });

  it("signs at most 100 parts up front and any other on request", async () => {
    const core = make();
    const init = await core.requestMultipartUpload("big", 1000 * 8 * MIB);
    expect(init.partCount).toBe(1000);
    expect(init.parts).toHaveLength(100);
    await expect(core.signMultipartPart("big", "mp", 1000)).resolves.toMatchObject({ url: "p1000" });
    for (const bad of [0, 1001, 1.5, NaN]) {
      await expect(core.signMultipartPart("big", "mp", bad)).rejects.toThrow(/partNumber/);
    }
  });

  it("refuses a completion that leaves parts out, and keeps the upload going", async () => {
    const core = make();
    const got = hook(core);
    await core.requestMultipartUpload("k", 20 * MIB);
    await expect(core.completeMultipart("k", "mp", etags(2))).rejects.toThrow(/expected 3 parts, got 2/);
    expect(got).toEqual([]);
    await expect(core.completeMultipart("k", "mp", etags(3))).resolves.toBe("d");
  });

  it("rejects a part size that is not a positive number before touching S3", async () => {
    const core = make();
    for (const bad of [NaN, 0, -1]) {
      await expect(core.requestMultipartUpload("k", 20 * MIB, undefined, bad)).rejects.toThrow(/partSize/);
    }
    expect(seen).toEqual([]);
  });

  it("runs the hooks once when the completion is sent twice", async () => {
    const core = make();
    let runs = 0;
    core.registerPostProcess(async () => { runs++; await new Promise(r => setTimeout(r, 5)); });
    await core.requestUpload("k", 1);
    const first = core.complete("k", "e");
    await expect(core.complete("k", "e")).rejects.toThrow(/already running/);
    await expect(first).resolves.toBe("d");

    await core.requestMultipartUpload("k", 20 * MIB);
    const merge = core.completeMultipart("k", "mp", etags(3));
    await expect(core.completeMultipart("k", "mp", etags(3))).rejects.toThrow(/already running/);
    await expect(merge).resolves.toBe("d");
    expect(runs).toBe(2);
  });

  it("does not abort a multipart S3 has already merged", async () => {
    const core = make();
    const ran: string[] = [];
    core.registerPostProcess(() => { ran.push("first"); core.abort(); });
    core.registerPostProcess(() => { ran.push("second"); });
    await core.requestMultipartUpload("k", 20 * MIB);
    await expect(core.completeMultipart("k", "mp", etags(3))).rejects.toThrow(/superseded/);
    expect(aborts).toEqual([]);
    // The object is stored, so the bookkeeping is finished.
    expect(ran).toEqual(["first", "second"]);
  });

  it("an overtaken completion does not write its etag over the newer upload", async () => {
    let release!: () => void;
    p.completeMultipart = () => new Promise(r => { release = () => r({ etag: "OLD" }); });
    const core = make();
    await core.requestMultipartUpload("k1", 20 * MIB);
    const old = core.completeMultipart("k1", "mp", etags(3)).catch((e: Error) => e.message);
    await Promise.resolve();
    core.abort();
    await core.requestUpload("k2", 1);
    release();
    expect(await old).toMatch(/superseded/);
    expect(core.key).toBe("k2");
    expect(core.etag).toBe("");
  });

  it("drops the previous upload's url when the next one starts", async () => {
    const core = make();
    await core.requestUpload("good", 1);
    await core.complete("good", "e");
    expect(core.url).toBe("d");
    core.registerPostProcess(() => { throw new Error("virus"); });
    await core.requestUpload("bad", 1);
    expect(core.url).toBe("");
    await expect(core.complete("bad", "e")).rejects.toThrow("virus");
    expect(core.url).toBe("");
  });

  describe("verifyObject", () => {
    it("hands hooks what is stored instead of what was reported", async () => {
      const core = make({ verifyObject: true });
      const got = hook(core);
      await core.requestUpload("k", 10, "image/png");
      await core.complete("k", "made-up");
      expect(got[0]).toMatchObject({ size: 10, etag: "real", contentType: "text/real" });
    });

    it("rejects an upload whose object is missing or has another size, before any hook", async () => {
      const core = make({ verifyObject: true });
      const got = hook(core);
      await core.requestUpload("k", 11);
      await expect(core.complete("k", "e")).rejects.toThrow(/10 bytes, but 11 were declared/);
      head = new Error("the object does not exist");
      await core.requestUpload("k", 10);
      await expect(core.complete("k", "e")).rejects.toThrow(/does not exist/);
      expect(got).toEqual([]);
      expect(core.completed).toBe(false);
      expect(core.error?.message).toMatch(/does not exist/);
    });

    it("is off by default, and needs a provider that can look", async () => {
      head = new Error("must not be called");
      const core = make();
      await core.requestUpload("k", 1);
      await expect(core.complete("k", "e")).resolves.toBe("d");
      delete p.headObject;
      expect(() => make({ verifyObject: true })).toThrow(/headObject/);
    });
  });
});
