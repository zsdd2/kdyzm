import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const json = file => JSON.parse(read(file));
const marker = name => '<!-- release-versions:' + name + ' -->';

export function versions(service) {
  const published = existsSync(join(service, 'app-source/pickcode/package.json'));
  const source = published ? service : dirname(service);
  const app = published ? join(service, 'app-source/pickcode') : source;
  const appVersion = json(join(app, 'package.json')).version;
  const backend = json(join(service, 'package.json')).version;
  const extension = json(join(source, 'cookie-extension/manifest.json')).version;
  const manifest = json(join(app, 'manifest.json'));
  const gradle = read(join(app, 'android/app/build.gradle'));
  assert.equal(manifest.versionName, appVersion, 'manifest.json App version');
  assert.equal(gradle.match(/^\s*versionName '([^']+)'/m)?.[1], appVersion, 'Gradle App version');
  assert.equal(gradle.match(/^\s*versionCode (\d+)/m)?.[1], String(manifest.versionCode), 'Gradle versionCode');
  assert.equal(read(join(service, 'Dockerfile')).match(/image\.version="([^"]+)"/)?.[1], backend, 'Docker version');
  for (const [root, version] of [[app, appVersion], [service, backend]]) {
    const lock = json(join(root, 'package-lock.json'));
    assert.equal(lock.version, version, 'lockfile version');
    assert.equal(lock.packages[''].version, version, 'lockfile root version');
  }
  return { backend, appVersion, extension, source };
}

export function versionBlock({ backend, appVersion, extension }) {
  return [
    marker('start'), '| 后台 | Android App | 浏览器插件 |', '| --- | --- | --- |',
    `| ${backend} | ${appVersion} | ${extension} |`, marker('end')
  ].join('\n');
}

export function updateDocs(service, write = false) {
  const data = versions(service);
  for (const root of new Set([data.source, service])) {
    const file = join(root, 'README.md');
    const text = read(file);
    const region = /<!-- release-versions:start -->[\s\S]*?<!-- release-versions:end -->/g;
    assert.equal(text.match(region)?.length, 1, file + ' requires one version table');
    const next = text.replace(region, versionBlock(data));
    if (text !== next && write) writeFileSync(file, next);
    else assert.equal(text === next, true, file + ' version table is stale');
    const heading = `## 后台 ${data.backend} / App ${data.appVersion} / 插件 ${data.extension}`;
    assert.ok(read(join(root, 'CHANGELOG.md')).split('\n').includes(heading), 'Missing changelog entry: ' + heading);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  assert.ok(process.argv.slice(2).every(arg => arg === '--write'), 'Pass --write to update README tables');
  updateDocs(resolve(dirname(fileURLToPath(import.meta.url)), '..'), process.argv.includes('--write'));
}
