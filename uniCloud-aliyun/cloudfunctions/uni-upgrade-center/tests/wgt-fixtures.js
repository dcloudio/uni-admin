'use strict';

const { execFile, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const { promisify } = require('node:util');
const yauzl = require('yauzl');
const yazl = require('yazl');

const run = promisify(execFile);
const requiresZstd = {
  skip: spawnSync('zstd', ['--version']).error?.code === 'ENOENT' && '需要安装 zstd CLI',
};
const zstd = {
  decompressFile(input, output) {
    return run('zstd', ['-d', '-q', input, '-o', output]);
  },
  compressFile(input, output, { level = 3 } = {}) {
    return run('zstd', [`-${level}`, '-q', input, '-o', output]);
  },
};

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'wgt-diff-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeManifest({ name = '1.0.0', code = 100, platform = 'Android' } = {}) {
  return {
    id: 'demo-app',
    version: { name, code },
    'uni-app-x': { vapor: true },
    [platform === 'Android' ? 'app-android' : 'app-ios']: {},
  };
}

async function makeWgt(filename, manifest, entries = [], { compress = false, beforeCompress } = {}) {
  const zip = new yazl.ZipFile();
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), 'www/manifest.json', { compress });
  for (const [name, content] of entries) {
    zip.addBuffer(Buffer.from(content), name, { compress });
  }
  zip.end();
  const zipPath = `${filename}.zip`;
  const bytes = await buffer(zip.outputStream);
  if (beforeCompress) beforeCompress(bytes);
  await fs.writeFile(zipPath, bytes);
  await zstd.compressFile(zipPath, filename);
  return filename;
}

async function readWgt(filename) {
  const zipPath = `${filename}.decoded.zip`;
  await zstd.decompressFile(filename, zipPath);
  const zip = await promisify(yauzl.open)(zipPath, { lazyEntries: true, autoClose: false });
  const files = new Map();
  const methods = new Set();
  try {
    for (let i = 0; i < zip.entryCount; i++) {
      const next = once(zip, 'entry');
      zip.readEntry();
      const [entry] = await next;
      const stream = await promisify(zip.openReadStream.bind(zip))(entry);
      files.set(entry.fileName, await buffer(stream));
      methods.add(entry.compressionMethod);
    }
    return { files, methods };
  } finally {
    zip.close();
  }
}

module.exports = { makeManifest, makeTempDir, makeWgt, readWgt, requiresZstd, zstd };
