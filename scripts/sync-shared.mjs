import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

const SCRIPT_RELATIVE_PATH = 'scripts/sync-shared.mjs';
const MANIFEST_RELATIVE_PATH = 'shared-sources.manifest.json';
const LOCAL_CONFIG_NAME = 'shared-sync.local.json';
const LOGISTICS_SOURCE = 'server/src/logistics-rules.js';
const APP_POLICY_PATH = 'app-source/pickcode/SOURCE-MANIFEST.json';
const INFRASTRUCTURE_FILES = [
  [SCRIPT_RELATIVE_PATH, SCRIPT_RELATIVE_PATH],
  ['tests/sync-shared.test.mjs', 'test/sync-shared.test.mjs'],
  ['docs/shared-sources.md', 'docs/shared-sources.md'],
  ['server/scripts/release-docs.mjs', 'scripts/release-docs.mjs'],
  ['server/test/release-docs.test.mjs', 'test/release-docs.test.mjs']
];

function fail(message) { throw new Error(`shared sync: ${message}`); }
function hash(data) { return createHash('sha256').update(data).digest('hex'); }
function posixPath(value) { return value.split(sep).join('/'); }
const TEXT_SUFFIX = /\.(?:bat|css|gradle|html|java|js|json|md|mjs|properties|ps1|scss|svg|ts|txt|uts|uvue|vue|wxs|xml|ya?ml)$/i;
const TEXT_BASENAMES = new Set(['gradlew', 'LICENSE']);
function contentKind(path) {
  return TEXT_SUFFIX.test(path) || TEXT_BASENAMES.has(path.split('/').at(-1)) ? 'text' : 'binary';
}
function contentHash(path, data, kind = contentKind(path)) {
  if (kind === 'binary') return hash(data);
  return hash(Buffer.from(data.toString('utf8').replace(/\r\n?/g, '\n'), 'utf8'));
}

function safeRelative(value, label) {
  if (typeof value !== 'string' || !value || isAbsolute(value)) fail(`${label} must be a non-empty relative path`);
  const normalized = posixPath(normalize(value));
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) fail(`${label} escapes its root: ${value}`);
  return normalized;
}

function inside(root, value, label) {
  const result = resolve(root, value);
  const rel = relative(root, result);
  if (rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))) return result;
  fail(`${label} escapes its root: ${value}`);
}

function directoryRoot(value, label) {
  const root = resolve(value);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) fail(`${label} is not an existing directory: ${root}`);
  return realpathSync(root);
}

function assertNoSymlink(root, relativePath, label) {
  let current = root;
  for (const part of safeRelative(relativePath, label).split('/')) {
    current = join(current, part);
    if (!existsSync(current)) return;
    if (lstatSync(current).isSymbolicLink()) fail(`${label} contains a symbolic link: ${relativePath}`);
  }
}

function readRegularFile(root, relativePath, label) {
  const safe = safeRelative(relativePath, label);
  assertNoSymlink(root, safe, label);
  const path = inside(root, safe, label);
  if (!existsSync(path) || !lstatSync(path).isFile()) fail(`${label} is missing or is not a regular file: ${safe}`);
  return readFileSync(path);
}

function listFiles(root, relativeDirectory, label) {
  const safe = safeRelative(relativeDirectory, label);
  const base = inside(root, safe, label);
  assertNoSymlink(root, safe, label);
  if (!existsSync(base) || !lstatSync(base).isDirectory()) fail(`${label} is missing or is not a directory: ${safe}`);
  const output = [];
  function visit(directory, relativeBase) {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRelative = `${relativeBase}/${entry.name}`;
      const child = join(directory, entry.name);
      if (entry.isSymbolicLink()) fail(`${label} contains a symbolic link: ${childRelative}`);
      if (entry.isDirectory()) visit(child, childRelative);
      else if (entry.isFile()) output.push(childRelative);
      else fail(`${label} contains an unsupported filesystem entry: ${childRelative}`);
    }
  }
  visit(base, safe);
  return output.sort();
}

