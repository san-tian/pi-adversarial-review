import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
const VALID_SCOPES = new Set(["auto", "working-tree", "branch"]);
const JOB_EXCLUDE_GLOB = ".pi/adversarial-review/jobs/**";
const EXTENSION_ROOT = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = path.join(EXTENSION_ROOT, "prompts", "adversarial-review.md");
const WORKER_PATH = path.join(EXTENSION_ROOT, "worker.mjs");

type ReviewState = {
  prompt: string;
  targetLabel: string;
  restoreTools: string[];
};

type WorkingTreeState = {
  staged: string[];
  unstaged: string[];
  untracked: string[];
  isDirty: boolean;
};

type ReviewTarget =
  | { mode: "working-tree"; label: string; explicit: boolean }
  | { mode: "branch"; label: string; baseRef: string; explicit: boolean };

type ParsedArgs = {
  options: {
    base?: string;
    scope?: string;
    wait?: boolean;
    background?: boolean;
  };
  focusText: string;
};

type BackgroundJobRecord = {
  id: string;
  jobFile: string;
  status: "queued" | "running" | "cancelling" | "completed" | "failed" | "cancelled";
  phase: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  completedAt?: string | null;
  repoRoot: string;
  cwd: string;
  focusText: string;
  targetLabel: string;
  prompt: string;
  model?: string | null;
  thinkingLevel?: string | null;
  pid?: number | null;
  childPid?: number | null;
  logFile: string;
  result?: string;
  resultPreview?: string;
  errorMessage?: string | null;
  stderr?: string;
  lastTool?: string | null;
};

type ReviewFinding = {
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  body: string;
  file: string;
  line_start: number;
  line_end: number;
  confidence: number;
  recommendation: string;
};

type StructuredReviewResult = {
  verdict: "approve" | "needs-attention";
  summary: string;
  findings: ReviewFinding[];
  next_steps: string[];
};

const pendingReviews = new Map<string, ReviewState>();
const activeReviews = new Map<string, ReviewState>();

