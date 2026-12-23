'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const checkVersion = require('../checkVersion');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function callCheckVersion(event, context, records, query = {}) {
  const collection = {
    where(condition) {
      query.where = condition;
      return this;
    },
    orderBy() {
      return this;
    },
    get: async () => ({ data: clone(records) }),
  };
  global.uniCloud = {
    database() {
      return {
        collection() {
          return collection;
        },
      };
    },
  };

  try {
    return await checkVersion(event, context || {});
  } finally {
    delete global.uniCloud;
  }
}

function appPackage(extra) {
  return {
    type: 'native_app',
    version: '2.0.0',
    appid: 'demo-app',
    stable_publish: true,
    ...extra,
  };
}

function wgtPackage(extra) {
  return {
    type: 'wgt',
    version: '2.0.0',
    appid: 'demo-app',
    stable_publish: true,
    min_uni_version: '1.0.0',
    ...extra,
  };
}

test('蒸汽客户端匹配基准时用顶层字段下发差量包', async () => {
  const full = wgtPackage({
    appid: '__TEST_UPGRADE_CENTER__', platform: ['Android'], is_vapor: true, version: '2.1.8', min_uni_version: '2.1.6',
    url: 'https://storage.example.test/full.wgt', sha256: 'a'.repeat(64),
    file_id: 'qiniu://test/full.wgt', file_domain: 'storage.example.test',
    wgt_diff: {
      protocol: 1, base_version: '2.1.7', base_version_id: 'private-base-id',
      base_sha256: 'b'.repeat(64), target_sha256: 'a'.repeat(64),
      url: 'https://storage.example.test/diff.wgt', sha256: 'c'.repeat(64), size: 1024,
      file_id: 'https://storage.example.test/diff.wgt', file_domain: '',
    },
  });
  const event = { appid: full.appid, appVersion: '2.1.6', wgtVersion: '2.1.7', is_uniapp_x: true, is_vapor: true };
  const records = [wgtPackage({ version: '2.2.0' }), full];
  const matched = await callCheckVersion(event, { OS: 'android' }, records);
  assert.equal(matched.code, 101);
  assert.equal(matched.version, '2.1.8');
  assert.equal(matched.url, full.wgt_diff.url);
  assert.equal(matched.sha256, full.wgt_diff.sha256);
  assert.equal(matched.file_id, full.wgt_diff.file_id);
  assert.equal(matched.file_domain, '');
  assert.deepEqual(matched.wgt_diff, {
    protocol: 1, base_version: '2.1.7', url: full.wgt_diff.url, sha256: full.wgt_diff.sha256, size: 1024,
  });
  const matchedDigest = await callCheckVersion({ ...event, wgt_base_sha256: 'B'.repeat(64) }, {}, records);
  assert.deepEqual(matchedDigest.wgt_diff, matched.wgt_diff);
  for (const [OS, platform] of [['android', 'Android'], ['ios', 'iOS'], ['harmonyos', 'Harmony']]) {
    const packages = [{ ...full, platform: [platform] }]; // 仅 2.1.8 在线
    const query = {};
    const hit = await callCheckVersion(event, { OS, osName: OS }, packages, query);
    assert.equal(query.where.platform, platform);
    assert.equal(hit.code, 101);
    assert.equal(hit.url, full.wgt_diff.url);
    assert.equal(hit.sha256, full.wgt_diff.sha256);
    assert.deepEqual(hit.wgt_diff, matched.wgt_diff);
    for (const overrides of [{ wgtVersion: '2.1.6' }, { wgt_base_sha256: 'd'.repeat(64) }]) {
      const result = await callCheckVersion({ ...event, ...overrides }, { OS }, packages);
      assert.equal(result.code, 101);
      assert.equal(result.version, '2.1.8');
      assert.equal(result.url, full.url);
      assert.equal(result.sha256, full.sha256);
      assert.equal(result.file_id, full.file_id);
      assert.equal(result.file_domain, full.file_domain);
      assert.equal(result.wgt_diff, undefined);
    }
  }
  const invalid = await callCheckVersion(event, {}, [{ ...full, sha256: 'e'.repeat(64) }]);
  assert.equal(invalid.wgt_diff, undefined);
  const latest = await callCheckVersion({ ...event, wgtVersion: '2.1.8' }, {}, records);
  assert.equal(latest.code, 0);
  const tooOld = await callCheckVersion({ ...event, appVersion: '2.1.5' }, {}, records);
  assert.equal(tooOld.code, 0);
  for (const [method, payload] of [['GET', { queryStringParameters: { ...event } }],
    ['POST', { body: JSON.stringify(event) }]]) {
    const result = await callCheckVersion({ headers: { 'user-agent': 'Android' }, httpMethod: method, ...payload }, {}, records);
    assert.equal(result.url, matched.url);
    assert.equal(result.sha256, matched.sha256);
    assert.deepEqual(result.wgt_diff, matched.wgt_diff);
  }

  const ordinaryWgt = { ...full, is_vapor: false, url: 'https://storage.example.test/ordinary.wgt' };
  const ordinaryClient = await callCheckVersion({ ...event, is_vapor: false },
    { OS: 'ios' }, [{ ...full, platform: ['iOS'] }, { ...ordinaryWgt, platform: ['iOS'] }]);
  assert.equal(ordinaryClient.code, 101);
  assert.equal(ordinaryClient.url, ordinaryWgt.url);
  assert.equal(ordinaryClient.wgt_diff, undefined);
});

