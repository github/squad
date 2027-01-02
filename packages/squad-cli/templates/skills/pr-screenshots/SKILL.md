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
Locally, each run commits on a scratch branch unique to that run and deletes only that branch,
so a local branch the user already has, even one named `squad-screenshots/pr-<N>`, is never
reused or deleted. The procedure publishes only regular PNG files from a directory inside the
repository, and turns off repository hooks for its git commands on the temporary worktree.

Requirements: Git 2.23 or newer (`git switch --orphan`). Git 2.42 and newer create the
orphan worktree in one step (`git worktree add --orphan`). Older Git: stop and ask the user
to upgrade; do not fall back to checking out branches in their worktree.

**Bash** (macOS, Linux, Git Bash). Save it as a script and run it with `bash`; do not paste
it into an interactive shell, because `set -e` and `exit` would close that shell:

<!-- pr-screenshots:bash-procedure -->
```bash
set -euo pipefail
PR_NUMBER="${PR_NUMBER:?set PR_NUMBER to the pull request number}"
SRC_DIR="${SRC_DIR:-screenshots}"   # directory with the PNGs, relative to the repository root
case "$PR_NUMBER" in
  '' | *[!0-9]*) echo "PR_NUMBER must be a number (got: $PR_NUMBER). Stopping." >&2; exit 1 ;;
esac
BRANCH="squad-screenshots/pr-${PR_NUMBER}"   # the remote branch; never created or deleted locally

read -r git_major git_minor < <(git version | sed -E 's/^git version ([0-9]+)\.([0-9]+).*/\1 \2/')
if [ "$git_major" -lt 2 ] || { [ "$git_major" -eq 2 ] && [ "$git_minor" -lt 23 ]; }; then
  echo "pr-screenshots needs Git 2.23 or newer (found: $(git version)). Stopping." >&2
  exit 1
fi

repo_root=$(git rev-parse --show-toplevel)
# Publish only regular PNG files from a directory inside the repository: no absolute path,
# no `..` escape, and no symlink that leads elsewhere.
case "$SRC_DIR" in
  /* | [A-Za-z]:*) echo "SRC_DIR must be relative to the repository root (got: $SRC_DIR). Stopping." >&2; exit 1 ;;
esac
repo_real=$(cd "$repo_root" && pwd -P)
if ! src_real=$(cd "$repo_root/$SRC_DIR" 2>/dev/null && pwd -P); then
  echo "No directory $repo_root/$SRC_DIR. Stopping." >&2
  exit 1
fi
case "$src_real/" in
  "$repo_real"/*) ;;
  *) echo "SRC_DIR resolves to $src_real, outside the repository. Stopping." >&2; exit 1 ;;
esac
shopt -s nullglob
pngs=("$src_real"/*.png)
if [ "${#pngs[@]}" -eq 0 ]; then
  echo "No PNG files in $src_real. Stopping." >&2
  exit 1
fi
for f in "${pngs[@]}"; do
  if [ -L "$f" ] || [ ! -f "$f" ]; then
    echo "$f is a symlink or not a regular file; only regular PNG files are published. Stopping." >&2
    exit 1
  fi
done

# mktemp -d creates the directory with owner-only permissions (0700).
tmp=$(mktemp -d "${TMPDIR:-/tmp}/squad-screenshots.XXXXXX")
wt="$tmp/squad-screenshots-pr-${PR_NUMBER}"
# A local scratch branch unique to this run; an existing branch, even one named like $BRANCH, is never touched.
scratch="squad-screenshots-tmp/pr-${PR_NUMBER}-${tmp##*.}"
scratch_created=""
wt_id=""   # this run's record under .git/worktrees, set once the worktree exists
# Repository hooks are off for every git command on the temporary worktree: --no-verify alone
# still runs post-checkout, prepare-commit-msg, post-commit and reference-transaction hooks.
tgit() { git -c core.hooksPath="$tmp/no-hooks" "$@"; }
# Cleanup touches only what this run created: its worktree, its scratch branch, its temp directory.
cleanup() {
  tgit -C "$repo_root" worktree remove --force "$wt" >/dev/null 2>&1 || true
  # Prune only when the dry run lists nothing but this run's own record: plain `git worktree prune`
  # also deletes the records (and staged changes) of the user's worktrees that were moved.
  others=$(LC_ALL=C tgit -C "$repo_root" worktree prune --dry-run --verbose 2>&1 | grep -vF "worktrees/${wt_id:-/}:" || true)
  if [ -z "$others" ]; then
    tgit -C "$repo_root" worktree prune || true
  else
    printf 'Skipped git worktree prune; it would also remove:\n%s\nIf you moved those worktrees, run: git worktree repair <new-path>\n' "$others" >&2
  fi
  if [ -n "$scratch_created" ]; then
    tgit -C "$repo_root" branch -D "$scratch" >/dev/null 2>&1 || true
  fi
  rm -rf "$tmp" || true
}
trap cleanup EXIT
mkdir "$tmp/no-hooks"

if [ "$git_major" -gt 2 ] || [ "$git_minor" -ge 42 ]; then
  tgit -C "$repo_root" worktree add --orphan -b "$scratch" "$wt"
else
  tgit -C "$repo_root" worktree add --detach "$wt"
  tgit -C "$wt" switch --orphan "$scratch"   # empties the index and tracked files of the temp worktree only
fi
scratch_created=1   # both commands refuse an existing branch name, so "$scratch" belongs to this run
wt_id=$(basename "$(git -C "$wt" rev-parse --absolute-git-dir)")

mkdir -p "$wt/screenshots"
cp -P "${pngs[@]}" "$wt/screenshots/"   # -P: a link swapped in after the check is copied as a link, never followed
tgit -C "$wt" add -f screenshots   # -f: screenshots/ is usually gitignored
# --no-verify: the image-only orphan tree has no project files for repository hooks to check.
tgit -C "$wt" commit --no-verify -m "screenshots for PR #${PR_NUMBER}"

# First run: plain push. Re-run: replace only this PR's branch, and only if it is still the
# commit we just saw on the remote. The SHA is read from the exact ref line only.
remote_sha=$(git -C "$wt" ls-remote --heads origin "refs/heads/$BRANCH" | awk -v ref="refs/heads/$BRANCH" '$2 == ref { print $1 }')
if [ -z "$remote_sha" ]; then
  tgit -C "$wt" push --no-verify origin "HEAD:refs/heads/$BRANCH"
else
  tgit -C "$wt" push --no-verify --force-with-lease="refs/heads/$BRANCH:$remote_sha" origin "HEAD:refs/heads/$BRANCH"
fi
echo "Images pushed to $BRANCH"
```

