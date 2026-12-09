import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkApks, checkAssets, MAX_APK_BYTES, MAX_H5_FILES } from '../scripts/check-build-budget.mjs';

test('H5 and every APK output must fit their independent budgets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pickcode-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let i = 0; i < MAX_H5_FILES; i++) writeFileSync(join(dir, i + '.js'), '');
  checkAssets(dir);
  writeFileSync(join(dir, 'stale.js'), '');
  assert.throws(() => checkAssets(dir), /121 files/);
  const names = ['app.apk', 'second.apk'];
  writeFileSync(join(dir, 'output-metadata.json'), JSON.stringify({ elements: names.map(outputFile => ({ outputFile })) }));
  for (const name of names) {
    closeSync(openSync(join(dir, name), 'w'));
    truncateSync(join(dir, name), MAX_APK_BYTES);
  }
  checkApks(dir);
  truncateSync(join(dir, names[1]), MAX_APK_BYTES + 1);
  assert.throws(() => checkApks(dir), /second.apk.*limit/);
});
