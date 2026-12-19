import { visualCommentGaps, visualEvidenceLink } from "./visual-comment.mjs";
const providers = new Set(["cheaperinference", "openrouter", "claude"]);
const severities = new Set(["critical", "high", "medium", "low"]);
const diagramKinds = new Set(["architecture", "schema-domain", "schema-er"]);
const phaseTwoKinds = ["sequence", "state", "dependency", "before-after"];

export function visualDiagramKinds(phase = 1) {
  validateVisualPhase(phase);
  return [...diagramKinds, ...(phase === 2 ? phaseTwoKinds : [])];
}

export function validateVisualPhase(phase = 1) {
  if (phase !== 1 && phase !== 2) fail("visualPhase", "1 or 2");
  return phase;
}

export function validateTask(task = "review") {
  if (!["review", "visuals"].includes(task)) fail("task", "review or visuals");
  return task;
}

function fail(path, expected) {
  throw new TypeError(`${path} must be ${expected}`);
}

function object(value, path) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(path, "an object");
  }
  return value;
}

function string(value, path) {
  if (typeof value !== "string" || value.trim() === "") {
    fail(path, "a non-empty string");
  }
  return value;
}

function strings(value, path) {
  if (!Array.isArray(value)) fail(path, "an array");
  return value.map((item, index) => string(item, `${path}[${index}]`));
}

function integer(value, path, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum) {
    fail(path, `an integer >= ${minimum}`);
  }
  return value;
}

function exactKeys(value, path, keys) {
  const unknown = Object.keys(value).filter((key) => !keys.includes(key));
  if (unknown.length)
    fail(path, `free of unknown fields (${unknown.join(", ")})`);
}

export function validateConfig(input) {
  const config = object(input, "config");
  exactKeys(config, "config", [
    "provider",
    "model",
    "skills",
    "prompt",
    "generatedFiles",
    "limits",
    "task",
    "visualPhase",
    "rules",
  ]);
  validateTask(config.task);
  if (config.rules !== undefined) {
    if (config.task !== "review" || config.provider !== "claude")
      fail("config.rules", "used only with task review and provider claude");
    strings(config.rules, "config.rules");
    for (const [index, path] of config.rules.entries())
      if (
        path.startsWith("/") ||
        path.split("/").some((part) => ["", ".", ".."].includes(part))
      )
        fail(`config.rules[${index}]`, "a relative repository path");
  }
  validateVisualPhase(config.visualPhase);
  if (config.visualPhase !== undefined && config.task !== "visuals")
    fail("config.visualPhase", "used only with task visuals");
  if (
    config.task === "visuals" &&
    ["claude", "codex"].includes(config.provider)
  )
    fail("config.provider", "cheaperinference or openrouter for visuals");
  if (config.provider === "codex")
    fail("config.provider", "claude: Codex reviews are not supported yet");
  if (!providers.has(config.provider))
    fail("config.provider", "cheaperinference, openrouter or claude");
  string(config.model, "config.model");
  strings(config.skills, "config.skills");
  string(config.prompt, "config.prompt");
  strings(config.generatedFiles, "config.generatedFiles");

  const limits = object(config.limits, "config.limits");
  exactKeys(limits, "config.limits", [
    "maxFiles",
    "maxBytes",
    "maxChangedLines",
    "maxFileBytes",
  ]);
  integer(limits.maxFiles, "config.limits.maxFiles", 1);
  integer(limits.maxBytes, "config.limits.maxBytes", 1);
  integer(limits.maxChangedLines, "config.limits.maxChangedLines", 1);
  integer(limits.maxFileBytes, "config.limits.maxFileBytes", 1);
  return config;
}

export function validateProductionRoute(configInput) {
  const config = validateConfig(configInput);
  if (
    config.task === "visuals" &&
    validateVisualPhase(config.visualPhase) === 1
  ) {
    if (
      config.provider !== "openrouter" ||
      config.model !== "anthropic/claude-sonnet-5.5"
    )
      fail(
        "config.model",
        "owner-approved Phase 1 route openrouter / anthropic/claude-sonnet-5.5 (no automatic failover)",
      );
    return config;
  }
  if (config.task === "visuals") {
    if (config.provider !== "cheaperinference")
      fail(
        "config.provider",
        "cheaperinference until the production routing decision is recorded",
      );
    return config;
  }
  if (config.provider !== "claude")
    fail("config.provider", "claude for reviews");
  return config;
}

