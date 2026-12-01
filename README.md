# Personal Planner

Personal Planner 是面向个人的私有规划工作台。用一句话记下想法，再到「随想记」选择事项的安排与归属。规划、事项树、日程和历史共用同一份 SQLite 数据。当前事项可以跨天，日期可以留空，完成、取消与移入回收站可通过历史恢复。

## 在 Mac 上运行

使用 Node.js 24 或更新版本。首次从源码运行以下命令。

```sh
npm ci
npm run dev
```

打开 <http://127.0.0.1:5174/>。开发数据库位于 `~/Library/Application Support/Personal Planner/Development`。首次打开为空工作区。自动测试在独立的临时目录创建数据。

### 通过 Tailscale 运行

1. 用 [生产配置示例](config/production.example.yaml) 创建 `~/Library/Application Support/Personal Planner/Production/production.yaml`，并设为仅部署用户可读写。已有配置可以继续使用。配置可以保存在其他绝对路径，并通过命令参数指定。
2. 用 `tailscale ip -4` 确认宿主机 IPv4，用 `tailscale status` 确认客户端地址。填写 `server.bind`、专用 `server.port` 和精确的 `server.allowedIps`。使用 MagicDNS 时，在 `server.hostnames` 加入浏览器实际使用的域名。 [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli)
3. 将 `storage.dataDir`、`storage.backupDir` 和可选的 `storage.syncDir` 指向互相独立的绝对目录。实时数据库、配置和本地备份都保存在仓库外。数据目录使用本地磁盘。
4. 在新的发布目录完成构建，启动前确认所选端口和数据目录。可用 `npm run doctor` 检查监听、SQLite、备份和 TLS。

把真实部署配置、设备地址和域名、证书与私钥、数据库、备份、导出文件和访问日志保存在仓库外。仓库中的配置示例使用占位值，界面截图使用演示或隔离测试数据。

```sh
npm run build
npm run doctor
npm start
```

