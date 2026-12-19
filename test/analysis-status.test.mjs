import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);

test("analysis failure artifacts never contain raw stderr", async () => {
  const directory = await mkdtemp(join(tmpdir(), "analysis-status-"));
  const errorPath = join(directory, "error.log");
  const artifactPath = join(directory, "artifact.json");
  const secret = "secret-value-that-must-not-be-published";
  await writeFile(errorPath, `request failed with token ${secret}\n`);
  await execFileAsync(process.execPath, [
    new URL("../src/analysis-status.mjs", import.meta.url).pathname,
    "failure",
    errorPath,
    artifactPath,
  ]);
  const artifact = JSON.parse(await readFile(artifactPath, "utf8"));
  assert.equal(artifact.conclusion, "failure");
  assert.doesNotMatch(JSON.stringify(artifact), new RegExp(secret));
  assert.deepEqual(artifact.diagnostics, [
    "Review analysis failed. Inspect the protected workflow logs for details.",
  ]);
  const structured = {
    ...artifact,
    visualValidation: {
      version: "visual-validation-v1",
      attempts: [{ attempt: 0, missing: ["architecture"] }],
    },
  };
  await writeFile(artifactPath, JSON.stringify(structured));
  await execFileAsync(process.execPath, [
    new URL("../src/analysis-status.mjs", import.meta.url).pathname,
    "failure",
    errorPath,
    artifactPath,
  ]);
  assert.deepEqual(
    JSON.parse(await readFile(artifactPath, "utf8")),
    structured,
  );
});

test("a missing review config is the one failure reason that is published", async () => {
  const directory = await mkdtemp(join(tmpdir(), "analysis-status-"));
  const errorPath = join(directory, "error.log");
  const artifactPath = join(directory, "artifact.json");
  const run = async (stderr) => {
    await writeFile(errorPath, stderr);
    // An existing failure artifact is kept, so each case starts without one.
    await rm(artifactPath, { force: true });
    await execFileAsync(process.execPath, [
      new URL("../src/analysis-status.mjs", import.meta.url).pathname,
      "failure",
      errorPath,
      artifactPath,
    ]);
    return JSON.parse(await readFile(artifactPath, "utf8")).diagnostics;
  };
  const missing = `No .github/pr-review.json on the base commit ${"a".repeat(40)}. Update this branch with its base branch, or check the config path.`;
  assert.deepEqual(
    await run(
      `file:///reviewer/src/intake.mjs:42\n\nError: ${missing}\n    at x\n`,
    ),
    [missing],
  );
  // Anything added to the line, such as a token, falls back to the generic text.
  assert.deepEqual(await run(`Error: ${missing} token=secret-value\n`), [
    "Review analysis failed. Inspect the protected workflow logs for details.",
  ]);
});
