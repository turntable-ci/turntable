// Delivering a run's checkout tarball through the bucket (#911). The tarball is uploaded once per
// shared checkout (this wraps the fetch that `sharedCheckout` shares between the jobs of a run),
// and each job is then given a fresh presigned GET for that one object instead of the bytes.
import { createHash, randomBytes } from "node:crypto";
import {
  readTarballFile,
  repoTarballBytes,
  isTarballFile,
  type RemoteTarball,
} from "@turntable/act-runner";
import type { RepoSource } from "../scheduler/act-runner";
import type { BlobBucket } from "./s3";
import { MAX_PRESIGN_TTL_S } from "./sigv4";

type CheckoutFn = RepoSource["checkout"];

/**
 * Uploads each checkout's tarball to `checkout/<run id>/<tree sha>-<digest>-<random>.tar.gz` and adds
 * `remote()` to it. The digest is part of the name because one tree can be packed more than one
 * way (history depth, submodules): the key must name these bytes. A failed upload is not a failed
 * checkout: the job gets the bytes from the server as before. Disposing the checkout deletes the
 * object (best effort; the bucket's lifecycle rule is the backstop).
 */
export function withBlobCheckout(inner: CheckoutFn, bucket: BlobBucket): CheckoutFn {
  return async (run, bound, opts) => {
    const co = await inner(run, bound, opts);
    if (run.local || repoTarballBytes(co.tarball) > bucket.maxPutBytes) return co;
    // A file on disk has its hash from the scan; it is read (and re-checked against it) to upload.
    const sha256 = isTarballFile(co.tarball)
      ? co.tarball.sha256
      : createHash("sha256").update(co.tarball).digest("hex");
    const tree = (co.treeSha ?? run.sha ?? "unknown").toLowerCase().replace(/[^0-9a-f]/g, "");
    // A random suffix per upload: a dispose (or a retry's re-upload) never touches an object
    // that another entry still serves.
    const key = `checkout/${run.id}/${tree}-${sha256.slice(0, 16)}-${randomBytes(6).toString("hex")}.tar.gz`;
    try {
      await bucket.put(
        key,
        isTarballFile(co.tarball) ? await readTarballFile(co.tarball) : co.tarball,
      );
    } catch (e) {
      console.warn(
        `checkout bucket upload failed, delivering from the server: ${e instanceof Error ? e.message : String(e)}`,
      );
      return co;
    }
    const dispose = co.dispose?.bind(co);
    return {
      ...co,
      remote: (): RemoteTarball => ({
        url: () => bucket.presignGet(key, MAX_PRESIGN_TTL_S),
        sha256,
        bytes: repoTarballBytes(co.tarball),
        fallback: co.tarball,
      }),
      dispose: () => {
        void bucket.delete(key).catch(() => {});
        dispose?.();
      },
    };
  };
}