function snapshotEntries(value, field) {
  if (!Array.isArray(value[field])) fail(`app snapshot manifest must contain a ${field} array`);
  return value[field].map((entry, index) => {
    if (!entry || typeof entry !== 'object') fail(`app snapshot ${field}[${index}] must be an object`);
    const path = safeRelative(entry.path, `app snapshot ${field}[${index}].path`);
    const size = Number(entry.size);
    const sha256 = String(entry.sha256 || '').toLowerCase();
    if (!Number.isSafeInteger(size) || size < 0 || !/^[a-f0-9]{64}$/.test(sha256)) fail(`app snapshot ${field}[${index}] has invalid size or sha256`);
    return { path, size, sha256 };
  }).sort((a, b) => a.path.localeCompare(b.path));
}

function readAppSnapshot(targetRoot) {
  const bytes = readRegularFile(targetRoot, APP_POLICY_PATH, 'app snapshot manifest');
  try {
    const value = JSON.parse(bytes);
    if (value.schemaVersion !== 1) fail('app snapshot manifest has an unsupported schema');
    const files = snapshotEntries(value, 'files'), generatedFiles = snapshotEntries(value, 'generatedFiles');
    const seen = new Set();
    for (const entry of [...files, ...generatedFiles]) {
      if (seen.has(entry.path)) fail(`app snapshot manifest lists ${entry.path} more than once`);
      seen.add(entry.path);
    }
    return { value, files, generatedFiles };
  } catch (error) { fail(`cannot read app snapshot manifest: ${error.message}`); }
}

function normalizeAppExportPolicy(value) {
  const list = (items, label) => {
    if (!Array.isArray(items)) fail(`app snapshot manifest must contain a ${label} array`);
    return [...new Set(items.map((item, index) => safeRelative(item, `app snapshot ${label}[${index}]`)))].sort();
  };
  const omittedFiles = (value.omittedFiles || []).map((item, index) => {
    const path = safeRelative(item?.path, `app snapshot omittedFiles[${index}].path`);
    return { path, reason: typeof item.reason === 'string' ? item.reason : '' };
  }).sort((a, b) => a.path.localeCompare(b.path));
  return { directories: list(value.directories, 'directories'), explicitFiles: list(value.explicitFiles, 'explicitFiles'), omittedFiles };
}

function appExportPolicyFromTarget(targetRoot) {
  return normalizeAppExportPolicy(readAppSnapshot(targetRoot).value);
}

function addEntry(entries, source, target, bytes) {
  const sourcePath = safeRelative(source, 'source path');
  const targetPath = safeRelative(target, 'target path');
  const existing = entries.get(targetPath);
  const kind = contentKind(targetPath);
  const entry = { source: sourcePath, target: targetPath, kind, sha256: contentHash(targetPath, bytes, kind) };
  if (existing && (existing.source !== entry.source || existing.kind !== entry.kind || existing.sha256 !== entry.sha256)) {
    fail(`two canonical files map to ${targetPath}`);
  }
  entries.set(targetPath, entry);
}

