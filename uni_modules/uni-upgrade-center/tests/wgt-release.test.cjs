const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHarness } = require('./helpers/load-production.cjs');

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
