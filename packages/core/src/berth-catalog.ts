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

/**
 * An estimate, in micro-USD, of `wallMs` of a sandbox on `provider`, from the catalog's price of
 * the matching container type (else the provider's first priced type) at its smallest size.
 * Null when the catalog has no price for the provider (Docker, an unknown kind). Per-hour rates
 * only; a rate in another unit is ignored.
 */
export function estimateCostMicroUsd(
  provider: string,
  containerType: string | null,
  wallMs: number,
): number | null {
  const types = Object.hasOwn(TYPES, provider) ? TYPES[provider]! : [];
  const priced = types.filter((t) => (t.price?.rates.length ?? 0) > 0);
  const t = priced.find((x) => x.id === containerType) ?? priced[0];
  if (!t?.price) return null;
  const hours = Math.max(0, wallMs) / 3_600_000;
  let usd = 0;
  for (const r of t.price.rates) {
    let qty: number | undefined;
    if (r.unit === "per-vcpu-hour") qty = t.vcpu?.min;
    else if (r.unit === "per-gib-hour" && r.dimension === "memory")
      qty = t.memoryMiB ? t.memoryMiB.min / 1024 : undefined;
    else if (r.unit === "per-gib-hour" && r.dimension === "disk") {
      const free = Number(/first (\d+) GiB free/.exec(r.raw?.unit ?? "")?.[1] ?? 0);
      qty = t.diskGiB ? Math.max(0, t.diskGiB.min - free) : undefined;
    }
    if (qty !== undefined) usd += qty * r.usd * hours;
  }
  return Math.round(usd * 1_000_000);
}
