import { createHash, createHmac } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * S3's side of a SigV4 presigned request: rebuild the canonical request from
 * what actually arrived — raw path, query, and the headers the signature
 * covers — and compare. Written from the specification instead of importing the
 * package's signer, so a mistake there cannot cancel itself out here.
 *
 * The raw `req.url` matters: a path the browser normalised, or a Content-Type
 * it rewrote, is exactly the kind of failure this is meant to catch.
 */
export function hasValidSignature(req: IncomingMessage, secretAccessKey: string): boolean {
  const [path, query = ""] = (req.url ?? "").split(/\?(.*)/s);
  const params = query.split("&");
  const get = (name: string): string | undefined => {
    const found = params.find(p => p.startsWith(`${name}=`));
    return found === undefined ? undefined : decodeURIComponent(found.slice(name.length + 1));
  };
  const signature = get("X-Amz-Signature");
  const credential = get("X-Amz-Credential");
  const signedHeaders = get("X-Amz-SignedHeaders");
  if (!signature || !credential || !signedHeaders) return false;

  const canonicalRequest = [
    req.method,
    path,
    params.filter(p => !p.startsWith("X-Amz-Signature=")).sort().join("&"),
    signedHeaders.split(";")
      .map(name => `${name}:${String(req.headers[name] ?? "").trim().replace(/ +/g, " ")}\n`).join(""),
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const scope = credential.split("/").slice(1);
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    get("X-Amz-Date"),
    scope.join("/"),
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();
  const key = scope.reduce<string | Buffer>((k, part) => hmac(k, part), `AWS4${secretAccessKey}`);
  return hmac(key, stringToSign).toString("hex") === signature;
}
