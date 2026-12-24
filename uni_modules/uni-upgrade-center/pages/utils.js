import { request } from '@/js_sdk/uni-admin/request.js'

// 判断arr是否为一个数组，返回一个bool值
function isArray(arr) {
	return Object.prototype.toString.call(arr) === '[object Array]';
}

// 深度克隆
export function deepClone(obj) {
	// 对常见的“非”值，直接返回原来值
	if ([null, undefined, NaN, false].includes(obj)) return obj;
	if (typeof obj !== "object" && typeof obj !== 'function') {
		//原始类型直接返回
		return obj;
	}
	let o = isArray(obj) ? [] : {};
	for (let i in obj) {
		if (obj.hasOwnProperty(i)) {
			o[i] = typeof obj[i] === "object" ? deepClone(obj[i]) : obj[i];
		}
	}
	return o;
}

export const appListDbName = 'opendb-app-list'
export const appVersionListDbName = 'opendb-app-versions'
// 版本列表默认显示应用Appid
export const defaultDisplayApp = ''

export function isVaporWgt(record) {
	return record?.type === 'wgt' && (record.is_vapor === true || record.isVapor === true)
}

export async function callWgtRelease(action, params = {}) {
	try {
		const result = await request(action, params, { functionName: 'uni-upgrade-center', timeout: 115000 })
		if (result?.success === true) return result
		throw new Error(result?.errMsg || '蒸汽 WGT 操作失败')
	} catch (error) {
		throw new Error(error?.errMsg || error?.message || '蒸汽 WGT 操作失败')
	}
}

/**
 * 将文件项按存储分组去重：file_domain 为空即内置存储，否则为该域名的扩展存储
 * @param {Array} files 文件项列表（需含 file_id、file_domain）
 * @returns {Object} { [fileDomain]: fileID[] }
 */
export function groupFilesByDomain(files) {
	const groups = {}
	files.forEach(file => {
		if (!file || !file.file_id) return
		const key = file.file_domain || ''
		if (!groups[key]) groups[key] = []
		if (groups[key].indexOf(file.file_id) === -1) groups[key].push(file.file_id)
	})
	return groups
}

/**
 * 按分组删除云存储文件：每组一次调用（domain 为空字符串时云端按内置存储删除）
 * 删除为幂等操作（文件不存在时亦视为成功），失败的分组仅记录日志
 * @param {Object} groups groupFilesByDomain 的返回值
 * @returns {Promise<Array>} 删除成功的 fileID 列表
 */
export async function deleteFileGroups(groups) {
	const deletedFiles = []
	for (const domain of Object.keys(groups)) {
		try {
			const res = await uniCloud.callFunction({
				name: 'uni-upgrade-center',
				data: {
					action: 'deleteFile',
					params: { fileList: groups[domain], domain }
				}
			})
			// 云函数业务失败（如权限不足）不会 reject，需检查 success 标记
			if (res && res.result && res.result.success === false) {
				console.error('删除安装包失败（domain: ' + domain + '）：' + (res.result.errMsg || ''))
				continue
			}
			deletedFiles.push(...groups[domain])
		} catch (e) {
			console.error('同步删除安装包失败（domain: ' + domain + '）：', e)
		}
	}
	return deletedFiles
}

async function confirmDeleteWgtBases(records) {
	const ids = [...new Set(records.map(record => record._id))]
	const db = uniCloud.database()
	let result
	uni.showLoading({ title: '正在检查差量引用', mask: true })
	try {
		// 包括已下线的差量版本，但排除本次一并删除的版本。
		const res = await db.collection(appVersionListDbName).where({
			'wgt_diff.base_version_id': db.command.in(ids),
			_id: db.command.nin(ids)
		}).field('version,platform').limit(5).get({ getCount: true })
		result = res.result
		if (result.errCode) throw new Error(result.errMsg || '查询差量引用失败')
	} finally {
		uni.hideLoading()
	}
	if (!result.data.length) return true
	const versions = result.data.map(({ version, platform }) =>
		`${version}（${platform[0] === 'Harmony' ? '鸿蒙 Next' : platform[0]}）`)
	if (result.count > versions.length) versions.push(`等共 ${result.count} 个差量包`)
	const { confirm } = await uni.showModal({
		title: ids.length === 1 ? `删除基准版本 ${records[0].version}` : '删除所选版本',
		content: `以下差量包使用了待删除的基准版本：\n${versions.join('\n')}\n\n删除后不影响已有差量包的下发和安装，但将无法重新生成这些差量包。是否继续删除？`,
		confirmText: '继续删除',
		cancelText: '取消',
		confirmColor: '#dd524d'
	})
	return confirm
}

