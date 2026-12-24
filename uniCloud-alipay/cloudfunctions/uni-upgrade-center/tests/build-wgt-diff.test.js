'use strict';

const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { Readable } = require('node:stream');
const { buffer } = require('node:stream/consumers');
const test = require('node:test');
const { buildWgtDiff } = require('../build-wgt-diff');
const { makeManifest, makeTempDir, makeWgt, requiresZstd, zstd } = require('./wgt-fixtures');

const appid = 'demo-app';
const platform = 'Android';
const storageOrigin = 'https://storage.example.test';
const resultURL = storageOrigin + '/diff.wgt';
const resultFileID = 'cloud://test/diff.wgt';

async function setup(t, { failResultURL = false, targetContent = 'new', packageAppid = appid } = {}) {
  const dir = await makeTempDir(t);
  const [base, target] = await Promise.all([
    makeWgt(path.join(dir, 'base.wgt'), { ...makeManifest(), id: packageAppid }),
    makeWgt(path.join(dir, 'target.wgt'), { ...makeManifest({ name: '1.0.1', code: 101 }), id: packageAppid }, [['www/new.js', targetContent]]),
  ]);
  const files = {
    '/base.wgt': await fs.readFile(base),
    '/target.wgt': await fs.readFile(target),
  };
  const downloads = [];
  const server = http.createServer((request, response) => {
    downloads.push(request.url);
    const content = files[request.url];
    if (!content) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Length': content.length }).end(content);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const baseRecord = {
    _id: 'base-1', appid, platform: [platform], type: 'wgt',
    stable_publish: true, is_vapor: true, version: '1.0.0', url: `${origin}/base.wgt`,
  };
  const queries = [];
  let offset;
  const collection = {
    doc(id) {
      queries.push(['doc', id]);
      return { get: async () => ({ data: id === baseRecord._id ? [baseRecord] : [] }) };
    },
    where(condition) { queries.push(['where', condition]); return this; },
    orderBy(...args) { queries.push(['orderBy', ...args]); return this; },
    skip(value) { queries.push(['skip', value]); offset = value; return this; },
    limit(value) { queries.push(['limit', value]); return this; },
    async get() {
      const multiPlatform = { ...baseRecord, platform: [platform, 'iOS'] };
      const records = offset === 0
        ? Array.from({ length: 100 }, (_, i) => ({ ...multiPlatform, _id: `multi-${i}` }))
        : [baseRecord];
      return { data: records };
    },
  };
  const uploads = [];
  const deletions = [];
  const urlRequests = [];
  const dependencies = {
    zstd,
    spaceInfo: { provider: 'alipay', spaceId: 'test' },
    db: {
      collection(name) {
        assert.equal(name, 'opendb-app-versions');
        return collection;
      },
    },
    uniCloud: {
      httpclient: {
        request(url, options) {
          assert.equal(options.streaming, true);
          assert.equal(options.headers['Accept-Encoding'], 'identity');
          return new Promise((resolve, reject) => {
            http.get(url.replace(storageOrigin, origin), { headers: options.headers }, (res) => {
              resolve({ status: res.statusCode, headers: res.headers, res });
            }).once('error', reject);
          });
        },
      },
      async uploadFile(options) {
        assert.ok(options.fileContent instanceof Readable);
        assert.ok(!Object.hasOwn(options, 'cloudPathAsRealPath'));
        uploads.push({ ...options, content: await buffer(options.fileContent) });
        return { fileID: resultFileID };
      },
      async deleteFile({ fileList }) {
        deletions.push(...fileList);
        return { fileList: [] };
      },
    },
    async getFileTempURL(fileID, options) {
      urlRequests.push([fileID, options]);
      if (fileID === 'cloud://test/base.wgt') return storageOrigin + '/base.wgt';
      if (fileID === 'qiniu://test/target.wgt') return storageOrigin + '/target.wgt';
      assert.equal(fileID, resultFileID);
      if (failResultURL) throw new Error('获取差量包链接失败');
      return resultURL;
    },
  };
  const params = { appid, platform, fileID: `${origin}/target.wgt`, baseVersionId: baseRecord._id };
  return { params, baseRecord, dependencies, queries, downloads, uploads, deletions, urlRequests };
}

test('包内 AppID 与版本记录不同时仍可制包并上传', requiresZstd, async (t) => {
  const { params, dependencies, queries, downloads, uploads, deletions, urlRequests } = await setup(t, { packageAppid: 'wgt-app' });
  // Use the same default zstd selection as the local cloud function on macOS.
  if (process.platform === 'darwin') delete dependencies.zstd;
  const result = await buildWgtDiff(params, dependencies);

  assert.deepEqual(queries, [['doc', 'base-1']]);
  assert.deepEqual(downloads, ['/base.wgt', '/target.wgt']);
  assert.equal(uploads.length, 1);
  const { cloudPath, fileContent, content } = uploads[0];
  assert.match(cloudPath, /^upgrade-diff\/demo-app\/[a-f0-9]{32}\/diff\.wgt$/);
  assert.notEqual(typeof fileContent, 'string');
  await assert.rejects(fs.stat(fileContent.path), { code: 'ENOENT' });
  assert.deepEqual(deletions, []);
  assert.deepEqual(urlRequests, [[resultFileID, undefined]]);
  assert.deepEqual(result, {
    success: true,
    fileID: resultFileID,
    url: resultURL,
    baseVersionId: 'base-1',
    size: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
    baseVersion: '1.0.0',
    targetVersion: '1.0.1',
    added: ['/new.js'],
    changed: ['/manifest.json'],
    deleted: [],
  });
});

test('自动查找基准会跳过多平台记录并继续查下一页，按文件 ID 刷新基准链接', requiresZstd, async (t) => {
  const { baseRecord, dependencies, queries, urlRequests } = await setup(t);
  baseRecord.file_id = 'cloud://test/base.wgt';
  baseRecord.url = storageOrigin + '/expired.wgt';
  const fileID = 'qiniu://test/target.wgt';
  const domain = 'storage.example.test';
  const result = await buildWgtDiff({ appid, platform, fileID, domain }, dependencies);

  const where = { appid, platform, type: 'wgt', stable_publish: true, is_vapor: true };
  assert.deepEqual(queries, [0, 100].flatMap((offset) => [
    ['where', where], ['orderBy', 'create_date', 'desc'], ['orderBy', '_id', 'desc'],
    ['skip', offset], ['limit', 100],
  ]));
  assert.equal(result.baseVersionId, 'base-1');
  assert.deepEqual(urlRequests, [[baseRecord.file_id, undefined], [fileID, { domain }], [resultFileID, undefined]]);
});

test('指定的基准不存在时直接失败', async () => {
  const db = {
    collection: () => ({ doc: () => ({ get: async () => ({ data: [] }) }) }),
  };
  await assert.rejects(buildWgtDiff({
    appid, platform, fileID: 'https://storage.example.test/target.wgt', baseVersionId: 'missing',
  }, { db }), /没有可用的单平台已发布 vapor WGT 基准版本/);
});

test('目标下载失败时不上传差量包', requiresZstd, async (t) => {
  const { params, dependencies, downloads, uploads } = await setup(t);
  params.fileID = new URL('/missing.wgt', params.fileID).href;
  await assert.rejects(buildWgtDiff(params, dependencies), /下载失败：HTTP 404/);
  assert.deepEqual(downloads, ['/base.wgt', '/missing.wgt']);
  assert.deepEqual(uploads, []);
});

test('可下载超过 32 MiB 的 WGT 并上传超过 32 MiB 的产物', requiresZstd, async (t) => {
  const previousLimit = 32 * 1024 * 1024;
  const { params, dependencies, uploads } = await setup(t, { targetContent: randomBytes(previousLimit + 4096) });
  const httpClient = dependencies.uniCloud.httpclient;
  const request = httpClient.request;
  httpClient.request = async (url, options) => {
    const response = await request(url, options);
    if (url === params.fileID) assert.ok(Number(response.headers['content-length']) > previousLimit);
    return response;
  };
  const result = await buildWgtDiff(params, dependencies);
  assert.ok(result.size > previousLimit);
  assert.equal(uploads[0].content.length, result.size);
});

test('下载与上传超时分别指出对应环节', requiresZstd, async (t) => {
  const { params, dependencies, uploads } = await setup(t);
  const timeout = Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' });
  const httpClient = dependencies.uniCloud.httpclient;
  const request = httpClient.request;
  httpClient.request = (url, options) => url === params.fileID ? Promise.reject(timeout) : request(url, options);
  await assert.rejects(buildWgtDiff(params, dependencies), {
    code: 'ETIMEDOUT', message: '下载目标包超时：request timed out',
  });
  assert.deepEqual(uploads, []);

  httpClient.request = request;
  let uploadStream;
  dependencies.uniCloud.uploadFile = async ({ fileContent }) => { uploadStream = fileContent; throw timeout; };
  await assert.rejects(buildWgtDiff(params, dependencies), {
    code: 'ETIMEDOUT', message: '上传差量包超时：request timed out',
  });
  assert.equal(uploadStream.destroyed, true);
});

test('上传成功后获取下载链接失败时清理云文件和本地临时文件', requiresZstd, async (t) => {
  const { params, dependencies, uploads, deletions } = await setup(t, { failResultURL: true });
  await assert.rejects(buildWgtDiff(params, dependencies), /获取差量包链接失败/);
  assert.equal(uploads.length, 1);
  assert.deepEqual(deletions, [resultFileID]);
  await assert.rejects(fs.stat(uploads[0].fileContent.path), { code: 'ENOENT' });
});
