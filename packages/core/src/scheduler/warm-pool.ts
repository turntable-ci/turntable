// The warm pool (#832, design in docs/design/sandbox-reuse.mdx). While a project has queued jobs it
// keeps up to K pre-created sandboxes per (snapshot, class, egress) key, so a claimed job takes one
// instead of waiting for `provider.create`. It never reuses a sandbox: a sandbox leaves the pool
// once, for one attempt, and is destroyed with that attempt like any other. A sandbox that nobody
// takes within the idle TTL is destroyed. K is 0 by default, which turns the pool off.
//
// Only a sandbox made for `none` or `open` egress is pooled. `deny-all-except-proxy` needs a
// per-attempt proxy credential and address at create, so it always creates fresh.
import type { Provider, SandboxHandle, SandboxSpec } from "@turntable/provider-sdk";

export type WarmKey = { snapshot: string; sizeClass: string; egress: "none" | "open" };

export const keyString = (k: WarmKey): string =>
  JSON.stringify([k.snapshot, k.sizeClass, k.egress]);

/** A label that marks a sandbox as pooled and not yet owned by an attempt. */
export const WARM_LABEL = "turntable.warm";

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
  #seq = 0;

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
   * here: it labels it with its attempt, and destroys it with the attempt.
   */
  take(key: WarmKey): SandboxHandle | undefined {
    const list = this.#idle.get(keyString(key));
    const e = list?.pop();
    return e?.handle;
  }

  /**
   * Brings the key up to K while `queued` jobs wait: at most min(K, queued) are held or being made.
   * With K of 0 or nothing queued it creates nothing. Returns how many creates it started.
   */
  async refill(key: WarmKey, queued: number): Promise<number> {
    const k = keyString(key);
    const want = Math.min(this.#o.size(), queued);
    const have = (this.#idle.get(k)?.length ?? 0) + (this.#inflight.get(k) ?? 0);
    const n = Math.max(0, want - have);
    if (n === 0) return 0;
    this.#inflight.set(k, (this.#inflight.get(k) ?? 0) + n);
    await Promise.all(
      Array.from({ length: n }, async () => {
        try {
          const name = `tt-warm-${Date.now().toString(36)}-${(this.#seq++).toString(36)}`;
          const handle = await this.#o.provider.create(this.#o.spec(key, name));
          const list = this.#idle.get(k) ?? [];
          list.push({ handle, at: this.#now() });
          this.#idle.set(k, list);
        } catch (e) {
          this.#o.onError?.("create", e);
        } finally {
          this.#inflight.set(k, (this.#inflight.get(k) ?? 1) - 1);
        }
      }),
    );
    return n;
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
    await Promise.all(
      doomed.map((h) =>
        this.#o.provider.destroy(h.id).catch((e) => this.#o.onError?.("destroy", e)),
      ),
    );
    return doomed.length;
  }

  /** Destroys everything: a drain or shutdown. */
  async drain(): Promise<void> {
    const all = [...this.#idle.values()].flat();
    this.#idle.clear();
    await Promise.all(
      all.map((e) =>
        this.#o.provider.destroy(e.handle.id).catch((er) => this.#o.onError?.("destroy", er)),
      ),
    );
  }
}
