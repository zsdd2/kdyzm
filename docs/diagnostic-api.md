# 只读诊断 API

自动诊断使用独立凭据，不使用管理员网页的 8 小时会话。凭据不自动过期，服务重启后仍有效；管理员可以随时撤销。它可以读取所有账号的订单、物流和识别异常，但不能修改设置、同步 Cookie、触发采集、运行 AI 或修改订单。接口不会返回平台 Cookie、管理员密码、设备令牌或 AI 密钥。

首次配置：在后台“服务设置 → 基础设置 → 只读诊断 API”创建凭据并保存。完整凭据只显示一次，数据库只保存 SHA256 摘要。之后脚本直接携带凭据访问 API，后台网页可以关闭或退出。最多允许 10 个有效凭据；遗失后撤销并重新创建。修改管理员密码不会撤销这些独立凭据，停用脚本时应单独撤销。

以环境变量注入凭据，避免将它写入 URL、仓库或日志。部署使用已有 HTTPS 入口：

```powershell
$headers = @{ Authorization = 'Bearer ' + $env:PICKCODE_DIAGNOSTIC_TOKEN }
Invoke-RestMethod -Uri "$env:PICKCODE_BASE_URL/v1/diagnostics/status" -Headers $headers
```

| 方法与路径 | 用途 |
| --- | --- |
| `GET /v1/diagnostics/status` | 版本、服务器时间、只读范围、`expiresAt: null` |
| `GET /v1/diagnostics/accounts` | 账号标识、平台、最近完整成功时间、下次常规采集 `nextSyncAt` 与单查计划 `schedule.nextDetailAt` |
| `GET /v1/diagnostics/orders` | 按 `query`（标题/订单标识）、`platform`、`accountId` 查询订单 |
| `GET /v1/diagnostics/orders/:id` | 规范订单 ID 对应的时间字段、来源、精度、包裹、完整已保存物流与相关异常 |
| `GET /v1/diagnostics/recognition-tasks` | 异常任务、重试进度 |
| `GET /v1/diagnostics/recognition-review` | 每日复盘、规则版本、学习结果；只读，不触发学习 |
| `GET /v1/diagnostics/station-feedback` | 人工站点反馈、候选分析次数、规则版本与领取位置的脱敏结构标记 |
| `GET /v1/diagnostics/interactions` | 读取进程内交互诊断事件环形缓冲区 |

账号的 `schedule.today.routine`、`schedule.today.targeted` 分别统计北京时间当日启动的自动常规采集轮数和单查次数。
单查计划为 0 表示无待执行单查。次数不含手动任务，不代表平台 HTTP 请求数或识别成功次数。

订单列表使用 `limit`（默认 30，1–100）和 `after`（默认 0）。按响应 `nextCursor` 继续读取，直到为 `null`，筛选结果为空也可能有下一页。复盘接口默认 100 条，分页方式相同。订单详情返回数据库实际保留的物流记录，`logisticsTruncated` 表示上游或持久化阶段已截断，不代表接口可以恢复未保存的数据。未知时间保持 0/unknown，不用采集时间代替。

站点反馈按反馈流水倒序返回 `{items, nextCursor}`。`limit` 默认 50，范围为 1–100。下一页将字符串游标 `nextCursor` 作为 `before` 传入，直到游标为 `null`。`from` 和 `to` 可按最近更新时间筛选，使用包含边界的 Unix 毫秒值，缺省或传 0 表示该侧不限。时间筛选会产生 `items` 为空但仍有下一页的情况。

条目含 `feedbackRef`、`candidateRef`、反馈类型与状态、原因代码、版本、时间、已保存的分析次数和可用的失败类别。站点校验保存了具体字段时，另提供白名单内的字段名（failureFields）。`sourceStation` 与 `targetStation` 只提供存在、通用名称、非取件场所、柜位和目标是否已选等布尔标记。`deviceRuleReceipt.effectStatus` 为 `unverified`，表示该回执只确认规则版本已收取。此接口只读取已保存的记录。

诊断请求只有 GET 白名单；不支持的写方法返回 405，缺失/失效凭据返回 401，频控返回 429（每 IP 和每凭据各 120 次/分钟）。所有响应禁止缓存。HTTP OPTIONS 仅处理跨域预检，不返回诊断数据。

交互事件使用 `limit`（默认 50，1–100）与 `after` 或 `cursor` 游标分页。响应包含 `events`、`windowId`、`resetRequired`、`window`（`firstSeq`、`lastSeq`、`retained`、`dropped`、`total`）和 `nextCursor`。客户端应保存 `windowId` 并在后续请求带上；服务重启后窗口 ID 改变，响应会设置 `resetRequired: true` 并从当前窗口首条事件重新开始。事件只包含路由类别、结果、HTTP 状态、耗时、数量、紧凑模式等元数据；不会保存完整 URL、查询参数、请求体、账号/订单文本、短信、取件码、令牌或原始错误。缓冲区是进程内固定大小，服务重启后清空。

