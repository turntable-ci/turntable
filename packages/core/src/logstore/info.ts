// What `doctor` reports about log storage (#1012): the adapter, where logs go, the bytes held and
// the retention. Read-only; a credential never appears in it.
import type { Db } from "../db";
import { locationOf, type LogStoreConfig } from "./config";
import { dbLogBytes } from "./db-store";
import { DiskLogStore } from "./disk-store";
import type { LogStoreInfo } from "./registry";
import { S3LogStore } from "./s3-store";
import type { LogStore } from "./types";

export function logStoreInfoReader(o: {
  cfg: LogStoreConfig;
  store: LogStore | undefined;
  db: Db;
  retentionDays: () => Promise<number>;
  maxBytes: () => Promise<number>;
}): () => Promise<LogStoreInfo> {
  return async () => {
    const info: LogStoreInfo = {
      adapter: o.cfg.kind,
      location: locationOf(o.cfg),
      bytes: undefined,
      retentionDays: undefined,
      maxBytes: undefined,
    };
    try {
      if (o.store instanceof DiskLogStore) {
        info.bytes = (await o.store.usage()).bytes;
        info.retentionDays = await o.retentionDays();
        info.maxBytes = (await o.maxBytes()) || undefined;
      } else if (o.store instanceof S3LogStore) {
        const u = await o.store.usage(20);
        info.bytes = u.complete ? u.bytes : undefined;
        info.retentionDays = await o.retentionDays();
        if (!u.complete) info.error = "the bucket holds more than 20000 objects; bytes not summed";
      } else if (o.cfg.kind === "sqlite") {
        info.bytes = await dbLogBytes(o.db);
      }
    } catch (err) {
      info.error = err instanceof Error ? err.message : String(err);
    }
    return info;
  };
}
