// The trial caps (#746) read from their settings: one place for the scheduler's claim and for
// `get_quotas`, so both show the same limits.
import type { Db, TrialCaps } from "../db";
import {
  trialDaysSetting,
  trialMaxConcurrentSetting,
  trialMaxRunsPerHourSetting,
  trialMaxSandboxMinutesPerDaySetting,
} from "./definitions";
import { resolveSetting, type SettingsRuntime } from "./resolve";

export async function resolveTrialCaps(rt: SettingsRuntime, db: Db): Promise<TrialCaps> {
  const get = async (k: string) => (await resolveSetting(rt, db, k)).value as number;
  return {
    days: await get(trialDaysSetting.key),
    maxConcurrent: await get(trialMaxConcurrentSetting.key),
    maxRunsPerHour: await get(trialMaxRunsPerHourSetting.key),
    maxSandboxMinutesPerDay: await get(trialMaxSandboxMinutesPerDaySetting.key),
  };
}
