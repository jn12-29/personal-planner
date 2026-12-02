# 安全

Personal Planner 为单用户工作区。默认只允许本机。选择远程访问时，将实例放在可信私有网络上，通过真实 TCP 来源白名单控制整个工作区。能够访问网页的设备可以调用读写 API。部署时避免将端口开放到公网。

应用校验 Host、写请求 Origin 和参数。Agent 接口使用同一入口。只给自己信任的设备和人员访问权限。

请通过 [GitHub 私密漏洞报告](https://github.com/jn12-29/personal-planner/security/advisories/new) 联系维护者。如果该功能尚未启用，请使用 [GitHub 维护者资料页](https://github.com/jn12-29) 提供的联系方式。报告中使用隔离工作区复现，并省略真实地址、业务记录和凭据。
