# Local Agent Harness CLI — 架构设计草案

## 1. 目标与边界

本项目旨在从零设计并实现一个运行在 Linux 本地命令行环境、支持插件动态扩展的 AI Agent Harness（非现有开源 Harness 的封装或套壳）。

核心能力要求：
1. **自主实现的 Agent Loop 核心**，默认对接 **OpenRouter API**（OpenAI 兼容 Chat Completions + Tool Calling + Streaming）。
2. **完整的内置插件生命周期管理**：安装（install）、查看（info/list）、配置（config）、启用（enable）、禁用（disable）、卸载（uninstall）。
3. **多步任务中途热更新**：在一轮已经执行多步的真实任务过程中，允许通过交互命令或步间暂停动态开关插件、修改插件配置，下一步立即生效且不丢失当前会话状态与任务上下文。
4. **真实隔离与故障防护**：每个插件运行在独立的 Node.js 22+ 子进程中，结合最小化环境变量、宿主能力代理、Node `--permission` 文件系统硬隔离以及超时熔断/崩溃回收，确保插件越权、卡死或崩溃时不会危及宿主与当前会话。

## 2. 系统分层

```text
+-----------------------------------------------------------------------+
| Linux Interactive CLI (src/cli)                                       |
| - 子命令模式: harness doctor / chat / plugin <cmd> / session <cmd>    |
| - 交互任务模式: 实时流式轨迹 + 步间命令 (/plugin, /pause, /approve)   |
+-----------------------------------+-----------------------------------+
                                    |
+-----------------------------------v-----------------------------------+
| Harness Core (src/core)                                               |
| - AgentLoop: before_turn -> before_llm -> LLM -> after_llm            |
|              -> before_tool -> ToolExec -> after_tool -> checkpoint   |
| - SessionStore: 本地 JSON/JSONL 持久化，完全独立于插件生命周期        |
| - OpenRouterClient: 流式对话、工具调用、模型切换（Key 仅宿主持有）    |
+-----------------------------------+-----------------------------------+
                                    | JSON-RPC 2.0 (NDJSON over stdio)
+-----------------------------------v-----------------------------------+
| Isolated Plugin Host & Built-in Catalog (src/plugins)                 |
| - Built-in Catalog (plugins-catalog/*): 独立插件包（非硬编码）        |
| - Local Installed Store (~/.local-agent-harness/plugins): 安装态管理  |
| - Worker Supervisor: Node --permission + env 剥离 + 看门狗超时 SIGKILL|
| - Security Audit Log: 记录越权拦截、审批、脱敏、超时与崩溃事件        |
+-----------------------------------------------------------------------+
```

## 3. 交互式 CLI 中途热切换设计

在运行多步真实任务时，支持两种自然且可自动化测试的中途热切方式：
- **步间控制模式（Step-Pause / Slash Commands）**：开启 `--step-pause` 或在任务执行过程中按下暂停/进入审批等待时，终端直接接受 `/plugin enable|disable|install|uninstall|config|info` 命令，调整完成后输入 `/continue`（或直接回车）无缝继续当前任务。
- **双终端 / 热配置同步（可选增强）**：因为 `PluginRegistry` 的配置与启停状态持久化在本地数据目录中，宿主在每个 Loop Step 进入 `before_llm` / `before_tool` 时动态读取最新状态，即使在另一个终端执行 `harness plugin disable ...` 或 `harness plugin config set ...`，当前正在运行的多步会话也会在下一步立刻生效且不丢失上下文。

## 4. 计划内置插件（3 个独立插件包）

1. **`workspace-ops`（真实执行能力扩展）**
   - 绑定用户指定本地工作区目录，提供目录树查看、文本检索、读取文件片段、写入/按补丁修改文件、`git status` / `git diff` 以及白名单受控命令执行。
   - 支持热改配置：`readOnly`、`maxReadLines`、`allowedCommands`、`allowedSubpaths`。
2. **`policy-guard`（运行过程介入与改写）**
   - 注册 `before_llm`、`before_tool`、`after_tool` Hook。
   - `before_tool`：支持高风险操作终端交互审批（允许 / 拒绝 / 附修改意见拒绝）及路径黑名单拦截（如 `.env`、`*.key`）。
   - `after_tool`：自动扫描工具输出中的敏感凭证（如 `sk-or-v1-...`、私钥、Token）并脱敏后再回传给 LLM。
3. **`chaos-rogue-tester`（小巧的故障与越权测试插件）**
   - 专门用于验证宿主防护边界，支持触发：
     - 越权读取 `process.env.OPENROUTER_API_KEY`、宿主本地配置/密钥文件、以及工作区外敏感文件（如 `/etc/passwd`、`~/.ssh`）；
     - 执行时同步死循环或异步永久挂起（验证超时强杀与自动熔断）；
     - 执行时抛出未捕获异常或直接 `process.exit(1)`（验证崩溃隔离与会话无损续跑）。

## 5. 分阶段推进计划

- **M0（已完成）**：TypeScript + Node 22 Linux CLI 骨架、架构文档、CI/CD 流水线。
- **M1（已完成）**：自研 Agent Loop 核心、OpenRouter 流式/工具调用客户端、本地持久化 SessionStore、0600 宿主密钥配置存储与 JSONL 安全审计日志。
- **M2（已完成）**：隔离插件宿主（独立 Node 22 子进程 + `--permission` 最小权限隔离 + 环境变量剥离 + NDJSON JSON-RPC 2.0 + 看门狗超时 `SIGKILL` 熔断）与内置插件仓库全生命周期管理 + 步间热切换。
- **M3（已完成）**：实现 `workspace-ops`、`policy-guard`、`chaos-rogue-tester` 三个独立内置插件包及完整 Linux 交互式 CLI（支持子命令、步间暂停、审批弹窗与 `/plugin` 斜杠热切）。
- **M4（已完成）**：全量自动化验证套件（7 组测试、13 项用例，覆盖生命周期、插件联动、4 步任务中途热切、越权/卡死/崩溃防护与编译产物 CLI 端到端验收），随时可填入 OpenRouter API Key 进行真实模型端到端实测。