test('仅提供 osName 时按 Harmony 平台查版，OS 仍保持原有匹配', async () => {
  const records = [wgtPackage({
    platform: ['Harmony'],
    is_vapor: true,
    url: 'https://storage.example.test/harmony.wgt',
  })];
  const harmonyQuery = {};
  const harmonyResult = await callCheckVersion({
    appid: 'demo-app', appVersion: '1.0.0', wgtVersion: '1.0.0', is_uniapp_x: true, is_vapor: true,
  }, { osName: 'harmonyos' }, records, harmonyQuery);

  assert.equal(harmonyQuery.where.platform, 'Harmony');
  assert.equal(harmonyResult.code, 101);

  const androidQuery = {};
  const androidResult = await callCheckVersion({
    appid: 'demo-app', appVersion: '1.0.0', wgtVersion: '1.0.0',
  }, { OS: 'android' }, [wgtPackage({ platform: ['Android'] })], androidQuery);

  assert.equal(androidQuery.where.platform, 'Android');
  assert.equal(androidResult.code, 101);
});

test('uni-app x verify_sha256 为空或格式错误时拦截整包更新', async () => {
  for (const sha256 of ['', 'not-a-sha256']) {
    const result = await callCheckVersion({
      appid: 'demo-app',
      appVersion: '1.0.0',
      wgtVersion: '1.0.0',
      is_uniapp_x: true,
    }, {}, [appPackage({ verify_sha256: true, sha256 })]);

    assert.equal(result.code, -103);
  }
});

test('uni1 不启用运行时 sha256 校验，保留整包更新', async () => {
  const result = await callCheckVersion({
    appid: 'demo-app',
    appVersion: '1.0.0',
    wgtVersion: '1.0.0',
    is_uniapp_x: false,
  }, {}, [appPackage({ verify_sha256: true, sha256: '' })]);

  assert.equal(result.code, 102);
  assert.equal(result.type, 'native_app');
});

test('整包 mandatory 更新优先于更高版本 WGT', async () => {
  const result = await callCheckVersion({
    appid: 'demo-app',
    appVersion: '1.0.0',
    wgtVersion: '8.0.0',
    is_uniapp_x: false,
  }, {}, [
    appPackage({ is_mandatory: true }),
    wgtPackage({ version: '9.0.0' }),
  ]);

  assert.equal(result.code, 102);
  assert.equal(result.type, 'native_app');
  assert.equal(result.effective_is_mandatory, true);
});

test('HTTP GET 和 POST body 都按请求头平台解析', async () => {
  const getResult = await callCheckVersion({
    headers: { 'User-Agent': 'Mozilla/5.0 (iPhone)' },
    httpMethod: 'GET',
    queryStringParameters: {
      appid: 'demo-app',
      appVersion: '1.0.0',
      wgtVersion: '1.0.0',
      is_uniapp_x: false,
    },
  }, {}, [appPackage({ version: '2.0.0' })]);
  assert.equal(getResult.code, 102);

  const postResult = await callCheckVersion({
    headers: { 'user-agent': 'Android' },
    httpMethod: 'POST',
    body: JSON.stringify({
      appid: 'demo-app',
      appVersion: '1.0.0',
      wgtVersion: '1.0.0',
      is_uniapp_x: false,
    }),
  }, {}, [wgtPackage({ version: '2.0.0' })]);
  assert.equal(postResult.code, 101);
});

test('HTTP POST body 非法或为 null 时返回请求错误', async () => {
  for (const body of ['not-json', 'null']) {
    const result = await callCheckVersion({
      headers: {},
      httpMethod: 'POST',
      body,
    }, {}, []);

    assert.deepEqual(result, { code: -102, message: '请求错误' });
  }
});

test('URL 化请求经 index.js 转发仍按 user-agent 识别平台', async () => {
  // index.js 会在解析 action 时替换 event，必须保留原始 event（含 headers）再交给 checkVersion
  const Module = require('node:module');
  const originalRequire = Module.prototype.require;
  Module.prototype.require = function (id) {
    if (id === 'uni-id-common') return { createInstance: () => ({}) };
    return originalRequire.apply(this, arguments);
  };

  const records = [
    { type: 'native_app', version: '2.0.0', appid: 'demo-app', stable_publish: true, platform: 'iOS' },
    { type: 'native_app', version: '3.0.0', appid: 'demo-app', stable_publish: true, platform: 'Android' },
  ];
  let capturedWhere;
  global.uniCloud = {
    database() {
      return {
        collection() {
          return {
            where(condition) { capturedWhere = condition; return this; },
            orderBy() { return this; },
            get: async () => ({ data: clone(records.filter(item => item.platform === capturedWhere.platform)) }),
          };
        },
      };
    },
  };

  try {
    const index = require('../index.js');
    const result = await index.main({
      action: 'checkVersion',
      headers: { 'user-agent': 'Mozilla/5.0 (iPhone)' },
      httpMethod: 'GET',
      queryStringParameters: {
        action: 'checkVersion',
        appid: 'demo-app',
        appVersion: '1.0.0',
        wgtVersion: '1.0.0',
      },
    }, {});

    assert.equal(capturedWhere.platform, 'iOS');
    assert.equal(result.platform, 'iOS');
    assert.equal(result.version, '2.0.0');
  } finally {
    Module.prototype.require = originalRequire;
    delete global.uniCloud;
    delete require.cache[require.resolve('../index.js')];
  }
});
