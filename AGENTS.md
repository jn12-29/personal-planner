# Personal Planner

- 以 [产品规格](design/PRODUCT_SPEC.md) 为行为与验收依据。
- 文档描述当前行为，原位修订过时内容，只补充读者使用、维护或验收所需的信息。README 面向使用者，AGENTS.md 只保留新会话需要的项目约定。
- `web/` 负责界面和离线队列，`shared/` 定义命令与类型，`server/` 负责访问控制与事务，`cli/` 是独立客户端。代码、注释和标识符使用英文。
- 操作规划数据用 `planner --help` 查命令。可用 `planner overview` 快速了解当前安排。送审前用 `planner search 关键词 --scope pending` 或 `planner changes show` 核对已有建议。获得授权后，用 `changes load` 追加批次，用 `changes edit/withdraw` 增量处理已有内容。 [Agent 接入](docs/AGENT_GUIDE.md)
- 开发和测试使用隔离数据。生产配置、数据库和快照保存在仓库外。更新生产前创建快照，切换后验证原地址。用户要求正式部署时，同步更新 Git 仓库、本机 CLI 和同版本 GitHub Release。生产验证和对应提交的 Verify 通过后直接发布，无需另行确认。仓库可见性变更单独授权。 [运维](docs/OPERATIONS.md)
- 用 `npm ci` 安装依赖。改动后运行 `npm run typecheck`、`npm run lint` 和 `npm test`，浏览器变更运行 `npm run test:e2e`。记录实测结果。 [贡献指南](CONTRIBUTING.md) · [验收](docs/ACCEPTANCE.md)
- 每次修改项目后，在交付前运行 `npm run check:update`，核对版本、远端提交、Verify、本机 CLI、部署、备份、Release 及相关文档。检查文档中的命令、配置和行为是否与本轮改动一致，按任务授权处理待更新项，并报告实际测试结果或未确认的状态。

## 长期开发原则

- 只维护当前版本。接口和配置可以破坏性变更，CLI、服务端与网页一起更新。新设计替代旧设计时，直接删除旧接口、旧配置和旧客户端的兼容层。
- 按已确认的需求设计。为用户提供任务所需的最少配置，系统能处理的复杂性由系统处理。
- 让各组件、测试、CLI 帮助和文档始终与当前实现一致。
- 升级必须保留用户数据。保留必要的数据迁移、快照与恢复验证，以及业务修订、并发控制和幂等机制。

## 用 Computer Use 验证页面

- 用 `mcp__cua_repl` 打开开发或隔离试用地址。默认开发地址为 `http://127.0.0.1:5174/`。使用测试数据实际操作，再检查渲染。
- 如果专用浏览器连接报 `The browser access host is unavailable`，用 `let app = await cua.getApp('com.microsoft.edgemac')` 连接 Edge 的原生窗口。使用已打开的项目标签页，或在新标签页访问上述地址。若弹出 macOS 或 Codex 授权提示，由用户确认。
- 用 `await app.getAXState()` 检查页面文字与控件，用 `await app.getScreenshot()` 查看实际渲染并检查布局、间距和裁切。
