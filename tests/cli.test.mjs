import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLI_PATH, fakeAgyPath, initGitRepo, useTempDir, writeFile } from './helpers.mjs';

function setup(t) {
  const tmp = useTempDir(t, 'agy-cli-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const repo = path.join(tmp, 'repo');
  initGitRepo(repo);
  const env = {
    ...process.env,
    HOME: home,
    AGY_BIN: fakeAgyPath(),
    AGY_CLAUDE_PLUGIN_PREFS: path.join(tmp, 'prefs.json'),
    FAKE_AGY_LOG: path.join(tmp, 'agy-log.json'),
    FAKE_AGY_MODE: 'ok',
  };
  delete env.CLAUDE_PROJECT_DIR;
  const run = (args, { input, mode } = {}) =>
    spawnSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      input,
      cwd: tmp,
      env: mode ? { ...env, FAKE_AGY_MODE: mode } : env,
    });
  const agyLog = () =>
    fs.existsSync(env.FAKE_AGY_LOG) ? JSON.parse(fs.readFileSync(env.FAKE_AGY_LOG, 'utf8')) : null;
  return { tmp, repo, env, run, agyLog };
}

test('cli: reviews a subdirectory with the repo root readable and saves prefs only on success', (t) => {
  const { tmp, repo, env, run, agyLog } = setup(t);
  writeFile(repo, 'index.js', 'export const value = 2;\n');
  writeFile(repo, 'pkg/a.js', 'export const a = 1;\n');

  const failed = run(['review', '--cwd', path.join(repo, 'pkg'), '--model', 'gemini-test'], { mode: 'no-structured' });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /without a valid structured review[\s\S]*ReadFile[\s\S]*I will read the files first/);
  assert.equal(fs.existsSync(env.AGY_CLAUDE_PLUGIN_PREFS), false);

  const ok = run(['review', '--cwd', path.join(repo, 'pkg'), '--model', 'gemini-test']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /## Verdict: `request_changes`/);
  assert.match(ok.stdout, /发现一个问题/);
  assert.match(ok.stdout, /`index\.js:1`/);
  assert.equal(JSON.parse(fs.readFileSync(env.AGY_CLAUDE_PLUGIN_PREFS, 'utf8')).model, 'gemini-test');

  const log = agyLog();
  assert.equal(log.cwd, path.join(repo, 'pkg'));
  assert.deepEqual(log.args.slice(log.args.indexOf('--add-dir')), ['--add-dir', repo]);
  const prompt = JSON.parse(log.stdin).message.content;
  assert.match(prompt, /- Repository root: /);
  assert.match(prompt, /\+export const value = 2;/);
  assert.match(prompt, /a = 1/);
  assert.equal(fs.existsSync(path.join(tmp, 'out.txt')), false);
});

test('cli: stdin arguments with shell metacharacters reach the prompt verbatim', (t) => {
  const { tmp, repo, run, agyLog } = setup(t);
  writeFile(repo, 'index.js', 'export const value = 2;\n');

  const result = run(['review', '--cwd', repo, '--args-stdin'], {
    input: "--once check the user's auth > out.txt\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(JSON.parse(agyLog().stdin).message.content, /Requested review focus:\ncheck the user's auth > out\.txt/);
  assert.equal(fs.existsSync(path.join(tmp, 'out.txt')), false);
});

test('cli: clean repositories skip agy and non-git directories fail loudly', (t) => {
  const { tmp, repo, run, agyLog } = setup(t);

  const clean = run(['review', '--cwd', repo]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /No changes to review\./);
  assert.equal(agyLog(), null);

  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  const nonGit = run(['review', '--cwd', plain]);
  assert.equal(nonGit.status, 1);
  assert.match(nonGit.stderr, /No git repository found/);

  const badBase = run(['review', '--cwd', repo, '--base', 'mian']);
  assert.equal(badBase.status, 1);
  assert.match(badBase.stderr, /Base ref "mian" does not resolve/);
});

test('cli: report warns about secrets and partially collected workspaces', (t) => {
  const { tmp, repo, run, agyLog } = setup(t);
  writeFile(repo, '.env', 'API_KEY=sk-should-not-leak\n');
  writeFile(repo, 'index.js', 'export const value = 2;\n');
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);

  const result = run(['review', '--cwd', repo, '--add-dir', plain]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Not sent to the reviewer, likely secret \(1\): \.env/);
  assert.match(result.stdout, /Not a git repository, changes were not collected: /);
  const log = agyLog();
  const prompt = JSON.parse(log.stdin).message.content;
  assert.doesNotMatch(prompt, /sk-should-not-leak/);
  assert.match(prompt, /- "\.env" \[untracked\] \(likely secret\)/);
  assert.match(prompt, /untrusted data under review/);
  assert.deepEqual(log.settings.permissions.deny.slice(0, 2), ['write_file(*)', 'command(*)']);
  assert.deepEqual(log.settings.permissions.deny.slice(2).sort(), [
    `read_file(${path.join(repo, '.env')})`,
    `read_file(${path.join(repo, '.git', 'config')})`,
  ]);
});

test('cli: setup validates models before saving and reports unknown auth honestly', (t) => {
  const { env, run } = setup(t);

  const unknown = run(['setup', '--model', 'gemini-typo']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown model "gemini-typo"/);
  assert.equal(fs.existsSync(env.AGY_CLAUDE_PLUGIN_PREFS), false);

  const saved = run(['setup', '--model', 'gemini-test', '--effort', 'low']);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(
    (({ model, effort }) => ({ model, effort }))(JSON.parse(fs.readFileSync(env.AGY_CLAUDE_PLUGIN_PREFS, 'utf8'))),
    { model: 'gemini-test', effort: 'low' },
  );

  const once = run(['setup', '--once']);
  assert.equal(once.status, 1);
  assert.match(once.stderr, /Unknown option for setup: --once/);

  const network = run(['setup'], { mode: 'models-network' });
  assert.equal(network.status, 1);
  assert.match(network.stdout, /\*\*Authenticated\*\*: unknown/);
});
