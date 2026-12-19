# Pocket Trash PR Review Tool

A fork-safe, reusable GitHub Actions reviewer. The project is under active construction; the current fixture path validates trusted configuration and fake model output, then renders the same review contract production runs will use.

```sh
pnpm test
pnpm fixture
```

## Review prompt

Code reviews use `prompts/review.md`, adapted by hand from [Pullfrog](https://github.com/pullfrog/pullfrog)'s MIT-licensed review prompt. The file keeps Pullfrog's license notice and the Pullfrog commit it came from.

Claude reviews read the whole repository at the PR's head commit from one archive download. Only regular files are kept, and agent instruction files such as `CLAUDE.md`, `AGENTS.md` and `.claude/` are removed, so a PR can't change what the reviewer is told. List the repository's own rules in the review config's `rules`, for example `["AGENTS.md", "docs/coding-standards.md"]`. They are read from the base branch and added to the prompt, up to 64 KiB. List every file those rules point to, because the reviewer treats the PR's copy of any other file as untrusted. Update a repository to this reviewer version before adding `rules`: older versions reject the field and fail every review, so remove `rules` before rolling the reviewer back past this version.

Run `pnpm prompt:sync` every quarter, or when reviews disappoint. It prints what Pullfrog changed in its review prompts since that commit and changes no files. Port the useful parts by hand in a normal PR, then update the file's `Source commit`. Set `GITHUB_TOKEN` if GitHub rate-limits the request.

## Turning on code reviews

A repository turns on code reviews by calling `review.yml` with `task: review`, behind its own switch:

```yaml
on:
  pull_request_target:
    types: [opened, synchronize, ready_for_review]
  issue_comment:
    types: [created]

permissions:
  actions: read
  contents: read
  pull-requests: read
  id-token: write

jobs:
  review:
    if: vars.PR_REVIEW_ENABLED == 'true'
    uses: Pocket-Trash/pr-review-tool/.github/workflows/review.yml@current-release
    with:
      task: review
      config-path: .github/pr-review.json
      app-id: "<App ID>"
      app-slug: <App slug>
      infisical-project-id: <project ID>
      infisical-environment: prod
      infisical-path: /
    secrets:
      INFISICAL_GITHUB_IDENTITY_ID: ${{ secrets.INFISICAL_REVIEW_IDENTITY_ID }}
      INFISICAL_DOMAIN: ${{ secrets.INFISICAL_DOMAIN }}
      INFISICAL_OIDC_AUDIENCE: ${{ secrets.INFISICAL_OIDC_AUDIENCE }}
```

The review config sets `"provider": "claude"`. The Infisical path must hold `CLAUDE_CODE_OAUTH_TOKEN` for Claude and `PR_REVIEW_APP_PRIVATE_KEY` for the App; without the App key the run fails before it posts anything, and without the Claude token it posts a failed check. Reviews run on internal PRs to `main` whose author and trigger have write access. Bots have no write access to look up, so a bot-authored PR or a bot push is skipped unless the caller lists the bot's exact login in `trusted-bots`, for example `trusted-bots: dependabot[bot]`. A listed bot still needs a same-repo branch to `main`, and a human trigger still needs write access. A person with write access can comment `!pockettrash review` to run one again.

## Published reviews

A code review posts two things through the GitHub App. A pull request review holds the findings. P0 and P1 findings block a merge and P2 findings do not; each finding's heading says which. Blocking findings appear as inline comments on the lines they name. The review's summary opens with a verdict in Pullfrog's format, then lists findings under Blocking and Non-blocking: every P2 finding, plus any P0 or P1 finding with no line or a line outside the diff. Like Pullfrog, the review approves when no P0 or P1 finding is open, counting ones carried from earlier reviews, and is a plain comment otherwise. It never requests changes. A comment review alone leaves an earlier approval standing, so a review with an open P0 or P1 also dismisses the App's earlier approvals. The App's status comment keeps the overview, changed areas, coverage gaps and run details. It is updated only after the review posts, so a failed review leaves the last one in place. Each run posts a new review.

A later review on the same PR is a re-review. Each review keeps a hidden record of its open findings, and the next one starts from the App's last review. The tool fetches just the two reviewed commits and their merge bases, and compares them with Pullfrog's range-diff method, ported from its MIT source in `src/range-diff.mjs`. That method squashes each version onto its own base, so a rebase doesn't count as a change. Claude gets the delta in `incremental.diff` and the open findings in `previous-review.json`, and names the ones the PR now fixes. If the comparison fails, Claude reviews the whole PR and the summary says so. Open findings stay in the new summary under "Still open from earlier reviews", until Claude names them fixed or a person resolves their thread. After a rebase with no other change, Claude reports no new findings. For a fixed finding's inline thread, the App resolves the thread only when it is the App's own and no person replied. GitHub can refuse that without write access to code, which the App doesn't have, so the App then replies "Fixed in <commit>" instead.

Review text can't hold an image or a link: the tool breaks the markdown that would make one, so it shows as plain text. Bare URLs no longer link either. A rendered image or a clicked link could send repository code to another site.

## Trial runs

`pnpm review:trial <config.json> <owner/repo> <pr-number> <out-dir>` runs CI's review entry point on one PR on your machine and posts nothing. The config comes from the local file instead of the base branch. Set `GITHUB_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN`. Each PR's `review.md`, `summary.json` and `stderr.log` go in `<out-dir>`; keep that folder out of Git, because reviews can quote repository content. When a run is unavailable, `stderr.log` holds the cause; the "workflow logs" wording in its diagnostics comes from CI.

## Dependency policy

Third-party GitHub Actions must be pinned to full commit SHAs, and downloaded command-line tools must use exact versions. Pull-request content is untrusted data: the reusable reviewer must never execute it, load configuration from it, or expose credentials to it.

See [SECURITY.md](SECURITY.md) for the trust boundary and vulnerability reporting process.

pnpm runs this repo on Node 24.21.0, the same version as the other Pocket Trash
repos, whatever Node is active in your shell. `devEngines.runtime` in
`package.json` pins it: `pnpm install` downloads that Node (its integrity hashes
are in `pnpm-lock.yaml`), and `pnpm run` and `pnpm exec` use it. `.nvmrc` and
every workflow's `setup-node` use the same version, and a test fails when they
differ. To change Node, update `devEngines.runtime.version`, the `engines`
range, `.nvmrc`, and every `node-version` in `.github/workflows` together.

Use Node 24.21.0 or newer within Node 24 and pnpm 12.25.1. Run
`pnpm install --frozen-lockfile`, `pnpm security:audit`, `pnpm test`,
`pnpm typecheck`, and `pnpm fixture`.
External releases must be at least seven days old, including frozen lockfile
installs; only the three named Pocket Trash packages are exempt. The audit
blocks high/critical findings and malformed, unavailable, or timed-out reports.
Review artifacts and promotion stop when the audit fails.

OpenCode and the skills installer run from locked dependencies. OpenCode's
OpenAI-compatible SDK is bundled in its pinned distribution; it is not an
additional runtime npm install. Inference still runs in the isolated evidence
workspace. Skill source commits and existing failure diagnostics are preserved.

Every PR requires a nonempty Changeset for `@pocket-trash/pr-review-tool`.

## Releasing

Repositories call this tool at the `current-release` tag, so merging to `main`
changes nothing until someone promotes a commit. Promote from your terminal,
with the GitHub CLI (`gh`) installed and logged in:

```sh
pnpm release                  # the latest main
pnpm release --sha <full-sha> # one main-history commit
```

`pnpm release` starts the "Promote current release" workflow, prints its run
link and watches it, and exits non-zero if the run fails. You can also start that
workflow from the Actions tab. Either way, only a repository admin or maintainer
can promote, and the workflow moves the tag only when:

- the commit is in `main`'s history;
- the Test and Dependency security workflows passed on that exact commit;
- `pnpm security:audit` passes on the latest `main`. It doesn't re-audit an
  older commit's lockfile.

Don't move the tag with `git push`: that skips every check. After a release,
comment `!pockettrash visuals` on an open pull request to check that visuals
still post.

To roll back, merge a reviewed revert to `main` and promote it. An older commit
can't be promoted unless its own checks passed; keep the security checks and
lockfile policy in place.
