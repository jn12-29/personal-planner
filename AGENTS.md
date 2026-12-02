# Personal Planner

- 以 [产品规格](design/PRODUCT_SPEC.md) 为行为与验收依据。
- `web/` 负责界面和离线队列，`shared/` 定义命令与类型，`server/` 负责访问控制与事务，`cli/` 是独立客户端。代码、注释和标识符使用英文。
- 操作规划数据从 `planner --help` 和 `planner memory` 开始。获得送审授权后，用 `planner changes load` 直接暂存短 JSON 意图。 [Agent 接入](docs/AGENT_GUIDE.md)
- 开发和测试使用隔离数据。生产配置、数据库和快照保存在仓库外。更新生产前创建快照，切换后验证原地址。生产部署、GitHub 发布和仓库公开分别遵循相应授权。 [运维](docs/OPERATIONS.md)
- 用 `npm ci` 安装依赖。改动后运行 `npm run typecheck`、`npm run lint` 和 `npm test`，浏览器变更运行 `npm run test:e2e`。记录实测结果。 [贡献指南](CONTRIBUTING.md) · [验收](docs/ACCEPTANCE.md)

## 用 Computer Use 验证页面

- 用 `mcp__cua_repl` 打开开发或隔离试用地址。默认开发地址为 `http://127.0.0.1:5174/`。使用测试数据实际操作，再检查渲染。
- 如果专用浏览器连接报 `The browser access host is unavailable`，用 `let app = await cua.getApp('com.microsoft.edgemac')` 连接 Edge 的原生窗口。使用已打开的项目标签页，或在新标签页访问上述地址。若弹出 macOS 或 Codex 授权提示，由用户确认。
- 用 `await app.getAXState()` 检查页面文字与控件，用 `await app.getScreenshot()` 查看实际渲染并检查布局、间距和裁切。
