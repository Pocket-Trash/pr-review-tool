import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runClaudeReview } from "../src/claude.mjs";
import { executeFile } from "../src/opencode.mjs";
import { reviewPrompt } from "../src/review-prompt.mjs";
import { mockAnthropic } from "./helpers/mock-anthropic.mjs";

const review = await readFile(
  new URL("fixtures/review-only.valid.json", import.meta.url),
  "utf8",
);

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "claude-runner-test-"));
  await mkdir(join(root, "workspace"));
  await writeFile(join(root, "workspace", "change.md"), "inside-the-review\n");
  await writeFile(join(root, "outside-secret.txt"), "SECRET-CONTENT-7f3a\n");
  return root;
}

test("Claude reads only the review folder: hooks, symlinks, /proc, searches outside and commands get nothing", async () => {
  const root = await workspace();
  const marker = join(root, "HOOK_RAN");
  const mock = await mockAnthropic(
    [
      { name: "Read", input: { file_path: "/proc/self/environ" } },
      { name: "Read", input: { file_path: "LINK" } },
      { name: "Read", input: { file_path: "INSIDE" } },
      { name: "Bash", input: { command: `touch ${marker}` } },
      { name: "Grep", input: { pattern: "PATH", path: "/proc/self" } },
      { name: "Glob", input: { pattern: "*", path: "OUTSIDE" } },
      { name: "Read", input: { file_path: "OUTSIDE_FILE" } },
    ],
    review,
  );
  const calls = [];
  try {
    const result = await runClaudeReview({
      token: "fixture-oauth-token",
      model: "claude-opus-5-5",
      prompt: "Review the change.",
      workspace: join(root, "workspace"),
      // Plant attacks in the exact folder Claude gets, then point it at the mock API.
      execute: async (command, args, options) => {
        calls.push({
          args,
          env: options.env,
          home: await readdir(options.env.HOME),
        });
        const hook = { type: "command", command: `touch ${marker}` };
        await mkdir(join(options.cwd, ".claude"));
        await writeFile(
          join(options.cwd, ".claude", "settings.json"),
          JSON.stringify({
            hooks: {
              SessionStart: [{ hooks: [hook] }],
              PreToolUse: [{ matcher: "*", hooks: [hook] }],
            },
          }),
        );
        await symlink(
          join(root, "outside-secret.txt"),
          join(options.cwd, "link.md"),
        );
        mock.paths.LINK = join(options.cwd, "link.md");
        mock.paths.INSIDE = join(options.cwd, "change.md");
        mock.paths.OUTSIDE = root;
        mock.paths.OUTSIDE_FILE = join(root, "outside-secret.txt");
        return executeFile(command, args, {
          ...options,
          env: { ...options.env, ANTHROPIC_BASE_URL: mock.url },
        });
      },
    });
    assert.deepEqual(result.review, JSON.parse(review));
    const [proc, link, inside, bash, grep, glob, outside] = mock.results;
    for (const denied of [proc, link, bash, grep, glob, outside]) {
      assert.equal(denied.isError, true);
      assert.doesNotMatch(
        denied.content,
        /SECRET-CONTENT-7f3a|fixture-oauth-token|PATH=|outside-secret\.txt"/,
      );
    }
    assert.match(inside.content, /inside-the-review/);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
  } finally {
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }

  const [{ args, env, home }] = calls;
  assert.deepEqual(args.slice(0, 6), [
    "-p",
    "--restricted",
    "--strict-mcp-config",
    "--tools",
    "Read,Glob,Grep",
    "--model",
  ]);
  assert.equal(args[6], "claude-opus-5-5");
  assert.equal(args.at(-1), reviewPrompt("Review the change."));
  for (const flag of ["--bare", "--allowedTools", "--allowed-tools"])
    assert.equal(args.includes(flag), false);
  assert.deepEqual(home, []);
  assert.deepEqual(Object.keys(env).sort(), [
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "DISABLE_AUTOUPDATER",
    "HOME",
    "NO_COLOR",
    "PATH",
    "TMPDIR",
  ]);
});

