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