export function createPlan(sourceRoot, appSourcePolicy = null) {
  const source = directoryRoot(sourceRoot, 'source root');
  const entries = new Map();
  for (const [from, to] of INFRASTRUCTURE_FILES) addEntry(entries, from, to, readRegularFile(source, from, 'shared infrastructure'));
  const logistics = readRegularFile(source, LOGISTICS_SOURCE, 'canonical logistics rules');
  addEntry(entries, LOGISTICS_SOURCE, 'src/logistics-rules.js', logistics);
  for (const path of listFiles(source, 'cookie-extension', 'canonical cookie extension')) {
    addEntry(entries, path, path, readRegularFile(source, path, 'canonical cookie extension'));
  }
  const policy = appSourcePolicy && normalizeAppExportPolicy(appSourcePolicy);
  if (policy) {
    const omitted = new Set(policy.omittedFiles.map(entry => entry.path));
    for (const directory of policy.directories) {
      for (const path of listFiles(source, directory, 'canonical App source')) {
        if (!omitted.has(path)) addEntry(entries, path, `app-source/pickcode/${path}`, readRegularFile(source, path, 'canonical App source'));
      }
    }
    for (const path of policy.explicitFiles) {
      if (!omitted.has(path)) addEntry(entries, path, `app-source/pickcode/${path}`, readRegularFile(source, path, 'canonical App source'));
    }
  }
  return { schemaVersion: 1, appSourcePolicy: policy, files: [...entries.values()].sort((a, b) => a.target.localeCompare(b.target)) };
}