export default function adversarialReviewExtension(pi: ExtensionAPI) {
  pi.registerCommand("adversarial-review", {
    description: "Challenge the current implementation and design choices with a read-only review",
    getArgumentCompletions: (prefix) => getArgumentCompletions(prefix),
    handler: async (rawArgs, ctx) => {
      let parsed: ParsedArgs;
      try {
        parsed = parseArgs(rawArgs);
      } catch (error) {
        ctx.ui.notify(asErrorMessage(error), "error");
        return;
      }

      try {
        const repoRoot = await ensureGitRepository(pi, ctx.cwd);
        const target = await resolveReviewTarget(pi, repoRoot, parsed.options);
        const reviewContext =
          target.mode === "working-tree"
            ? await collectWorkingTreeContext(pi, repoRoot)
            : await collectBranchContext(pi, repoRoot, target.baseRef);
        const prompt = buildAdversarialReviewPrompt(target.label, parsed.focusText, reviewContext);

        if (parsed.options.background) {
          const jobsDir = await resolveJobsDir(pi, repoRoot);
          const job = createBackgroundJob(jobsDir, ctx, repoRoot, target.label, parsed.focusText, prompt);
          launchBackgroundWorker(job);
          emitReport(pi, "Background Adversarial Review", [
            `Started ${job.id}.`,
            "",
            `- Target: ${job.targetLabel}`,
            `- Status: ${job.status}`,
            `- Log: ${job.logFile}`,
            `- Check: /adversarial-review-status ${job.id}`,
            `- Result: /adversarial-review-result ${job.id}`,
            `- Cancel: /adversarial-review-cancel ${job.id}`,
          ].join("\n"));
          return;
        }

        if (!ctx.isIdle()) {
          ctx.ui.notify("Wait for the current run to finish before starting a foreground adversarial review.", "warning");
          return;
        }

        const sessionKey = getSessionKey(ctx);
        if (pendingReviews.has(sessionKey) || activeReviews.has(sessionKey)) {
          ctx.ui.notify("An adversarial review is already pending for this session.", "warning");
          return;
        }

        const restoreTools = pi.getActiveTools();
        const readOnlyTools = resolveReadOnlyTools(pi, restoreTools);
        pi.setActiveTools(readOnlyTools);
        pendingReviews.set(sessionKey, {
          prompt,
          targetLabel: target.label,
          restoreTools,
        });

        const userMessage = `Run the queued adversarial review for ${target.label}. Return only the review result.`;
        pi.sendUserMessage(userMessage);
        ctx.ui.notify(`Queued adversarial review for ${target.label}.`, "info");
      } catch (error) {
        const sessionKey = getSessionKey(ctx);
        const pending = pendingReviews.get(sessionKey);
        if (pending) {
          pi.setActiveTools(pending.restoreTools);
          pendingReviews.delete(sessionKey);
        }
        ctx.ui.notify(asErrorMessage(error), "error");
      }
    },
  });

  pi.registerCommand("adversarial-review-status", {
    description: "Show the latest or specified adversarial review background job",
    handler: async (rawArgs, ctx) => {
      try {
        const jobs = listJobs(await resolveJobsDir(pi, ctx.cwd));
        if (jobs.length === 0) {
          emitReport(pi, "Adversarial Review Status", "No background adversarial review jobs recorded yet.");
          return;
        }

        const reference = rawArgs.trim();
        const job = resolveJobReference(jobs, reference, false);
        if (!job) {
          ctx.ui.notify(reference ? `No job found for ${reference}.` : "No jobs found.", "warning");
          return;
        }

        emitReport(pi, "Adversarial Review Status", formatJobStatus(job));
      } catch (error) {
        ctx.ui.notify(asErrorMessage(error), "error");
      }
    },
  });

  pi.registerCommand("adversarial-review-result", {
    description: "Show the stored final output for the latest or specified adversarial review job",
    handler: async (rawArgs, ctx) => {
      try {
        const jobs = listJobs(await resolveJobsDir(pi, ctx.cwd));
        if (jobs.length === 0) {
          emitReport(pi, "Adversarial Review Result", "No background adversarial review jobs recorded yet.");
          return;
        }

        const reference = rawArgs.trim();
        const job = resolveJobReference(jobs, reference, true);
        if (!job) {
          ctx.ui.notify(reference ? `No finished job found for ${reference}.` : "No finished jobs found.", "warning");
          return;
        }

        if (job.status === "queued" || job.status === "running" || job.status === "cancelling") {
          emitReport(pi, "Adversarial Review Result", `Job ${job.id} is still ${job.status}.\n\nRun /adversarial-review-status ${job.id} to inspect progress.`);
          return;
        }

        const body = job.result?.trim()
          ? renderStoredReviewResult(job)
          : `Job ${job.id} finished with status ${job.status}, but no final result was captured.${job.errorMessage ? `\n\n${job.errorMessage}` : ""}`;
        emitReport(pi, "Adversarial Review Result", body);
      } catch (error) {
        ctx.ui.notify(asErrorMessage(error), "error");
      }
    },
  });

  pi.registerCommand("adversarial-review-cancel", {
    description: "Cancel an active adversarial review background job",
    handler: async (rawArgs, ctx) => {
      try {
        const jobs = listJobs(await resolveJobsDir(pi, ctx.cwd));
        const activeJobs = jobs.filter((job) => isActiveStatus(job.status));
        if (activeJobs.length === 0) {
          emitReport(pi, "Adversarial Review Cancel", "No active background adversarial review jobs to cancel.");
          return;
        }

        const reference = rawArgs.trim();
        const job = resolveJobReference(activeJobs, reference, false);
        if (!job) {
          ctx.ui.notify(reference ? `No active job found for ${reference}.` : "No active jobs found.", "warning");
          return;
        }

        if (!job.pid) {
          ctx.ui.notify(`Job ${job.id} has no worker pid recorded.`, "warning");
          return;
        }

        process.kill(job.pid, "SIGTERM");
        writeJobFile({
          ...job,
          status: "cancelling",
          phase: "cancelling",
          updatedAt: new Date().toISOString(),
        });
        emitReport(pi, "Adversarial Review Cancel", `Sent cancel signal to ${job.id}.\n\nRun /adversarial-review-status ${job.id} to confirm it stops.`);
      } catch (error) {
        ctx.ui.notify(asErrorMessage(error), "error");
      }
    },
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const sessionKey = getSessionKey(ctx);
    const pending = pendingReviews.get(sessionKey);
    if (!pending) {
      return;
    }

    pendingReviews.delete(sessionKey);
    activeReviews.set(sessionKey, pending);

    return {
      message: {
        customType: "adversarial-review-context",
        content: pending.prompt,
        display: false,
      },
      systemPrompt:
        `${event.systemPrompt}\n\n` +
        "For this turn, you are performing a read-only adversarial review. Do not edit files, do not propose that you already changed code, and do not call non-read-only tools.",
    };
  });

  pi.on("tool_call", async (event, ctx) => {
    const sessionKey = getSessionKey(ctx);
    if (!activeReviews.has(sessionKey)) {
      return;
    }

    if (!READ_ONLY_TOOLS.includes(event.toolName as (typeof READ_ONLY_TOOLS)[number])) {
      return {
        block: true,
        reason: `Tool ${event.toolName} is disabled during adversarial review.`,
      };
    }
  });

  pi.on("agent_end", async (_event, ctx) => {
    restoreTools(pi, ctx);
  });

  pi.on("session_switch", async (_event, ctx) => {
    restoreTools(pi, ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    restoreTools(pi, ctx);
  });
}

function restoreTools(pi: ExtensionAPI, ctx: ExtensionContext) {
  const sessionKey = getSessionKey(ctx);
  const active = activeReviews.get(sessionKey) ?? pendingReviews.get(sessionKey);
  if (!active) {
    return;
  }

  pi.setActiveTools(active.restoreTools);
  pendingReviews.delete(sessionKey);
  activeReviews.delete(sessionKey);
}

function getSessionKey(ctx: ExtensionContext) {
  return ctx.sessionManager.getSessionFile() ?? `ephemeral:${ctx.cwd}`;
}

function resolveReadOnlyTools(pi: ExtensionAPI, fallback: string[]) {
  const available = new Set(pi.getAllTools().map((tool) => tool.name));
  const names = READ_ONLY_TOOLS.filter((name) => available.has(name));
  return names.length > 0 ? [...names] : fallback;
}

function getArgumentCompletions(prefix: string) {
  const options = ["--base", "--scope", "--wait", "--background"];
  const scopes = ["auto", "working-tree", "branch"];

  if (prefix.startsWith("--scope ")) {
    const valuePrefix = prefix.slice("--scope ".length);
    return scopes
      .filter((scope) => scope.startsWith(valuePrefix))
      .map((scope) => ({ value: `--scope ${scope}`, label: `--scope ${scope}` }));
  }

  return options
    .filter((option) => option.startsWith(prefix))
    .map((option) => ({ value: option, label: option }));
}

function parseArgs(raw: string): ParsedArgs {
  const tokens = splitRawArgumentString(raw);
  const options: ParsedArgs["options"] = {};
  const focus: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];

    if (token === "--base") {
      const value = tokens[index + 1];
      if (!value) {
        throw new Error("Missing value for --base");
      }
      options.base = value;
      index += 1;
      continue;
    }

    if (token.startsWith("--base=")) {
      options.base = token.slice("--base=".length);
      continue;
    }

    if (token === "--scope") {
      const value = tokens[index + 1];
      if (!value) {
        throw new Error("Missing value for --scope");
      }
      options.scope = value;
      index += 1;
      continue;
    }

    if (token.startsWith("--scope=")) {
      options.scope = token.slice("--scope=".length);
      continue;
    }

    if (token === "--wait") {
      options.wait = true;
      continue;
    }

    if (token === "--background") {
      options.background = true;
      continue;
    }

    focus.push(token);
  }

  if (options.scope && !VALID_SCOPES.has(options.scope)) {
    throw new Error(`Unsupported review scope \"${options.scope}\". Use one of: auto, working-tree, branch.`);
  }

  return {
    options,
    focusText: focus.join(" ").trim(),
  };
}

