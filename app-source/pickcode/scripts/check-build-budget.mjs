import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_H5_FILES = 120;
export const MAX_APK_BYTES = 60 * 1024 * 1024;

export function checkAssets(directory) {
  const entries = readdirSync(directory, { recursive: true, withFileTypes: true });
  assert.ok(entries.every(entry => !entry.isSymbolicLink()), 'Bundled assets must not use symlinks');
  const count = entries.filter(entry => entry.isFile()).length;
  assert.ok(count > 0 && count <= MAX_H5_FILES, `H5 contains ${count} files, limit ${MAX_H5_FILES}`);
}

export function checkApks(directory) {
  const { elements } = JSON.parse(readFileSync(join(directory, 'output-metadata.json'), 'utf8'));
  assert.ok(Array.isArray(elements) && elements.length, 'No packaged APK outputs');
  for (const { outputFile } of elements) {
    assert.ok(outputFile === basename(outputFile) && outputFile.endsWith('.apk'), 'Invalid APK output name');
    const file = statSync(join(directory, outputFile));
    assert.ok(file.isFile() && file.size > 0 && file.size <= MAX_APK_BYTES,
      `${outputFile} is ${file.size} bytes, APK limit ${MAX_APK_BYTES}`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , kind, directory] = process.argv;
  assert.ok(kind === 'assets' || kind === 'apk', 'Expected assets or apk');
  (kind === 'assets' ? checkAssets : checkApks)(directory);
}
