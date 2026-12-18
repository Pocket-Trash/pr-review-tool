import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { promptSync } from "../scripts/prompt-sync.mjs";

const source = (
  await readFile(new URL("../prompts/review.md", import.meta.url), "utf8")
).match(/Source commit: ([0-9a-f]{40})/)[1];

const compare = (files) => async (url) => {
  assert.equal(
    url,
    `https://api.github.com/repos/pullfrog/pullfrog/compare/${source}...main`,
  );
  return new Response(
    JSON.stringify({
      html_url: "https://github.com/pullfrog/pullfrog/compare/x...y",
      total_commits: 3,
      commits: [{ sha: "f".repeat(40) }],
      files,
    }),
  );
};

test("prompt sync prints the upstream diff of Pullfrog's review prompts only", async () => {
  const output = await promptSync(
    compare([
      {
        filename: "modes.ts",
        status: "modified",
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
      { filename: "agents/reviewer.ts", status: "modified" },
      { filename: "agents/codex.ts", status: "modified", patch: "+unrelated" },
    ]),
  );
  assert.match(output, new RegExp(`${source.slice(0, 7)}\\.\\.\\.fffffff`));
  assert.match(
    output,
    /## modes\.ts \(modified\)\n\n```diff\n@@ -1 \+1 @@\n-old\n\+new\n```/,
  );
  assert.match(
    output,
    /## agents\/reviewer\.ts \(modified\)\n\nThe diff is too large to show here: https:\/\/github\.com\/pullfrog\/pullfrog\/compare\/x\.\.\.y/,
  );
  assert.doesNotMatch(output, /unrelated|codex\.ts/);
});

test("prompt sync says so when the review prompts did not change", async () => {
  const output = await promptSync(
    compare([{ filename: "agents/codex.ts", status: "modified", patch: "+x" }]),
  );
  assert.match(output, /No changes to Pullfrog's review prompts since/);
});

test("pnpm prompt:sync changes no files", async () => {
  const before = await readFile(
    new URL("../prompts/review.md", import.meta.url),
  );
  const bootstrap = `globalThis.fetch = async () => new Response(JSON.stringify({ html_url: "u", total_commits: 1, commits: [{ sha: "${"a".repeat(40)}" }], files: [{ filename: "modes.ts", status: "modified", patch: "+new" }] }));`;
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(bootstrap)}`,
      "scripts/prompt-sync.mjs",
    ],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\+new/);
  assert.deepEqual(
    await readFile(new URL("../prompts/review.md", import.meta.url)),
    before,
  );
});
