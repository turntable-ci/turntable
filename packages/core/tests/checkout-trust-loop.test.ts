import { expect, test } from "bun:test";

// Temporary (#885): runs checkout-trust.test.ts 20 times in a row under CI load. Reverted after CI.
test("checkout-trust.test.ts passes 20 times in a row", () => {
  const file = new URL("./checkout-trust.test.ts", import.meta.url).pathname;
  for (let i = 0; i < 20; i += 1) {
    const r = Bun.spawnSync([process.execPath, "test", file], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) {
      throw new Error(`run ${i + 1} failed:\n${r.stdout.toString()}\n${r.stderr.toString()}`);
    }
  }
  expect(true).toBe(true);
}, 900_000);
