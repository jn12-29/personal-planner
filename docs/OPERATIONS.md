# 部署与数据维护

从 [首次安装](../README.md#在-mac-上开始使用) 完成生产构建。

## 默认本机实例

首次运行时，如果默认位置没有 `production.yaml`，服务仅监听 `127.0.0.1:5173`。工作区位于 `~/Library/Application Support/Personal Planner/Production/`，快照位于同一上级目录的 `Production Backups/`。已有 YAML 决定服务设置。显式指定的配置不可读时，服务报告错误并退出。

## 通过 Tailscale 运行

1. 用 [生产配置示例](../config/production.example.yaml) 创建 `~/Library/Application Support/Personal Planner/Production/production.yaml`，并设为仅部署用户可读写。已有配置可以继续使用。配置可以保存在其他绝对路径，并通过命令参数指定。
2. 用 `tailscale ip -4` 确认宿主机 IPv4，用 `tailscale status` 确认客户端地址。填写 `server.bind`、专用 `server.port` 和精确的 `server.allowedIps`。使用 MagicDNS 时，在 `server.hostnames` 加入浏览器实际使用的域名。 [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli)
3. 将 `storage.dataDir`、`storage.backupDir` 和可选的 `storage.syncDir` 指向互相独立的绝对目录。实时数据库、配置和本地备份都保存在仓库外。数据目录使用本地磁盘。
4. 用 `npm run doctor` 检查监听、SQLite、备份和 TLS，然后运行 `npm start`。自定义配置时，将同一绝对路径传给两个命令。

把真实部署配置、设备地址和域名、证书与私钥、数据库、备份、导出文件和访问日志保存在仓库外。仓库中的配置示例使用占位值，界面截图使用演示或隔离测试数据。

```sh
npm run doctor -- /absolute/path/to/production.yaml
npm start -- /absolute/path/to/production.yaml
```

从白名单设备打开 `http://TAILSCALE_IP:PORT/`。Tailnet Grants 由所有者授权，只开放所需设备和端口。已有宽泛 Grants 也计入有效访问范围。服务绑定所配置的 Tailscale IPv4，校验 TCP 对端、Host 和写请求 Origin。使用直接连接，保持 Funnel 关闭。 [Tailscale Grants](https://tailscale.com/docs/features/access-control/grants/grants-explained)

在生产 YAML 启用 `server.loopback: true` 后，宿主机可通过 `http://127.0.0.1:PORT/` 或 `http://localhost:PORT/` 打开同一生产工作区。回环入口始终使用本机 HTTP，仍验证 Host 和写请求 Origin。若宿主机也要访问原 Tailscale 地址，将宿主机的 Tailscale IPv4 精确加入 `server.allowedIps`。

### HTTPS 和离线

HTTP Tailnet 使用 IndexedDB 保留确认前的修改。页面打开后，断网时仍可记录和修改加载过的事项。重连会核对修订版本并同步。浏览器清理或私密模式可能移除本机草稿。

CLI 使用相同的生产地址。 [Personal Agent 接入](AGENT_GUIDE.md)

启用 HTTPS 时，在 Tailscale 配置 MagicDNS 和 HTTPS Certificates，再填写 YAML 的 `server.tls.certFile`、`server.tls.keyFile` 及对应 Host。Tailscale 证书的机器域名会出现在公开的 Certificate Transparency 日志中。由部署所有者确认后再签发。浏览器使用 `https://MAGICDNS_NAME:PORT/`，证书由 Node 直接提供。HTTPS 下可安装网页外壳。在外壳已缓存的情况下，冷启动离线可捕获草稿，已同步的业务记录仍由服务器提供。 [Tailscale HTTPS 证书](https://tailscale.com/docs/how-to/set-up-https-certificates)

已安装 LaunchDaemon 时，用 `deploy/macos/renew-certificate.sh MAGICDNS_NAME /absolute/cert.pem /absolute/key.pem` 续签并重载。证书与私钥放在同一本地目录，服务用户拥有读取权限。

## macOS 后台运行

已安装到 `~/Library/LaunchAgents/com.personal-planner.app.plist` 的服务会在该账户登录后启动，由 launchd 在进程退出时重启。服务日志位于 `~/Library/Logs/Personal Planner/`。更新或恢复时，在登录账户下管理该服务。

```sh
launchctl print "gui/$(id -u)/com.personal-planner.app"
launchctl kickstart -k "gui/$(id -u)/com.personal-planner.app"
launchctl bootout "gui/$(id -u)/com.personal-planner.app"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.personal-planner.app.plist"
```

### 系统级服务

需要在账户登录前启动时，使用系统级 LaunchDaemon。同一个工作区只运行一个服务实例。

先完成前台验证并停止前台服务。使用普通 macOS 账户运行安装脚本，脚本会填充 [LaunchDaemon 模板](../deploy/macos/)，并通过 `sudo` 安装到系统域。以下参数使用实际 YAML 和日志目录。

仅在本机使用时，可在 `~/Library/Application Support/Personal Planner/Production/production.yaml` 写入以下配置。数据和备份沿用默认位置。

```yaml
server:
  bind: 127.0.0.1
  port: 5173
  allowedIps: ["127.0.0.1"]
  hostnames: ["localhost"]
```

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
4. 启动服务后检查事项数量、历史、重复规则、记录关联和待审阅文件，再重新启用定时备份。

```sh
npm run restore -- "/absolute/path/to/planner-snapshot-directory"
npm start
```

恢复会验证格式和校验值，先生成恢复前快照，保留原 SQLite 文件，再原子替换。恢复后工作区代际会变化，旧设备草稿进入确认流程。恢复不可命令撤销。

### 发布与回滚

1. 让已打开的页面完成同步，创建备份并记录快照路径。保留可运行的旧代码、构建和 Node 版本。
2. 用隔离数据验证目标版本的安装、测试及生产构建。需要升级 schema 时，服务会在迁移前再生成快照。
3. 切换后使用同一份 YAML 启动服务，检查原本机和 Tailnet 地址、工作区及版本。浏览器刷新原地址可继续使用同一来源下的本机草稿。

需要回滚时，停止新实例，先备份新版本已产生的数据。用新版本工具恢复切换前的快照，并保留快照原来的 schema，再启动原发布目录的应用。可留存新版本的 JSON 导出或快照，供后续核对升级后新增的数据。

```sh
npm run restore -- --preserve-schema "/absolute/path/to/pre-upgrade-snapshot"
```

### 排查

- 浏览器无法连接时，先在宿主机打开回环入口并检查 `launchctl print` 与服务日志。远程地址还需检查 Tailscale 连接和客户端源 IP。
- 运行 `node -v` 确认版本为 24 或更高。若 `planner` 不在 PATH，用 `npm prefix -g` 确认全局安装位置并打开包含全局命令目录的 shell。
- `planner doctor` 显示地址、CLI 和服务版本、API 版本及连接状态。私有 Release 下载需要相应的 GitHub 仓库权限。已下载的包可用 `npm install -g ./planner-cli.tgz` 安装。重装保留地址和 clientId。

## GitHub Release

在准备发布的 commit 上运行 CI 的同一套检查。确认 app、CLI 和 tag 版本一致。打包保留同一份候选制品，再在空安装前缀校验并安装。

```sh
npm run pack:cli
(cd release && shasum -a 256 -c SHA256SUMS)
npm install -g --prefix /absolute/path/to/empty-prefix ./release/planner-cli.tgz
/absolute/path/to/empty-prefix/bin/planner --version
```

发布说明包含 commit、最低 Node 版本、API 兼容、安装方法和回滚版本。得到发布授权后，将对应 tag 的源码及同一份 `planner-cli.tgz`、`SHA256SUMS` 发布到 GitHub。已发布版本的修改使用新版本号。公开前核查仓库历史、附件、截图和许可证。

有权限的用户可从私有 Releases 页面下载，或在登录 `gh` 后执行 `gh release download TAG --repo jn12-29/personal-planner --pattern planner-cli.tgz`，其中 `TAG` 为已发布的版本。公开版直接安装地址在匿名验证通过后添加到 README。 [GitHub Release 文档](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)
