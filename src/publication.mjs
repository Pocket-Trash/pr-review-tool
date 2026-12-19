import { missingSchemaChanges } from "./visual-validation.mjs";
import {
  renderFinding,
  renderReview,
  validateConfig,
  validateReview,
  validateRun,
  validateTask,
  validateVisualAnalysis,
  validateVisualPhase,
  validateCodeReview,
} from "./review.mjs";
import { sanitizeVisuals, missingRequiredVisuals } from "./visuals.mjs";
import { githubRequestError } from "./events.mjs";
import {
  encodeReviewState,
  findingMarker,
  latestReviewState,
} from "./review-state.mjs";
import {
  COMMENT_MARKER,
  VISUAL_COMMENT_MARKER,
  findOwnedMarkerComment,
  laneRunStamp,
  withVisualRerun,
  hasCheckedVisualRerun,
  assertLaneRunOrder,
  StaleReviewError,
} from "./comment-controls.mjs";
export {
  COMMENT_MARKER,
  VISUAL_COMMENT_MARKER,
  findOwnedMarkerComment,
  StaleReviewError,
} from "./comment-controls.mjs";

export const CHECK_NAME = "Pocket Trash PR Review";
export const VISUAL_CHECK_NAME = "Pocket Trash PR Visuals";
export const COMMENT_LIMIT = 60_000;
const conclusions = new Set([
  "success",
  "neutral",
  "failure",
  "timed_out",
  "cancelled",
]);

export function sanitizePublishedText(value) {
  return (
    String(value)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .replace(/<!--([\s\S]*?)-->/g, "&lt;!--$1--&gt;")
      .replace(/<\/?[a-z][^>]*>/gi, (tag) =>
        tag.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      )
      // Images load on view and links on click, so either can send code out.
      // Every inline or reference link and image needs "](" or "]:"; a
      // zero-width space breaks them all and stays invisible in quoted code.
      .replace(/\](?=[(:])/g, "]\u200b")
      .replace(/(https?|ftp):(?=\\?\/\\?\/)/gi, "$1:\u200b")
      .replace(/www\./gi, "www\u200b.")
      .replace(/@(?!\u200b)(?=[\w-])/g, "@\u200b")
  );
}

function sanitizeReview(review) {
  return {
    overview: sanitizePublishedText(review.overview),
    ...(review.findings
      ? {
          findings: review.findings.map((finding) =>
            Object.fromEntries(
              Object.entries(finding).map(([key, value]) => [
                key,
                typeof value === "string"
                  ? sanitizePublishedText(value)
                  : value,
              ]),
            ),
          ),
        }
      : {}),
    ...(review.diagrams
      ? {
          diagrams: review.diagrams.map((diagram) => ({
            ...diagram,
            title: sanitizePublishedText(diagram.title),
          })),
        }
      : {}),
    changedAreas: review.changedAreas.map((area) => ({
      area: sanitizePublishedText(area.area),
      summary: sanitizePublishedText(area.summary),
    })),
    coverageGaps: review.coverageGaps.map(sanitizePublishedText),
  };
}

// P0 and P1 block a merge; P2 does not.
const blocks = ({ severity }) => severity !== "P2";
const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

// The opening callout, in Pullfrog's format so both reviews read the same way.
function verdict(findings) {
  if (!findings.length) return "> ✅ No new issues found.";
  const counts = ["P0", "P1", "P2"]
    .map((severity) => [
      severity,
      findings.filter((finding) => finding.severity === severity).length,
    ])
    .filter(([, count]) => count)
    .map(([severity, count]) => `${count} ${severity}`)
    .join(", ");
  const blocking = findings.filter(blocks).length;
  const nonBlocking = plural(
    findings.length - blocking,
    "non-blocking finding",
  );
  // Pullfrog marks a P0 as a caution and any other blocker as important.
  const alert = findings.some(({ severity }) => severity === "P0")
    ? "CAUTION"
    : "IMPORTANT";
  return blocking
    ? `> [!${alert}]\n> ${plural(blocking, "blocking finding")} and ${nonBlocking} (${counts}).`
    : `> ℹ️ No blocking issues — ${nonBlocking} (${counts}).`;
}

