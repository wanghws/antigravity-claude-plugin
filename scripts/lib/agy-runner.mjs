import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const AUTH_ERROR_PATTERN =
  /authentication (?:required|failed)|please (?:sign|log) in|not (?:logged|signed) in|unauthenticated/i;
const KILL_GRACE_MS = 5000;
const HARD_TIMEOUT_GRACE_MS = 60000;
const MODELS_TIMEOUT_MS = 25000;

export class AgyNotFoundError extends Error {}
export class AgyAuthError extends Error {}

export function buildAgyArgs({
  schemaPath,
  addedDirs = [],
  model = null,
  effort = null,
  timeout = '300s',
  settingsPath = null,
}) {
  const args = [
    '--mode',
    'plan',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--json-schema',
    schemaPath,
  ];

  if (typeof timeout === 'string' && timeout.trim()) {
    args.push('--print-timeout', timeout.trim());
  }
  if (typeof model === 'string' && model.trim()) {
    args.push('--model', model.trim());
  }
  if (typeof effort === 'string' && effort.trim()) {
    args.push('--effort', effort.trim());
  }
  if (settingsPath) {
    args.push('--settings', settingsPath);
  }
  for (const dir of addedDirs) {
    if (typeof dir === 'string' && dir.trim()) {
      args.push('--add-dir', dir.trim());
    }
  }
  return args;
}

export function buildReviewSettings(deniedReadPaths = []) {
  return {
    permissions: {
      deny: ['write_file(*)', 'command(*)', ...deniedReadPaths.map((filePath) => `read_file(${filePath})`)],
    },
  };
}

