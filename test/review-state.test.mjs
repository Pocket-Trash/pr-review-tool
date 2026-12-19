import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  encodeReviewState,
  latestReviewState,
  prepareReReview,
} from "../src/review-state.mjs";

const state = {
  reviewedSha: "a".repeat(40),
  findings: [
    {
      id: "aaaaaaa-0",
      severity: "P2",
      title: "Minor",
      file: "src/a.mjs",
      line: 4,
      inline: false,
    },
  ],
};
const review = (login, body, type = "Bot") => ({
  user: { login, type },
  body,
});

test("only the App's own latest review state counts", () => {
  const body = `## PR Review\n\n${encodeReviewState(state)}`;
  const newer = { ...state, reviewedSha: "b".repeat(40) };
  assert.deepEqual(
    latestReviewState(
      [
        review("pockettrash[bot]", body),
        review("pockettrash[bot]", encodeReviewState(newer)),
        // A person can quote the marker; only the App's reviews are read.
        review("pockettrash[bot]", encodeReviewState(state), "User"),
        review("someone", encodeReviewState(state), "User"),
      ],
      "pockettrash",
    ),
    newer,
  );
  assert.equal(latestReviewState([review("x", body)], "pockettrash"), null);
  const twice = { ...state, findings: [state.findings[0], state.findings[0]] };
  assert.equal(
    latestReviewState(
      [review("pockettrash[bot]", encodeReviewState(twice))],
      "pockettrash",
    ),
    null,
  );
  assert.equal(
    latestReviewState(
      [review("pockettrash[bot]", "<!-- pockettrash:review-state !!! -->")],
      "pockettrash",
    ),
    null,
  );
});

test("a re-review gets the delta and the open findings, or says it reviews the whole PR", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "re-review-"));
  const identity = {
    repository: "Pocket-Trash/example",
    pullNumber: 7,
    baseSha: "c".repeat(40),
    headSha: "d".repeat(40),
  };
  const fetch = async (url) => {
    if (url.includes("/pulls/7/reviews?"))
      return Response.json([
        review("pockettrash[bot]", encodeReviewState(state)),
      ]);
    if (url.includes("/compare/"))
      return Response.json({
        merge_base_commit: {
          sha: url.includes("aaaa") ? "1".repeat(40) : "2".repeat(40),
        },
      });
    throw new Error(`unexpected ${url}`);
  };
  try {
    const calls = [];
    const result = await prepareReReview({
      identity,
      token: "t",
      appSlug: "pockettrash",
      workspace,
      fetch,
      diff: async (options) => {
        calls.push(options);
        return { status: "incremental", diff: "+new line" };
      },
    });
    assert.deepEqual(result.comparison, {
      baseline: state.reviewedSha,
      status: "incremental",
    });
    assert.equal(calls[0].oldBase, "1".repeat(40));
    assert.equal(calls[0].newBase, "2".repeat(40));
    assert.equal(calls[0].url, "https://github.com/Pocket-Trash/example.git");
    assert.equal(
      await readFile(join(workspace, "incremental.diff"), "utf8"),
      "+new line\n",
    );
    const previous = JSON.parse(
      await readFile(join(workspace, "previous-review.json"), "utf8"),
    );
    assert.deepEqual(previous.openFindings, state.findings);
    assert.match(result.prompt, /fixedFindings/);

    const failed = await prepareReReview({
      identity,
      token: "t",
      appSlug: "pockettrash",
      workspace,
      fetch,
      diff: async () => ({ status: "unavailable", reason: "fetch failed" }),
    });
    assert.deepEqual(failed.comparison, {
      baseline: state.reviewedSha,
      status: "full",
      reason: "fetch failed",
    });

    const first = await prepareReReview({
      identity,
      token: "t",
      appSlug: "pockettrash",
      workspace,
      fetch: async () => Response.json([]),
      diff: async () => assert.fail("no baseline, no diff"),
    });
    const same = await prepareReReview({
      identity: { ...identity, headSha: state.reviewedSha },
      token: "t",
      appSlug: "pockettrash",
      workspace,
      fetch,
      diff: async () => assert.fail("same commit, no diff"),
    });
    assert.equal(same.comparison.status, "unchanged");
    // Nothing changed, so a rebase can't bring new findings.
    assert.match(same.prompt, /Report no new findings/);

    assert.deepEqual(first, { comparison: null, prompt: "" });

    // A re-run skips the state its own earlier attempt posted, like publication.
    const rerun = await prepareReReview({
      identity,
      token: "t",
      appSlug: "pockettrash",
      runId: "100",
      workspace,
      fetch: async () =>
        Response.json([
          review(
            "pockettrash[bot]",
            encodeReviewState({ ...state, runId: "100" }),
          ),
        ]),
      diff: async () => assert.fail("own state, no diff"),
    });
    assert.deepEqual(rerun, { comparison: null, prompt: "" });

    // A failed lookup is a first review, not a failed one.
    const unknown = await prepareReReview({
      identity,
      token: "t",
      appSlug: "pockettrash",
      workspace,
      fetch: async () => new Response(null, { status: 502 }),
      diff: async () => assert.fail("no baseline, no diff"),
    });
    assert.deepEqual(unknown, { comparison: null, prompt: "" });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
