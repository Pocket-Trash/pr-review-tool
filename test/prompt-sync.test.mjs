import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { promptSync } from "../scripts/prompt-sync.mjs";

const source = (
  await readFile(new URL("../prompts/review.md", import.meta.url), "utf8")
).match(/Source commit: ([0-9a-f]{40})/)[1];

const head = "f".repeat(40);
const compare = (files) => async (url) => {
  if (url.endsWith("/commits/main"))
    return new Response(JSON.stringify({ sha: head }));
  assert.equal(
    url,
    `https://api.github.com/repos/pullfrog/pullfrog/compare/${source}...${head}`,
  );
  return new Response(
    JSON.stringify({
      html_url: "https://github.com/pullfrog/pullfrog/compare/x...y",
      total_commits: 3,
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
  assert.match(output, new RegExp(`${source}\\.\\.\\.${head}`));
  assert.match(output, new RegExp(`set its Source commit to ${head}`));
  assert.match(
    output,
    /## modes\.ts \(modified\)\n\n```diff\n@@ -1 \+1 @@\n-old\n\+new\n```/,
  );
  assert.match(
    output,
    /## agents\/reviewer\.ts \(modified\)\n\nGitHub did not include this diff: https:\/\/github\.com\/pullfrog\/pullfrog\/compare\/x\.\.\.y/,
  );
  assert.doesNotMatch(output, /unrelated|codex\.ts/);
});

test("prompt sync follows a renamed prompt file", async () => {
  const output = await promptSync(
    compare([
      {
        filename: "src/modes.ts",
        previous_filename: "modes.ts",
        status: "renamed",
        patch: "+moved",
      },
    ]),
  );
  assert.match(
    output,
    /## src\/modes\.ts \(renamed from modes\.ts\)\n\n```diff\n\+moved/,
  );
});

test("prompt sync does not claim no changes when GitHub cut the file list short", async () => {
  const files = Array.from({ length: 300 }, (_, index) => ({
    filename: `other/${index}.ts`,
    status: "modified",
  }));
  const output = await promptSync(compare(files));
  assert.doesNotMatch(output, /No changes/);
  assert.match(output, /GitHub listed only the first 300 changed files/);
  assert.match(output, /compare\/x\.\.\.y/);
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
  const bootstrap = `globalThis.fetch = async (url) => new Response(JSON.stringify(url.endsWith("/commits/main") ? { sha: "${"a".repeat(40)}" } : { html_url: "u", total_commits: 1, files: [{ filename: "modes.ts", status: "modified", patch: "+new" }] }));`;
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

test("pnpm prompt:sync runs through a symlinked checkout", async () => {
  const { mkdtemp, symlink, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "prompt-sync-link-"));
  try {
    const link = join(directory, "repo");
    await symlink(process.cwd(), link);
    const bootstrap = `globalThis.fetch = async (url) => new Response(JSON.stringify(url.endsWith("/commits/main") ? { sha: "${"a".repeat(40)}" } : { html_url: "u", total_commits: 0, files: [] }));`;
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(bootstrap)}`,
        join(link, "scripts/prompt-sync.mjs"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /No changes to Pullfrog's review prompts/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
