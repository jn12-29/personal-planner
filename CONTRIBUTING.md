# 参与开发

在 macOS 上使用最新补丁版的 Node.js 24，或更新版本。

```sh
npm ci
npm run dev
```

开发地址为 `http://127.0.0.1:5174/`。使用虚构记录和独立工作区。生产配置、数据库、变更文件和访问日志保存在仓库外。

```sh
npm run typecheck
npm run lint
npm test
npx playwright install chromium webkit
npm run test:e2e -- --workers=1
npm run build
```

提交 PR 时说明用户可见行为、复现步骤和测试结果。涉及数据迁移或外部协议时，在 PR 说明版本与恢复行为。需求依据见 [开源发布规格](design/OPEN_SOURCE_RELEASE_SPEC.md) 和 [开发规格](design/DEVELOPMENT_SPEC.md)。

维护者可按 [发布流程](docs/OPERATIONS.md#github-release) 打包候选附件并核对安装。
