import { readFile, writeFile } from "node:fs/promises";
import { validateTask } from "./review.mjs";

const [outcome, errorPath, artifactPath] = process.argv.slice(2);
if (!outcome || !errorPath || !artifactPath)
  throw new TypeError(
    "usage: node src/analysis-status.mjs <outcome> <error.log> <artifact.json>",
  );
if (outcome === "success") process.exit(0);
try {
  const existing = JSON.parse(await readFile(artifactPath, "utf8"));
  if (["failure", "timed_out"].includes(existing.conclusion)) process.exit(0);
} catch (error) {
  if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
}
let rawDetail = "";
try {
  rawDetail = (await readFile(errorPath, "utf8")).trim().slice(-4_000);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const conclusion = /timed out|ETIMEDOUT/i.test(rawDetail)
  ? "timed_out"
  : "failure";
// The one reason safe to publish: it holds only a config path and a commit SHA.
const missingConfig = rawDetail.match(
  /^Error: (No [\w./-]+ on the base commit [0-9a-f]{40}\. Update this branch with its base branch, or check the config path\.)$/m,
)?.[1];
const detail = missingConfig
  ? missingConfig
  : conclusion === "timed_out"
    ? "Review analysis timed out. Inspect the protected workflow logs for details."
    : "Review analysis failed. Inspect the protected workflow logs for details.";
await writeFile(
  artifactPath,
  `${JSON.stringify({ task: validateTask(process.env.REVIEW_TASK), conclusion, diagnostics: [detail] }, null, 2)}\n`,
  { mode: 0o600 },
);
