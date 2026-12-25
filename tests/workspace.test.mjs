import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  allocateBudget,
  collectGitSummaries,
  isLikelySecretPath,
  parseStatusEntries,
  resolveWorkspace,
} from '../scripts/lib/workspace.mjs';
import { git, initGitRepo, useTempDir, writeFile } from './helpers.mjs';

function embeddedText(summary) {
  return summary.repos
    .flatMap((repo) => [...repo.sections.flatMap((section) => section.files), ...repo.untracked])
    .map((file) => file.text)
    .join('\n');
}

function embeddedPaths(summary) {
  return summary.repos.flatMap((repo) => [
    ...repo.sections.flatMap((section) => section.files.map((file) => file.path)),
    ...repo.untracked.map((file) => file.path),
  ]);
}

test('workspace: deduplicates primary, symlinks, relative and ~ dirs, and merges Claude settings', (t) => {
  const tmp = useTempDir(t, 'agy-ws-');
  const primary = path.join(tmp, 'primary');
  const extraA = path.join(tmp, 'extra-a');
  const extraB = path.join(tmp, 'extra-b');
  const fakeHome = path.join(tmp, 'home');
  const homeDir = path.join(fakeHome, 'code');
  fs.mkdirSync(path.join(primary, '.claude'), { recursive: true });
  fs.mkdirSync(extraA, { recursive: true });
  fs.mkdirSync(extraB, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.symlinkSync(extraA, path.join(tmp, 'extra-a-link'));

  fs.writeFileSync(
    path.join(primary, '.claude', 'settings.local.json'),
    JSON.stringify({ permissions: { additionalDirectories: [extraB, '~/code'] } }),
  );
  fs.writeFileSync(
    path.join(fakeHome, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { additionalDirectories: [extraA, path.join(tmp, 'missing')] } }),
  );

  const ws = resolveWorkspace({
    cwd: primary,
    addDirs: [primary, '../extra-a', path.join(tmp, 'extra-a-link'), path.join(tmp, 'does-not-exist')],
    homeDir: fakeHome,
  });

  assert.equal(ws.primaryCwd, primary);
  assert.deepEqual(ws.addedDirs, [extraA, extraB, homeDir]);
  assert.equal(ws.warnings.length, 2);
});

test('workspace: collects multiple repos, groups subdirectories, and lists non-git dirs', (t) => {
  const tmp = useTempDir(t, 'agy-git-');
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  const plain = path.join(tmp, 'plain');
  initGitRepo(repoA);
  initGitRepo(repoB);
  fs.mkdirSync(plain);
  fs.mkdirSync(path.join(repoA, 'sub'));
  writeFile(repoA, 'index.js', 'export const value = 2;\n');
  writeFile(repoB, 'extra.js', 'export const extra = true;\n');

  const summary = collectGitSummaries([repoA, path.join(repoA, 'sub'), repoB, plain]);
  assert.equal(summary.repos.length, 2);
  assert.deepEqual(summary.nonGitDirs, [plain]);
  assert.deepEqual(summary.repos[0].workspaceDirs, [repoA, path.join(repoA, 'sub')]);
  const unstaged = summary.repos[0].sections.find((section) => section.label === 'unstaged');
  assert.match(unstaged.stat, /index\.js/);
  assert.match(unstaged.files[0].text, /value = 2/);
  assert.match(summary.repos[1].status, /\?\? extra\.js/);
  assert.deepEqual(summary.repos[1].untracked.map((file) => file.path), ['extra.js']);
  assert.equal(summary.repos.every((repo) => repo.hasChanges), true);
});

test('workspace: untracked files in new dirs and with spaces or non-ASCII names are embedded', (t) => {
  const repo = useTempDir(t, 'agy-untracked-');
  initGitRepo(repo);
  writeFile(repo, 'newmod/x.js', 'export const nested = 1;\n');
  writeFile(repo, 'with space.js', 'export const spaced = 1;\n');
  writeFile(repo, '中文.js', 'export const unicode = 1;\n');

  const summary = collectGitSummaries([repo]);
  assert.deepEqual(summary.repos[0].untracked.map((file) => file.path).sort(), [
    'newmod/x.js',
    'with space.js',
    '中文.js',
  ]);
  assert.match(embeddedText(summary), /nested = 1[\s\S]*spaced = 1|spaced = 1[\s\S]*nested = 1/);
  assert.match(summary.repos[0].status, /\?\? 中文\.js/);
});

