# uni-upgrade-center 云函数

`uni-upgrade-center` 接收 App 的查版请求，也为 uni-admin 提供版本发布和包文件管理接口。

## 查版结果

| `code` | 客户端拿到什么 |
| --- | --- |
| `101` | WGT 更新。顶层 `url` 和 `sha256` 对应本次选中的包。命中差量才附 `wgt_diff`。见[差量匹配](./README-build-wgt-diff.md#差量匹配)。 |
| `102` | 原生整包更新。`url` 可为下载链接或应用商店跳转地址。 |
| `0` | 查到已上线记录，但当前请求没有可用更新。 |
| `-101` | 当前 AppID 和平台下查不到已上线记录。 |
| `-102` | 缺少查版必填参数，或查版处理器解析 URL 化请求失败。入口的解析异常见下文。 |
| `-103` | uni-app x 命中的整包开启了 `verify_sha256`，但摘要为空或格式错误。摘要去掉首尾空白后须为 64 位十六进制。 |

## 决策顺序

1. **取候选。** 以 AppID 和请求平台查询 `stable_publish: true` 的版本，平台须在记录的 `platform` 中。按 `create_date` 降序，取第一条整包和第一条符合模式的 WGT。每类最多取一条，后续不会翻找旧记录。查版没有按比例放量逻辑。
2. **选候选并比较版本。** 整包比 `appVersion` 新，且满足下表的强制优先条件时，先选整包，即使客户端已有更高版本的 WGT。其余情况选版本号较大的候选，同版优先 WGT。选中的版本通常须同时大于 `appVersion` 和 `wgtVersion`。只有前述强制优先的整包可跳过 `wgtVersion` 比较。
3. **决定实际下发的包。** 候选通过版本比较后，整包可直接进入返回前的摘要检查。若候选是 WGT，且有比 `appVersion` 更新的整包满足下表的整包返回强制条件，改发整包。其余情况下，WGT 需填写 `min_uni_version` 且该值不高于 `appVersion` 才能下发。WGT 最低基座不满足时，可回退到比 `appVersion` 新的整包，无需再和 `wgtVersion` 比较。最终无可用包返回 `0`。

| WGT 客户端模式 | 可参与决策的 WGT |
| --- | --- |
| `is_vapor === true` | 仅蒸汽 WGT。记录的 `is_vapor` 或历史字段 `isVapor` 为 `true` 即视为蒸汽。 |
| 非蒸汽 uni-app x Android | 无。 |
| 其他非蒸汽客户端 | 仅普通 WGT。 |

| 强制判定用在哪一步 | `is_mandatory` 未设为 `true` 时的条件 |
| --- | --- |
| 整包优先选择，决定能否跳过 `wgtVersion` | `appVersion`、整包 `version`、原始 `min_required_version` 都是数字分段版本，且 `appVersion < min_required_version <= version`。 |
| 整包返回的 `effective_is_mandatory`，也用于通过版本比较后判断是否改发整包 | 对 `min_required_version` 去掉首尾空白后，若它是数字分段版本且高于 `appVersion`，即按强制更新处理。这里没有最低强制版本不得超过整包版本的限制，也不额外验证当前版本的格式。 |

整包 `is_mandatory === true` 时，两处强制判定均成立。WGT 的 `effective_is_mandatory` 只看自身的 `is_mandatory === true`。原始 `is_mandatory` 保留，计算结果不落库。

版本号按 `.` 分段做数值比较。`3.1.1.1` 高于 `3.1.1`，`3.1.1.0` 与 `3.1.1` 相等。

## 查版请求与响应字段

直接调用 `uniCloud.callFunction` 时，函数名用 `uni-upgrade-center`。在 `data` 中平铺 `action: 'checkVersion'` 和下表字段。URL 化调用则在 GET 查询参数或 POST JSON 对象中平铺同样的字段。

| 参数 | 要求 |
| --- | --- |
| `appid` | 必填字符串，应用 AppID。 |
| `appVersion` | 必填字符串，当前原生 App 版本号。 |
| `wgtVersion` | 必填字符串，当前生效的资源版本号。 |
| `is_uniapp_x`、`is_vapor` | 可选，默认 `false`。直接调用只认布尔值 `true`，URL 化也识别字符串 `'true'`。 |
| `wgt_base_sha256` | 可选字符串，当前资源版本对应的基准全量 WGT 的 SHA256。见[差量匹配](./README-build-wgt-diff.md#差量匹配)。 |

| 调用方式 | 查版平台来源 | 缺省或无法识别 |
| --- | --- | --- |
| 直接调用 | 优先取 `context.OS`，为空时取 `context.osName`，忽略大小写。`android` → `Android`，`ios` → `iOS`，`harmonyos` → `Harmony`。 | `Android` |
| URL 化 | 请求头 `User-Agent`，头名忽略大小写。值含 `iPhone` 或 `iPad` → `iOS`，否则含 `Android` 或 `android` → `Android`。 | `Harmony` |

查版忽略请求参数 `platform`。URL 化入口保留原始请求头供查版识别平台。POST 的 JSON 解析失败时，入口返回 `{ code: 500, msg: '请求错误' }`。请传 JSON 对象，`null` 会导致入口取参数时抛错。

`101` 和 `102` 展开命中的版本记录。常用字段包括 `version`、`type`、下载信息、`contents`（更新内容）、`store_list`（应用市场列表）和 `is_silently`（静默更新）。整包的 `min_required_version` 缺失或为非字符串时返回空字符串。WGT 响应省略发布和草稿时间字段。

`is_update_prompt` 仅在原值为 `true` 时开启。`update_prompt` 默认为 `modal`，WGT 可配置 `toast`。`update_prompt_content` 为非字符串时使用 `应用已更新，是否立即重启？`。

## action 与权限

除 `checkVersion` 外，业务参数放在 `event.data` 或 `event.params`，两者都传时优先取 `event.data`。鉴权用顶层 `uniIdToken`。下表所列权限均可由 `admin` 角色替代。权限不足或未知 `action` 返回 `{ success: false, errMsg }`。Token 校验失败时还会附上校验结果。蒸汽 WGT 发布管理 action 的业务异常也通过 `errMsg` 返回。

| action | 权限 | 参数与返回 |
| --- | --- | --- |
| `checkVersion` | 公开 | 见上文。 |
| `getAppInfo` | 公开 | 传 `appid`，返回 `opendb-app-list` 登记记录。 |
| `getAppVersionInfo` | 公开 | 传 `appid`、`platform`，返回该平台最近创建的已上线整包记录。 |
| `setNewAppData` | `UPDATE_OPENDB_APP_LIST` | 传 `id`、`value`，补写 `create_date` 后写入应用登记表，返回数据库写入结果。 |
| `getFileSha256` | `UPDATE_OPENDB_APP_VERSIONS` | 传 `fileID`、可选 `domain`，成功返回 `{ success: true, sha256 }`。也支持平铺参数，顶层字段优先。 |
| `deleteFile` | `DELETE_OPENDB_APP_VERSIONS` | 传 `fileList` 数组、可选 `domain`。内置存储返回平台结果，扩展存储返回 `success`，抛错时附 `errMsg`。 |
| `getWgtDiffBase` | `READ_OPENDB_APP_VERSIONS` | 传 `appid`、`platform`，成功返回 `success` 和当前基准 `base`，其值为 `{ _id, version }` 或 `null`。 |
| `publishWgtVersion` | `UPDATE_OPENDB_APP_VERSIONS` | 传版本 `id`、布尔值 `generateDiff`、`requestId`。`false` 保留已有差量；`true` 须传 `baseVersionId`，首次生成用当前上线基准，重新生成用原基准。已在线版本重新生成还须传 `rebuildOnly: true`。成功返回 `success`、`id` 和可选的 `wgt_diff`。 |
| `unpublishWgtVersion` | `UPDATE_OPENDB_APP_VERSIONS` | 传 `id`，下线蒸汽 WGT，成功返回 `{ success: true }`。 |
| `deleteWgtVersion` | `DELETE_OPENDB_APP_VERSIONS` | 传 `id`、布尔值 `deleteFiles`，仅删除线下蒸汽 WGT，成功返回 `success` 和 `cleanupPending`。 |
| `cleanupWgtReleaseFiles` | `DELETE_OPENDB_APP_VERSIONS` | 无业务参数，分批清理待删产物，成功返回 `success` 和 `cleanupPending`。 |
| `buildWgtDiff` | `UPDATE_OPENDB_APP_VERSIONS` | 独立制包并上传。见[独立制包 API](./README-build-wgt-diff.md#独立制包-api)。 |

两个 `getApp*` 查询命中时附 `success: true`，无记录时返回 `{ success: false }`。

## 文件运维与本地检查

- `getFileSha256` 直接使用 HTTP(S) 链接。`qiniu://` 文件 ID 必须提供 `domain`，其余文件 ID 通过内置存储取临时链接。传了 `domain` 时先尝试七牛 `qhash/sha256`，失败再流式计算。流式计算约有 100 秒预算，空闲超时 15 秒，拒绝非 200、压缩及截断响应。
- `deleteFile` 检查版本记录的全量包和差量包引用，内置存储还检查版本 `url`。`obsolete_file_ids` 不阻止该接口删除，蒸汽发布清理会额外检查这些引用。收到 `文件仍被版本记录引用` 时，先核对版本记录和存储域名。
- 云函数配置为 Node.js 18，超时 120 秒。用 Node.js 18+ 在云函数目录运行本地查版和摘要测试。查版使用数据库桩，摘要测试使用本地 HTTP 服务。

```sh
node --test tests/check-version.test.js tests/get-file-sha256.test.js
```

发布操作、部署和制包验证见[蒸汽 WGT 发布与差量制包](./README-build-wgt-diff.md)。版本字段定义见[版本表 Schema](../../database/opendb-app-versions.schema.json)。
