# Personal Agent 接入

使用能打开同一工作区的设备运行 `planner`。命令以 `planner --help` 和子命令帮助为准，字段可用 `planner describe --json` 查询。

## 开始使用

先安装与服务端同版本的 CLI。运行 `planner config` 并输入浏览器使用的工作区地址，或从网页「设置 → Personal Agent」复制带地址的连接命令。CLI 会探测连通性，从网关明确给出的信号推荐认证，并在验证工作区成功后才保存。取消或验证失败时，原配置仍可使用。 [安装步骤](../README.md#连接-shell-agent)

```sh
planner config
planner doctor
planner --help
planner agent init ./planner-workspace
```

`planner agent init` 将工作区的 `AGENTS.md` 和 `MEMORY.md` 复制到指定目录。已有本地文件会保留。网页「设置 → Personal Agent」可查看和编辑服务端文件。用 `planner agent read AGENTS.md` 或 `planner agent read MEMORY.md` 获取当前内容。

`MEMORY.md` 保存已确认的长期偏好、项目别名和写作约定。获得授权后，用 `planner agent write MEMORY.md --file PATH` 保存。基于已有内容编辑时，先用 `planner agent read MEMORY.md --json` 取得 `version`，提交时传 `--base-version VERSION`。本地文件可通过同一写命令上传。

`planner overview` 按需读取当前安排与查询线索。需要原文时可用 `planner search "标题关键词" --json` 找到对象，再查看详情。

`--server` 或 `PLANNER_SERVER` 可临时指定地址。`planner doctor --json` 适合脚本检查连接。它会报告认证状态和工作区信息，帮助定位地址、DNS、TLS、重定向或访问策略问题。

## 认证

无需凭证的入口只需验证地址。HTTPS 网关能识别时，`planner config` 会给出默认预设。缺少明确认证信号时，按入口管理员提供的方式选择。Cloudflare Access 使用具有 Service Auth 权限的服务令牌，CLI 会隐藏 Client ID 和 Client Secret 的输入。 [Cloudflare 服务令牌](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)

```sh
planner config --server https://planner.example.com
planner config auth show
planner doctor
```

轮换凭证时重跑相应的 `planner config auth set cloudflare`、`planner config auth set bearer`、`planner config auth set basic` 或 `planner config auth set custom`。自定义预设接收一个请求头 JSON 对象。新凭证验证成功后才替换本地配置。如果网关允许新旧凭证并存，先验证并切换客户端，再注销旧凭证。

认证只发送到绑定的 HTTPS Origin，主机名或端口变化就需要相应的认证。CLI 会停止在重定向响应。`planner config auth show` 和 `planner doctor` 显示认证状态，`planner config show` 查看已保存的配置。三者均不显示凭证。

远程服务器和无人值守 Agent 通过任务运行器注入 `PLANNER_AUTH_TYPE`、`PLANNER_AUTH_ORIGIN` 及预设所需的变量。没有保存地址时，CLI 直接使用 `PLANNER_AUTH_ORIGIN`。运行 `planner doctor --json` 验证后即可执行业务命令。环境凭证只在绑定地址生效，优先于本地配置，且不会写入文件。 [变量表](../cli/README.md#authentication)

`planner config auth clear` 清除本地保存的认证并保留工作区地址。清理无人值守任务时，从运行器移除环境凭证。停用或泄露的凭证应从签发网关撤销。

## 查找与直接操作

```sh
planner workspace inbox --json
planner search '样本 + 校验' --type all --json
planner context PROJECT_UUID --limit 20 --json
planner record show RECORD_UUID --json
planner record list --scope home --json
planner capture '新的观察，稍后整理'
planner capture '下次回顾时核对这段记录' --remind-on-home
planner record add '完成对照组复核' --link '科研 / 项目名称'
planner item add '核对原始读数' --parent PROJECT_UUID --attention next
```

首页提醒默认关闭，独立于整理状态。可用 `recordUpdate` 将 `remindOnHome` 写入 `fields`。

请先搜索已有对象，保留原始观察，依据实际内容决定是否需要事项、归属和日期。只有获得直接写入授权时才使用写命令。多项直接操作可以用 `planner preview --file batch.json` 检查后调用 `planner apply --file batch.json`，沿用同一命令 ID 重试。成功后回报实际改动和 `undoId`。详情见 `planner apply --help`。

## 共享待审阅区

先用 `planner overview` 阅读正式安排和独立的「待审阅建议」章节。用相同关键词分别搜索正式内容和建议。待审 Item 只代表拟议安排，待审 Record 的正文也需要确认后才能作为已记录的事实。

```sh
planner search '访谈' --json
planner search '访谈' --scope pending --json
planner item ITEM_UUID --scope pending --json
planner record show RECORD_UUID --scope pending --json
planner changes show --json
planner changes list --json > observed.json
```

待审搜索结果每行对应一个操作。`id` 是内容 ID，`confirmed` 是正式对象（新增时为空），`proposed` 是建议，`edits` 和 `effective` 显示人工编辑和最终操作。查看某对象的所有待审操作时传其 ID。新建对象跨设备、跨批次和审批后均使用同一 ID。

要补充子事项、关联记录或注明待审来源，可以直接在新意图的 `parent`、`item`、`record` 或 `refs` 中写 `{"id":"UUID"}`。附上读到该建议时的上下文。服务会解析创建依赖并在审批时绑定来源修订。修改已有建议时直接提交字段，无需取回和重写批次文件。

```sh
printf '%s\n' '{"fields":{"dueDate":"2027-02-01"}}' |
  planner changes edit ITEM_UUID --context observed.json --file -
planner changes withdraw CONTENT_UUID --context observed.json
planner changes show BATCH_UUID --json
planner changes load new.json --replace BATCH_UUID --context observed.json
planner changes discard BATCH_UUID --context observed.json
```

这些写命令分别使用读取时的上下文。再次修改前重新读取。一个对象有多个待审操作时，在 edit 的 JSON 中提供 `group` 和从零开始的 `action`，withdraw 使用 `--group` 和 `--action`。服务拒绝冲掉人工编辑、移除仍被引用的前置内容或使用过期修订。批次替换一次生效。编辑或撤回后遇到网络中断，重新读取目标即可核对结果。

## 送审变更

1. 如果会引用已有对象，先用 `planner workspace --limit 1 --json > snapshot.json` 保存读工作区时的修订。也可直接使用 `planner context UUID --json` 的输出。读相关内容后，把拟改动作写成 UTF-8 JSON。

   ```json
   {
     "actions": [
       { "kind": "create", "title": "阅读研究笔记", "as": "阅读" },
       { "kind": "recordCreate", "body": "先看方法部分。", "links": [{ "item": "$阅读" }] },
       { "kind": "move", "item": "论文 / 补对照实验", "attention": "next" }
     ]
   }
   ```

   用唯一标题、完整路径或记录首行标题引用已有对象。重名时，按返回的候选细化路径或使用 `{"id":"UUID"}`。若工作区已更新，重新读取并核对意图。

2. 获得授权后，直接送审。Planner 会解析意图、填好内部字段，再返回审阅链接。只创建新对象时可省略 `--context`。可以用 `planner changes load -` 从标准输入送审。每次载入追加一个批次，其他设备可以继续补充。

   ```sh
   planner changes load intent.json --context snapshot.json
   ```

   如果连接中断，CLI 会给出重试文件。用 `planner changes load --file PATH` 重发同一次送审。定期任务可在意图顶层加 `"key": "weekly-review-2026-12-07"`。同一工作区中，重复送审相同意图会返回原审阅，即使原批次已应用。改动意图后使用新的 key。

3. 打开返回的 `url` 指向的页面，或从网页「规划」进入「待审阅」。勾选要应用的变更组，点字段直接改值，也可保留当前值或恢复原建议。草稿自动保存。未选组在审批后继续留待审阅。涉及时程时可展开「时间线预览」，对比当前与拟应用安排。编辑后可直接点「应用所选变更」。产生冲突时面板会显示依据和当前值。
4. 成功后可在结果页撤销整批，或进入「历史 → Agent 活动」查看实际应用范围并撤销。`planner undo UNDO_UUID` 提供相同操作。

用 `groups` 代替顶层 `actions` 可拆成独立勾选的变更组。给前置组写 `"as": "prepare"`，后续组用 `"dependsOn": ["prepare"]` 声明依赖，Planner 会按依赖顺序执行。引用先创建的对象时用 `$别名`，Planner 会补齐组依赖。同一字段的连续修改按动作顺序执行。创建事项时可在同一动作设置计划日和截止日。送审使用服务通用的 2 MB JSON 请求体上限。

需要注明依据时，用 `refs` 引用已有对象，例如 `{"record":"试验观察"}`。顶层依据适用于所有组，组内依据只适用于该组。用 `planner describe --json` 查看完整 schema。

CLI 也可审阅并应用已获授权的明确选择，预览会包含网页草稿的最终编辑值。

```sh
planner changes preview --select GROUP_UUID --json > preview.json
planner changes apply --file preview.json --json
```

查看预览的 `changes` 和 `required`。例如，只指定待审子事项时，`required` 会列出创建父项目的前置组。两者均获授权后，再使用预览文件应用。`identity.selected` 包含两组，直接提交遗漏前置组的选择会被拒绝。若只批准父项目，单独预览并应用父项目即可，子事项继续待审。网页也会勾选并显示必要前置组，取消前置组会同时取消依赖它的组。

预览身份同时携带草稿修订、工作区修订与命令 ID。遇到草稿、来源或业务冲突，重新读取并核对后再执行。若连接中断，用同一份 `preview.json` 重试。

## 周回顾

`planner review --from YYYY-MM-DD --to YYYY-MM-DD --full --json` 一次读出指定期间的完整原文、实际结束事项和当前安排。省略 `--item` 可纳入未关联项目的记录。 [外部 Agent 的周报约定](../cli/agent-workspace/AGENTS.md#写周报)

## 宿主机 Unix socket

用 `npm run --silent agent -- describe` 查看 Agent API。HTTP 和 Unix socket 都使用 `/api/agent` 下的查询与命令。生产 YAML 使用 `agent.enabled: true` 启用同一系统用户可用的 Unix socket，开发默认启用。可用 `--config /absolute/path/to/production.yaml` 或 `--dev` 指定环境。
