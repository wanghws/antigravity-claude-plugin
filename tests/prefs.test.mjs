import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyPrefsChange, loadPrefs, resolveModelAndEffort } from '../scripts/lib/prefs.mjs';
import { useTempDir } from './helpers.mjs';

function paths(t) {
  const tmp = useTempDir(t, 'agy-prefs-');
  return { prefsPath: path.join(tmp, 'prefs.json'), agySettingsPath: path.join(tmp, 'settings.json') };
}

test('prefs: inherits agy defaults when no prefs or CLI flags exist', (t) => {
  const { prefsPath, agySettingsPath } = paths(t);
  fs.writeFileSync(
    agySettingsPath,
    JSON.stringify({ model: 'Orchestrator (Neon)', effort: 'high', token: 'secret-value' }),
    'utf8',
  );

  const result = resolveModelAndEffort({ prefsPath, agySettingsPath });
  assert.equal(result.model, null);
  assert.equal(result.effort, null);
  assert.equal(result.source, 'agy-default');
  assert.equal(result.change, null);
  assert.deepEqual(result.agyInherited, { model: 'Orchestrator (Neon)', effort: 'high' });
});

test('prefs: resolving CLI flags has no side effects until the change is applied', (t) => {
  const { prefsPath, agySettingsPath } = paths(t);

  const first = resolveModelAndEffort({ cliModel: 'gemini-a', cliEffort: 'HIGH', prefsPath, agySettingsPath });
  assert.equal(first.source, 'cli-saved');
  assert.equal(first.effort, 'high');
  assert.equal(fs.existsSync(prefsPath), false);
  assert.deepEqual(first.change, { type: 'save', prefs: { model: 'gemini-a', effort: 'high' } });

  applyPrefsChange(first.change, prefsPath);
  const remembered = resolveModelAndEffort({ prefsPath, agySettingsPath });
  assert.equal(remembered.source, 'remembered');
  assert.equal(remembered.model, 'gemini-a');
  assert.equal(remembered.effort, 'high');

  const effortOnly = resolveModelAndEffort({ cliEffort: 'low', prefsPath, agySettingsPath });
  assert.deepEqual(effortOnly.change.prefs, { model: 'gemini-a', effort: 'low' });

  const modelOnly = resolveModelAndEffort({ cliModel: 'gemini-b', prefsPath, agySettingsPath });
  assert.deepEqual(modelOnly.change.prefs, { model: 'gemini-b', effort: null });
});

test('prefs: --once yields no change and --inherit-agy clears prefs', (t) => {
  const { prefsPath, agySettingsPath } = paths(t);
  applyPrefsChange({ type: 'save', prefs: { model: 'gemini-a', effort: 'high' } }, prefsPath);

  const once = resolveModelAndEffort({ cliModel: 'gemini-b', once: true, prefsPath, agySettingsPath });
  assert.equal(once.source, 'cli-once');
  assert.equal(once.change, null);

  const inheritOnce = resolveModelAndEffort({ inheritAgy: true, once: true, prefsPath, agySettingsPath });
  assert.equal(inheritOnce.change, null);

  const inherit = resolveModelAndEffort({ inheritAgy: true, prefsPath, agySettingsPath });
  assert.equal(inherit.source, 'agy-default');
  assert.deepEqual(inherit.change, { type: 'clear' });
  applyPrefsChange(inherit.change, prefsPath);
  assert.deepEqual(loadPrefs(prefsPath), { model: null, effort: null, updatedAt: null });
  applyPrefsChange(inherit.change, prefsPath);
});

test('prefs: rejects invalid effort', (t) => {
  const { prefsPath, agySettingsPath } = paths(t);
  assert.throws(
    () => resolveModelAndEffort({ cliEffort: 'ultra', prefsPath, agySettingsPath }),
    /Invalid --effort value "ultra"/,
  );
});
