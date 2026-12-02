# Personal Planner

在自己的 Mac 上运行的单用户规划工具。用「随想记」保存想法与进展，用事项树拆解项目，用时间线查看计划、截止和跟进。外部 Shell Agent 可以读取同一工作区，并把建议交给你在网页审阅。

Personal Planner is a self-hosted, single-user workspace for tasks, notes and schedules.

![Personal Planner 规划页](docs/screenshots/desktop-plan.png)

## 在 Mac 上开始使用

安装 Node.js 24 或更新版本。检出仓库，或下载并解压 Release 源码，在源码根目录运行以下命令。 [GitHub Releases](https://github.com/jn12-29/personal-planner/releases)

```sh
npm ci
npm run build
npm start
```

首次启动使用空工作区，打开 [本机工作区](http://127.0.0.1:5173/)。数据保存在 `~/Library/Application Support/Personal Planner/Production/`，更新时继续使用同一数据目录。

需要后台运行、从其他设备访问或恢复数据时，按运维指南设置自己的 macOS launchd 和 Tailscale 地址。 [部署与数据维护](docs/OPERATIONS.md)

## 连接 Shell Agent

在能打开工作区的设备上下载并安装对应版本的 `planner-cli.tgz`。 [GitHub Releases](https://github.com/jn12-29/personal-planner/releases)

```sh
npm install -g ./planner-cli.tgz
planner config set server http://127.0.0.1:5173
planner doctor
planner --help
```

从其他设备连接时，填写你在浏览器中使用的工作区地址。Agent 可读取工作区、交付变更文件，由你在网页修改建议、预览时间线并应用。 [Agent 接入指南](docs/AGENT_GUIDE.md)

[产品规格](design/PRODUCT_SPEC.md) · [参与开发](CONTRIBUTING.md) · [安全](SECURITY.md) · [MIT](LICENSE)
