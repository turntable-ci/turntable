// The release setup wizard (#1045): one guided flow per project, in the order the lane needs,
// ending in a review with a dry-run readiness check and ONE passkey confirmation for the whole
// batch, bound by the server to the plan's digest. Org and project are the page's own (the org is
// implied, the project is a picker); credential values are asked only after their target is
// declared and live in this component only until the call is made. An agent's proposal opens here
// from its approval link and goes straight to the review.
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { getBackend } from "@/api";
import type { LaneSetupPlan, LaneSetupReview } from "@/api/types";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useOrgs, useProjects, useWhoami } from "@/lib/directory";
import {
  canConfigureLane,
  credentialNames,
  fingerprintOf,
  planFromDraft,
  planFromFragment,
  runLaneWrite,
  setupApplyInput,
  type SetupDraft,
} from "@/lib/release-lane";
import { signWithPasskey } from "@/lib/webauthn";
import {
  field,
  KIND_FIELDS,
  KINDS,
  Outcome,
  ProjectPicker,
  Section,
  Text,
} from "./release-lane-page";

export const STEPS = [
  "Repository",
  "Signing",
  "Targets",
  "Credentials",
  "Co-signing keys",
  "Review",
] as const;

const EMPTY: SetupDraft = {
  repo: "",
  keyName: "release",
  createKey: true,
  environment: "",
  refs: "",
  targets: [],
  cosign: [],
};

/** What a plan will do, in words, for the review. No value is ever part of it. */
export function PlanSummary({ plan }: { plan: LaneSetupPlan }) {
  return (
    <ul className="grid gap-1 text-xs" data-testid="plan-summary">
      <li>
        Project:{" "}
        <span className="font-mono">
          {plan.org}/{plan.project}
        </span>
      </li>
      <li>
        Pinned repository: <span className="font-mono">{plan.repo ?? "unchanged"}</span>
      </li>
      <li>
        Signing key:{" "}
        <span className="font-mono">
          {plan.signing
            ? `builtin:${plan.signing.key_name}${plan.signing.create_key ? " (created if absent)" : ""}`
            : "unchanged"}
        </span>
      </li>
      {plan.targets.map((t) => (
        <li key={String(t.key)}>
          Publish target <span className="font-mono">{String(t.key)}</span> ({String(t.kind)})
        </li>
      ))}
      {plan.cosign_keys.map((k) => (
        <li key={String(k.name)}>
          Co-signing key <span className="font-mono">{String(k.name)}</span>
        </li>
      ))}
      {plan.secrets.map((n) => (
        <li key={n}>
          Credential <span className="font-mono">{n}</span> (value typed below, never shown again)
        </li>
      ))}
    </ul>
  );
}

/** The checks of a dry run, and the enrol prompt when the person has no approver passkey. */
export function ReviewView({
  review,
  org,
  digestNote,
  enrol,
}: {
  review: LaneSetupReview;
  org: string;
  digestNote: string | null;
  /** The action that opens the passkey enrolment (a router link on the page). */
  enrol: ReactNode;
}) {
  return (
    <div className="grid gap-2 text-xs">
      <ul>
        {review.checks.map((c) => (
          <li key={c.name} className={c.ok ? "text-st-success" : "text-st-failure"}>
            {c.ok ? "Ready" : "Not ready"}: {c.name}. <span className="text-dim">{c.detail}</span>
          </li>
        ))}
      </ul>
      {review.approverPasskey ? null : (
        <p role="alert" className="text-st-failure">
          You need an approver passkey in {org} to confirm this. {enrol}.
        </p>
      )}
      <p>
        Plan digest: <span className="break-all font-mono">{review.planDigest}</span>
      </p>
      {digestNote ? (
        <p role="alert" className="text-st-failure">
          {digestNote}
        </p>
      ) : null}
    </div>
  );
}