**PowerShell** (Windows PowerShell 5.1 and PowerShell 7):

<!-- pr-screenshots:powershell-procedure -->
```powershell
$ErrorActionPreference = 'Stop'
$PrNumber = 123                      # the pull request number
$SrcDir = 'screenshots'              # directory with the PNGs, relative to the repository root
if ("$PrNumber" -notmatch '^[0-9]+$') { throw "PrNumber must be a number (got: $PrNumber). Stopping." }
$Branch = "squad-screenshots/pr-$PrNumber"   # the remote branch; never created or deleted locally
# Git writes progress to stderr; capture it as text so Windows PowerShell 5.1 does not treat it as an error.
function Invoke-Git {
  $ErrorActionPreference = 'Continue'
  $out = @(git @args 2>&1 | ForEach-Object { "$_" })
  if ($LASTEXITCODE -ne 0) { throw "git $args failed ($LASTEXITCODE): $($out -join "`n")" }
  $out
}
function Invoke-GitQuiet { $ErrorActionPreference = 'Continue'; git @args 2>&1 | Out-Null }

$v = [regex]::Match((Invoke-Git version), '(\d+)\.(\d+)')
$gitVersion = [version]"$($v.Groups[1].Value).$($v.Groups[2].Value)"
if ($gitVersion -lt [version]'2.23') { throw "pr-screenshots needs Git 2.23 or newer (found $gitVersion). Stopping." }

