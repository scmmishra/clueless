import { describe, expect, test } from "bun:test";
import {
  FEEDBACK_LABEL,
  FEEDBACK_REPO,
  MAX_COMMENT_LENGTH,
  postFeedback,
  renderComments,
  renderRecords,
  type FeedbackRun,
} from "../src/feedback.ts";
import type { GhRunner } from "../src/gh.ts";

function run(overrides: Partial<FeedbackRun> = {}): FeedbackRun {
  return {
    name: "brave-otter-k7m",
    repo: "chatwoot/chatwoot",
    branch: "feat/retire-gpt4-models",
    commit: "2ce2a977da",
    mergeBase: "61c9ef44af",
    pullRequest: 16266,
    only: [],
    clueless: "0.2.3",
    model: "claude-opus-5-5",
    effort: "medium",
    reach: "system",
    findings: [
      {
        number: 3,
        priority: "high",
        summary: 'Copilot\'s fallback_model "gpt-5.2" overrides the installation model.',
        raisedBy: ["contracts", "defects"],
        locations: ["enterprise/app/services/llm/base_ai_service.rb:57-62"],
        verdict: "real",
        note: "Verified in setup_model.",
      },
    ],
    ...overrides,
  };
}

describe("feedback records", () => {
  test("follow the fixed format", () => {
    expect(renderRecords([run()])).toBe(
      [
        'format: "clueless-feedback/1"',
        "runs:",
        "  - run:",
        '      name: "brave-otter-k7m"',
        '      repo: "chatwoot/chatwoot"',
        '      commit: "2ce2a977da"',
        '      merge_base: "61c9ef44af"',
        "      pull_request: 16266",
        "      only: []",
        '      clueless: "0.2.3"',
        '      model: "claude-opus-5-5"',
        '      effort: "medium"',
        '      reach: "system"',
        "    findings:",
        "      - number: 3",
        '        priority: "high"',
        '        raised_by: ["contracts","defects"]',
        '        summary: "Copilot\'s fallback_model \\"gpt-5.2\\" overrides the installation model."',
        '        locations: ["enterprise/app/services/llm/base_ai_service.rb:57-62"]',
        '        verdict: "real"',
        '        note: "Verified in setup_model."',
      ].join("\n"),
    );
  });

  test("YAML reads them back", () => {
    const parsed = Bun.YAML.parse(renderRecords([run(), run({ name: "calm-heron-x4p", only: ["generalists"] })])) as {
      runs: { run: { name: string; only: string[] }; findings: { summary: string }[] }[];
    };
    expect(parsed.runs.map((entry) => entry.run.name)).toEqual(["brave-otter-k7m", "calm-heron-x4p"]);
    expect(parsed.runs[1]?.run.only).toEqual(["generalists"]);
    expect(parsed.runs[0]?.findings[0]?.summary).toContain('"gpt-5.2"');
  });
});

describe("feedback comments", () => {
  test("one run includes its report", () => {
    const [comment] = renderComments([run({ report: "# Clueless review\n" })]);
    expect(comment).toContain("<summary>Report</summary>");
    expect(comment).toContain("- 3 · high · real:");
  });

  test("several runs leave the reports out", () => {
    const comments = renderComments([run({ report: "# Report A" }), run({ name: "calm-heron-x4p", report: "# Report B" })]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("2 runs · 2 labels");
    expect(comments[0]).not.toContain("<summary>Report</summary>");
  });

  test("a report too long for one comment goes in its own, cut to fit", () => {
    const comments = renderComments([run({ report: "x".repeat(MAX_COMMENT_LENGTH * 2) })]);
    expect(comments).toHaveLength(2);
    expect(comments[0]).not.toContain("<summary>Report</summary>");
    expect(comments[1]?.length).toBeLessThanOrEqual(MAX_COMMENT_LENGTH);
    expect(comments[1]).toContain("The report was cut to fit");
  });
});

describe("postFeedback", () => {
  function fakeGh(responses: Record<string, string>) {
    const calls: { args: readonly string[]; input?: string }[] = [];
    const gh: GhRunner = async (args, input) => {
      calls.push({ args, input });
      return responses[`${args[0]} ${args[1]}`] ?? "";
    };
    return { gh, calls };
  }

  test("comments on the user's open issue", async () => {
    const { gh, calls } = fakeGh({ "issue comment": "https://github.com/scmmishra/clueless/issues/12#issuecomment-1" });
    const url = await postFeedback(["first", "second"], { number: 12, url: "…/issues/12" }, gh);
    expect(url).toBe("https://github.com/scmmishra/clueless/issues/12#issuecomment-1");
    expect(calls.map((call) => [call.args.slice(0, 3).join(" "), call.input])).toEqual([
      ["issue comment 12", "first"],
      ["issue comment 12", "second"],
    ]);
  });

  test("opens an issue with the label when the user has none open", async () => {
    const { gh, calls } = fakeGh({
      "api user": "octocat",
      "issue create": "https://github.com/scmmishra/clueless/issues/40",
    });
    const url = await postFeedback(["first", "second"], undefined, gh);
    expect(url).toBe("https://github.com/scmmishra/clueless/issues/40");
    expect(calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual([
      "label create",
      "api user",
      "issue create",
      "issue comment",
    ]);
    const create = calls[2]?.args ?? [];
    expect(create).toContain("Clueless feedback from @octocat");
    expect(create).toContain(FEEDBACK_LABEL);
    expect(create).toContain(FEEDBACK_REPO);
    expect(calls[3]?.args.slice(0, 3)).toEqual(["issue", "comment", "40"]);
  });
});
