import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { checkCanonicalSource, checkReleaseTarget, compareFrozenAppSource, refreshFrozenAppSnapshot, syncShared } from '../scripts/sync-shared.mjs';

const root = resolve(import.meta.dirname, '..');
const sha256 = text => createHash('sha256').update(text).digest('hex');

function write(rootDirectory, path, text) {
  const destination = join(rootDirectory, path);
  mkdirSync(resolve(destination, '..'), { recursive: true });
  writeFileSync(destination, text);
}

function setSharedHash(rootDirectory, path, text) {
  const manifestPath = join(rootDirectory, 'shared-sources.manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const entry = manifest.files.find(item => item.target === path);
  assert.ok(entry, `missing shared manifest entry: ${path}`);
  entry.sha256 = sha256(text.replace(/\r\n?/g, '\n'));
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pickcode-shared-sync-'));
  const source = join(directory, 'canonical'), target = join(directory, 'release');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [path, text] of Object.entries({
    'server/src/logistics-rules.js': 'export const rules = ["canonical"];\r\n',
    'cookie-extension/background.mjs': 'export const extension = true;\r\n',
    'cookie-extension/manifest.json': '{"manifest_version":3}\r\n',
    'pages/index.vue': '<template>canonical newer source</template>\r\n',
    'package.json': '{"name":"canonical"}\r\n',
    'scripts/sync-shared.mjs': 'source-control-script\r\n',
    'tests/sync-shared.test.mjs': 'source-control-test\r\n',
    'docs/shared-sources.md': '# source docs\r\n',
    'server/scripts/release-docs.mjs': 'release-doc-script\r\n',
    'server/test/release-docs.test.mjs': 'release-doc-test\r\n',
    'not-public.txt': 'must never leave canonical root\r\n'
  })) write(source, path, text);
  const releasePage = '<template>frozen release baseline</template>\n';
  const releasePackage = '{"name":"frozen-release"}\n';
  write(target, 'app-source/pickcode/pages/index.vue', releasePage);
  write(target, 'app-source/pickcode/package.json', releasePackage);
  write(target, 'app-source/pickcode/SOURCE-MANIFEST.json', JSON.stringify({
    schemaVersion: 1, directories: ['pages'], explicitFiles: ['package.json'], omittedFiles: [],
    files: [
      { path: 'pages/index.vue', size: Buffer.byteLength(releasePage), sha256: sha256(releasePage) },
      { path: 'package.json', size: Buffer.byteLength(releasePackage), sha256: sha256(releasePackage) }
    ], generatedFiles: []
  }, null, 2));
  write(target, 'unrelated.txt', 'keep me\n');
  return { source, target };
}

test('default sync updates approved App files and rebuilds the frozen release snapshot', t => {
  const { source, target } = fixture(t);
  const manifest = syncShared({ sourceRoot: source, targetRoot: target });
  assert.equal(manifest.files.some(entry => entry.source === 'not-public.txt'), false);
  assert.equal(readFileSync(join(target, 'src/logistics-rules.js'), 'utf8'), 'export const rules = ["canonical"];\r\n');
  assert.equal(readFileSync(join(target, 'app-source/pickcode/pages/index.vue'), 'utf8'), '<template>canonical newer source</template>\r\n');
  assert.equal(existsSync(join(target, 'app-source/pickcode/not-public.txt')), false);
  assert.equal(readFileSync(join(target, 'unrelated.txt'), 'utf8'), 'keep me\n');
  checkCanonicalSource({ sourceRoot: source });
  checkReleaseTarget({ targetRoot: target });
  assert.deepEqual(compareFrozenAppSource({ sourceRoot: source, targetRoot: target }), []);
});

test('shared-only protects a pre-existing frozen App baseline during a one-time release branch setup', t => {
  const { source, target } = fixture(t);
  syncShared({ sourceRoot: source, targetRoot: target, sharedOnly: true });
  assert.equal(readFileSync(join(target, 'app-source/pickcode/pages/index.vue'), 'utf8'), '<template>frozen release baseline</template>\n');
  assert.deepEqual(compareFrozenAppSource({ sourceRoot: source, targetRoot: target }), [
    'app-source/pickcode/package.json', 'app-source/pickcode/pages/index.vue'
  ]);
  checkReleaseTarget({ targetRoot: target });
});

