# Personal Planner

> [!IMPORTANT]
> 本仓库已归档，保留 4.0.0 及此前版本的源码和发行包。Planner 的开发与维护已转至 [Personal Workspace](https://github.com/jn12-29/personal-workspace)。
>
> Planner 仍可独立运行。安装或升级请阅读 [Planner 使用说明](https://github.com/jn12-29/personal-workspace/tree/main/apps/planner) 和 [备份与恢复指南](https://github.com/jn12-29/personal-workspace/blob/main/apps/planner/docs/OPERATIONS.md)。下载时请选择 [Releases](https://github.com/jn12-29/personal-workspace/releases) 中以 `planner-v` 开头的版本。请在[新仓库提交问题](https://github.com/jn12-29/personal-workspace/issues)。
>
> Development continues in [Personal Workspace](https://github.com/jn12-29/personal-workspace). Planner remains available as a standalone application.

在自己的 Mac 上运行的单用户规划工具。用「随想记」保存想法与进展，用事项树拆解项目，用时间线查看计划、截止和跟进。外部 Shell Agent 可以读取同一工作区，并把建议交给你在网页审阅。

Personal Planner is a self-hosted, single-user workspace for tasks, notes and schedules.

![Personal Planner 规划页](docs/screenshots/desktop-plan.png)

## 在 Mac 上使用归档版本

安装 Node.js 24 或更新版本。打开最新正式版，下载并解压 `Source code`，在解压后的目录中运行以下命令。 [最新正式版](https://github.com/jn12-29/personal-planner/releases/latest)

```sh
npm ci
npm run build
npm start
```

首次启动使用空工作区，打开 [本机工作区](http://127.0.0.1:5173/)。数据保存在 `~/Library/Application Support/Personal Planner/Production/`，更新时继续使用同一数据目录。

需要让手机或其他电脑连接时，按示例创建配置文件。 [Tailscale 配置](docs/OPERATIONS.md#通过-tailscale-运行) · [后台运行、升级和备份恢复](docs/OPERATIONS.md)

在「设置 → 服务信息」点击「网络测速」，可检查到当前工作区的 HTTP 延迟和近似下载、上传速率。

## 连接 Shell Agent

在能打开工作区的设备上安装与服务端同版本的 CLI。重装会保留已验证的连接设置。

```sh
npm install -g https://github.com/jn12-29/personal-planner/releases/latest/download/planner-cli.tgz
```

首次运行 `planner config`，输入浏览器使用的工作区地址。CLI 会检查连通性，按需推荐认证并引导验证。也可以从网页「设置 → Personal Agent」复制带地址的连接命令。

```sh
planner config
planner doctor
```

换密钥时可用 `planner config auth set`，无人值守 Agent 可用环境变量注入凭证。 [CLI 认证和轮换](docs/AGENT_GUIDE.md#认证)

在「设置 → Personal Agent」查看或修改 `AGENTS.md` 与 `MEMORY.md`。外部 Agent 可用 `planner agent read` 读取当前文件，或用 `planner agent init` 将这两份文件复制到工作目录。

更新时使用同一发布版本的服务端和 CLI。 [升级步骤](docs/OPERATIONS.md#发布与回滚)

预发行版使用对应 Release 的固定 tag 下载地址。多台设备上的 Agent 可以向同一待审阅区追加建议，引用待审事项或记录。规划页「待审阅」显示待审对象数，可跨批次选择、编辑和预览。应用所选组后，其余建议留待下次审阅。 [Agent 接入指南](docs/AGENT_GUIDE.md)

[产品规格](design/PRODUCT_SPEC.md) · [参与开发](CONTRIBUTING.md) · [安全](SECURITY.md) · [MIT](LICENSE)
