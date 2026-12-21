const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const root = path.join(__dirname, '..');
const publisher = import(pathToFileURL(path.join(root, '.github', 'scripts', 'refresh-scripts.mjs')));

test('download publication excludes tests, internal files and invalid paths', async () => {
  const { isScript } = await publisher;
  for (const file of ['drawing-companion.js', 'script-updater.js', '酒馆助手脚本-绘伴-自动更新.json'])
    assert.equal(isScript(file), true);
  for (const file of ['tests/drawing-companion.test.cjs', 'tests/live-results.json', '.github/scripts/refresh-scripts.mjs',
    'node_modules/helper.js', '../private.js', '/private.js', 'scripts-update.json', 'README.md'])
    assert.equal(isScript(file), false, file);
});

test('push change detection keeps runtime scripts and excludes test fixtures', async () => {
  const { changedScripts } = await publisher;
  const files = ['drawing-companion.js', 'tests/drawing-companion.test.cjs', 'tests/release.test.cjs'];
  const run = args => args[0] === 'cat-file' ? '' : files.join('\0') + '\0';
  assert.deepEqual(changedScripts({ before: 'a'.repeat(40) }, 'push', run), ['drawing-companion.js']);
});

test('the drawing download manifest hashes the exact bytes and records version 2.1.8', async () => {
  const { makeManifest } = await publisher;
  const bytes = fs.readFileSync(path.join(root, 'drawing-companion.js'));
  const revision = 'a'.repeat(40);
  const manifest = makeManifest(['drawing-companion.js'], revision, 1, 123, () => bytes);
  assert.deepEqual(manifest.scripts['drawing-companion.js'], {
    ref: revision, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, version: '2.1.8',
  });
});

test('publication runs regression tests before generating the download manifest', () => {
  const workflow = fs.readFileSync(path.join(root, '.github', 'workflows', 'refresh-jsdelivr.yml'), 'utf8');
  assert.ok(workflow.indexOf('node --test tests/drawing-companion.test.cjs tests/release.test.cjs') >= 0);
  assert.ok(workflow.indexOf('Validate scripts before publication') < workflow.indexOf('Publish update manifest'));
});

test('the import file pins the verified 2.1.8 fallback to exact committed bytes', () => {
  const script = JSON.parse(fs.readFileSync(path.join(root, '酒馆助手脚本-绘伴-自动更新.json'), 'utf8'));
  const match = script.content.match(/updater\.start\((\{.*\})\)/);
  assert.ok(match);
  const config = JSON.parse(match[1]);
  assert.equal(config.file, 'drawing-companion.js');
  assert.equal(config.ownerKey, '__bbiDrawingCompanion');
  assert.equal(config.baseline.version, '2.1.8');
  assert.match(config.baseline.ref, /^[a-f\d]{40}$/);
  const bytes = execFileSync('git', ['show', `${config.baseline.ref}:drawing-companion.js`], { cwd: root });
  assert.equal(config.baseline.bytes, bytes.length);
  assert.equal(config.baseline.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.ok(bytes.equals(fs.readFileSync(path.join(root, 'drawing-companion.js'))));
  assert.ok(script.content.includes(`@${config.baseline.ref}/script-updater.js`));
});
