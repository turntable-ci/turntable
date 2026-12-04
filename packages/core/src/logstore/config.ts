// Builds the log adapters from their settings and checks them at boot (#717, #1012). The adapter
// and its non-secret settings come through the settings registry (environment, `turntable.toml`,
// the database, in that order); credentials are environment only.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DiskLogStore } from "./disk-store";
import { S3Client, type S3Options } from "./s3-client";
import { S3LogStore } from "./s3-store";
import { ClickHouseLogStore, type ClickHouseOptions } from "./clickhouse-store";
import type { LogKey, LogStore, LogStoreKind } from "./types";

export type LogStoreConfig =
  | { kind: "sqlite" }
  | { kind: "disk"; dir: string }
  | {
      kind: "s3";
      options: Omit<S3Options, "fetch" | "now">;
      cacheBytes: number | undefined;
      spoolDir: string;
    }
  | { kind: "clickhouse"; options: Omit<ClickHouseOptions, "onDrop" | "fetch" | "now"> };

/** The resolved settings an adapter is built from. */
export type LogStoreInputs = {
  dataDir: string;
  /** `log_dir`; empty means `<data dir>/logs`. */
  dir: string;
  s3: { endpoint: string; bucket: string; region: string };
  env: Record<string, string | undefined>;
};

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

function s3Config(i: LogStoreInputs): LogStoreConfig {
  const need = (name: string, v: string | undefined): string => {
    const t = v?.trim();
    if (!t) throw new Error(`TURNTABLE_LOG_STORE=s3 needs ${name}`);
    return t;
  };
  const endpoint = need("TURNTABLE_LOG_S3_ENDPOINT (or log.s3.endpoint)", i.s3.endpoint);
  const bucket = need("TURNTABLE_LOG_S3_BUCKET (or log.s3.bucket)", i.s3.bucket);
  const accessKeyId = need("TURNTABLE_LOG_S3_ACCESS_KEY_ID", i.env.TURNTABLE_LOG_S3_ACCESS_KEY_ID);
  const secretAccessKey = need(
    "TURNTABLE_LOG_S3_SECRET_ACCESS_KEY",
    i.env.TURNTABLE_LOG_S3_SECRET_ACCESS_KEY,
  );
  const region = i.s3.region.trim() || "auto";
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("the log s3 endpoint must be a URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("the log s3 endpoint must be an http or https URL");
  }
  const cacheMib = intIn("TURNTABLE_LOG_CACHE_MIB", i.env.TURNTABLE_LOG_CACHE_MIB, 1, 4096);
  // Building the client checks the endpoint, bucket and region shape.
  new S3Client({ endpoint, bucket, region, accessKeyId, secretAccessKey });
  return {
    kind: "s3",
    options: { endpoint, bucket, region, accessKeyId, secretAccessKey },
    cacheBytes: cacheMib === undefined ? undefined : cacheMib * 1024 * 1024,
    spoolDir: join(i.dataDir, "log-spool"),
  };
}

function clickhouseConfig(env: Record<string, string | undefined>): LogStoreConfig {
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

/** Validates one adapter's settings. Throws a message that names the setting to fix. */
export function logStoreConfig(kind: LogStoreKind, i: LogStoreInputs): LogStoreConfig {
  switch (kind) {
    case "sqlite":
      return { kind };
    case "disk":
      return { kind, dir: i.dir.trim() || join(i.dataDir, "logs") };
    case "s3":
      return s3Config(i);
    case "clickhouse":
      return clickhouseConfig(i.env);
  }
}

/** The days of logs `log_store_migrate` copies by default (`TURNTABLE_LOG_MIGRATE_DAYS`). */
export function migrateDaysFromEnv(env: Record<string, string | undefined> = process.env): number {
  return intIn("TURNTABLE_LOG_MIGRATE_DAYS", env.TURNTABLE_LOG_MIGRATE_DAYS, 1, 3650) ?? 14;
}

/** A directory that exists and takes writes, or an error that names it. */
async function checkWritable(dir: string, what: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true });
    const probe = join(dir, `.probe-${process.pid}`);
    await writeFile(probe, "ok");
    await rm(probe, { force: true });
  } catch (err) {
    throw new Error(
      `the ${what} ${dir} is not writable: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Where `location` points for `doctor`: never carries a credential. */
export function locationOf(cfg: LogStoreConfig): string {
  switch (cfg.kind) {
    case "sqlite":
      return "the main database (log_chunks)";
    case "disk":
      return cfg.dir;
    case "s3":
      return `${cfg.options.endpoint.replace(/\/+$/, "")}/${cfg.options.bucket}`;
    case "clickhouse":
      return cfg.options.url.replace(/\/\/[^/@]*@/, "//");
  }
}

/** Builds and prepares an adapter; undefined for `sqlite`. A bad one stops the boot. */
export async function openLogStore(
  cfg: LogStoreConfig,
  onDrop: (key: LogKey, offset: number, bytes: number) => void,
): Promise<LogStore | undefined> {
  switch (cfg.kind) {
    case "sqlite":
      return undefined;
    case "disk":
      await checkWritable(cfg.dir, "log directory");
      return new DiskLogStore(cfg.dir);
    case "clickhouse": {
      const store = new ClickHouseLogStore({ ...cfg.options, onDrop });
      await store.ensureSchema();
      return store;
    }
    case "s3": {
      await checkWritable(cfg.spoolDir, "log spool directory");
      const s3 = new S3Client(cfg.options);
      // A probe object is written, read back and deleted, so a wrong endpoint, bucket or key stops
      // the boot instead of failing at the first upload.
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
      return new S3LogStore(
        s3,
        new DiskLogStore(cfg.spoolDir),
        cfg.cacheBytes === undefined ? {} : { cacheBytes: cfg.cacheBytes },
      );
    }
  }
}