export function buildStreamInput(prompt) {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

export function parseAgyStreamOutput(stdout) {
  let result = null;
  for (const line of String(stdout ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed?.event === 'result' && parsed.result && typeof parsed.result === 'object') {
      result = parsed.result;
    }
  }
  if (!result) {
    return null;
  }
  return {
    conversationId:
      typeof result.conversation_id === 'string' && result.conversation_id
        ? result.conversation_id
        : null,
    status: typeof result.status === 'string' ? result.status : null,
    error: typeof result.error === 'string' && result.error ? result.error : null,
    finishedReason:
      typeof result.finished_reason === 'string' && result.finished_reason
        ? result.finished_reason
        : null,
    durationSeconds: typeof result.duration_seconds === 'number' ? result.duration_seconds : null,
    usage: result.usage && typeof result.usage === 'object' ? result.usage : null,
    structuredOutput:
      result.structured_output && typeof result.structured_output === 'object'
        ? result.structured_output
        : null,
    response: typeof result.response === 'string' ? result.response : '',
    deniedActions: Array.isArray(result.denied_actions) ? result.denied_actions : [],
  };
}

function lastLines(text, count = 20) {
  const lines = String(text ?? '')
    .trim()
    .split('\n')
    .filter((line) => line.length > 0);
  return lines.slice(-count).join('\n');
}

function terminate(child) {
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
  timer.unref();
}

export function runCommand(bin, args, { cwd, input = null, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const settle = (fn, value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      fn(value);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        terminate(child);
        settle(reject, new Error(`${bin} did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped.`));
      }, timeoutMs);
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      if (error.code === 'ENOENT') {
        settle(
          reject,
          new AgyNotFoundError(
            `agy CLI ("${bin}") not found in PATH. Install Antigravity CLI and ensure it is available on PATH.`,
          ),
        );
        return;
      }
      settle(reject, error);
    });

    child.on('close', (code, signal) => {
      settle(resolve, { code, signal, stdout, stderr });
    });

    if (input !== null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

function authError(detail) {
  return new AgyAuthError(
    `Antigravity authentication required. Run "agy login" in your terminal and retry.${detail ? `\n${detail}` : ''}`,
  );
}

function formatRunFailure(bin, code, signal, stderr) {
  const stderrTail = lastLines(stderr, 20);
  if (AUTH_ERROR_PATTERN.test(stderrTail)) {
    return authError(stderrTail);
  }
  const exitDesc = code !== null ? `exit code ${code}` : `signal ${signal}`;
  return new Error(`${bin} failed with ${exitDesc}.${stderrTail ? `\n${stderrTail}` : ''}`);
}

function formatResultFailure(result, code, stderr) {
  if (AUTH_ERROR_PATTERN.test(`${result.error ?? ''}\n${lastLines(stderr, 20)}`)) {
    return authError(result.error);
  }
  const parts = [`status: ${result.status ?? 'unknown'}`];
  if (result.finishedReason) {
    parts.push(`finished_reason: ${result.finishedReason}`);
  }
  if (code !== 0) {
    parts.push(`exit code: ${code}`);
  }
  const lines = [`agy review did not complete (${parts.join(', ')}).`];
  if (result.error) {
    lines.push(`Error: ${result.error}`);
  }
  if (result.finishedReason === 'print_timeout') {
    lines.push('The review hit --timeout; retry with a longer --timeout or a narrower scope.');
  }
  if (result.response.trim()) {
    lines.push('Partial response:', result.response.trim().slice(-2000));
  }
  return new Error(lines.join('\n'));
}

export async function runAgyReview({
  primaryCwd,
  addedDirs = [],
  prompt,
  schemaPath,
  model = null,
  effort = null,
  timeout = '300s',
  timeoutMs = 300000,
  deniedReadPaths = [],
  bin = process.env.AGY_BIN || 'agy',
}) {
  const settingsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-review-'));
  let outcome;
  try {
    const settingsPath = path.join(settingsDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify(buildReviewSettings(deniedReadPaths)), { mode: 0o600 });
    const args = buildAgyArgs({ schemaPath, addedDirs, model, effort, timeout, settingsPath });
    outcome = await runCommand(bin, args, {
      cwd: primaryCwd,
      input: buildStreamInput(prompt),
      timeoutMs: timeoutMs + HARD_TIMEOUT_GRACE_MS,
    });
  } finally {
    fs.rmSync(settingsDir, { recursive: true, force: true });
  }
  const { code, signal, stdout, stderr } = outcome;

  const result = parseAgyStreamOutput(stdout);
  if (!result) {
    if (code !== 0) {
      throw formatRunFailure(bin, code, signal, stderr);
    }
    const stderrTail = lastLines(stderr, 20);
    throw new Error(`agy exited without a result event.${stderrTail ? `\n${stderrTail}` : ''}`);
  }
  if (result.status !== 'SUCCESS' || result.finishedReason || code !== 0) {
    throw formatResultFailure(result, code, stderr);
  }
  return { ...result, stderr: stderr.trim() };
}

export function parseModelsList(stdout) {
  const models = [];
  const lines = String(stdout ?? '').split(/\r?\n/);
  for (const rawLine of lines) {
    const cleaned = rawLine.replace(/\r/g, '').trim();
    const match = cleaned.match(
      /^(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+Fetching available models\.\.\.\s*)*([a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i,
    );
    if (match) {
      models.push({ id: match[1], label: match[2].trim() });
    }
  }
  return models;
}

export async function checkAgyEnvironment({ bin = process.env.AGY_BIN || 'agy' } = {}) {
  let outcome;
  try {
    outcome = await runCommand(bin, ['models'], { timeoutMs: MODELS_TIMEOUT_MS });
  } catch (error) {
    return {
      available: !(error instanceof AgyNotFoundError),
      authenticated: null,
      models: [],
      error: error.message,
    };
  }

  const { code, signal, stdout, stderr } = outcome;
  if (code !== 0) {
    const failure = formatRunFailure(bin, code, signal, stderr);
    return {
      available: true,
      authenticated: failure instanceof AgyAuthError ? false : null,
      models: [],
      error: failure.message,
    };
  }

  const models = parseModelsList(stdout);
  return {
    available: true,
    authenticated: true,
    models,
    error: models.length === 0 ? 'agy models returned no recognizable models.' : null,
  };
}