export function validateReview(input, visualPhase = 1) {
  validateVisualPhase(visualPhase);
  const review = object(input, "review");
  exactKeys(review, "review", [
    "overview",
    "findings",
    "diagrams",
    "changedAreas",
    "coverageGaps",
  ]);
  string(review.overview, "review.overview");
  strings(review.coverageGaps, "review.coverageGaps");

  if (!Array.isArray(review.findings)) fail("review.findings", "an array");
  for (const [index, value] of review.findings.entries()) {
    const finding = object(value, `review.findings[${index}]`);
    exactKeys(finding, `review.findings[${index}]`, [
      "severity",
      "title",
      "file",
      "line",
      "evidence",
      "impact",
      "recommendation",
    ]);
    if (!severities.has(finding.severity))
      fail(`review.findings[${index}].severity`, "a supported severity");
    for (const key of [
      "title",
      "file",
      "evidence",
      "impact",
      "recommendation",
    ]) {
      string(finding[key], `review.findings[${index}].${key}`);
    }
    integer(finding.line, `review.findings[${index}].line`, 1);
  }

  if (!Array.isArray(review.diagrams)) fail("review.diagrams", "an array");
  for (const [index, value] of review.diagrams.entries()) {
    const diagram = object(value, `review.diagrams[${index}]`);
    exactKeys(diagram, `review.diagrams[${index}]`, [
      "kind",
      "title",
      "mermaid",
    ]);
    if (
      !diagramKinds.has(diagram.kind) &&
      !(visualPhase === 2 && phaseTwoKinds.includes(diagram.kind))
    )
      fail(`review.diagrams[${index}].kind`, "a supported diagram kind");
    string(diagram.title, `review.diagrams[${index}].title`);
    string(diagram.mermaid, `review.diagrams[${index}].mermaid`);
  }

  if (!Array.isArray(review.changedAreas))
    fail("review.changedAreas", "an array");
  for (const [index, value] of review.changedAreas.entries()) {
    const area = object(value, `review.changedAreas[${index}]`);
    exactKeys(area, `review.changedAreas[${index}]`, ["area", "summary"]);
    string(area.area, `review.changedAreas[${index}].area`);
    string(area.summary, `review.changedAreas[${index}].summary`);
  }
  return review;
}

export function validateVisualAnalysis(input, visualPhase = 1) {
  const visuals = object(input, "visuals");
  exactKeys(visuals, "visuals", [
    "overview",
    "diagrams",
    "changedAreas",
    "coverageGaps",
  ]);
  validateReview({ ...visuals, findings: [] }, visualPhase);
  return visuals;
}

export function validateCodeReview(input) {
  const review = object(input, "codeReview");
  exactKeys(review, "codeReview", [
    "overview",
    "findings",
    "changedAreas",
    "coverageGaps",
    "fixedFindings",
  ]);
  const { fixedFindings, ...rest } = review;
  validateReview({ ...rest, findings: [], diagrams: [] });
  // Only on a re-review: ids of earlier findings the PR now fixes.
  if (fixedFindings !== undefined)
    strings(fixedFindings, "review.fixedFindings");
  if (!Array.isArray(review.findings)) fail("review.findings", "an array");
  for (const [index, value] of review.findings.entries()) {
    const path = `review.findings[${index}]`;
    const finding = object(value, path);
    exactKeys(finding, path, [
      "severity",
      "title",
      "file",
      "line",
      "evidence",
      "impact",
      "recommendation",
    ]);
    if (!["P0", "P1", "P2"].includes(finding.severity))
      fail(`${path}.severity`, "P0, P1 or P2");
    for (const key of ["title", "file", "evidence", "impact", "recommendation"])
      string(finding[key], `${path}.${key}`);
    // A finding about something missing has no line to point at.
    if ("line" in finding) integer(finding.line, `${path}.line`, 1);
  }
  return review;
}

