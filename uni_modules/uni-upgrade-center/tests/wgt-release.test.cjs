const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHarness } = require('./helpers/load-production.cjs');

test('鸿蒙蒸汽 WGT 可选且按 Harmony 查询差量基准', async (t) => {
	const harness = createHarness();
	t.after(() => harness.dispose());
	const page = harness.page('add');
	const url = 'https://storage.example.test/harmony.zst';
	Object.assign(page.formData.value, {
		appid: 'demo-app', type: 'wgt', is_vapor: false, platform: ['Android'],
		stable_publish: true, version: '2.1.7'
	});
	page.onVaporChange({ detail: { value: true } });
	await harness.settle();
	assert.equal(page.formData.value.platform.length, 0);
	assert.equal(page.sha256Loading.value, false);
	const harmony = page.platformLocaldata.value.find(item => item.value === 'Harmony');
	assert.ok(harmony && !harmony.disabled && !harmony.disable);
	page.formData.value.platform = harmony.value;
	Object.assign(page.formData.value, { url, file_id: url, sha256: 'a'.repeat(64) });
	await harness.settle();
	const request = harness.requests.find(item => item.action === 'getWgtDiffBase');
	assert.equal(request.params.platform, 'Harmony');
	request.resolve({ success: true, base: { _id: 'harmony-base', version: '2.1.6' } });
	await harness.settle();
	assert.equal(page.diffEligible.value, true);
	assert.equal(page.diffBase.value._id, 'harmony-base');
});

test('编辑已有差量沿用原基准，普通保存不制包，重新生成区分在线与重新上线', async () => {
	for (const online of [true, false]) {
		const url = 'https://storage.example.test/target.wgt';
		const harness = createHarness({ record: {
			appid: 'demo-app', type: 'wgt', platform: ['Harmony'], is_vapor: true, version: '2.1.8',
			stable_publish: online, wgt_published_at: 1, url, file_id: url, sha256: 'a'.repeat(64),
			wgt_diff: { base_version_id: 'original', base_version: '2.1.7' }
		} });
		try {
			const page = harness.page('detail');
			await harness.load({ id: 'target' });
			assert.equal(page.diffBase.value, null);
			page.enterEdit();
			page.formData.value.stable_publish = true;
			await harness.settle();
			assert.equal(harness.requests.length, 0);
			assert.equal(page.diffBase.value.version, '2.1.7');
			assert.equal(page.generateDiff.value, false);
			for (const regenerate of [false, true]) {
				page.generateDiff.value = regenerate;
				const submission = page.submitForm({ ...page.formData.value });
				await harness.settle();
				assert.ok(!('wgt_diff' in harness.updates.at(-1)));
				const request = harness.requests.shift();
				if (online && !regenerate) {
					assert.equal(request, undefined);
				} else {
					assert.equal(request.action, 'publishWgtVersion');
					assert.equal(request.params.generateDiff, regenerate);
					assert.equal(request.params.baseVersionId, regenerate ? 'original' : undefined);
					assert.equal(request.params.rebuildOnly, online ? true : undefined);
					request.resolve({ success: true });
				}
				await submission;
			}
		} finally {
			harness.dispose();
		}
	}
});

test('差量制作失败后保留全量草稿且不从页面下线旧版', async () => {
	const harness = createHarness();
	try {
		const page = harness.page('add');
		const url = 'https://storage.example.test/target.wgt';
		Object.assign(page.formData.value, {
			appid: 'demo-app', type: 'wgt', is_vapor: true, platform: 'Android',
			stable_publish: true, version: '2.1.7', url, file_id: url, sha256: 'a'.repeat(64)
		});
		page.sessionUploadedFiles.value = [{ file_id: url }];
		await harness.settle();
		const base = harness.requests.find(item => item.action === 'getWgtDiffBase');
		assert.ok(base);
		base.resolve({ success: true, base: { _id: 'current-base', version: '2.1.6' } });
		await harness.settle();
		page.generateDiff.value = true;
		const submission = page.submitForm({ ...page.formData.value, platform: ['Android'] });
		await harness.settle();

		assert.equal(harness.inserts.length, 1);
		assert.equal(harness.inserts[0].stable_publish, false);
		assert.equal(harness.inserts[0].url, url);
		assert.equal(harness.inserts[0].file_id, url);
		const publish = harness.requests.find(item => item.action === 'publishWgtVersion');
		assert.equal(publish.params.id, 'draft-1');
		assert.equal(publish.params.baseVersionId, 'current-base');
		assert.equal(publish.params.generateDiff, true);
		assert.equal(publish.options.timeout, 115000);
		publish.resolve({ success: false, errMsg: '制作失败' });
		await submission;
		assert.equal(page.savedDraftId.value, 'draft-1');
		assert.equal(page.sessionUploadedFiles.value.length, 0);
		assert.equal(harness.updates.length, 0);
		assert.match(harness.modals.at(-1).content, /草稿已保存.*制作失败/);
	} finally {
		harness.dispose();
	}
});