const bySeverity = (a, b) => a.severity.localeCompare(b.severity);

const carriedLine = ({ severity, title, file, line }) =>
  `- ${severity}: ${sanitizePublishedText(title)} (${sanitizePublishedText(file)}${line ? `:${line}` : ""})`;

function scope(comparison) {
  if (!comparison) return "";
  const { baseline, status, reason } = comparison;
  return {
    incremental: `This review covers the changes since ${baseline}.`,
    unchanged: `Nothing changed since the last review of ${baseline}, apart from any rebase.`,
    full: `Comparing with the last review (${baseline}) failed${reason ? ` (${reason})` : ""}, so this review covers the whole PR.`,
  }[status];
}

function statusFindings(findings) {
  return `${verdict(findings)}${findings.length ? "\n\nThe findings are in this pull request's review." : ""}`;
}

function reviewSummary({
  findings,
  listed,
  carried = [],
  carriedCount = false,
  comparison,
  reviewedSha,
}) {
  // Inline findings are not listed here, so a group can hold only carried ones.
  const group = (heading, inGroup) => {
    const shown = listed.filter(inGroup);
    const old = carriedCount ? [] : carried.filter(inGroup).sort(bySeverity);
    return (
      (shown.length || old.length) &&
      [
        `## ${heading}`,
        ...shown.map(renderFinding),
        old.length &&
          `### Still open from earlier reviews\n\n${old.map(carriedLine).join("\n")}`,
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  };
  return [
    "## PR Review",
    verdict([...findings, ...carried]),
    scope(comparison),
    group("Blocking", blocks),
    group("Non-blocking", (finding) => !blocks(finding)),
    carried.length &&
      carriedCount &&
      `## Still open from earlier reviews\n\nEarlier reviews left ${plural(carried.length, "open finding")}, ${carried.filter(blocks).length} of them blocking.`,
    `Reviewed commit: ${reviewedSha}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function validComparison(comparison) {
  if (comparison == null) return null;
  if (
    !/^[0-9a-f]{40}$/.test(comparison.baseline) ||
    !["incremental", "unchanged", "full"].includes(comparison.status)
  )
    throw new TypeError("artifact comparison is invalid");
  return {
    baseline: comparison.baseline,
    status: comparison.status,
    ...(typeof comparison.reason === "string" && comparison.reason
      ? { reason: sanitizePublishedText(comparison.reason.slice(0, 300)) }
      : {}),
  };
}

const THREADS = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          comments(first: 100) { nodes { databaseId body author { __typename login } } }
        }
      }
    }
  }
}`;
const RESOLVE = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id } }
}`;

// Right-side lines of a diff patch: the only lines a review comment can name.
function commentableLines(patch = "") {
  const lines = new Set();
  let line = 0;
  for (const text of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) line = Number(hunk[1]);
    else if (text[0] === "+" || text[0] === " ") lines.add(line++);
  }
  return lines;
}

function operationalBody(
  conclusion,
  detail,
  runUrl,
  task,
  reviewedSha,
  reviewOnly = false,
  config,
) {
  const status = conclusion.replaceAll("_", " ");
  const safeDetail = sanitizePublishedText(
    detail || "No diagnostic was available.",
  );
  const safeRunUrl =
    /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(
      runUrl || "",
    )
      ? runUrl
      : null;
  const visualOnly = task === "visuals";
  if (visualOnly)
    return `## PR Visuals\n\n## Analysis status\n\n${conclusion === "neutral" ? "No diagrams were generated." : `No diagrams were published because visual analysis ${conclusion === "timed_out" ? "timed out" : conclusion === "cancelled" ? "was cancelled" : "failed"}.`}\n\nReason: ${safeDetail}\n\n**Run and cost details**\n\n- Conclusion: ${status}${reviewedSha ? `\n- Requested SHA: ${sanitizePublishedText(reviewedSha)}` : ""}${safeRunUrl ? `\n- Run: [${safeRunUrl.slice("https://github.com/".length)}](${safeRunUrl})` : ""}\n- Configured model / effort: ${sanitizePublishedText(config?.model || "unknown")} / not explicitly set\n`;
  return `${reviewOnly ? "## PR Review\n\n" : ""}## Overview\n\nThe automated review ended with an operational **${status}** result.\n\n## Findings\n\nNo advisory findings were published because analysis did not complete successfully.\n\n${reviewOnly ? "" : "## Architecture and schema\n\nNo diagram was published.\n\n"}## Changed areas\n\n- Review system only; pull-request changes were not assessed.\n\n## Coverage gaps\n\n- ${safeDetail}\n\n**Run and cost details**\n\n- Conclusion: ${status}${reviewOnly && reviewedSha ? `\n- Reviewed SHA: ${sanitizePublishedText(reviewedSha)}` : ""}${safeRunUrl ? `\n- Run: [${safeRunUrl.slice("https://github.com/".length)}](${safeRunUrl})` : ""}\n- Configured model / effort: ${sanitizePublishedText(config?.model || "unknown")} / not explicitly set\n`;
}

