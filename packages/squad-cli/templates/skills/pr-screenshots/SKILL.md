---
name: "pr-screenshots"
description: "Capture Playwright screenshots and embed them in GitHub PR descriptions"
domain: "pull-requests, visual-review, docs, testing"
confidence: "high"
source: "earned (multiple sessions establishing the pattern for PR #11 TypeDoc API reference)"
---

## Context

When a PR includes visual changes (docs sites, UI components, generated pages), reviewers
need to see what the PR delivers without checking out the branch. Screenshots belong in
the **PR description body**, not as committed files and not as text descriptions.

Use this skill whenever:
- A PR touches docs site pages (Astro, Starlight, etc.)
- A PR adds or changes UI components
- A PR generates visual artifacts (TypeDoc, Storybook, diagrams)
- Playwright tests already capture screenshots as part of testing

## Patterns

### 1. Capture screenshots with Playwright

If Playwright tests already exist and produce screenshots, reuse those. Otherwise,
write a minimal capture script:

```javascript
// scripts/capture-pr-screenshots.mjs
import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });

const screenshots = [
  { url: 'http://localhost:4321/path/to/page', name: 'feature-landing' },
  { url: 'http://localhost:4321/path/to/detail', name: 'feature-detail' },
];

for (const { url, name } of screenshots) {
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.screenshot({ path: `screenshots/${name}.png`, fullPage: false });
}

await browser.close();
```

### 2. Host screenshots on a per-PR branch from a temporary worktree

GitHub PR descriptions render images via URLs. The `gh` CLI cannot upload binary
images directly, so push the images to a dedicated orphan branch and link to them.

**Never touch the user's worktree.** Do not run `checkout`, `switch`, `reset` or `stash`
in the user's checkout: staged, unstaged and ignored files there must survive untouched.
Build the image branch in a separate temporary worktree, and give every PR its own branch
(`squad-screenshots/pr-<N>`) so concurrent PRs never overwrite or delete each other's images.

Requirements: Git 2.23 or newer (`git switch --orphan`). Git 2.42 and newer create the
orphan worktree in one step (`git worktree add --orphan`). Older Git: stop and ask the user
to upgrade; do not fall back to checking out branches in their worktree.

**Bash** (macOS, Linux, Git Bash):

<!-- pr-screenshots:bash-procedure -->
```bash
set -euo pipefail
PR_NUMBER="${PR_NUMBER:?set PR_NUMBER to the pull request number}"
SRC_DIR="${SRC_DIR:-screenshots}"   # directory with the PNGs, relative to the repository root
BRANCH="squad-screenshots/pr-${PR_NUMBER}"

read -r git_major git_minor < <(git version | sed -E 's/^git version ([0-9]+)\.([0-9]+).*/\1 \2/')
if [ "$git_major" -lt 2 ] || { [ "$git_major" -eq 2 ] && [ "$git_minor" -lt 23 ]; }; then
  echo "pr-screenshots needs Git 2.23 or newer (found: $(git version)). Stopping." >&2
  exit 1
fi

repo_root=$(git rev-parse --show-toplevel)
if [ "$(git -C "$repo_root" branch --show-current)" = "$BRANCH" ]; then
  echo "You are on $BRANCH; switch back to your work branch first. Stopping." >&2
  exit 1
fi
shopt -s nullglob
pngs=("$repo_root/$SRC_DIR"/*.png)
if [ "${#pngs[@]}" -eq 0 ]; then
  echo "No PNG files in $repo_root/$SRC_DIR. Stopping." >&2
  exit 1
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/squad-screenshots.XXXXXX")
wt="$tmp/wt"
cleanup() {
  git -C "$repo_root" worktree remove --force "$wt" 2>/dev/null || true
  git -C "$repo_root" worktree prune
  git -C "$repo_root" branch -D "$BRANCH" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

# Clear leftovers of an interrupted earlier run (local branch only; the remote is handled below).
git -C "$repo_root" worktree prune
git -C "$repo_root" branch -D "$BRANCH" >/dev/null 2>&1 || true

if [ "$git_major" -gt 2 ] || [ "$git_minor" -ge 42 ]; then
  git -C "$repo_root" worktree add --orphan -b "$BRANCH" "$wt"
else
  git -C "$repo_root" worktree add --detach "$wt"
  git -C "$wt" switch --orphan "$BRANCH"   # empties the index and tracked files of the temp worktree only
fi

mkdir -p "$wt/screenshots"
cp "${pngs[@]}" "$wt/screenshots/"
git -C "$wt" add screenshots
# --no-verify: the image-only orphan tree has no project files for repository hooks to check.
git -C "$wt" commit --no-verify -m "screenshots for PR #${PR_NUMBER}"

# First run: plain push. Re-run: replace only this PR's branch, and only if it is still the
# commit we just saw on the remote.
remote_sha=$(git -C "$wt" ls-remote --heads origin "refs/heads/$BRANCH" | cut -f1)
if [ -z "$remote_sha" ]; then
  git -C "$wt" push origin "HEAD:refs/heads/$BRANCH"
else
  git -C "$wt" push --force-with-lease="refs/heads/$BRANCH:$remote_sha" origin "HEAD:refs/heads/$BRANCH"
fi
echo "Images pushed to $BRANCH"
```