test('text hashes accept CRLF to LF checkout conversion while drift and extra files remain detectable', t => {
  const { source, target } = fixture(t);
  syncShared({ sourceRoot: source, targetRoot: target });
  write(target, 'src/logistics-rules.js', 'export const rules = ["canonical"];\n');
  write(target, 'cookie-extension/background.mjs', 'export const extension = true;\n');
  checkReleaseTarget({ targetRoot: target });
  write(source, 'cookie-extension/background.mjs', 'export const extension = false;\n');
  assert.throws(() => checkCanonicalSource({ sourceRoot: source }), /differs from shared-sources\.manifest/);
  syncShared({ sourceRoot: source, targetRoot: target });
  write(target, 'cookie-extension/extra.js', 'not declared\n');
  assert.throws(() => checkReleaseTarget({ targetRoot: target }), /untracked file/);
});

test('frozen snapshot verification finds stale or missing files, and refresh is explicit', t => {
  const { source, target } = fixture(t);
  syncShared({ sourceRoot: source, targetRoot: target });
  write(target, 'app-source/pickcode/pages/untracked.vue', '<template>not frozen</template>\n');
  assert.throws(() => checkReleaseTarget({ targetRoot: target }), /untracked file in a managed directory/);
  rmSync(join(target, 'app-source/pickcode/pages/untracked.vue'));
  write(target, 'app-source/pickcode/pages/index.vue', '<template>changed release input</template>\n');
  assert.throws(() => checkReleaseTarget({ targetRoot: target }), /release snapshot is stale|frozen app snapshot is stale/);
  refreshFrozenAppSnapshot({ targetRoot: target });
  assert.throws(() => checkReleaseTarget({ targetRoot: target }), /release snapshot is stale/);
  syncShared({ sourceRoot: source, targetRoot: target });
  checkReleaseTarget({ targetRoot: target });
  rmSync(join(target, 'app-source/pickcode/package.json'));
  assert.throws(() => checkReleaseTarget({ targetRoot: target }), /release snapshot is missing|release snapshot is stale|frozen app snapshot is missing/);
});

test('sync refuses prior managed source deletions and untracked release App files', t => {
  const { source, target } = fixture(t);
  syncShared({ sourceRoot: source, targetRoot: target });
  rmSync(join(source, 'cookie-extension/background.mjs'));
  assert.throws(() => syncShared({ sourceRoot: source, targetRoot: target }), /previously managed source files are absent/);
  write(source, 'cookie-extension/background.mjs', 'export const extension = true;\r\n');
  write(target, 'app-source/pickcode/pages/orphan.vue', '<template>orphan</template>\n');
  assert.throws(() => syncShared({ sourceRoot: source, targetRoot: target }), /untracked file in a managed directory/);
});

test('cross-tree comparison unions independently valid shared and App snapshots', t => {
  const shared = fixture(t);
  syncShared({ sourceRoot: shared.source, targetRoot: shared.target });
  const targetCookie = 'export const extension = "release-version";\n';
  write(shared.target, 'cookie-extension/background.mjs', targetCookie);
  setSharedHash(shared.target, 'cookie-extension/background.mjs', targetCookie);
  checkCanonicalSource({ sourceRoot: shared.source });
  checkReleaseTarget({ targetRoot: shared.target });
  assert.deepEqual(compareFrozenAppSource({ sourceRoot: shared.source, targetRoot: shared.target }), ['cookie-extension/background.mjs']);

  const app = fixture(t);
  syncShared({ sourceRoot: app.source, targetRoot: app.target });
  write(app.source, 'pages/new-source-only.vue', '<template>new source file</template>\n');
  syncShared({ sourceRoot: app.source, targetRoot: app.target, sharedOnly: true });
  checkCanonicalSource({ sourceRoot: app.source });
  checkReleaseTarget({ targetRoot: app.target });
  assert.deepEqual(compareFrozenAppSource({ sourceRoot: app.source, targetRoot: app.target }), ['app-source/pickcode/pages/new-source-only.vue']);
});

test('this checkout has a current shared snapshot manifest', () => {
  if (existsSync(join(root, 'server/src/logistics-rules.js'))) checkCanonicalSource({ sourceRoot: root });
  else checkReleaseTarget({ targetRoot: root });
});
