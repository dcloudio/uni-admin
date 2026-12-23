'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Transform, Writable } = require('stream');
const { pipeline } = require('stream/promises');
const yauzl = require('yauzl');
const yazl = require('yazl');
const crc32 = require('buffer-crc32');

const MAX_MANIFEST_SIZE = 1024 * 1024;
const MAX_FILES = 10000;
const MAX_ENTRIES = 20000;

function validateParams({ appid, platform }) {
  if (typeof appid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(appid)) {
    throw new Error('appid 只能包含字母、数字、下划线和连字符，长度为 1-128');
  }
  if (!['Android', 'iOS', 'Harmony'].includes(platform)) throw new Error('platform 必须为 Android、iOS 或 Harmony');
}

function httpURL(value) {
  let url;
  try { url = new URL(value); } catch (_) { throw new Error('文件下载链接不是有效的 HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new Error('文件下载链接仅支持不含用户凭据的 HTTP(S) URL');
  }
  return url.href;
}

async function runStage(label, operation) {
  try {
    return await operation();
  } catch (error) {
    const message = error?.message || error?.errMsg || String(error);
    const codes = [error?.code, error?.errCode, error?.name].join(' ');
    if (!/tim(?:e|ed)[_-]*out|\bETIME\b/i.test(codes)
        && !/\b(?:timed out|timeout)(?=\s|[:(]|$)|超时/i.test(message)) throw error;
    throw Object.assign(new Error(label + '超时：' + message, { cause: error }), { code: 'ETIMEDOUT' });
  }
}

async function download(cloud, url, destination, followRedirect = true) {
  const response = await cloud.httpclient.request(httpURL(url), {
    method: 'GET', streaming: true, followRedirect,
    timeout: [5000, 15000], headers: { 'Accept-Encoding': 'identity' },
  });
  const source = response && response.res;
  let idleTimer;
  let overallTimer;
  try {
    if (!source || typeof source.pipe !== 'function') throw new Error('下载响应流不可用');
    if (response.status !== 200) throw new Error('下载失败：HTTP ' + response.status);
    const headers = response.headers || source.headers || {};
    const header = (name) => {
      const key = Object.keys(headers).find((key) => key.toLowerCase() === name);
      return key ? String(headers[key]) : '';
    };
    const encoding = header('content-encoding').toLowerCase();
    if (encoding && encoding !== 'identity') throw new Error('下载不支持 HTTP 内容压缩');
    const length = header('content-length');
    if (length && (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length)))) {
      throw new Error('WGT 下载响应的 Content-Length 无效');
    }
    let bytes = 0;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => source.destroy(new Error('响应流空闲超时（15 秒）')), 15000);
    };
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length;
        resetIdle();
        callback(null, chunk);
      },
    });
    resetIdle();
    overallTimer = setTimeout(() => source.destroy(new Error('响应流总超时（40 秒）')), 40000);
    await pipeline(source, counter, fs.createWriteStream(destination, { flags: 'wx' }));
    if (!bytes || source.aborted || source.complete !== true || (length && bytes !== Number(length))) {
      throw new Error('WGT 下载为空或响应被截断');
    }
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(overallTimer);
    if (source && !source.destroyed) source.destroy();
  }
}

