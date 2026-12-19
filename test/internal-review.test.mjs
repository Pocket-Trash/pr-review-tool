import assert from "node:assert/strict";
import test from "node:test";
import { parseTrustedBots, resolveReviewEvent } from "../src/events.mjs";

const repository = "Pocket-Trash/example";
const internalPull = () => ({
  number: 42,
  state: "open",
  draft: false,
  user: { login: "author" },
  base: { sha: "base-sha", ref: "main" },
  head: { sha: "head-sha", repo: { full_name: repository, fork: false } },
});

const github =
  (pull, permissions = {}) =>
  async (url) => {
    if (url.endsWith("/pulls/42")) return new Response(JSON.stringify(pull));
    const login = url.match(/\/collaborators\/([^/]+)\/permission$/)?.[1];
    // GitHub answers "is not a user" for App bot logins.
    if (login?.endsWith("%5Bbot%5D"))
      return new Response("{}", { status: 404 });
    if (login)
      return new Response(
        JSON.stringify({ permission: permissions[login] ?? "write" }),
      );
    throw new Error(`unexpected request: ${url}`);
  };

const events = {
  comment: () => ({
    action: "created",
    repository: { full_name: repository },
    issue: { number: 42, pull_request: {} },
    comment: { body: "!pockettrash review", user: { login: "trigger" } },
    sender: { login: "trigger" },
  }),
  "new PR": (pull) => ({
    action: "opened",
    repository: { full_name: repository },
    pull_request: pull,
    sender: { login: "trigger" },
  }),
  push: (pull) => ({
    action: "synchronize",
    repository: { full_name: repository },
    pull_request: pull,
    sender: { login: "trigger" },
  }),
};

const cases = {
  "a fork PR": [
    (pull) => {
      pull.head.repo = { full_name: "someone/example", fork: true };
    },
  ],
  "a PR to another branch": [
    (pull) => {
      pull.base.ref = "release";
    },
  ],
  "an author without write access": [() => {}, { author: "read" }],
  "a trigger without write access": [() => {}, { trigger: "read" }],
};

for (const [name, build] of Object.entries(events)) {
  test(`${name}: an internal PR gets a review`, async () => {
    const pull = internalPull();
    const result = await resolveReviewEvent(
      build(pull),
      "token",
      github(pull),
      "review",
    );
    assert.equal(result.shouldRun, true);
    assert.equal(result.headSha, "head-sha");
  });

  for (const [label, [change, permissions]] of Object.entries(cases))
    test(`${name}: ${label} is not eligible`, async () => {
      const pull = internalPull();
      change(pull);
      const result = await resolveReviewEvent(
        build(pull),
        "token",
        github(pull, permissions),
        "review",
      );
      assert.equal(result.shouldRun, false);
      assert.match(result.reason, /not eligible|not authorized/);
    });
}

test("visual events keep their own rules for forks and other branches", async () => {
  const pull = internalPull();
  pull.head.repo = { full_name: "someone/example", fork: true };
  pull.base.ref = "release";
  const result = await resolveReviewEvent(
    events["new PR"](pull),
    "token",
    async () => new Response("[]"),
    "visuals",
  );
  assert.equal(result.shouldRun, true);
  assert.equal(result.fork, true);
});

const bot = { login: "github-actions[bot]", type: "Bot" };

for (const [name, build] of Object.entries(events))
  test(`${name}: a bot-authored PR is not eligible`, async () => {
    const pull = internalPull();
    pull.user = bot;
    const result = await resolveReviewEvent(
      build(pull),
      "token",
      github(pull),
      "review",
    );
    assert.deepEqual(result, {
      shouldRun: false,
      reason: "not eligible: the PR author is a bot",
    });
  });

for (const name of ["new PR", "push"])
  test(`${name}: a push by a bot is not eligible`, async () => {
    const pull = internalPull();
    const result = await resolveReviewEvent(
      { ...events[name](pull), sender: bot },
      "token",
      github(pull),
      "review",
    );
    assert.deepEqual(result, {
      shouldRun: false,
      reason: "not eligible: the trigger is a bot",
    });
  });

