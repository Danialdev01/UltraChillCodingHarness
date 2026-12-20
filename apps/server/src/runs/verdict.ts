import { posix } from "node:path";
import { MIN_CRITERION_THRESHOLD, RunVerdictInput, type RunCriterion } from "@ucch/protocol";

/**
 * `run_feature_verdict` as the harness takes it (plan15 L5b). The
 * evaluator's word is not enough on its own: a criterion below its
 * threshold fails the feature whatever the verdict says, and a pass is
 * refused unless every criterion cites evidence that resolves -- a command
 * output the harness captured with exit code 0, or a screenshot or
 * recording made during this evaluation.
 */

/** Where the browser tools save what they capture; the person's attachments do not count. */
const CAPTURE_DIRS = [".agent/session/shots/", ".agent/session/videos/", ".agent/session/motion/", ".agent/session/designs/"];
const OUTPUT_ID = /^out_[a-z2-7]{10}$/;

export interface EvidenceResolver {
  /** A captured output of the evaluator's session, with how its command exited; null when it is not this session's. */
  output(id: string): Promise<{ exitCode: number | null; title: string } | null>;
  /** A file in the work tree, with when it was last written; null when there is none. */
  file(path: string): Promise<{ modifiedAt: Date } | null>;
  /** The evaluation's start: files older than this were not made by it. */
  since: Date;
}

export interface CheckedVerdict {
  featureId: string;
  verdict: "pass" | "fail";
  criteria: RunCriterion[];
  repro: string;
  /** The criteria scored below their threshold. */
  below: string[];
  /** The evaluator said pass, and a threshold turned it into a fail. */
  downgraded: boolean;
}

/** One evidence id: why it does not resolve, or null when it does. */
async function unresolved(id: string, evidence: EvidenceResolver): Promise<string | null> {
  if (id.startsWith("out_")) {
    if (!OUTPUT_ID.test(id)) return `${id} is not an output id`;
    const output = await evidence.output(id);
    if (!output) return `${id} is not an output of this evaluation`;
    if (output.exitCode === null) return `${id} has no recorded exit code: run the command with run_evidence_command`;
    if (output.exitCode !== 0) return `${id} (\`${output.title}\`) exited ${output.exitCode}`;
    return null;
  }
  const path = posix.normalize(id.replace(/^\.\//, ""));
  if (path.startsWith("..") || path.startsWith("/") || !CAPTURE_DIRS.some((dir) => path.startsWith(dir))) {
    return `${id} is neither an out_… id nor a screenshot or recording under .agent/session/`;
  }
  const file = await evidence.file(path);
  if (!file) return `${id} does not exist`;
  if (file.modifiedAt.getTime() < evidence.since.getTime() - 1_000) return `${id} was made before this evaluation began`;
  return null;
}

/**
 * Checks a verdict. An error goes back to the evaluator, which can gather
 * the evidence and call again; nothing is recorded until a call passes.
 */
export async function checkVerdict(
  args: unknown,
  expected: { featureIds: readonly string[] },
  evidence: EvidenceResolver,
): Promise<{ ok: true; verdict: CheckedVerdict } | { ok: false; error: string }> {
  const parsed = RunVerdictInput.safeParse(args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `the verdict does not fit: ${issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "invalid"}` };
  }
  const input = parsed.data;
  if (!expected.featureIds.includes(input.featureId)) {
    return { ok: false, error: `this evaluation is of ${expected.featureIds.join(", ")}, not ${input.featureId}` };
  }
  const criteria = input.criteria.map((criterion) => ({ ...criterion, threshold: Math.max(criterion.threshold, MIN_CRITERION_THRESHOLD) }));
  const below = criteria.filter((criterion) => criterion.score < criterion.threshold).map((criterion) => `${criterion.name} ${criterion.score}/${criterion.threshold}`);
  const verdict = input.verdict === "pass" && below.length === 0 ? "pass" : "fail";
  const repro = input.repro?.trim() ?? "";

  if (verdict === "fail") {
    if (input.verdict === "fail" && !repro) return { ok: false, error: "a fail needs a repro: how the generator can see what is wrong" };
    const reason = below.length ? `Below threshold: ${below.join(", ")}.` : "";
    return {
      ok: true,
      verdict: { featureId: input.featureId, verdict, criteria, repro: [repro, reason].filter(Boolean).join("\n"), below, downgraded: input.verdict === "pass" },
    };
  }

  const problems: string[] = [];
  for (const criterion of criteria) {
    if (criterion.evidence.length === 0) {
      problems.push(`${criterion.name} cites no evidence`);
      continue;
    }
    for (const id of criterion.evidence) {
      const why = await unresolved(id, evidence);
      if (why) problems.push(`${criterion.name}: ${why}`);
    }
  }
  if (problems.length > 0) {
    return { ok: false, error: `a pass must rest on evidence from this evaluation, and some does not resolve:\n- ${problems.join("\n- ")}` };
  }
  return { ok: true, verdict: { featureId: input.featureId, verdict, criteria, repro, below, downgraded: false } };
}
