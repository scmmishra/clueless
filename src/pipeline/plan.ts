import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runSession, type SessionLimits, type SessionProfile } from "../agent.ts";
import { git } from "../git.ts";
import { loadPlanPrompt } from "../prompts.ts";
import {
  ConditionalLensSchema,
  ReviewPlanModelSchema,
  SecurityFocusSchema,
  type ConditionalLensId,
  type PullRequestRef,
  type ReviewPlan,
  type ReviewPlanModel,
  type SecurityFocusId,
  type Slice,
} from "../schema.ts";
import { describeChange } from "./context.ts";
import type { ChangedFile, PreparedReview } from "./prepare.ts";
import type { PullRequest } from "./pull-request.ts";

export const PLAN_SESSION = "plan";
// Relative to the snapshot root. Each slice's reviewers read their part of the diff from here.
export const SLICE_DIFFS_DIR = ".clueless/slices";

const PLAN_LIMITS: SessionLimits = { maxTurns: 40, maxBudgetUsd: 3, timeoutMs: 10 * 60_000 };

// Files where repos keep rules for contributors and agents. The plan turns them into constraints.
const REPO_GUIDANCE_FILES = ["CLAUDE.md", "AGENTS.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
// Keeps one long contributing guide from crowding out the diff. It is about 4k tokens.
const MAX_GUIDANCE_CHARS = 16_000;

const FALLBACK_SLICE_ID = "slice";
const ALL_SLICE = { id: "all", name: "All changes", summary: "All changed files in this branch." };
const OTHER_SLICE = { id: "other", name: "Other changes", summary: "Changed files not assigned to another slice." };

export type RepoGuidance = { path: string; content: string };

// The author's own description of the change, from --intent or the branch's pull request.
export type AuthorDescription = {
  text: string;
  // Set when the text is the pull request's title and body.
  pullRequest?: PullRequest;
};

export function descriptionFromPullRequest(pullRequest: PullRequest): AuthorDescription {
  return { text: [pullRequest.title, pullRequest.body.trim()].filter(Boolean).join("\n\n"), pullRequest };
}

export function pullRequestRef(description: AuthorDescription | undefined): PullRequestRef | undefined {
  const pr = description?.pullRequest;
  return pr && { number: pr.number, url: pr.url, headCommit: pr.headRefOid };
}

// Lines that put the author's description before the change.
export function describeAuthor(prepared: PreparedReview, description: AuthorDescription): string[] {
  const pr = description.pullRequest;
  const source = pr ? `in pull request #${pr.number}` : "as follows";
  const stale =
    pr && pr.headRefOid !== prepared.refs.currentCommit
      ? [`The pull request's head is ${pr.headRefOid}, not the reviewed commit. The description may describe an older version.`]
      : [];
  return [
    `The author describes the change ${source}. Requirements from this description are stated.`,
    ...stale,
    "<author_description>",
    description.text,
    "</author_description>",
  ];
}

export type PlanPromptOptions = {
  description?: AuthorDescription;
  repoGuidance?: RepoGuidance[];
  diff?: string;
};

export type PlanOptions = PlanPromptOptions & { profile?: SessionProfile };

// The id becomes a file name under SLICE_DIFFS_DIR, so it keeps only [a-z0-9-].
export function slugifySliceId(raw: string, used: Set<string>): string {
  const base =
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || FALLBACK_SLICE_ID;
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
  used.add(id);
  return id;
}

const CONDITIONAL_LENS_ORDER: readonly ConditionalLensId[] = ConditionalLensSchema.options;
const SECURITY_FOCUS_ORDER: readonly SecurityFocusId[] = SecurityFocusSchema.options;

function normalizeList<T extends string>(raw: readonly string[] | undefined, order: readonly T[]): T[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const picked = new Set(raw);
  const valid = order.filter((id) => picked.has(id));
  return valid.length > 0 ? valid : undefined;
}

function wholeBranchSlice(paths: string[]): Slice {
  return { ...ALL_SLICE, files: paths, contextFiles: [] };
}

// The model may invent paths, repeat them, or leave files out. Every changed file must reach a reviewer
// or be knowingly set aside, so Clueless repairs the plan instead of trusting it.
export function reconcilePlan(raw: ReviewPlanModel, changedFiles: ChangedFile[]): ReviewPlanModel {
  const changed = changedFiles.map((file) => file.path);
  const known = new Set(changed);
  const keep = (paths: string[], skip = new Set<string>()) => [...new Set(paths)].filter((path) => known.has(path) && !skip.has(path));

  const used = new Set<string>();
  // Each file's lens tasks run once, in the first slice that lists it. A later slice that lists it too reads it as
  // context.
  const owned = new Set<string>();
  const slices: Slice[] = [];
  for (const slice of raw.slices) {
    const files = keep(slice.files, owned);
    if (files.length === 0) continue;
    for (const path of files) owned.add(path);
    const contextFiles = keep([...slice.files, ...slice.contextFiles], new Set(files));
    const securityFocus = normalizeList(slice.securityFocus, SECURITY_FOCUS_ORDER);
    // Any slice tagged with securityFocus also activates the security lens.
    const rawExtraLenses = securityFocus ? [...(slice.extraLenses ?? []), "security"] : slice.extraLenses;
    const extraLenses = normalizeList(rawExtraLenses, CONDITIONAL_LENS_ORDER);
    const { extraLenses: _ignoredLenses, securityFocus: _ignoredFocus, ...rest } = slice;
    slices.push({
      ...rest,
      id: slugifySliceId(slice.id, used),
      files,
      contextFiles,
      ...(extraLenses ? { extraLenses } : {}),
      ...(securityFocus ? { securityFocus } : {}),
    });
  }
  const nonProductionFiles = keep(raw.nonProductionFiles);

  // A branch of only tests or docs still gets reviewed.
  if (slices.length === 0) {
    return { ...raw, slices: changed.length > 0 ? [wholeBranchSlice(changed)] : [], nonProductionFiles };
  }

  const covered = new Set([...slices.flatMap((slice) => [...slice.files, ...slice.contextFiles]), ...nonProductionFiles]);
  const omitted = changed.filter((path) => !covered.has(path));
  if (omitted.length > 0) {
    const [only] = slices;
    if (slices.length === 1 && only) only.files.push(...omitted);
    else slices.push({ ...OTHER_SLICE, id: slugifySliceId(OTHER_SLICE.id, used), files: omitted, contextFiles: [] });
  }
  return { ...raw, slices, nonProductionFiles };
}

// One slice reads the branch diff, so it needs no file of its own.
export async function writeSliceDiffs(prepared: PreparedReview, slices: Slice[]): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  if (slices.length <= 1) return paths;
  const previous = new Map(prepared.changedFiles.flatMap((file) => (file.previousPath ? [[file.path, file.previousPath]] : [])));
  const { mergeBase, currentCommit } = prepared.refs;
  for (const slice of slices) {
    // A rename needs both sides, or git shows it as an added file.
    const files = [...slice.files, ...slice.contextFiles].flatMap((path) => {
      const old = previous.get(path);
      return old ? [old, path] : [path];
    });
    // Paths can contain glob characters like [id].ts, so match them literally.
    const diff = await git(prepared.repoPath, [
      "--literal-pathspecs",
      "diff",
      "-M",
      "--no-color",
      "--no-ext-diff",
      mergeBase,
      currentCommit,
      "--",
      ...files,
    ]);
    const relative = `${SLICE_DIFFS_DIR}/${slice.id}.diff`;
    const target = join(prepared.snapshot.dir, relative);
    await mkdir(dirname(target), { recursive: true });
    await Bun.write(target, diff);
    paths.set(slice.id, relative);
  }
  return paths;
}

