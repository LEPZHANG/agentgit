# Agent Git

Agent Git 在独立的加密 Git 状态仓库中管理项目、任务、检查点、交接和历史材料。代码仓库与任务状态仓库分离；只有显式交接才表示希望另一台设备继续工作。

## 命令

```bash
agit init --state <git-remote> --device <alias> [--key <base64url> | --key-file <path>]
agit key
agit new "任务标题"
agit commit -m "阶段进展" [--task <id>] [--next "下一步"]
agit push
agit handoff [--to <device>] --next "下一步" [--task <id>]
agit [inbox] [--json]
agit resume [--task <id>] [--path <directory>] [--view-only] [--yes] [--no-launch]
```

`agit push` 推送本地任务状态。`agit handoff` 会发布交接；普通检查点和历史材料导入只保存在本地，直到显式推送。

### Harness 启动提醒与后台发现

```bash
eval "$(agit shell-init)"  # 为 Pi 启用当前 shell 的启动包装器
agit notifications [--json]
agit watch
agit service install       # macOS launchd / Linux systemd --user
agit service uninstall
```

启动包装器只读取本地缓存。后台发现默认每 5 分钟刷新，对交接和进度分叉去重提醒，稍后提醒为 30 分钟。

### 历史材料发现、检查与导入

```bash
agit discover --path ~/history [--json]
agit inspect --path ~/history/session.jsonl [--json]
agit inspect --path ~/history/session.jsonl --content

agit import --path ~/history/session.jsonl \
  --new-task --title "Agent Git 架构设计" [--dry-run] [--json]
agit import --path ~/history/session.jsonl --task task_001 [--json]
agit import --path ~/history/session.zip --archive-only [--json]
```

`discover` 和 `inspect` 只读。`inspect` 默认不输出正文；`--content` 才会显式显示文本内容。支持 JSONL、Markdown，以及使用 Store 或 Deflate 压缩的 ZIP；可验证 Pi Session 和 Agentao Replay 结构，其他记录的 Harness 保持 `null`。

导入意图必须明确且互斥：

- `--new-task --title <标题>`：创建来源明确的初始 Checkpoint，仓库与提交均为 `null`。
- `--task <id>`：关联现有任务，不修改其 Head Checkpoint 或 revision。
- `--archive-only`：只归档材料，不创建任务。
- `--dry-run`：只输出计划，不写入任务状态或缓存。
- `--fingerprint <sha256>`：复核此前的 `inspect` 结果，文件变化时拒绝导入。

原始材料以 Base64 信封封装后加密存入对象仓库。重复导入复用同一材料绑定；同一材料也可被显式关联到其他任务。导入不会自动推送，不会修改 Harness 原生 Session，也不会执行材料中的指令。

未知仓库或代码版本的历史任务可以使用 `resume --view-only` 查看；项目关联和代码恢复前不能准备工作区。

### 分层工作上下文

```bash
agit context --task task_001
agit context --task task_001 --level 1
agit context --task task_001 --level 3 --max-tokens 8000
agit context --task task_001 --level 4
agit context --task task_001 --remote --json
```

| 层级 | 内容 | 主要用途 |
|---|---|---|
| L0 | 标题、Task ID、状态 | 任务列表 |
| L1 | 当前 Checkpoint 摘要与下一步 | 通知和任务预览 |
| L2 | 目标、代码版本、完整 Checkpoint 链、下一步和材料引用 | 新会话接续 |
| L3 | L2 加各 Checkpoint 已存交接文档和 Session 引用 | 决策追溯 |
| L4 | L3 加关联材料的完整归档正文或 ZIP 条目 | 原始 Session 深度追溯 |

默认读取本地状态，`--remote` 刷新并读取远端状态。`resume` 使用同一个 L2 生成器，因此交接包含完整 Checkpoint 链，而不再只有当前摘要。L4 只从加密归档读取，源文件删除后仍可使用。

L2 默认内容预算为 8000 个近似 token；其他层级默认完整输出，可用 `--max-tokens` 限制，最小为 64。估算采用 UTF-8 字节数除以 3 向上取整，不是具体模型的 tokenizer。截断只影响展示内容；`--json` 同时返回结构化的 Checkpoint、材料引用及 `truncated` 状态。

### 原生 Session Adapter

```bash
agit harness [--harness <pi|kimi-code>] [--json]
agit sessions --harness pi [--session-dir <directory>] [--json]
agit sessions --harness kimi-code [--json]
agit session inspect --path ~/history/pi-session.jsonl [--content] [--json]
agit session inspect --harness kimi-code --session-id <id> [--content] [--json]
agit session export --path ~/history/pi-session.jsonl --output ./pi-session.jsonl
agit session export --harness kimi-code --session-id <id> --output ./kimi-session.zip
```

Pi 读取 JSONL 并原样导出；Kimi 读取公开索引和状态元数据，ZIP 导出使用官方 `kimi export --no-include-global-log`。检查默认只显示元数据，所有读取都有大小和数量边界。上述命令不需要初始化 Agent Git。

任务接续保留三种明确模式：

```bash
# 默认：新建 Pi Session，并读取可移植 L2 HANDOFF
agit resume --task task_001 --path ~/project --yes

# Pi 原生：fork 指定 Session 到新 Session ID 和当前任务工作区
agit resume --task task_001 --path ~/project \
  --native-session ~/history/pi-session.jsonl --session-id <new-id> --yes

# Kimi 原生：在原工作区继续指定 Session
agit resume --task task_001 --path ~/project \
  --harness kimi-code --session-id <id> --yes
```

| 能力 | Pi | Kimi Code |
|---|---|---|
| 原生元数据读取与导出 | JSONL | 索引/状态与官方 ZIP |
| 原生恢复 | 创建新 fork | 继续原 Session |
| 跨工作区原生迁移 | 支持 | 不支持；使用 HANDOFF |
| 可移植 L2 上下文 | 支持 | 支持 |

原生 Session 文件不会自动同步或上传。Pi fork 的 `parentSession` 仍记录本机绝对源路径，跨设备接续应使用 HANDOFF 和用户明确提供的原生导出材料。

## 开发

```bash
npm run build --workspace @earendil-works/agit
node ../../node_modules/vitest/dist/cli.js --run test/material-inspection.test.ts test/context.test.ts test/state.test.ts test/harness.test.ts test/e2e.test.ts
```

从 `packages/agit` 运行测试。完整验证命令及环境验收状态见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## 文档

- [路线图](docs/ROADMAP.md)
- [架构](docs/ARCHITECTURE.md)
- [数据模型](docs/DATA-MODEL.md)
- [安全边界](docs/SECURITY.md)
- [验收矩阵](docs/ACCEPTANCE.md)
- [V0.6 真实双机验收手册](docs/V0.6-ACCEPTANCE.md)
- [V0.7 原生 Session 验收手册](docs/V0.7-ACCEPTANCE.md)
- [变更记录](CHANGELOG.md)