自定义配置时可运行 `npm start -- /absolute/path/to/production.yaml`。从白名单设备打开 `http://TAILSCALE_IP:PORT/`。Tailnet Grants 应由所有者授权，只开放所需设备和端口。已经存在的宽泛 Grants 也要计入有效访问范围。生产网络监听仅绑定配置的 Tailscale IPv4，并检查 TCP 对端、Host 和写请求 Origin。使用直接连接，保持 Funnel 关闭。 [Tailscale Grants](https://tailscale.com/docs/features/access-control/grants/grants-explained)

在生产 YAML 启用 `server.loopback: true` 后，宿主机可通过 `http://127.0.0.1:PORT/` 或 `http://localhost:PORT/` 打开同一生产工作区。回环入口始终使用本机 HTTP，仍验证 Host 和写请求 Origin。若宿主机也要访问原 Tailscale 地址，将宿主机的 Tailscale IPv4 精确加入 `server.allowedIps`。

### HTTPS 和离线

HTTP Tailnet 使用 IndexedDB 保留确认前的修改。页面打开后，断网时仍可记录和修改加载过的事项。重连会核对修订版本并同步。浏览器清理或私密模式可能移除本机草稿。

启用 HTTPS 时，在 Tailscale 配置 MagicDNS 和 HTTPS Certificates，再填写 YAML 的 `server.tls.certFile`、`server.tls.keyFile` 及对应 Host。Tailscale 证书的机器域名会出现在公开的 Certificate Transparency 日志中。由部署所有者确认后再签发。浏览器使用 `https://MAGICDNS_NAME:PORT/`，证书由 Node 直接提供。HTTPS 下可安装网页外壳。在外壳已缓存的情况下，冷启动离线可捕获草稿，已同步的业务记录仍由服务器提供。 [Tailscale HTTPS 证书](https://tailscale.com/docs/how-to/set-up-https-certificates)

已安装 LaunchDaemon 时，用 `deploy/macos/renew-certificate.sh MAGICDNS_NAME /absolute/cert.pem /absolute/key.pem` 续签并重载。证书与私钥放在同一本地目录，服务用户拥有读取权限。

## 接入 Personal Agent

可在网页手动编辑，也可让运行在宿主机上的 Personal Agent 读取随想记、整理层级和安排、提交一批变更。网页的「历史 → Agent 活动」显示最近 30 天的实际变更，并支持撤销整批修改。

```sh
npm run --silent agent -- --dev describe
npm run --silent agent -- --dev workspace inbox
```

开发服务启动后即可连接。正式服务通过本地 YAML 的 `agent.enabled: true` 启用，并由同一 macOS 用户运行 Agent。命令、预览、自动处理约定和 Unix socket 协议见 [Personal Agent 接入指南](docs/AGENT_GUIDE.md)。

## macOS 后台运行

先完成前台验证并停止前台服务。使用普通 macOS 账户运行安装脚本，脚本会填充 [LaunchDaemon 模板](deploy/macos/)，并通过 `sudo` 安装到系统域。以下参数使用实际 YAML 和日志目录。

```sh
node deploy/macos/launchd.mjs install "/absolute/path/to/production.yaml" "/absolute/path/to/logs"
sudo launchctl print system/com.personal-planner.app
sudo launchctl print system/com.personal-planner.backup
```

App 任务在开机后启动，地址未就绪时由 launchd 重试。若需登录前访问，Tailscale 本身需要能在登录前联网。备份模板为每天 03:00，服务启动和运行期间会检查是否已超过 24 小时。应用访问日志按 UTC 日期轮转，留存 14 天。 [Tailscale macOS 版本](https://tailscale.com/docs/concepts/macos-variants) · [Apple launchd](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html)

用 `sudo launchctl kickstart -k system/com.personal-planner.app` 重启，用 `sudo launchctl bootout system/com.personal-planner.app` 停止。用 `node deploy/macos/launchd.mjs uninstall` 移除两个系统任务。

## 备份、恢复和回滚

### 创建与导出

设置页可以立即备份，并显示最后一次验证通过的快照及复制状态。也可以从宿主机执行以下命令。

```sh
npm run backup
npm run --silent export -- json > personal-planner.json
npm run --silent export -- markdown > personal-planner.md
```

快照由 SQLite Online Backup API 生成，并在发布时进行完整性校验和 SHA-256 校验。每个快照目录包含 `planner.sqlite` 和 `manifest.json`。默认保留近 30 份快照，并保留每日、每周和每月档位。若配置了 `syncDir`，已验证的完整快照目录会复制过去。把该目录接入百度网盘同步，保留独立本地快照。应用显示本地复制状态，网盘上传状态由网盘客户端确认。 [SQLite Online Backup API](https://www.sqlite.org/backup.html)

### 完整恢复

1. 停止服务和定时备份。
2. 选择一个含 manifest 的快照目录，或一份由本应用导出的完整 JSON。
3. 在宿主机用部署用户运行恢复命令。若使用自定义 YAML，将它作为最后一个参数。
4. 启动服务后检查事项数量、已结束记录、重复规则和关键事项，再重新启用定时备份。

```sh
npm run restore -- "/absolute/path/to/planner-snapshot-directory"
npm start
```

恢复会验证格式和校验值，先生成恢复前快照，保留原 SQLite 文件，再原子替换。恢复后工作区代际会变化，旧设备草稿进入确认流程。恢复不可命令撤销。

### 发布与回滚

先保留当前发布目录和对应 Node 版本。停止当前实例前运行一次备份，记录快照路径。在独立目录检出目标版本，运行 `npm ci`、`npm test`、`npm run build`。用同一份已确认的 YAML 完成切换。应用会在现有库执行 schema 升级前再创建快照。

需要回滚时，停止新实例，先备份新版本已产生的数据。用新版本工具恢复切换前的快照，并保留快照原来的 schema，再启动原发布目录的应用。可留存新版本的 JSON 导出或快照，供后续核对升级后新增的数据。

```sh
npm run restore -- --preserve-schema "/absolute/path/to/pre-upgrade-snapshot"
```

## 开发、验收与结构

```sh
npm run typecheck
npm run lint
npm test
npx playwright install chromium webkit
npm run test:e2e
```

浏览器套件会在临时目录构建应用，并为每个用例创建隔离数据库。测试结果写在 `test-results/`。当前交付证据见 [验收报告](docs/ACCEPTANCE.md)。需求依据见 [产品规格](design/PRODUCT_SPEC.md)，开发约定见 [AGENTS.md](AGENTS.md)。

| 目录 | 职责 |
| --- | --- |
| `web/` | React 界面、视图选择器和 IndexedDB outbox |
| `shared/` | 类型、日期规则和命令契约 |
| `server/` | SQLite 迁移、事务、查询、访问控制和备份 |
| `config/`、`deploy/macos/` | 生产示例、LaunchDaemon 和证书续签 |
| `tests/`、`docs/` | 测试、实测截图和逐项验收 |
