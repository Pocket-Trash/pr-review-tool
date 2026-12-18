// Runs CI's review entry point on a past PR, locally, and posts nothing.
// usage: node scripts/trial-review.mjs <config.json> <owner/repo> <pr-number> <out-dir>
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { githubJson } from "../src/intake.mjs";
import { renderReview, validateProductionRoute } from "../src/review.mjs";

const CONFIG_PATH = ".github/pr-review.json";

// The event GitHub sent when the PR opened, rebuilt from the PR itself.
// GitHub's own spelling of the repo name, as CI's event carries it.
export const trialEvent = (pull, repository) => ({
  action: "opened",
  repository: { full_name: pull.base.repo?.full_name ?? repository },
  sender: { login: pull.user.login, type: pull.user.type },
  pull_request: {
    number: pull.number,
    draft: false,
    user: { login: pull.user.login, type: pull.user.type },
    base: { sha: pull.base.sha, ref: pull.base.ref },
    head: {
      sha: pull.head.sha,
      repo: {
        full_name: pull.head.repo?.full_name,
        fork: pull.head.repo?.fork,
      },
    },
  },
});

// CI reads the config from the base branch; the trial serves a local one instead.
export function configShim(config, baseSha) {
  const marker = `/contents/${CONFIG_PATH.split("/").map(encodeURIComponent).join("%2F")}?ref=${baseSha}`;
  const content = Buffer.from(JSON.stringify(config)).toString("base64");
  return `const original = globalThis.fetch;
globalThis.fetch = (url, options) => String(url).includes(${JSON.stringify(marker)})
  ? Promise.resolve(new Response(JSON.stringify({ encoding: "base64", content: ${JSON.stringify(content)} })))
  : original(url, options);`;
}

// Only a clean exit with a review counts as reviewed; anything else is unavailable.
export function summarize({
  pull,
  code,
  artifact,
  stepSummary,
  seconds,
  model,
}) {
  const reviewed = code === 0 && Boolean(artifact?.review);

  return {
    pr: pull.number,
    title: pull.title,
    exitCode: code,
    conclusion: reviewed ? artifact.conclusion : "unavailable",
    artifactConclusion: artifact?.conclusion ?? null,
    seconds,
    model,
    usage: artifact?.run?.usage ?? null,
    // Unavailable is not zero defects, so it has no counts.
    findings: reviewed
      ? Object.fromEntries(
          ["P0", "P1", "P2"].map((severity) => [
            severity,
            artifact.review.findings.filter(
              (finding) => finding.severity === severity,
            ).length,
          ]),
        )
      : null,
    // On success the step summary is the whole review, which review.md already holds.
    diagnostics: [
      ...(reviewed ? [] : stepSummary.split("\n").filter(Boolean)),
      ...(artifact?.diagnostics ?? []),
    ],
  };
}

async function main([configFile, repository, number, outDir]) {
  if (!configFile || !repository || !number || !outDir)
    throw new TypeError(
      "usage: node scripts/trial-review.mjs <config.json> <owner/repo> <pr-number> <out-dir>",
    );
  for (const name of ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"])
    if (!process.env[name]) throw new TypeError(`${name} is required`);
  const config = validateProductionRoute(
    JSON.parse(await readFile(configFile, "utf8")),
  );
  const pull = await githubJson(
    `/repos/${repository}/pulls/${Number(number)}`,
    process.env.GITHUB_TOKEN,
    globalThis.fetch,
  );
  const directory = join(outDir, `pr-${pull.number}`);
  await mkdir(directory, { recursive: true });
  const eventPath = join(directory, "event.json");
  const artifactPath = join(directory, "artifact.json");
  const stepSummaryPath = join(directory, "step-summary.md");
  // A re-run must never report an earlier run's review.
  for (const name of [
    "artifact.json",
    "review.md",
    "step-summary.md",
    "summary.json",
  ])
    await rm(join(directory, name), { force: true });
  await writeFile(eventPath, JSON.stringify(trialEvent(pull, repository)));
  const started = performance.now();
  // stderr can quote PR content, so it goes to a file, never the terminal.
  const { code, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(configShim(config, pull.base.sha))}`,
        fileURLToPath(new URL("../src/automatic-review.mjs", import.meta.url)),
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          PATH: process.env.PATH,
          TMPDIR: process.env.TMPDIR,
          GITHUB_TOKEN: process.env.GITHUB_TOKEN,
          CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_RUN_ID: "local-trial",
          REVIEW_ARTIFACT_PATH: artifactPath,
          REVIEW_CONFIG_PATH: CONFIG_PATH,
          REVIEW_TASK: "review",
          REVIEW_CODE_ENABLED: "true",
          REVIEW_ARTIFACT_LIMIT_BYTES: "524288",
          GITHUB_STEP_SUMMARY: stepSummaryPath,
        },
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
  const seconds = Math.round((performance.now() - started) / 1000);
  await writeFile(join(directory, "stderr.log"), stderr);
  const artifact = existsSync(artifactPath)
    ? JSON.parse(await readFile(artifactPath, "utf8"))
    : undefined;
  if (artifact?.review)
    await writeFile(
      join(directory, "review.md"),
      renderReview(artifact.config, artifact.review, artifact.run),
    );
  const summary = summarize({
    pull,
    code,
    artifact,
    stepSummary: existsSync(stepSummaryPath)
      ? await readFile(stepSummaryPath, "utf8")
      : "",
    seconds,
    model: config.model,
  });
  await writeFile(
    join(directory, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  process.exitCode = summary.findings ? 0 : 1;
  process.stdout.write(
    summary.findings
      ? `#${summary.pr} ${summary.conclusion} in ${seconds}s: P0 ${summary.findings.P0}, P1 ${summary.findings.P1}, P2 ${summary.findings.P2}\n`
      : `#${summary.pr} unavailable in ${seconds}s (see ${join(directory, "stderr.log")})\n`,
  );
}

if (import.meta.main) await main(process.argv.slice(2));
