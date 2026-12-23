'use strict';

const { createHash, randomUUID } = require('crypto');
const { buildFromSources, compareVersions, validateParams } = require('./build-wgt-diff');

const versions = 'opendb-app-versions';
const sha256 = /^[a-f0-9]{64}$/i;
const cleanupDelay = 5 * 60 * 1000; // 必须长于云函数超时，避免清理仍在上传的产物。
const cleanupBatch = 5;

function key(prefix, ...parts) {
  return 'wgt-release-' + prefix + '-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function validId(value) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 128;
}

function isVapor(record) {
  return record?.type === 'wgt' && (record.is_vapor === true || record.isVapor === true);
}

function validVersion(version) {
  return typeof version === 'string' && version.length <= 128 && /^\d+(?:\.\d+)*$/.test(version);
}

function matches(record, appid, platform) {
  return isVapor(record) && record.appid === appid && Array.isArray(record.platform)
    && record.platform.length === 1 && record.platform[0] === platform;
}

function releaseCoordinates(record) {
  if (!isVapor(record) || !Array.isArray(record.platform) || record.platform.length !== 1) {
    throw new Error('记录必须为单平台蒸汽 WGT');
  }
  const coordinates = { appid: record.appid, platform: record.platform[0] };
  validateParams(coordinates);
  return coordinates;
}

function packageIdentity(record) {
  return JSON.stringify([record._id, record.version, record.url, record.file_id, record.file_domain, record.sha256]);
}

async function read(db, id) {
  const { data } = await db.collection(versions).doc(id).get();
  return Array.isArray(data) ? data[0] : data;
}

async function readRelease(db, id) {
  const record = await read(db, id);
  return record?.wgt_release;
}

async function transact(db, run) {
  const tx = await db.startTransaction();
  try {
    const result = await run(tx);
    await tx.commit();
    return result;
  } catch (error) {
    await tx.rollback().catch(() => {});
    throw error;
  }
}

async function readHead(db, appid, platform, initialize = false) {
  validateParams({ appid, platform });
  const id = key('head', appid, platform);
  const existing = await readRelease(db, id);
  if (existing) {
    const base = existing.version_id ? await read(db, existing.version_id) : null;
    if (existing.version_id && (!matches(base, appid, platform) || base.stable_publish !== true)) {
      throw new Error('上线状态已变化，请刷新后重试');
    }
    return { head: { _id: id, ...existing }, base };
  }

  const command = db.command;
  const { data } = await db.collection(versions).where(command.and([
    { appid, platform, type: 'wgt', stable_publish: true },
    command.or([{ is_vapor: true }, { isVapor: true }]),
  ])).limit(2).get();
  if (data.length > 1 || (data[0] && !matches(data[0], appid, platform))) {
    throw new Error('历史上线记录有冲突，请先处理该平台的蒸汽 WGT 上线状态');
  }
  if (!initialize) return { base: data[0] || null };
  const state = { revision: 0, version_id: data[0]?._id || null };
  try {
    // 只插入，不覆盖，并发首发必须争用同一条记录。
    await db.collection(versions).add({ _id: id, wgt_release: state });
  } catch (error) {
    if (!await readRelease(db, id)) throw error;
    return readHead(db, appid, platform);
  }
  return { head: { _id: id, ...state }, base: data[0] || null };
}

function packageURL(value) {
  let url;
  if (typeof value === 'string' && value.length <= 8192) {
    try { url = new URL(value); } catch (_) {}
  }
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('全量 WGT 下载地址无效');
  }
  return url;
}

function builtinOrigins(spaceInfo) {
  const id = spaceInfo?.spaceId;
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,63}$/.test(id)) return [];
  const ids = spaceInfo.useOldSpaceId ? [id, 'mp-' + id] : [id];
  return ids.map((id) => 'https://' + id + '.cdn.bspapp.com');
}

