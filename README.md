# Personal Planner

一个运行在自己 Mac 上的个人规划工具。随手记录想法、进展和决定，再把需要行动的内容转成事项。用规划页安排当前和接下来的事，用事项树拆解项目，用日程时间线查看计划、截止和跟进。

![Personal Planner 规划页](docs/screenshots/desktop-plan.png)

## 快速试用

安装 Node.js 24 或更新版本，在项目目录运行以下命令。

```sh
npm ci
npm run dev
```

打开 [本地工作区](http://127.0.0.1:5174/)。首次打开时工作区为空，可以直接录入一项。

## 长期使用

- 在 Mac 上后台运行，通过 Tailscale 从手机、平板或电脑打开。数据存储在宿主 Mac，可在设置页备份或导出。 [部署与数据维护](docs/OPERATIONS.md)
- 已有 Shell Agent 可以读取工作区、直接执行已授权的操作，或生成变更文件。载入文件后，可在网页逐组选择、原位编辑、一键应用和整批撤销。 [Personal Agent 接入指南](docs/AGENT_GUIDE.md)