function splitRawArgumentString(raw: string) {
  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaping = false;

  for (const character of raw) {
    if (escaping) {
      current += character;
      escaping = false;
      continue;
    }

    if (character === "\\") {
      escaping = true;
      continue;
    }

    if (quote) {
      if (character === quote) {
        quote = null;
      } else {
        current += character;
      }
      continue;
    }

    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }

    if (/\s/.test(character)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += character;
  }

  if (escaping) {
    current += "\\";
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

async function ensureGitRepository(pi: ExtensionAPI, cwd: string) {
  const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  if (result.code !== 0) {
    throw new Error("/adversarial-review must run inside a Git repository.");
  }
  return result.stdout.trim();
}

async function resolveReviewTarget(
  pi: ExtensionAPI,
  cwd: string,
  options: ParsedArgs["options"],
): Promise<ReviewTarget> {
  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = await getWorkingTreeState(pi, cwd);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true,
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true,
    };
  }

  if (requestedScope === "branch") {
    const detectedBase = await detectDefaultBranch(pi, cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true,
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false,
    };
  }

  const detectedBase = await detectDefaultBranch(pi, cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false,
  };
}

async function detectDefaultBranch(pi: ExtensionAPI, cwd: string) {
  const symbolic = await runGit(pi, cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"], false);
  if (symbolic.code === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      return remoteHead.replace("refs/remotes/origin/", "");
    }
  }

  for (const candidate of ["main", "master", "trunk"]) {
    const local = await runGit(pi, cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], false);
    if (local.code === 0) {
      return candidate;
    }

    const remote = await runGit(pi, cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`], false);
    if (remote.code === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

async function getWorkingTreeState(pi: ExtensionAPI, cwd: string): Promise<WorkingTreeState> {
  const staged = splitLines(await runGitChecked(pi, cwd, gitWithExclude(["diff", "--cached", "--name-only"])));
  const unstaged = splitLines(await runGitChecked(pi, cwd, gitWithExclude(["diff", "--name-only"])));
  const untracked = splitLines(
    await runGitChecked(pi, cwd, gitWithExclude(["ls-files", "--others", "--exclude-standard"])),
  );

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0,
  };
}

async function collectWorkingTreeContext(pi: ExtensionAPI, cwd: string) {
  const state = await getWorkingTreeState(pi, cwd);
  const status = await runGitChecked(pi, cwd, ["status", "--short", "--untracked-files=all", "--", ".", `:(exclude)${JOB_EXCLUDE_GLOB}`]);
  const stagedDiff = await runGitChecked(
    pi,
    cwd,
    gitWithExclude(["diff", "--cached", "--binary", "--no-ext-diff", "--submodule=diff"]),
  );
  const unstagedDiff = await runGitChecked(
    pi,
    cwd,
    gitWithExclude(["diff", "--binary", "--no-ext-diff", "--submodule=diff"]),
  );
  const untrackedBody = state.untracked.map((file) => formatUntrackedFile(cwd, file)).join("\n\n");

  return [
    formatSection("Git Status", status),
    formatSection("Staged Diff", stagedDiff),
    formatSection("Unstaged Diff", unstagedDiff),
    formatSection("Untracked Files", untrackedBody),
  ].join("\n");
}

async function collectBranchContext(pi: ExtensionAPI, cwd: string, baseRef: string) {
  const mergeBase = (await runGitChecked(pi, cwd, ["merge-base", "HEAD", baseRef])).trim();
  const commitRange = `${mergeBase}..HEAD`;
  const currentBranch = (await runGitChecked(pi, cwd, ["branch", "--show-current"])) || "HEAD";
  const logOutput = await runGitChecked(pi, cwd, ["log", "--oneline", "--decorate", commitRange]);
  const diffStat = await runGitChecked(pi, cwd, ["diff", "--stat", commitRange]);
  const diff = await runGitChecked(pi, cwd, ["diff", "--binary", "--no-ext-diff", "--submodule=diff", commitRange]);

  return [
    formatSection("Commit Log", logOutput),
    formatSection("Diff Stat", diffStat),
    formatSection("Branch Diff", diff),
    formatSection("Review Summary", `Reviewing branch ${currentBranch.trim() || "HEAD"} against ${baseRef} from merge-base ${mergeBase}.`),
  ].join("\n");
}

function formatSection(title: string, body: string) {
  const trimmed = body.trim();
  return [`## ${title}`, "", trimmed || "(none)", ""].join("\n");
}

function formatUntrackedFile(repoRoot: string, relativePath: string) {
  const absolutePath = path.join(repoRoot, relativePath);
  const stat = fs.statSync(absolutePath);
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return `### ${relativePath}\n(skipped: ${stat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
  }

  const buffer = fs.readFileSync(absolutePath);
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  return [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
}

function isProbablyText(buffer: Buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  for (const value of sample) {
    if (value === 0) {
      return false;
    }
  }
  return true;
}

function buildAdversarialReviewPrompt(targetLabel: string, focusText: string, reviewInput: string) {
  const template = fs.readFileSync(PROMPT_PATH, "utf8");
  return template
    .replace(/\{\{TARGET_LABEL\}\}/g, targetLabel)
    .replace(/\{\{USER_FOCUS\}\}/g, focusText || "No extra focus provided.")
    .replace(/\{\{REVIEW_INPUT\}\}/g, reviewInput);
}

function gitWithExclude(args: string[]) {
  return [...args, "--", ".", `:(exclude)${JOB_EXCLUDE_GLOB}`];
}

async function runGitChecked(pi: ExtensionAPI, cwd: string, args: string[]) {
  const result = await runGit(pi, cwd, args, true);
  return result.stdout;
}

async function runGit(pi: ExtensionAPI, cwd: string, args: string[], checked: boolean) {
  const result = await pi.exec("git", args, { cwd });
  if (checked && result.code !== 0) {
    const message = result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} failed with exit code ${result.code}`;
    throw new Error(message);
  }
  return result;
}

