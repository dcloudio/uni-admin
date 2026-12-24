'use strict';

const { createHash, createHmac } = require('node:crypto');
const { Readable } = require('node:stream');

const versionTable = 'opendb-app-versions';
const draft = {
  _id: 'draft', appid: 'release-test', type: 'wgt', is_vapor: true,
  platform: ['Android'], version: '2.1.7', stable_publish: false,
  url: 'https://storage.example.test/full.wgt', sha256: 'a'.repeat(64),
};
const base = { ...draft, _id: 'base', is_vapor: false, isVapor: true, version: '2.1.6', stable_publish: true };
const spaceId = process.env.UNICLOUD_TEST_SPACE_ID || 'test-space';
const alipay = process.env.UNICLOUD_TEST_PROVIDER === 'alipay';
const origin = alipay ? 'cloud://' + spaceId : 'https://' + spaceId + '.cdn.bspapp.com';
const original = { ...draft, _id: 'original', url: origin + '/base.wgt', file_id: origin + '/base.wgt' };
const target = {
  ...draft, _id: 'target', version: '2.1.8', url: origin + '/target.wgt', file_id: origin + '/target.wgt',
  sha256: 'b'.repeat(64), wgt_published_at: 1,
  wgt_diff: {
    protocol: 1, base_version_id: original._id, base_version: original.version,
    base_sha256: original.sha256, target_sha256: 'b'.repeat(64),
    file_id: origin + '/old.wgt', url: origin + '/old.wgt', file_domain: '', sha256: 'c'.repeat(64), size: 100,
  },
};
const onlineTarget = { ...target, stable_publish: true };
const rebuild = { id: target._id, generateDiff: true, baseVersionId: original._id, requestId: 'rebuild' };

function downloadURL(fileID, signature = 'mock') {
  return alipay ? 'https://storage.example.test' + new URL(fileID).pathname + '?signature=' + signature : fileID;
}

function mockFileURLs() {
  const requests = [];
  uniCloudTest.mock('getTempFileURL', ({ fileList }) => {
    requests.push(...fileList);
    return { fileList: fileList.map((fileID) => ({ fileID, tempFileURL: downloadURL(fileID) })) };
  });
  return requests;
}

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

test.each([
  ['下线后重新上线', target, null],
  ['其他版本在线', target, base],
  ['原地重制', onlineTarget, onlineTarget],
  ['原基准仍在线', target, { ...original, stable_publish: true }],
])('%s时重新下载原基准，不复用旧产物，失败不清理', async (_, record, online) => {
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [record] })
    .mockResolvedValueOnce({ data: [{ wgt_release: { version_id: online?._id || null, revision: 1 } }] });
  if (online) versions.get.mockResolvedValueOnce({ data: [online] });
  versions.get.mockResolvedValue({ data: [original] });
  mockFileURLs();
  const downloads = [];
  uniCloudTest.mockRequest((url) => {
    downloads.push(url);
    throw new Error('模拟下载失败');
  });
  const params = record.stable_publish ? { ...rebuild, rebuildOnly: true } : rebuild;
  const result = await call('publishWgtVersion', params, 'UPDATE_OPENDB_APP_VERSIONS');
  expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining('模拟下载失败') });
  expect(downloads).toEqual([downloadURL(original.file_id)]);
  expect(versions.update).not.toHaveBeenCalled();
  expect(versions.add).not.toHaveBeenCalled();
});

test.each([
  ['基准被删除', null],
  ['同版本同摘要的其他基准', { ...original, _id: 'other' }, {}, '必须使用原基准版本'],
  ['基准全量被替换', { ...original, sha256: 'd'.repeat(64) }],
  ['基准跨应用', { ...original, appid: 'other' }],
  ['基准跨平台', { ...original, platform: ['iOS'] }],
  ['基准多平台', { ...original, platform: ['Android', 'iOS'] }],
  ['基准非蒸汽', { ...original, is_vapor: false }],
  ['基准版本号变化', { ...original, version: '2.1.6' }],
  ['基准版本不低于目标', { ...original, version: target.version }, { base_version: target.version }],
  ['目标摘要不符', original, { target_sha256: original.sha256 }, '原差量与目标全量包不匹配'],
])('拒绝重制：%s', async (_, source, overrides, message = '原基准版本不可用') => {
  const versions = uniCloudTest.db.collection(versionTable);
  const wgt_diff = { ...target.wgt_diff, ...overrides };
  versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [{ ...target, wgt_diff }] })
    .mockResolvedValueOnce({ data: [{ wgt_release: { version_id: null, revision: 2 } }] })
    .mockResolvedValue({ data: source ? [source] : [] });
  const params = { ...rebuild, baseVersionId: source?._id || original._id };
  const result = await call('publishWgtVersion', params, 'UPDATE_OPENDB_APP_VERSIONS');
  expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining(message) });
  expect(versions.update).not.toHaveBeenCalled();
  expect(versions.add).not.toHaveBeenCalled();
});

