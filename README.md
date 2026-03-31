# pi-adversarial-review

A pi package that adds adversarial code review commands inspired by `openai/codex-plugin-cc`, without depending on the Codex backend.

## Quick Install

Install it directly with pi:

```bash
pi install git:github.com/san-tian/pi-adversarial-review
```

For a project-local install:

```bash
pi install -l git:github.com/san-tian/pi-adversarial-review
```

## Features

- `/adversarial-review`
- `/adversarial-review --background`
- `/adversarial-review-status [job-id]`
- `/adversarial-review-result [job-id]`
- `/adversarial-review-cancel [job-id]`
- git-aware review target selection with `--base <ref>` and `--scope auto|working-tree|branch`
- read-only review execution with only `read`, `grep`, `find`, and `ls`
- detached background jobs stored under the current repo's `.pi/adversarial-review/jobs/`

## Install

From a local checkout:

```bash
pi install ./pi-adversarial-review
```

From GitHub:

```bash
pi install git:github.com/san-tian/pi-adversarial-review
```

Project-local install:

```bash
pi install -l git:github.com/san-tian/pi-adversarial-review
```

## Usage

```text
/adversarial-review
/adversarial-review --base main
/adversarial-review --scope branch focus on rollback and retry behavior
/adversarial-review --background --scope working-tree look for race conditions
/adversarial-review-status
/adversarial-review-result
/adversarial-review-cancel review-abc123
```

## Publish To GitHub

The easiest path is to publish the contents of this directory as a standalone repository:

```bash
cd pi-adversarial-review
git init
git add .
git commit -m "Initial pi adversarial review package"
git branch -M main
# create a new GitHub repo, then:
git remote add origin https://github.com/san-tian/pi-adversarial-review.git
git push -u origin main
```

Users can then install it with `pi install git:github.com/san-tian/pi-adversarial-review`.

Before you push, you can sanity-check the package tarball with:

```bash
cd pi-adversarial-review
npm run pack:check
```

## Notes

- Foreground reviews run inside the live pi session and restore the original tool set when the turn ends.
- Background reviews launch a detached worker plus a headless `pi --mode rpc` child.
- Background job state is written into the active repo under `.pi/adversarial-review/jobs/`, not inside the installed package directory.
- Working-tree reviews automatically exclude `.pi/adversarial-review/jobs/**` so the package does not flag its own background artifacts.
- The prompt requests structured JSON matching the original Codex plugin schema, and `/adversarial-review-result` reformats valid JSON into a review-style report.
