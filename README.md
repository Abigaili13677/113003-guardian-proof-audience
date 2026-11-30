# 跨馆青少年报名的监护证明与到龄接续

本地资料供登记核对使用。姓名、机构、稿件、材料与凭据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `relations.json` 存放年龄区间证明、监护人范围和主体更正。
- `courses.json` 存放跨馆共同班次、保留条件和安全等级。
- `roster.json` 存放报名意向、旧签到及待确认候补。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
npm run service
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 报名与校验服务（service.cjs）

`createService({ relations, courses, roster })` 载入合成证明并提供实际报名与校验；也可用 `createServiceFromDirectory(directory)` 直接读取资料目录。所有判断都在给定的相对时点 `at` 上求值，不依赖系统时钟。

### 最小化披露

- 场馆只拿到年龄**区间**（如 `youth`、`self-consent`）与行为人是否有权，回执不含确切生日、监护争议细节或学员在其他场馆的报名内容。
- 跨馆联办课程的重复报名只返回通用代码 `DUPLICATE_COURSE_ENROLLMENT`，不指明另一场馆。
- 场馆视图 `venueView(venue)` 只列出本馆参与班次的最小化回执。

### 校验与监护规则

- `verify` 依次核对报名开放时间、课程年龄范围（`age_brackets`，缺省接受任一已核实区间）、行为人权限。
- 监护权只在关系证明明确覆盖该活动（`scope`）且未到期、未撤回、未处于争议时有效；到期分钟不计入（`at >= until` 即失效）。
- `contested` 标记暂停该 scope 的全部监护权限：安全责任活动（`safety: true` 或 `activity: outdoor`）报名暂停并保留意向；已有合法依据的普通活动继续办理。
- 不带有效时段的 `corrected` 表示争议解除、原授予恢复；带时段的 `corrected` 是替代授予；`withdrawn` 使更早的普通授予失效。暂停或未完成的意向可用 `retryIntent` 按新依据重办，已进班历史记录始终保留原依据、服务不改写。
- 达到自行确认年龄（`self_confirm_from` 或 `self-consent` 证明核实点）后，旧监护人的新报名、代确认与取消一律返回 `SELF_CONFIRM_REQUIRED`，只能由本人办理。

### 席位、保留期与候补

- 同一联办课程同一人只保留一个有效席位，最早意向优先；满员返回 `CLASS_FULL` 并进入候补。
- 已办且仍符合年龄范围的席位保留一次本人确认机会：`confirmSelf` 仅在到龄后且 `confirm_by` 之前有效，边界分钟即关闭；无 `confirm_by` 的班次保留至开课前。
- `releaseExpired` 实际释放到期未确认或已超龄的席位，并立即按候补人**当前**资格重新核对；资格不符的候补跳过并保留。
- 候补接续一律新建席位与回执，只引用候补人自己的证明，不携带原监护人身份或原报名信息。
- `withdraw` 支持本人主动退出或合法监护人取消，释放后同样触发候补接续。

### 命令行

```sh
# 时点 47 核对 g1 能否替 kid-7 办理 outdoor 班次（预期 GUARDIANSHIP_PAUSED）
node service.cjs verify --person kid-7 --class class-b --actor g1 --at 47
# 处理至某一时点：意向占席、重复拦截、保留期释放与候补接续，附各场馆最小化回执
node service.cjs run --at 63
# 本人在保留期内重新确认（--venue 可选，用于指定出具回执的场馆）
node service.cjs confirm --person kid-7 --course science-m --at 62 --venue hall-a
# 查看单个场馆视角的回执
node service.cjs venue --venue hall-b --at 50
```

校验结论代码集中在模块导出的 `Reason`，配套中文说明在 `ReasonMessage`。