function manifestBytes(manifest) { return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'); }
function readManifest(root) {
  const bytes = readRegularFile(root, MANIFEST_RELATIVE_PATH, 'shared manifest');
  try {
    const value = JSON.parse(bytes);
    if (value.schemaVersion !== 1 || !Array.isArray(value.files)) fail('shared manifest has an unsupported schema');
    const appSourcePolicy = value.appSourcePolicy ? normalizeAppExportPolicy(value.appSourcePolicy) : null;
    return { value: { schemaVersion: 1, appSourcePolicy, files: value.files.map(entry => {
      const sha256 = String(entry.sha256 || '').toLowerCase();
      const kind = entry.kind;
      if (!/^[a-f0-9]{64}$/.test(sha256)) fail('shared manifest contains an invalid sha256');
      if (kind !== 'text' && kind !== 'binary') fail('shared manifest contains an invalid content kind');
      return { source: safeRelative(entry.source, 'manifest source'), target: safeRelative(entry.target, 'manifest target'), kind, sha256 };
    }).sort((a, b) => a.target.localeCompare(b.target)) }, bytes };
  } catch (error) { fail(`cannot read shared manifest: ${error.message}`); }
}

function samePlan(left, right) { return JSON.stringify(left) === JSON.stringify(right); }

function ensureWritablePath(root, relativePath) {
  const safe = safeRelative(relativePath, 'destination path');
  const parent = dirname(safe);
  assertNoSymlink(root, safe, 'destination path');
  if (parent !== '.') mkdirSync(inside(root, parent, 'destination directory'), { recursive: true });
  assertNoSymlink(root, safe, 'destination path');
  return inside(root, safe, 'destination path');
}

function atomicWrite(root, relativePath, bytes) {
  const path = ensureWritablePath(root, relativePath);
  const temp = `${path}.shared-sync-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try { writeFileSync(temp, bytes); renameSync(temp, path); }
  finally { if (existsSync(temp)) rmSync(temp, { force: true }); }
}

function assertDifferentRoots(sourceRoot, targetRoot) {
  const source = directoryRoot(sourceRoot, 'source root'), target = directoryRoot(targetRoot, 'target root');
  if (source === target || source.startsWith(`${target}${sep}`) || target.startsWith(`${source}${sep}`)) {
    fail('source and target roots must be separate directories');
  }
  return { source, target };
}

function existingManifest(root) {
  return existsSync(inside(root, MANIFEST_RELATIVE_PATH, 'shared manifest')) ? readManifest(root).value : null;
}

function rejectRemovedManagedFiles(previous, next) {
  if (!previous) return;
  const nextTargets = new Set(next.files.map(entry => entry.target));
  const removed = previous.files.filter(entry => !nextTargets.has(entry.target)).map(entry => entry.target);
  if (removed.length) fail(`previously managed source files are absent; review removals explicitly: ${removed.join(', ')}`);
}

export function syncShared({ sourceRoot, targetRoot, sharedOnly = false }) {
  const { source, target } = assertDifferentRoots(sourceRoot, targetRoot);
  const fullManifest = createPlan(source, appExportPolicyFromTarget(target));
  const targetManifest = sharedOnly ? createPlan(source) : fullManifest;
  rejectRemovedManagedFiles(existingManifest(source), fullManifest);
  const previousTargetManifest = existingManifest(target);
  if (previousTargetManifest) verifyNoExtraCookieFiles(target, previousTargetManifest);
  assertNoUnexpectedFrozenAppFiles(target);
  const contents = targetManifest.files.map(entry => ({ entry, bytes: readRegularFile(source, entry.source, 'canonical source') }));
  for (const { entry, bytes } of contents) {
    if (contentHash(entry.source, bytes, entry.kind) !== entry.sha256) fail(`source changed while preparing sync: ${entry.source}`);
  }
  for (const { entry, bytes } of contents) {
    const destination = inside(target, entry.target, 'destination path');
    const current = existsSync(destination) && lstatSync(destination).isFile()
      ? contentHash(entry.target, readRegularFile(target, entry.target, 'destination path'), entry.kind) : null;
    if (current !== entry.sha256) atomicWrite(target, entry.target, bytes);
  }
  atomicWrite(source, MANIFEST_RELATIVE_PATH, manifestBytes(fullManifest));
  atomicWrite(target, MANIFEST_RELATIVE_PATH, manifestBytes(targetManifest));
  if (!sharedOnly) refreshFrozenAppSnapshot({ targetRoot: target });
  return targetManifest;
}

export function checkCanonicalSource({ sourceRoot, manifestRoot = sourceRoot }) {
  const source = directoryRoot(sourceRoot, 'source root'), manifestDirectory = directoryRoot(manifestRoot, 'manifest root');
  const { value: manifest } = readManifest(manifestDirectory);
  const actual = createPlan(source, manifest.appSourcePolicy);
  if (!samePlan(actual, manifest)) fail('canonical source differs from shared-sources.manifest.json; run sync:shared after review');
  return manifest;
}

export function checkReleaseTarget({ targetRoot }) {
  const target = directoryRoot(targetRoot, 'target root');
  const { value: manifest } = readManifest(target);
  if (manifest.appSourcePolicy && JSON.stringify(appExportPolicyFromTarget(target)) !== JSON.stringify(manifest.appSourcePolicy)) {
    fail('release app export policy differs from shared manifest');
  }
  for (const entry of manifest.files) {
    const bytes = readRegularFile(target, entry.target, 'release snapshot');
    if (contentHash(entry.target, bytes, entry.kind) !== entry.sha256) fail(`release snapshot is stale, missing, or modified: ${entry.target}`);
  }
  verifyNoExtraCookieFiles(target, manifest);
  verifyFrozenAppSnapshot(target);
  return manifest;
}

function verifyFrozenAppSnapshot(targetRoot) {
  const target = directoryRoot(targetRoot, 'target root');
  const snapshot = readAppSnapshot(target);
  const appRoot = inside(target, 'app-source/pickcode', 'app snapshot root');
  for (const entry of [...snapshot.files, ...snapshot.generatedFiles]) {
    const bytes = readRegularFile(appRoot, entry.path, 'frozen app snapshot');
    if (bytes.length !== entry.size || hash(bytes) !== entry.sha256) {
      fail(`frozen app snapshot is stale, missing, or modified: app-source/pickcode/${entry.path}`);
    }
  }
  assertNoUnexpectedFrozenAppFiles(target, snapshot);
  return snapshot;
}

function assertNoUnexpectedFrozenAppFiles(targetRoot, knownSnapshot = null) {
  const target = directoryRoot(targetRoot, 'target root');
  const snapshot = knownSnapshot || readAppSnapshot(target);
  const appRoot = inside(target, 'app-source/pickcode', 'app snapshot root');
  const directories = snapshot.value.directories;
  if (!Array.isArray(directories)) fail('app snapshot manifest must contain a directories array');
  const expected = new Set(snapshot.files.map(entry => entry.path));
  const omitted = new Set((snapshot.value.omittedFiles || []).map((entry, index) => safeRelative(entry?.path, `app snapshot omittedFiles[${index}].path`)));
  for (const directory of directories.map((value, index) => safeRelative(value, `app snapshot directories[${index}]`))) {
    for (const path of listFiles(appRoot, directory, 'frozen app snapshot')) {
      if (!expected.has(path) && !omitted.has(path)) fail(`frozen app snapshot has an untracked file in a managed directory: app-source/pickcode/${path}`);
    }
  }
}

export function compareFrozenAppSource({ sourceRoot, targetRoot }) {
  const source = directoryRoot(sourceRoot, 'source root'), target = directoryRoot(targetRoot, 'target root');
  const sourceManifest = readManifest(source).value;
  const sourcePlan = createPlan(source, sourceManifest.appSourcePolicy);
  const releaseManifest = readManifest(target).value;
  const snapshot = readAppSnapshot(target);
  const sourceFiles = new Map(sourcePlan.files.map(entry => [entry.target, entry.sha256]));
  const releaseFiles = new Map();
  for (const entry of releaseManifest.files) {
    const bytes = readRegularFile(target, entry.target, 'release shared file');
    releaseFiles.set(entry.target, contentHash(entry.target, bytes, entry.kind));
  }
  const appRoot = inside(target, 'app-source/pickcode', 'app snapshot root');
  for (const entry of snapshot.files) {
    const targetPath = `app-source/pickcode/${entry.path}`;
    const bytes = readRegularFile(appRoot, entry.path, 'frozen app snapshot');
    releaseFiles.set(targetPath, contentHash(targetPath, bytes));
  }
  const paths = new Set([...sourceFiles.keys(), ...releaseFiles.keys()]);
  return [...paths].filter(path => sourceFiles.get(path) !== releaseFiles.get(path)).sort();
}

export function refreshFrozenAppSnapshot({ targetRoot }) {
  const target = directoryRoot(targetRoot, 'target root');
  const snapshot = readAppSnapshot(target);
  const appRoot = inside(target, 'app-source/pickcode', 'app snapshot root');
  const policy = normalizeAppExportPolicy(snapshot.value);
  const omitted = new Set(policy.omittedFiles.map(entry => entry.path));
  const selected = new Set();
  for (const directory of policy.directories) {
    for (const path of listFiles(appRoot, directory, 'frozen app snapshot')) if (!omitted.has(path)) selected.add(path);
  }
  for (const path of policy.explicitFiles) if (!omitted.has(path)) selected.add(path);
  const refresh = entries => entries.map(entry => {
    const bytes = readRegularFile(appRoot, entry.path, 'frozen app snapshot');
    return { path: entry.path, size: bytes.length, sha256: hash(bytes) };
  });
  const files = [...selected].sort().map(path => ({ path }));
  const next = { ...snapshot.value, files: refresh(files), generatedFiles: refresh(snapshot.generatedFiles) };
  atomicWrite(target, APP_POLICY_PATH, Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8'));
  return next;
}

function verifyNoExtraCookieFiles(targetRoot, manifest) {
  const expected = new Set(manifest.files.filter(entry => entry.target.startsWith('cookie-extension/')).map(entry => entry.target));
  for (const path of listFiles(targetRoot, 'cookie-extension', 'release cookie extension')) {
    if (!expected.has(path)) fail(`release cookie extension has an untracked file: ${path}`);
  }
}

function gitDirectory(root) {
  const dotGit = join(root, '.git');
  if (!existsSync(dotGit)) return null;
  if (lstatSync(dotGit).isDirectory()) return dotGit;
  const text = readFileSync(dotGit, 'utf8').trim();
  const match = /^gitdir:\s*(.+)$/i.exec(text);
  return match ? resolve(root, match[1]) : null;
}

function configuredTarget(sourceRoot) {
  const fromEnvironment = process.env.SHARED_SYNC_TARGET;
  if (fromEnvironment) return fromEnvironment;
  const git = gitDirectory(sourceRoot);
  const config = git && join(git, LOCAL_CONFIG_NAME);
  if (!config || !existsSync(config)) return null;
  try { return JSON.parse(readFileSync(config, 'utf8')).targetRoot; }
  catch (error) { fail(`cannot read local shared-sync configuration: ${error.message}`); }
}

function saveTarget(sourceRoot, targetRoot) {
  const git = gitDirectory(sourceRoot);
  if (!git) fail('setup requires a Git working tree so its local target remains untracked');
  const target = directoryRoot(targetRoot, 'target root');
  writeFileSync(join(git, LOCAL_CONFIG_NAME), `${JSON.stringify({ schemaVersion: 1, targetRoot: target }, null, 2)}\n`);
  return target;
}

function parseArguments(argumentsList) {
  const [command = 'help', ...rest] = argumentsList;
  const options = {};
  for (let index = 0; index < rest.length; index++) {
    const key = rest[index];
    if (key === '--shared-only') { options.sharedOnly = true; continue; }
    if (!['--source', '--target'].includes(key) || !rest[index + 1]) fail(`unknown or incomplete argument: ${key}`);
    options[key.slice(2)] = rest[++index];
  }
  return { command, options };
}

export function runCli(argumentsList = process.argv.slice(2), cwd = process.cwd()) {
  const { command, options } = parseArguments(argumentsList);
  const source = directoryRoot(options.source || cwd, 'source root');
  if (command === 'help') {
    return [
      'Usage: sync-shared.mjs setup --target <release-root>',
      'sync [--shared-only] [--source <canonical-root>] [--target <release-root>]',
      'check [--source <canonical-root>] [--target <release-root>]',
      'freeze-app --target <release-root>'
    ].join(' | ');
  }
  if (command === 'setup') {
    if (!options.target) fail('setup requires --target <release-root>');
    const target = saveTarget(source, options.target);
    return `Shared release target recorded locally: ${target}`;
  }
  if (command === 'sync') {
    const target = options.target || configuredTarget(source);
    if (!target) fail('sync needs --target, SHARED_SYNC_TARGET, or a prior setup; no release worktree is assumed');
    const manifest = syncShared({ sourceRoot: source, targetRoot: target, sharedOnly: options.sharedOnly });
    return `Synchronized ${manifest.files.length} shared files.`;
  }
  if (command === 'check') {
    const messages = [];
    if (options.source) { checkCanonicalSource({ sourceRoot: source }); messages.push('canonical source matches manifest'); }
    if (options.target) {
      checkReleaseTarget({ targetRoot: directoryRoot(options.target, 'target root') });
      messages.push('release snapshot matches manifest');
    }
    if (options.source && options.target) {
      const differences = compareFrozenAppSource({ sourceRoot: source, targetRoot: options.target });
      if (differences.length) {
        fail(`frozen app baseline differs from canonical source: ${differences.join(', ')}`);
      }
      messages.push('frozen app baseline matches canonical source');
    }
    if (!options.source && !options.target) {
      if (existsSync(join(source, LOGISTICS_SOURCE))) { checkCanonicalSource({ sourceRoot: source }); messages.push('canonical source matches manifest'); }
      else { checkReleaseTarget({ targetRoot: source }); messages.push('release snapshot matches manifest'); }
    }
    return messages.join('; ');
  }
  if (command === 'freeze-app') {
    if (!options.target) fail('freeze-app requires --target <release-root>');
    const next = refreshFrozenAppSnapshot({ targetRoot: options.target });
    return `Refreshed hashes for ${next.files.length + next.generatedFiles.length} frozen app files.`;
  }
  fail(`unknown command: ${command}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try { console.log(runCli()); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
