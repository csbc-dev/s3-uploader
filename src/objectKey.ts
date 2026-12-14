/**
 * Where an upload's object actually lives in the bucket: `prefix` and `key`
 * joined by exactly one slash. Shared by `AwsS3Provider` (which signs it) and
 * `S3Core` (which publishes it as `objectKey` and hands it to post-process
 * hooks), so the two cannot disagree about the stored name.
 *
 * Non-throwing on purpose: `S3Core` also runs it in front of custom
 * `IS3Provider`s, whose own idea of a valid key it must not pre-empt.
 * Rejecting an unusable key is the signer's job (`AwsS3Provider._resolveKey`,
 * `presignS3Url`).
 */
export function resolveObjectKey(key: string, prefix?: string): string {
  const p = prefix ? prefix.replace(/^\/+|\/+$/g, "") : "";
  const k = key.replace(/^\/+/, "");
  return p ? `${p}/${k}` : k;
}
