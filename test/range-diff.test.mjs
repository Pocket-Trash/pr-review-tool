import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { incrementalDiff } from "../src/range-diff.mjs";

// A served repository, so the fetch path is the one CI uses.
async function remoteRepository() {
  const dir = await mkdtemp(join(tmpdir(), "range-diff-remote-"));
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "uploadpack.allowAnySHA1InWant", "true");
  git("config", "uploadpack.allowFilter", "true");
  const commit = async (files, message) => {
    for (const [path, body] of Object.entries(files))
      await writeFile(join(dir, path), body);
    git("add", "-A");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  return { dir, git, commit };
}

const lines = (count, change = {}) =>
  `${Array.from({ length: count }, (_, i) => change[i + 1] ?? `line ${i + 1}`).join("\n")}\n`;

test("a rebase alone is no change, and a new edit is the whole delta", async () => {
  const remote = await remoteRepository();
  const work = await mkdtemp(join(tmpdir(), "range-diff-work-"));
  try {
    const oldBase = await remote.commit(
      { "app.js": lines(30), "lib.js": lines(30) },
      "base",
    );
    remote.git("checkout", "-qb", "pr");
    const before = await remote.commit(
      { "app.js": lines(30, { 5: "pr change" }) },
      "pr",
    );
    remote.git("checkout", "-q", "main");
    const newBase = await remote.commit(
      { "lib.js": lines(30, { 20: "main change" }) },
      "main moves",
    );
    remote.git("checkout", "-qb", "rebased");
    const rebased = await remote.commit(
      { "app.js": lines(30, { 5: "pr change" }) },
      "pr",
    );
    const edited = await remote.commit(
      { "app.js": lines(30, { 5: "pr change", 25: "follow-up" }) },
      "follow-up",
    );
    const options = {
      url: `file://${remote.dir}`,
      dir: work,
      beforeSha: before,
      oldBase,
      newBase,
    };

    assert.deepEqual(await incrementalDiff({ ...options, headSha: rebased }), {
      status: "unchanged",
    });
    const result = await incrementalDiff({ ...options, headSha: edited });
    assert.equal(result.status, "incremental");
    assert.match(result.diff, /^\+line 25$/m);
    assert.match(result.diff, /^\+\+follow-up$|^\+follow-up$/m);
    assert.doesNotMatch(result.diff, /main change|pr change$/m);
  } finally {
    await rm(remote.dir, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
});

test("a commit that can't be fetched leaves a reason instead of a delta", async () => {
  const remote = await remoteRepository();
  const work = await mkdtemp(join(tmpdir(), "range-diff-work-"));
  try {
    const sha = await remote.commit({ "a.js": "a\n" }, "a");
    const result = await incrementalDiff({
      url: `file://${remote.dir}`,
      dir: work,
      beforeSha: "0".repeat(40),
      oldBase: sha,
      newBase: sha,
      headSha: sha,
    });
    assert.equal(result.status, "unavailable");
    assert.match(result.reason, /fetch/);
  } finally {
    await rm(remote.dir, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
  }
});
