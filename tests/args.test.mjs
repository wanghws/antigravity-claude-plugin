import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, parseDurationMs, tokenizeArgs } from '../scripts/lib/args.mjs';

const noStdin = () => {
  throw new Error('stdin should not be read');
};

test('args: a flag missing its value is rejected instead of swallowing the next flag', () => {
  assert.throws(() => parseArgs(['review', '--model', '--once'], { readStdin: noStdin }), /Missing value for flag --model/);
  assert.throws(() => parseArgs(['review', '--model='], { readStdin: noStdin }), /Missing value for flag --model/);
  assert.throws(() => parseArgs(['review', '--base'], { readStdin: noStdin }), /Missing value for flag --base/);
});

test('args: timeout must be a positive duration', () => {
  assert.equal(parseArgs(['review', '--timeout', '5m'], { readStdin: noStdin }).options.timeoutMs, 300000);
  assert.equal(parseDurationMs('1m30s'), 90000);
  assert.throws(() => parseArgs(['review', '--timeout', '300'], { readStdin: noStdin }), /Invalid --timeout/);
  assert.throws(() => parseArgs(['review', '--timeout', '0s'], { readStdin: noStdin }), /Invalid --timeout/);
});

test('args: each command accepts only its own flags', () => {
  assert.throws(() => parseArgs(['setup', '--once'], { readStdin: noStdin }), /Unknown option for setup: --once/);
  assert.throws(() => parseArgs(['setup', '--base', 'main'], { readStdin: noStdin }), /Unknown option for setup: --base/);
  assert.throws(() => parseArgs(['setup', 'extra'], { readStdin: noStdin }), /does not take positional arguments/);
  assert.throws(() => parseArgs(['review', '--list-models'], { readStdin: noStdin }), /Unknown option for review/);
  assert.throws(() => parseArgs(['bogus'], { readStdin: noStdin }), /Unknown command "bogus"/);
});

test('args: tokenizeArgs keeps shell metacharacters and apostrophes literal', () => {
  assert.deepEqual(tokenizeArgs(`--model x check the user's auth "two words" a > b; $(rm -rf /)`), [
    '--model',
    'x',
    'check',
    'the',
    "user's",
    'auth',
    'two words',
    'a',
    '>',
    'b;',
    '$(rm',
    '-rf',
    '/)',
  ]);
  assert.deepEqual(tokenizeArgs("--add-dir '/tmp/with space' \"unclosed"), ['--add-dir', '/tmp/with space', '"unclosed']);
  assert.deepEqual(tokenizeArgs('  \n '), []);
});

test('args: --args-stdin appends stdin tokens after the command-line arguments', () => {
  const { options, positionals } = parseArgs(['review', '--cwd', '/repo', '--args-stdin'], {
    readStdin: () => "--base main --once check the user's auth > out.txt\n",
  });
  assert.equal(options.cwd, '/repo');
  assert.equal(options.base, 'main');
  assert.equal(options.once, true);
  assert.equal(positionals.join(' '), "check the user's auth > out.txt");

  const separated = parseArgs(['review', '--args-stdin'], { readStdin: () => '-- --force flag handling' });
  assert.deepEqual(separated.positionals, ['--force', 'flag', 'handling']);
});
