import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const GIT_TIMEOUT_MS = 60000;
const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const MAX_DISPLAY_LINES = 80;
const UNTRACKED_READ_LIMIT = 256 * 1024;
const MAX_UNTRACKED_READS = 200;
const SECRET_SCAN_MAX_ENTRIES = 300000;
const MIN_EMBED_CHARS = 800;
export const DEFAULT_CONTENT_BUDGET = 160000;

const GIT_SAFETY_CONFIG = ['-c', 'core.quotepath=off', '-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit'];
const DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--submodule=short',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];
const PATCH_HEADER = /^diff --(?:git|cc|combined) /;

const SECRET_BASENAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.dockercfg',
  'credentials',
]);
const SECRET_PATTERNS = [
  /^\.env(?:\..+)?$/,
  /\.env$/,
  /\.(?:pem|key|p8|p12|pfx|jks|keystore|kdbx|ppk|tfvars)$/,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-].*)?$/,
  /^(?:credentials|secrets?)\.(?:json|ya?ml|toml|ini)$/,
  /^client_secret.*\.json$/,
  /^service[-_]?account.*\.json$/,
];
const SECRET_EXEMPT_PATTERNS = [/^\.env\.(?:example|sample|template|dist|defaults)$/, /\.pub$/];

export function isLikelySecretPath(relPath) {
  const base = path.basename(String(relPath)).toLowerCase();
  if (SECRET_EXEMPT_PATTERNS.some((pattern) => pattern.test(base))) {
    return false;
  }
  return SECRET_BASENAMES.has(base) || SECRET_PATTERNS.some((pattern) => pattern.test(base));
}

function expandHome(candidate, homeDir) {
  if (candidate === '~') {
    return homeDir;
  }
  if (candidate.startsWith('~/')) {
    return path.join(homeDir, candidate.slice(2));
  }
  return candidate;
}

function readAdditionalDirsFromFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const dirs = parsed?.permissions?.additionalDirectories;
    if (!Array.isArray(dirs)) {
      return [];
    }
    return dirs.filter((entry) => typeof entry === 'string' && entry.trim().length > 0);
  } catch {
    return [];
  }
}

export function readClaudeAdditionalDirs(homeDir = os.homedir()) {
  return readAdditionalDirsFromFile(path.join(homeDir, '.claude', 'settings.json'));
}

export function resolveWorkspace({
  cwd = process.cwd(),
  addDirs = [],
  homeDir = os.homedir(),
  includeClaudeSettings = true,
} = {}) {
  let primaryCwd;
  try {
    const resolved = path.resolve(expandHome(cwd, homeDir));
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`Primary workspace path is not a directory: ${resolved}`);
    }
    primaryCwd = fs.realpathSync(resolved);
  } catch (error) {
    if (error.message && error.message.startsWith('Primary workspace path')) {
      throw error;
    }
    throw new Error(`Primary workspace directory does not exist or is inaccessible: ${cwd}`);
  }

  const settingsDirs = includeClaudeSettings ? readClaudeAdditionalDirs(homeDir) : [];
  const rawCandidates = [...addDirs, ...settingsDirs];
  const seen = new Set([primaryCwd]);
  const addedDirs = [];
  const warnings = [];

  for (const candidate of rawCandidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) {
      continue;
    }
    const expanded = expandHome(candidate, homeDir);
    const resolved = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(primaryCwd, expanded);

    let canonical;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        warnings.push(`Ignored non-directory --add-dir path: ${candidate}`);
        continue;
      }
      canonical = fs.realpathSync(resolved);
    } catch {
      warnings.push(`Ignored missing or inaccessible --add-dir path: ${candidate}`);
      continue;
    }

    if (seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    addedDirs.push(canonical);
  }

  return {
    primaryCwd,
    addedDirs,
    allDirs: [primaryCwd, ...addedDirs],
    warnings,
  };
}

