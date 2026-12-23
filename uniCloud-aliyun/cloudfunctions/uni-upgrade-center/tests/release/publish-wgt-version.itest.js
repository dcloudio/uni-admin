'use strict';

const { createHash, randomUUID } = require('node:crypto');

const token = process.env.WGT_RELEASE_TEST_TOKEN;
const versions = 'opendb-app-versions';
const platform = 'Android';

function key(prefix, ...parts) {
  return 'wgt-release-' + prefix + '-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function call(action, params) {
  return uniCloudTest.callFunction('uni-upgrade-center', { action, params, uniIdToken: token });
}

async function fixture(run) {
  const appid = 'release-test-' + randomUUID();
  const ids = ['2.1.6', '2.1.7', '2.1.8'].map((version) => appid + '-' + version);
  const requestIds = ids.map((_, index) => 'release-' + index);
  const params = (index, extra) => ({ id: ids[index], requestId: requestIds[index], generateDiff: false, ...extra });
  try {
    await uniCloudTest.seed(async (db) => {
      for (const [index, version] of ['2.1.6', '2.1.7', '2.1.8'].entries()) {
        await db.collection(versions).add({
          _id: ids[index], appid, platform: [platform], version, type: 'wgt', is_vapor: true, stable_publish: false,
          url: 'https://example.test/' + ids[index] + '.wgt', sha256: 'a'.repeat(64),
          uni_platform: 'app', create_env: 'upgrade-center',
        });
      }
    });
    await run({ appid, ids, params });
  } finally {
    await uniCloudTest.cleanup(async (db) => {
      for (const [index, id] of ids.entries()) {
        await db.collection(versions).doc(key('publish', id, requestIds[index])).remove();
        await db.collection(versions).doc(id).remove();
      }
      await db.collection(versions).doc(key('publish', ids[1], 'republish')).remove();
      await db.collection(versions).doc(key('head', appid, platform)).remove();
    });
  }
}

test.skipIf(!token)('首发与换版在事务中切换，下线后可取回回执，重新上线保留原差量', async () => {
  await fixture(async ({ appid, ids, params }) => {
    expect(await call('getWgtDiffBase', { appid, platform })).toEqual({ success: true, base: null });
    expect(await call('publishWgtVersion', params(0))).toEqual({ success: true, id: ids[0] });
    const result = await call('publishWgtVersion', params(1));
    expect(result).toEqual({ success: true, id: ids[1] });
    const url = 'https://example.test/' + ids[1] + '-diff.wgt';
    const diff = {
      protocol: 1, base_version_id: ids[0], base_version: '2.1.6', base_sha256: 'a'.repeat(64), target_sha256: 'a'.repeat(64),
      file_id: url, url, file_domain: '', sha256: 'b'.repeat(64), size: 100,
    };
    await uniCloudTest.seed(async (db) => {
      const { data: [previous] } = await db.collection(versions).doc(ids[0]).get();
      const { data: [current] } = await db.collection(versions).doc(ids[1]).get();
      expect(previous).toMatchObject({ stable_publish: false, wgt_published_at: expect.any(Number) });
      expect(current).toMatchObject({ stable_publish: true, wgt_published_at: expect.any(Number), url: 'https://example.test/' + ids[1] + '.wgt' });
      await db.collection(versions).doc(ids[1]).update({ wgt_diff: diff });
    });
    expect(await call('unpublishWgtVersion', { id: ids[1] })).toEqual({ success: true });
    expect(await call('publishWgtVersion', params(1))).toEqual(result);
    expect(await call('getWgtDiffBase', { appid, platform })).toEqual({ success: true, base: null });
    expect(await call('publishWgtVersion', params(1, { requestId: 'republish' }))).toEqual(result);
    expect(await call('getWgtDiffBase', { appid, platform })).toEqual({ success: true, base: { _id: ids[1], version: '2.1.7' } });
    await uniCloudTest.seed(async (db) => {
      const { data: [current] } = await db.collection(versions).doc(ids[1]).get();
      expect(current).toMatchObject({ stable_publish: true, url: 'https://example.test/' + ids[1] + '.wgt', wgt_diff: diff });
      const { data } = await db.collection(versions).where({ 'wgt_release.files.file_id': url }).get();
      expect(data).toEqual([]);
    });
  });
});

test.skipIf(!token)('制包前失败保留旧版和草稿，改为全量发布后可成功切换', async () => {
  await fixture(async ({ appid, ids, params }) => {
    expect(await call('publishWgtVersion', params(0))).toEqual({ success: true, id: ids[0] });
    expect(await call('publishWgtVersion', params(1, { generateDiff: true, baseVersionId: ids[0] })))
      .toMatchObject({ success: false, errMsg: expect.stringContaining('云存储全量包') });
    expect(await call('getWgtDiffBase', { appid, platform })).toEqual({ success: true, base: { _id: ids[0], version: '2.1.6' } });
    await uniCloudTest.seed(async (db) => {
      const { data: [current] } = await db.collection(versions).doc(ids[1]).get();
      expect(current.stable_publish).toBe(false);
      expect(current.wgt_diff).toBeUndefined();
    });
    expect(await call('publishWgtVersion', params(1))).toEqual({ success: true, id: ids[1] });
  });
});

test.skipIf(!token)('目标写冲突回滚旧版下线，释放事务后可重试同一请求', async () => {
  await fixture(async ({ appid, ids, params }) => {
    expect(await call('publishWgtVersion', params(0))).toEqual({ success: true, id: ids[0] });
    let lock;
    try {
      await uniCloudTest.seed(async (db) => {
        lock = await db.startTransaction();
        await lock.collection(versions).doc(ids[1]).update({ title: '正在编辑草稿' });
      });
      expect(await call('publishWgtVersion', params(1))).toMatchObject({ success: false });
    } finally {
      if (lock) await lock.rollback();
    }
    expect(await call('getWgtDiffBase', { appid, platform })).toEqual({ success: true, base: { _id: ids[0], version: '2.1.6' } });
    await uniCloudTest.seed(async (db) => {
      const { data: [previous] } = await db.collection(versions).doc(ids[0]).get();
      const { data: [draft] } = await db.collection(versions).doc(ids[1]).get();
      expect(previous.stable_publish).toBe(true);
      expect(draft.stable_publish).toBe(false);
    });
    expect(await call('publishWgtVersion', params(1))).toEqual({ success: true, id: ids[1] });
  });
}, 15000);
