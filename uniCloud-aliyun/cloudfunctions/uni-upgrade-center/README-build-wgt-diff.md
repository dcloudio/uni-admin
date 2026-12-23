# 蒸汽 WGT 发布与差量制包

## 管理端发布

1. 在 uni-admin 的升级中心新增 WGT 版本。勾选「蒸汽模式」，单选 Android、iOS 或鸿蒙 Next。上传该平台的全量 `.wgt` 或 `.zst`，等待 SHA256 计算完成，并填写最低基座版本。
2. 开启「上线发行」后，页面会查询同 AppID、同平台的当前上线基准。确认基准后可开启「生成差量 WGT」。开关默认关闭，无基准时可直接发布全量。目标版本必须高于当前上线版本。
3. 提交后，新增页先保存线下草稿。选择差量发布时，服务端先准备差量产物，再通过同一个事务上线新版、下线旧版并关联差量。新版始终保留全量包。带差量的版本可在详情页查看基准版本、大小、SHA256 和下载入口。

已有差量包的版本在编辑、下线和重新上线时默认保留差量包。开启「提交时重新生成」后，使用原基准的全量包重新制包，成功后才替换旧差量。原基准可以下线；若原记录或全量文件已删除，则无法重制，但不影响已有差量的下发。

发布失败时先到详情页确认状态。制包失败会保留草稿和当前上线版本。若提示基准已变化，刷新并确认新基准后重试，也可关闭差量继续发布。请求超时且结果未知时，API 调用方可用同一版本 `id`、相同发布选项和同一 `requestId` 重试，已提交的请求会返回原回执。

已发布版本的包和版本身份不可修改，换包时新建版本。删除蒸汽 WGT 前先下线。选择连同文件删除后，若提示仍有待清理文件，可在版本列表使用「清理待删除 WGT」重试。发布清理会跳过仍被版本记录引用的文件。管理 API 和权限见[主 README](./README.md#action-与权限)。

## 差量匹配

`checkVersion` 先按[查版决策顺序](./README.md#决策顺序)选出可下发的 WGT，再检查该记录的 `wgt_diff`。只有下表条件全部满足才下发差量。

| 检查项 | 差量命中条件 |
| --- | --- |
| 客户端和平台 | `is_vapor === true`，请求平台为 Android、iOS 或 Harmony。记录的 `platform` 必须是只含该平台的数组。 |
| 协议和基准 | `wgt_diff.protocol === 1`，`wgt_diff.base_version` 与请求的 `wgtVersion` 严格相等。 |
| 摘要和大小 | 差量的 `sha256`、`base_sha256`、`target_sha256` 和全量记录的 `sha256` 都是 64 位十六进制字符串。`target_sha256` 与全量记录的 `sha256` 一致，忽略大小写。`size` 是安全的正整数，单位为字节。 |
| 可选基准摘要 | `wgt_base_sha256` 是当前资源版本对应的基准全量 WGT 的 SHA256。省略时跳过此项，其余条件照常判断。传入时须为字符串，并与 `base_sha256` 一致，忽略大小写。 |
| 差量地址 | `wgt_diff.url` 为有效的 HTTPS 地址，且无用户名和密码。 |

当前工作区的 `uni-upgrade-center-app` 会上报当前生效的 `wgtVersion`，在 uni-app x 上也会报告模式。该客户端目前未上报 `wgt_base_sha256`。

`101` 的顶层 `url` 和 `sha256` 始终对应实际下发的包。命中差量时，`file_id` 和 `file_domain` 也取差量信息，缺失则为空字符串，并附 `wgt_diff: { protocol, base_version, url, sha256, size }`。任一匹配条件不满足，包括基准摘要不符，都会下发全量 WGT。此时顶层字段对应全量包，响应省略 `wgt_diff`。

当前客户端使用顶层 `url` 下载，用顶层 `sha256` 校验蒸汽包，再交给 `uni.installWgt`。安装差量需要运行时支持对应的差量格式。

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
- 管理端差量发布要求两份全量包来自当前服务空间的内置存储或受信七牛扩展存储。内置地址使用 `<spaceId>.cdn.bspapp.com`，旧空间可识别 `mp-` 前缀。七牛绑定域名须列入 `WGT_RELEASE_QINIU_DOMAINS`，用逗号分隔。
- `manifest.json` 最大 1 MiB。每个 ZIP 最多 10000 个文件、20000 个条目和 20000 个隐式目录。路径最长 1024 字符、最多 64 段，条目须位于 `www` 内。制包会拒绝无效路径和校验失败的文件。
- 单次下载的连接和响应头超时分别为 5 秒和 15 秒。响应流空闲超时 15 秒，流总超时 40 秒。

## 本地验证

在云函数目录准备 Node.js 18+、`package.json` 中的依赖和 PATH 中的 `zstd`。CLI 从基准包读取 AppID 和平台。HBuilderX 在 macOS 本地运行云函数时也使用 `zstd` 命令，并补查常见的 Homebrew 路径。

```sh
node build-wgt-diff-cli.js "/path/to/base.wgt" "/path/to/target.wgt"
node build-wgt-diff-cli.js "/path/to/base.wgt" "/path/to/target.wgt" "/path/to/output.wgt"
node --test tests/build-wgt-diff.test.js tests/create-wgt-diff.test.js
```

省略第三个参数时输出到当前目录的 `diff.wgt`。CLI 不覆盖已有文件，以 JSON 输出产物路径、大小、SHA256 和变更清单。制包测试使用本地文件和存储桩，缺少 `zstd` 时会跳过依赖它的用例。

`tests/release/publish-wgt-version.test.js` 依赖 HBuilderX 的 `uniCloudTest` 单元测试模式。`tests/release/publish-wgt-version.itest.js` 是需要服务空间和 `WGT_RELEASE_TEST_TOKEN` 的集成测试。
