// Which log store the process uses. Boot sets the configured adapter (disk, s3 or ClickHouse);
// without one every call uses `log_chunks` in the main database, on the handle it is given (so it
// joins that handle's transaction). With one, reads fall through to `log_chunks` for attempts the
// adapter does not hold (#1012), so an instance that switched adapters keeps its older logs.
import type { Db } from "../db";
import { DbLogStore } from "./db-store";
import { FallthroughLogStore } from "./fallthrough-store";
import type { LogStore, LogStoreKind } from "./types";

let external: LogStore | undefined;
let factory: ((kind: LogStoreKind) => Promise<LogStore | undefined>) | undefined;
let info: (() => Promise<LogStoreInfo>) | undefined;

/** What `doctor` reports about log storage. */
export type LogStoreInfo = {
  adapter: LogStoreKind;
  /** Where logs go: a directory, a bucket URL, a ClickHouse URL (never a credential) or the database. */
  location: string;
  /** Bytes the adapter holds, or undefined when it cannot say cheaply. */
  bytes: number | undefined;
  retentionDays: number | undefined;
  maxBytes: number | undefined;
  /** Why the numbers could not be read, when they could not. */
  error?: string | undefined;
};

export function setLogStore(store: LogStore | undefined): void {
  external = store;
}

/** Boot gives `log_store_migrate` a way to open any adapter from its own settings. */
export function setLogStoreFactory(f: typeof factory): void {
  factory = f;
}

/** Opens an adapter (the configured one or another, for a migration); undefined for `sqlite`. */
export function openAdapter(kind: LogStoreKind): Promise<LogStore | undefined> {
  if (!factory) throw new Error("the log store is not set up");
  return factory(kind);
}

export function setLogStoreInfo(f: typeof info): void {
  info = f;
}

export function logStoreInfo(): Promise<LogStoreInfo> | undefined {
  return info?.();
}

/** The configured adapter with reads falling through to the database, else the database store on `db`. */
export function logStoreFor(db: Db): LogStore {
  const legacy = new DbLogStore(db);
  return external ? new FallthroughLogStore(external, legacy) : legacy;
}

/** The configured adapter alone (no fallthrough), or undefined when logs live in the database. */
export function externalLogStore(): LogStore | undefined {
  return external;
}
