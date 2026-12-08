# 参与开发

在 macOS 上使用最新补丁版的 Node.js 24，或更新版本。

```sh
npm ci
npm run dev
```

开发地址为 `http://127.0.0.1:5174/`。用虚构记录和开发数据库验证。 [产品规格与验收矩阵](design/PRODUCT_SPEC.md)

```sh
npm run typecheck
npm run lint
npm test
npx playwright install chromium webkit
npm run test:e2e -- --workers=1
npm run build
```

开发遵循仓库的[长期开发原则](AGENTS.md#长期开发原则)。替换接口或配置时直接移除旧实现，同步更新调用方、测试、帮助和产品规格。新增能力聚焦已确认的需求，把可自动完成的步骤留给应用。

提交 PR 时说明改动、复现步骤和测试结果。涉及持久化数据时验证升级后数据完整，说明备份与恢复步骤。 [版本管理与发布](docs/OPERATIONS.md#github-release)
