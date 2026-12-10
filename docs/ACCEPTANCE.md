# Personal Planner 验收

[产品验收矩阵](../design/PRODUCT_SPEC.md#验收矩阵) · [GitHub Verify](https://github.com/jn12-29/personal-planner/actions/workflows/ci.yml) · [正式版测试结果](https://github.com/jn12-29/personal-planner/releases/latest)

## 复现

在隔离数据目录运行以下命令。首次运行浏览器测试前安装 Chromium。

```sh
npm ci
npm run typecheck
npm run lint
npm test
npx playwright install chromium
npm run test:e2e
```

| 验收路径 | 用例 |
| --- | --- |
| 随想提醒、排序拖拽和日程 | A03、A05、A07、A08、A12 覆盖首页提醒、排序撤销、树和分组拖拽、拖动改期、连续显示远期日程、月览换月及提示倒计时。 |
| Agent 接入与变更审阅 | AG01–AG04、T07–T09、T12、T22–T26 覆盖独立 CLI 安装、短 JSON 送审及幂等重试、跨客户端审阅、应用和撤销。 |
| CLI 认证与首次连接 | `tests/cli-auth.test.ts` 验证四种预设、交互引导、权限拒绝、验证后保存、原配置保留、密钥轮换、隐藏录入、配置清除、环境注入、写命令认证、Origin 与重定向边界。浏览器检查 Personal Agent 的连接命令及手动复制回退。 |
| 共享待审区 | `tests/change-overlay.test.ts` 验证跨批次引用、仅提交下游组时整次拒绝、完整选择的审批及重试、人工编辑保护、内容撤回、原子替换、迁移和恢复。桌面和移动端的 `shared review` 用例验证归属分组、依赖联动勾选、部分审批后的剩余数量和选择保留。 |
| 组合变更 | `tests/change-intents.test.ts` 覆盖组依赖、连续修改、人工编辑中间步骤、稳定 key 和 42 组共 242 个含日期的动作的编辑、应用及撤销。 |
| 时间线和异常网络 | T19、T20 覆盖范围与布局切换、主线顺序和改期。`one apply click` 覆盖 0/300/900 ms 延迟、连接中断和提交响应丢失。 |
| 网络测速 | 桌面和移动 Chromium 验证设置页按需发起测速、显示三项读数及传输失败后重试。 |
| 性能 | A23、T17 使用 5,000 活跃事项、1,000 历史和 10,000 记录。浏览器验证规划和记录页按需请求。`PERFORMANCE_SERVICE` 与 `PERFORMANCE_BROWSER` 输出实测数据。GitHub Verify 用 `PLANNER_PERF_BUDGET_MULTIPLIER=4` 放宽耗时门槛。 |
| 随想记与 Agent 周报输入 | 浏览器验证 Markdown 展开、原位编辑、补记、可选项目关联和月日折叠。独立安装的 CLI 验证项目名称及路径、重名提示，以及单次读取完整周期记录、实际结束事项和后续安排。 |
| 数据与访问控制 | D01–D04、S01–S05 覆盖快照恢复、数据库迁移、TCP 白名单、Host、Origin、TLS 和敏感路径。 |

[桌面审阅](screenshots/desktop-review-timeline.png) · [移动审阅](screenshots/mobile-review-timeline.png) · [移动深色](screenshots/mobile-review-dark.png)

移动测试在 Chromium 中模拟 Pixel 7，拖拽使用模拟触控事件。HTTPS 离线外壳在桌面 Chromium 验证。实体移动设备、读屏与系统域 LaunchDaemon 登录前启动需要单独实测。