export function isPathInside(child, parent) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function tryRealpath(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

function readCommonDir(gitDir) {
  try {
    return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
  } catch {
    return null;
  }
}

function readGitDirPointer(gitFile) {
  try {
    const match = fs.readFileSync(gitFile, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
    return match ? path.resolve(path.dirname(gitFile), match[1]) : null;
  } catch {
    return null;
  }
}

function collectGitConfigPaths(gitEntry, addPath) {
  let gitDir = gitEntry;
  try {
    if (!fs.statSync(gitEntry).isDirectory()) {
      gitDir = readGitDirPointer(gitEntry);
    }
  } catch {
    return;
  }
  if (!gitDir) {
    return;
  }
  const dirs = [gitDir, readCommonDir(gitDir)].filter(Boolean);
  const modulesStack = [];
  for (const dir of dirs) {
    for (const name of ['config', 'config.worktree']) {
      if (fs.existsSync(path.join(dir, name))) {
        addPath(path.join(dir, name));
      }
    }
    modulesStack.push(path.join(dir, 'modules'));
  }
  while (modulesStack.length > 0) {
    const dir = modulesStack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== 'objects') {
        modulesStack.push(fullPath);
      } else if (entry.isFile() && (entry.name === 'config' || entry.name === 'config.worktree')) {
        addPath(fullPath);
      }
    }
  }
}

export function scanSecretFiles(dirs, { maxEntries = SECRET_SCAN_MAX_ENTRIES } = {}) {
  const unique = Array.from(new Set(dirs));
  const roots = unique.filter((dir) => !unique.some((other) => other !== dir && isPathInside(dir, other)));
  const found = new Set();
  const incomplete = [];
  const addPath = (filePath) => {
    found.add(filePath);
    const realPath = tryRealpath(filePath);
    if (realPath) {
      found.add(realPath);
    }
  };

  for (const root of roots) {
    let visited = 0;
    const stack = [{ dir: root, followed: [] }];
    const aliasStack = [];
    while ((stack.length > 0 || aliasStack.length > 0) && visited <= maxEntries) {
      const { dir, followed } = stack.length > 0 ? stack.pop() : aliasStack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        visited += 1;
        if (visited > maxEntries) {
          break;
        }
        const fullPath = path.join(dir, entry.name);
        if (entry.name === '.git') {
          collectGitConfigPaths(fullPath, addPath);
        } else if (entry.isSymbolicLink()) {
          let realPath;
          let stat;
          try {
            realPath = fs.realpathSync(fullPath);
            stat = fs.statSync(realPath);
          } catch {
            continue;
          }
          if (stat.isDirectory()) {
            if (!followed.includes(realPath)) {
              aliasStack.push({ dir: fullPath, followed: [...followed, realPath] });
            }
          } else if (isLikelySecretPath(entry.name) || isLikelySecretPath(realPath)) {
            found.add(fullPath);
            found.add(realPath);
          }
        } else if (entry.isDirectory()) {
          stack.push({ dir: fullPath, followed });
        } else if (isLikelySecretPath(entry.name)) {
          addPath(fullPath);
        }
      }
    }
    if (stack.length > 0 || aliasStack.length > 0 || visited > maxEntries) {
      incomplete.push(root);
    }
  }
  return { paths: Array.from(found), incomplete };
}