设备可以上传脱敏的客户端事件：

```json
{
  "events": [
    {
      "kind": "snapshot",
      "phase": "request",
      "result": "metadata_only",
      "status": 200,
      "durationMs": 123,
      "ageMs": 2000,
      "mode": "compact",
      "count": 1
    }
  ]
}
```

`POST /v1/device/diagnostics` 仅接受设备 Bearer 令牌，最多 50 条事件；成功返回 `202 { "accepted": 1 }`。`kind` 必须是 `snapshot`、`shipment_detail`、`operations`、`sync_job`、`accounts`、`feedback`、`recognition` 或 `other_device`；结果、数字、模式和 ACK 字段均有固定枚举及范围。未知字段、任意字符串、负数、超范围数字和空/过大的批次返回 400。只读诊断凭据不能调用此写入接口。

`phase` 区分 `request`、`import`、`sync` 和 `session`，同步的 `trigger` 区分 `manual`、`passive`、`order` 和 `enhancement`。手机批量上报的 `ageMs` 是事件产生至发送经过的毫秒数（最多 7 天），后台 `time` 是接收时刻，两者用于近似还原顺序，不能视为精确跨设备时钟。设备上报每分钟最多 6 次；手机上传至少间隔 30 秒。后台日志与手机普通事件重启清空，尚未升级的手机无法回传日志。

后台快照声明 `interaction_diagnostics_v2` 后，手机才上传以下扩展字段；只有 v1 能力时仍发送旧字段，待补报的失败摘要保留在本机：

本地优化版本的交互读取响应增加 `operations`：按本页出现的 `deviceKey + operationId` 关联当前留存窗口，返回 `collectionFailed`、`snapshotRequestSucceeded`、`coreExecuteSucceeded`、`importFailed` 和固定 `errorCodes`。`evidenceScope=retained_window`；`platform=unknown` 表示现有上报未携带平台信息。布尔值仅表示留存窗口内是否有对应证据，不能把 `false` 理解为业务成功，也不能把快照请求或核心执行成功理解为最新采集成功。相同操作在不同分页可重复出现，调用方按设备和操作 ID 去重。

识别复盘中 `learning.readinessReason` 为固定枚举：`READY`、`AI_DISABLED`、`LOGISTICS_DISABLED`、`CHANNEL_MISSING`、`CHANNEL_DISABLED`、`CREDENTIAL_MISSING`、`CHANNEL_INCOMPLETE`、`SERVICE_STOPPING`。它解释当前配置是否允许启动，不代表预算充足、模型可连接或规则已生效；具体运行结果仍须核对任务及证据。`STATION_EVIDENCE_MISSING` 表示站点两侧证据不完整，保留审核且不调用模型；新增有效证据后可重新审核。

| 字段 | 取值与含义 |
| --- | --- |
| `operationId` | 每轮同步随机产生的 32 位小写十六进制 ID；请求、导入、阶段耗时、ACK 和同步汇总共享该值，不来自业务标识 |
| `appBuild` / `dataVersion` | App 构建号（1–2147483647）；可选的 64 位十六进制实体版本 |
| `stage` | `sync`、`request`、`validation`、`import`、`store_lock`、`database_read`、`upgrade_backup`、`core_init`、`core_execute`、`json`、`projection`、`persistence`、`cursor_commit`、`ack` |
| `errorCode` | `none`、`network`、`unauthorized`、`invalid_response`、`stale_snapshot`、`stage_failed`、`cursor_failed`、`ack_rejected`、`collection_failed`、`credentials_unavailable`、`unavailable`；不读取异常消息 |
| `durationCapped` | 达到 120000ms 记录上限时为 `true`；此时 `durationMs` 只表示至少达到上限 |
| `failureSummary` | 仅同步失败汇总为 `true`，每轮仅一条；跨层阶段错误不作为独立故障计数 |
| `failureCapacity` / `failureRetained` / `failureDropped` | 手机失败摘要队列容量（当前 16）、待补报条数与累计溢出丢弃量（最多记录 10000） |

手机持久化最多 16 条已完成失败摘要，重启后补报，成功 ACK 后删除，换绑/撤权时清空。只保存上述固定元数据和用于计算年龄的本机时间，不保存业务载荷或异常消息。成功事件不落入此队列；没有同步完成不能据此推断为崩溃。汇总保留第一个失败阶段；阶段样本可能多次出现（例如数据库读取和提交），可按同一关联 ID 分析。后台在当前保留窗口内对同一设备与 `operationId` 的失败摘要重试去重，并将重复项计入 `accepted`，防止客户端重复补报。服务重启或事件被窗口淘汰后，消费者仍需按关联 ID 去重。

凭据管理仍需要管理员权限（`x-admin-token`），可直接调用，无需操作网页：