export async function preparePublication(artifact, fallback = {}) {
  const task = validateTask(fallback.task);
  const reviewOnly = fallback.reviewOnly === true;
  if (reviewOnly && task !== "review")
    throw new TypeError("review-only publication requires the review lane");
  const stamp =
    task === "visuals" || reviewOnly
      ? laneRunStamp(task, fallback.runId, fallback.runAttempt)
      : "";
  const visualPhase = validateVisualPhase(fallback.visualPhase);
  if (validateVisualPhase(artifact?.config?.visualPhase) > visualPhase)
    throw new TypeError(
      "artifact visual phase is not activated in this workflow",
    );
  if ((task === "visuals" || reviewOnly) && artifact?.task !== task)
    throw new TypeError(
      `${task === "visuals" ? "visual" : "review-only"} publication requires a ${task === "visuals" ? "visual" : "review-only"} artifact`,
    );
  if (artifact?.task && artifact.task !== task)
    throw new TypeError("artifact task does not match the publication lane");
  if (artifact?.config && validateTask(artifact.config.task) !== task)
    throw new TypeError(
      "artifact configuration does not match the publication lane",
    );
  if (task === "visuals" && artifact?.review != null)
    validateVisualAnalysis(artifact.review, artifact.config?.visualPhase);
  if (reviewOnly && artifact?.config && artifact.config.task !== "review")
    throw new TypeError(
      "review-only publication requires explicit review configuration",
    );
  if (reviewOnly && artifact?.review != null)
    validateCodeReview(artifact.review);
  if (
    (task === "visuals" || reviewOnly) &&
    artifact?.run &&
    String(artifact.run.runId) !== String(fallback.runId)
  )
    throw new TypeError("artifact run does not match the publication run");
  if (
    fallback.reviewedSha &&
    artifact?.run &&
    artifact.run.reviewedSha !== fallback.reviewedSha
  )
    throw new TypeError("artifact SHA does not match the publication SHA");
  const marker = task === "visuals" ? VISUAL_COMMENT_MARKER : COMMENT_MARKER;
  const conclusion = conclusions.has(artifact?.conclusion)
    ? artifact.conclusion
    : conclusions.has(fallback.conclusion)
      ? fallback.conclusion
      : "failure";
  let content;
  let findings;
  let fixedFindings;
  let comparison;
  if (conclusion === "success") {
    const config = validateConfig(artifact.config);
    const sanitized = sanitizeReview(
      task === "visuals"
        ? validateVisualAnalysis(artifact.review, config.visualPhase)
        : reviewOnly
          ? validateCodeReview(artifact.review)
          : validateReview(artifact.review),
    );
    const review = reviewOnly
      ? sanitized
      : await sanitizeVisuals(
          sanitized,
          task === "visuals" ? artifact.visualRequirements : undefined,
        );
    if (
      task === "visuals" &&
      artifact.visualValidation &&
      !artifact.visualRequirements
    )
      throw new TypeError(
        "Visual validation requires trusted eligibility metadata",
      );
    if (
      task === "visuals" &&
      (missingRequiredVisuals(review, artifact.visualRequirements).length ||
        missingSchemaChanges(review, artifact.visualValidation?.schemaChanges)
          .length)
    )
      return {
        conclusion: "failure",
        body: withVisualRerun(
          `${marker}\n${stamp}${operationalBody("failure", "Required visual diagrams are missing after publication validation.", fallback.runUrl, task, fallback.reviewedSha, reviewOnly, artifact.config)}`,
          task,
        ),
      };
    const run = validateRun(artifact.run);
    if (reviewOnly) {
      // The review posts the findings; path keeps the raw file name to match the diff.
      findings = review.findings.map((finding, index) => ({
        ...finding,
        // Unique across runs, so a second review of one commit reuses no id.
        id: `${run.runId}.${fallback.runAttempt ?? "1"}-${index}`,
        path: artifact.review.findings[index].file,
      }));
      fixedFindings = artifact.review.fixedFindings ?? [];
      comparison = validComparison(artifact.comparison);
    }
    content = renderReview(
      config,
      review,
      {
        ...run,
        selectedSkills: run.selectedSkills.map(sanitizePublishedText),
        skillOverrides: run.skillOverrides.map(sanitizePublishedText),
      },
      {
        evidenceUrl: fallback.runUrl,
        findingsText: findings && statusFindings(findings),
      },
    );
  } else {
    content = operationalBody(
      conclusion,
      artifact?.diagnostics?.join("; ") || fallback.detail,
      fallback.runUrl,
      task,
      fallback.reviewedSha,
      reviewOnly,
      artifact?.config,
    );
  }
  const prefix = `${marker}\n${stamp}`;
  let body = withVisualRerun(`${prefix}${content}`, task);
  if (
    body.length > COMMENT_LIMIT ||
    (findings &&
      reviewSummary({
        findings,
        listed: findings,
        comparison,
        reviewedSha: fallback.reviewedSha,
      }).length > COMMENT_LIMIT)
  ) {
    body = withVisualRerun(
      `${prefix}${operationalBody(
        "failure",
        `Rendered review exceeded the ${COMMENT_LIMIT.toLocaleString("en-US")} character limit.`,
        fallback.runUrl,
        task,
        fallback.reviewedSha,
        reviewOnly,
        artifact?.config,
      )}`,
      task,
    );
    return { body, conclusion: "failure" };
  }
  return {
    body,
    conclusion,
    ...(findings
      ? {
          findings,
          fixedFindings,
          comparison,
          statusFindings: statusFindings(findings),
        }
      : {}),
  };
}