export function validateRun(input) {
  const run = object(input, "run");
  exactKeys(run, "run", [
    "reviewedSha",
    "runId",
    "selectedSkills",
    "skillOverrides",
    "usage",
  ]);
  string(run.reviewedSha, "run.reviewedSha");
  string(run.runId, "run.runId");
  strings(run.selectedSkills, "run.selectedSkills");
  strings(run.skillOverrides, "run.skillOverrides");

  const usage = object(run.usage, "run.usage");
  exactKeys(usage, "run.usage", [
    "inputTokens",
    "cachedInputTokens",
    "reasoningTokens",
    "outputTokens",
    "modelCalls",
    "toolIterations",
    "estimatedCostUsd",
  ]);
  integer(usage.inputTokens, "run.usage.inputTokens");
  integer(usage.outputTokens, "run.usage.outputTokens");
  integer(usage.modelCalls, "run.usage.modelCalls");
  integer(usage.toolIterations, "run.usage.toolIterations");
  for (const field of ["cachedInputTokens", "reasoningTokens"])
    if (usage[field] !== null) integer(usage[field], `run.usage.${field}`);
  if (
    usage.estimatedCostUsd !== null &&
    (!Number.isFinite(usage.estimatedCostUsd) || usage.estimatedCostUsd < 0)
  ) {
    fail("run.usage.estimatedCostUsd", "a finite number >= 0 or null");
  }
  return run;
}

// Code reviews rate P0 to P2; P0 and P1 block a merge. Combined reviews use other names.
const tiers = { P0: " (blocking)", P1: " (blocking)", P2: " (non-blocking)" };

export function renderFinding(finding) {
  return `### ${finding.severity.toUpperCase()}${tiers[finding.severity] ?? ""}: ${finding.title}\n\n**${finding.file}${finding.line ? `:${finding.line}` : ""}** — ${finding.evidence}\n\nImpact: ${finding.impact}\n\nSmallest fix: ${finding.recommendation}`;
}

export function renderReview(
  configInput,
  reviewInput,
  runInput,
  { evidenceUrl, findingsText } = {},
) {
  const config = validateConfig(configInput);
  const visualOnly = config.task === "visuals";
  const reviewOnly = config.task === "review";
  const review = visualOnly
    ? validateVisualAnalysis(reviewInput, config.visualPhase)
    : reviewOnly
      ? validateCodeReview(reviewInput)
      : validateReview(reviewInput);
  const run = validateRun(runInput);
  const findings = visualOnly
    ? ""
    : findingsText
      ? findingsText
      : review.findings.length
        ? review.findings.map(renderFinding).join("\n\n")
        : "No findings found in the supplied diff.";
  const diagrams = reviewOnly
    ? ""
    : review.diagrams.length
      ? review.diagrams
          .map(
            (diagram) =>
              `### ${diagram.title}\n\n\`\`\`mermaid\n${diagram.mermaid}\n\`\`\``,
          )
          .join("\n\n")
      : "No diagram was needed for this change.";
  const areas =
    review.changedAreas
      .map(({ area, summary }) => `- **${area}:** ${summary}`)
      .join("\n") || "No changed declarations are represented in this diagram.";
  const visibleGaps = visualOnly
    ? visualCommentGaps(review.coverageGaps)
    : review.coverageGaps;
  const gaps = visibleGaps.length
    ? visibleGaps.map((gap) => `- ${gap}`).join("\n")
    : "- None.";
  const diagramHeading =
    visualOnly && config.visualPhase === 2
      ? "Diagrams"
      : "Architecture and schema";

  const overrides = run.skillOverrides.length
    ? `\n- Skill overrides: ${run.skillOverrides.join(", ")}`
    : "";
  const cost =
    run.usage.estimatedCostUsd === null
      ? "unknown"
      : `$${run.usage.estimatedCostUsd.toFixed(5)}`;
  return `${visualOnly ? "## PR Visuals\n\n" : reviewOnly ? "## PR Review\n\n" : ""}## Overview\n\n${review.overview}\n\n${visualOnly ? "" : `## Findings\n\n${findings}\n\n`}${reviewOnly ? "" : `## ${diagramHeading}\n\n${diagrams}\n\n`}## Changed areas\n\n${areas}\n\n## Coverage gaps\n\n${gaps}\n\n${visualOnly ? `${visualEvidenceLink(evidenceUrl)}\n\n` : ""}**Run and cost details**\n\n- Provider: ${config.provider}\n- Model / effort: ${config.model} / not explicitly set\n- Reviewed SHA: ${run.reviewedSha}\n- Run: ${run.runId}\n- Skills: ${run.selectedSkills.join(", ") || "none"}${overrides}\n- Tokens: ${run.usage.inputTokens} input, ${run.usage.cachedInputTokens ?? "unknown"} cached input, ${run.usage.reasoningTokens ?? "unknown"} reasoning, ${run.usage.outputTokens} output\n- Model calls: ${run.usage.modelCalls}\n- Tool iterations: ${run.usage.toolIterations}\n- Estimated cost: ${cost}\n`;
}
