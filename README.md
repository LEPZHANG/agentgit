# Agent Git

**换一台电脑，接着做同一个任务。** Agent Git 是为编程助手设计的命令行工具，命令名为 `agit`。它把代码版本、已经验证的结论和下一步工作保存在同一条任务记录里。

例如，你在 Ubuntu 上复现了一个失败用例，打算回到 Mac 再修。提交代码后，给任务保存一个检查点并发起交接。另一台设备可以先查看任务，再核对代码版本，最后把交接文档交给新的助手会话。即使两个会话使用不同的工具，也能读到同一份任务说明。

[命令参考](pi/packages/agit/README.md) · [实现](pi/packages/agit/src/) · [数据模型](pi/packages/agit/docs/DATA-MODEL.md) · [验收记录](pi/packages/agit/docs/ACCEPTANCE.md)

## 怎样保存进度

| 操作 | 行为 |
| --- | --- |
| `agit new` | 创建独立于设备和会话的任务 ID。 |
| `agit commit` | 保存检查点，记录当前 Git 提交、阶段进展和父检查点。代码仍用普通 Git 提交和推送。 |
| `agit push` | 同步已保存的任务进度，供其他设备查看。 |
| `agit handoff` | 发布交接，注明接收设备和下一步。收件箱优先展示发给本机的任务。 |
| `agit resume` | 检查工作区，准备对应代码版本和交接文档。可先预览，再决定是否接收。 |

## 从源码构建

准备 Git、Node.js 22.19 或更高版本及 npm。在两台设备上分别执行下面的命令。

```bash
git clone https://github.com/LEPZHANG/agentgit.git
cd agentgit/pi
npm ci --ignore-scripts
npm run build --workspace @earendil-works/agit

# 在当前 Bash 会话中使用刚构建的 CLI
AGIT_CLI="$PWD/packages/agit/dist/cli.js"
agit() { node "$AGIT_CLI" "$@"; }
```

## 第一次交接

准备一个单独的空私有 Git 仓库存放任务状态，将其地址设为两端的 `AGIT_STATE_REMOTE`。代码仓库需要配置可从另一端访问的 `origin`。请先提交并推送要交接的代码，未提交的工作区文件不会随任务同步。

**发送端**　在要交接的代码仓库中运行下面的命令。

```bash
agit init --state "$AGIT_STATE_REMOTE" --device ubuntu
agit new "修复离线重试"
agit commit -m "已复现断网后重复提交的问题"
agit handoff --to mac-home --next "检查重试前是否已记录请求 ID，并补回归测试"
```

首次初始化会生成本地密钥，默认保存在 `~/.agit/key`。通过可信渠道把密钥文件单独传到接收端，限制为仅本人可读。不要把它提交到代码仓库或状态仓库。

**接收端**　将 `AGIT_KEY_FILE` 设为收到的密钥文件路径。运行 `agit inbox` 后，用实际任务 ID 和目标目录设置 `TASK_ID` 和 `PROJECT_DIR`。

```bash
agit init --state "$AGIT_STATE_REMOTE" --device mac-home --key-file "$AGIT_KEY_FILE"
agit inbox
agit resume --task "$TASK_ID" --view-only
agit resume --task "$TASK_ID" --path "$PROJECT_DIR" --no-launch
```

最后一条命令准备工作区和交接文档，保留人工确认步骤。省略 `--no-launch` 时默认启动新的 Pi 会话。遇到本地未提交的修改时，请先处理改动再继续。

## 上下文与会话

- **跨工具交接**　默认生成 L2 交接文档，在约 8,000 个 token 的预算内说明目标、代码版本、检查点历史、下一步和材料引用。需要追溯细节时可用 `agit context` 查看 L0 至 L4 不同层次的内容。
- **原生会话**　Pi 可以从指定的会话文件派生新会话。Kimi Code 原生恢复限于原工作区，跨工作区时使用交接文档。原生会话文件不会自动上传。
- **历史材料**　支持检查和导入 JSONL、Markdown 和 ZIP 文件。可用 `--dry-run` 预览导入范围，按内容指纹去重。
- **同步与冲突**　任务记录和归档对象经 AES-256-GCM 加密后写入独立状态仓库。SQLite 缓存本机索引。两端进度出现分叉时保留双方历史，接收前再次核对任务版本、交接 ID 和检查点。

## 验证进度

从仓库根目录运行以下命令，使用刚构建的 CLI 验证本地交接流程。

```bash
cd pi/packages/agit
AGIT_CLI="$PWD/dist/cli.js" node ../../node_modules/vitest/dist/cli.js --run test/*.test.ts
```

自动化测试覆盖本地模拟的双设备交接、并发接收、离线缓存和工作区保护。下一步是在真实 Ubuntu 和 macOS 设备之间完成同一任务的往返接续，并验证新会话能否仅凭交接文档复现问题、继续修改和同步结果。详见[双机验收清单](pi/packages/agit/docs/V0.6-ACCEPTANCE.md)。