export async function publishReview({
  task = "review",
  reviewOnly = false,
  visualPhase = 1,
  runId,
  runAttempt = "1",
  artifact,
  token,
  repository,
  pullNumber,
  expectedHeadSha,
  authenticatedAppSlug,
  expectedAppSlug = "pockettrash",
  runUrl,
  fetch = globalThis.fetch,
}) {
  validateTask(task);
  if (typeof reviewOnly !== "boolean" || (reviewOnly && task !== "review"))
    throw new TypeError("review-only publication requires the review lane");
  if (task === "visuals" || reviewOnly) laneRunStamp(task, runId, runAttempt);
  const checkName = task === "visuals" ? VISUAL_CHECK_NAME : CHECK_NAME;
  if (!token) throw new TypeError("GitHub App token is required");
  if (authenticatedAppSlug !== expectedAppSlug)
    throw new Error(`unexpected GitHub App slug: ${authenticatedAppSlug}`);
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) throw new TypeError("repository must be owner/name");
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "x-github-api-version": "2022-11-28",
  };
  const request = async (path, options = {}) => {
    const response = await fetch(`https://api.github.com${path}`, {
      ...options,
      headers: { ...headers, ...options.headers },
    });
    if (!response.ok)
      throw await githubRequestError(response, "GitHub publication request");
    return response.status === 204 ? null : response.json();
  };
  const pull = await request(`/repos/${owner}/${repo}/pulls/${pullNumber}`);
  if (pull.head?.sha !== expectedHeadSha)
    throw new StaleReviewError("refusing to publish a stale review");

  let publication;
  try {
    publication = await preparePublication(artifact, {
      task,
      reviewOnly,
      visualPhase,
      runId,
      runAttempt,
      reviewedSha: expectedHeadSha,
      conclusion: artifact?.conclusion,
      runUrl,
    });
  } catch (error) {
    publication = await preparePublication(
      {
        task,
        conclusion: "failure",
        diagnostics: [
          "Review artifact validation failed. Inspect the protected workflow logs for details.",
        ],
      },
      {
        task,
        reviewOnly,
        visualPhase,
        runId,
        runAttempt,
        runUrl,
        reviewedSha: expectedHeadSha,
      },
    );
  }
  const externalId = `pockettrash-pr-${task === "visuals" ? "visuals" : "review"}:${repository}#${pullNumber}`;
  const checkRuns = await request(
    `/repos/${owner}/${repo}/commits/${expectedHeadSha}/check-runs?check_name=${encodeURIComponent(checkName)}`,
  );
  const existingCheck = checkRuns.check_runs?.find(
    (check) =>
      check.external_id === externalId &&
      check.app?.slug === authenticatedAppSlug,
  );
  const currentPull = await request(
    `/repos/${owner}/${repo}/pulls/${pullNumber}`,
  );
  if (currentPull.head?.sha !== expectedHeadSha)
    throw new StaleReviewError("refusing to overwrite a newer review");
  const comments = [];
  for (let page = 1; ; page += 1) {
    const batch = await request(
      `/repos/${owner}/${repo}/issues/${pullNumber}/comments?per_page=100&page=${page}`,
    );
    comments.push(...batch);
    if (batch.length < 100) break;
  }
  const existingComment = findOwnedMarkerComment(
    comments,
    authenticatedAppSlug,
    task,
  );
  if (task === "visuals" || reviewOnly)
    assertLaneRunOrder(existingComment, task, runId, runAttempt);
  const latestPull = await request(
    `/repos/${owner}/${repo}/pulls/${pullNumber}`,
  );
  if (latestPull.head?.sha !== expectedHeadSha)
    throw new StaleReviewError("refusing to overwrite a newer review");
  // Leave a queued checkbox request for admission, even if this analysis completed.
  if (task === "visuals" && existingComment) {
    const current = await request(
      `/repos/${owner}/${repo}/issues/comments/${existingComment.id}`,
    );
    if (
      !findOwnedMarkerComment([current], authenticatedAppSlug, task) ||
      current.id !== existingComment.id
    )
      throw new StaleReviewError(
        "visual comment ownership changed before publication",
      );
    assertLaneRunOrder(current, task, runId, runAttempt);
    if (hasCheckedVisualRerun(current.body))
      return {
        ...publication,
        skipped: true,
        reason: "a manual visual rerun is awaiting admission",
      };
  }
  const check = existingCheck
    ? await request(`/repos/${owner}/${repo}/check-runs/${existingCheck.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          status: "in_progress",
          started_at: new Date().toISOString(),
        }),
      })
    : await request(`/repos/${owner}/${repo}/check-runs`, {
        method: "POST",
        body: JSON.stringify({
          name: checkName,
          head_sha: expectedHeadSha,
          external_id: externalId,
          status: "in_progress",
        }),
      });

  try {
    const { findings, fixedFindings = [], comparison } = publication;
    // The App's last review, when Claude compared against it; otherwise Claude
    // never saw its findings and would report them again.
    let previous = null;
    let reviews = null;
    const pullReviews = async () => {
      if (reviews) return reviews;
      const all = [];
      for (let page = 1; ; page += 1) {
        const batch = await request(
          `/repos/${owner}/${repo}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
        );
        all.push(...batch);
        if (batch.length < 100) break;
      }
      return (reviews = all);
    };
    if (findings && comparison)
      previous = latestReviewState(
        await pullReviews(),
        authenticatedAppSlug,
        String(runId),
      );
    const fixed = new Set(fixedFindings);
    const graphql = async (query, variables) => {
      const result = await request("/graphql", {
        method: "POST",
        body: JSON.stringify({ query, variables }),
      });
      if (result.errors?.length)
        throw new Error(
          `GitHub GraphQL request failed: ${result.errors[0].type ?? "error"}`,
        );
      return result.data;
    };
    const ours = (author) =>
      author?.__typename === "Bot" &&
      [authenticatedAppSlug, `${authenticatedAppSlug}[bot]`].includes(
        author.login,
      );
    const tidy =
      previous?.findings.filter(({ id, inline }) => inline && fixed.has(id)) ??
      [];
    let carried = previous?.findings.filter(({ id }) => !fixed.has(id)) ?? [];
    // Threads of earlier inline findings: one a person resolved stops counting,
    // and a fixed one is closed below. Best effort, so a failure is only noted.
    let threads = null;
    let tidyError;
    if (tidy.length || carried.some(({ inline }) => inline))
      try {
        threads = [];
        for (let cursor = null; ; ) {
          const page = (
            await graphql(THREADS, {
              owner,
              repo,
              number: Number(pullNumber),
              cursor,
            })
          ).repository.pullRequest.reviewThreads;
          threads.push(...page.nodes);
          if (!page.pageInfo.hasNextPage) break;
          cursor = page.pageInfo.endCursor;
        }
      } catch (error) {
        threads = null;
        tidyError = error;
      }
    const threadOf = (id) =>
      threads?.find(
        ({ comments }) =>
          comments.nodes[0]?.body.includes(findingMarker(id)) &&
          ours(comments.nodes[0].author),
      );
    carried = carried.filter(
      ({ id, inline }) => !(inline && threadOf(id)?.isResolved),
    );
    const lines = new Map();
    if (findings?.some(({ severity, line }) => severity !== "P2" && line))
      for (let page = 1; ; page += 1) {
        const batch = await request(
          `/repos/${owner}/${repo}/pulls/${pullNumber}/files?per_page=100&page=${page}`,
        );
        for (const file of batch)
          lines.set(file.filename, commentableLines(file.patch));
        if (batch.length < 100) break;
      }
    let blocked = false;
    const inline = (findings || []).filter(
      ({ severity, path, line }) =>
        severity !== "P2" && lines.get(path)?.has(line),
    );
    if (findings) {
      const summaryWith = (carriedCount) =>
        reviewSummary({
          findings,
          listed: findings
            .filter((finding) => !inline.includes(finding))
            .sort(bySeverity),
          carried,
          carriedCount,
          comparison,
          reviewedSha: expectedHeadSha,
        });
      let summary = summaryWith(false);
      const stateValue = {
        reviewedSha: expectedHeadSha,
        runId: String(runId),
        findings: [
          // The real path, so Claude can open it; rendering sanitizes it.
          ...findings.map(({ id, severity, title, path, line }, index) => ({
            id,
            severity,
            title,
            file: path,
            ...(line ? { line } : {}),
            inline: inline.includes(findings[index]),
          })),
          ...carried,
        ],
      };
      let state = encodeReviewState(stateValue);
      // Past GitHub's body limit, list carried findings as a count, then shorten
      // the saved titles, and last keep only untitled P0 and P1 findings, so a
      // later review still sees the blockers and does not approve.
      if (summary.length + state.length > 65_000) summary = summaryWith(true);
      if (summary.length + state.length > 65_000)
        state = encodeReviewState({
          ...stateValue,
          findings: stateValue.findings.map((finding) => ({
            ...finding,
            title: finding.title.slice(0, 60),
          })),
        });
      if (summary.length + state.length > 65_000)
        state = encodeReviewState({
          ...stateValue,
          findings: stateValue.findings
            .filter(({ severity }) => severity !== "P2")
            .map((finding) => ({ ...finding, title: "" })),
        });
      // Like Pullfrog: approve when no P0 or P1 is open, otherwise comment. It
      // never requests changes. It goes first, so a failed review leaves the
      // last status comment in place.
      blocked = [...findings, ...carried].some(
        ({ severity }) => severity !== "P2",
      );
      await request(`/repos/${owner}/${repo}/pulls/${pullNumber}/reviews`, {
        method: "POST",
        body: JSON.stringify({
          commit_id: expectedHeadSha,
          event: blocked ? "COMMENT" : "APPROVE",
          body: `${summary}\n\n${state}`,
          comments: inline.map((finding) => ({
            path: finding.path,
            line: finding.line,
            side: "RIGHT",
            body: `${renderFinding(finding)}\n\n${findingMarker(finding.id)}`,
          })),
        }),
      });
    }
    // The status verdict counts carried findings too, like the review's.
    const statusBody = findings
      ? publication.body.replace(
          `## Findings\n\n${publication.statusFindings}`,
          () => `## Findings\n\n${statusFindings([...findings, ...carried])}`,
        )
      : publication.body;
    if (existingComment)
      await request(
        `/repos/${owner}/${repo}/issues/comments/${existingComment.id}`,
        { method: "PATCH", body: JSON.stringify({ body: statusBody }) },
      );
    else
      await request(`/repos/${owner}/${repo}/issues/${pullNumber}/comments`, {
        method: "POST",
        body: JSON.stringify({ body: statusBody }),
      });
    // A COMMENT review leaves an earlier approval standing, so a blocked review
    // dismisses the App's own approvals. A failure fails the check.
    if (blocked)
      for (const { id, user, state } of await pullReviews())
        if (
          state === "APPROVED" &&
          user?.type === "Bot" &&
          user.login === `${authenticatedAppSlug}[bot]`
        )
          await request(
            `/repos/${owner}/${repo}/pulls/${pullNumber}/reviews/${id}/dismissals`,
            {
              method: "PUT",
              body: JSON.stringify({
                message: `A later review of ${expectedHeadSha} found blocking findings.`,
                event: "DISMISS",
              }),
            },
          );
    for (const { id } of threads ? tidy : []) {
      const thread = threadOf(id);
      // Only an open thread of the App's own, with no reply from a person.
      if (
        !thread ||
        thread.isResolved ||
        !thread.comments.nodes.every(({ author }) => ours(author))
      )
        continue;
      try {
        await graphql(RESOLVE, { threadId: thread.id });
      } catch {
        // Resolving can need write access to code, which the App doesn't hold.
        try {
          await request(
            `/repos/${owner}/${repo}/pulls/${pullNumber}/comments/${thread.comments.nodes[0].databaseId}/replies`,
            {
              method: "POST",
              body: JSON.stringify({ body: `Fixed in ${expectedHeadSha}.` }),
            },
          );
        } catch (error) {
          tidyError = error;
        }
      }
    }
    await request(`/repos/${owner}/${repo}/check-runs/${check.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        status: "completed",
        conclusion: publication.conclusion,
        completed_at: new Date().toISOString(),
        output: {
          title: `${checkName}: ${publication.conclusion}`,
          summary: `${findings ? "The review and its status comment were posted" : "The persistent review comment was updated"} for ${expectedHeadSha}.${tidyError ? ` Some fixed threads could not be closed: ${sanitizePublishedText(tidyError.message)}` : ""}`,
        },
      }),
    });
    return publication;
  } catch (error) {
    try {
      await request(`/repos/${owner}/${repo}/check-runs/${check.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          status: "completed",
          conclusion: "failure",
          completed_at: new Date().toISOString(),
          output: {
            title: `${checkName}: publication failed`,
            summary: sanitizePublishedText(error.message),
          },
        }),
      });
    } catch {
      // Preserve the original publication error.
    }
    throw error;
  }
}
