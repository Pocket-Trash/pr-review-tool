/*
Ported from Pullfrog's utils/rangeDiff.ts: https://github.com/pullfrog/pullfrog
Source commit: 2c506173cc7f1224d09dd1b33ba7f53254dc7e16

MIT License

Copyright (c) 2026 Pullfrog, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { execFile } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * What changed between two versions of a PR. Each version is squashed into one
 * commit on its own merge base, and `git range-diff` compares the two, so a
 * rebase or a reworded history is no change. The old version is first replayed
 * onto the new base, so changes the base branch made drop out.
 *
 * Fetches only the four commits, without file contents; Git fetches the files
 * the comparison reads. Returns `incremental` with the delta, `unchanged`, or
 * `unavailable` with a reason.
 */
export async function incrementalDiff({
  url,
  token,
  dir,
  beforeSha,
  headSha,
  oldBase,
  newBase,
}) {
  let gitDir;
  // Config through the environment: out of argv and out of any file the repo controls.
  const config = [
    ["core.hooksPath", "/dev/null"],
    // Tests serve a local repository; CI only fetches from GitHub.
    ...(url.startsWith("file://") ? [["protocol.file.allow", "always"]] : []),
    ...(token
      ? [
          [
            "http.https://github.com/.extraheader",
            `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
          ],
        ]
      : []),
  ];
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "pr-review",
    GIT_AUTHOR_EMAIL: "pr-review@localhost",
    GIT_COMMITTER_NAME: "pr-review",
    GIT_COMMITTER_EMAIL: "pr-review@localhost",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(
      config.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
  };
  const git = async (...args) =>
    (
      await run("git", ["--git-dir", gitDir, ...args], {
        env,
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120_000,
      })
    ).stdout;
  try {
    await mkdir(dir, { recursive: true });
    gitDir = await mkdtemp(join(dir, "versions-"));
    await git("init", "-q", "--bare");
    await git("remote", "add", "origin", url);
    await git("config", "remote.origin.promisor", "true");
    await git("config", "remote.origin.partialclonefilter", "blob:none");
    await git(
      "fetch",
      "-q",
      "--no-tags",
      "--depth=1",
      "--filter=blob:none",
      "origin",
      ...new Set([oldBase, newBase, beforeSha, headSha]),
    );
  } catch (error) {
    return { status: "unavailable", reason: `fetch failed: ${reason(error)}` };
  }
  try {
    let replayed = null;
    if (oldBase !== newBase)
      try {
        replayed = (
          await git(
            "merge-tree",
            "--write-tree",
            `--merge-base=${oldBase}`,
            newBase,
            beforeSha,
          )
        ).trim();
      } catch {
        // A conflicting replay compares each version on its own base.
      }
    const squash = async (base, tree) =>
      (
        await git("commit-tree", `${tree}^{tree}`, "-p", base, "-m", "x")
      ).trim();
    const oldSide = replayed ? newBase : oldBase;
    const oldTip = await squash(oldSide, replayed ?? beforeSha);
    const newTip = await squash(newBase, headSha);
    // One commit per side, so a high creation factor always pairs them.
    const raw = await git(
      "range-diff",
      "--no-color",
      "--creation-factor=1000",
      `${oldSide}..${oldTip}`,
      `${newBase}..${newTip}`,
    );
    const diff = postProcessRangeDiff(raw);
    return diff === null
      ? { status: "unchanged" }
      : { status: "incremental", diff };
  } catch (error) {
    return {
      status: "unavailable",
      reason: `range-diff failed: ${reason(error)}`,
    };
  }
}

function reason(error) {
  return String(error.stderr || error.message)
    .trim()
    .split("\n")
    .at(-1)
    .slice(0, 300);
}

function isDiffPrefix(ch) {
  return ch === " " || ch === "+" || ch === "-";
}

/**
 * Turns `git range-diff` output into a unified-style diff. Its lines carry two
 * prefixes: the outer one (space, `+` new only, `-` old only) and the inner one
 * from the original diff. Dropping the inner prefix leaves `+`/`-` meaning
 * "changed between the two versions". Keeps three lines of context, and the
 * nearest file and hunk headers. Returns null when nothing changed.
 */
export function postProcessRangeDiff(raw, contextLines = 3) {
  if (!raw.trim()) return null;
  if (/^\d+:\s+\w+\s+=\s+\d+:/m.test(raw)) return null;

  const beforeBuf = [];
  let lastOuterHdr = null;
  let outerHdrEmitted = true;
  let lastFileHdr = null;
  let lastHunkHdr = null;
  let fileHdrEmitted = true;
  let hunkHdrEmitted = true;

  let out = "";
  let afterRemaining = 0;
  let lastEmittedSeq = -2;
  let seq = 0;
  let hasChanges = false;

  function emit(line) {
    if (lastEmittedSeq >= 0 && line.seq > lastEmittedSeq + 1)
      out += (out ? "\n" : "") + "...";
    out += (out ? "\n" : "") + line.prefix + raw.slice(line.from, line.to);
    lastEmittedSeq = line.seq;
    if (lastOuterHdr?.seq === line.seq) outerHdrEmitted = true;
    if (lastFileHdr?.seq === line.seq) fileHdrEmitted = true;
    if (lastHunkHdr?.seq === line.seq) hunkHdrEmitted = true;
  }

  function flushBefore() {
    const headers = [
      outerHdrEmitted ? null : lastOuterHdr,
      fileHdrEmitted ? null : lastFileHdr,
      hunkHdrEmitted ? null : lastHunkHdr,
    ].filter((line) => line !== null);
    // In line order, so a header never skips the context above it.
    const pending = [
      ...headers,
      ...beforeBuf.filter((line) => line.seq > lastEmittedSeq),
    ].sort((a, b) => a.seq - b.seq);
    for (const [i, line] of pending.entries())
      if (pending[i - 1]?.seq !== line.seq) emit(line);
    beforeBuf.length = 0;
  }

  function isFileHeader(pos) {
    return (
      raw.startsWith("## ", pos) && !raw.startsWith("## Commit message", pos)
    );
  }

  function markFileHeader(line, emitted) {
    lastFileHdr = line;
    fileHdrEmitted = emitted;
    lastHunkHdr = null;
    hunkHdrEmitted = true;
  }

  let cursor = 0;
  while (cursor < raw.length) {
    const eol = raw.indexOf("\n", cursor);
    const lineEnd = eol === -1 ? raw.length : eol;

    if (raw.charCodeAt(cursor) >= 48 && raw.charCodeAt(cursor) <= 57) {
      cursor = lineEnd + 1;
      continue;
    }

    if (raw.startsWith("    @@", cursor)) {
      // An outer hunk is labelled with its nearest section, which names no
      // file when that section is the metadata or commit message.
      const label = raw.slice(cursor + 4, lineEnd);
      lastOuterHdr =
        label === "@@ Metadata" || label === "@@ Commit message"
          ? null
          : { prefix: "", from: cursor + 4, to: lineEnd, seq };
      outerHdrEmitted = false;
      lastFileHdr = null;
      fileHdrEmitted = true;
      lastHunkHdr = null;
      hunkHdrEmitted = true;
      beforeBuf.length = 0;
      afterRemaining = 0;
      seq++;
    } else if (lineEnd - cursor >= 5 && raw.startsWith("    ", cursor)) {
      const prefix = raw[cursor + 4];
      if (isDiffPrefix(prefix)) {
        const contentPos = cursor + 5;
        const isOuterChange = prefix !== " ";
        let line;
        let isChange = false;

        if (contentPos >= lineEnd) {
          line = { prefix, from: lineEnd, to: lineEnd, seq };
        } else if (isDiffPrefix(raw[contentPos])) {
          isChange = isOuterChange;
          line = { prefix, from: contentPos + 1, to: lineEnd, seq };
          // Git prints a file header as inner context: `     ## <file> ##`.
          if (raw[contentPos] === " " && isFileHeader(contentPos + 1))
            markFileHeader(line, isChange);
        } else {
          line = { prefix, from: contentPos, to: lineEnd, seq };
          if (isFileHeader(contentPos)) markFileHeader(line, false);
          else if (
            raw.startsWith("@@", contentPos) &&
            !raw.startsWith("@@ Metadata", contentPos)
          ) {
            lastHunkHdr = line;
            hunkHdrEmitted = false;
          }
        }

        if (isChange) {
          hasChanges = true;
          flushBefore();
          emit(line);
          afterRemaining = contextLines;
        } else if (afterRemaining > 0) {
          emit(line);
          afterRemaining--;
        } else {
          if (beforeBuf.length >= contextLines) beforeBuf.shift();
          beforeBuf.push(line);
        }

        seq++;
      }
    }

    cursor = lineEnd + 1;
  }

  return hasChanges ? out : null;
}
