# OpenClaw 服务器管家基础框架

官方 npm 包固定为 `openclaw@2026.12.24`，独立安装在服务账号的 `~/.local/share/polynomial-openclaw/runtime`，使用独立的 Node 26.15.1（从 Node.js 官方下载并验证 SHA-256），不升级主页所用 Node，不需要 Docker 或 sudo。

本阶段提供：独立 Gateway、模型凭据转发、每分钟只读快照、管理员状态/问答页面和主页面入口。模型工具硬上限为 `read`，文件读取限 agent 工作目录。无 shell、文件写入、浏览器、远程节点或自动化工具。模型后台定时任务未创建；采集定时器只执行固定的本机只读程序。

Gateway 只监听 `127.0.0.1:18789`，要求 token。主页服务端持有 token，浏览器只调用经过管理员鉴权的桥接接口，不获得 Gateway 凭据。官方控制台可通过 SSH 隧道在本机访问，未直接反向代理到公网。

模型使用现有 DeepSeek 配置，仅在独立 relay 里读取真实 API Key。Gateway 仅持有本机 relay 凭据。Relay 监听127.0.0.1:18791，逐次记录预留、实际token和失败状态；初始独立累计额度50,000 token，不自动重置。明确的格式/鉴权拒绝释放预留并保留拒绝记录；网络错误或其他无明确用量的失败保留预留。额度不足时阻止上游请求。转发层不自动重试；OpenClaw 内部再次发起的请求同样计入这一预算。

## 安装

在服务器项目目录执行 `bash scripts/install-openclaw.sh`。安装器不重置已有 token、配置或用量；修改权限需后续明确配置。配置完成后运行官方 `config validate`，再启动用户级服务。

服务：`polynomial-openclaw.service`、`polynomial-openclaw-relay.service`、`polynomial-openclaw-snapshot.timer`。Gateway 限制1.5GB内存，relay限制256MB；各限制100%单核CPU。服务以现有非root账号运行，不授予sudo权限、不访问Docker socket。

管理页：`/labs/openclaw.html`。状态接口：`/api/admin/openclaw/status`；问答接口：`/api/admin/openclaw/chat`。均只对已登录管理员开放。实际重启、升级、删除、备份恢复等写操作尚未接入。

原神测试窗口保留现状，本阶段不再扩展。工作区中其他未提交功能未纳入此发布。

官方参考：[安装](https://docs.openclaw.ai/install)、[工具权限](https://docs.openclaw.ai/gateway/config-tools/tool-policy)、[HTTP接口](https://docs.openclaw.ai/gateway/openai-http-api)。
