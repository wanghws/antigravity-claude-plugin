import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CLI_PATH = path.resolve(TESTS_DIR, '..', 'scripts', 'agy-review.mjs');
const FAKE_AGY_PATH = path.join(TESTS_DIR, 'fixtures', 'fake-agy.mjs');

export function fakeAgyPath() {
  fs.chmodSync(FAKE_AGY_PATH, 0o755);
  return FAKE_AGY_PATH;
}

export function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function useTempDir(t, prefix) {
  const dir = makeTempDir(prefix);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function git(dir, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(dir, 'index.js'), 'export const value = 1;\n', 'utf8');
  git(dir, 'add', 'index.js');
  git(dir, 'commit', '-m', 'init');
}

export function writeFile(dir, relPath, content) {
  const absPath = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
  return absPath;
}
