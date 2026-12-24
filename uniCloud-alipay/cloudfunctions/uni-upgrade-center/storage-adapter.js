'use strict';

const fs = require('fs');
const path = require('path');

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

function tempURL(value) {
  const url = packageURL(value);
  if (url.protocol !== 'https:' || !/^https:\/\/[^/\s\\][^\s\\]*$/i.test(value)) {
    throw new Error('云存储临时下载地址必须为 HTTPS');
  }
  return url.href;
}

function createStorageAdapter({ cloud, spaceInfo, getFileTempURL }) {
  // 只有这些服务商使用 cloud://；未知或缺失的 provider 沿用阿里云规则。
  const usesCloudID = ['alipay', 'tencent', 'tcb'].includes(spaceInfo?.provider);
  const id = spaceInfo?.spaceId;
  const origins = [];
  if (typeof id === 'string' && /^[a-z0-9-]{1,63}$/.test(id)) {
    origins.push(usesCloudID ? 'cloud://' + id : 'https://' + id + '.cdn.bspapp.com');
    if (!usesCloudID && spaceInfo.useOldSpaceId) origins.push('https://mp-' + id + '.cdn.bspapp.com');
  }

  function isManagedFile(file) {
    const { file_id: fileID, file_domain: domain = '' } = file;
    if (typeof fileID !== 'string' || fileID.length > 8192) return false;
    if (domain && (typeof domain !== 'string' || !/^[a-z0-9.-]+$/.test(domain))) return false;
    if (domain && /^qiniu:\/\/[^?#\s\\]+$/.test(fileID)) return true;
    if (!domain && usesCloudID) {
      const match = /^(cloud:\/\/[^/]+)\/[^/?#\s\\][^?#\s\\]*$/.exec(fileID);
      return !!match && match[1] === origins[0];
    }
    try {
      const url = packageURL(fileID);
      if (url.search || url.hash || url.pathname === '/') return false;
      return domain ? url.origin === 'https://' + domain : origins.includes(url.origin);
    } catch (_) {
      return false;
    }
  }

  function validateReleaseURL(record, validateURL = packageURL) {
    if (typeof record.url === 'string' && record.url.startsWith('cloud://')) {
      if (!usesCloudID || record.file_domain || !isManagedFile(record)) throw new Error('全量 WGT 下载地址无效');
      if (record.url !== record.file_id) throw new Error('全量下载地址与云存储文件不一致');
    } else {
      validateURL(record.url);
    }
  }

  async function getDownloadURL(fileID, domain) {
    return tempURL(await getFileTempURL(fileID, domain ? { domain } : undefined));
  }

  async function resolveSource(record) {
    const { file_id: fileID, file_domain: domain } = record;
    if (!isManagedFile(record)) throw new Error('制作差量需要当前服务空间的云存储全量包');
    if (!domain && usesCloudID) {
      // 记录中的 HTTPS 链接可能已过期，只校验格式，始终用 file_id 重新签发。
      validateReleaseURL(record, tempURL);
      return getDownloadURL(fileID);
    }
    const reference = packageURL(record.url);
    if (!domain) {
      const source = packageURL(fileID);
      if (reference.href !== source.href) throw new Error('全量下载地址与云存储文件不一致');
      return source.href;
    }
    const configured = (process.env.WGT_RELEASE_QINIU_DOMAINS || '').split(',').map((item) => item.trim());
    if (!configured.includes(domain) || reference.origin !== 'https://' + domain) {
      throw new Error('扩展存储域名未配置为可信的差量来源');
    }
    const { fileList } = await cloud.getExtStorageManager({ provider: 'qiniu', domain })
      .getTempFileURL({ fileList: [fileID] });
    const source = packageURL(fileList?.[0]?.tempFileURL);
    if (source.origin !== reference.origin || source.pathname !== reference.pathname) {
      throw new Error('全量下载地址与扩展存储文件不一致');
    }
    return source.href;
  }

  async function uploadDiff(outputPath, cloudPath) {
    let uploaded;
    if (usesCloudID) {
      const fileContent = fs.createReadStream(outputPath);
      try {
        uploaded = await cloud.uploadFile({ cloudPath, fileContent });
      } finally {
        fileContent.destroy();
      }
    } else {
      uploaded = await cloud.uploadFile({ cloudPath, fileContent: path.resolve(outputPath), cloudPathAsRealPath: true });
    }
    if (!uploaded?.fileID) throw new Error('差量文件上传未返回 fileID');
    return uploaded.fileID;
  }

  function getExpectedFileRef(cloudPath, origin = origins[0]) {
    if (!origin) throw new Error('无法确定当前服务空间的差量存储地址');
    return { file_id: origin + '/' + cloudPath, file_domain: '' };
  }

  function getPendingFileRefs(cloudPath) {
    // 上传返回实际 fileID 前，旧空间的两种 CDN 地址都要预登记。
    const files = [getExpectedFileRef(cloudPath)];
    if (origins[1]) files.push(getExpectedFileRef(cloudPath, origins[1]));
    return files;
  }

  return { isManagedFile, validateReleaseURL, resolveSource, uploadDiff, getDownloadURL, getExpectedFileRef, getPendingFileRefs };
}

module.exports = { createStorageAdapter };