/**
 * 选择是否同步删除安装包；删除被引用的蒸汽 WGT 基准前需再次确认。
 * 普通记录沿用现有文件清单，蒸汽 WGT 的全量包和差量包由云函数清理。
 * 仅 file_id 可识别的文件会被同步删除（历史记录无 file_id 时仅删记录，文件需在 uniCloud web 控制台手动清理）
 * @param {Array} records 待删除的记录列表（需含 file_id、file_domain、obsolete_file_ids 字段）
 * @param {Function} deleteRecords 接收是否删除文件以及蒸汽 WGT 记录，返回删除结果 Promise
 * @param {Object} popover H5 下 ActionSheet 的锚定位置（参照发布新版的处理，由调用方通过触发按钮 getBoundingClientRect 获取）
 */
export function confirmDeleteVersionRecords(records, deleteRecords, popover) {
	// 当前引用的包 + 各记录收集的废弃包，统一分组去重
	const files = []
	const managed = records.filter(isVaporWgt)
	records.filter(record => !isVaporWgt(record)).forEach(record => {
    if (record == null) return
		files.push({ file_id: record.file_id, file_domain: record.file_domain })
		;(record.obsolete_file_ids || []).forEach(item => {
			files.push(item)
		})
	})
	const groups = groupFilesByDomain(files)
	uni.showActionSheet({
		itemList: ['仅删除记录', '删除记录及安装包'],
		// #ifdef H5
		popover,
		// #endif
		success: async ({ tapIndex }) => {
			if (managed.length) {
				try {
					if (!(await confirmDeleteWgtBases(managed))) return
				} catch (error) {
					uni.showModal({ content: `无法确认差量引用，已取消删除。${error.errMsg || error.message || '请稍后重试'}`, showCancel: false })
					return
				}
			}
			// 先删记录、成功后再删文件，避免文件已删而记录删除失败的中间态
			deleteRecords(tapIndex === 1, managed).then(() => {
				if (tapIndex !== 1) return
				deleteFileGroups(groups)
			}).catch(err => {
				uni.showModal({ content: err?.message || err?.errMsg || '删除版本记录失败', showCancel: false })
			})
		}
	})
}


/**
 * 对比版本号，如需要，请自行修改判断规则
 * 支持比对	("3.0.0.0.0.1.0.1", "3.0.0.0.0.1")	("3.0.0.1", "3.0")	("3.1.1", "3.1.1.1") 之类的
 * @param {Object} v1
 * @param {Object} v2
 * v1 > v2 return 1
 * v1 < v2 return -1
 * v1 == v2 return 0
 */
export function compare(v1 = '0', v2 = '0') {
		v1 = String(v1).split('.')
		v2 = String(v2).split('.')
		const minVersionLens = Math.min(v1.length, v2.length);

		let result = 0;
		for (let i = 0; i < minVersionLens; i++) {
			const curV1 = Number(v1[i])
			const curV2 = Number(v2[i])

			if (curV1 > curV2) {
				result = 1
				break;
			} else if (curV1 < curV2) {
				result = -1
				break;
			}
		}

		if (result === 0 && (v1.length !== v2.length)) {
			const v1BiggerThenv2 = v1.length > v2.length;
			const maxLensVersion = v1BiggerThenv2 ? v1 : v2;
			for (let i = minVersionLens; i < maxLensVersion.length; i++) {
				const curVersion = Number(maxLensVersion[i])
				if (curVersion > 0) {
					v1BiggerThenv2 ? result = 1 : result = -1
					break;
				}
			}
		}

		return result;
	}