async function fileHash(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

// lazyEntries 保证每次只处理一个文件；root 为空时只读取并校验，不落盘。
async function readZip(filename, root, storeOnly = false) {
  const zip = await new Promise((resolve, reject) => {
    yauzl.open(filename, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
      (error, zip) => error ? reject(error) : resolve(zip));
  });
  const files = new Map();
  const entries = new Map();
  const directories = new Set();
  let manifest;
  let zipError;
  let active;
  zip.on('error', (error) => {
    zipError = error;
    if (active) active.destroy(error);
  });
  try {
    while (true) {
      if (zipError) throw zipError;
      const entry = await new Promise((resolve, reject) => {
        const cleanup = () => {
          zip.removeListener('entry', onEntry);
          zip.removeListener('end', onEnd);
          zip.removeListener('error', onError);
        };
        const onEntry = (entry) => { cleanup(); resolve(entry); };
        const onEnd = () => { cleanup(); resolve(null); };
        const onError = (error) => { cleanup(); reject(error); };
        zip.once('entry', onEntry);
        zip.once('end', onEnd);
        zip.once('error', onError);
        zip.readEntry();
      });
      if (!entry) break;
      const isDirectory = entry.fileName.endsWith('/');
      const name = isDirectory ? entry.fileName.slice(0, -1) : entry.fileName;
      const segments = name.split('/');
      if (name.length > 1024 || segments.length > 64 || /[\\:\x00-\x1f\x7f]/.test(name)
        || segments.some((part) => !part || part === '.' || part === '..')
        || segments[0] !== 'www' || (segments.length === 1 && !isDirectory)) {
        throw new Error('ZIP 包含不安全或非 www 路径：' + entry.fileName);
      }
      if (entries.has(name)) throw new Error('ZIP 包含重复路径：' + name);
      const type = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (type && type !== (isDirectory ? 0o040000 : 0o100000)) {
        throw new Error('ZIP 包含符号链接或非普通文件：' + name);
      }
      if ((entry.generalPurposeBitFlag & 1) || ![0, 8].includes(entry.compressionMethod)
        || (storeOnly && entry.compressionMethod !== 0)) throw new Error('ZIP 包含不支持的压缩或加密条目');
      if (!isDirectory && directories.has(name)) throw new Error('ZIP 文件与目录冲突：' + name);
      for (let i = 1; i < segments.length; i++) {
        const parent = segments.slice(0, i).join('/');
        if (entries.get(parent) === false) throw new Error('ZIP 文件与目录冲突：' + parent);
        directories.add(parent);
        if (directories.size > MAX_ENTRIES) throw new Error('ZIP 目录数量超过 20000');
      }
      entries.set(name, isDirectory);
      if (entries.size > MAX_ENTRIES) throw new Error('ZIP 条目数量超过 20000');
      if (isDirectory) {
        if (entry.uncompressedSize !== 0) throw new Error('ZIP 目录条目含有内容');
        continue;
      }
      if (files.size >= MAX_FILES) throw new Error('ZIP 文件数量超过 10000');
      const relative = segments.slice(1).join('/');
      const isManifest = relative === 'manifest.json';
      if (isManifest && entry.uncompressedSize > MAX_MANIFEST_SIZE) throw new Error('manifest.json 超过 1 MiB');
      if (root) await fsp.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      active = await new Promise((resolve, reject) => {
        zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream));
      });
      let size = 0;
      let checksum = 0;
      const chunks = [];
      const hash = crypto.createHash('sha256');
      const counter = new Transform({
        transform(chunk, _encoding, callback) {
          size += chunk.length;
          if (size > entry.uncompressedSize) return callback(new Error('ZIP 条目大小与声明不一致'));
          hash.update(chunk);
          checksum = crc32.unsigned(chunk, checksum);
          if (isManifest) chunks.push(chunk);
          callback(null, chunk);
        },
      });
      const sink = root ? fs.createWriteStream(path.join(root, relative), { flags: 'wx' })
        : new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      await pipeline(active, counter, sink);
      active = null;
      if (size !== entry.uncompressedSize) throw new Error('ZIP 条目被截断：' + name);
      if (checksum !== entry.crc32) throw new Error('ZIP 条目 CRC32 校验失败：' + name);
      files.set(relative, hash.digest('hex'));
      if (isManifest) manifest = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
    }
    if (zipError) throw zipError;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new Error('WGT 缺少有效的 www/manifest.json');
    }
    return { files, manifest };
  } finally {
    if (active) active.destroy();
    zip.close();
  }
}

