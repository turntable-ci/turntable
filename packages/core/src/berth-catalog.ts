// What Turntable knows about each compute provider, from the berth catalog (#866). The data is a
// snapshot taken by scripts/berth-snapshot.ts and embedded here as JSON: nothing is fetched at run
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

/**
 * Docker is not in berth yet, so it is described here. This record is replaced by the berth entry
 * when berth#30 lands (then add `docker` to BERTH_IDS in scripts/berth-snapshot.ts and delete it).
 * Its icon is simple-icons, CC0, kept in the UI. It needs no credential.
 */
const DOCKER_FALLBACK: BerthProvider = {
  id: "docker",
  name: "Docker",
  website: "https://www.docker.com",
  docs: "https://docs.docker.com/engine/",
  pricingUrl: "",
  description: "Containers on the Docker engine of this host. The host's own socket is the access.",
  auth: [],
};

const FROM_SNAPSHOT = snapshot.providers as unknown as Record<string, BerthProvider>;

/** The berth sha the snapshot was taken at. */
export const BERTH_SHA: string = snapshot.berthSha;

/** The catalog record of a provider kind, or undefined for a kind berth does not know. */
export function berthProvider(kind: string): BerthProvider | undefined {
  if (Object.hasOwn(FROM_SNAPSHOT, kind)) return FROM_SNAPSHOT[kind];
  return kind === "docker" ? DOCKER_FALLBACK : undefined;
}
