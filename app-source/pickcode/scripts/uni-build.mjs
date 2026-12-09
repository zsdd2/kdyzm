import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function buildH5Output(root = process.cwd()) {
  const projectRoot = path.resolve(root);
  const output = path.resolve(projectRoot, 'dist', 'build', 'h5');
  assert.equal(output, path.join(projectRoot, 'dist', 'build', 'h5'), 'Refusing to clear a path outside dist/build/h5');
  return output;
}

export async function cleanBuildH5Output(root = process.cwd()) {
  const projectRoot = path.resolve(root);
  const output = buildH5Output(projectRoot);
  for (const directory of [path.join(projectRoot, 'dist'), path.join(projectRoot, 'dist', 'build')]) {
    try {
      if ((await lstat(directory)).isSymbolicLink()) throw new Error(`Refusing to clear H5 output through symbolic link: ${directory}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  return output;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] || 'build';
  const root = process.cwd();
  const args = mode === 'build' ? ['build', '-p', 'h5'] : ['-p', 'h5'];
  if (mode === 'build') await cleanBuildH5Output(root);
  const child = spawn(process.execPath, ['node_modules/@dcloudio/vite-plugin-uni/bin/uni.js', ...args], {
    stdio: 'inherit',
    env: { ...process.env, UNI_INPUT_DIR: root, UNI_OUTPUT_DIR: path.join(root, 'dist', mode === 'build' ? 'build' : 'dev', 'h5') }
  });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code === 0 ? 0 : 1; });
}
