import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runClaudeReview } from "./claude.mjs";
import { runRestrictedReview } from "./opencode.mjs";
import { filterSkillOverrides } from "./skills.mjs";
import { mergeCoverageGaps } from "./evidence.mjs";
import {
  visualPrompt,
  preparedVisualRequirements,
  visualSkipReason,
} from "./visuals.mjs";
import {
  renderReview,
  validateProductionRoute,
  validateRun,
} from "./review.mjs";

const [configPath, workspace, runPath] = process.argv.slice(2);
if (!configPath || !workspace || !runPath) {
  throw new TypeError(
    "usage: node src/local-review.mjs <config.json> <workspace> <run.json>",
  );
}

const config = validateProductionRoute(
  JSON.parse(await readFile(configPath, "utf8")),
);
const run = validateRun(JSON.parse(await readFile(runPath, "utf8")));
const prepared =
  config.task === "visuals"
    ? JSON.parse(await readFile(join(workspace, "pull-request.json"), "utf8"))
    : undefined;
const requirements = prepared
  ? preparedVisualRequirements(prepared, config.visualPhase)
  : undefined;
const skipReason = requirements && visualSkipReason(requirements);
run.usage = {
  inputTokens: 0,
  cachedInputTokens: null,
  reasoningTokens: null,
  outputTokens: 0,
  modelCalls: 0,
  toolIterations: 0,
  estimatedCostUsd: 0,
};
if (skipReason) {
  process.stdout.write(
    renderReview(
      config,
      {
        overview: skipReason,
        diagrams: [],
        changedAreas: [],
        coverageGaps: prepared.omissions ?? [],
      },
      {
        ...run,
        selectedSkills: [],
        skillOverrides: [],
      },
    ),
  );
  process.exit(0);
}
let invocations = 0;
let usageReports = 0;
const addUsage = (usage) => {
  usageReports += 1;
  for (const [field, value] of Object.entries(usage)) {
    if (
      field === "estimatedCostUsd" &&
      (value === null || run.usage[field] === null)
    ) {
      run.usage[field] = null;
      continue;
    }
    if (value !== null) run.usage[field] = (run.usage[field] ?? 0) + value;
  }
};
let review;
if (config.provider === "claude") {
  invocations = 1;
  // Claude Code runs with an empty home folder, so OpenCode skills are not loaded.
  run.selectedSkills = [];
  const result = await runClaudeReview({
    token: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    model: config.model,
    prompt: config.prompt,
    workspace,
  });
  addUsage(result.usage);
  review = result.review;
} else
  review = await runRestrictedReview({
    task: config.task,
    reviewOnly: config.task === "review",
    visualPhase: config.visualPhase,
    apiKey:
      config.provider === "openrouter"
        ? process.env.OPENROUTER_API_KEY
        : process.env.CHEAPER_INFERENCE_API_KEY,
    provider: config.provider,
    model: config.model,
    skills: config.skills,
    prompt: requirements
      ? `${config.prompt}\n${visualPrompt(requirements)}`
      : config.prompt,
    visualRequirements: requirements,
    workspace,
    onSkillsResolved: (skills) => {
      run.selectedSkills = skills;
    },
    onInvocation: () => {
      invocations += 1;
    },
    onUsage: addUsage,
  });
run.skillOverrides = filterSkillOverrides(
  run.skillOverrides,
  run.selectedSkills,
);
review.coverageGaps = mergeCoverageGaps(
  review.coverageGaps,
  prepared?.omissions ?? [],
);
if (usageReports < invocations) run.usage.estimatedCostUsd = null;
if (run.usage.estimatedCostUsd === null)
  review.coverageGaps.push(
    "Complete inference cost metadata was unavailable; total cost is unknown.",
  );
if (usageReports < invocations)
  review.coverageGaps.push(
    `${invocations - usageReports} model invocation(s) did not expose usage metadata; recorded usage is a lower bound.`,
  );
process.stdout.write(renderReview(config, review, run));
