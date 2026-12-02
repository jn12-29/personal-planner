# Personal Agent 接入

网页和已获同一工作区访问权限的 Shell Agent 可编辑同一份数据。Agent 的命令和字段由 `planner --help`、子命令帮助与 `planner describe --json` 提供。

## 从另一台设备连接

在能打开工作区的设备安装 Node.js 24 或更新版本。下载对应 [GitHub Release](https://github.com/jn12-29/personal-planner/releases) 的 `planner-cli.tgz`。私有仓库需要登录并具备权限。

```sh
npm install -g ./planner-cli.tgz
planner --version
planner config set server http://TAILSCALE_IP:PORT
planner doctor
planner --help
planner memory > memory.md
```

`--server` 或 `PLANNER_SERVER` 可指定临时连接地址。`doctor` 显示工作区模式和版本。CLI 使用网页的 TCP 来源白名单，可直接使用相同地址。`memory.md` 是生成时的快照，每次处理前重新生成。

## 查找与直接操作

```sh
planner workspace inbox --json
planner search '样本 + 校验' --type all --json
planner context PROJECT_UUID --limit 20 --json
planner record show RECORD_UUID --json
planner capture '新的观察，稍后整理'
planner record add '完成对照组复核' --link PROJECT_UUID
planner item add '核对原始读数' --parent PROJECT_UUID --attention next
```

请先搜索已有对象，保留原始观察，依据实际内容决定是否需要事项、归属和日期。只有获得直接写入授权时才使用写命令。多项直接操作可以用 `planner preview --file batch.json` 检查后调用 `planner apply --file batch.json`，沿用同一命令 ID 重试。成功后回报实际改动和 `undoId`。详情见 `planner apply --help`。

## 生成并审阅变更文件

1. Agent 读取最新记忆和相关对象，参考 `planner changes --help` 在本机生成 UTF-8 JSON。文件携带当前 `epoch`、修订和来源引用。记录中的假设和未确认行动继续保留在原文。
2. 用户选择文件，或授权 Agent 载入。一个工作区可以有一份待审阅文件。只有明确要换掉它时使用 `--replace`。

   ```sh
   planner changes load next-week.planner-changes.json
   planner changes show --json
   ```

3. 打开返回的 `url` 指向的页面，或从网页「规划」进入「审阅变更文件」。勾选要应用的变更组，点字段直接改值，也可保留当前值或恢复原建议。草稿自动保存，原始文件保留。涉及时程时可展开「时间线预览」，对比当前与拟应用安排。编辑后可直接点「应用所选变更」。产生冲突时面板会显示依据和当前值。
4. 成功后可在结果页撤销整批，或进入「历史 → Agent 活动」查看实际应用范围并撤销。`planner undo UNDO_UUID` 提供相同操作。

文件级 `refs` 是所有组共享的依据。只支持一个独立建议的来源放在该组的 `refs` 中。修改已有字段时在 `base` 写入生成建议时读到的字段原值，便于和用户并发编辑的当前值比较。关联同文件新增事项时，使用该事项的 ID，保留创建组与引用组的依赖。

CLI 也可审阅并应用已获授权的明确选择，预览会包含网页草稿的最终编辑值。

```sh
planner changes preview FILE_UUID --select GROUP_UUID --json > preview.json
node -p 'JSON.stringify(require("./preview.json").identity)' > selection.json
planner changes apply FILE_UUID --file selection.json --json
```

预览返回的身份携带文件选择、草稿修订、工作区修订与命令 ID。遇到草稿、来源或业务冲突，重新读取并核对后再执行。若连接中断，用同一 `FILE_UUID` 与 `selection.json` 重试。

## 周回顾

`planner review --help` 提供可复用的命令序列。给出实际时间区间与主线，读取原始记录和已完成事项。用变更文件中的 `recordCreate` 保存整理后的 Markdown，附 `reviewPeriod`、`links` 与带修订的 `refs`。网页相关记录和搜索均可打开结果，详情可复制正文和定位来源。

## 宿主机 Unix socket

保留 `npm run --silent agent -- describe` 等本机命令。生产 YAML 使用 `agent.enabled: true` 启用同一系统用户可用的 Unix socket，开发默认启用。该配置只控制 socket。可用 `--config /absolute/path/to/production.yaml` 或 `--dev` 指定环境。原 Unix socket 路由与网页使用同一套业务命令。
