# 升级中心：WGT 全量更新与 WGTU 差量更新

**同一 AppID、同一平台只上线一个蒸汽 WGT 版本。** 该版本始终保留全量 WGT，还可以附带一个差量包（WGTU）。差量包不是独立的发行版本，不需要让新旧两个版本同时在线。

[管理端发布](#管理端发布) · [升级示例](#升级示例) · [编辑与重新生成](#编辑与重新生成) · [下线与删除](#下线与删除) · [查版排查](#查版排查) · [发布管理接口](#发布管理接口) · [独立制包 API](#独立制包-api) · [部署与验证](#部署与限制)

## 管理端发布

在 uni-admin 的「升级中心 → 版本管理 → 发布新版」中选择「WGT 资源包」。先根据客户端的编译模式选择包类型，再上传**目标版本的全量包**。

| 类型 | 平台选择 | 上传格式 | 差量更新 |
| --- | --- | --- | --- |
| 普通 WGT | 可多选适用平台 | `.wgt` | 不支持 |
| uni-app x 蒸汽 WGT | 勾选「蒸汽模式」，单选 Android、iOS 或鸿蒙 Next，各平台分别发布 | `.wgt` 或 `.zst` | 可选，按协议 1 生成 |

1. 填写版本号和更新内容。版本号用 `.` 分隔，例如 `2.1.8`，上线时须高于当前线上版本。蒸汽包上传后等待 SHA256 计算完成。
2. 填写「原生 App 最低版本」`min_uni_version`，即运行本次资源所需的最低原生版本。若依赖新 API 或原生模块，填写已包含这些能力的最低 App 版本。页面可能带出上一版的值，请核对。**不要直接填差量基准版本。**
3. 按需设置更新方式。静默更新在后台下载安装，下次启动生效，不能同时开启「安装提醒」或「强制更新」。如运行中的页面不能安全使用新资源，应避免静默更新。发布前请核对目标应用商店的更新政策。
4. 开启「上线发行」。蒸汽包首次发布没有基准，直接发布全量；后续发布时，管理端会查询同 AppID、同平台当前上线的蒸汽版本。确认基准后可开启「生成差量 WGT」，默认关闭。
5. 提交蒸汽版本时，管理端先保存草稿。若选择生成差量，云函数先制包，再通过同一事务上线新版、下线旧版并关联差量。制包失败时，草稿和旧线上版本仍保留，可从详情页重试或改为只发布全量。

![WGT 资源包发布表单](https://vkceyugu.cdn.bspapp.com/VKCEYUGU-a90b5f95-90ba-4d30-a6a7-cd4d057327db/ec916cde-0d0e-4bf3-a735-643ea2a45b74.png)

## 升级示例

假设同一平台目前上线 `2.1.7`。上传 `2.1.8` 全量包，最低原生版本为 `2.1.6`，选择基于 `2.1.7` 生成差量。发布成功后，`2.1.7` 自动下线，`2.1.8` 的版本记录同时保存全量下载信息和 `wgt_diff`。

以下请求均为同一应用、同一平台的蒸汽客户端，且没有优先下发的原生整包：

| 原生版本 `appVersion` | 当前资源 `wgtVersion` | `checkVersion` 返回 |
| --- | --- | --- |
| `2.1.6` | `2.1.6` | `101`，直接下载 `2.1.8` 全量包，不必先升级到 `2.1.7` |
| `2.1.6` | `2.1.7` | `101`，命中基准，下载从 `2.1.7` 升到 `2.1.8` 的差量包 |
| `2.1.6` | `2.1.7`，但上报的基准摘要不符 | `101`，下载 `2.1.8` 全量包 |
| `2.1.6` | `2.1.8` | `0`，已是目标版本 |
| `2.1.5` | `2.1.7` | `0`，原生版本过低，即使资源版本匹配也不下发 WGT |

**最低原生版本决定能否更新，差量基准决定下载哪个包。** 未命中差量时，服务端在查版阶段选用目标版本的全量包；这不表示下载或安装失败后客户端会自动重试全量包。

## 编辑与重新生成

在版本详情的「差量 WGT」中可查看基准版本、大小、SHA256 和下载链接。已发布的蒸汽版本不可更换全量包或修改版本号，换包请新建版本。

- **普通编辑、下线、重新上线**：默认保留已有差量包，不重新制包。
- **重新生成**：编辑时保持或开启「上线发行」，在「差量 WGT」中开启「提交时重新生成」。线上版本无需先下线。云函数按已保存的 `wgt_diff.base_version_id` 读取原基准，而不是将当前线上版本当作基准。
- **替换失败**：原差量包仍保留。重新生成会核对应用、平台、版本及全量包摘要，只有新差量提交成功后，旧差量才进入清理流程。

## 下线与删除

**下线不等于删除。** 以上述 `2.1.7` 为例，`2.1.8` 的差量已经生成，查版只需读取 `2.1.8` 的记录。客户端使用本地已安装的 `2.1.7` 资源应用差量，无需从服务器下载旧版全量包。

| 对 `2.1.7` 的操作 | `2.1.8` 已有全量与差量下发 | 按原基准重新生成差量 |
| --- | --- | --- |
| 仅下线，保留记录和全量文件 | 不受影响 | 可以 |
| 仅删除记录，保留全量文件 | 不受影响 | 不可以，原基准 ID 已无法查到 |
| 删除记录及其文件 | 不受影响 | 不可以，原基准记录和文件均不可用 |

如需重新生成 `2.1.8` 的差量，建议只下线 `2.1.7`，保留其记录和全量文件。后续基于 `2.1.8` 生成 `2.1.9` 的差量只需要 `2.1.8` 的全量包，不依赖 `2.1.7`。

删除蒸汽版本前须先将其下线。在详情页删除或列表批量删除时，无论选择「仅删除记录」还是「删除记录及安装包」，管理端都会检查是否还有差量包使用这些基准。若有，会列出受影响的版本和平台，选择「继续删除」后才执行。批量操作不提示同批删除的差量版本。查询失败时取消本次删除。

选择「删除记录及安装包」会清理该记录的全量包、差量包及废弃文件，跳过仍被其他记录引用的文件。若仍有待清理文件，可在版本列表使用「清理待删除 WGT」重试。

## 查版排查

客户端调用 `uni-upgrade-center` 的 `checkVersion`，在 `data` 中平铺 `action`、`appid`、`appVersion`、`wgtVersion` 以及模式标记。蒸汽客户端应传布尔值 `is_uniapp_x: true`、`is_vapor: true`。直调时平台取 `context.OS`，为空时取 `context.osName`。鸿蒙的 `harmonyos` 对应数据库中的 `Harmony`，不是 `app-harmony`。URL 化请求按 `User-Agent` 识别，详见[查版请求与响应字段](./README.md#查版请求与响应字段)。

| 现象 | 优先检查 |
| --- | --- |
| `-102` 请求错误 | 必填字段是否齐全，URL 化请求体是否为有效 JSON 对象 |
| `-101` 暂无更新 | AppID 和识别到的平台下，是否有 `stable_publish: true` 的版本 |
| `0` 已是最新版本 | 是否匹配客户端模式，目标版本是否同时高于 `appVersion` 和 `wgtVersion`，`min_uni_version` 是否已填写且不高于 `appVersion` |
| `102` 整包更新 | 是否优先命中了原生整包，或 WGT 的最低原生版本不满足 |
| `101` 但没有 `wgt_diff` | 已有 WGT 更新，返回的是全量包。按下表检查基准和差量元数据 |

蒸汽客户端只匹配蒸汽 WGT（记录的 `is_vapor` 或历史字段 `isVapor` 为 `true`）。非蒸汽 uni-app x Android 不参与 WGT 更新；其他非蒸汽客户端只匹配普通 WGT。

## 差量匹配

`checkVersion` 先按[查版决策顺序](./README.md#决策顺序)选出可下发的 WGT，再检查该记录的 `wgt_diff`。只有下表条件全部满足才下发差量。

| 检查项 | 差量命中条件 |
| --- | --- |
| 客户端和平台 | `is_vapor === true`，请求平台为 Android、iOS 或 Harmony。记录的 `platform` 必须是只含该平台的数组。 |
| 协议和基准 | `wgt_diff.protocol === 1`，`wgt_diff.base_version` 与请求的 `wgtVersion` 严格相等。 |
| 摘要和大小 | 差量的 `sha256`、`base_sha256`、`target_sha256` 和全量记录的 `sha256` 都是 64 位十六进制字符串。`target_sha256` 与全量记录的 `sha256` 一致，忽略大小写。`size` 是安全的正整数，单位为字节。 |
| 可选基准摘要 | `wgt_base_sha256` 是当前资源版本对应的基准全量 WGT 的 SHA256。省略时跳过此项，其余条件照常判断。传入时须为字符串，并与 `base_sha256` 一致，忽略大小写。 |
| 差量地址 | `wgt_diff.url` 为有效的 HTTPS 地址，且无用户名和密码。 |

`101` 的顶层 `url` 和 `sha256` 始终对应实际下发的包。命中差量时，`file_id` 和 `file_domain` 也取差量信息，缺失则为空字符串，并附 `wgt_diff: { protocol, base_version, url, sha256, size }`。任一匹配条件不满足，包括基准摘要不符，都会下发全量 WGT。此时顶层字段对应全量包，响应省略 `wgt_diff`。

客户端应使用顶层 `url` 下载，用顶层 `sha256` 校验蒸汽包，再交给 `uni.installWgt`。安装差量需要运行时支持对应的差量格式。

## 发布管理接口

以下接口属于云函数 `uni-upgrade-center`，业务参数放在 `event.data` 或 `event.params`，鉴权规则见 [action 与权限](./README.md#action-与权限)。管理端发布和重新生成使用 `publishWgtVersion`，不需要额外调用 `buildWgtDiff`。

| `action` | 权限 | 参数与作用 |
| --- | --- | --- |
| `getWgtDiffBase` | `READ_OPENDB_APP_VERSIONS` | 传 `appid`、`platform`，返回当前上线基准 `base: { _id, version }` 或 `null`，用于首次生成 |
| `publishWgtVersion` | `UPDATE_OPENDB_APP_VERSIONS` | 传版本 `id`、布尔值 `generateDiff`、`requestId`，按下表选择制包方式。成功返回 `success`、`id` 和可选的 `wgt_diff` |
| `unpublishWgtVersion` | `UPDATE_OPENDB_APP_VERSIONS` | 传 `id` 下线版本，成功返回 `{ success: true }` |
| `deleteWgtVersion` | `DELETE_OPENDB_APP_VERSIONS` | 传 `id`、布尔值 `deleteFiles` 删除线下版本，返回 `success` 和 `cleanupPending` |
| `cleanupWgtReleaseFiles` | `DELETE_OPENDB_APP_VERSIONS` | 无业务参数，分批清理待删产物，返回 `success` 和 `cleanupPending` |
| `buildWgtDiff` | `UPDATE_OPENDB_APP_VERSIONS` | [独立制包](#独立制包-api)，不发布版本 |

| `publishWgtVersion` 用途 | `generateDiff` | `baseVersionId` | `rebuildOnly` |
| --- | --- | --- | --- |
| 发布全量或保留原差量重新上线 | `false` | 不传 | 不传 |
| 首次生成差量并上线 | `true` | 当前上线基准 ID | 不传 |
| 重新生成差量并上线 | `true` | 原基准 ID | 不传 |
| 已在线版本原地重新生成 | `true` | 原基准 ID | `true` |

若提示基准已变化，先刷新页面核对。请求超时且结果未知时，用同一版本 `id`、相同发布选项和同一 `requestId` 重试，已提交的请求会返回原回执。新的发布或重制操作应使用新的 `requestId`。

## 独立制包 API

`buildWgtDiff` 只制作并上传差量文件。先准备可下载的目标全量包，无需先建目标版本记录。调用需要 `UPDATE_OPENDB_APP_VERSIONS` 权限或 `admin` 角色。客户端自动填充 `uniIdToken` 时可省略显式传值。

```javascript
async function buildDiff(appid, platform, fileID, { domain, baseVersionId } = {}) {
  const { result } = await uniCloud.callFunction({
    name: 'uni-upgrade-center',
    timeout: 115000,
    data: {
      action: 'buildWgtDiff',
      uniIdToken: uni.getStorageSync('uni_id_token'),
      params: { appid, platform, fileID, domain, baseVersionId },
    },
  });
  return result;
}
```

| `params` | 用法 |
| --- | --- |
| `appid` | 升级中心登记的 AppID，用于查基准和组织产物路径。两份包的包内 AppID 必须一致，可与登记 AppID 不同。 |
| `platform` | `Android`、`iOS` 或 `Harmony`，须和两份包的单平台元数据一致。鸿蒙包使用 `app-harmony`。 |
| `fileID` | 目标全量包的文件 ID，或不含用户凭据的 HTTP(S) 下载地址。 |
| `domain` | 目标包为 `qiniu://` 文件 ID 时，传入扩展存储绑定域名。 |
| `baseVersionId` | 可选，指定基准记录 ID。省略时按 `create_date` 降序查找，时间相同按 `_id` 降序。显式指定和自动查找都要求同 AppID、同单平台、`type: 'wgt'`、`stable_publish: true` 和 `is_vapor: true`。 |

没有合格基准时返回失败。两份输入都须为 uni-app x 蒸汽全量包。独立制包允许同版本，目标的版本名和版本码均不得低于基准。基准记录的 `version` 须与包内版本名一致。管理端以差量方式发布时，还会核对目标记录的版本名，以及两份全量包的 SHA256。

成功返回 `{ success: true, fileID, url, size, sha256, baseVersionId, baseVersion, targetVersion, added, changed, deleted }`。`size` 为字节数，文件清单为以 `/` 开头的相对路径。产物存入内置云存储 `upgrade-diff/<appid>/<随机目录>/diff.wgt`。产物是 zstd 压缩的 STORE ZIP，含新增和修改的完整文件及 `www/manifest.json`，删除清单在 `app-wgtu.deleteFiles` 中。

失败返回 `{ success: false, errMsg }`。超时信息通常带有下载、压缩或上传环节。超过云函数的 120 秒时限时由平台报错。如返回差量文件清理失败，按错误中给出的 `fileID` 核对后清理。

## 部署与限制

- 安装 `package.json` 声明的依赖，部署 `uni-upgrade-center` 时一并上传 `zstd/zstd.node`。Linux x64 运行时使用该原生模块。
- 同步更新 `opendb-app-versions` 的 Schema、扩展触发器和索引。发布状态、回执和清理任务使用同一集合内的 `wgt-release-` 保留记录，由云函数维护。上线、下线和删除走发布管理接口。首次接管时若提示历史上线记录冲突，先处理同 AppID、同平台的线上记录。
- 管理端差量发布要求两份全量包来自当前服务空间的内置存储或受信七牛扩展存储。阿里云的 `url` 需与 `file_id` 对应的 `https://<spaceId>.cdn.bspapp.com/路径` 一致，旧空间可识别 `mp-` 前缀。支付宝云和腾讯云的 `file_id` 为 `cloud://<spaceId>/路径`，`url` 可为同一文件 ID 或临时 HTTPS 地址，制包时按 `file_id` 重新获取下载链接。七牛绑定域名须列入 `WGT_RELEASE_QINIU_DOMAINS`，用逗号分隔。
- `manifest.json` 最大 1 MiB。每个 ZIP 最多 10000 个文件、20000 个条目和 20000 个隐式目录。路径最长 1024 字符、最多 64 段，条目须位于 `www` 内。制包会拒绝无效路径和校验失败的文件。
- 单次下载的连接和响应头超时分别为 5 秒和 15 秒。响应流空闲超时 15 秒，流总超时 40 秒。

<!-- ## 本地验证

在云函数目录准备 Node.js 18+、`package.json` 中的依赖和 PATH 中的 `zstd`。CLI 从基准包读取 AppID 和平台。HBuilderX 在 macOS 本地运行云函数时也使用 `zstd` 命令，并补查常见的 Homebrew 路径。

```sh
node build-wgt-diff-cli.js "/path/to/base.wgt" "/path/to/target.wgt"
node build-wgt-diff-cli.js "/path/to/base.wgt" "/path/to/target.wgt" "/path/to/output.wgt"
node --test tests/build-wgt-diff.test.js tests/create-wgt-diff.test.js tests/check-version.test.js
```

省略第三个参数时输出到当前目录的 `diff.wgt`。CLI 不覆盖已有文件，以 JSON 输出产物路径、大小、SHA256 和变更清单。制包测试使用本地文件和存储桩，缺少 `zstd` 时会跳过依赖它的用例。

`tests/release/publish-wgt-version.test.js` 依赖 HBuilderX 的 `uniCloudTest` 单元测试模式。`tests/release/publish-wgt-version.itest.js` 是需要服务空间和 `WGT_RELEASE_TEST_TOKEN` 的集成测试。
 -->
