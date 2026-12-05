import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const pinned = pkg.devEngines?.runtime?.version;

test("pnpm pins one exact Node version inside the engines range", () => {
  assert.deepEqual(pkg.devEngines.runtime, {
    name: "node",
    version: pinned,
    onFail: "download",
  });
  assert.match(pinned, /^24\.\d+\.\d+$/u);
  const [, minor, patch] = pinned.split(".").map(Number);
  const [, minimumMinor, minimumPatch] = /^>=24\.(\d+)\.(\d+) <25$/u
    .exec(pkg.engines.node)
    .map(Number);
  assert.ok(
    minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch),
    `${pinned} satisfies ${pkg.engines.node}`,
  );
});

test("scripts run on the pinned Node version", () => {
  // `pnpm test` runs this file, so pnpm must have started the pinned Node.
  if (process.env.npm_lifecycle_event === "test") {
    assert.equal(process.version, `v${pinned}`);
  }
});

test(".nvmrc names the pinned Node version", () => {
  assert.equal(readFileSync(new URL(".nvmrc", root), "utf8").trim(), pinned);
});

test("CI sets up the same Node version pnpm pins", () => {
  const workflows = new URL(".github/workflows/", root);
  const versions = readdirSync(workflows)
    .filter((name) => name.endsWith(".yml"))
    .flatMap((name) =>
      [
        ...readFileSync(new URL(name, workflows), "utf8").matchAll(
          /node-version:\s*["']?([^\s"']+)/gu,
        ),
      ].map((match) => `${name}: ${match[1]}`),
    );
  assert.ok(versions.length > 0);
  for (const entry of versions) {
    assert.ok(entry.endsWith(`: ${pinned}`), `${entry} should be ${pinned}`);
  }
});