test('workspace: likely secrets and symlinks are never embedded, tracked or untracked', (t) => {
  const tmp = useTempDir(t, 'agy-secrets-');
  const repo = path.join(tmp, 'repo');
  initGitRepo(repo);
  writeFile(repo, 'config/.env', 'TRACKED=old\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'add env');
  writeFile(repo, 'config/.env', 'TRACKED=sk-tracked-secret\n');
  writeFile(repo, '.env', 'API_KEY=sk-untracked-secret\n');
  writeFile(repo, 'deploy/id_ed25519', 'PRIVATE KEY sk-ssh\n');
  writeFile(repo, '.env.example', 'API_KEY=\n');
  writeFile(tmp, 'outside.txt', 'outside-content\n');
  fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(repo, 'link.txt'));

  const summary = collectGitSummaries([repo]);
  const text = embeddedText(summary);
  assert.doesNotMatch(text, /sk-tracked-secret|sk-untracked-secret|sk-ssh|outside-content/);
  assert.deepEqual(embeddedPaths(summary), ['.env.example']);
  const reasons = Object.fromEntries(summary.skipped.map((item) => [item.path, item.reason]));
  assert.deepEqual(reasons, {
    'config/.env': 'likely secret',
    '.env': 'likely secret',
    'deploy/id_ed25519': 'likely secret',
    'link.txt': 'symlink',
  });
});

test('workspace: secret path detection', () => {
  for (const secret of ['.env', 'a/.env.production', 'server.pem', 'id_rsa', 'credentials.json', '.npmrc']) {
    assert.equal(isLikelySecretPath(secret), true, secret);
  }
  for (const safe of ['.env.example', 'id_rsa.pub', 'env.js', 'src/keys.ts', 'README.md']) {
    assert.equal(isLikelySecretPath(safe), false, safe);
  }
});

test('workspace: personal git config cannot hide or garble changes', (t) => {
  const repo = useTempDir(t, 'agy-config-');
  initGitRepo(repo);
  git(repo, 'config', 'color.ui', 'always');
  git(repo, 'config', 'diff.external', '/bin/false');
  git(repo, 'config', 'diff.noprefix', 'true');
  git(repo, 'config', 'status.showUntrackedFiles', 'no');
  writeFile(repo, 'index.js', 'export const value = 2;\n');
  writeFile(repo, 'fresh.js', 'export const fresh = 1;\n');

  const summary = collectGitSummaries([repo]);
  const text = embeddedText(summary);
  assert.doesNotMatch(text + summary.repos[0].status, /\u001b\[/);
  assert.match(text, /diff --git a\/index\.js b\/index\.js[\s\S]*\+export const value = 2;/);
  assert.match(text, /fresh = 1/);
});

test('workspace: --base must resolve in every repository', (t) => {
  const repo = useTempDir(t, 'agy-base-');
  initGitRepo(repo);
  git(repo, 'checkout', '-b', 'feature');
  writeFile(repo, 'feature.js', 'export const feature = 1;\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'feature');

  assert.throws(() => collectGitSummaries([repo], { base: 'mian' }), /Base ref "mian" does not resolve/);
  assert.throws(() => collectGitSummaries([repo], { base: '--output=/tmp/x' }), /does not resolve/);

  const summary = collectGitSummaries([repo], { base: 'main' });
  const baseSection = summary.repos[0].sections.find((section) => section.label === 'main...HEAD');
  assert.deepEqual(baseSection.files.map((file) => file.path), ['feature.js']);
  assert.equal(summary.repos[0].hasChanges, true);
});

test('workspace: oversized changes are truncated or skipped and always reported', (t) => {
  const repo = useTempDir(t, 'agy-budget-');
  initGitRepo(repo);
  writeFile(repo, 'big.txt', 'seed\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'seed');
  writeFile(repo, 'big.txt', `${'x'.repeat(99)}\n`.repeat(12000));
  writeFile(repo, 'small.js', 'export const small = 1;\n');
  git(repo, 'add', 'small.js');
  for (let i = 0; i < 30; i += 1) {
    writeFile(repo, `gen/file-${i}.txt`, `${'y'.repeat(79)}\n`.repeat(50));
  }

  const summary = collectGitSummaries([repo], { contentBudget: 20000 });
  const text = embeddedText(summary);
  assert.ok(text.length < 24000, `embedded ${text.length} chars`);
  assert.match(text, /small = 1/);
  assert.ok(summary.truncated.some((item) => item.path === 'big.txt'));
  const reported = new Set([...summary.truncated, ...summary.skipped].map((item) => item.path));
  const embedded = new Set(embeddedPaths(summary));
  for (let i = 0; i < 30; i += 1) {
    const name = `gen/file-${i}.txt`;
    assert.ok(embedded.has(name) || reported.has(name), name);
  }
  assert.ok(summary.skipped.some((item) => item.reason === 'size limit'));
});

test('workspace: allocateBudget fits small items fully and splits the rest fairly', () => {
  assert.deepEqual(allocateBudget([100, 5000, 200], 10000, 50), [100, 5000, 200]);
  assert.deepEqual(allocateBudget([100, 9000, 9000], 6100, 50), [100, 3000, 3000]);
  assert.deepEqual(allocateBudget([5000, 5000, 5000], 1000, 400), [0, 500, 500]);
});

test('workspace: parseStatusEntries handles renames and odd names', () => {
  const raw = ['R  new name.js', 'old name.js', '?? 中文.js', ' M a.js', ''].join('\0');
  assert.deepEqual(parseStatusEntries(raw), [
    { xy: 'R ', path: 'new name.js', origPath: 'old name.js' },
    { xy: '??', path: '中文.js', origPath: null },
    { xy: ' M', path: 'a.js', origPath: null },
  ]);
});
