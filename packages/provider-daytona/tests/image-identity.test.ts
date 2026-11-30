// The immutable identity of the snapshot a Daytona sandbox started from (#873), against the mock API.
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { SandboxSpec } from "@turntable/provider-sdk";
import { DaytonaProvider } from "../src/index";
import { MOCK_KEY, startMock } from "../src/testing/mock-daytona";

let mock: ReturnType<typeof startMock>;
beforeEach(() => {
  mock = startMock();
});
afterEach(async () => {
  await mock.stop();
});

const make = (snapshot?: string) =>
  new DaytonaProvider({
    apiKey: () => MOCK_KEY,
    baseUrl: mock.url,
    pollMs: 5,
    ...(snapshot ? { snapshot } : {}),
  });
const spec = (): SandboxSpec => ({
  name: "job-1",
  labels: { "turntable-run": "run-42" },
  ttlSeconds: 600,
  network: { egress: "none" },
});
const digest = (c: string): string => `sha256:${c.repeat(64)}`;
const REPO = "ghcr.io/turntable-ci/turntable-ubuntu-24.04";

test("a create reports the snapshot id and image digest, never the bare name", async () => {
  const p = make("img");
  await p.registerImage({ name: "img", image: `${REPO}@${digest("a")}` });
  const h = await p.create(spec());
  expect(h.imageIdentity).toBe(`daytona-snapshot:${mock.snapshotIds.get("img")}@${digest("a")}`);
  expect(h.imageIdentity).not.toBe("img");
});

test("rebuilding a snapshot under the same name changes the identity", async () => {
  const p = make("img");
  await p.registerImage({ name: "img", image: `${REPO}@${digest("a")}` });
  const first = (await p.create(spec())).imageIdentity;
  mock.snapshots.delete("img");
  mock.snapshotImages.delete("img");
  await p.registerImage({ name: "img", image: `${REPO}@${digest("b")}` });
  const second = (await p.create(spec())).imageIdentity;
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  expect(second).not.toBe(first);
});

test("a snapshot Daytona gives no id for leaves the identity empty", async () => {
  mock.snapshots.add("legacy"); // exists, but the API returns no id
  const h = await make("legacy").create(spec());
  expect(h.imageIdentity).toBeUndefined();
});

test("a snapshot that cannot be read leaves the identity empty and the create works", async () => {
  const p = make("gone"); // no such snapshot: the read answers 404
  const h = await p.create(spec());
  expect(h.imageIdentity).toBeUndefined();
});

test("no snapshot named: no identity", async () => {
  const h = await make().create(spec());
  expect(h.imageIdentity).toBeUndefined();
});

test("a rebuild between the create and the snapshot read records no identity", async () => {
  const p = make("img");
  await p.registerImage({ name: "img", image: `${REPO}@${digest("a")}` });
  mock.hooks.afterCreate = () => {
    mock.snapshotIds.set("img", "snap-img-rebuilt");
    mock.snapshotImages.set("img", `${REPO}@${digest("b")}`);
  };
  const h = await p.create(spec());
  expect(h.imageIdentity).toBeUndefined();
});