function validateManifest(manifest, options, label) {
  if (Object.prototype.hasOwnProperty.call(manifest, 'app-wgtu')) throw new Error(label + '已经是差量包，必须提供全量 WGT');
  const appid = options.appid ?? manifest.id ?? manifest.appid;
  if ((manifest.id !== undefined && manifest.id !== appid)
    || (manifest.appid !== undefined && manifest.appid !== appid)
    || (manifest.id === undefined && manifest.appid === undefined)) throw new Error(label + '的 appid 不符');
  if (!manifest['uni-app-x'] || manifest['uni-app-x'].vapor !== true) throw new Error(label + '不是 uni-app x vapor 包');
  const platforms = ['app-android', 'app-ios', 'app-harmony'].filter((key) => Object.prototype.hasOwnProperty.call(manifest, key));
  const platform = { 'app-android': 'Android', 'app-ios': 'iOS', 'app-harmony': 'Harmony' }[platforms[0]];
  if (platforms.length !== 1 || !platform || (options.platform !== undefined && platform !== options.platform)) {
    throw new Error(label + '的平台 metadata 不符或无法确定唯一平台');
  }
  const version = manifest.version;
  if (!version || typeof version.name !== 'string' || version.name.length > 128
    || !/^\d+(?:\.\d+)*$/.test(version.name)) throw new Error(label + '的 version.name 必须为数字分段版本号');
  const code = version.code;
  if (!((typeof code === 'string' && /^\d{1,32}$/.test(code))
    || (typeof code === 'number' && Number.isSafeInteger(code) && code >= 0))) {
    throw new Error(label + '的 version.code 必须为非负整数');
  }
  return { appid, platform };
}