function managedFile(file, spaceInfo) {
  const { file_id: fileID, file_domain: domain = '' } = file;
  if (typeof fileID !== 'string' || fileID.length > 8192) return false;
  if (domain && (typeof domain !== 'string' || !/^[a-z0-9.-]+$/.test(domain))) return false;
  if (domain && /^qiniu:\/\/[^?#\s\\]+$/.test(fileID)) return true;
  try {
    const url = packageURL(fileID);
    if (url.search || url.hash || url.pathname === '/') return false;
    return domain ? url.origin === 'https://' + domain : builtinOrigins(spaceInfo).includes(url.origin);
  } catch (_) {
    return false;
  }
}

async function releaseSource(record, { cloud, spaceInfo }) {
  const domain = record.file_domain || '';
  if (!managedFile(record, spaceInfo)) throw new Error('制作差量需要当前服务空间的云存储全量包');
  const reference = packageURL(record.url);
  if (!domain) {
    const source = packageURL(record.file_id);
    if (reference.href !== source.href) throw new Error('全量下载地址与云存储文件不一致');
    return source.href;
  }
  const configured = (process.env.WGT_RELEASE_QINIU_DOMAINS || '').split(',').map((item) => item.trim());
  if (!configured.includes(domain) || reference.origin !== 'https://' + domain) {
    throw new Error('扩展存储域名未配置为可信的差量来源');
  }
  const { fileList } = await cloud.getExtStorageManager({ provider: 'qiniu', domain })
    .getTempFileURL({ fileList: [record.file_id] });
  const source = packageURL(fileList?.[0]?.tempFileURL);
  if (source.origin !== reference.origin || source.pathname !== reference.pathname) {
    throw new Error('全量下载地址与扩展存储文件不一致');
  }
  return source.href;
}

function fileRefs(record) {
  const obsolete = Array.isArray(record.obsolete_file_ids) ? record.obsolete_file_ids : [];
  const files = [record, record.wgt_diff, ...obsolete];
  const unique = new Map();
  for (const file of files) {
    if (typeof file?.file_id !== 'string' || !file.file_id) continue;
    const ref = { file_id: file.file_id, file_domain: file.file_domain || '' };
    unique.set(JSON.stringify(ref), ref);
  }
  return [...unique.values()];
}

function cleanupTask(files, cleanupAfter = Date.now()) {
  return { files, cleanup_after: cleanupAfter };
}

async function hasFileReference(db, fileID, domain, includeObsolete) {
  const command = db.command;
  const domainQuery = domain || command.in(['', null]);
  const conditions = [
    { file_id: fileID, file_domain: domainQuery },
    { 'wgt_diff.file_id': fileID, 'wgt_diff.file_domain': domainQuery },
  ];
  if (!domain) conditions.push({ url: fileID });
  if (includeObsolete) conditions.push({ obsolete_file_ids: command.elemMatch({ file_id: fileID, file_domain: domainQuery }) });
  const { data } = await db.collection(versions).where(command.or(conditions)).limit(1).get();
  return data.length > 0;
}

async function cleanupTaskFiles(id, task, { db, cloud, spaceInfo }) {
  const doc = db.collection(versions).doc(id);
  const files = task.files.slice(cleanupBatch);
  for (const file of task.files.slice(0, cleanupBatch)) {
    const { file_id: fileID, file_domain: domain } = file;
    try {
      if (!managedFile(file, spaceInfo) || await hasFileReference(db, fileID, domain, true)) continue;
      const storage = domain ? cloud.getExtStorageManager({ provider: 'qiniu', domain }) : cloud;
      const result = await storage.deleteFile({ fileList: [fileID] });
      const item = result?.fileList?.[0];
      const outcome = item?.errCode || item?.code || item?.status;
      if (!item || result.errCode || ![undefined, 0, '0', 'SUCCESS', 'NoSuchKey', 612, '612'].includes(outcome)) {
        throw new Error(item?.errMsg || item?.message || result?.errMsg || '存储未确认文件删除');
      }
    } catch (error) {
      files.push(file);
      console.error('清理 WGT 文件失败：', fileID, error.message || error);
    }
  }
  if (files.length) await doc.update({ 'wgt_release.files': files, 'wgt_release.cleanup_after': Date.now() });
  else await doc.remove();
  return files.length > 0;
}

function receiptResult(receipt, intent) {
  if (receipt.intent !== intent) throw new Error('requestId 已用于其他发布意图');
  return receipt.result;
}

async function publishWgtVersion({ id, generateDiff, baseVersionId, requestId, rebuildOnly = false }, dependencies) {
  if (!validId(id) || !validId(requestId) || typeof generateDiff !== 'boolean'
    || typeof rebuildOnly !== 'boolean' || (rebuildOnly && !generateDiff)
    || ((generateDiff || baseVersionId !== undefined) && !validId(baseVersionId))) throw new Error('发布参数无效');
  if (generateDiff && baseVersionId === id) throw new Error('不能以目标版本自身作为差量基准');
  const { db, cloud, spaceInfo } = dependencies;
  const receiptId = key('publish', id, requestId);
  const intent = JSON.stringify(rebuildOnly ? [true, baseVersionId, true] : [generateDiff, generateDiff ? baseVersionId : null]);
  const receipt = await readRelease(db, receiptId);
  if (receipt) return receiptResult(receipt, intent);

  let attemptId;
  let diff;
  try {
    const target = await read(db, id);
    const { appid, platform } = releaseCoordinates(target);
    if (rebuildOnly && (target.stable_publish !== true || !target.wgt_diff)) throw new Error('仅可原地重制当前上线版本的已有差量包');
    if (!rebuildOnly && target.stable_publish === true) throw new Error('该版本已上线');
    if (!validVersion(target.version) || typeof target.sha256 !== 'string' || !sha256.test(target.sha256)) {
      throw new Error('目标版本号或全量包 SHA256 无效');
    }
    packageURL(target.url);

    const { head, base: online } = await readHead(db, appid, platform, true);
    if (rebuildOnly && head.version_id !== id) throw new Error('目标不是当前上线版本，请刷新后重试');
    if (!rebuildOnly && online && (!validVersion(online.version) || compareVersions(target.version, online.version) <= 0)) {
      throw new Error('目标版本必须大于当前上线版本');
    }
    let base;
    if (generateDiff) {
      const saved = target.wgt_diff;
      if (saved) {
        if (saved.base_version_id !== baseVersionId) throw new Error('重制差量必须使用原基准版本');
        if (saved.protocol !== 1 || saved.target_sha256 !== target.sha256.toLowerCase()) throw new Error('原差量与目标全量包不匹配');
        // 原基准可以已下线，但不能换成其他历史版本或替换过的全量包。
        base = online?._id === baseVersionId ? online : await read(db, baseVersionId);
        if (!matches(base, appid, platform) || base._id !== baseVersionId || !validVersion(base.version)
          || base.version !== saved.base_version || compareVersions(target.version, base.version) <= 0
          || typeof base.sha256 !== 'string' || base.sha256.toLowerCase() !== saved.base_sha256) {
          throw new Error('原基准版本不可用或已变化，无法重制差量包');
        }
      } else {
        if (online?._id !== baseVersionId) throw new Error('基准版本已变化，请刷新后重新提交');
        base = online;
      }
      if (typeof base.sha256 !== 'string' || !sha256.test(base.sha256)) throw new Error('基准全量包 SHA256 无效');
      const [baseURL, targetURL] = await Promise.all([releaseSource(base, dependencies), releaseSource(target, dependencies)]);
      const origins = builtinOrigins(spaceInfo);
      if (!origins.length) throw new Error('无法确定当前服务空间的差量存储地址');
      const buildId = 'wgt-release-build-' + randomUUID();
      const cloudPath = 'upgrade-diff/' + appid + '/' + buildId + '/diff.wgt';
      const files = origins.map((origin) => ({ file_id: origin + '/' + cloudPath, file_domain: '' }));
      const artifact = await buildFromSources({ appid, platform, base, target, baseURL, targetURL }, {
        cloud, cloudPath,
        beforeUpload: async () => {
          await db.collection(versions).add({ _id: buildId, wgt_release: cleanupTask(files, Date.now() + cleanupDelay) });
          attemptId = buildId;
        },
        getFileTempURL: (fileID) => {
          if (!managedFile({ file_id: fileID }, spaceInfo)) throw new Error('差量文件未上传到当前服务空间');
          return fileID;
        },
        onUploaded: (fileID) => db.collection(versions).doc(buildId).update({
          'wgt_release.files': [{ file_id: fileID, file_domain: '' }],
        }),
      });
      diff = {
        protocol: 1, base_version_id: base._id, base_version: base.version,
        base_sha256: base.sha256.toLowerCase(), target_sha256: target.sha256.toLowerCase(),
        file_id: artifact.fileID, url: artifact.url, file_domain: '', sha256: artifact.sha256, size: artifact.size,
      };
    }

    return await transact(db, async (tx) => {
      const committed = await readRelease(tx, receiptId);
      if (committed) {
        if (attemptId) await tx.collection(versions).doc(attemptId).update({ 'wgt_release.cleanup_after': Date.now() });
        return receiptResult(committed, intent);
      }
      const currentHead = await readRelease(tx, head._id);
      if (currentHead?.revision !== head.revision || currentHead.version_id !== head.version_id) {
        throw new Error('基准版本已变化，请刷新后重新提交');
      }
      const current = await read(tx, id);
      if (!matches(current, appid, platform) || (current.stable_publish === true) !== rebuildOnly
        || packageIdentity(current) !== packageIdentity(target)
        || (generateDiff && JSON.stringify(current.wgt_diff) !== JSON.stringify(target.wgt_diff))) {
        throw new Error('目标版本已变化，请刷新后重新提交');
      }
      if (base && base._id !== online?._id) {
        const original = await read(tx, base._id);
        if (!matches(original, appid, platform) || packageIdentity(original) !== packageIdentity(base)) {
          throw new Error('原基准版本不可用或已变化，无法重制差量包');
        }
      }
      if (!rebuildOnly && online) {
        const previous = await read(tx, online._id);
        if (!matches(previous, appid, platform) || previous.stable_publish !== true || packageIdentity(previous) !== packageIdentity(online)) {
          throw new Error('基准版本已变化，请刷新后重新提交');
        }
        await tx.collection(versions).doc(online._id).update({ stable_publish: false, wgt_published_at: previous.wgt_published_at || Date.now() });
      }
      if (attemptId) {
        const pending = await readRelease(tx, attemptId);
        if (!pending || pending.cleanup_after <= Date.now()) throw new Error('差量制包已超时，请重试');
        await tx.collection(versions).doc(attemptId).remove();
      }
      const update = rebuildOnly ? {} : { stable_publish: true, wgt_published_at: current.wgt_published_at || Date.now() };
      if (diff) update.wgt_diff = db.command.set(diff);
      await tx.collection(versions).doc(id).update(update);
      const previousDiff = current.wgt_diff;
      if (diff && previousDiff?.file_id && (previousDiff.file_id !== diff.file_id || previousDiff.file_domain !== diff.file_domain)) {
        await tx.collection(versions).add({ _id: 'wgt-release-cleanup-' + randomUUID(), wgt_release: cleanupTask(fileRefs(previousDiff)) });
      }
      await tx.collection(versions).doc(head._id).update({ 'wgt_release.version_id': id, 'wgt_release.revision': head.revision + 1 });
      const result = { success: true, id, ...(diff ? { wgt_diff: diff } : {}) };
      await tx.collection(versions).add({ _id: receiptId, wgt_release: { intent, result } });
      return result;
    });
  } catch (error) {
    const committed = await readRelease(db, receiptId).catch(() => null);
    if (attemptId) await db.collection(versions).doc(attemptId).update({ 'wgt_release.cleanup_after': Date.now() }).catch(() => {});
    if (committed) return receiptResult(committed, intent);
    throw error;
  }
}

async function unpublishWgtVersion({ id }, { db }) {
  if (!validId(id)) throw new Error('id 参数无效');
  const target = await read(db, id);
  const { appid, platform } = releaseCoordinates(target);
  if (target.stable_publish !== true) return { success: true };
  const { head } = await readHead(db, appid, platform, true);
  return transact(db, async (tx) => {
    const current = await read(tx, id);
    if (!matches(current, appid, platform)) throw new Error('版本记录已变化');
    if (current.stable_publish !== true) return { success: true };
    const latest = await readRelease(tx, head._id);
    if (latest?.version_id !== id || latest.revision !== head.revision) throw new Error('上线状态已变化，请刷新后重试');
    await tx.collection(versions).doc(id).update({ stable_publish: false, wgt_published_at: current.wgt_published_at || Date.now() });
    await tx.collection(versions).doc(head._id).update({ 'wgt_release.version_id': null, 'wgt_release.revision': head.revision + 1 });
    return { success: true };
  });
}

async function deleteWgtVersion({ id, deleteFiles }, dependencies) {
  if (!validId(id) || typeof deleteFiles !== 'boolean') throw new Error('删除参数无效');
  const { db } = dependencies;
  const taskId = key('delete', id);
  await transact(db, async (tx) => {
    const record = await read(tx, id);
    if (!record) return;
    if (!isVapor(record)) throw new Error('记录必须为蒸汽 WGT');
    if (record.stable_publish === true) throw new Error('请先下线蒸汽 WGT 版本');
    const files = deleteFiles ? fileRefs(record) : [];
    if (files.length) await tx.collection(versions).add({ _id: taskId, wgt_release: cleanupTask(files) });
    await tx.collection(versions).doc(id).remove();
  });
  const task = await readRelease(db, taskId).catch(() => ({}));
  const cleanupPending = !!task && await cleanupTaskFiles(taskId, task, dependencies).catch(() => true);
  return { success: true, cleanupPending };
}

async function cleanupWgtReleaseFiles(_params, dependencies) {
  const { db } = dependencies;
  const now = Date.now();
  const due = db.collection(versions).where({ 'wgt_release.cleanup_after': db.command.lte(now) });
  const { data } = await due.orderBy('wgt_release.cleanup_after', 'asc').limit(cleanupBatch).get();
  let cleanupPending = data.length === cleanupBatch;
  for (const task of data) {
    if (await cleanupTaskFiles(task._id, task.wgt_release, dependencies).catch(() => true)) cleanupPending = true;
  }
  if (!cleanupPending) {
    const { data } = await db.collection(versions).where({ 'wgt_release.cleanup_after': db.command.exists(true) }).limit(1).get();
    cleanupPending = data.length > 0;
  }
  return { success: true, cleanupPending };
}

module.exports = {
  async getWgtDiffBase({ appid, platform }, { db }) {
    const { base } = await readHead(db, appid, platform);
    return { success: true, base: base ? { _id: base._id, version: base.version } : null };
  },
  publishWgtVersion,
  unpublishWgtVersion,
  deleteWgtVersion,
  cleanupWgtReleaseFiles,
  hasFileReference,
};
