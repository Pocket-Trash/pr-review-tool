import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { renderReview, validateProductionRoute } from "../src/review.mjs";

const fixture = (name) => new URL(`fixtures/${name}`, import.meta.url);
const json = async (name) => JSON.parse(await readFile(fixture(name), "utf8"));

test("fixture CLI renders the review contract without external services", async () => {
  const result = spawnSync(
    process.execPath,
    [
      "src/fixture.mjs",
      "test/fixtures/config.valid.json",
      "test/fixtures/review.valid.json",
      "test/fixtures/run.valid.json",
    ],
    { encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    await readFile(fixture("review.expected.md"), "utf8"),
  );
});

test("fixture CLI rejects invalid trusted configuration before other inputs", () => {
  const result = spawnSync(
    process.execPath,
    [
      "src/fixture.mjs",
      "package.json",
      "missing-review.json",
      "missing-run.json",
    ],
    { encoding: "utf8" },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /config must be free of unknown fields/);
  assert.doesNotMatch(result.stderr, /ENOENT/);
});

test("renderer rejects malformed model results", async () => {
  const config = await json("config.valid.json");
  const review = await json("review.valid.json");
  const run = await json("run.valid.json");

  assert.throws(
    () =>
      renderReview(
        config,
        { ...review, findings: [{ severity: "urgent" }] },
        run,
      ),
    /review\.findings\[0\] must be free of unknown fields|review\.findings\[0\]\.severity/,
  );
});

test("renderer records trusted manual skill overrides", async () => {
  const output = renderReview(
    await json("config.valid.json"),
    await json("review.valid.json"),
    {
      ...(await json("run.valid.json")),
      skillOverrides: ["tanstack-router: trusted selection"],
    },
  );
  assert.match(output, /Skill overrides: tanstack-router: trusted selection/);
});

test("reviews route only to Claude Code and visuals cannot use it", async () => {
  const config = await json("config.valid.json");
  const claude = { ...config, provider: "claude", model: "claude-opus-5-5" };
  assert.equal(validateProductionRoute(claude), claude);
  for (const provider of ["cheaperinference", "openrouter"])
    assert.throws(
      () => validateProductionRoute({ ...config, provider }),
      /config\.provider must be claude for reviews/,
    );
  const visuals = await json("config.visuals-approved.json");
  assert.throws(
    () => validateProductionRoute({ ...visuals, provider: "claude" }),
    /config\.provider must be cheaperinference or openrouter for visuals/,
  );
});

test("codex is a known provider that config rejects with a clear message", async () => {
  const config = await json("config.valid.json");
  assert.throws(
    () => validateProductionRoute({ ...config, provider: "codex" }),
    /config\.provider must be claude: Codex reviews are not supported yet/,
  );
  const visuals = await json("config.visuals-approved.json");
  assert.throws(
    () => validateProductionRoute({ ...visuals, provider: "codex" }),
    /config\.provider must be cheaperinference or openrouter for visuals/,
  );
  assert.throws(
    () => validateProductionRoute({ ...config, provider: "gpt" }),
    /config\.provider must be cheaperinference, openrouter or claude/,
  );
});

test("owner-approved Phase 1 route is exact and cannot fail over", async () => {
  const config = await json("config.visuals-approved.json");
  assert.equal(validateProductionRoute(config), config);
  for (const change of [
    { provider: "cheaperinference" },
    { model: "z-ai/glm-5.3" },
    { model: "anthropic/claude-sonnet-5.5:other" },
  ])
    assert.throws(
      () => validateProductionRoute({ ...config, ...change }),
      /owner-approved Phase 1 route/,
    );
  assert.throws(
    () => validateProductionRoute({ ...config, visualPhase: 2 }),
    /until the production routing decision/,
  );
  assert.throws(
    () => validateProductionRoute({ ...config, task: "review" }),
    /must be claude for reviews/,
  );
});

test("code review findings use P0, P1 and P2, and may have no line", async () => {
  const { validateCodeReview } = await import("../src/review.mjs");
  const finding = {
    severity: "P1",
    title: "Lost update",
    file: "src/queue.ts",
    line: 12,
    evidence: "Two writers read then write the same row.",
    impact: "One write is lost.",
    recommendation: "Use a conditional update.",
  };
  const review = (findings) => ({
    overview: "Queue change.",
    findings,
    changedAreas: [],
    coverageGaps: [],
  });
  const { line, ...lineless } = finding;
  for (const findings of [
    [finding],
    [{ ...finding, severity: "P0" }],
    [{ ...lineless, severity: "P2" }],
  ])
    assert.deepEqual(validateCodeReview(review(findings)).findings, findings);
  for (const bad of [
    { ...finding, severity: "high" },
    { ...finding, line: 0 },
    { ...finding, line: null },
  ])
    assert.throws(() => validateCodeReview(review([bad])), /findings\[0\]/);
  const markdown = renderReview(
    { ...(await json("config.valid.json")), task: "review" },
    review([{ ...lineless, severity: "P2" }]),
    await json("run.valid.json"),
  );
  assert.match(
    markdown,
    /### P2 \(non-blocking\): Lost update\n\n\*\*src\/queue\.ts\*\* — /,
  );
});

test("review configs may list trusted rule files from the base branch", async () => {
  const { validateConfig } = await import("../src/review.mjs");
  const config = await json("config.review-only.json");
  const rules = ["AGENTS.md", "docs/coding-standards.md"];
  assert.deepEqual(validateConfig({ ...config, rules }).rules, rules);
  for (const bad of [
    ["../x.md"],
    ["/etc/passwd"],
    [""],
    ["a//b.md"],
    "AGENTS.md",
  ])
    assert.throws(
      () => validateConfig({ ...config, rules: bad }),
      /config\.rules/,
    );
  assert.throws(
    () => validateConfig({ ...config, provider: "openrouter", rules }),
    /config\.rules/,
  );
  const visuals = await json("config.valid.json");
  assert.throws(() => validateConfig({ ...visuals, rules }), /config\.rules/);
});
