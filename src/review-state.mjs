import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { githubJson } from "./events.mjs";
import { incrementalDiff } from "./range-diff.mjs";

const STATE = /<!-- pockettrash:review-state ([A-Za-z0-9_-]+) -->/;

// Open findings, kept in the App's own review so the next review can pick them up.
// Base64url, so no review text can close the comment early.
export function encodeReviewState(state) {
  return `<!-- pockettrash:review-state ${Buffer.from(JSON.stringify(state)).toString("base64url")} -->`;
}

// Marks an inline comment, so a later review can find the thread for a finding.
export function findingMarker(id) {
  return `<!-- pockettrash:finding ${id} -->`;
}

function decode(body) {
  try {
    const state = JSON.parse(
      Buffer.from(STATE.exec(body)[1], "base64url").toString("utf8"),
    );
    const valid =
      /^[0-9a-f]{40}$/.test(state.reviewedSha) &&
      (state.runId === undefined || typeof state.runId === "string") &&
      Array.isArray(state.findings) &&
      state.findings.every(
        (finding) =>
          typeof finding.id === "string" &&
          ["P0", "P1", "P2"].includes(finding.severity) &&
          typeof finding.title === "string" &&
          typeof finding.file === "string" &&
          (finding.line === undefined || Number.isInteger(finding.line)) &&
          typeof finding.inline === "boolean",
      ) &&
      new Set(state.findings.map(({ id }) => id)).size ===
        state.findings.length;
    return valid ? state : null;
  } catch {
    return null;
  }
}

/**
 * The newest review state written by the App, or null. A run skips the state
 * it wrote itself, so a retried publication doesn't carry its own findings.
 */
export function latestReviewState(reviews, appSlug, excludeRunId) {
  const states = reviews
    .filter(
      ({ user, body }) =>
        user?.type === "Bot" &&
        user.login === `${appSlug}[bot]` &&
        STATE.test(body ?? ""),
    )
    .map(({ body }) => decode(body))
    .filter(
      (state) => excludeRunId === undefined || state?.runId !== excludeRunId,
    );
  return states.at(-1) ?? null;
}

export async function listReviews(repository, pullNumber, token, fetch) {
  const reviews = [];
  for (let page = 1; ; page += 1) {
    const batch = await githubJson(
      `/repos/${repository}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
      token,
      fetch,
    );
    if (!Array.isArray(batch))
      throw new TypeError("Invalid GitHub review list");
    reviews.push(...batch);
    if (batch.length < 100) break;
  }
  return reviews;
}

/**
 * Finds the App's last review and, when there is one, writes what Claude needs
 * for a re-review into the workspace: `incremental.diff` and
 * `previous-review.json`. Returns the comparison for the artifact and the
 * prompt text, both empty on a first review.
 */
export async function prepareReReview({
  identity,
  token,
  appSlug,
  runId,
  workspace,
  fetch = globalThis.fetch,
  diff = incrementalDiff,
}) {
  let previous;
  try {
    previous = latestReviewState(
      await listReviews(identity.repository, identity.pullNumber, token, fetch),
      appSlug,
      runId,
    );
  } catch {
    // Without the last review this is a first review, and nothing carries forward.
    previous = null;
  }
  if (!previous) return { comparison: null, prompt: "" };
  const baseline = previous.reviewedSha;
  let result = { status: "unchanged" };
  if (baseline !== identity.headSha) {
    const dir = await mkdtemp(join(tmpdir(), "pr-review-versions-"));
    try {
      const mergeBase = async (sha) =>
        (
          await githubJson(
            `/repos/${identity.repository}/compare/${identity.baseSha}...${sha}?per_page=1`,
            token,
            fetch,
          )
        ).merge_base_commit.sha;
      result = await diff({
        url: `https://github.com/${identity.repository}.git`,
        token,
        dir,
        beforeSha: baseline,
        headSha: identity.headSha,
        oldBase: await mergeBase(baseline),
        newBase: await mergeBase(identity.headSha),
      });
    } catch (error) {
      result = { status: "unavailable", reason: error.message };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const comparison =
    result.status === "unavailable"
      ? { baseline, status: "full", reason: result.reason }
      : { baseline, status: result.status };
  await writeFile(
    join(workspace, "previous-review.json"),
    `${JSON.stringify({ reviewedSha: baseline, openFindings: previous.findings }, null, 2)}\n`,
  );
  if (result.status === "incremental")
    await writeFile(join(workspace, "incremental.diff"), `${result.diff}\n`);
  const scope = {
    incremental:
      "`incremental.diff` holds what changed since then, with rebases left out. A line starting with `+` is in the PR's diff now but wasn't then, and `-` the other way round, so `+` can mark a line the PR now removes: read the file under `repo/` for its current content. Focus on those changes, and read the rest of the PR when they need it.",
    unchanged:
      "The PR's changes are the same as at that review, apart from any rebase. Report no new findings; only check whether the open findings are now fixed.",
    full: "Comparing the two versions failed, so review the whole PR.",
  }[comparison.status];
  return {
    comparison,
    prompt: `## Re-review\n\nThe last review covered commit ${baseline}. ${scope}\n\n\`previous-review.json\` lists the findings still open from earlier reviews, each with an \`id\`. Don't report them again. When the PR now fixes one, put its \`id\` in \`fixedFindings\`.`,
  };
}