export function NextSteps({ org, keyid }: { org: string; keyid: string | null }) {
  return (
    <Section title="Next steps">
      {keyid ? (
        <p className="text-xs">
          Record the signing key id and fingerprint where the server cannot edit them:
          <br />
          <span className="break-all font-mono">{keyid}</span>
          <br />
          <span className="break-all font-mono">{fingerprintOf(keyid)}</span>
        </p>
      ) : null}
      <ol className="list-decimal pl-5 text-xs">
        <li>
          Mint a release-operator token on the{" "}
          <Link to="/$org/-/tokens" params={{ org }} className="underline">
            API tokens
          </Link>{" "}
          page for whoever starts releases.
        </li>
        <li>
          Tag a release commit (for example v1.0.0) on a release ref and let its workflow run.
        </li>
        <li>
          Do a dry run first: call <span className="font-mono">request_release</span> and read the
          result with <span className="font-mono">get_release_request</span>. An approver confirms
          it with their passkey before anything is signed or published.
        </li>
      </ol>
    </Section>
  );
}

export function ReleaseSetupPage() {
  const who = useWhoami();
  const orgs = useOrgs();
  const org = orgs.data?.find((o) => o.slug === who.data?.org);
  const projects = useProjects(org?.id ?? null);
  const [picked, setPicked] = useState("");
  const proposal = useMemo(
    () => (typeof window === "undefined" ? null : planFromFragment(window.location.hash)),
    [],
  );
  if (!who.data) return <Skeleton className="mx-auto mt-8 h-40 w-full max-w-3xl" />;
  if (!canConfigureLane(who.data)) {
    return (
      <EmptyState title="Not available">
        The release setup is done by the owners of this org.
      </EmptyState>
    );
  }
  const list = projects.data ?? [];
  const project = proposal
    ? proposal.plan.project
    : list.some((p) => p.slug === picked)
      ? picked
      : (list[0]?.slug ?? "");
  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-16 pt-6 sm:px-5">
      <h1 className="text-xl font-semibold tracking-tight">Release setup</h1>
      <p className="mt-0.5 text-sm text-dim">
        Set up a project's first release for {who.data.org}, in order. Nothing is written until the
        review, where one passkey confirmation applies the whole batch.
      </p>
      {proposal ? (
        <p className="mt-2 text-xs text-dim">
          This plan was proposed by an agent. Check it against what you expect: only you can apply
          it, and you type any credential values here.
        </p>
      ) : (
        <div className="mt-4 max-w-xs">
          <ProjectPicker projects={list} value={project} onChange={setPicked} />
        </div>
      )}
      {project || proposal ? (
        <Wizard
          key={project}
          org={who.data.org}
          project={project}
          repoDefault={list.find((p) => p.slug === project)?.repo ?? ""}
          proposal={proposal}
        />
      ) : (
        <EmptyState title="No projects">Add a project before setting up its release.</EmptyState>
      )}
    </div>
  );
}

