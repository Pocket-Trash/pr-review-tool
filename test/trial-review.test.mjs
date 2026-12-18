import assert from "node:assert/strict";
import test from "node:test";
import { configShim, summarize, trialEvent } from "../scripts/trial-review.mjs";
import { resolveAutomaticEvent } from "../src/events.mjs";

const pull = {
  number: 512,
  draft: false,
  state: "closed",
  merged_at: "2026-12-01T00:00:00Z",
  user: { login: "maintainer", type: "User" },
  base: { sha: "b".repeat(40), ref: "main" },
  head: {
    sha: "a".repeat(40),
    repo: { full_name: "Pocket-Trash/pocket-trash", fork: false },
  },
};

test("a merged PR becomes the opened event CI would have reviewed", () => {
  const event = trialEvent(
    {
      ...pull,
      base: { ...pull.base, repo: { full_name: "Pocket-Trash/pocket-trash" } },
    },
    "pocket-trash/POCKET-TRASH",
  );
  assert.deepEqual(resolveAutomaticEvent(event), {
    shouldRun: true,
    repository: "Pocket-Trash/pocket-trash",
    pullNumber: 512,
    baseSha: "b".repeat(40),
    headSha: "a".repeat(40),
    fork: false,
  });
  assert.deepEqual(event.sender, { login: "maintainer", type: "User" });
  assert.deepEqual(event.pull_request.user, {
    login: "maintainer",
    type: "User",
  });
});

test("the shim serves only the review config and passes every other request through", async () => {
  const config = { task: "review", provider: "claude" };
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    return new Response("{}");
  };
  // The shim is the source passed to `node --import`.
  await import(
    `data:text/javascript,${encodeURIComponent(configShim(config, "abc"))}`
  );
  const served = await (
    await fetch(
      "https://api.github.com/repos/o/r/contents/.github%2Fpr-review.json?ref=abc",
    )
  ).json();
  assert.deepEqual(
    JSON.parse(Buffer.from(served.content, "base64").toString("utf8")),
    config,
  );
  assert.equal(served.encoding, "base64");
  await fetch("https://api.github.com/repos/o/r/contents/AGENTS.md?ref=abc");
  // The same file at the PR head is the PR's own content, not our config.
  await fetch(
    "https://api.github.com/repos/o/r/contents/.github%2Fpr-review.json?ref=head",
  );
  assert.deepEqual(calls, [
    "https://api.github.com/repos/o/r/contents/AGENTS.md?ref=abc",
    "https://api.github.com/repos/o/r/contents/.github%2Fpr-review.json?ref=head",
  ]);
});

test("only a clean exit with a review counts as reviewed", () => {
  const review = {
    findings: [{ severity: "P1" }, { severity: "P2" }, { severity: "P2" }],
  };
  const base = { pull: { number: 7, title: "t" }, seconds: 3, model: "m" };
  const reviewed = summarize({
    ...base,
    code: 0,
    artifact: {
      conclusion: "success",
      review,
      run: { usage: { inputTokens: 1 } },
    },
    stepSummary: "## PR Review\n\n### P1: Lost update\n",
  });
  assert.equal(reviewed.conclusion, "success");
  assert.deepEqual(reviewed.diagnostics, []);
  assert.deepEqual(reviewed.findings, { P0: 0, P1: 1, P2: 2 });
  for (const run of [
    { code: 1, artifact: { conclusion: "success", review } },
    { code: 0, artifact: { conclusion: "neutral", review: null } },
    {
      code: 0,
      artifact: undefined,
      stepSummary: "Review skipped: not eligible\n",
    },
  ]) {
    const summary = summarize({ ...base, stepSummary: "", ...run });
    assert.equal(summary.conclusion, "unavailable");
    assert.equal(summary.findings, null);
  }
  const skipped = summarize({
    ...base,
    code: 0,
    artifact: undefined,
    stepSummary: "Review skipped: not eligible\n",
  });
  assert.deepEqual(skipped.diagnostics, ["Review skipped: not eligible"]);
  assert.equal(
    summarize({
      ...base,
      code: 0,
      artifact: { conclusion: "neutral", review: null },
      stepSummary: "",
    }).artifactConclusion,
    "neutral",
  );
});