**PowerShell** (Windows):

<!-- pr-screenshots:powershell-procedure -->
```powershell
$ErrorActionPreference = 'Stop'
$PrNumber = 123                      # the pull request number
$SrcDir = 'screenshots'              # directory with the PNGs, relative to the repository root
$Branch = "squad-screenshots/pr-$PrNumber"
function Invoke-Git { git @args; if ($LASTEXITCODE -ne 0) { throw "git $args failed ($LASTEXITCODE)" } }

$v = [regex]::Match((git version), '(\d+)\.(\d+)')
$gitVersion = [version]"$($v.Groups[1].Value).$($v.Groups[2].Value)"
if ($gitVersion -lt [version]'2.23') { throw "pr-screenshots needs Git 2.23 or newer (found $gitVersion). Stopping." }

$repoRoot = (git rev-parse --show-toplevel).Trim()
if ((git -C $repoRoot branch --show-current) -eq $Branch) { throw "You are on $Branch; switch back to your work branch first." }
$pngs = @(Get-ChildItem -Path (Join-Path $repoRoot $SrcDir) -Filter *.png -File)
if ($pngs.Count -eq 0) { throw "No PNG files in $(Join-Path $repoRoot $SrcDir). Stopping." }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("squad-screenshots-" + [guid]::NewGuid())
$wt = Join-Path $tmp 'wt'
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  # Clear leftovers of an interrupted earlier run (local branch only).
  Invoke-Git -C $repoRoot worktree prune
  if (git -C $repoRoot branch --list $Branch) { Invoke-Git -C $repoRoot branch -D $Branch | Out-Null }
  if ($gitVersion -ge [version]'2.42') {
    Invoke-Git -C $repoRoot worktree add --orphan -b $Branch $wt
  } else {
    Invoke-Git -C $repoRoot worktree add --detach $wt
    Invoke-Git -C $wt switch --orphan $Branch   # affects the temp worktree only
  }
  New-Item -ItemType Directory -Path (Join-Path $wt 'screenshots') | Out-Null
  $pngs | Copy-Item -Destination (Join-Path $wt 'screenshots')
  Invoke-Git -C $wt add screenshots
  Invoke-Git -C $wt commit --no-verify -m "screenshots for PR #$PrNumber"

  $remoteSha = ((git -C $wt ls-remote --heads origin "refs/heads/$Branch") -split "`t")[0]
  if (-not $remoteSha) {
    Invoke-Git -C $wt push origin "HEAD:refs/heads/$Branch"
  } else {
    Invoke-Git -C $wt push "--force-with-lease=refs/heads/${Branch}:$remoteSha" origin "HEAD:refs/heads/$Branch"
  }
} finally {
  if (Test-Path $wt) { git -C $repoRoot worktree remove --force $wt }
  git -C $repoRoot worktree prune
  if (git -C $repoRoot branch --list $Branch) { git -C $repoRoot branch -D $Branch | Out-Null }
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
```

Build the image URLs from the per-PR branch:

```text
https://raw.githubusercontent.com/{owner}/{repo}/squad-screenshots/pr-{PR_NUMBER}/screenshots/{name}.png
```

These URLs render only for viewers who can read the repository; in a private repository,
people without access see broken images.

**Interrupted run recovery.** The procedure never changes the user's branch, index or files,
so an interrupted run can leave at most a temporary worktree and a local
`squad-screenshots/pr-<N>` branch. Check with `git worktree list`; remove leftovers with
`git worktree remove --force <path>` (or delete the directory), then `git worktree prune`
and `git branch -D squad-screenshots/pr-<N>`. Re-running the procedure also clears them.

### 3. Embed in PR description

Use `gh pr edit` with the raw URLs embedded as markdown images:

```powershell
$base = "https://raw.githubusercontent.com/{owner}/{repo}/squad-screenshots/pr-{PR_NUMBER}/screenshots"

gh pr edit {PR_NUMBER} --repo {owner}/{repo} --body @"
## {PR Title}

### What this PR delivers
- {bullet points of changes}

---

### Screenshots

#### {Page/Feature Name}
![{alt text}]($base/{name}.png)

#### {Another Page}
![{alt text}]($base/{another-name}.png)

---

### To verify locally
```bash
{commands to run locally}
```
"@
```

### 4. Cleanup after merge

After the PR is merged or closed, delete only that PR's image branch:

```bash
git push origin --delete "squad-screenshots/pr-${PR_NUMBER}"
```

Other PRs keep their own branches, so their images keep rendering.

### 5. Gitignore screenshots locally

Screenshots are build artifacts — never commit them to feature branches:

```gitignore
# PR screenshots (hosted on per-PR squad-screenshots/pr-<N> branches, not committed to features)
screenshots/
docs/tests/screenshots/
```

## Examples

### Example: Docs site PR with 3 pages

1. Start dev server: `cd docs && npm run dev`
2. Run Playwright tests (they capture screenshots as a side effect)
3. Push screenshots to the `squad-screenshots/pr-<N>` branch (procedure in step 2)
4. Update PR body with embedded `![...]()` image references
5. Reviewer sees the pages inline without checking out the branch

### Example: Reusing existing Playwright test screenshots

If tests at `docs/tests/*.spec.mjs` already save to `docs/tests/screenshots/`:

```powershell
cd docs && npx playwright test tests/api-reference.spec.mjs
# Screenshots now at docs/tests/screenshots/*.png
# Push those with the step 2 procedure (SRC_DIR=docs/tests/screenshots) and embed in PR
```

## Anti-Patterns

- ❌ **Committing screenshots to feature branches** — they bloat the repo and go stale
- ❌ **Posting text descriptions instead of actual images** — reviewers can't see what they're getting
- ❌ **Using `gh` CLI to "upload" images** — `gh issue comment` and `gh pr edit` don't support binary uploads
- ❌ **Asking the user to manually drag-drop images** — automate it with the per-PR branch pattern
- ❌ **Skipping screenshots for visual PRs** — if the PR changes what users see, show what users see
- ❌ **Leaving `squad-screenshots/pr-<N>` branches around forever** — delete the PR's branch after merge
- ❌ **Switching branches, forcing a checkout, resetting or stashing in the user's worktree** — an orphan checkout followed by a forced checkout destroys staged and unstaged work; build the image branch in a temporary worktree
- ❌ **Sharing one fixed image branch across PRs** — concurrent PRs overwrite each other's images, and deleting it after one merge breaks the others; use one branch per PR
- ❌ **Force-pushing without a lease** — first pushes need no force; re-runs use `--force-with-lease` on that PR's branch only
