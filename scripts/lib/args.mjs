import fs from 'node:fs';

export const COMMANDS = new Set(['review', 'setup']);

const COMMAND_FLAGS = {
  review: new Set([
    '--help',
    '-h',
    '--cwd',
    '--add-dir',
    '--base',
    '--model',
    '--effort',
    '--timeout',
    '--format',
    '--once',
    '--inherit-agy',
    '--reset-prefs',
    '--no-claude-settings',
    '--args-stdin',
  ]),
  setup: new Set([
    '--help',
    '-h',
    '--model',
    '--effort',
    '--inherit-agy',
    '--reset-prefs',
    '--list-models',
    '--format',
    '--args-stdin',
  ]),
};

const DURATION_UNITS_MS = {
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3,
  ms: 1,
  s: 1000,
  m: 60000,
  h: 3600000,
};
const DURATION_PATTERN = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/;
const DURATION_PART_PATTERN = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)/g;

export function parseDurationMs(value) {
  const text = String(value ?? '').trim();
  if (!DURATION_PATTERN.test(text)) {
    return null;
  }
  let total = 0;
  for (const [, amount, unit] of text.matchAll(DURATION_PART_PATTERN)) {
    total += Number(amount) * DURATION_UNITS_MS[unit];
  }
  return total;
}

function findClosingQuote(text, start) {
  const quote = text[start];
  let index = text.indexOf(quote, start + 1);
  while (index !== -1) {
    if (index + 1 >= text.length || /\s/.test(text[index + 1])) {
      return index;
    }
    index = text.indexOf(quote, index + 1);
  }
  return -1;
}

export function tokenizeArgs(text) {
  const source = String(text ?? '');
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /\s/.test(source[i])) {
      i += 1;
    }
    if (i >= source.length) {
      break;
    }
    if (source[i] === '"' || source[i] === "'") {
      const close = findClosingQuote(source, i);
      if (close !== -1) {
        tokens.push(source.slice(i + 1, close));
        i = close + 1;
        continue;
      }
    }
    let j = i;
    while (j < source.length && !/\s/.test(source[j])) {
      j += 1;
    }
    tokens.push(source.slice(i, j));
    i = j;
  }
  return tokens;
}

function expandStdinArgs(rest, readStdin) {
  const separator = rest.indexOf('--');
  const head = separator === -1 ? rest : rest.slice(0, separator);
  if (!head.includes('--args-stdin')) {
    return rest;
  }
  const tail = separator === -1 ? [] : rest.slice(separator);
  return [...head.filter((token) => token !== '--args-stdin'), ...tail, ...tokenizeArgs(readStdin())];
}

export function parseArgs(argv, { readStdin = () => fs.readFileSync(0, 'utf8') } = {}) {
  const command = argv[0];
  if (!COMMANDS.has(command)) {
    throw new Error(`Unknown command "${command}". Expected "review" or "setup".`);
  }
  const allowed = COMMAND_FLAGS[command];
  const rest = expandStdinArgs(argv.slice(1), readStdin);
  const options = {
    cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
    addDirs: [],
    base: null,
    model: null,
    effort: null,
    once: false,
    inheritAgy: false,
    timeout: '300s',
    timeoutMs: 300000,
    includeClaudeSettings: true,
    format: 'markdown',
    listModels: false,
    help: false,
  };
  const positionals = [];

  function readValue(index, inlineValue, flag) {
    if (inlineValue !== undefined) {
      if (!inlineValue.trim()) {
        throw new Error(`Missing value for flag ${flag}.`);
      }
      return { value: inlineValue, nextIndex: index };
    }
    const next = rest[index + 1];
    if (next === undefined || next.startsWith('-') || !next.trim()) {
      throw new Error(`Missing value for flag ${flag}.`);
    }
    return { value: next, nextIndex: index + 1 };
  }

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (!token.startsWith('-')) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx === -1 ? token : token.slice(0, eqIdx);
    const inlineValue = eqIdx === -1 ? undefined : token.slice(eqIdx + 1);

    if (!allowed.has(flag)) {
      throw new Error(
        `Unknown option for ${command}: ${flag}. Put free-text focus after "--" if it starts with "-".`,
      );
    }

    if (flag === '--help' || flag === '-h') {
      options.help = true;
    } else if (flag === '--cwd') {
      const { value, nextIndex } = readValue(i, inlineValue, flag);
      options.cwd = value;
      i = nextIndex;
    } else if (flag === '--add-dir') {
      const { value, nextIndex } = readValue(i, inlineValue, flag);
      options.addDirs.push(value);
      i = nextIndex;
    } else if (flag === '--base') {
      const { value, nextIndex } = readValue(i, inlineValue, flag);
      options.base = value;
      i = nextIndex;
    } else if (flag === '--model') {
      const { value, nextIndex } = readValue(i, inlineValue, flag);
      options.model = value;
      i = nextIndex;
    } else if (flag === '--effort') {
      const { value, nextIndex } = readValue(i, inlineValue, flag);
      options.effort = value;
      i = nextIndex;
    } else if (flag === '--timeout') {
      const { value, nextIndex } = readValue(i, inlineValue, flag);
      const timeoutMs = parseDurationMs(value);
      if (timeoutMs === null || timeoutMs <= 0) {
        throw new Error(`Invalid --timeout value "${value}". Use a positive duration such as 300s or 5m.`);
      }
      options.timeout = value.trim();
      options.timeoutMs = timeoutMs;
      i = nextIndex;
    } else if (flag === '--format') {
      const { value, nextIndex } = readValue(i, inlineValue, flag);
      if (value !== 'markdown' && value !== 'json') {
        throw new Error(`Invalid --format value "${value}". Expected "markdown" or "json".`);
      }
      options.format = value;
      i = nextIndex;
    } else if (flag === '--once') {
      options.once = true;
    } else if (flag === '--inherit-agy' || flag === '--reset-prefs') {
      options.inheritAgy = true;
    } else if (flag === '--no-claude-settings') {
      options.includeClaudeSettings = false;
    } else if (flag === '--list-models') {
      options.listModels = true;
    }
  }

  if (command === 'setup' && positionals.length > 0) {
    throw new Error(`setup does not take positional arguments: ${positionals.join(' ')}`);
  }

  return { command, options, positionals };
}
