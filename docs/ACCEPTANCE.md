# Personal Planner 验收

## 实测结果

1.2.0 于 2026-12-02 在 macOS 26.6.1 arm64、Node 24.23.0 通过干净安装、类型检查、lint、生产构建、26 项单元及集成测试和 41 项浏览器测试。HTTPS 离线外壳在 Chromium 验证，移动 WebKit 跳过该用例。

[验收矩阵](../design/PRODUCT_SPEC.md#验收矩阵) · [测量数据](evidence.json) · [GitHub Verify](https://github.com/jn12-29/personal-planner/actions/workflows/ci.yml) · [桌面审阅](screenshots/desktop-review-timeline.png) · [移动审阅](screenshots/mobile-review-timeline.png) · [移动深色](screenshots/mobile-review-dark.png)

| 验收项 | 实际验证 |
| --- | --- |
| 时间线 T19/T20/T25/T26 | Chromium、移动 WebKit 和原生 Edge 切换「仅看变化」「全部安排」，对比当前和拟应用。修改日期后与未改动的事项同日显示，忽略的取消保持原日期，应用和撤销与正式日程一致。 |
| 冲突与关系 T10/T12/T22/T24–T26 | 核对独立字段、同字段冲突、保留当前值、实质来源和结构变化、重复提交及草稿并发。验证记录正文、关联路径与角色、拒绝后恢复选择、跨浏览器同步、实际 Diff 和原子撤销。 |
| Windows CLI 与 Tailnet T07–T09 | 在实体 Windows 用 Node 25.9.0 校验 tarball 并安装，执行 help、doctor、memory 和载入。Mac 网页修改并应用，Windows CLI 读取正式日期、执行整批撤销。Mac 再核对恢复，既有安排保持原值。该设备对隔离服务发送 5 次实际 HTTP 健康请求，耗时 7.0–76.3 ms。 |
| 干净安装与恢复 A01、T01、T14 | 从独立源码目录安装、构建和启动。核对本机安全默认值、空库、保存后重启持久性。在隔离库执行升级及回滚，恢复前一快照，核对原始记录和新 epoch。 |
| 安全与公开审查 S01–S05 | 集成测试验证 TCP 白名单、Host、Origin、TLS、未授权访问及敏感路径。审查拟公开源码、Git 对象、截图、fixture、日志和 CLI 制品。项目使用 MIT，生产构建包含第三方声明。 |
| 工作区记忆与性能 A23、T17/T21 | 5,000 活跃事项、1,000 历史、10,000 记录。首屏 p95 分别为 288.3 ms 和 287.2 ms。记忆生成 p95 为 44.83 ms，最大 11,735 字节。保留远期截止、各记录章节、真实计数及 ID。 |

### 模拟 HTTP 延迟

表内浏览器顺序为 Chromium、移动 WebKit。响应丢失测试包含断线恢复和同一提交身份重试，工作区只写入一个批次。

| 注入延迟 | 输入可见（ms） | 点击至结果（ms） | 审阅请求 / 提交请求 |
| --- | ---: | ---: | ---: |
| 0 ms | 8.8 / 9.2 | 63 / 44 | 3 / 1 |
| 300 ms | 12.4 / 12.8 | 831 / 835 | 2 / 1 |
| 900 ms | 8.3 / 9.4 | 1,332 / 1,350 | 2 / 1 |
| 900 ms 加响应丢失 | 8.0 / 14.1 | 2,629 / 2,668 | 5 / 2 |

## 复现与待测

在隔离数据库执行 [贡献指南中的命令](../CONTRIBUTING.md)。用 `npm run test:e2e -- -g T19` 筛选时间线回归，`-g 'with 0 ms HTTP delay'` 执行范围切换和最终日期预览。A23 同时记录内容可见性更新、点击至下一帧、操作和空闲帧间隔，并对可见性更新保留 100 ms 的 p95 门槛。

移动测试使用 iPhone 13 视口和触屏事件。实体移动端、实际读屏和系统域 LaunchDaemon 开机、未经授权的实体设备待验证。发行制品和安装记录见 [正式版 Release](https://github.com/jn12-29/personal-planner/releases/tag/v1.2.0)。
