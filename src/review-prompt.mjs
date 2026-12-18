import { readFileSync } from "node:fs";

// The leading comment holds the MIT notice and source commit for maintainers, not the model.
const template = readFileSync(
  new URL("../prompts/review.md", import.meta.url),
  "utf8",
).replace(/^<!--[\s\S]*?-->\s*/, "");

export const reviewPrompt = (repositoryRules) =>
  template.replace(
    "{{REPOSITORY_RULES}}",
    () => repositoryRules.trim() || "None supplied.",
  );
