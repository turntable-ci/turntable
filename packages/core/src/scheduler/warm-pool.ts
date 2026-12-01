// The warm pool (#832, design in docs/design/sandbox-reuse.mdx). While a project has queued jobs it
// keeps up to K pre-created sandboxes per (snapshot, class, egress) key, so a claimed job takes one
// instead of waiting for `provider.create`. It never reuses a sandbox: a sandbox leaves the pool
// once, for one attempt, and is destroyed with that attempt like any other. A sandbox that nobody
// takes within the idle TTL is destroyed. K is 0 by default, which turns the pool off.
//
// The key is names today (snapshot name, size class name); the wiring changes it to the realised
// spec (image identity, resources, egress, provider, instance label), as the design says.
//
// Only a sandbox made for `none` or `open` egress is pooled. `deny-all-except-proxy` needs a
// per-attempt proxy credential and address at create, so it always creates fresh.
import type { Provider, SandboxHandle, SandboxSpec } from "@turntable/provider-sdk";
import { INSTANCE_LABEL } from "./sandbox-labels";

export type WarmKey = { snapshot: string; sizeClass: string; egress: "none" | "open" };

export const keyString = (k: WarmKey): string =>
  JSON.stringify([k.snapshot, k.sizeClass, k.egress]);

/** A label that marks a sandbox as pooled and not yet owned by an attempt. */
export const WARM_LABEL = "turntable.warm";

/** The only labels a pooled spec may carry: anything else could identify an attempt, run or job. */
const POOLED_LABELS: ReadonlySet<string> = new Set([INSTANCE_LABEL, WARM_LABEL]);

/** Why a spec may not be pooled, or undefined. A pooled sandbox holds no per-attempt data. */
const unpoolable = (spec: SandboxSpec, key: WarmKey): string | undefined => {
  const net = spec.network;
  if (net.proxy) return "has a proxy endpoint";
  if (net.egress !== key.egress) return "egress differs from the key";
  for (const l of Object.keys(spec.labels ?? {}))
    if (!POOLED_LABELS.has(l)) return `carries the label ${l}`;
  return undefined;
};

type Entry = { handle: SandboxHandle; at: number };

export type WarmPoolOptions = {
  provider: Pick<Provider, "create" | "destroy">;
  size: () => number;
  idleMs: () => number;
  /** Builds the spec for a pre-created sandbox of this key. */
  spec: (key: WarmKey, name: string) => SandboxSpec;
  now?: () => number;
  /** Called for every error the pool swallows. */
  onError?: (what: string, e: unknown) => void;
};

export class WarmPool {
  readonly #o: WarmPoolOptions;
  readonly #idle = new Map<string, Entry[]>();
  readonly #inflight = new Map<string, number>();
  readonly #pending = new Set<Promise<unknown>>();
  #seq = 0;
  #closed = false;

  constructor(o: WarmPoolOptions) {
    this.#o = o;
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  /** Idle sandboxes held for a key (those being created are not counted). */
  held(key: WarmKey): number {
    return this.#idle.get(keyString(key))?.length ?? 0;
  }

  /**
   * Takes the freshest idle sandbox for exactly this key, or undefined. The caller owns it from
   * here: it records the sandbox id on its attempt (the label stays, the SDK has no relabel call), and destroys it with the attempt.
   */
  take(key: WarmKey): SandboxHandle | undefined {
    const list = this.#idle.get(keyString(key));
    if (!list) return undefined;
    const now = this.#now();
    const ttl = this.#o.idleMs();
    // Entries at or past the idle TTL are expired even if no reap has run yet: never hand one out.
    const live: Entry[] = [];
    for (const e of list) {
      if (now - e.at >= ttl) this.#destroy(e.handle);
      else live.push(e);
    }
    const e = live.pop();
    this.#idle.set(keyString(key), live);
    return e?.handle;
  }

  #destroy(h: SandboxHandle): Promise<void> {
    const p: Promise<void> = this.#o.provider
      .destroy(h.id)
      .catch((e) => this.#o.onError?.("destroy", e))
      .finally(() => this.#pending.delete(p));
    this.#pending.add(p);
    return p;
  }

  /**
   * Brings the key up to K while `queued` jobs wait: at most min(K, queued) are held or being made.
   * With K of 0 or nothing queued it creates nothing. Returns how many creates reached `provider.create`.
   */
  async refill(key: WarmKey, queued: number): Promise<number> {
    const k = keyString(key);
    const want = Math.min(this.#o.size(), queued);
    const ttl = this.#o.idleMs();
    const now = this.#now();
    const fresh = (this.#idle.get(k) ?? []).filter((e) => now - e.at < ttl).length;
    const have = fresh + (this.#inflight.get(k) ?? 0);
    const n = Math.max(0, want - have);
    if (n === 0 || this.#closed) return 0;
    this.#inflight.set(k, (this.#inflight.get(k) ?? 0) + n);
    let started = 0;
    const creates = Array.from({ length: n }, async () => {
      try {
        const name = `tt-warm-${this.#now().toString(36)}-${(this.#seq++).toString(36)}`;
        const spec = this.#o.spec(key, name);
        const bad = unpoolable(spec, key);
        if (bad) {
          this.#o.onError?.("spec", new Error(`warm pool spec rejected: ${bad}`));
          return;
        }
        // The idle clock starts before the create, so it never runs behind the provider's
        // `createdAt` that the reaper uses.
        const createdAt = this.#now();
        started++;
        const handle = await this.#o.provider.create(spec);
        // A create that lands after drain, or after K fell to 0, must not be pooled: nothing
        // would ever destroy it.
        if (this.#closed || this.#o.size() === 0) {
          await this.#destroy(handle);
          return;
        }
        // A create slower than the idle TTL lands already expired: pooling it would only bill
        // for a sandbox no job can take, and the next refill would make another.
        if (this.#now() - createdAt >= this.#o.idleMs()) {
          this.#o.onError?.("create", new Error("warm pool create slower than the idle TTL"));
          await this.#destroy(handle);
          return;
        }
        const list = this.#idle.get(k) ?? [];
        list.push({ handle, at: createdAt });
        this.#idle.set(k, list);
      } catch (e) {
        this.#o.onError?.("create", e);
      } finally {
        this.#inflight.set(k, (this.#inflight.get(k) ?? 1) - 1);
      }
    });
    for (const c of creates) {
      this.#pending.add(c);
      void c.finally(() => this.#pending.delete(c));
    }
    await Promise.all(creates);
    return started;
  }

  /** Destroys idle sandboxes past the idle TTL, and every one of a key beyond the current K. */
  async reap(): Promise<number> {
    const now = this.#now();
    const ttl = this.#o.idleMs();
    const cap = this.#o.size();
    const doomed: SandboxHandle[] = [];
    for (const [k, list] of this.#idle) {
      list.sort((a, b) => a.at - b.at);
      const keep: Entry[] = [];
      for (const e of list) {
        if (now - e.at >= ttl) doomed.push(e.handle);
        else keep.push(e);
      }
      while (keep.length > cap) doomed.push((keep.shift() as Entry).handle);
      this.#idle.set(k, keep);
    }
    await Promise.all(doomed.map((h) => this.#destroy(h)));
    return doomed.length;
  }

  /**
   * Destroys everything: a drain or shutdown. It closes the pool, waits for creates in flight and
   * destroys what they produce, so no sandbox is left running. Later refills create nothing.
   */
  async drain(): Promise<void> {
    this.#closed = true;
    const all = [...this.#idle.values()].flat();
    this.#idle.clear();
    await Promise.all(all.map((e) => this.#destroy(e.handle)));
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }
}
