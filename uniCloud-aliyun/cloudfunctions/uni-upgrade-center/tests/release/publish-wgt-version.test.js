'use strict';

const { createHmac } = require('node:crypto');
const { Readable } = require('node:stream');

const versionTable = 'opendb-app-versions';
const draft = {
  _id: 'draft', appid: 'release-test', type: 'wgt', is_vapor: true,
  platform: ['Android'], version: '2.1.7', stable_publish: false,
  url: 'https://storage.example.test/full.wgt', sha256: 'a'.repeat(64),
};
const base = { ...draft, _id: 'base', is_vapor: false, isVapor: true, version: '2.1.6', stable_publish: true };

function call(action, params, permission) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { uid: 'release-test-admin', role: ['release-manager'], permission: [permission], iat: now,
    exp: now + 7200, uniIdVersion: '1.0.19' };
  const body = [{ alg: 'HS256', typ: 'JWT' }, claims].map((value) => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  // Fixture secret from the repository's default local uni-id configuration.
  const signature = createHmac('sha256', 'tokenSecret-demo').update(body).digest('base64url');
  return uniCloudTest.callFunction('uni-upgrade-center', { action, params, uniIdToken: `${body}.${signature}` });
}

test('基准查询兼容历史标记且不创建发布状态', async () => {
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValue({ data: [base] });
  const result = await call('getWgtDiffBase', { appid: base.appid, platform: 'Android' }, 'READ_OPENDB_APP_VERSIONS');
  expect(result).toEqual({ success: true, base: { _id: base._id, version: base.version } });
  expect(versions.add).not.toHaveBeenCalled();
});

test('Harmony 只接受同平台单选蒸汽基准', async () => {
  const versions = uniCloudTest.db.collection(versionTable);
  const params = { appid: base.appid, platform: 'Harmony' };
  for (const platform of [['Harmony'], ['Android'], ['Harmony', 'iOS']]) {
    versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [{ ...base, platform }] });
    const result = await call('getWgtDiffBase', params, 'READ_OPENDB_APP_VERSIONS');
    if (platform.length === 1 && platform[0] === 'Harmony') {
      expect(result).toEqual({ success: true, base: { _id: base._id, version: base.version } });
    } else {
      expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining('历史上线记录有冲突') });
    }
  }
  expect(versions.add).not.toHaveBeenCalled();
});

test('基准变化时保留草稿和当前线上版本', async () => {
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [draft] })
    .mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [base] });
  const result = await call('publishWgtVersion', { id: draft._id, generateDiff: true, baseVersionId: 'old-base', requestId: 'stale' }, 'UPDATE_OPENDB_APP_VERSIONS');
  expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining('基准版本已变化') });
  expect(versions.update).not.toHaveBeenCalled();
  expect(versions.add).toHaveBeenCalledTimes(1);
});

test('制包下载的基准全量摘要不符时保留旧版且不登记上传', async () => {
  const origin = 'https://' + (process.env.UNICLOUD_TEST_SPACE_ID || 'test-space') + '.cdn.bspapp.com';
  const baseURL = origin + '/base.wgt';
  const targetURL = origin + '/target.wgt';
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] });
  versions.get.mockResolvedValueOnce({ data: [{ ...draft, file_id: targetURL, url: targetURL }] });
  versions.get.mockResolvedValueOnce({ data: [] });
  versions.get.mockResolvedValueOnce({ data: [{ ...base, file_id: baseURL, url: baseURL }] });
  const downloads = [];
  const content = Buffer.from('fixture-package');
  uniCloudTest.mockRequest((url, options) => {
    downloads.push([url, options.followRedirect]);
    const res = Readable.from([content]);
    res.complete = true;
    return { status: 200, res, headers: { 'Content-Length': String(content.length) } };
  });

  const result = await call('publishWgtVersion', { id: draft._id, generateDiff: true, baseVersionId: base._id, requestId: 'hash-mismatch' }, 'UPDATE_OPENDB_APP_VERSIONS');
  expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining('基准全量包 SHA256 不匹配') });
  expect(downloads).toEqual([[baseURL, false]]);
  expect(versions.update).not.toHaveBeenCalled();
  expect(versions.add).toHaveBeenCalledTimes(1);
});

test('同 requestId 读取既有成功回执，无需重新读取版本或制包', async () => {
  const saved = { success: true, id: draft._id };
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValue({ data: [{ wgt_release: { intent: '[false,null]', result: saved } }] });
  const params = { id: draft._id, generateDiff: false, requestId: 'completed-first-release' };
  expect(await call('publishWgtVersion', params, 'UPDATE_OPENDB_APP_VERSIONS')).toEqual(saved);
  expect(await call('publishWgtVersion', params, 'UPDATE_OPENDB_APP_VERSIONS')).toEqual(saved);
  expect(versions.get).toHaveBeenCalledTimes(2);
  expect(versions.add).not.toHaveBeenCalled();
});

for (const [label, target] of [
  ['旧版本重新上线', { ...draft, wgt_published_at: 1 }],
  ['Harmony 蒸汽草稿全量首发', { ...draft, platform: ['Harmony'] }],
]) {
  test(`${label}使用版本表保存发布状态`, () => checkReleaseHead(target));
}

async function checkReleaseHead(target) {
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ data: [target] }).mockResolvedValue({ data: [] });
  versions.add.mockRejectedValueOnce(new Error('保存发布状态失败'));

  const result = await call('publishWgtVersion', {
    id: target._id, generateDiff: false, requestId: 'full-release',
  }, 'UPDATE_OPENDB_APP_VERSIONS');

  expect(result).toEqual({ success: false, errMsg: '保存发布状态失败' });
  expect(versions.add).toHaveBeenCalledWith(expect.objectContaining({
    data: { _id: expect.stringMatching(/^wgt-release-head-/), wgt_release: { revision: 0, version_id: null } },
  }));
  expect(versions.update).not.toHaveBeenCalled();
}

test('清理失败保留文件，重试时保留其他版本仍引用的文件', async () => {
  const file = { file_id: 'qiniu://public/release-test.wgt', file_domain: 'storage.example.test' };
  const shared = { ...file, file_id: 'qiniu://public/shared-test.wgt' };
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [{ _id: 'wgt-release-cleanup-test', wgt_release: { files: [file, shared] } }] })
    .mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [base] });
  const deleted = [];
  let failed = true;
  uniCloudTest.mock('getExtStorageManager', () => ({
    async deleteFile({ fileList }) {
      deleted.push(...fileList);
      if (failed) return { fileList: [{ fileID: fileList[0], code: 'TEMPORARY_ERROR', message: '存储暂不可用' }] };
      return { fileList: fileList.map((fileID) => ({ fileID, status: 'SUCCESS' })) };
    },
  }));

  expect(await call('cleanupWgtReleaseFiles', {}, 'DELETE_OPENDB_APP_VERSIONS')).toEqual({ success: true, cleanupPending: true });
  expect(versions.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ 'wgt_release.files': [file] }),
  }));
  failed = false;
  versions.get.mockResolvedValueOnce({ data: [{ _id: 'wgt-release-cleanup-test', wgt_release: { files: [file] } }] });
  expect(await call('cleanupWgtReleaseFiles', {}, 'DELETE_OPENDB_APP_VERSIONS')).toEqual({ success: true, cleanupPending: false });
  expect(deleted).toEqual([file.file_id, file.file_id]);
});