| 方法与路径 | 请求/响应 |
| --- | --- |
| `GET /v1/admin/diagnostic-tokens` | `{credentials: [{id, name, createdAt, revokedAt}]}` |
| `POST /v1/admin/diagnostic-tokens` | `{name}` → 201 `{token, credential}`，名称 1–80 字符 |
| `DELETE /v1/admin/diagnostic-tokens/:id` | `{revoked: true}`，立即撤销、幂等 |

管理员会话、设备令牌和诊断凭据相互独立，不能互换使用。

## 站名学习与日报排错

`GET /v1/diagnostics/recognition-review` 的可选顶层字段 `stationLearning` 汇总同码近时的站名证据。
`learning` 仍表示物流巡检。读取只做评估，不提交观察、不调用模型。站名学习汇总不含站名、取件码、运单、短信或设备标识。
`version=1`，`asOf` 是服务端评估时刻的 Unix 毫秒值。`enabled` 与 `autoApply` 反映当前学习与自动应用开关。

| 字段 | 统计方式 |
| --- | --- |
| `totals.observations` | 以后台首次记录时刻为准，取 `asOf` 前 90 × 24 小时内的证据，含起点。同一授权范围、同一站名模式下每张运单只计一次。冻结模式中的观察仍可计入。 |
| `totals.distinctWaybills` | 整个窗口内跨模式去重的观察运单数。同一运单可以出现在多种模式中。 |
| `totals.patterns` | 模式总数，分为收集中 `collecting`、待独立验证 `validating`、已验证 `validated` 和已冻结 `frozen`。 |
| `totals.active` | 已验证模式中通过开关、授权及容量检查的可用数，已包含在 `validated` 内。设备是否收到和采用需另行核对。 |
| `totals.holdoutPassed` / `holdoutFailed` | 达到样本门槛后新到站的不同运单，与目标站点一致或冲突的次数。它们属于观察的子集。 |
| `totals.withdrawn` / `rejected` | 窗口内记录的撤回数和被拒数。两者和观察数可能重叠，不能相加推算上报量。 |
| `today` | 北京时间当天零点至 `asOf`。观察、验证通过、验证失败、拒绝按后台首次记录日归属，撤回按撤回日归属。 |
| `byPlatform` | `jd`、`taobao`、`pdd` 各自的窗口内 `observations`、`holdoutPassed` 和 `holdoutFailed`。 |
| `reasons` | 按固定原因代码计数。既有单条证据的拒绝、重复，也有模式级的等待、冻结、禁用或容量限制，各项之和不能当作失败运单数。 |

每页都返回整个汇总，只有 `samples` 随游标翻页。`scripts/recognition-audit.mjs` 核对每页的白名单字段并保留首份汇总。
同一北京日期内 `asOf` 可以不同。日报增加 `day`、`status`、`available`、`complete` 和 `followup`，状态含义如下。

- `available` 表示汇总完整，可读取零值。开关关闭时仍可核对历史证据。
- `missing` 表示旧后台未提供该字段。`unavailable` 表示无法取得汇总、返回空值或版本不支持。两者均不输出计数，单独缺少此项不影响旧版复盘完成。
- `incomplete` 表示续页中断、字段不完整、计数非法、复盘日期不符或分页内容变化。不输出部分计数，本轮不推进成功缓存。
  若只有站名汇总异常，日报失败原因为 `STATION_LEARNING_INCOMPLETE`。读取错误保留原有失败分类。

`errorTriage` 由本地日报生成。`followup` 列出排查建议。各来源覆盖范围不同，不能相加作为全天故障数。

- `retainedAiReviews` 只统计复盘首页返回的识别建议，最多 100 条。`total` 含正常记录。`failures` 优先使用具体校验分类，
  缺少分类时保留 `AI_INVALID_RESULT`。`fields` 只计白名单字段名。
- `stationFeedback` 仅在全量复盘完整读完反馈后可用，否则为 `null`。`failedCandidates` 对北京时间近 15 个自然日内更新且仍失败的候选去重。
  `jsonParseCandidates` 与 `truncatedCandidates` 分别统计 `JSON_PARSE` 和有明确长度截断证据的 `OUTPUT_TRUNCATED`。
  `unlinkedFailedRows` 单列无法关联候选的失败记录。`reviewCandidates` 覆盖全部保留的待审候选，含窗口外待办。
- `interactions.uniqueFailures` 按本轮读取的失败摘要去重。`uncorrelatedErrorRecords` 是缺少操作标识的错误记录数。
  `coverageGap` 标明留存缺口。读取未完成时本项可为 `null`。ACK 仅能证明相应回执，不代表整轮同步成功或人工确认匹配。
  `failureCodes` 按同一设备和操作的首份失败摘要分类；`failuresWithCursorCommit` 为同轮也收到提交成功的失败数。
  `cappedFailures` 为同轮任一错误耗时触顶的失败数。两项均是失败子集，可能重叠。补报摘要可能早于阶段记录到达，不能用接收顺序判断发生顺序。