test("comment: a bot commenter is not eligible", async () => {
  const pull = internalPull();
  const event = events.comment();
  event.comment.user = bot;
  assert.deepEqual(
    await resolveReviewEvent(event, "token", github(pull), "review"),
    { shouldRun: false, reason: "not eligible: the trigger is a bot" },
  );
});

test("comment: a PR from a deleted fork is not eligible", async () => {
  const pull = internalPull();
  pull.head.repo = null;
  assert.deepEqual(
    await resolveReviewEvent(events.comment(), "token", github(pull), "review"),
    { shouldRun: false, reason: "not eligible: the branch is in a fork" },
  );
});

const dependabot = { login: "dependabot[bot]", type: "Bot" };
const changesets = { login: "pocket-trash-changesets[bot]", type: "Bot" };
const trustedBots = new Set([dependabot.login, changesets.login]);
const review = (event, pull, permissions) =>
  resolveReviewEvent(event, "token", github(pull, permissions), "review", {
    trustedBots,
  });

for (const [name, build] of Object.entries(events))
  test(`${name}: a trusted bot-authored PR gets a review`, async () => {
    const pull = internalPull();
    pull.user = dependabot;
    const result = await review(build(pull), pull);
    assert.equal(result.shouldRun, true);
    assert.equal(result.headSha, "head-sha");
  });

for (const name of ["new PR", "push"]) {
  test(`${name}: a push by a trusted bot gets a review`, async () => {
    const pull = internalPull();
    pull.user = dependabot;
    const result = await review(
      { ...events[name](pull), sender: changesets },
      pull,
    );
    assert.equal(result.shouldRun, true);
  });

  test(`${name}: a trusted bot PR still needs a trigger with write access`, async () => {
    const pull = internalPull();
    pull.user = dependabot;
    const result = await review(events[name](pull), pull, { trigger: "read" });
    assert.deepEqual(result, {
      shouldRun: false,
      reason: "not eligible: the trigger lacks write access",
    });
  });

  test(`${name}: an unlisted bot is still not eligible when others are trusted`, async () => {
    const pull = internalPull();
    pull.user = bot;
    assert.equal(
      (await review(events[name](pull), pull)).reason,
      "not eligible: the PR author is a bot",
    );
    const human = internalPull();
    assert.equal(
      (await review({ ...events[name](human), sender: bot }, human)).reason,
      "not eligible: the trigger is a bot",
    );
  });
}

for (const [label, change] of Object.entries({
  "a fork PR": (pull) => {
    pull.head.repo = { full_name: "someone/example", fork: true };
  },
  "a PR to another branch": (pull) => {
    pull.base.ref = "release";
  },
}))
  test(`a trusted bot does not lift the rule against ${label}`, async () => {
    const pull = internalPull();
    pull.user = dependabot;
    change(pull);
    const result = await review(events["new PR"](pull), pull);
    assert.equal(result.shouldRun, false);
  });

test("a trusted login on a non-Bot account is not treated as a bot", async () => {
  const pull = internalPull();
  pull.user = { login: "dependabot[bot]", type: "User" };
  // It goes to the permission lookup, which GitHub refuses for `[bot]` logins.
  await assert.rejects(
    review(events["new PR"](pull), pull),
    /request failed: 404/,
  );
});

test("trusted bot logins must be exact name[bot] logins", () => {
  assert.deepEqual(
    [...parseTrustedBots(" dependabot[bot], pocket-trash-changesets[bot] ")],
    ["dependabot[bot]", "pocket-trash-changesets[bot]"],
  );
  assert.equal(parseTrustedBots("").size, 0);
  for (const value of ["dependabot", "*[bot]", "Dependabot[bot]", "a[bot]x"])
    assert.throws(() => parseTrustedBots(value), /invalid trusted bot login/);
});
