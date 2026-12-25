import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMMANDS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'commands');

for (const name of ['review.md', 'setup.md']) {
  test(`commands: ${name} is user-only and never puts $ARGUMENTS on the shell command line`, () => {
    const text = fs.readFileSync(path.join(COMMANDS_DIR, name), 'utf8');
    const frontmatter = text.match(/^---\n([\s\S]*?)\n---\n/)[1];
    assert.match(frontmatter, /^disable-model-invocation: true$/m);
    assert.match(text, /--args-stdin <<'AGY_ARGS'\n\s*\$ARGUMENTS\n\s*AGY_ARGS\n/);
    const argumentLines = text.split('\n').filter((line) => line.includes('$ARGUMENTS'));
    assert.deepEqual(argumentLines.map((line) => line.trim()), ['$ARGUMENTS']);
  });
}