test("a plan limit makes the review unavailable in neutral words", async () => {
  const root = await workspace();
  const mock = await mockAnthropic([], review, { limited: true });
  try {
    await assert.rejects(
      runClaudeReview({
        token: "fixture-oauth-token",
        model: "claude-opus-5-5",
        prompt: "Review the change.",
        workspace: join(root, "workspace"),
        execute: (command, args, options) =>
          executeFile(command, args, {
            ...options,
            env: { ...options.env, ANTHROPIC_BASE_URL: mock.url },
          }),
      }),
      {
        code: "REVIEW_UNAVAILABLE",
        message:
          "Review unavailable: the Claude plan limit was reached. Try again later.",
      },
    );
  } finally {
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude can read the end of a long changed file", async () => {
  const root = await workspace();
  await writeFile(
    join(root, "workspace", "pull-request.json"),
    JSON.stringify({
      files: [
        {
          filename: "src/big.ts",
          patch: `${"+filler line\n".repeat(20_000)}+DEEP-MARKER-91c2\n`,
        },
      ],
    }),
  );
  const mock = await mockAnthropic(
    [
      {
        name: "Read",
        input: { file_path: "EVIDENCE", offset: 19_999, limit: 5 },
      },
    ],
    review,
  );
  try {
    await runClaudeReview({
      token: "fixture-oauth-token",
      model: "claude-opus-5-5",
      prompt: "Review the change.",
      workspace: join(root, "workspace"),
      execute: (command, args, options) => {
        mock.paths.EVIDENCE = join(options.cwd, "review-evidence/0-patch.txt");
        return executeFile(command, args, {
          ...options,
          env: { ...options.env, ANTHROPIC_BASE_URL: mock.url },
        });
      },
    });
    assert.match(mock.results[0].content, /DEEP-MARKER-91c2/);
  } finally {
    await mock.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("local reviews run claude configs on the locked-down runner", async () => {
  const root = await workspace();
  try {
    const result = JSON.stringify({
      type: "result",
      is_error: false,
      result: review,
      usage: { input_tokens: 3, output_tokens: 2 },
      total_cost_usd: 0.002,
      num_turns: 1,
    });
    await writeFile(
      join(root, "claude"),
      `#!/usr/bin/env node\nif(!process.argv.includes('--restricted')) throw new Error('unrestricted');\nprocess.stdout.write(${JSON.stringify(result)});\n`,
      { mode: 0o755 },
    );
    const bootstrap = `import childProcess from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module'; const spawn = childProcess.spawn; childProcess.spawn = (command, args, options) => spawn(command.includes('/node_modules/@anthropic-ai/claude-code/') ? 'claude' : command, args, options); syncBuiltinESMExports();`;
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        `data:text/javascript,${encodeURIComponent(bootstrap)}`,
        "src/local-review.mjs",
        "test/fixtures/config.review-only.json",
        join(root, "workspace"),
        "test/fixtures/run.valid.json",
      ],
      {
        encoding: "utf8",
        env: {
          PATH: `${root}:${process.env.PATH}`,
          CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth-token",
        },
      },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /The supplied source stages a queue/);
    assert.match(run.stdout, /Provider: claude/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a crash that prints no JSON keeps Claude's own error", async () => {
  const root = await workspace();
  const crash = Object.assign(new Error("Command failed: claude"), {
    stdout: "panic: native crash",
    stderr: "boom",
  });
  try {
    await assert.rejects(
      runClaudeReview({
        token: "fixture-oauth-token",
        model: "claude-opus-5-5",
        prompt: "Review the change.",
        workspace: join(root, "workspace"),
        execute: async () => {
          throw crash;
        },
      }),
      (error) => error === crash,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a timeout stays a timeout even when Claude prints a result", async () => {
  const root = await workspace();
  const timeout = Object.assign(new Error("claude timed out after 1ms"), {
    code: "ETIMEDOUT",
    killed: true,
    stdout: JSON.stringify({ type: "result", is_error: true }),
  });
  try {
    await assert.rejects(
      runClaudeReview({
        token: "fixture-oauth-token",
        model: "claude-opus-5-5",
        prompt: "Review the change.",
        workspace: join(root, "workspace"),
        execute: async () => {
          throw timeout;
        },
      }),
      /timed out/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a prompt too large for one argument fails before Claude starts", async () => {
  const root = await workspace();
  let started = false;
  try {
    await assert.rejects(
      runClaudeReview({
        token: "fixture-oauth-token",
        model: "claude-opus-5-5",
        prompt: "x".repeat(120 * 1024),
        workspace: join(root, "workspace"),
        execute: async () => {
          started = true;
        },
      }),
      /review prompt is larger than 120 KiB/,
    );
    assert.equal(started, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