function execGit(dir, args) {
  return execFileSync('git', [...GIT_SAFETY_CONFIG, '-C', dir, ...args], {
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
}

function toGitError(dir, args, error) {
  const command = `git ${args.join(' ')}`;
  if (error.code === 'ENOENT') {
    return new Error('git is not installed or not on PATH.');
  }
  if (error.code === 'ENOBUFS') {
    return new Error(`${command} in ${dir} produced more than ${GIT_MAX_BUFFER} bytes of output.`);
  }
  if (error.code === 'ETIMEDOUT') {
    return new Error(`${command} in ${dir} timed out after ${GIT_TIMEOUT_MS / 1000}s.`);
  }
  const stderr = String(error.stderr ?? '').trim();
  return new Error(`${command} failed in ${dir}${stderr ? `: ${stderr}` : '.'}`);
}

function runGit(dir, args) {
  try {
    return execGit(dir, args);
  } catch (error) {
    throw toGitError(dir, args, error);
  }
}

function findRepoRoot(dir) {
  const args = ['rev-parse', '--show-toplevel'];
  let raw;
  try {
    raw = execGit(dir, args).trim();
  } catch (error) {
    if (error.code !== 'ENOENT' && /not a git repository/i.test(String(error.stderr ?? ''))) {
      return null;
    }
    throw toGitError(dir, args, error);
  }
  try {
    return fs.realpathSync(raw);
  } catch {
    return path.resolve(raw);
  }
}

function readBranch(topLevel) {
  try {
    return execGit(topLevel, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim();
  } catch {
    try {
      return `detached at ${execGit(topLevel, ['rev-parse', '--short', 'HEAD']).trim()}`;
    } catch {
      return '(no commits yet)';
    }
  }
}

function verifyBase(topLevel, base) {
  try {
    execGit(topLevel, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw toGitError(topLevel, ['rev-parse'], error);
    }
    throw new Error(`Base ref "${base}" does not resolve to a commit in ${topLevel}.`);
  }
}

function truncateLines(text, maxLines = MAX_DISPLAY_LINES) {
  if (!text) {
    return '';
  }
  const lines = text.split('\n');
  if (lines.length <= maxLines) {
    return text;
  }
  const omitted = lines.length - maxLines;
  return `${lines.slice(0, maxLines).join('\n')}\n... (${omitted} more lines omitted)`;
}

function splitNul(raw) {
  return raw.split('\0').filter((entry) => entry.length > 0);
}

export function parseStatusEntries(raw) {
  const fields = raw.split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (field.length < 4) {
      continue;
    }
    const xy = field.slice(0, 2);
    const filePath = field.slice(3);
    let origPath = null;
    if (/[RC]/.test(xy)) {
      origPath = fields[i + 1] ?? null;
      i += 1;
    }
    entries.push({ xy, path: filePath, origPath });
  }
  return entries;
}

function formatStatus(entries) {
  return entries
    .map((entry) => `${entry.xy} ${entry.origPath ? `${entry.origPath} -> ` : ''}${entry.path}`)
    .join('\n');
}

export function parseNameStatus(raw) {
  const fields = raw.split('\0');
  const entries = [];
  let i = 0;
  while (i < fields.length) {
    const status = fields[i];
    if (!status) {
      i += 1;
    } else if (/^[RC]/.test(status)) {
      entries.push({ path: fields[i + 2], oldPath: fields[i + 1] });
      i += 3;
    } else {
      entries.push({ path: fields[i + 1], oldPath: null });
      i += 2;
    }
  }
  return entries.filter((entry) => entry.path);
}

function collectPatchFiles(topLevel, rangeArgs) {
  const entries = parseNameStatus(
    runGit(topLevel, ['diff', '--name-status', '-z', ...DIFF_FLAGS, ...rangeArgs]),
  );
  if (entries.length === 0) {
    return [];
  }
  const patch = runGit(topLevel, ['diff', ...DIFF_FLAGS, ...rangeArgs]).replace(/\n$/, '');
  const chunks = patch.split(/\n(?=diff --(?:git|cc|combined) )/);
  if (chunks.length === entries.length && chunks.every((chunk) => PATCH_HEADER.test(chunk))) {
    return entries.map((entry, index) => ({ ...entry, text: chunks[index] }));
  }
  return entries.map((entry) => {
    const pathspecs = [entry.oldPath, entry.path].filter(Boolean).map((name) => `:(literal)${name}`);
    return {
      ...entry,
      text: runGit(topLevel, ['diff', ...DIFF_FLAGS, ...rangeArgs, '--', ...pathspecs]).replace(/\n$/, ''),
    };
  });
}

function readUntrackedFile(topLevel, relPath) {
  const absPath = path.join(topLevel, relPath);
  let stat;
  try {
    stat = fs.lstatSync(absPath);
  } catch {
    return { skip: 'unreadable' };
  }
  if (stat.isSymbolicLink()) {
    return { skip: 'symlink' };
  }
  if (!stat.isFile()) {
    return { skip: 'not a regular file' };
  }
  const length = Math.min(stat.size, UNTRACKED_READ_LIMIT);
  const buffer = Buffer.alloc(length);
  let fd;
  try {
    fd = fs.openSync(absPath, 'r');
    fs.readSync(fd, buffer, 0, length, 0);
  } catch {
    return { skip: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  if (buffer.includes(0)) {
    return { skip: 'binary' };
  }
  return { text: buffer.toString('utf8'), clipped: stat.size > length };
}

export function allocateBudget(sizes, budget, minChars = MIN_EMBED_CHARS) {
  const order = sizes.map((size, index) => ({ size, index })).sort((a, b) => a.size - b.size);
  const allotments = new Array(sizes.length).fill(0);
  let remaining = budget;
  let left = order.length;
  for (const { size, index } of order) {
    const share = Math.floor(remaining / left);
    left -= 1;
    if (size <= share) {
      allotments[index] = size;
      remaining -= size;
    } else if (share >= minChars) {
      allotments[index] = share;
      remaining -= share;
    }
  }
  return allotments;
}

function truncateText(text, limit) {
  if (text.length <= limit) {
    return text;
  }
  const cut = text.lastIndexOf('\n', limit);
  const end = cut > limit / 2 ? cut : limit;
  return `${text.slice(0, end)}\n... (truncated: ${end} of ${text.length} chars shown)`;
}

function inspectRepo(topLevel, base) {
  if (base) {
    verifyBase(topLevel, base);
  }
  const statusEntries = parseStatusEntries(
    runGit(topLevel, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  );
  const sectionSpecs = [];
  if (base) {
    sectionSpecs.push({ label: `${base}...HEAD`, rangeArgs: [`${base}...HEAD`] });
  }
  sectionSpecs.push({ label: 'staged', rangeArgs: ['--cached'] });
  sectionSpecs.push({ label: 'unstaged', rangeArgs: [] });

  const sections = sectionSpecs.map((spec) => ({
    label: spec.label,
    stat: truncateLines(runGit(topLevel, ['diff', '--stat=200', ...DIFF_FLAGS, ...spec.rangeArgs]).trimEnd()),
    files: collectPatchFiles(topLevel, spec.rangeArgs),
  }));

  return {
    root: topLevel,
    branch: readBranch(topLevel),
    base: base || null,
    statusEntries,
    sections,
  };
}

function collectSecretTaintedPaths(repo) {
  const pairs = [
    ...repo.sections.flatMap((section) => section.files.map((file) => [file.path, file.oldPath])),
    ...repo.statusEntries.map((entry) => [entry.path, entry.origPath]),
  ];
  const tainted = new Set();
  for (const [current, previous] of pairs) {
    if (isLikelySecretPath(current)) {
      tainted.add(current);
    }
    if (previous && isLikelySecretPath(previous)) {
      tainted.add(previous);
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [current, previous] of pairs) {
      if (previous && tainted.has(previous) && !tainted.has(current)) {
        tainted.add(current);
        changed = true;
      }
    }
  }
  return tainted;
}

function listRepoSecretFiles(topLevel) {
  return splitNul(runGit(topLevel, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']))
    .filter((relPath) => isLikelySecretPath(relPath))
    .map((relPath) => path.join(topLevel, relPath));
}

function readDeletedSecretLines(repo, tainted) {
  const secrets = [];
  for (const entry of repo.statusEntries) {
    if (!entry.xy.includes('D') || !tainted.has(entry.path)) {
      continue;
    }
    const spec = entry.xy[0] === 'D' ? `HEAD:${entry.path}` : `:${entry.path}`;
    let content;
    try {
      content = execGit(repo.root, ['cat-file', 'blob', spec]);
    } catch {
      continue;
    }
    const lines = content
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      secrets.push(lines);
    }
  }
  return secrets;
}

function containsDeletedSecret(text, deletedSecrets) {
  return deletedSecrets.some((lines) => lines.every((line) => text.includes(line)));
}

export function collectGitSummaries(
  allDirs,
  { base = null, contentBudget = DEFAULT_CONTENT_BUDGET } = {},
) {
  const repoMap = new Map();
  const nonGitDirs = [];

  for (const dir of allDirs) {
    const topLevel = findRepoRoot(dir);
    if (!topLevel) {
      nonGitDirs.push(dir);
      continue;
    }
    if (repoMap.has(topLevel)) {
      repoMap.get(topLevel).workspaceDirs.push(dir);
      continue;
    }
    repoMap.set(topLevel, { ...inspectRepo(topLevel, base), workspaceDirs: [dir] });
  }

  const candidates = [];
  const skipped = [];
  const secretPaths = [];
  let untrackedReads = 0;
  for (const repo of repoMap.values()) {
    const tainted = collectSecretTaintedPaths(repo);
    const deletedSecrets = readDeletedSecretLines(repo, tainted);
    secretPaths.push(...listRepoSecretFiles(repo.root));
    for (const relPath of tainted) {
      secretPaths.push(path.join(repo.root, relPath));
    }
    for (const section of repo.sections) {
      for (const file of section.files) {
        if (
          tainted.has(file.path) ||
          (file.oldPath && tainted.has(file.oldPath)) ||
          containsDeletedSecret(file.text, deletedSecrets)
        ) {
          secretPaths.push(path.join(repo.root, file.path));
          skipped.push({
            repo: repo.root,
            path: file.oldPath ? `${file.oldPath} -> ${file.path}` : file.path,
            section: section.label,
            reason: 'likely secret',
          });
        } else {
          candidates.push({ repo: repo.root, section: section.label, path: file.path, text: file.text, clipped: false });
        }
      }
    }
    for (const entry of repo.statusEntries) {
      if (entry.xy !== '??') {
        continue;
      }
      if (tainted.has(entry.path)) {
        skipped.push({ repo: repo.root, path: entry.path, section: 'untracked', reason: 'likely secret' });
        continue;
      }
      if (untrackedReads >= MAX_UNTRACKED_READS) {
        skipped.push({ repo: repo.root, path: entry.path, section: 'untracked', reason: 'size limit' });
        continue;
      }
      untrackedReads += 1;
      const read = readUntrackedFile(repo.root, entry.path);
      if (read.skip) {
        skipped.push({ repo: repo.root, path: entry.path, section: 'untracked', reason: read.skip });
        continue;
      }
      if (containsDeletedSecret(read.text, deletedSecrets)) {
        skipped.push({ repo: repo.root, path: entry.path, section: 'untracked', reason: 'likely secret' });
        secretPaths.push(path.join(repo.root, entry.path));
        continue;
      }
      candidates.push({ repo: repo.root, section: 'untracked', path: entry.path, text: read.text, clipped: read.clipped });
    }
  }

  const allotments = allocateBudget(
    candidates.map((item) => item.text.length),
    contentBudget,
  );
  const embedded = new Map();
  const truncated = [];
  candidates.forEach((item, index) => {
    const limit = allotments[index];
    if (limit === 0) {
      skipped.push({ repo: item.repo, path: item.path, section: item.section, reason: 'size limit' });
      return;
    }
    const text = truncateText(item.text, limit);
    const isTruncated = item.clipped || text !== item.text;
    if (isTruncated) {
      truncated.push({ repo: item.repo, path: item.path, section: item.section });
    }
    const key = item.repo;
    if (!embedded.has(key)) {
      embedded.set(key, []);
    }
    embedded.get(key).push({ section: item.section, path: item.path, text, truncated: isTruncated });
  });

  const repos = Array.from(repoMap.values()).map((repo) => {
    const items = embedded.get(repo.root) || [];
    return {
      root: repo.root,
      workspaceDirs: repo.workspaceDirs,
      branch: repo.branch,
      base: repo.base,
      status: truncateLines(formatStatus(repo.statusEntries)),
      hasChanges:
        repo.statusEntries.length > 0 || repo.sections.some((section) => section.files.length > 0),
      sections: repo.sections.map((section) => ({
        label: section.label,
        stat: section.stat,
        files: items.filter((item) => item.section === section.label),
      })),
      untracked: items.filter((item) => item.section === 'untracked'),
      skipped: skipped.filter((item) => item.repo === repo.root),
    };
  });

  return { repos, nonGitDirs, truncated, skipped, secretPaths: Array.from(new Set(secretPaths)) };
}
