import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const VALID_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

export function getDefaultPrefsPath() {
  return (
    process.env.AGY_CLAUDE_PLUGIN_PREFS ||
    path.join(os.homedir(), '.config', 'agy-claude-plugin', 'prefs.json')
  );
}

export function getDefaultAgySettingsPath() {
  return path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json');
}

function readJsonFileSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function readAgyInheritedSettings(settingsPath = getDefaultAgySettingsPath()) {
  const data = readJsonFileSafe(settingsPath);
  if (!data) {
    return { model: null, effort: null };
  }
  return {
    model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null,
    effort: typeof data.effort === 'string' && data.effort.trim() ? data.effort.trim() : null,
  };
}

export function loadPrefs(prefsPath = getDefaultPrefsPath()) {
  const data = readJsonFileSafe(prefsPath);
  if (!data) {
    return { model: null, effort: null, updatedAt: null };
  }
  return {
    model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null,
    effort:
      typeof data.effort === 'string' && VALID_EFFORTS.has(data.effort.trim())
        ? data.effort.trim()
        : null,
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
  };
}

export function savePrefs(prefs, prefsPath = getDefaultPrefsPath()) {
  const dir = path.dirname(prefsPath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    model: typeof prefs.model === 'string' && prefs.model.trim() ? prefs.model.trim() : null,
    effort: typeof prefs.effort === 'string' && prefs.effort.trim() ? prefs.effort.trim() : null,
    updatedAt: prefs.updatedAt || new Date().toISOString(),
  };
  fs.writeFileSync(prefsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

export function clearPrefs(prefsPath = getDefaultPrefsPath()) {
  fs.rmSync(prefsPath, { force: true });
}

export function applyPrefsChange(change, prefsPath = getDefaultPrefsPath()) {
  if (!change) {
    return;
  }
  if (change.type === 'clear') {
    clearPrefs(prefsPath);
  } else if (change.type === 'save') {
    savePrefs(change.prefs, prefsPath);
  }
}

export function resolveModelAndEffort({
  cliModel = null,
  cliEffort = null,
  once = false,
  inheritAgy = false,
  prefsPath = getDefaultPrefsPath(),
  agySettingsPath = getDefaultAgySettingsPath(),
} = {}) {
  const normalizedModel =
    typeof cliModel === 'string' && cliModel.trim() ? cliModel.trim() : null;
  const normalizedEffort =
    typeof cliEffort === 'string' && cliEffort.trim() ? cliEffort.trim().toLowerCase() : null;

  if (normalizedEffort && !VALID_EFFORTS.has(normalizedEffort)) {
    throw new Error(
      `Invalid --effort value "${cliEffort}". Expected one of: ${Array.from(VALID_EFFORTS).join(', ')}.`,
    );
  }

  const agyInherited = readAgyInheritedSettings(agySettingsPath);

  if (inheritAgy) {
    return {
      model: null,
      effort: null,
      source: 'agy-default',
      agyInherited,
      change: once ? null : { type: 'clear' },
    };
  }

  if (normalizedModel !== null || normalizedEffort !== null) {
    const existing = loadPrefs(prefsPath);
    const model = normalizedModel !== null ? normalizedModel : existing.model;
    const effort =
      normalizedEffort !== null
        ? normalizedEffort
        : normalizedModel !== null
          ? null
          : existing.effort;

    return {
      model,
      effort,
      source: once ? 'cli-once' : 'cli-saved',
      agyInherited,
      change: once ? null : { type: 'save', prefs: { model, effort } },
    };
  }

  const existing = loadPrefs(prefsPath);
  if (existing.model !== null || existing.effort !== null) {
    return {
      model: existing.model,
      effort: existing.effort,
      source: 'remembered',
      agyInherited,
      change: null,
    };
  }

  return { model: null, effort: null, source: 'agy-default', agyInherited, change: null };
}
