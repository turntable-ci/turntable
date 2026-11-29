// Labels the runner puts on each sandbox it creates (#863). Kept apart from the reaper so the
// job runner can name them without importing the scheduler's reaper.

/** The attempt that owns the sandbox. */
export const ATTEMPT_LABEL = "turntable.attempt";
/** The persisted id of the instance that created the sandbox. The reaper acts on its own only. */
export const INSTANCE_LABEL = "turntable.instance";
