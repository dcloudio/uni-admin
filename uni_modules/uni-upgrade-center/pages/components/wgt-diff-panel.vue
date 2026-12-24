<template>
	<view class="wgt-diff-panel">
		<view class="wgt-diff-panel__header">
			<view class="wgt-diff-panel__info">
				<view v-if="pack || base" class="wgt-diff-panel__meta">
					<text>基准版本</text>
					<text class="wgt-diff-panel__version">{{ pack ? pack.base_version : base.version }}</text>
					<text v-if="pack" class="wgt-diff-panel__size">{{ (pack.size / 1024 / 1024).toFixed(2) }} MiB</text>
				</view>
				<text v-if="!pack" class="wgt-diff-panel__message" :class="{ 'wgt-diff-panel__message--error': queryFailed }">
					{{ statusMessage }}
				</text>
			</view>
			<button v-if="pack" class="wgt-diff-panel__download" type="primary" size="mini" plain @click="emit('download', pack.url)">
				下载差量包
			</button>
			<view v-if="!pack || base" class="wgt-diff-panel__meta">
				<text v-if="pack">提交时重新生成</text>
				<switch class="wgt-diff-panel__switch" :aria-label="pack ? '重新生成差量 WGT' : '生成差量 WGT'" :checked="checked"
					:disabled="disabled || !base" @change="emit('update:checked', $event.detail.value)" />
			</view>
		</view>
		<view v-if="pack" class="wgt-diff-panel__checksum">
			<text class="wgt-diff-panel__checksum-label">SHA256</text>
			<text class="wgt-diff-panel__hash" user-select>{{ pack.sha256 }}</text>
		</view>
	</view>
</template>

<script setup>
	import { computed } from 'vue'

	const props = defineProps({
		pack: Object,
		base: Object,
		status: String,
		checked: Boolean,
		disabled: Boolean
	})
	const emit = defineEmits(['download', 'update:checked'])
	const queryFailed = computed(() => !props.base && !!props.status && !['loading', 'empty'].includes(props.status))
	const statusMessage = computed(() => {
		if (props.base) return '基准版本可使用差量包，其他符合条件的版本使用全量包'
		if (props.status === 'empty') return '暂无上线基准，可发布全量包'
		if (props.status === 'loading' || !props.status) return '正在查询基准版本…'
		return props.status
	})
</script>

<style scoped>
	.wgt-diff-panel {
		width: 100%;
		max-width: 600px;
		min-width: 0;
		box-sizing: border-box;
		padding: 10px 12px;
		border: 1px solid #e3e8ef;
		border-radius: 6px;
		background: #f8fafc;
		font-size: 13px;
		line-height: 1.5;
		color: #606266;
	}

	.wgt-diff-panel__header,
	.wgt-diff-panel__meta {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 4px 8px;
	}

	.wgt-diff-panel__header {
		gap: 8px 12px;
	}

	.wgt-diff-panel__info {
		flex: 1 1 136px;
		min-width: 0;
	}

	.wgt-diff-panel__version {
		color: #303133;
		font-weight: 600;
		overflow-wrap: anywhere;
	}

	.wgt-diff-panel__size {
		padding-left: 8px;
		border-left: 1px solid #dcdfe6;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}

	.wgt-diff-panel__message {
		display: block;
		margin-top: 2px;
		font-size: 12px;
		overflow-wrap: anywhere;
	}

	.wgt-diff-panel__message--error {
		color: #b44141;
	}

	.wgt-diff-panel__download,
	.wgt-diff-panel__switch {
		flex-shrink: 0;
		margin: 0;
	}

	.wgt-diff-panel__download {
		font-size: 12px;
		line-height: 28px;
		padding: 0 10px;
	}

	.wgt-diff-panel__checksum {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 4px 8px;
		margin-top: 8px;
		padding-top: 8px;
		border-top: 1px solid #e3e8ef;
		font-size: 12px;
	}

	.wgt-diff-panel__checksum-label {
		flex-shrink: 0;
	}

	.wgt-diff-panel__hash {
		flex: 1 1 160px;
		min-width: 0;
		color: #475569;
		font-family: ui-monospace, Menlo, Consolas, monospace;
		word-break: break-all;
	}
</style>