$repoRoot = (Invoke-Git rev-parse --show-toplevel | Select-Object -First 1).Trim()
# Publish only regular PNG files from a directory inside the repository: no absolute path,
# no `..` escape, and no symlink or junction on the way.
$sep = [System.IO.Path]::DirectorySeparatorChar
$cmp = if ($sep -eq '\') { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }
if ([System.IO.Path]::IsPathRooted($SrcDir)) { throw "SrcDir must be relative to the repository root (got: $SrcDir). Stopping." }
$repoFull = [System.IO.Path]::GetFullPath($repoRoot).TrimEnd('\', '/')
$srcFull = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($repoFull, $SrcDir)).TrimEnd('\', '/')
if (-not ([string]::Equals($srcFull, $repoFull, $cmp) -or $srcFull.StartsWith("$repoFull$sep", $cmp))) {
  throw "SrcDir resolves to $srcFull, outside the repository. Stopping."
}
$dir = Get-Item -LiteralPath $srcFull -Force -ErrorAction SilentlyContinue
if (-not $dir -or -not $dir.PSIsContainer) { throw "No directory $srcFull. Stopping." }
for ($d = $dir; $d -and -not [string]::Equals($d.FullName.TrimEnd('\', '/'), $repoFull, $cmp); $d = $d.Parent) {
  if ($d.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    throw "$($d.FullName) is a symlink or junction, so SrcDir may lead outside the repository. Stopping."
  }
}
# Extension check: on Windows, -Filter *.png also matches longer extensions such as .pngx.
$pngs = @(Get-ChildItem -LiteralPath $srcFull -Filter *.png -File -ErrorAction Stop | Where-Object { $_.Extension -eq '.png' })
if ($pngs.Count -eq 0) { throw "No PNG files in $srcFull. Stopping." }
$linked = @($pngs | Where-Object { $_.Attributes -band [System.IO.FileAttributes]::ReparsePoint })
if ($linked.Count -gt 0) { throw "$($linked[0].FullName) is a symlink; only regular PNG files are published. Stopping." }

# Owner-only temporary directory: %TEMP% is per-user on Windows; elsewhere mktemp -d creates it with mode 0700.
if ($sep -eq '\') {
  $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("squad-screenshots-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
} else {
  $tmp = "$(& mktemp -d (Join-Path ([System.IO.Path]::GetTempPath()) 'squad-screenshots.XXXXXX'))".Trim()
  if ($LASTEXITCODE -ne 0 -or -not $tmp) { throw "mktemp -d failed. Stopping." }
}
$wt = Join-Path $tmp "squad-screenshots-pr-$PrNumber"
# A local scratch branch unique to this run; an existing branch, even one named like $Branch, is never touched.
$scratch = "squad-screenshots-tmp/pr-$PrNumber-" + ((Split-Path -Leaf $tmp) -replace '^squad-screenshots[-.]', '')
$scratchCreated = $false
$wtId = $null   # this run's record under .git/worktrees, set once the worktree exists
# Repository hooks are off for every git command on the temporary worktree: --no-verify alone
# still runs post-checkout, prepare-commit-msg, post-commit and reference-transaction hooks.
$noHooks = "core.hooksPath=$(Join-Path $tmp 'no-hooks')"
try {
  New-Item -ItemType Directory -Path (Join-Path $tmp 'no-hooks') | Out-Null
  if ($gitVersion -ge [version]'2.42') {
    Invoke-Git -c $noHooks -C $repoRoot worktree add --orphan -b $scratch $wt | Out-Null
  } else {
    Invoke-Git -c $noHooks -C $repoRoot worktree add --detach $wt | Out-Null
    Invoke-Git -c $noHooks -C $wt switch --orphan $scratch | Out-Null   # affects the temp worktree only
  }
  $scratchCreated = $true   # both commands refuse an existing branch name, so $scratch belongs to this run
  $wtId = Split-Path -Leaf ((Invoke-Git -C $wt rev-parse --absolute-git-dir | Select-Object -First 1).Trim())
  New-Item -ItemType Directory -Path (Join-Path $wt 'screenshots') | Out-Null
  $pngs | Copy-Item -Destination (Join-Path $wt 'screenshots')
  Invoke-Git -c $noHooks -C $wt add -f screenshots | Out-Null
  Invoke-Git -c $noHooks -C $wt commit --no-verify -m "screenshots for PR #$PrNumber" | Out-Null

  # Read the SHA from the exact ref line only: Invoke-Git output also carries git's warnings.
  $refPattern = '^[0-9a-f]{40,64}\trefs/heads/' + [regex]::Escape($Branch) + '$'
  $refLine = @(Invoke-Git -C $wt ls-remote --heads origin "refs/heads/$Branch") -cmatch $refPattern | Select-Object -First 1
  $remoteSha = if ($refLine) { ($refLine -split "`t")[0] } else { $null }
  if (-not $remoteSha) {
    Invoke-Git -c $noHooks -C $wt push --no-verify origin "HEAD:refs/heads/$Branch" | Out-Null
  } else {
    Invoke-Git -c $noHooks -C $wt push --no-verify "--force-with-lease=refs/heads/${Branch}:$remoteSha" origin "HEAD:refs/heads/$Branch" | Out-Null
  }
  "Images pushed to $Branch"
} finally {
  # Cleanup touches only what this run created: its worktree, its scratch branch, its temp directory.
  Invoke-GitQuiet -c $noHooks -C $repoRoot worktree remove --force $wt
  # Prune only when the dry run lists nothing but this run's own record: plain `git worktree prune`
  # also deletes the records (and staged changes) of the user's worktrees that were moved.
  $savedLcAll = $env:LC_ALL
  try {
    $env:LC_ALL = 'C'   # untranslated output, so this run's own record is recognized
    $others = @(Invoke-Git -c $noHooks -C $repoRoot worktree prune --dry-run --verbose |
      Where-Object { $_ -and -not ($wtId -and $_.Contains("worktrees/${wtId}:")) })
  } catch { $others = @("$_") } finally { $env:LC_ALL = $savedLcAll }
  if ($others.Count -eq 0) {
    Invoke-GitQuiet -c $noHooks -C $repoRoot worktree prune
  } else {
    Write-Warning "Skipped git worktree prune; it would also remove:`n$($others -join "`n")`nIf you moved those worktrees, run: git worktree repair <new-path>"
  }
  if ($scratchCreated) { Invoke-GitQuiet -c $noHooks -C $repoRoot branch -D $scratch }
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
```

Build the image URLs from the per-PR branch:

```text
https://raw.githubusercontent.com/{owner}/{repo}/squad-screenshots/pr-{PR_NUMBER}/screenshots/{name}.png
```

These URLs render only for viewers who can read the repository; in a private repository,
people without access see broken images.

**Interrupted run recovery.** The procedure never changes the user's branch, index or files,
and never creates, reuses or deletes a local `squad-screenshots/pr-<N>` branch. Its cleanup
removes only the worktree, the scratch branch (`squad-screenshots-tmp/pr-<N>-<id>`) and the
temporary directory that run created. It then runs `git worktree prune` only if
`git worktree prune --dry-run --verbose` lists nothing but this run's own record; otherwise it
skips the prune and prints what it would have removed, because a plain prune also deletes the
records (and staged changes) of the user's moved worktrees. If a run was killed before cleanup,
a temporary `squad-screenshots` worktree and its scratch branch may remain; later runs are not
blocked, because every run uses its own names. To tidy up, find the leftover with
`git worktree list`, remove only that entry with `git worktree remove --force <path-from-the-list>`
(this works even if its directory is gone), then delete its scratch branch with
`git branch -D squad-screenshots-tmp/pr-<N>-<id>` (`git branch --list 'squad-screenshots-tmp/*'`
lists them; they hold only screenshot commits). Never run a plain `git worktree prune` while
recovering: check `git worktree prune --dry-run --verbose` first, and if it lists the user's
other worktrees, have them run `git worktree repair <new-path>` instead.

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
- ❌ **Deleting or reusing a local branch the run did not create** — a local branch named like the image branch may hold the user's commits; commit on a scratch branch unique to the run
- ❌ **Publishing files from outside the repository or through symlinks** — `SRC_DIR=../..` or a linked `*.png` would push files that were never meant to leave the machine