function Wizard({
  org,
  project,
  repoDefault,
  proposal,
}: {
  org: string;
  project: string;
  repoDefault: string;
  proposal: { plan: LaneSetupPlan; digest: string | null } | null;
}) {
  const { api } = getBackend();
  const [step, setStep] = useState<number>(proposal ? STEPS.length - 1 : 0);
  const [draft, setDraft] = useState<SetupDraft>({ ...EMPTY, repo: repoDefault });
  const [values, setValues] = useState<Record<string, string>>({});
  const [plan, setPlan] = useState<LaneSetupPlan | null>(proposal?.plan ?? null);
  const [review, setReview] = useState<LaneSetupReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ applied: string[]; keyid: string | null } | null>(null);
  const set = (p: Partial<SetupDraft>) => setDraft((d) => ({ ...d, ...p }));
  const names = proposal ? proposal.plan.secrets : credentialNames(draft.targets);

  // Entering the review builds the plan once (its expiry is part of its digest) and dry-runs it.
  useEffect(() => {
    if (step !== STEPS.length - 1 || done) return;
    const p = proposal ? proposal.plan : planFromDraft(draft, { org, project }, Date.now());
    setPlan(p);
    setReview(null);
    setError(null);
    let live = true;
    api.laneSetupReview({ targetOrg: org, targetProject: project, plan: p }).then(
      (r) => live && setReview(r),
      (e: unknown) => live && setError(e instanceof Error ? e.message : "The review failed."),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const allValues = names.every((n) => (values[n] ?? "") !== "");
  const digestNote =
    review && proposal?.digest && proposal.digest !== review.planDigest
      ? "The digest of this plan differs from the one in the link: do not confirm it."
      : null;
  const apply = async () => {
    if (!plan || !review) return;
    const sent = values;
    setBusy(true);
    setError(null);
    // Cleared at once: the values live in this component only until the call is made.
    setValues({});
    try {
      const out = await runLaneWrite(
        api,
        signWithPasskey,
        "release_setup_apply",
        setupApplyInput(plan, review.planDigest, sent),
      );
      setDone({
        applied: (out.applied as string[]) ?? [],
        keyid: (out.keyid as string | null) ?? null,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "The setup was refused.");
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <>
        <Section title="Applied">
          <ul className="list-disc pl-5 text-xs">
            {done.applied.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </Section>
        <NextSteps org={org} keyid={done.keyid} />
      </>
    );
  }

  return (
    <>
      <ol className="mt-4 flex flex-wrap gap-2 text-xs" aria-label="Steps">
        {STEPS.map((s, i) => (
          <li
            key={s}
            className={i === step ? "font-semibold" : i < step ? "text-dim" : "text-faint"}
            aria-current={i === step ? "step" : undefined}
          >
            {i + 1}. {s}
          </li>
        ))}
      </ol>
      {step === 0 && (
        <Section
          title="Repository"
          hint="The one repository this project releases from, prefilled from its binding."
        >
          <Text
            label="Repository"
            value={draft.repo}
            onChange={(v) => set({ repo: v })}
            placeholder="owner/name"
          />
        </Section>
      )}
      {step === 1 && (
        <Section
          title="Signing"
          hint="A key created inside the lane, or an existing one by name. You will see its id and fingerprint to record."
        >
          <Text label="Key name" value={draft.keyName} onChange={(v) => set({ keyName: v })} />
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={draft.createKey}
              onChange={(e) => set({ createKey: e.target.checked })}
            />
            Create the key if the lane does not hold it (an existing key is never replaced)
          </label>
          <Text
            label="Approval environment (default release)"
            value={draft.environment}
            onChange={(v) => set({ environment: v })}
          />
          <Text
            label="Release refs (comma separated, default refs/tags/v*)"
            value={draft.refs}
            onChange={(v) => set({ refs: v })}
          />
        </Section>
      )}
      {step === 2 && <TargetsStep draft={draft} set={set} />}
      {step === 3 && (
        <Section
          title="Credentials"
          hint="Asked only for the secrets your targets name, now that they are declared. Write-only: sealed in the lane and never shown again."
        >
          {names.length === 0 ? <p className="text-xs">No target needs a credential.</p> : null}
          {names.map((n) => (
            <label key={n} className={field}>
              {n}
              <Input
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={values[n] ?? ""}
                onChange={(e) => setValues((v) => ({ ...v, [n]: e.target.value }))}
              />
            </label>
          ))}
        </Section>
      )}
      {step === 4 && <CosignStep draft={draft} set={set} />}
      {step === STEPS.length - 1 && (
        <Section title="Review" hint="Everything that will be written, and what is ready.">
          {plan ? <PlanSummary plan={plan} /> : null}
          {proposal
            ? names.map((n) => (
                <label key={n} className={field}>
                  Value of {n}
                  <Input
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    value={values[n] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [n]: e.target.value }))}
                  />
                </label>
              ))
            : null}
          {review ? (
            <ReviewView
              review={review}
              org={org}
              digestNote={digestNote}
              enrol={
                <Link to="/$org/-/approvers" params={{ org }} className="underline">
                  Enrol one
                </Link>
              }
            />
          ) : error ? null : (
            <Skeleton className="h-16 w-full" />
          )}
          <Outcome error={error} notice={null} />
          <div>
            <Button
              size="sm"
              disabled={
                busy || !review || !review.approverPasskey || !allValues || digestNote !== null
              }
              onClick={() => void apply()}
            >
              Confirm with passkey and apply everything
            </Button>
          </div>
        </Section>
      )}
      <div className="mt-4 flex gap-2">
        {step > 0 && !proposal ? (
          <Button size="sm" variant="secondary" onClick={() => setStep(step - 1)}>
            Back
          </Button>
        ) : null}
        {step < STEPS.length - 1 ? (
          <Button size="sm" onClick={() => setStep(step + 1)}>
            {step === 4 ? "Review" : "Next"}
          </Button>
        ) : null}
      </div>
    </>
  );
}

function TargetsStep({ draft, set }: { draft: SetupDraft; set: (p: Partial<SetupDraft>) => void }) {
  const [key, setKey] = useState("");
  const [kind, setKind] = useState<(typeof KINDS)[number]>("npm");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [accept, setAccept] = useState(false);
  return (
    <Section
      title="Targets"
      hint="Where a release is published (optional: none signs and publishes nothing)."
    >
      <ul className="text-xs">
        {draft.targets.map((t) => (
          <li key={t.key} className="flex items-center gap-2">
            <span className="font-mono">{t.key}</span> {t.kind}
            <Button
              size="xs"
              variant="destructive"
              onClick={() => set({ targets: draft.targets.filter((x) => x.key !== t.key) })}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <div className="grid gap-3 sm:grid-cols-2">
        <Text label="Target key" value={key} onChange={setKey} placeholder="npm" />
        <label className={field}>
          Kind
          <select
            className="h-9 rounded-md border border-line-strong bg-surface px-2 text-sm text-foreground"
            value={kind}
            onChange={(e) => setKind(e.target.value as (typeof KINDS)[number])}
          >
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
          </select>
        </label>
        {KIND_FIELDS[kind].map(([k, label]) => (
          <Text
            key={k}
            label={label}
            value={fields[k] ?? ""}
            onChange={(v) => setFields((f) => ({ ...f, [k]: v }))}
          />
        ))}
      </div>
      {kind === "npm" ? (
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} />I
          accept that publishing uses a long-lived registry token
        </label>
      ) : null}
      <div>
        <Button
          size="sm"
          variant="secondary"
          disabled={!key.trim()}
          onClick={() => {
            set({
              targets: [
                ...draft.targets.filter((t) => t.key !== key.trim()),
                { key: key.trim(), kind, fields, acceptLongLived: accept },
              ],
            });
            setKey("");
            setFields({});
          }}
        >
          Add target
        </Button>
      </div>
    </Section>
  );
}

function CosignStep({ draft, set }: { draft: SetupDraft; set: (p: Partial<SetupDraft>) => void }) {
  const [name, setName] = useState("");
  const [pem, setPem] = useState("");
  const [signs, setSigns] = useState("manifest.json");
  const [outputName, setOutputName] = useState("manifest.json.sig");
  const [manifest, setManifest] = useState(true);
  return (
    <Section
      title="Co-signing keys"
      hint="Optional: the public key your clients pin. The server computes its id on the review for you to compare."
    >
      <ul className="text-xs">
        {draft.cosign.map((k) => (
          <li key={k.name} className="flex items-center gap-2">
            <span className="font-mono">{k.name}</span>
            <Button
              size="xs"
              variant="destructive"
              onClick={() => set({ cosign: draft.cosign.filter((x) => x.name !== k.name) })}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <div className="grid gap-3 sm:grid-cols-2">
        <Text label="Key name" value={name} onChange={setName} placeholder="pinned" />
        <Text label="File it signs" value={signs} onChange={setSigns} />
        <Text label="Signature asset name" value={outputName} onChange={setOutputName} />
      </div>
      <label className={field}>
        Public key (PEM, ECDSA P-256)
        <textarea
          className="min-h-24 rounded-md border border-line-strong bg-surface p-2 font-mono text-xs text-foreground"
          value={pem}
          onChange={(e) => setPem(e.target.value)}
          spellCheck={false}
        />
      </label>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={manifest} onChange={(e) => setManifest(e.target.checked)} />
        The signed file is a manifest of binaries
      </label>
      <div>
        <Button
          size="sm"
          variant="secondary"
          disabled={!name.trim() || !pem.trim()}
          onClick={() => {
            set({
              cosign: [
                ...draft.cosign.filter((k) => k.name !== name.trim()),
                {
                  name: name.trim(),
                  publicKeyPem: pem,
                  signs,
                  outputName,
                  manifestBinaries: manifest,
                },
              ],
            });
            setName("");
            setPem("");
          }}
        >
          Add co-signing key
        </Button>
      </div>
    </Section>
  );
}
