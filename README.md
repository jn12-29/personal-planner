# Personal Planner

在自己的 Mac 上运行的单用户规划工具。用「随想记」保存想法与进展，用事项树拆解项目，用时间线查看计划、截止和跟进。外部 Shell Agent 可以读取同一工作区，并把建议交给你在网页审阅。

Personal Planner is a self-hosted, single-user workspace for tasks, notes and schedules.

![Personal Planner 规划页](docs/screenshots/desktop-plan.png)

## 在 Mac 上开始使用

安装 Node.js 24 或更新版本。从 [GitHub Releases](https://github.com/jn12-29/personal-planner/releases) 下载所选版本的源码并解压。在源码根目录运行以下命令。

```sh
npm ci
npm run build
npm start
```

首次启动使用空工作区，打开 [本机工作区](http://127.0.0.1:5173/)。数据保存在 `~/Library/Application Support/Personal Planner/Production/`，更新时继续使用同一数据目录。

需要后台运行、从其他设备访问或恢复数据时，按运维指南设置自己的 macOS launchd 和 Tailscale 地址。 [部署与数据维护](docs/OPERATIONS.md)

## 连接 Shell Agent

从对应 [GitHub Release](https://github.com/jn12-29/personal-planner/releases) 下载 `planner-cli.tgz`。在能打开工作区的设备安装。

```sh
npm install -g ./planner-cli.tgz
planner config set server http://127.0.0.1:5173
planner doctor
planner --help
```

其他设备用实际可访问的私有网络地址。Agent 可以读取 `planner memory`、生成变更文件，经 `planner changes load PATH` 载入。网页可修改日期、归属和记录关联，应用前查看时间线，应用后可整体撤销。 [Agent 接入指南](docs/AGENT_GUIDE.md)

[参与开发](CONTRIBUTING.md) · [安全](SECURITY.md) · [版本变更](CHANGELOG.md) · [MIT](LICENSE)
