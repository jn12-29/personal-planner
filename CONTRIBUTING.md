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

提交 PR 时说明改动、复现步骤和测试结果。涉及数据迁移或外部协议时写明兼容性与恢复步骤。 [版本管理与发布](docs/OPERATIONS.md#github-release)
