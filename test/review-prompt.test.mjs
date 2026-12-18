import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { reviewPrompt } from "../src/review-prompt.mjs";

test("the prompt puts our safety rules first, then the repository's, then Pullfrog's method", () => {
  const prompt = reviewPrompt("Use pnpm. Never edit generated files.");
  const order = [
    "## 1. Safety rules",
    "## 2. Repository rules",
    "Use pnpm. Never edit generated files.",
    "## 3. Review method",
    "## 4. Output",
  ].map((heading) => prompt.indexOf(heading));
  assert.ok(order.every((index) => index >= 0));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
  assert.match(prompt, /A race that can lose or corrupt data is at least P1/);
  assert.match(prompt, /An unsafe database migration is at least P1/);
  assert.match(prompt, /`severity` is `P0`, `P1` or `P2`/);
  assert.match(prompt, /Leave `line` out/);
  assert.match(prompt, /use the path without `repo\/`/);
  assert.match(prompt, /`repositoryOmissions`/);
  assert.match(
    prompt,
    /`repo\/` holds the whole repository at the PR's head commit/,
  );
  assert.match(
    prompt,
    /If a caller, test or file you need is not in the folder, list it under `coverageGaps`/,
  );
  assert.doesNotMatch(prompt, /MIT License|<!--|\{\{/);
});

test("repository rules are inserted as plain text", () => {
  const rules = "Keep $& and {{REPOSITORY_RULES}} as written.";
  assert.ok(reviewPrompt(rules).includes(rules));
  assert.match(reviewPrompt("  "), /None supplied\./);
});

test("the prompt file keeps Pullfrog's MIT notice and its source commit", async () => {
  const source = await readFile(
    new URL("../prompts/review.md", import.meta.url),
    "utf8",
  );
  assert.match(source, /MIT License\n\nCopyright \(c\) 2026 Pullfrog, Inc\./);
  assert.match(source, /Permission is hereby granted, free of charge/);
  assert.match(source, /Source commit: [0-9a-f]{40}\n/);
});
