const automaticActions = new Set(["opened", "synchronize", "ready_for_review"]);
const manualPermissions = new Set(["write", "maintain", "admin"]);
const API = "https://api.github.com";
import {
  findOwnedMarkerComment,
  isVisualRerunToggle,
  visualAdmissionStamp,
} from "./comment-controls.mjs";

/**
 * Parses the caller's trusted bot logins, such as `dependabot[bot]`.
 * @param value - Logins separated by spaces or commas.
 * @returns The exact logins.
 * @throws When an entry is not a `name[bot]` login.
 */
export function parseTrustedBots(value = "") {
  const logins = value.split(/[\s,]+/u).filter(Boolean);
  for (const login of logins)
    if (!/^[a-z\d](?:[a-z\d-]*[a-z\d])?\[bot\]$/u.test(login))
      throw new TypeError(`invalid trusted bot login: ${login}`);
  return new Set(logins);
}

function required(value, path) {
  if (value === undefined || value === null || value === "")
    throw new TypeError(`${path} is required`);
  return value;
}

export function resolveAutomaticEvent(event, task = "review") {
  if (
    !automaticActions.has(event?.action) ||
    (task === "visuals" && event?.action === "synchronize")
  )
    return {
      shouldRun: false,
      reason: `unsupported action: ${event?.action ?? "missing"}`,
    };
  if (event.pull_request?.draft)
    return { shouldRun: false, reason: "draft pull request" };

  return {
    shouldRun: true,
    repository: required(event.repository?.full_name, "repository.full_name"),
    pullNumber: required(event.pull_request?.number, "pull_request.number"),
    baseSha: required(event.pull_request?.base?.sha, "pull_request.base.sha"),
    headSha: required(event.pull_request?.head?.sha, "pull_request.head.sha"),
    fork: required(
      event.pull_request?.head?.repo?.fork,
      "pull_request.head.repo.fork",
    ),
  };
}

