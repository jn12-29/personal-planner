# Personal Planner

- 保持单用户、自托管。生产服务由同一个 Express 进程和端口提供 React 构建产物及 API，业务数据使用单个本地 SQLite 数据库。
- [开源发布规格](design/OPEN_SOURCE_RELEASE_SPEC.md) 优先于 [开发规格](design/DEVELOPMENT_SPEC.md)。[原产品规格](design/PRODUCT_SPEC.md) 中适用的业务规则仍有效，原型与截图提供视觉参考。
- 操作规划数据的 Agent 从 `planner --help` 和 `planner memory` 开始。使用已获网页访问权的服务地址或宿主机 Unix socket。建议在工作区外生成文件，获得授权后用 `planner changes load PATH` 暂存，网页编辑并应用最终选择。 [接入指南](docs/AGENT_GUIDE.md)
- 访问控制置于所有页面、API 和静态资源之前。用 TCP 对端 IP 精确匹配白名单，校验 HTTP Host，要求写请求携带与目标一致的 Origin。GET 和 HEAD 保持只读。
- 开发和生产使用独立数据目录。生产配置、实时数据库与历史快照保存在仓库外，部署地址、路径和 tailnet 权限由用户确认。网盘同步仅使用完成的快照。
- 自动化测试使用隔离数据。生产更新、GitHub 发布和仓库公开须有对应授权。生产更新前创建快照。
- `web/` 负责界面和离线队列，`shared/` 定义命令与类型，`server/` 负责访问控制和数据事务，`cli/` 是独立客户端。`config/` 和 `deploy/macos/` 存放部署样例。代码、注释和标识符使用英文。
- 用 `npm ci` 安装依赖。改动后运行 `npm run typecheck`、`npm run lint` 与 `npm test`。浏览器变更运行 `npm run test:e2e`，首次运行前安装 Chromium 和 WebKit。使用临时数据库验证恢复，上线前核对 [验收报告](docs/ACCEPTANCE.md)。
- README 面向使用者。运行方式或配置键变更时同步更新 [运维文档](docs/OPERATIONS.md)。

## 用 Computer Use 验证页面

- 用 `mcp__cua_repl` 打开开发或隔离试用地址。默认开发地址为 `http://127.0.0.1:5174/`。使用测试数据实际操作，再检查渲染。
- 如果专用浏览器连接报 `The browser access host is unavailable`，用 `let app = await cua.getApp('com.microsoft.edgemac')` 连接 Edge 的原生窗口。使用已打开的项目标签页，或在新标签页访问上述地址。若弹出 macOS 或 Codex 授权提示，由用户确认。
- 用 `await app.getAXState()` 检查页面文字与控件，用 `await app.getScreenshot()` 查看实际渲染并检查布局、间距和裁切。