test('按原基准重制也不能替换更高的线上版本', async () => {
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [target] })
    .mockResolvedValueOnce({ data: [{ wgt_release: { version_id: base._id, revision: 3 } }] })
    .mockResolvedValueOnce({ data: [{ ...base, version: '2.1.9' }] }).mockResolvedValue({ data: [original] });
  const result = await call('publishWgtVersion', rebuild, 'UPDATE_OPENDB_APP_VERSIONS');
  expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining('大于当前上线版本') });
  expect(versions.update).not.toHaveBeenCalled();
  expect(versions.add).not.toHaveBeenCalled();
});

test('原地重制拒绝已下线、非 head 或无差量的目标', async () => {
  const versions = uniCloudTest.db.collection(versionTable);
  for (const record of [target, onlineTarget, { ...onlineTarget, wgt_diff: null }]) {
    versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [record] })
      .mockResolvedValue({ data: [] });
    if (record === onlineTarget) versions.get.mockResolvedValueOnce({ data: [{ wgt_release: { version_id: null, revision: 2 } }] });
    const result = await call('publishWgtVersion', { ...rebuild, rebuildOnly: true }, 'UPDATE_OPENDB_APP_VERSIONS');
    expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining('当前上线') });
  }
  expect(versions.update).not.toHaveBeenCalled();
  expect(versions.add).not.toHaveBeenCalled();
});

test('重制必须显式指定非自身的基准并开启制包，rebuildOnly 只接受布尔值', async () => {
  for (const options of [{ baseVersionId: undefined }, { baseVersionId: target._id }, { generateDiff: false }, { rebuildOnly: 'true' }]) {
    const result = await call('publishWgtVersion', { ...rebuild, rebuildOnly: true, ...options }, 'UPDATE_OPENDB_APP_VERSIONS');
    expect(result.success).toBe(false);
  }
  expect(uniCloudTest.db.collection(versionTable).get).not.toHaveBeenCalled();
});

test.each([
  ['基准', (fileID) => fileID],
  ['目标', (fileID) => downloadURL(fileID, 'expired')],
])('当前空间的全量包通过来源校验，%s摘要不符时保留旧版且不登记上传', async (mismatch, storedURL) => {
  const baseID = origin + '/base.wgt';
  const targetID = origin + '/target.wgt';
  const content = Buffer.from('fixture-package');
  const sha256 = mismatch === '目标' ? createHash('sha256').update(content).digest('hex') : base.sha256;
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] });
  versions.get.mockResolvedValueOnce({ data: [{ ...draft, file_id: targetID, url: storedURL(targetID) }] });
  versions.get.mockResolvedValueOnce({ data: [] });
  versions.get.mockResolvedValueOnce({ data: [{ ...base, file_id: baseID, url: storedURL(baseID), sha256 }] });
  const requests = mockFileURLs();
  const downloads = [];
  uniCloudTest.mockRequest((url, options) => {
    downloads.push([url, options.followRedirect]);
    const res = Readable.from([content]);
    res.complete = true;
    return { status: 200, res, headers: { 'Content-Length': String(content.length) } };
  });

  const result = await call('publishWgtVersion', { id: draft._id, generateDiff: true, baseVersionId: base._id, requestId: 'hash-mismatch' }, 'UPDATE_OPENDB_APP_VERSIONS');
  expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining(mismatch + '全量包 SHA256 不匹配') });
  expect(requests).toEqual(alipay ? [baseID, targetID] : []);
  const expected = mismatch === '目标' ? [baseID, targetID] : [baseID];
  expect(downloads).toEqual(expected.map((fileID) => [downloadURL(fileID), false]));
  expect(versions.update).not.toHaveBeenCalled();
  expect(versions.add).toHaveBeenCalledTimes(1);
});

test.each([
  ['其他空间', origin + '-other/base.wgt', '当前服务空间'],
  ['空路径', origin + '/', '当前服务空间'],
  ['地址不一致', original.file_id, '文件不一致', target.url],
])('拒绝无效的基准来源：%s', async (_, fileID, message, url = fileID) => {
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: [target] })
    .mockResolvedValueOnce({ data: [{ wgt_release: { version_id: null, revision: 1 } }] })
    .mockResolvedValue({ data: [{ ...original, file_id: fileID, url }] });
  const requests = mockFileURLs();
  const result = await call('publishWgtVersion', rebuild, 'UPDATE_OPENDB_APP_VERSIONS');
  expect(result).toMatchObject({ success: false, errMsg: expect.stringContaining(message) });
  expect(requests).not.toContain(fileID);
  expect(versions.update).not.toHaveBeenCalled();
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

test('旧差量发布回执兼容普通重试，不可用于原地重制', async () => {
  const saved = { success: true, id: target._id, wgt_diff: target.wgt_diff };
  const versions = uniCloudTest.db.collection(versionTable);
  versions.get.mockResolvedValue({ data: [{ wgt_release: { intent: '[true,"original"]', result: saved } }] });
  expect(await call('publishWgtVersion', { ...rebuild, rebuildOnly: false }, 'UPDATE_OPENDB_APP_VERSIONS')).toEqual(saved);
  expect(await call('publishWgtVersion', { ...rebuild, rebuildOnly: true }, 'UPDATE_OPENDB_APP_VERSIONS'))
    .toMatchObject({ success: false, errMsg: expect.stringContaining('其他发布意图') });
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
