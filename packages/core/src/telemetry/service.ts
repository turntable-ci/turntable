// Wires trace export to the running server (#1003): reads the settings, observes finished attempts,
// builds their spans and hands them to the bounded exporter. Off by default. Nothing here can slow
// or fail a run: the observer returns at once and every error is swallowed and logged.
import type { safeFetch } from "@turntable/net";
import type { SecretStore } from "../secrets/store";
import type { Db } from "../db";
import {
  getAttempt,
  getJob,
  getOrgBySlug,
  getProject,
  getRun,
  getShadowForJob,
  listSteps,
} from "../db/repos";
import { SYSTEM_ORG_SLUG } from "../audit/failures";
import {
  otelEnabledSetting,
  otelEndpointSetting,
  otelHeadersRefSetting,
  otelSampleRateSetting,
} from "../settings/definitions";
import { resolveSetting, type SettingsRuntime } from "../settings/resolve";
import type { AttemptObserver } from "../scheduler/types";
import {
  createTraceExporter,
  parseHeaders,
  sampled,
  traceIdOf,
  traceparentOf,
  type ExportTarget,
  type TraceExporter,
} from "./otlp";
import { buildAttemptSpans } from "./spans";

export interface TelemetryOptions {
  db: Db;
  settings: SettingsRuntime;
  /** Holds the headers secret, in the system org. Absent: no headers. */
  secrets?: SecretStore | undefined;
  exporter?: TraceExporter;
  /** The outbound client (tests). Default: `safeFetch`. */
  fetch?: typeof safeFetch;
  version?: string;
  log?: (m: string) => void;
  /** How long a read of the settings is reused. Default 15 s. */
  cacheMs?: number;
  now?: () => number;
}

export interface Telemetry {
  observer: AttemptObserver;
  exporter: TraceExporter;
  /** The `TRACEPARENT` value for a job's environment; undefined when export is off. */
  traceparent(runId: string, attemptId: string): Promise<string | undefined>;
  start(): () => void;
}

type Config = { target: ExportTarget; rate: number } | undefined;

export function createTelemetry(o: TelemetryOptions): Telemetry {
  const now = o.now ?? Date.now;
  const log = o.log ?? ((m: string) => console.warn(`[turntable] ${m}`));
  const cacheMs = o.cacheMs ?? 15_000;
  let cached: { at: number; value: Config } | undefined;

  const read = async (): Promise<Config> => {
    const get = async (k: string): Promise<unknown> =>
      (await resolveSetting(o.settings, o.db, k)).value;
    if ((await get(otelEnabledSetting.key)) !== true) return undefined;
    const endpoint = (await get(otelEndpointSetting.key)) as string;
    if (endpoint === "") return undefined;
    const ref = (await get(otelHeadersRefSetting.key)) as string;
    let headers: Record<string, string> = {};
    if (ref !== "" && o.secrets) {
      const sys = await getOrgBySlug(o.db, SYSTEM_ORG_SLUG);
      const raw = sys ? await o.secrets.get(sys.id, ref) : undefined;
      if (raw === undefined)
        log(`otel: headers secret "${ref}" is not set; exporting without headers`);
      else headers = parseHeaders(raw);
    }
    return {
      target: { endpoint, headers },
      rate: (await get(otelSampleRateSetting.key)) as number,
    };
  };

  const config = async (): Promise<Config> => {
    if (cached && now() - cached.at < cacheMs) return cached.value;
    const value = await read().catch((e: unknown) => {
      log(`otel: cannot read its settings: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    cached = { at: now(), value };
    return value;
  };

  const exporter =
    o.exporter ??
    createTraceExporter({
      target: async () => (await config())?.target,
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.version !== undefined ? { version: o.version } : {}),
      log,
    });

  const emit = async (attemptId: string, scope: Parameters<typeof getRun>[1]): Promise<void> => {
    const cfg = await config();
    if (!cfg) return;
    const attempt = await getAttempt(o.db, scope, attemptId);
    if (!attempt) return;
    const [job, steps] = await Promise.all([
      getJob(o.db, scope, attempt.jobId),
      listSteps(o.db, scope, attemptId),
    ]);
    if (!job) return;
    const run = await getRun(o.db, scope, job.runId);
    if (!run || !sampled(traceIdOf(run.id), cfg.rate)) return;
    const [project, shadow] = await Promise.all([
      getProject(o.db, scope, run.projectId),
      getShadowForJob(o.db, scope, job.id),
    ]);
    exporter.enqueue(buildAttemptSpans({ project, run, job, attempt, steps, shadow }));
  };

  return {
    exporter,
    observer: {
      started() {},
      finished(claim) {
        // Never awaited and never throws: the scheduler must not wait on telemetry.
        void emit(claim.attempt.id, claim.scope).catch((e: unknown) =>
          log(
            `otel: spans for attempt ${claim.attempt.id} not built: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      },
    },
    async traceparent(runId, attemptId) {
      const cfg = await config();
      return cfg ? traceparentOf(runId, attemptId, cfg.rate) : undefined;
    },
    start: () => exporter.start(),
  };
}
