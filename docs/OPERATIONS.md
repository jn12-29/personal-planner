# 部署与数据维护

从 [首次安装](../README.md#在-mac-上开始使用) 完成生产构建。

## 默认本机实例

首次运行时，如果默认位置没有 `production.yaml`，服务仅监听 `127.0.0.1:5173`。工作区位于 `~/Library/Application Support/Personal Planner/Production/`，快照位于同一上级目录的 `Production Backups/`。已有 YAML 决定服务设置。显式指定的配置不可读时，服务报告错误并退出。

## 通过 Tailscale 运行

在宿主 Mac 的源码目录运行以下命令。已有配置会保留。 [生产配置示例](../config/production.example.yaml)

```sh
planner_config="$HOME/Library/Application Support/Personal Planner/Production/production.yaml"
mkdir -p "$(dirname "$planner_config")"
cp -n config/production.example.yaml "$planner_config"
chmod 600 "$planner_config"
```

编辑配置，将示例 IP 和 `yourname` 换成自己的值。

```yaml
server:
  bind: "100.64.0.10"
  port: 5173
  allowedIps:
    - "100.64.0.20"
  loopback: true

storage:
  dataDir: "/Users/yourname/Library/Application Support/Personal Planner/Production"
  backupDir: "/Users/yourname/Library/Application Support/Personal Planner/Production Backups"
```

- `bind` 填宿主 Mac 的 Tailscale IPv4，用 `tailscale ip -4` 查看。`allowedIps` 逐条填写允许连接的设备 IP，用 `tailscale status` 查看。使用 MagicDNS 时，在 `server.hostnames` 加入浏览器实际使用的域名。 [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli)
- 如果已在本机使用，`storage.dataDir` 填现有 `planner.sqlite` 所在目录。上面的路径对应默认本机工作区。数据、备份和可选的 `storage.syncDir` 使用仓库外互相独立的绝对目录，数据目录使用本地磁盘。

停止正在运行的实例后，检查配置并启动。若配置保存在其他位置，给两个命令都加上 `-- /absolute/path/to/production.yaml`。

```sh
npm run doctor
npm start
```

从白名单设备打开 `http://TAILSCALE_IP:PORT/`。Tailnet Grants 由所有者授权，只开放所需设备和端口。已有宽泛 Grants 也计入有效访问范围。服务绑定所配置的 Tailscale IPv4，校验 TCP 对端、Host 和写请求 Origin。使用直接连接，保持 Funnel 关闭。 [Tailscale Grants](https://tailscale.com/docs/features/access-control/grants/grants-explained)

在生产 YAML 启用 `server.loopback: true` 后，宿主机可通过 `http://127.0.0.1:PORT/` 或 `http://localhost:PORT/` 打开同一生产工作区。回环入口始终使用本机 HTTP，仍验证 Host 和写请求 Origin。若宿主机也要访问原 Tailscale 地址，将宿主机的 Tailscale IPv4 精确加入 `server.allowedIps`。

把真实配置、证书和私钥、数据库、备份、导出文件与访问日志保存在仓库外。仓库示例使用占位值，界面截图使用演示或隔离测试数据。

### HTTPS 和离线

HTTP Tailnet 使用 IndexedDB 保留确认前的修改。页面打开后，断网时仍可记录和修改加载过的事项。重连会核对修订版本并同步。浏览器清理或私密模式可能移除本机草稿。

CLI 使用相同的生产地址。 [Personal Agent 接入](AGENT_GUIDE.md)

启用 HTTPS 时，在 Tailscale 配置 MagicDNS 和 HTTPS Certificates，再填写 YAML 的 `server.tls.certFile`、`server.tls.keyFile` 及对应 Host。Tailscale 证书的机器域名会出现在公开的 Certificate Transparency 日志中。由部署所有者确认后再签发。浏览器使用 `https://MAGICDNS_NAME:PORT/`，证书由 Node 直接提供。HTTPS 下可安装网页外壳。在外壳已缓存的情况下，冷启动离线可捕获草稿，已同步的业务记录仍由服务器提供。 [Tailscale HTTPS 证书](https://tailscale.com/docs/how-to/set-up-https-certificates)

已安装 LaunchDaemon 时，用 `deploy/macos/renew-certificate.sh MAGICDNS_NAME /absolute/cert.pem /absolute/key.pem` 续签并重载。证书与私钥放在同一本地目录，服务用户拥有读取权限。

## 通过反向代理运行

由反向代理完成访问认证，将请求转发到 `http://127.0.0.1:PORT`，并保留浏览器发送的 Host。把浏览器使用的完整 HTTPS 来源填入生产 YAML 的 `server.loopbackProxyOrigin`，例如 `https://planner.example.com`。绑定 Tailscale 地址时同时启用 `server.loopback: true`。重启后该来源只在回环入口生效，写请求的 Origin 必须与配置一致。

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
4. 启动服务后检查事项数量、历史、重复规则、记录关联、待审批次、选择和人工编辑，再重新启用定时备份。

```sh
npm run restore -- "/absolute/path/to/planner-snapshot-directory"
npm start
```

恢复会验证格式和校验值，先生成恢复前快照，保留原 SQLite 文件，再原子替换。恢复后工作区代际会变化，旧设备草稿进入确认流程。SQLite 快照和 4.0 生成的完整 JSON 均保留审批记录、操作历史及有效期内的撤销数据。旧 JSON 只恢复文件实际包含的历史。恢复不可命令撤销。

### 发布与回滚

1. 让已打开的页面完成同步，创建备份并记录快照路径。保留可运行的旧代码、构建和 Node 版本。
2. 用隔离数据验证目标版本的安装、测试及生产构建。需要升级 schema 时，服务会在迁移前再生成快照。
3. 切换后用当前版本的生产配置启动服务，并同步安装同一发布版本的 CLI。检查原本机和 Tailnet 地址、工作区及版本。浏览器刷新原地址可继续使用同一来源下的本机草稿。
4. 推送部署所用提交，核对该提交的 GitHub Verify，通过后发布同版本 GitHub Release 并验证 CLI 下载。

CLI 和服务端的 Agent API 一起更新。升级前保存可恢复的快照，验证数据库迁移后再切换。JSON 导入使用当前导出格式，数据恢复以已验证的 SQLite 快照为准。

需要回滚时，停止新实例，先备份新版本已产生的数据。用新版本工具恢复切换前的快照，并保留快照原来的 schema，再启动原发布目录的应用。可留存新版本的 JSON 导出或快照，供后续核对升级后新增的数据。

```sh
npm run restore -- --preserve-schema "/absolute/path/to/pre-upgrade-snapshot"
```

### 排查

- 浏览器无法连接时，先在宿主机打开回环入口并检查 `launchctl print` 与服务日志。远程地址还需检查 Tailscale 连接和客户端源 IP。
- 运行 `node -v` 确认版本为 24 或更高。若 `planner` 不在 PATH，用 `npm prefix -g` 确认全局安装位置并打开包含全局命令目录的 shell。
- 在运行 Agent 的设备上执行 `planner doctor`。它只读检查当前地址、服务版本、认证与工作区。域名解析失败时核对地址和 DNS，HTTPS 校验失败时检查证书与域名，出现登录跳转或 401/403 时运行 `planner config`，核对最终地址、网关凭证和访问策略。 [CLI 认证](AGENT_GUIDE.md#认证)

## GitHub Release

改动交付前运行 `npm run check:update`。脚本只读检查版本、远端分支和 Verify、本机 CLI、生产服务与最近快照，以及 Tag 和 Release 附件。GitHub 检查使用 `gh`。部署检查对照 launchd 启动时间和源码修改时间，并比对生产入口实际提供的网页资源。使用 `-- --config PATH` 可指定自定义生产配置。

脚本按最近版本 Tag 以来的改动提示需核对的文档。用 `npm run check:update -- --base REF` 可指定比较基线。交付时核对说明中的命令和行为，并以本轮实际测试结果为准。正式部署默认包含同版本 GitHub Release，沿用仓库现有可见性。

### 版本管理

维护者按 SemVer 标识发布内容。修复用 patch，新增功能用 minor，破坏性变更用 major。预发行使用 `X.Y.Z-rc.N`。开发、测试和文档针对当前版本。 [长期开发原则](../AGENTS.md#长期开发原则)

服务端和网页显示根目录 `package.json` 的版本，CLI 显示 `cli/package.json` 的版本。以根目录清单为准，在仓库根目录执行以下命令。把示例中的 `minor` 换成所需级别或目标版本，例如 `1.3.0-rc.1`。npm 会同步根目录的 `package-lock.json`，再用同一个版本更新 CLI 清单。

```sh
npm version minor --no-git-tag-version
planner_version=$(node -p 'require("./package.json").version')
npm --prefix ./cli version "$planner_version" --no-git-tag-version
```

版本改动随源码提交。GitHub Verify 在推送到 `main` 或发起 PR 时运行，打包脚本自动核对服务端、CLI 清单及 tarball 元数据的版本。发布者在核对候选 commit 后创建 `v<version>` tag。本地试用构建沿用清单中声明的版本，可用 `planner doctor` 读取 CLI 和服务端版本。

### 构建与发布

在准备发布的 commit 上运行 CI 的同一套检查。打包保留同一份候选制品，再在空安装前缀校验并安装。

```sh
npm run pack:cli
(cd release && shasum -a 256 -c SHA256SUMS)
npm install -g --prefix /absolute/path/to/empty-prefix ./release/planner-cli.tgz
/absolute/path/to/empty-prefix/bin/planner --version
```

发布说明包含 commit、最低 Node 版本、接口与配置变更、安装和恢复步骤。正式部署验收和对应提交的 Verify 均通过后，将对应 tag 的源码及同一份 `planner-cli.tgz`、`SHA256SUMS` 发布到 GitHub。让 `latest` 指向生产正式版，使网页的 CLI 安装入口提供匹配版本。已发布版本的修改使用新版本号。公开前核查仓库历史、附件、截图和许可证。

正式版发布后，在无登录凭据的环境验证 README 的安装命令。每个已发布的预发行版使用该版附件链接，路径为 `releases/download/TAG/planner-cli.tgz`，其中 `TAG` 是发行页面显示的 tag。 [GitHub Releases](https://github.com/jn12-29/personal-planner/releases)
