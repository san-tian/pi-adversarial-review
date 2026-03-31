#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const ABORT_GRACE_MS = 5000;
const READ_ONLY_SYSTEM_PROMPT =
  "You are performing a read-only adversarial review. Do not edit files, do not propose that you already changed code, and do not call non-read-only tools.";

async function main() {
  const jobFile = process.argv[2];
  if (!jobFile) {
    throw new Error("Usage: node worker.mjs <job-file>");
  }

  const job = readJson(jobFile);
  const logFile = job.logFile;
  let finalized = false;
  let cancellationRequested = false;
  let shutdownAfterCompletion = false;
  let child = null;
  let killTimer = null;
  let lastAssistantText = "";

  const updateJob = (patch) => {
    const current = readJson(jobFile);
    const next = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    writeJson(jobFile, next);
    return next;
  };

  const appendLog = (message) => {
    if (!logFile || !message) {
      return;
    }
    fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${message}\n`, "utf8");
  };

  const finalize = (status, patch = {}) => {
    if (finalized) {
      return;
    }
    finalized = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    updateJob({
      status,
      pid: null,
      childPid: null,
      completedAt: new Date().toISOString(),
      ...patch,
    });
  };

  process.on("SIGTERM", () => {
    cancellationRequested = true;
    appendLog("Cancellation requested.");
    updateJob({ status: "cancelling" });
    if (!child || !child.stdin || child.stdin.destroyed) {
      finalize("cancelled", {
        phase: "cancelled",
        errorMessage: "Cancelled by user.",
      });
      process.exit(0);
      return;
    }

    try {
      child.stdin.write(`${JSON.stringify({ type: "abort" })}\n`);
    } catch {
      // Ignore write races during shutdown.
    }

    killTimer = setTimeout(() => {
      if (child && !child.killed) {
        appendLog("Abort grace period expired; terminating pi worker.");
        child.kill("SIGTERM");
      }
    }, ABORT_GRACE_MS);
    killTimer.unref?.();
  });

  updateJob({
    status: "running",
    startedAt: new Date().toISOString(),
    pid: process.pid,
    childPid: null,
    phase: "starting",
    errorMessage: null,
  });
  appendLog(`Starting background adversarial review for ${job.targetLabel}.`);

  const invocation = getPiInvocation([
    "--mode",
    "rpc",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--tools",
    "read,grep,find,ls",
    "--append-system-prompt",
    READ_ONLY_SYSTEM_PROMPT,
    ...(job.model ? ["--model", job.model] : []),
    ...(job.thinkingLevel ? ["--thinking", job.thinkingLevel] : []),
  ]);

  child = spawn(invocation.command, invocation.args, {
    cwd: job.repoRoot,
    detached: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  updateJob({ childPid: child.pid ?? null });
  appendLog(`Spawned pi child process ${child.pid ?? "unknown"}.`);

  child.stderr.setEncoding("utf8");
  child.stdout.setEncoding("utf8");

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    const text = String(chunk);
    stderr += text;
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) {
        appendLog(`stderr: ${line}`);
      }
    }
  });

  attachJsonlReader(child.stdout, (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      appendLog(`non-json stdout: ${line}`);
      return;
    }

    if (event.type === "response") {
      handleResponse(event);
      return;
    }

    handleEvent(event);
  });

  child.on("error", (error) => {
    appendLog(`Worker process error: ${error.message}`);
    finalize(cancellationRequested ? "cancelled" : "failed", {
      errorMessage: cancellationRequested ? "Cancelled by user." : error.message,
      stderr,
    });
  });

  child.on("close", (code, signal) => {
    appendLog(`pi process closed with code=${code ?? "null"} signal=${signal ?? "null"}.`);
    if (finalized) {
      process.exit(0);
      return;
    }

    if (cancellationRequested) {
      finalize("cancelled", {
        phase: "cancelled",
        errorMessage: "Cancelled by user.",
        stderr,
        result: lastAssistantText || "",
      });
      process.exit(0);
      return;
    }

    if (shutdownAfterCompletion) {
      finalize("completed", {
        phase: "done",
        result: lastAssistantText || "",
        stderr,
      });
      process.exit(0);
      return;
    }

    if (code === 0) {
      finalize("completed", {
        phase: "done",
        result: lastAssistantText || "",
        stderr,
      });
    } else {
      finalize("failed", {
        phase: "failed",
        errorMessage: stderr.trim() || `pi exited with code ${code ?? "unknown"}`,
        result: lastAssistantText || "",
        stderr,
      });
    }
    process.exit(0);
  });

  child.stdin.write(`${JSON.stringify({ id: "prompt-1", type: "prompt", message: job.prompt })}\n`);
  appendLog("Prompt sent to pi RPC worker.");

  function handleResponse(event) {
    if (event.command === "prompt" && !event.success) {
      appendLog(`Prompt submission failed: ${event.error}`);
      finalize("failed", {
        phase: "failed",
        errorMessage: event.error || "Prompt submission failed.",
        stderr,
      });
      child.kill("SIGTERM");
      return;
    }

    if (event.command === "abort" && !event.success) {
      appendLog(`Abort request failed: ${event.error}`);
    }
  }

  function handleEvent(event) {
    switch (event.type) {
      case "agent_start":
        updateJob({ phase: "starting" });
        appendLog("Agent started.");
        break;
      case "turn_start":
        updateJob({ phase: "reviewing" });
        appendLog("Turn started.");
        break;
      case "tool_execution_start":
        updateJob({
          phase: "investigating",
          lastTool: event.toolName,
        });
        appendLog(`Tool start: ${event.toolName} ${shorten(JSON.stringify(event.args ?? {}), 160)}`);
        break;
      case "tool_execution_end":
        updateJob({ phase: "investigating" });
        appendLog(`Tool end: ${event.toolName}`);
        break;
      case "message_end":
        if (event.message?.role === "assistant") {
          lastAssistantText = getAssistantText(event.message);
          updateJob({ phase: "finalizing", resultPreview: shorten(lastAssistantText, 200) });
          appendLog(`Assistant message captured: ${shorten(lastAssistantText, 160)}`);
        }
        break;
      case "agent_end": {
        const text = getLastAssistantText(event.messages ?? []);
        if (text) {
          lastAssistantText = text;
        }
        updateJob({ phase: "finalizing", resultPreview: shorten(lastAssistantText, 200) });
        appendLog("Agent finished.");
        shutdownAfterCompletion = true;
        if (child && !child.killed) {
          child.kill("SIGTERM");
        }
        break;
      }
      case "extension_error":
        appendLog(`Extension error: ${event.error}`);
        break;
      default:
        break;
    }
  }
}

function getPiInvocation(args) {
  const currentScript = process.argv[1];
  if (currentScript && fs.existsSync(currentScript) && path.basename(currentScript).startsWith("pi")) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, args };
  }

  return { command: "pi", args };
}

function attachJsonlReader(stream, onLine) {
  let buffer = "";
  stream.on("data", (chunk) => {
    buffer += String(chunk);
    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        break;
      }
      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      if (line) {
        onLine(line);
      }
    }
  });
}

function getLastAssistantText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = getAssistantText(messages[index]);
    if (text) {
      return text;
    }
  }
  return "";
}

function getAssistantText(message) {
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) {
    return "";
  }

  return message.content
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function shorten(text, limit) {
  const normalized = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
