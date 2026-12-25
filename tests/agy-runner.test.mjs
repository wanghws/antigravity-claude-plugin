import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AgyAuthError,
  buildAgyArgs,
  buildStreamInput,
  checkAgyEnvironment,
  parseAgyStreamOutput,
  parseModelsList,
  runAgyReview,
  runCommand,
} from '../scripts/lib/agy-runner.mjs';
import { fakeAgyPath, useTempDir } from './helpers.mjs';

function withFakeEnv(t, mode) {
  const tmp = useTempDir(t, 'agy-fake-');
  const logPath = path.join(tmp, 'log.json');
  const previous = { mode: process.env.FAKE_AGY_MODE, log: process.env.FAKE_AGY_LOG };
  process.env.FAKE_AGY_MODE = mode;
  process.env.FAKE_AGY_LOG = logPath;
  t.after(() => {
    for (const [key, value] of [
      ['FAKE_AGY_MODE', previous.mode],
      ['FAKE_AGY_LOG', previous.log],
    ]) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
  return { tmp, logPath };
}

function reviewOptions(tmp) {
  return {
    primaryCwd: tmp,
    addedDirs: ['/tmp/dir-a'],
    prompt: 'Review "this" > now 中文',
    schemaPath: '/tmp/schema.json',
    bin: fakeAgyPath(),
  };
}

test('agy-runner: buildAgyArgs streams the prompt via stdin and omits unset model/effort', () => {
  const args = buildAgyArgs({
    schemaPath: '/tmp/schema.json',
    addedDirs: ['/tmp/dir-a', '/tmp/dir-b'],
    timeout: '120s',
  });
  assert.deepEqual(args, [
    '--mode',
    'plan',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--json-schema',
    '/tmp/schema.json',
    '--print-timeout',
    '120s',
    '--add-dir',
    '/tmp/dir-a',
    '--add-dir',
    '/tmp/dir-b',
  ]);
  const override = buildAgyArgs({ schemaPath: '/s.json', model: 'gemini-x', effort: 'high', settingsPath: '/s/set.json' });
  assert.deepEqual(override.slice(-6), ['--model', 'gemini-x', '--effort', 'high', '--settings', '/s/set.json']);
  assert.deepEqual(JSON.parse(buildStreamInput('hi "there"')), {
    event: 'user',
    message: { content: 'hi "there"' },
  });
});

test('agy-runner: parseAgyStreamOutput reads the final result event', () => {
  const stdout = [
    '{"event":"init","conversation_id":"c"}',
    'warning: something',
    '{"event":"step_update","step_update":{"text_delta":"{\\"event\\":\\"result\\"}"}}',
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'c',
        status: 'SUCCESS',
        duration_seconds: 2,
        structured_output: { verdict: 'approve' },
        denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }],
      },
    }),
  ].join('\n');
  const parsed = parseAgyStreamOutput(stdout);
  assert.equal(parsed.conversationId, 'c');
  assert.equal(parsed.status, 'SUCCESS');
  assert.equal(parsed.finishedReason, null);
  assert.deepEqual(parsed.structuredOutput, { verdict: 'approve' });
  assert.equal(parsed.deniedActions.length, 1);
  assert.equal(parseAgyStreamOutput('not json\n{"event":"init"}'), null);
});

test('agy-runner: runAgyReview sends the prompt on stdin and decodes split UTF-8 output', async (t) => {
  const { tmp, logPath } = withFakeEnv(t, 'ok');
  const result = await runAgyReview(reviewOptions(tmp));
  assert.equal(result.structuredOutput.summary, '发现一个问题');
  assert.equal(result.conversationId, 'conv-1');
  const log = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  assert.deepEqual(JSON.parse(log.stdin).message.content, 'Review "this" > now 中文');
  assert.equal(log.args.includes('-p'), false);
  assert.deepEqual(log.settings, { permissions: { deny: ['write_file(*)', 'command(*)'] } });
  assert.deepEqual(log.args.slice(-2), ['--add-dir', '/tmp/dir-a']);
});

test('agy-runner: writes, commands, and secret paths are denied through a temporary settings file', async (t) => {
  const { tmp, logPath } = withFakeEnv(t, 'ok');
  await runAgyReview({ ...reviewOptions(tmp), deniedReadPaths: ['/repo/.env', '/repo/key with space.pem'] });
  const log = JSON.parse(fs.readFileSync(logPath, 'utf8'));
  assert.deepEqual(log.settings, {
    permissions: {
      deny: ['write_file(*)', 'command(*)', 'read_file(/repo/.env)', 'read_file(/repo/key with space.pem)'],
    },
  });
  assert.equal(fs.existsSync(log.args[log.args.indexOf('--settings') + 1]), false);
});

test('agy-runner: a timed-out or failed result is an error, not an empty review', async (t) => {
  const { tmp } = withFakeEnv(t, 'print-timeout');
  await assert.rejects(runAgyReview(reviewOptions(tmp)), (error) => {
    assert.match(error.message, /status: ERROR, finished_reason: print_timeout, exit code: 3/);
    assert.match(error.message, /half done/);
    return true;
  });
});

test('agy-runner: authentication failures are reported as auth errors', async (t) => {
  const { tmp } = withFakeEnv(t, 'auth');
  await assert.rejects(runAgyReview(reviewOptions(tmp)), (error) => {
    assert.ok(error instanceof AgyAuthError);
    assert.match(error.message, /agy login/);
    return true;
  });
});

test('agy-runner: a "login" path in a crash log is not mistaken for an auth error', async (t) => {
  const { tmp } = withFakeEnv(t, 'panic');
  await assert.rejects(runAgyReview(reviewOptions(tmp)), (error) => {
    assert.equal(error instanceof AgyAuthError, false);
    assert.match(error.message, /exit code 2[\s\S]*app\/login\/page\.tsx/);
    return true;
  });
});

test('agy-runner: runCommand stops a process that exceeds its timeout', async () => {
  const started = Date.now();
  await assert.rejects(
    runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 300 }),
    /did not finish within/,
  );
  assert.ok(Date.now() - started < 5000);
});

test('agy-runner: checkAgyEnvironment distinguishes signed-out from other failures', async (t) => {
  withFakeEnv(t, 'models-network');
  const network = await checkAgyEnvironment({ bin: fakeAgyPath() });
  assert.equal(network.available, true);
  assert.equal(network.authenticated, null);
  assert.match(network.error, /network unreachable/);

  process.env.FAKE_AGY_MODE = 'models-auth';
  const signedOut = await checkAgyEnvironment({ bin: fakeAgyPath() });
  assert.equal(signedOut.authenticated, false);

  process.env.FAKE_AGY_MODE = 'ok';
  const ok = await checkAgyEnvironment({ bin: fakeAgyPath() });
  assert.equal(ok.authenticated, true);
  assert.deepEqual(ok.models.map((m) => m.id), ['gemini-test', 'gemini-other']);

  const missing = await checkAgyEnvironment({ bin: '/nonexistent/agy' });
  assert.equal(missing.available, false);
  assert.equal(missing.authenticated, null);
});

test('agy-runner: parseModelsList handles tab-separated and space-padded output', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-carbon-medium   Gemini Carbon (Medium)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  ].join('\n');

  assert.deepEqual(parseModelsList(sample), [
    { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  ]);
});
