import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

// Pullfrog's prompts name Pullfrog-only tools, so changes are ported by hand.
const UPSTREAM = "pullfrog/pullfrog";
const PROMPT_FILES = ["modes.ts", "agents/reviewer.ts"];

export async function promptSync(fetch = globalThis.fetch, token) {
  const source = (
    await readFile(new URL("../prompts/review.md", import.meta.url), "utf8")
  ).match(/Source commit: ([0-9a-f]{40})/)?.[1];
  if (!source) throw new Error("prompts/review.md has no Source commit");
  const response = await fetch(
    `https://api.github.com/repos/${UPSTREAM}/compare/${source}...main`,
    {
      headers: {
        accept: "application/vnd.github+json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    },
  );
  if (!response.ok)
    throw new Error(`GitHub compare request failed: ${response.status}`);
  const comparison = await response.json();
  const head = comparison.commits?.at(-1)?.sha ?? source;
  const files = (comparison.files ?? []).filter((file) =>
    PROMPT_FILES.includes(file.filename),
  );
  const range = `${UPSTREAM} ${source.slice(0, 7)}...${head.slice(0, 7)} (${comparison.total_commits ?? 0} commits)`;
  if (!files.length)
    return `No changes to Pullfrog's review prompts since ${range}.\n`;
  return `# Pullfrog review prompt changes: ${range}\n\nPort what helps into prompts/review.md by hand, then update its Source commit.\n\n${files
    .map(
      (file) =>
        `## ${file.filename} (${file.status})\n\n${
          file.patch
            ? `\`\`\`diff\n${file.patch}\n\`\`\``
            : `The diff is too large to show here: ${comparison.html_url}`
        }`,
    )
    .join("\n\n")}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(
    await promptSync(globalThis.fetch, process.env.GITHUB_TOKEN),
  );
