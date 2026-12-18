import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Builds the archive the way GitHub does: `git archive` of the commit, gzipped.
export async function gitArchive(files, links = {}) {
  const repo = await mkdtemp(join(tmpdir(), "repository-test-git-"));
  try {
    for (const [path, body] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), body);
    }
    for (const [path, target] of Object.entries(links))
      await symlink(target, join(repo, path));
    const git = (...args) =>
      execFileSync("git", ["-C", repo, ...args], {
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
        },
      });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "c");
    return git(
      "archive",
      "--format=tar.gz",
      "--prefix=Pocket-Trash-example-aaaaaaa/",
      "HEAD",
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}
