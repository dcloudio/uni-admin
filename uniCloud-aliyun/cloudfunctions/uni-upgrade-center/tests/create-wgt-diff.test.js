'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const test = require('node:test');
const { promisify } = require('node:util');
const yazl = require('yazl');
const { createWgtDiff } = require('../build-wgt-diff');
const { makeManifest, makeTempDir, makeWgt, readWgt, requiresZstd, zstd } = require('./wgt-fixtures');

const options = { platform: 'Android', zstd };

for (const platform of ['Android', 'Harmony']) {
  test(`${platform} 差量包只包含新增和修改文件，应用后还原目标文件`, requiresZstd, (t) => verifyRestore(t, platform));
}

async function verifyRestore(t, platform) {
  const dir = await makeTempDir(t);
  const baseManifest = makeManifest({ name: '1.9.0', code: 109, platform });
  const targetManifest = makeManifest({ name: '1.10.0', code: '110', platform });
  const baseFiles = [
    ['www/keep.txt', 'unchanged'],
    ['www/assets/logo.bin', Buffer.from([0x00, 0xaa])],
    ['www/assets/old.txt', 'delete me'],
  ];
  const targetFiles = [
    ['www/keep.txt', 'unchanged'],
    ['www/assets/logo.bin', Buffer.from([0x00, 0xff])],
    ['www/assets/new.txt', 'new file'],
  ];
  const [base, target] = await Promise.all([
    makeWgt(path.join(dir, 'base.wgt'), baseManifest, baseFiles),
    makeWgt(path.join(dir, 'target.wgt'), targetManifest, targetFiles, { compress: true }),
  ]);
  const output = path.join(dir, 'diff.wgt');
  const result = await createWgtDiff(base, target, output, { zstd, platform, baseVersion: '1.9.0' });
  const artifact = await fs.readFile(output);

  assert.deepEqual(result, {
    size: artifact.length,
    sha256: createHash('sha256').update(artifact).digest('hex'),
    baseVersion: '1.9.0',
    targetVersion: '1.10.0',
    added: ['/assets/new.txt'],
    changed: ['/assets/logo.bin', '/manifest.json'],
    deleted: ['/assets/old.txt'],
  });
  const { files, methods } = await readWgt(output);
  assert.deepEqual([...files.keys()].sort(), ['www/assets/logo.bin', 'www/assets/new.txt', 'www/manifest.json']);
  assert.deepEqual(methods, new Set([0]));
  const manifest = JSON.parse(files.get('www/manifest.json'));
  const { 'app-wgtu': update, ...fullManifest } = manifest;
  assert.deepEqual(update, { baseVersion: '1.9.0', deleteFiles: ['/assets/old.txt'] });
  assert.deepEqual(fullManifest, targetManifest);

  const merged = new Map(baseFiles.map(([name, content]) => [name, Buffer.from(content)]));
  for (const name of update.deleteFiles) merged.delete('www' + name);
  for (const [name, content] of files) merged.set(name, content);
  merged.delete('www/manifest.json');
  assert.deepEqual(merged, new Map(targetFiles.map(([name, content]) => [name, Buffer.from(content)])));
}

test('iOS 同版本且文件相同，差量包仍包含更新 manifest', requiresZstd, async (t) => {
  const dir = await makeTempDir(t);
  const wgt = await makeWgt(path.join(dir, 'full.wgt'), makeManifest({ platform: 'iOS' }), [['www/keep.txt', 'same']]);
  const output = path.join(dir, 'diff.wgt');
  const result = await createWgtDiff(wgt, wgt, output, { ...options, platform: 'iOS' });

  assert.equal(result.baseVersion, result.targetVersion);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.changed, ['/manifest.json']);
  assert.deepEqual(result.deleted, []);
  const { files } = await readWgt(output);
  assert.deepEqual([...files.keys()], ['www/manifest.json']);
  assert.deepEqual(JSON.parse(files.get('www/manifest.json'))['app-wgtu'], { baseVersion: '1.0.0', deleteFiles: [] });
});

for (const [label, manifest, error] of [
  ['版本名降级', makeManifest({ name: '0.9.0', code: 101 }), /不允许低于基准版本/],
  ['版本码降级', makeManifest({ name: '1.0.1', code: '99' }), /不允许低于基准版本/],
  ['非蒸汽模式', { ...makeManifest(), 'uni-app-x': { vapor: false } }, /不是 uni-app x vapor 包/],
  ['平台不匹配', makeManifest({ platform: 'iOS' }), /平台 metadata 不符/],
  ['Android 基准与 Harmony 目标混用', makeManifest({ platform: 'Harmony' }), /target的平台 metadata 不符/],
  ['多个平台', { ...makeManifest(), 'app-ios': {} }, /无法确定唯一平台/],
  ['目标包与基准包 AppID 不匹配', { ...makeManifest(), id: 'other-app' }, /target的 appid 不符/],
  ['目标已经是差量包', { ...makeManifest(), 'app-wgtu': {} }, /必须提供全量 WGT/],
]) {
  test(`拒绝${label}`, requiresZstd, async (t) => {
    const dir = await makeTempDir(t);
    const [base, target] = await Promise.all([
      makeWgt(path.join(dir, 'base.wgt'), makeManifest()),
      makeWgt(path.join(dir, 'target.wgt'), manifest),
    ]);
    const output = path.join(dir, 'diff.wgt');
    await assert.rejects(createWgtDiff(base, target, output, options), error);
    await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  });
}

