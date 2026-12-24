'use strict';

const assert = require('node:assert/strict');
const { ReadStream } = require('node:fs');
const path = require('node:path');
const { buffer } = require('node:stream/consumers');
const test = require('node:test');
const { createStorageAdapter } = require('../storage-adapter');

const spaceId = 'test-space';
const cloudPath = 'upgrade-diff/app/diff.wgt';
const cdn = 'https://test-space.cdn.bspapp.com';
const legacyCDN = 'https://mp-test-space.cdn.bspapp.com';
const cloudID = 'cloud://test-space/full.wgt';
const freshURL = 'https://download.example.test/full.wgt?signature=fresh';

test('aliyun 仅管理当前空间 CDN 文件，发布时下载地址必须与文件 ID 一致', async () => {
  const spaceInfo = { provider: 'aliyun', spaceId };
  const storage = createStorageAdapter({ spaceInfo });
  const file_id = cdn + '/full.wgt';
  assert.equal(storage.isManagedFile({ file_id }), true);
  for (const id of [cloudID, cdn + '/', file_id + '?token=1', legacyCDN + '/full.wgt', 'https://other.cdn.bspapp.com/full.wgt']) {
    assert.equal(storage.isManagedFile({ file_id: id }), false, id);
  }
  assert.equal(await storage.resolveSource({ file_id, url: file_id }), file_id);
  await assert.rejects(storage.resolveSource({ file_id, url: file_id + '?token=1' }), /文件不一致/);
  const legacy = createStorageAdapter({ spaceInfo: { ...spaceInfo, useOldSpaceId: true } });
  assert.equal(legacy.isManagedFile({ file_id: legacyCDN + '/full.wgt' }), true);
  assert.deepEqual(legacy.getPendingFileRefs(cloudPath), [cdn, legacyCDN].map((origin) => ({
    file_id: origin + '/' + cloudPath, file_domain: '',
  })));
});

for (const provider of ['alipay', 'tencent', 'tcb']) {
  test(`${provider} 仅管理当前空间非空 cloud:// 路径，始终按文件 ID 刷新下载地址`, async () => {
    const requests = [];
    const storage = createStorageAdapter({
      spaceInfo: { provider, spaceId },
      async getFileTempURL(id) { requests.push(id); return freshURL; },
    });
    assert.equal(storage.isManagedFile({ file_id: cloudID }), true);
    for (const id of ['cloud://test-space/', 'cloud://test-space//', 'cloud://test-space-other/full.wgt',
      cloudID + '?token=1', cloudID + '#fragment', cdn + '/full.wgt']) {
      assert.equal(storage.isManagedFile({ file_id: id }), false, id);
    }
    const ref = { file_id: 'cloud://test-space/' + cloudPath, file_domain: '' };
    assert.deepEqual(storage.getExpectedFileRef(cloudPath), ref);
    assert.deepEqual(storage.getPendingFileRefs(cloudPath), [ref]);
    for (const url of [cloudID, 'https://old.example.test/old.wgt?signature=expired']) {
      assert.equal(await storage.resolveSource({ file_id: cloudID, url }), freshURL);
    }
    await assert.rejects(storage.resolveSource({ file_id: 'cloud://other/full.wgt', url: freshURL }), /当前服务空间/);
    await assert.rejects(storage.resolveSource({ file_id: cloudID, url: 'cloud://test-space/other.wgt' }), /文件不一致/);
    for (const url of ['http://old.example.test/full.wgt', 'https://user:pass@old.example.test/full.wgt', 'https://', '']) {
      await assert.rejects(storage.resolveSource({ file_id: cloudID, url }), /HTTPS|地址无效/);
    }
    assert.deepEqual(requests, [cloudID, cloudID]);
  });
}

test('拒绝云存储返回的非 HTTPS 下载地址，不回退到记录里的临时地址', async () => {
  const storage = createStorageAdapter({
    spaceInfo: { provider: 'alipay', spaceId },
    getFileTempURL: async () => 'http://download.example.test/full.wgt',
  });
  await assert.rejects(storage.resolveSource({ file_id: cloudID, url: freshURL }), /必须为 HTTPS/);
});

for (const provider of ['aliyun', 'alipay', 'tencent', 'tcb', 'unknown', undefined]) {
  test(`${provider} 差量上传参数与预登记文件一致`, async () => {
    const stream = ['alipay', 'tencent', 'tcb'].includes(provider);
    const fileID = (stream ? 'cloud://test-space' : cdn) + '/' + cloudPath;
    const storage = createStorageAdapter({
      spaceInfo: { provider, spaceId },
      cloud: {
        async uploadFile(options) {
          if (stream) {
            assert.equal(options.cloudPath, cloudPath);
            assert.ok(!Object.hasOwn(options, 'cloudPathAsRealPath'));
            assert.ok(options.fileContent instanceof ReadStream);
            assert.ok((await buffer(options.fileContent)).length > 0);
          } else {
            assert.deepEqual(options, { cloudPath, fileContent: __filename, cloudPathAsRealPath: true });
          }
          return { fileID };
        },
      },
    });
    assert.equal(await storage.uploadDiff(path.relative(process.cwd(), __filename), cloudPath), fileID);
    assert.deepEqual(storage.getExpectedFileRef(cloudPath), { file_id: fileID, file_domain: '' });
    assert.equal(storage.isManagedFile({ file_id: fileID }), true);
  });
}

test('七牛扩展存储仍要求可信域名和匹配的签名路径', async (t) => {
  const domain = 'storage.example.test';
  const previous = process.env.WGT_RELEASE_QINIU_DOMAINS;
  t.after(() => {
    if (previous === undefined) delete process.env.WGT_RELEASE_QINIU_DOMAINS;
    else process.env.WGT_RELEASE_QINIU_DOMAINS = previous;
  });
  const record = { file_id: 'qiniu://bucket/full.wgt', file_domain: domain, url: 'https://' + domain + '/full.wgt' };
  const tempFileURL = record.url + '?signature=fresh';
  const storage = createStorageAdapter({
    spaceInfo: { provider: 'alipay', spaceId },
    cloud: {
      getExtStorageManager(options) {
        assert.deepEqual(options, { provider: 'qiniu', domain });
        return { async getTempFileURL({ fileList }) {
          assert.deepEqual(fileList, [record.file_id]);
          return { fileList: [{ tempFileURL }] };
        } };
      },
    },
  });
  assert.equal(storage.isManagedFile({ file_id: record.file_id }), false);
  assert.equal(storage.isManagedFile({ ...record, file_id: record.url }), true);
  process.env.WGT_RELEASE_QINIU_DOMAINS = 'other.example.test';
  await assert.rejects(storage.resolveSource(record), /未配置为可信/);
  process.env.WGT_RELEASE_QINIU_DOMAINS = domain;
  await assert.rejects(storage.resolveSource({ ...record, url: record.url + '.other' }), /扩展存储文件不一致/);
  assert.equal(await storage.resolveSource(record), tempFileURL);
});
