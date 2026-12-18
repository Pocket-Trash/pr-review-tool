import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

// Pullfrog's prompts name Pullfrog-only tools, so changes are ported by hand.
const UPSTREAM = "pullfrog/pullfrog";
const PROMPT_FILES = ["modes.ts", "agents/reviewer.ts"];
// GitHub's compare API lists at most this many changed files.
const FILE_LIMIT = 300;

export async function promptSync(fetch = globalThis.fetch, token) {
  const source = (
    await readFile(new URL("../prompts/review.md", import.meta.url), "utf8")
  ).match(/Source commit: ([0-9a-f]{40})/)?.[1];
  if (!source) throw new Error("prompts/review.md has no Source commit");
  const github = async (path) => {
    const response = await fetch(
      `https://api.github.com/repos/${UPSTREAM}/${path}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
    );
    if (!response.ok)
      throw new Error(`GitHub request failed: ${response.status} ${path}`);
    return response.json();
  };
  // Pin main first, so the printed head is exactly the commit the diff ends at.
  const { sha: head } = await github("commits/main");
  const comparison = await github(`compare/${source}...${head}`);
  const changed = comparison.files ?? [];
  const files = changed.filter((file) =>
    [file.filename, file.previous_filename].some((name) =>
      PROMPT_FILES.includes(name),
    ),
  );
  const range = `${UPSTREAM} ${source}...${head} (${comparison.total_commits ?? 0} commits)`;
  const truncated =
    changed.length >= FILE_LIMIT
      ? `GitHub listed only the first ${FILE_LIMIT} changed files, so a prompt change may be missing. Check ${comparison.html_url}\n`
      : "";
  if (!files.length)
    return truncated
      ? `Pullfrog review prompt changes: ${range}\n\n${truncated}`
      : `No changes to Pullfrog's review prompts since ${range}.\n`;
  return `# Pullfrog review prompt changes: ${range}\n\nPort what helps into prompts/review.md by hand, then set its Source commit to ${head}.\n\n${truncated && `${truncated}\n`}${files
    .map(
      (file) =>
        `## ${file.filename} (${file.status}${file.previous_filename ? ` from ${file.previous_filename}` : ""})\n\n${
          file.patch
            ? `\`\`\`diff\n${file.patch}\n\`\`\``
            : `The diff is too large to show here: ${comparison.html_url}`
        }`,
    )
    .join("\n\n")}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.stdout.write(
    await promptSync(globalThis.fetch, process.env.GITHUB_TOKEN),
  );
