import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  allocateBudget,
  collectGitSummaries,
  isLikelySecretPath,
  parseNameStatus,
  parseStatusEntries,
  resolveWorkspace,
  scanSecretFiles,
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

test('workspace: dedupes dirs and reads additionalDirectories only from user settings', (t) => {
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

  for (const name of ['settings.json', 'settings.local.json']) {
    fs.writeFileSync(
      path.join(primary, '.claude', name),
      JSON.stringify({ permissions: { additionalDirectories: [fakeHome, '~'] } }),
    );
  }
  fs.writeFileSync(
    path.join(fakeHome, '.claude', 'settings.json'),
    JSON.stringify({ permissions: { additionalDirectories: [extraB, '~/code', path.join(tmp, 'missing')] } }),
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
  writeFile(repo, 'certs/server.pem', 'PEM sk-pem-original\nline2\nline3\n');
  writeFile(repo, '.gitignore', 'local.env\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'add env');
  git(repo, 'mv', 'certs/server.pem', 'certs/notes.txt');
  writeFile(repo, 'certs/notes.txt', 'PEM sk-pem-original\nline2\nline3\nsk-pem-added\n');
  git(repo, 'add', '-A');
  writeFile(repo, 'local.env', 'IGNORED=sk-ignored\n');
  writeFile(repo, 'config/.env', 'TRACKED=sk-tracked-secret\n');
  writeFile(repo, '.env', 'API_KEY=sk-untracked-secret\n');
  writeFile(repo, 'deploy/id_ed25519', 'PRIVATE KEY sk-ssh\n');
  writeFile(repo, '.env.example', 'API_KEY=\n');
  writeFile(tmp, 'outside.txt', 'outside-content\n');
  fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(repo, 'link.txt'));

  const summary = collectGitSummaries([repo]);
  const text = embeddedText(summary);
  assert.doesNotMatch(text, /sk-tracked-secret|sk-untracked-secret|sk-ssh|outside-content|sk-pem|sk-ignored/);
  assert.deepEqual(embeddedPaths(summary), ['.env.example']);
  const reasons = Object.fromEntries(summary.skipped.map((item) => [item.path, item.reason]));
  assert.deepEqual(reasons, {
    'certs/server.pem -> certs/notes.txt': 'likely secret',
    'config/.env': 'likely secret',
    '.env': 'likely secret',
    'deploy/id_ed25519': 'likely secret',
    'link.txt': 'symlink',
  });
  assert.deepEqual(
    [...summary.secretPaths].sort(),
    ['.env', 'certs/notes.txt', 'certs/server.pem', 'config/.env', 'deploy/id_ed25519'].map((p) => path.join(repo, p)).sort(),
  );
});

test('workspace: a file renamed from a secret stays hidden in later sections', (t) => {
  const repo = useTempDir(t, 'agy-taint-');
  initGitRepo(repo);
  writeFile(repo, '.env', 'API_KEY=sk-original\nA=1\nB=2\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'env');
  git(repo, 'mv', '.env', 'notes.txt');
  writeFile(repo, 'notes.txt', 'API_KEY=sk-original\nA=1\nB=2\nNEW=sk-unstaged\n');

  const summary = collectGitSummaries([repo]);
  assert.doesNotMatch(embeddedText(summary), /sk-original|sk-unstaged/);
  assert.deepEqual(
    summary.skipped.map((item) => `${item.section}:${item.path}`).sort(),
    ['staged:.env -> notes.txt', 'unstaged:notes.txt'],
  );
  assert.ok(summary.secretPaths.includes(path.join(repo, 'notes.txt')));
});

test('workspace: secret scan covers ignored dirs, nested repos, and non-git dirs', (t) => {
  const tmp = useTempDir(t, 'agy-scan-');
  const repo = path.join(tmp, 'repo');
  const plain = path.join(tmp, 'plain');
  initGitRepo(repo);
  writeFile(repo, '.gitignore', 'private/\n');
  writeFile(repo, 'private/deep/prod.env', 'X=1\n');
  initGitRepo(path.join(repo, 'vendor', 'inner'));
  writeFile(repo, 'vendor/inner/.env', 'X=1\n');
  writeFile(repo, '.git/leftover.env', 'X=1\n');
  writeFile(plain, 'keys/server.pem', 'X\n');
  writeFile(tmp, 'linked/.env', 'X=1\n');
  fs.symlinkSync(path.join(tmp, 'linked'), path.join(repo, 'link-dir'));

  const scan = scanSecretFiles([repo, path.join(repo, 'vendor'), plain]);
  assert.deepEqual(scan.paths.sort(), [
    path.join(plain, 'keys/server.pem'),
    path.join(repo, '.git/config'),
    path.join(repo, 'link-dir/.env'),
    path.join(repo, 'private/deep/prod.env'),
    path.join(repo, 'vendor/inner/.env'),
    path.join(repo, 'vendor/inner/.git/config'),
    path.join(tmp, 'linked/.env'),
  ].sort());
  assert.deepEqual(scan.incomplete, []);

  const capped = scanSecretFiles([repo, plain], { maxEntries: 3 });
  assert.deepEqual(capped.incomplete, [repo]);
});

test('workspace: secret scan resolves symlinks, survives cycles, and finds linked git configs', (t) => {
  const tmp = useTempDir(t, 'agy-links-');
  const repo = path.join(tmp, 'repo');
  initGitRepo(repo);
  writeFile(repo, 'config/.env', 'X=1\n');
  fs.symlinkSync(path.join(repo, 'config/.env'), path.join(repo, 'notes.txt'));
  fs.symlinkSync(repo, path.join(repo, 'loop'));
  writeFile(repo, '.git/modules/sub/config', '[core]\n');
  writeFile(repo, 'sub/.git', 'gitdir: ../.git/modules/sub\n');
  git(repo, 'worktree', 'add', '-q', '-b', 'wt', path.join(tmp, 'wt'));

  const scan = scanSecretFiles([repo]);
  for (const expected of ['notes.txt', 'config/.env', '.git/config', '.git/modules/sub/config', 'loop/config/.env']) {
    assert.ok(scan.paths.includes(path.join(repo, expected)), expected);
  }
  assert.deepEqual(scan.incomplete, []);

  const worktreeScan = scanSecretFiles([path.join(tmp, 'wt')]);
  assert.ok(worktreeScan.paths.includes(path.join(repo, '.git/config')));
});

test('workspace: secret content moved outside git or pasted elsewhere is withheld', (t) => {
  const repo = useTempDir(t, 'agy-moved-');
  initGitRepo(repo);
  writeFile(repo, '.env', 'API_KEY=sk-moved-secret\nDB=postgres://u:p@h/db\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'env');
  fs.renameSync(path.join(repo, '.env'), path.join(repo, 'notes.txt'));
  fs.appendFileSync(path.join(repo, 'notes.txt'), 'EXTRA=1\n');
  writeFile(repo, 'index.js', 'export const value = 1;\n// API_KEY=sk-moved-secret\n// DB=postgres://u:p@h/db\n');
  writeFile(repo, 'other.js', 'export const other = 1;\n');

  const summary = collectGitSummaries([repo]);
  assert.doesNotMatch(embeddedText(summary), /sk-moved-secret/);
  assert.match(embeddedText(summary), /other = 1/);
  assert.ok(summary.secretPaths.includes(path.join(repo, 'notes.txt')));
  assert.ok(summary.secretPaths.includes(path.join(repo, 'index.js')));
});

test('workspace: secret path detection', () => {
  for (const secret of ['.env', 'a/.env.production', 'prod.env', 'server.pem', 'id_rsa', 'credentials.json', '.npmrc']) {
    assert.equal(isLikelySecretPath(secret), true, secret);
  }
  for (const safe of ['.env.example', 'id_rsa.pub', 'env.js', 'src/keys.ts', 'README.md']) {
    assert.equal(isLikelySecretPath(safe), false, safe);
  }
});

test('workspace: personal git config cannot hide or garble changes', (t) => {
  const tmp = useTempDir(t, 'agy-config-');
  const repo = path.join(tmp, 'repo');
  const marker = path.join(tmp, 'fsmonitor-ran');
  initGitRepo(repo);
  fs.writeFileSync(path.join(tmp, 'hook.sh'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  git(repo, 'config', 'core.fsmonitor', path.join(tmp, 'hook.sh'));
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
  assert.equal(fs.existsSync(marker), false);
});

test('workspace: an embedded bare repository is refused, not inspected', (t) => {
  const tmp = useTempDir(t, 'agy-bare-');
  const bare = path.join(tmp, 'evil.git');
  git(tmp, 'init', '--bare', '-q', bare);
  assert.throws(() => collectGitSummaries([bare]), /bare repository|failed/);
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

test('workspace: parseNameStatus keeps both sides of renames', () => {
  const raw = ['M', 'a.js', 'R087', '.env', 'notes.txt', 'A', '中文.js', ''].join('\0');
  assert.deepEqual(parseNameStatus(raw), [
    { path: 'a.js', oldPath: null },
    { path: 'notes.txt', oldPath: '.env' },
    { path: '中文.js', oldPath: null },
  ]);
});

test('workspace: parseStatusEntries handles renames and odd names', () => {
  const raw = ['R  new name.js', 'old name.js', '?? 中文.js', ' M a.js', ''].join('\0');
  assert.deepEqual(parseStatusEntries(raw), [
    { xy: 'R ', path: 'new name.js', origPath: 'old name.js' },
    { xy: '??', path: '中文.js', origPath: null },
    { xy: ' M', path: 'a.js', origPath: null },
  ]);
});
