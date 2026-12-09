import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { updateDocs } from '../scripts/release-docs.mjs';

test('documented supported versions match the build metadata and changelog', () => {
  updateDocs(fileURLToPath(new URL('../', import.meta.url)));
});

test('a stale README table fails until regenerated, and inconsistent Android metadata still fails', async t => {
  const service = fileURLToPath(new URL('../', import.meta.url));
  const root = await mkdtemp(join(tmpdir(), 'pickcode-release-docs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'app-source/pickcode');
  const { existsSync } = await import('node:fs');
  const originalApp = existsSync(join(service, 'app-source')) ? join(service, 'app-source/pickcode') : dirname(service);
  async function copyFiles(from, to, files) {
    for (const name of files) {
      await mkdir(dirname(join(to, name)), { recursive: true });
      await cp(join(from, name), join(to, name));
    }
  }
  await copyFiles(service, root, ['README.md', 'CHANGELOG.md', 'package.json', 'package-lock.json', 'Dockerfile']);
  await copyFiles(originalApp, app, ['manifest.json', 'android/app/build.gradle', 'package.json', 'package-lock.json']);
  await copyFiles(existsSync(join(service, 'cookie-extension')) ? service : originalApp, root, ['cookie-extension/manifest.json']);
  const readme = join(root, 'README.md');
  const original = await readFile(readme, 'utf8');
  await writeFile(readme, original.replace('| 后台 |', '| 历史 |'));
  assert.throws(() => updateDocs(root), /table is stale/);
  updateDocs(root, true);
  updateDocs(root);
  const manifest = join(app, 'manifest.json');
  const metadata = JSON.parse(await readFile(manifest, 'utf8'));
  await writeFile(manifest, JSON.stringify({ ...metadata, versionName: metadata.versionName + '-old' }));
  assert.throws(() => updateDocs(root), /App version/);
});
