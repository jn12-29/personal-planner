# 安全

默认仅允许本机。远程访问使用可信私有网络、真实 TCP 来源白名单、Host 和写请求 Origin 校验。获准打开网页的设备也能读写 Agent API。 [配置与访问控制](docs/OPERATIONS.md#通过-tailscale-运行)

CLI 保存的入口凭证位于用户私有配置文件，并且只发给绑定的 HTTPS Origin。CLI 停止在重定向响应。无交互任务可从受控进程环境注入凭证。 [CLI 认证](docs/AGENT_GUIDE.md#认证)

请通过 [GitHub 私密漏洞报告](https://github.com/jn12-29/personal-planner/security/advisories/new) 联系维护者。如果该功能尚未启用，请使用 [GitHub 维护者资料页](https://github.com/jn12-29) 提供的联系方式。报告中使用隔离工作区复现，并省略真实地址、业务记录和凭据。