function splitLines(value: string) {
  return value
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function asErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function resolveJobsDir(pi: ExtensionAPI, cwd: string) {
  const result = await pi.exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  const root = result.code === 0 ? result.stdout.trim() : cwd;
  return path.join(root, ".pi", "adversarial-review", "jobs");
}

function createBackgroundJob(
  jobsDir: string,
  ctx: ExtensionContext,
  repoRoot: string,
  targetLabel: string,
  focusText: string,
  prompt: string,
): BackgroundJobRecord {
  ensureJobsDir(jobsDir);
  const id = `review-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  const jobFile = path.join(jobsDir, `${id}.json`);
  const logFile = path.join(jobsDir, `${id}.log`);
  const job: BackgroundJobRecord = {
    id,
    jobFile,
    status: "queued",
    phase: "queued",
    createdAt: now,
    updatedAt: now,
    repoRoot,
    cwd: ctx.cwd,
    focusText,
    targetLabel,
    prompt,
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
    thinkingLevel: typeof ctx.getThinkingLevel === "function" ? ctx.getThinkingLevel() : null,
    logFile,
    pid: null,
    childPid: null,
    result: "",
    resultPreview: "",
    errorMessage: null,
    stderr: "",
    lastTool: null,
  };
  fs.writeFileSync(logFile, "", "utf8");
  writeJobFile(job);
  appendJobLog(logFile, `Queued background adversarial review for ${targetLabel}.`);
  return job;
}

function launchBackgroundWorker(job: BackgroundJobRecord) {
  const child = spawn(process.execPath, [WORKER_PATH, job.jobFile], {
    cwd: job.repoRoot,
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const next: BackgroundJobRecord = {
    ...job,
    pid: child.pid ?? null,
    updatedAt: new Date().toISOString(),
  };
  writeJobFile(next);
  appendJobLog(next.logFile, `Spawned detached worker ${child.pid ?? "unknown"}.`);
}

function ensureJobsDir(jobsDir: string) {
  fs.mkdirSync(jobsDir, { recursive: true });
}

function listJobs(jobsDir: string) {
  ensureJobsDir(jobsDir);
  return fs
    .readdirSync(jobsDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => readJobFile(path.join(jobsDir, name)))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

function resolveJobReference(jobs: BackgroundJobRecord[], reference: string, finishedOnly: boolean) {
  const filtered = finishedOnly ? jobs.filter((job) => !isActiveStatus(job.status)) : jobs;
  if (!reference) {
    return filtered[0] ?? null;
  }

  const exact = filtered.find((job) => job.id === reference);
  if (exact) {
    return exact;
  }

  const prefixMatches = filtered.filter((job) => job.id.startsWith(reference));
  if (prefixMatches.length === 1) {
    return prefixMatches[0];
  }
  if (prefixMatches.length > 1) {
    throw new Error(`Job reference ${reference} is ambiguous.`);
  }
  return null;
}

function isActiveStatus(status: BackgroundJobRecord["status"]) {
  return status === "queued" || status === "running" || status === "cancelling";
}

function formatJobStatus(job: BackgroundJobRecord) {
  const lines = [
    `Job: ${job.id}`,
    `Status: ${job.status}`,
    `Phase: ${job.phase}`,
    `Target: ${job.targetLabel}`,
    `Created: ${job.createdAt}`,
    `Updated: ${job.updatedAt}`,
  ];

  if (job.startedAt) {
    lines.push(`Started: ${job.startedAt}`);
  }
  if (job.completedAt) {
    lines.push(`Completed: ${job.completedAt}`);
  }
  if (job.pid) {
    lines.push(`Worker PID: ${job.pid}`);
  }
  if (job.childPid) {
    lines.push(`Pi PID: ${job.childPid}`);
  }
  if (job.lastTool) {
    lines.push(`Last tool: ${job.lastTool}`);
  }
  if (job.resultPreview) {
    lines.push(`Preview: ${job.resultPreview}`);
  }
  const parsed = parseStructuredReviewResult(job.result ?? "");
  if (parsed) {
    lines.push(`Verdict: ${parsed.verdict}`);
    lines.push(`Summary: ${parsed.summary}`);
    if (parsed.findings.length > 0) {
      lines.push(`Findings: ${parsed.findings.length}`);
    }
  }
  if (job.errorMessage) {
    lines.push(`Error: ${job.errorMessage}`);
  }
  lines.push(`Log: ${job.logFile}`);
  if (isActiveStatus(job.status)) {
    lines.push(`Cancel: /adversarial-review-cancel ${job.id}`);
  }
  if (!isActiveStatus(job.status)) {
    lines.push(`Result: /adversarial-review-result ${job.id}`);
  }
  return lines.join("\n");
}

function renderStoredReviewResult(job: BackgroundJobRecord) {
  const parsed = parseStructuredReviewResult(job.result ?? "");
  if (!parsed) {
    return `${job.result?.trim() ?? ""}\n\nJob: ${job.id}\nStatus: ${job.status}`;
  }

  const lines = [
    `Verdict: ${parsed.verdict}`,
    "",
    parsed.summary,
    "",
  ];

  if (parsed.findings.length === 0) {
    lines.push("No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of sortFindings(parsed.findings)) {
      const lineSuffix = finding.line_start
        ? finding.line_end && finding.line_end !== finding.line_start
          ? `:${finding.line_start}-${finding.line_end}`
          : `:${finding.line_start}`
        : "";
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (parsed.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of parsed.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  lines.push("", `Job: ${job.id}`, `Status: ${job.status}`);
  return lines.join("\n");
}

function parseStructuredReviewResult(raw: string): StructuredReviewResult | null {
  const text = raw.trim();
  if (!text) {
    return null;
  }

  const parsed = parseJsonObject(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  if ((parsed.verdict !== "approve" && parsed.verdict !== "needs-attention") || typeof parsed.summary !== "string") {
    return null;
  }

  const findings = Array.isArray(parsed.findings)
    ? parsed.findings
        .map(normalizeFinding)
        .filter((value): value is ReviewFinding => value !== null)
    : [];
  const nextSteps = Array.isArray(parsed.next_steps)
    ? parsed.next_steps.filter((step): step is string => typeof step === "string" && step.trim().length > 0)
    : [];

  return {
    verdict: parsed.verdict,
    summary: parsed.summary.trim(),
    findings,
    next_steps: nextSteps,
  };
}

function parseJsonObject(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) {
      return null;
    }
    try {
      return JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

function normalizeFinding(value: unknown): ReviewFinding | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  const finding = value as Record<string, unknown>;
  if (
    !["critical", "high", "medium", "low"].includes(String(finding.severity ?? "")) ||
    typeof finding.title !== "string" ||
    typeof finding.body !== "string" ||
    typeof finding.file !== "string"
  ) {
    return null;
  }

  return {
    severity: finding.severity as ReviewFinding["severity"],
    title: finding.title.trim(),
    body: finding.body.trim(),
    file: finding.file.trim(),
    line_start: Number.isInteger(finding.line_start) ? (finding.line_start as number) : 1,
    line_end: Number.isInteger(finding.line_end) ? (finding.line_end as number) : (Number.isInteger(finding.line_start) ? (finding.line_start as number) : 1),
    confidence: typeof finding.confidence === "number" ? finding.confidence : 0,
    recommendation: typeof finding.recommendation === "string" ? finding.recommendation.trim() : "",
  };
}

function sortFindings(findings: ReviewFinding[]) {
  const order = { critical: 0, high: 1, medium: 2, low: 3 };
  return [...findings].sort((left, right) => order[left.severity] - order[right.severity]);
}

function emitReport(pi: ExtensionAPI, title: string, body: string) {
  pi.sendMessage(
    {
      customType: "adversarial-review-report",
      content: `## ${title}\n\n${body}`,
      display: true,
      details: { title, body },
    },
    { triggerTurn: false },
  );
}

function appendJobLog(logFile: string, message: string) {
  fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`, "utf8");
}

function readJobFile(filePath: string) {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as BackgroundJobRecord;
}

function writeJobFile(job: BackgroundJobRecord) {
  ensureJobsDir(path.dirname(job.jobFile));
  fs.writeFileSync(job.jobFile, `${JSON.stringify(job, null, 2)}\n`, "utf8");
}
