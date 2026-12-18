// Runs CI's review entry point on a past PR, locally, and posts nothing.
// usage: node scripts/trial-review.mjs <config.json> <owner/repo> <pr-number> <out-dir>
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { githubJson } from "../src/intake.mjs";
import { renderReview, validateProductionRoute } from "../src/review.mjs";

const CONFIG_PATH = ".github/pr-review.json";

// The event GitHub sent when the PR opened, rebuilt from the PR itself.
export const trialEvent = (pull, repository) => ({
  action: "opened",
  repository: { full_name: repository },
  sender: { login: pull.user.login },
  pull_request: {
    number: pull.number,
    draft: false,
    user: { login: pull.user.login },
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
export function configShim(config, configPath = CONFIG_PATH) {
  const marker = `/contents/${configPath.split("/").map(encodeURIComponent).join("%2F")}?ref=`;
  const content = Buffer.from(JSON.stringify(config)).toString("base64");
  return `const original = globalThis.fetch;
globalThis.fetch = (url, options) => String(url).includes(${JSON.stringify(marker)})
  ? Promise.resolve(new Response(JSON.stringify({ encoding: "base64", content: ${JSON.stringify(content)} })))
  : original(url, options);`;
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
  await writeFile(eventPath, JSON.stringify(trialEvent(pull, repository)));
  const started = performance.now();
  // stderr can quote PR content, so it goes to a file, never the terminal.
  const { code, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(configShim(config))}`,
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
  const findings = artifact?.review?.findings ?? [];
  const summary = {
    pr: pull.number,
    title: pull.title,
    exitCode: code,
    // Missing or failed output is unavailable, not zero defects.
    conclusion: artifact?.review ? artifact.conclusion : "unavailable",
    seconds,
    model: config.model,
    usage: artifact?.run?.usage,
    findings: Object.fromEntries(
      ["P0", "P1", "P2"].map((severity) => [
        severity,
        findings.filter((finding) => finding.severity === severity).length,
      ]),
    ),
    diagnostics: artifact?.diagnostics ?? [],
  };
  await writeFile(
    join(directory, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
  );
  process.stdout.write(
    `#${summary.pr} ${summary.conclusion} in ${seconds}s: P0 ${summary.findings.P0}, P1 ${summary.findings.P1}, P2 ${summary.findings.P2}\n`,
  );
}

if (import.meta.main) await main(process.argv.slice(2));
