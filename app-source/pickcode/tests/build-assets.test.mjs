import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { buildH5Output, cleanBuildH5Output } from '../scripts/uni-build.mjs';

test('build H5 cleanup removes only the fixed generated output', async t => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'pickcode-build-assets-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'project');
  const output = buildH5Output(root);
  const source = path.join(root, 'src', 'keep.txt');
  const developmentOutput = path.join(root, 'dist', 'dev', 'h5', 'keep.txt');
  const buildSibling = path.join(root, 'dist', 'build', 'keep.txt');
  await Promise.all([
    mkdir(path.dirname(source), { recursive: true }),
    mkdir(path.dirname(developmentOutput), { recursive: true }),
    mkdir(path.dirname(buildSibling), { recursive: true }),
    mkdir(path.join(output, 'assets'), { recursive: true })
  ]);
  await Promise.all([
    writeFile(source, 'source'),
    writeFile(developmentOutput, 'development'),
    writeFile(buildSibling, 'sibling'),
    writeFile(path.join(output, 'assets', 'stale.js'), 'stale')
  ]);
  assert.equal(await cleanBuildH5Output(root), output);
  await assert.rejects(readFile(path.join(output, 'assets', 'stale.js')));
  assert.equal(await readFile(source, 'utf8'), 'source');
  assert.equal(await readFile(developmentOutput, 'utf8'), 'development');
  assert.equal(await readFile(buildSibling, 'utf8'), 'sibling');
});

test('build H5 cleanup refuses a symlinked output parent', async t => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'pickcode-build-assets-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const root = path.join(temporary, 'project');
  const outside = path.join(temporary, 'outside');
  const marker = path.join(outside, 'keep.txt');
  await Promise.all([mkdir(root), mkdir(outside)]);
  await writeFile(marker, 'outside');
  await symlink(outside, path.join(root, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(cleanBuildH5Output(root), /symbolic link/);
  assert.equal(await readFile(marker, 'utf8'), 'outside');
});
