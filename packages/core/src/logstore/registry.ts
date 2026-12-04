// Which log store the process uses. Boot sets an external one (ClickHouse); without it every
// call uses the main database, on the handle it is given (so it joins that handle's transaction).
import type { Db } from "../db";
import { BucketBackend, BucketLogStore } from "./bucket-store";
import { DbLogStore } from "./db-store";
import type { LogStore } from "./types";

let external: LogStore | undefined;
let bucket: BucketBackend | undefined;

export function setLogStore(store: LogStore | undefined): void {
  external = store;
}

/** Boot sets the bucket backend (#1012): live logs stay in the database, finished ones move out. */
export function setBucketBackend(be: BucketBackend | undefined): void {
  bucket = be;
}

/** The bucket backend, or undefined unless `TURNTABLE_LOG_STORE=bucket`. */
export function bucketBackend(): BucketBackend | undefined {
  return bucket;
}

/** The external store when one is configured, else the bucket-aware or plain database store on `db`. */
export function logStoreFor(db: Db): LogStore {
  if (external) return external;
  return bucket ? new BucketLogStore(db, bucket) : new DbLogStore(db);
}

/** The configured external store, or undefined when logs live in the database. */
export function externalLogStore(): LogStore | undefined {
  return external;
}
