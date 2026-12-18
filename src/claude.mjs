import { readFileSync } from "node:fs";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TIMEOUT_MS,
  executeFile,
  structuredText,
  validatePreparedWorkspace,
} from "./opencode.mjs";
import { validateCodeReview } from "./review.mjs";
import { reviewPrompt } from "./review-prompt.mjs";
import { materializeReviewEvidence } from "./workspace.mjs";

const manifestUrl = new URL(
  "../node_modules/@anthropic-ai/claude-code/package.json",
  import.meta.url,
);
const CLAUDE_BINARY = fileURLToPath(
  new URL(
    JSON.parse(readFileSync(manifestUrl, "utf8")).bin.claude,
    manifestUrl,
  ),
);

// Runs a code review with Claude Code locked to reading the review folder.
// Never add --bare (it skips OAuth) or --allowedTools (it widens permissions).
export async function runClaudeReview({
  token,
  model,
  prompt,
  workspace,
  execute = executeFile,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!token) throw new TypeError("CLAUDE_CODE_OAUTH_TOKEN is required");
  if (!model) throw new TypeError("model is required");
  if (!workspace) throw new TypeError("workspace is required");
  const fullPrompt = reviewPrompt(prompt);
  // Linux caps one argument at 128 KiB.
  if (Buffer.byteLength(fullPrompt) > 120 * 1024)
    throw new Error(
      "review prompt is larger than 120 KiB; shorten the config prompt or rules",
    );
  const home = await realpath(await mkdtemp(join(tmpdir(), "pr-review-home-")));
  const folder = await realpath(
    await mkdtemp(join(tmpdir(), "pr-review-claude-")),
  );
  try {
    await cp(workspace, folder, { recursive: true });
    await validatePreparedWorkspace(folder);
    // Split each changed file onto its own lines so Read can page through it.
    await materializeReviewEvidence(folder);
    let stdout;
    let exitError;
    try {
      ({ stdout } = await execute(
        CLAUDE_BINARY,
        [
          "-p",
          "--restricted",
          "--strict-mcp-config",
          "--tools",
          "Read,Glob,Grep",
          "--model",
          model,
          "--output-format",
          "json",
          fullPrompt,
        ],
        {
          cwd: folder,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            TMPDIR: process.env.TMPDIR,
            NO_COLOR: "1",
            DISABLE_AUTOUPDATER: "1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            CLAUDE_CODE_OAUTH_TOKEN: token,
          },
          timeout: timeoutMs,
        },
      ));
    } catch (error) {
      // Claude Code exits 1 on API errors but still prints its JSON result.
      if (!error.stdout || error.code === "ETIMEDOUT" || error.killed)
        throw error;
      stdout = error.stdout;
      exitError = error;
    }
    let result;
    try {
      result = JSON.parse(stdout);
    } catch (parseError) {
      // Keep the exit error and its stderr when a crash prints no JSON.
      throw exitError ?? parseError;
    }
    if (result.is_error && result.api_error_status === 429)
      throw Object.assign(
        new Error(
          "Review unavailable: the Claude plan limit was reached. Try again later.",
        ),
        { code: "REVIEW_UNAVAILABLE" },
      );
    if (result.is_error || typeof result.result !== "string")
      throw new Error(
        `Claude Code review failed: ${result.api_error_type ?? result.subtype ?? "unknown error"}`,
      );
    const usage = result.usage ?? {};
    return {
      review: validateCodeReview(
        JSON.parse(structuredText([{ type: "text", text: result.result }])),
      ),
      usage: {
        inputTokens: usage.input_tokens ?? 0,
        cachedInputTokens: usage.cache_read_input_tokens ?? null,
        reasoningTokens: null,
        outputTokens: usage.output_tokens ?? 0,
        modelCalls: result.num_turns ?? 1,
        toolIterations: Math.max((result.num_turns ?? 1) - 1, 0),
        estimatedCostUsd: result.total_cost_usd ?? null,
      },
    };
  } finally {
    await Promise.all(
      [home, folder].map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}
