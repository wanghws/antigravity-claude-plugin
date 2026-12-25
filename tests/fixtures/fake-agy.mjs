#!/usr/bin/env node
import fs from 'node:fs';

const args = process.argv.slice(2);
const mode = process.env.FAKE_AGY_MODE || 'ok';
const logPath = process.env.FAKE_AGY_LOG;

if (args[0] === 'models') {
  if (mode === 'models-auth') {
    process.stderr.write('Fetching available models...\nError: Please sign in to view available models.\n');
    process.exit(1);
  }
  if (mode === 'models-network') {
    process.stderr.write('network unreachable\n');
    process.exit(1);
  }
  process.stdout.write('gemini-test\tGemini Test\ngemini-other   Gemini Other\n');
  process.exit(0);
}

const stdin = fs.readFileSync(0, 'utf8');
const settingsIndex = args.indexOf('--settings');
const settings = settingsIndex === -1 ? null : JSON.parse(fs.readFileSync(args[settingsIndex + 1], 'utf8'));
if (logPath) {
  fs.writeFileSync(logPath, JSON.stringify({ args, cwd: process.cwd(), stdin, settings }));
}

const review = {
  verdict: 'request_changes',
  summary: '发现一个问题',
  reviewed_workspaces: [process.cwd()],
  findings: [
    {
      severity: 'high',
      title: 'Wrong value',
      file: 'index.js',
      line: 1,
      description: 'Value changed unexpectedly',
      suggestion: 'Restore it',
    },
  ],
};

function resultLine(extra) {
  return `${JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conv-1', status: 'SUCCESS', response: '', duration_seconds: 1.5, ...extra },
  })}\n`;
}

const init = `${JSON.stringify({ event: 'init', conversation_id: 'conv-1' })}\n`;

if (mode === 'ok') {
  const output = Buffer.from(init + resultLine({ structured_output: review }));
  const cut = output.indexOf(Buffer.from('现')) + 1;
  process.stdout.write(output.subarray(0, cut));
  setTimeout(() => process.stdout.write(output.subarray(cut)), 100);
} else if (mode === 'no-structured') {
  process.stdout.write(
    init +
      resultLine({
        response: 'I will read the files first.',
        denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }],
      }),
  );
} else if (mode === 'print-timeout') {
  process.stdout.write(
    resultLine({ status: 'ERROR', finished_reason: 'print_timeout', error: 'print timeout exceeded', response: 'half done' }),
  );
  process.exitCode = 3;
} else if (mode === 'auth') {
  process.stderr.write("Error: authentication required. Run 'agy' to log in, then retry.\n");
  process.stdout.write(resultLine({ status: 'ERROR', error: 'authentication failed or timed out', finished_reason: 'error' }));
  process.exitCode = 1;
} else if (mode === 'panic') {
  process.stderr.write('panic: cannot open app/login/page.tsx\n');
  process.exitCode = 2;
}
