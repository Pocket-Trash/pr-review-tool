import assert from "node:assert/strict";
import test from "node:test";
import { configShim, trialEvent } from "../scripts/trial-review.mjs";
import { resolveAutomaticEvent } from "../src/events.mjs";

const pull = {
  number: 512,
  draft: false,
  state: "closed",
  merged_at: "2026-12-01T00:00:00Z",
  user: { login: "maintainer" },
  base: { sha: "b".repeat(40), ref: "main" },
  head: {
    sha: "a".repeat(40),
    repo: { full_name: "Pocket-Trash/pocket-trash", fork: false },
  },
};

test("a merged PR becomes the opened event CI would have reviewed", () => {
  const event = trialEvent(pull, "Pocket-Trash/pocket-trash");
  assert.deepEqual(resolveAutomaticEvent(event), {
    shouldRun: true,
    repository: "Pocket-Trash/pocket-trash",
    pullNumber: 512,
    baseSha: "b".repeat(40),
    headSha: "a".repeat(40),
    fork: false,
  });
  assert.equal(event.sender.login, "maintainer");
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
    `data:text/javascript,${encodeURIComponent(configShim(config, ".github/pr-review.json"))}`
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
  assert.deepEqual(calls, [
    "https://api.github.com/repos/o/r/contents/AGENTS.md?ref=abc",
  ]);
});
