// Reads the log store settings from the environment and builds the store.
import { BucketBackend } from "./bucket-store";
import { S3Client, type S3Options } from "./s3-client";
import { ClickHouseLogStore, type ClickHouseOptions } from "./clickhouse-store";
import type { LogKey, LogStore } from "./types";

export type LogStoreKind = "db" | "clickhouse" | "bucket";

export type LogStoreConfig =
  | { kind: "db" }
  | { kind: "clickhouse"; options: Omit<ClickHouseOptions, "onDrop" | "fetch" | "now"> }
  | { kind: "bucket"; options: Omit<S3Options, "fetch" | "now">; cacheBytes: number | undefined };

function intIn(
  name: string,
  raw: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

/** The bucket settings (#1012). The credentials come from the environment only, never a config file. */
function bucketConfigFromEnv(env: Record<string, string | undefined>): LogStoreConfig {
  const need = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`TURNTABLE_LOG_STORE=bucket needs ${name}`);
    return v;
  };
  const endpoint = need("TURNTABLE_LOG_BUCKET_ENDPOINT");
  const bucket = need("TURNTABLE_LOG_BUCKET_NAME");
  const accessKeyId = need("TURNTABLE_LOG_BUCKET_ACCESS_KEY_ID");
  const secretAccessKey = need("TURNTABLE_LOG_BUCKET_SECRET_ACCESS_KEY");
  const region = env.TURNTABLE_LOG_BUCKET_REGION?.trim() || "auto";
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("TURNTABLE_LOG_BUCKET_ENDPOINT must be a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("TURNTABLE_LOG_BUCKET_ENDPOINT must be an http or https URL");
  }
  const cacheMib = intIn("TURNTABLE_LOG_CACHE_MIB", env.TURNTABLE_LOG_CACHE_MIB, 1, 4096);
  // Building the client checks the endpoint, bucket and region shape.
  new S3Client({ endpoint, bucket, region, accessKeyId, secretAccessKey });
  return {
    kind: "bucket",
    options: { endpoint, bucket, region, accessKeyId, secretAccessKey },
    cacheBytes: cacheMib === undefined ? undefined : cacheMib * 1024 * 1024,
  };
}

/** `TURNTABLE_LOG_STORE` is `db` (default), `clickhouse` or `bucket`; see docs/log-store.mdx. */
export function logStoreConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): LogStoreConfig {
  const kind = (env.TURNTABLE_LOG_STORE ?? "db").trim().toLowerCase();
  if (kind === "db" || kind === "") return { kind: "db" };
  if (kind === "bucket") return bucketConfigFromEnv(env);
  if (kind !== "clickhouse") {
    throw new Error(`TURNTABLE_LOG_STORE must be "db", "clickhouse" or "bucket", not "${kind}"`);
  }
  const url = env.TURNTABLE_CLICKHOUSE_URL?.trim();
  if (!url) throw new Error("TURNTABLE_LOG_STORE=clickhouse needs TURNTABLE_CLICKHOUSE_URL");
  const retentionDays = intIn(
    "TURNTABLE_LOG_RETENTION_DAYS",
    env.TURNTABLE_LOG_RETENTION_DAYS,
    1,
    36500,
  );
  const maxQueueMib = intIn("TURNTABLE_LOG_QUEUE_MIB", env.TURNTABLE_LOG_QUEUE_MIB, 1, 4096);
  return {
    kind: "clickhouse",
    options: {
      url,
      user: env.TURNTABLE_CLICKHOUSE_USER?.trim() || undefined,
      password: env.TURNTABLE_CLICKHOUSE_PASSWORD || undefined,
      database: env.TURNTABLE_CLICKHOUSE_DATABASE?.trim() || undefined,
      retentionDays,
      maxQueueBytes: maxQueueMib === undefined ? undefined : maxQueueMib * 1024 * 1024,
    },
  };
}

/** The days of logs `log_store_migrate` copies by default (`TURNTABLE_LOG_MIGRATE_DAYS`). */
export function migrateDaysFromEnv(env: Record<string, string | undefined> = process.env): number {
  return intIn("TURNTABLE_LOG_MIGRATE_DAYS", env.TURNTABLE_LOG_MIGRATE_DAYS, 1, 3650) ?? 14;
}

/** Builds and prepares the configured store; undefined for `db`. */
export async function openLogStore(
  cfg: LogStoreConfig,
  onDrop: (key: LogKey, offset: number, bytes: number) => void,
): Promise<LogStore | undefined> {
  if (cfg.kind !== "clickhouse") return undefined;
  const store = new ClickHouseLogStore({ ...cfg.options, onDrop });
  await store.ensureSchema();
  return store;
}

/**
 * Builds the bucket backend for `bucket` and checks it: a probe object is written, read back and
 * deleted, so a wrong endpoint, bucket or key stops the boot instead of failing at the first move.
 */
export async function openBucketBackend(cfg: LogStoreConfig): Promise<BucketBackend | undefined> {
  if (cfg.kind !== "bucket") return undefined;
  const s3 = new S3Client(cfg.options);
  const key = "logs/.turntable-probe";
  const body = Buffer.from("turntable log bucket probe\n");
  try {
    await s3.put(key, body);
    const back = await s3.get(key);
    if (!back || !back.equals(body)) throw new Error("the probe object did not read back");
    await s3.delete(key);
  } catch (err) {
    throw new Error(
      `the log bucket is not usable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return new BucketBackend(s3, cfg.cacheBytes === undefined ? {} : { cacheBytes: cfg.cacheBytes });
}