function compareVersions(left, right) {
  const a = left.split('.');
  const b = right.split('.');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = BigInt(a[i] || 0);
    const y = BigInt(b[i] || 0);
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function verifyFiles(actual, expected, label) {
  if (actual.size !== expected.size) throw new Error(label + '文件数量不一致');
  for (const [name, hash] of expected) {
    if (actual.get(name) !== hash) throw new Error(label + '文件内容不一致：' + name);
  }
}

async function writeZip(filename, files, targetRoot, manifestBytes) {
  const zip = new yazl.ZipFile();
  zip.on('error', (error) => zip.outputStream.destroy(error));
  const writing = pipeline(zip.outputStream, fs.createWriteStream(filename, { flags: 'wx' }));
  try {
    for (const name of files.keys()) {
      const options = { compress: false, mode: 0o100644 };
      if (name === 'manifest.json') zip.addBuffer(manifestBytes, 'www/' + name, options);
      else zip.addFile(path.join(targetRoot, name), 'www/' + name, options);
    }
    zip.end();
    await writing;
  } catch (error) {
    zip.outputStream.destroy(error);
    await writing.catch(() => {});
    throw error;
  }
}

async function createWgtDiff(basePath, targetPath, outputPath, options) {
  const zstd = options.zstd || (process.platform === 'linux' && process.arch === 'x64'
    ? require('./zstd/zstd.node') : require('./zstd/cli'));
  // 原生模块以正整数接收解压上限，传入 JS 能精确表示的最大整数。
  const decompressFile = (input, output) => zstd.decompressFile(input, output, { maxOutputSize: Number.MAX_SAFE_INTEGER });
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'wgt-diff-'));
  try {
    const unpack = async (input, label, packageName) => {
      const stat = await runStage('读取' + packageName, () => fsp.stat(input));
      if (!stat.isFile() || !stat.size) throw new Error(label + '必须为非空 WGT 文件');
      const zipPath = path.join(work, label + '.zip');
      await runStage('解压' + packageName, () => decompressFile(path.resolve(input), zipPath));
      const root = path.join(work, label);
      await fsp.mkdir(root);
      const archive = await runStage('读取' + packageName + ' ZIP', () => readZip(zipPath, root));
      await fsp.unlink(zipPath);
      return { ...archive, root };
    };
    const base = await unpack(basePath, 'base', '基准包');
    const metadata = validateManifest(base.manifest, { platform: options.platform }, 'base');
    validateParams(metadata);
    const target = await unpack(targetPath, 'target', '目标包');
    validateManifest(target.manifest, metadata, 'target');
    const baseVersion = base.manifest.version.name;
    const targetVersion = target.manifest.version.name;
    if (options.baseVersion !== undefined && options.baseVersion !== baseVersion) throw new Error('基准记录 version 与 WGT manifest 不一致');
    if (options.targetVersion !== undefined && options.targetVersion !== targetVersion) throw new Error('目标记录 version 与 WGT manifest 不一致');
    if (compareVersions(targetVersion, baseVersion) < 0
      || BigInt(target.manifest.version.code) < BigInt(base.manifest.version.code)) throw new Error('目标 WGT 版本不允许低于基准版本');
    const deleted = [...base.files.keys()].filter((name) => !target.files.has(name)).sort().map((name) => '/' + name);
    const manifest = { ...target.manifest, 'app-wgtu': { baseVersion, deleteFiles: deleted } };
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    if (manifestBytes.length > MAX_MANIFEST_SIZE) throw new Error('差量 manifest.json 超过 1 MiB');
    const manifestHash = crypto.createHash('sha256').update(manifestBytes).digest('hex');
    const expected = new Map(target.files);
    expected.set('manifest.json', manifestHash);
    const diff = new Map();
    const added = [];
    const changed = [];
    for (const name of [...expected.keys()].sort()) {
      const hash = expected.get(name);
      if (!base.files.has(name)) added.push('/' + name);
      else if (base.files.get(name) !== hash) changed.push('/' + name);
      if (name === 'manifest.json' || base.files.get(name) !== hash) diff.set(name, hash);
    }
    const overlay = new Map(base.files);
    for (const name of deleted) overlay.delete(name.slice(1));
    for (const [name, hash] of diff) overlay.set(name, hash);
    verifyFiles(overlay, expected, '差量覆盖校验：');
    const zipPath = path.join(work, 'diff.zip');
    const wgtPath = path.join(work, 'diff.wgt');
    await runStage('写入差量 ZIP', () => writeZip(zipPath, diff, target.root, manifestBytes));
    await runStage('压缩差量包', () => zstd.compressFile(zipPath, wgtPath, { level: 3 }));
    const size = (await fsp.stat(wgtPath)).size;
    if (!size) throw new Error('差量 WGT 为空');
    await fsp.unlink(zipPath);
    const sha256 = await runStage('校验差量包', async () => {
      await decompressFile(wgtPath, zipPath);
      const verified = await readZip(zipPath, null, true);
      verifyFiles(verified.files, diff, '最终产物校验：');
      return fileHash(wgtPath);
    });
    // 不覆盖输入或已有产物；仅在最终校验通过后写出结果。
    await runStage('写出差量包', () => fsp.copyFile(wgtPath, path.resolve(outputPath), fs.constants.COPYFILE_EXCL));
    return { size, sha256, baseVersion, targetVersion, added, changed, deleted };
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

async function buildWgtDiff(params, { db, uniCloud: cloud, getFileTempURL, zstd }) {
  validateParams(params);
  if (typeof params.fileID !== 'string' || !params.fileID.trim() || params.fileID.length > 8192) throw new Error('缺少有效的 fileID');
  if (params.domain !== undefined && (typeof params.domain !== 'string' || params.domain.length > 2048)) throw new Error('domain 参数无效');
  if (params.baseVersionId !== undefined && (typeof params.baseVersionId !== 'string' || !params.baseVersionId || params.baseVersionId.length > 128)) {
    throw new Error('baseVersionId 参数无效');
  }
  const collection = db.collection('opendb-app-versions');
  let base;
  if (params.baseVersionId) {
    const result = await runStage('查询基准版本', () => collection.doc(params.baseVersionId).get());
    base = result.data && result.data[0];
  } else {
    for (let offset = 0; !base; offset += 100) {
      const result = await runStage('查询基准版本', () => collection.where({
        appid: params.appid, type: 'wgt', stable_publish: true, platform: params.platform, is_vapor: true,
      }).orderBy('create_date', 'desc').orderBy('_id', 'desc').skip(offset).limit(100).get());
      const records = result.data || [];
      base = records.find((record) => Array.isArray(record.platform) && record.platform.length === 1 && record.platform[0] === params.platform);
      if (records.length < 100) break;
    }
  }
  if (!base) throw new Error('没有可用的单平台已发布 vapor WGT 基准版本');
  if (base.appid !== params.appid || base.type !== 'wgt' || base.stable_publish !== true || base.is_vapor !== true
    || !Array.isArray(base.platform) || base.platform.length !== 1 || base.platform[0] !== params.platform) {
    throw new Error('基准版本必须是同 appid、同平台且已发布的单平台 vapor WGT');
  }
  if (typeof base.version !== 'string' || base.version.length > 128 || !/^\d+(?:\.\d+)*$/.test(base.version)) throw new Error('基准记录 version 无效');
  const baseSource = typeof base.url === 'string' && /^https?:\/\//i.test(base.url) ? base.url : base.file_id;
  if (typeof baseSource !== 'string' || !baseSource) throw new Error('基准记录没有有效的下载源');
  const baseURL = /^https?:\/\//i.test(baseSource) ? httpURL(baseSource)
    : httpURL(await runStage('获取基准包下载链接', () => getFileTempURL(baseSource, { domain: base.file_domain })));
  const targetURL = /^https?:\/\//i.test(params.fileID) ? httpURL(params.fileID)
    : httpURL(await runStage('获取目标包下载链接', () => getFileTempURL(params.fileID, { domain: params.domain })));
  return buildFromSources({ appid: params.appid, platform: params.platform, base, baseURL, targetURL },
    { cloud, getFileTempURL, zstd });
}

async function buildFromSources({ appid, platform, base, target, baseURL, targetURL },
  { cloud, getFileTempURL, zstd, cloudPath = 'upgrade-diff/' + appid + '/' + crypto.randomBytes(16).toString('hex') + '/diff.wgt', beforeUpload, onUploaded }) {
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'build-wgt-diff-'));
  let uploadedFileID;
  try {
    const basePath = path.join(work, 'base.wgt');
    const targetPath = path.join(work, 'target.wgt');
    const outputPath = path.join(work, 'diff.wgt');
    await runStage('下载基准包', () => download(cloud, baseURL, basePath, !target));
    if (target && await fileHash(basePath) !== base.sha256.toLowerCase()) throw new Error('基准全量包 SHA256 不匹配');
    await runStage('下载目标包', () => download(cloud, targetURL, targetPath, !target));
    if (target && await fileHash(targetPath) !== target.sha256.toLowerCase()) throw new Error('目标全量包 SHA256 不匹配');
    const result = await createWgtDiff(basePath, targetPath, outputPath, {
      platform, baseVersion: base.version, targetVersion: target?.version, zstd,
    });
    if (beforeUpload) await beforeUpload();
    // 阿里云官方接口支持绝对路径；可读流仅在腾讯云/支付宝云有文档保证。
    const uploaded = await runStage('上传差量包', () => cloud.uploadFile({
      cloudPath, cloudPathAsRealPath: true, fileContent: outputPath,
    }));
    uploadedFileID = uploaded && uploaded.fileID;
    if (!uploadedFileID) throw new Error('差量文件上传未返回 fileID');
    if (onUploaded) await onUploaded(uploadedFileID);
    const url = httpURL(await runStage('获取差量包下载链接', () => getFileTempURL(uploadedFileID)));
    return { success: true, fileID: uploadedFileID, url, baseVersionId: base._id, ...result };
  } catch (error) {
    if (uploadedFileID && !onUploaded) {
      try {
        const cleanup = await runStage('清理差量包', () => cloud.deleteFile({ fileList: [uploadedFileID] }));
        if (cleanup && cleanup.fileList && cleanup.fileList.some((item) => item.errCode || (item.status !== undefined && item.status !== 0 && item.status !== 'SUCCESS'))) {
          throw new Error('存储返回删除失败');
        }
      } catch (cleanupError) {
        throw new Error(error.message + '；清理失败，请删除文件 ' + uploadedFileID + '：' + cleanupError.message);
      }
    }
    throw error;
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

module.exports = { buildWgtDiff, buildFromSources, createWgtDiff, compareVersions, validateParams };