export async function loadRepoGuidance(dir: string): Promise<RepoGuidance[]> {
  const guidance: RepoGuidance[] = [];
  for (const path of REPO_GUIDANCE_FILES) {
    const file = Bun.file(join(dir, path));
    if (!(await file.exists())) continue;
    const content = await file.text();
    guidance.push({
      path,
      content:
        content.length > MAX_GUIDANCE_CHARS
          ? `${content.slice(0, MAX_GUIDANCE_CHARS)}\n[truncated. Read the full file in the snapshot.]`
          : content,
    });
  }
  return guidance;
}

// The plan session's prompts. The same prompts on the same model give a plan that can be reused.
export function planPrompts(prepared: PreparedReview, options: PlanPromptOptions = {}) {
  const guidance = (options.repoGuidance ?? []).flatMap((file) => [
    `<repo_guidance path="${file.path}">`,
    file.content.trimEnd(),
    "</repo_guidance>",
    "",
  ]);
  const author = options.description ? [...describeAuthor(prepared, options.description), ""] : [];
  const prompt = [...author, ...guidance, describeChange(prepared, options.diff)].join("\n");
  return { systemPrompt: loadPlanPrompt(), prompt };
}

export async function planReview(prepared: PreparedReview, options: PlanOptions = {}): Promise<ReviewPlan> {
  const { output } = await runSession({
    name: PLAN_SESSION,
    ...planPrompts(prepared, { ...options, repoGuidance: options.repoGuidance ?? (await loadRepoGuidance(prepared.snapshot.dir)) }),
    schema: ReviewPlanModelSchema,
    effort: "medium",
    limits: PLAN_LIMITS,
    profile: options.profile,
    readableDir: prepared.snapshot.dir,
  });
  const pullRequest = pullRequestRef(options.description);
  return {
    ...reconcilePlan(output, prepared.changedFiles),
    userSupplied: Boolean(options.description),
    ...(pullRequest ? { pullRequest } : {}),
  };
}

// Used when the plan session fails. Reviewers still see every changed file in one slice.
export function planFromAuthor(prepared: PreparedReview, description?: AuthorDescription): ReviewPlan {
  const changed = prepared.changedFiles.map((file) => file.path);
  const pullRequest = pullRequestRef(description);
  return {
    outcome: description?.text ?? "Unknown. The plan session failed. Infer the outcome from the diff and commits.",
    requirements: [],
    authorDesign: [],
    constraints: [],
    slices: changed.length > 0 ? [wholeBranchSlice(changed)] : [],
    nonProductionFiles: [],
    crossSliceNotes: [],
    userSupplied: Boolean(description),
    ...(pullRequest ? { pullRequest } : {}),
  };
}