test('拒绝基准记录与包内版本号不一致', requiresZstd, async (t) => {
  const dir = await makeTempDir(t);
  const full = await makeWgt(path.join(dir, 'full.wgt'), makeManifest());
  await assert.rejects(
    createWgtDiff(full, full, path.join(dir, 'diff.wgt'), { ...options, baseVersion: '1.0.1' }),
    /基准记录 version 与 WGT manifest 不一致/,
  );
});

test('拒绝 www 以外的路径、重复路径和文件内容损坏', requiresZstd, async (t) => {
  const dir = await makeTempDir(t);
  const base = await makeWgt(path.join(dir, 'base.wgt'), makeManifest());
  const output = path.join(dir, 'diff.wgt');
  for (const [filename, entries, error, fixtureOptions] of [
    ['outside', [['assets/main.js', 'outside']], /非 www 路径/],
    ['duplicate', [['www/main.js', 'one'], ['www/main.js', 'two']], /重复路径/],
    ['corrupt', [['www/main.js', 'unique-wgt-payload']], /CRC32 校验失败/, {
      beforeCompress(bytes) {
        const offset = bytes.indexOf('unique-wgt-payload');
        assert.notEqual(offset, -1);
        bytes[offset] ^= 1;
      },
    }],
  ]) {
    await t.test(filename, async () => {
      const target = await makeWgt(path.join(dir, `${filename}.wgt`), makeManifest(), entries, fixtureOptions);
      await assert.rejects(createWgtDiff(base, target, output, options), error);
      await assert.rejects(fs.stat(output), { code: 'ENOENT' });
    });
  }
});

test('拒绝空 WGT', async (t) => {
  const dir = await makeTempDir(t);
  const input = path.join(dir, 'input.wgt');
  await fs.writeFile(input, '');
  await assert.rejects(createWgtDiff(input, input, path.join(dir, 'diff.wgt'), options), /必须为非空 WGT/);
});

test('本地 CLI 支持解压后超过 96 MiB 的目标 ZIP 和差量 ZIP', requiresZstd, async (t) => {
  const dir = await makeTempDir(t);
  const base = await makeWgt(path.join(dir, 'base.wgt'), makeManifest());
  const target = path.join(dir, 'target.wgt');
  const source = path.join(dir, 'asset.bin');
  await fs.writeFile(source, '');
  await fs.truncate(source, 97 * 1024 * 1024);
  const zip = new yazl.ZipFile();
  const zipPath = path.join(dir, 'target.zip');
  zip.addBuffer(Buffer.from(JSON.stringify(makeManifest({ name: '1.0.1', code: 101 }))), 'www/manifest.json');
  zip.addFile(source, 'www/asset.bin', { compress: false });
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(zipPath));
  await zstd.compressFile(zipPath, target);

  const output = path.join(dir, 'diff.wgt');
  const { stdout } = await promisify(execFile)(process.execPath, [require.resolve('../build-wgt-diff-cli'), base, target, output]);
  assert.deepEqual(JSON.parse(stdout).added, ['/asset.bin']);
  await zstd.decompressFile(output, path.join(dir, 'diff.zip'));
  assert.ok((await fs.stat(path.join(dir, 'diff.zip'))).size > 96 * 1024 * 1024);
});

test('压缩差量包超时会指出环节，且不写出产物', requiresZstd, async (t) => {
  const dir = await makeTempDir(t);
  const full = await makeWgt(path.join(dir, 'full.wgt'), makeManifest());
  const output = path.join(dir, 'diff.wgt');
  const timeout = Object.assign(new Error('process timed out'), { code: 'ETIMEDOUT' });
  const slowZstd = { ...zstd, async compressFile() { throw timeout; } };
  await assert.rejects(createWgtDiff(full, full, output, { ...options, zstd: slowZstd }), {
    code: 'ETIMEDOUT', message: '压缩差量包超时：process timed out',
  });
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
});

test('差量包不会覆盖已有输出', requiresZstd, async (t) => {
  const dir = await makeTempDir(t);
  const full = await makeWgt(path.join(dir, 'full.wgt'), makeManifest());
  const output = path.join(dir, 'diff.wgt');
  await fs.writeFile(output, 'existing file');
  await assert.rejects(createWgtDiff(full, full, output, options), { code: 'EEXIST' });
  assert.equal(await fs.readFile(output, 'utf8'), 'existing file');
});
