// What Turntable knows about each compute provider, from the berth catalog (#866). The data is a
// snapshot taken by scripts/berth-snapshot.sh and embedded here as JSON: nothing is fetched at run
// time. The provider kind is the berth id.
import snapshot from "./berth-catalog.json";

export interface BerthAuthField {
  name: string;
  env?: string;
  secret: boolean;
  required: boolean;
  description: string;
  default?: string;
}

export interface BerthAuthMethod {
  id: string;
  kind: string;
  label: string;
  default?: boolean;
  docsUrl: string;
  fields: BerthAuthField[];
}

export interface BerthProvider {
  id: string;
  name: string;
  website: string;
  docs: string;
  pricingUrl: string;
  description: string;
  auth: BerthAuthMethod[];
}

const FROM_SNAPSHOT: Record<string, BerthProvider> = Object.fromEntries(
  (snapshot.providers as unknown as { meta: BerthProvider }[]).map((p) => [p.meta.id, p.meta]),
);

/** The berth sha the snapshot was taken at. */
export const BERTH_SHA: string = snapshot.berthSha;

/** The catalog record of a provider kind, or undefined for a kind berth does not know. */
export function berthProvider(kind: string): BerthProvider | undefined {
  return Object.hasOwn(FROM_SNAPSHOT, kind) ? FROM_SNAPSHOT[kind] : undefined;
}

interface CatalogRate {
  dimension: string;
  unit: string;
  usd: number;
  raw?: { unit?: string };
}
interface CatalogType {
  id: string;
  vcpu?: { min: number };
  memoryMiB?: { min: number };
  diskGiB?: { min: number };
  price?: { rates: CatalogRate[] };
}

const TYPES: Record<string, CatalogType[]> = Object.fromEntries(
  (snapshot.providers as unknown as { meta: { id: string }; types: CatalogType[] }[]).map((p) => [
    p.meta.id,
    p.types ?? [],
  ]),
);

/** The resources a sandbox ran with; a missing figure falls back to the priced type's minimum. */
export interface PricedSize {
  cpus?: number | null;
  memoryMb?: number | null;
  diskGb?: number | null;
}

/** The berth type id a sandbox on `provider` is priced as: `container` when priced, else the first priced type. */
export function pricedTypeId(provider: string): string | null {
  const priced = (Object.hasOwn(TYPES, provider) ? TYPES[provider]! : []).filter(
    (t) => (t.price?.rates.length ?? 0) > 0,
  );
  return (priced.find((t) => t.id === "container") ?? priced[0])?.id ?? null;
}

/**
 * An estimate, in micro-USD, of `wallMs` of a sandbox of `size` on `provider`, from the rates of
 * the provider's priced container type (see `pricedTypeId`). A size the job did not record falls
 * back to that type's minimum. Null when the catalog has no price for the provider (Docker, an
 * unknown kind). Per-hour rates only; a rate in another unit is ignored.
 */
export function estimateCostMicroUsd(
  provider: string,
  size: PricedSize,
  wallMs: number,
): number | null {
  const id = pricedTypeId(provider);
  const t = id === null ? undefined : TYPES[provider]!.find((x) => x.id === id);
  if (!t?.price) return null;
  const hours = Math.max(0, wallMs) / 3_600_000;
  let usd = 0;
  for (const r of t.price.rates) {
    let qty: number | undefined;
    if (r.unit === "per-vcpu-hour") qty = size.cpus ?? t.vcpu?.min;
    else if (r.unit === "per-gib-hour" && r.dimension === "memory")
      qty = size.memoryMb ? size.memoryMb / 1024 : t.memoryMiB ? t.memoryMiB.min / 1024 : undefined;
    else if (r.unit === "per-gib-hour" && r.dimension === "disk") {
      const free = Number(/first (\d+) GiB free/.exec(r.raw?.unit ?? "")?.[1] ?? 0);
      const disk = size.diskGb ?? t.diskGiB?.min;
      qty = disk === undefined ? undefined : Math.max(0, disk - free);
    }
    if (qty !== undefined) usd += qty * r.usd * hours;
  }
  return Math.round(usd * 1_000_000);
}
