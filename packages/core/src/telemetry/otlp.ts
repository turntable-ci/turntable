// OpenTelemetry trace export (#1003): ids, the OTLP/HTTP JSON encoding and a bounded, non-blocking
// exporter. Nothing here reads the database or the settings; spans.ts builds them, service.ts wires.
import { createHash } from "node:crypto";
import { safeFetch } from "@turntable/net";

/** Span attribute values: identifiers, states, numbers and flags only. */
export type AttrValue = string | number | boolean;

export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startMs: number;
  endMs: number;
  /** ok | error | unset. */
  status: "ok" | "error" | "unset";
  attributes: Record<string, AttrValue>;
}

const hex = (s: string, n: number): string =>
  createHash("sha256").update(s).digest("hex").slice(0, n);

/** One trace per run: the id is derived from the run id, so every process agrees on it. */
export const traceIdOf = (runId: string): string => hex(`trace:${runId}`, 32);
/** A span id derived from a stable key (`run:<id>`, `job:<id>`, `attempt:<id>` ...). */
export const spanIdOf = (key: string): string => hex(`span:${key}`, 16);

/** The sampling decision for a run, from its trace id alone: every span of a run agrees. */
export function sampled(traceId: string, rate: number): boolean {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  return parseInt(traceId.slice(0, 8), 16) / 0x1_0000_0000 < rate;
}

/** W3C `traceparent` for work inside an attempt: its parent span is the attempt's span. */
export function traceparentOf(runId: string, attemptId: string, rate: number): string {
  const t = traceIdOf(runId);
  return `00-${t}-${spanIdOf(`attempt:${attemptId}`)}-${sampled(t, rate) ? "01" : "00"}`;
}

const nanos = (ms: number): string => (BigInt(Math.max(0, Math.trunc(ms))) * 1_000_000n).toString();

const anyValue = (v: AttrValue): Record<string, unknown> =>
  typeof v === "string"
    ? { stringValue: v }
    : typeof v === "boolean"
      ? { boolValue: v }
      : Number.isInteger(v)
        ? { intValue: String(v) }
        : { doubleValue: v };

/** The OTLP/HTTP JSON body (`ExportTraceServiceRequest`) for a batch of spans. */
export function encodeTraces(spans: readonly Span[], serviceVersion: string): unknown {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "turntable" } },
            { key: "service.version", value: { stringValue: serviceVersion } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "turntable" },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: 1,
              startTimeUnixNano: nanos(s.startMs),
              endTimeUnixNano: nanos(Math.max(s.startMs, s.endMs)),
              attributes: Object.entries(s.attributes).map(([key, v]) => ({
                key,
                value: anyValue(v),
              })),
              status: { code: s.status === "ok" ? 1 : s.status === "error" ? 2 : 0 },
            })),
          },
        ],
      },
    ],
  };
}

/** Parses the `name=value,name2=value2` header format; malformed pairs are skipped. */
export function parseHeaders(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k) && v !== "" && !/[\r\n]/.test(v)) out[k] = v;
  }
  return out;
}

export interface ExportTarget {
  endpoint: string;
  headers: Record<string, string>;
}

export interface ExporterOptions {
  /** Where to send; read at each flush so a settings change applies at once. Undefined: drop. */
  target: () => Promise<ExportTarget | undefined>;
  fetch?: typeof safeFetch;
  /** Most spans held; past it new spans are dropped and counted. Default 2000. */
  maxQueue?: number;
  /** Most spans per request. Default 256. */
  batch?: number;
  flushMs?: number;
  version?: string;
  log?: (m: string) => void;
}

export interface TraceExporter {
  /** Queues spans and returns at once. Never throws, never awaits the network. */
  enqueue(spans: readonly Span[]): void;
  /** Sends what is queued now (tests, shutdown). Never rejects. */
  flush(): Promise<void>;
  start(): () => void;
  stats(): { queued: number; dropped: number; exported: number; failed: number };
}

export function createTraceExporter(o: ExporterOptions): TraceExporter {
  const max = o.maxQueue ?? 2000;
  const batch = o.batch ?? 256;
  const f = o.fetch ?? safeFetch;
  const log = o.log ?? ((m: string) => console.warn(m));
  let queue: Span[] = [];
  let dropped = 0;
  let exported = 0;
  let failed = 0;
  let flushing: Promise<void> | undefined;
  let lastWarn = 0;

  const run = async (): Promise<void> => {
    while (queue.length > 0) {
      const target = await o.target().catch(() => undefined);
      if (!target) {
        // Export got turned off or is not configured: nothing queued will ever go.
        dropped += queue.length;
        queue = [];
        return;
      }
      const chunk = queue.slice(0, batch);
      try {
        const res = await f(`${target.endpoint.replace(/\/+$/, "")}/v1/traces`, {
          method: "POST",
          headers: { ...target.headers, "content-type": "application/json" },
          body: JSON.stringify(encodeTraces(chunk, o.version ?? "")),
          timeoutMs: 10_000,
          maxBytes: 64 * 1024,
        });
        if (!res.ok) throw new Error(`collector answered HTTP ${res.status}`);
        exported += chunk.length;
      } catch (e) {
        failed += chunk.length;
        const now = Date.now();
        if (now - lastWarn > 60_000) {
          lastWarn = now;
          log(`otel export failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // Sent or given up on: a failed batch is dropped, never retried, so the queue cannot jam.
      queue = queue.slice(chunk.length);
    }
  };

  const flush = (): Promise<void> => {
    flushing ??= run()
      .catch(() => {})
      .finally(() => {
        flushing = undefined;
      });
    return flushing;
  };

  return {
    enqueue(spans) {
      for (const s of spans) {
        if (queue.length >= max) dropped++;
        else queue.push(s);
      }
    },
    flush,
    start() {
      const t = setInterval(() => void flush(), o.flushMs ?? 5_000);
      t.unref?.();
      return () => clearInterval(t);
    },
    stats: () => ({ queued: queue.length, dropped, exported, failed }),
  };
}
