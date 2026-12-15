// A step that runs a tool the image does not have exits 127 with a one-line shell message, which
// in a long log reads as a bare failure. This finds the tool name in that message so the log can
// say so plainly. It only annotates; the step's result is whatever act reported.

/** The shells' wording: bash `foo: command not found`, dash `foo: not found`. */
const NOT_FOUND = /(?:^|[\s:])([A-Za-z0-9][A-Za-z0-9._+-]{0,63}): (?:command )?not found\s*$/m;
/** `env: 'foo': No such file or directory`, from a launcher that execs the tool directly. */
const ENV_MISSING = /^env: '([A-Za-z0-9][A-Za-z0-9._+-]{0,63})': No such file or directory\s*$/m;

/**
 * act's own message when a step's `shell:` names an interpreter that is not on PATH (there is no
 * shim for an absent interpreter, so the shell never gets to say it): `Cannot find: pwsh in PATH`.
 */
const ACT_MISSING = /^Cannot find: ([A-Za-z0-9][A-Za-z0-9._+-]{0,63}) in PATH\s*$/m;

/** The name of the missing tool in a step's output, or undefined. */
export function missingTool(output: string): string | undefined {
  const m = NOT_FOUND.exec(output) ?? ENV_MISSING.exec(output) ?? ACT_MISSING.exec(output);
  return m?.[1];
}

/**
 * The line the log shows. `where` names what the job ran on (#1061): the snapshot or image and the
 * size class. Without it the line says only "this image".
 */
export function missingToolNotice(
  tool: string,
  where?: { image?: string | undefined; sizeClass?: string | undefined },
): string {
  const on = [
    where?.image ? `image ${where.image}` : undefined,
    where?.sizeClass ? `class ${where.sizeClass}` : undefined,
  ].filter((x) => x !== undefined);
  const at = on.length > 0 ? `the sandbox (${on.join(", ")})` : "this image";
  return `${tool} is not available on ${at}. Install it in a step, or add it to the snapshot (see the compatibility list: /compatibility)\n`;
}