function normalizedCommand(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

export async function githubJson(path, token, fetch) {
  const response = await fetch(`${API}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
  });
  if (!response.ok)
    throw new Error(`GitHub event request failed: ${response.status}`);
  return response.json();
}

export async function githubRequestError(response, operation) {
  const details = [];
  const data = await response.json().catch(() => ({}));
  if (
    [
      "Resource not accessible by integration",
      "API rate limit exceeded",
      "Bad credentials",
    ].includes(data?.message)
  )
    details.push(data.message);
  const permissions = response.headers.get("x-accepted-github-permissions");
  if (
    permissions &&
    /^[a-z_]+=(?:read|write)(?:[;, ]+[a-z_]+=(?:read|write))*$/.test(
      permissions,
    ) &&
    permissions.length <= 200
  )
    details.push(`accepted permissions: ${permissions}`);
  const requestId = response.headers.get("x-github-request-id");
  if (requestId && /^[A-Fa-f0-9:]{1,100}$/.test(requestId))
    details.push(`request: ${requestId}`);
  return new Error(
    `${operation} failed: ${response.status}${details.length ? ` (${details.join("; ")})` : ""}`,
  );
}

export async function visualComments(repository, pullNumber, token, fetch) {
  const comments = [];
  for (let page = 1; ; page++) {
    const batch = await githubJson(
      `/repos/${repository}/issues/${pullNumber}/comments?per_page=100&page=${page}`,
      token,
      fetch,
    );
    if (!Array.isArray(batch))
      throw new TypeError("Invalid GitHub comment list");
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
}

export async function matchesVisualRerun(
  current,
  event,
  token,
  fetch,
  appSlug,
) {
  if (current.body === event.comment.body) return true;
  const stamp = event.comment.body.match(
    /(?:^|\n)<!-- pockettrash:pr-visuals-run (\d+:\d+) -->/,
  )?.[1];
  if (
    !current.node_id ||
    !stamp ||
    !event.comment.body.includes(
      `<!-- pockettrash:visuals-admitted ${stamp}:`,
    ) ||
    !current.body.includes(`<!-- pockettrash:pr-visuals-run ${stamp} -->`) ||
    current.body.includes("<!-- pockettrash:visuals-admitted ")
  )
    return false;

  // GitHub cannot conditionally PATCH comments; recover only the latest human request.
  // shortcut: inspect 100 recent edits; paginate if request recovery needs older history.
  const response = await fetch(`${API}/graphql`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: `query($id: ID!) {
        node(id: $id) {
          id
          ... on IssueComment {
            userContentEdits(first: 100) {
              nodes { editedAt diff editor { __typename login } }
            }
          }
        }
      }`,
      variables: { id: current.node_id },
    }),
  });
  if (!response.ok)
    throw await githubRequestError(response, "GitHub visual edit history");
  const result = await response.json();
  if (result.errors || result.data?.node?.id !== current.node_id)
    throw new Error("GitHub visual edit history is unavailable");
  const edits = result.data.node.userContentEdits?.nodes;
  if (!Array.isArray(edits))
    throw new Error("Invalid GitHub visual edit history");
  const latest = edits.find(
    (edit) =>
      edit?.editor?.__typename !== "Bot" || edit.editor.login !== appSlug,
  );
  return (
    latest?.editor?.__typename === "User" &&
    latest.editor.login === event.sender.login &&
    latest.editedAt === event.comment.updated_at &&
    latest.diff === event.comment.body
  );
}

// Reviews spend the owner's credentials, so only same-repo PRs to main from writers qualify.
// Returns the "not eligible" result, or undefined for an internal PR.
async function ineligibleReview(
  repository,
  pull,
  triggers,
  token,
  fetch,
  trustedBots,
) {
  if (pull.head?.repo?.full_name !== repository)
    return {
      shouldRun: false,
      reason: "not eligible: the branch is in a fork",
    };
  if (pull.base?.ref !== "main")
    return {
      shouldRun: false,
      reason: "not eligible: the PR does not target main",
    };
  // App bots have no collaborator permission to look up, so only listed bots pass.
  const trusted = (user) => user?.type === "Bot" && trustedBots.has(user.login);
  if (pull.user?.type === "Bot" && !trusted(pull.user))
    return { shouldRun: false, reason: "not eligible: the PR author is a bot" };
  if (triggers.some((user) => user?.type === "Bot" && !trusted(user)))
    return { shouldRun: false, reason: "not eligible: the trigger is a bot" };
  if (!token) throw new TypeError("GITHUB_TOKEN is required");
  const author = trusted(pull.user)
    ? undefined
    : required(pull.user?.login, "pull_request.user.login");
  const logins = [
    ...new Set([
      ...(author ? [author] : []),
      ...triggers
        .filter((user) => !trusted(user))
        .map((user) => required(user?.login, "sender.login")),
    ]),
  ];
  const permissions = await Promise.all(
    logins.map((login) =>
      githubJson(
        `/repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`,
        token,
        fetch,
      ),
    ),
  );
  const denied = logins.filter(
    (_, index) => !manualPermissions.has(permissions[index].permission),
  );
  if (denied.includes(author))
    return {
      shouldRun: false,
      reason: "not eligible: the PR author lacks write access",
    };
  if (denied.length)
    return {
      shouldRun: false,
      reason: "not eligible: the trigger lacks write access",
    };
}

export async function resolveReviewEvent(
  event,
  token,
  fetch = globalThis.fetch,
  task = "review",
  {
    appSlug = "pocket-trash-pr-review",
    runId,
    runAttempt = "1",
    trustedBots = parseTrustedBots(process.env.REVIEW_TRUSTED_BOTS),
  } = {},
) {
  validateTask(task);
  const admitted = (comment) =>
    runId &&
    comment?.body?.includes(visualAdmissionStamp(event, runId, runAttempt));
  if (event?.pull_request) {
    const identity = resolveAutomaticEvent(event, task);
    if (identity.shouldRun && task === "review")
      return (
        (await ineligibleReview(
          identity.repository,
          event.pull_request,
          [event.sender],
          token,
          fetch,
          trustedBots,
        )) ?? identity
      );
    if (!identity.shouldRun || task !== "visuals") return identity;
    if (!token) throw new TypeError("GITHUB_TOKEN is required");
    const existing = findOwnedMarkerComment(
      await visualComments(
        identity.repository,
        identity.pullNumber,
        token,
        fetch,
      ),
      appSlug,
      "visuals",
    );
    if (existing && !admitted(existing))
      return {
        shouldRun: false,
        reason:
          "automatic visual attempt already claimed; request a manual rerun",
      };
    return identity;
  }
  const checkbox = task === "visuals" && isVisualRerunToggle(event, appSlug);
  if (event?.action !== "created" && !checkbox)
    return {
      shouldRun: false,
      reason: `unsupported action: ${event?.action ?? "missing"}`,
    };
  if (!event.issue?.pull_request)
    return { shouldRun: false, reason: "comment is not on a pull request" };
  if (
    !checkbox &&
    normalizedCommand(event.comment?.body) !==
      `!pockettrash ${task === "visuals" ? "visuals" : "review"}`
  )
    return {
      shouldRun: false,
      reason: `comment is not the ${task === "visuals" ? "visuals" : "review"} command`,
    };
  if (!token) throw new TypeError("GITHUB_TOKEN is required");

  const repository = required(
    event.repository?.full_name,
    "repository.full_name",
  );
  const pullNumber = required(event.issue?.number, "issue.number");
  const commenter = required(
    checkbox ? event.sender?.login : event.comment?.user?.login,
    "comment actor login",
  );
  if ((checkbox ? event.sender : event.comment?.user)?.type === "Bot")
    return {
      shouldRun: false,
      reason:
        task === "visuals"
          ? "bot reruns are not authorized"
          : "not eligible: the trigger is a bot",
    };
  const [owner, repo] = repository.split("/");
  if (!owner || !repo) throw new TypeError("repository must be owner/name");
  const [pull, permission] = await Promise.all([
    githubJson(`/repos/${owner}/${repo}/pulls/${pullNumber}`, token, fetch),
    githubJson(
      `/repos/${owner}/${repo}/collaborators/${encodeURIComponent(commenter)}/permission`,
      token,
      fetch,
    ),
  ]);
  const authorized = manualPermissions.has(permission.permission);
  if (!authorized)
    return { shouldRun: false, reason: "commenter is not authorized" };
  if (pull.state !== "open")
    return { shouldRun: false, reason: "pull request is not open" };
  if (pull.draft) return { shouldRun: false, reason: "draft pull request" };

  if (checkbox) {
    if (!Number.isSafeInteger(event.comment?.id) || event.comment.id < 1)
      return { shouldRun: false, reason: "invalid rerun comment" };
    const current = await githubJson(
      `/repos/${owner}/${repo}/issues/comments/${event.comment.id}`,
      token,
      fetch,
    );
    if (
      current.id !== event.comment.id ||
      current.issue_url !==
        `${API}/repos/${owner}/${repo}/issues/${pullNumber}` ||
      !findOwnedMarkerComment([current], appSlug, "visuals") ||
      (!admitted(current) &&
        !(await matchesVisualRerun(current, event, token, fetch, appSlug)))
    )
      return {
        shouldRun: false,
        reason: "rerun checkbox was already consumed or changed",
      };
  }

  if (task === "review") {
    // The commenter's write access is already checked above.
    const ineligible = await ineligibleReview(
      repository,
      pull,
      [],
      token,
      fetch,
      trustedBots,
    );
    if (ineligible) return ineligible;
  }
  return {
    shouldRun: true,
    repository,
    pullNumber,
    baseSha: required(pull.base?.sha, "pull_request.base.sha"),
    headSha: required(pull.head?.sha, "pull_request.head.sha"),
    fork: required(pull.head?.repo?.fork, "pull_request.head.repo.fork"),
  };
}
import { validateTask } from "./review.mjs";
