# 验收矩阵

“自动化通过”指使用临时仓库、临时 HOME、模拟设备或模拟系统命令的测试通过。它不等于真实双机、GitHub、桌面通知或用户级服务验收。

## V0.1–V0.3

| 场景 | 自动化状态 | 真实环境状态 |
|---|---|---|
| 全新设备首次发现远端任务 | 本地裸仓库双 HOME 端到端通过 | Ubuntu→macOS 待验收 |
| 本地没有 Session 时发现任务 | 端到端通过 | 待验收 |
| 本地没有项目代码时发现、克隆并接续 | 端到端通过 | 待验收 |
| 新 Checkpoint 关联交接父节点并反向同步 | 端到端通过 | 双向接力待验收 |
| 两台设备同时接收只有一个成功 | 并发端到端通过 | 待验收 |
| 工作树不干净时停止 | 端到端通过 | 待验收 |
| GitHub 不可达时显示缓存和最后刷新时间 | 使用失效本地远端通过 | GitHub 网络故障待验收 |
| Pi 启动包装器提醒、忽略与参数透传 | 单元和模拟调用通过 | 真实终端待验收 |
| 后台服务定义 | launchd/systemd 定义测试通过 | 安装、登录、唤醒、网络恢复待验收 |
| macOS 系统通知与审查动作 | 模拟 `osascript` 通过 | 桌面 UI 待验收 |
| Ubuntu Wayland 系统通知 | 模拟 `notify-send` 通过 | Wayland 桌面待验收 |
| 已读去重、新交接重新通知、稍后提醒 | 真实 SQLite 缓存测试通过 | 后台长期运行待验收 |
| 普通暂停和远端更新不触发后台通知 | 单元测试通过 | — |

## V0.3+ 与 V0.4

| 场景 | 自动化状态 |
|---|---|
| 重复扫描不重复候选，扫描不创建任务 | 通过 |
| 历史材料不绑定当前 HEAD | 通过 |
| JSONL、Markdown、Store/Deflate ZIP 检查 | 通过 |
| Pi Session 与 Agentao Replay 结构识别 | 通过 |
| 普通 JSONL 与消息记录区分，未知字段为 `null` | 通过 |
| 默认隐藏正文，显式请求后显示 | 通过 |
| 未知扩展、损坏 JSONL、损坏 ZIP、非法 UTF-8 边界 | 通过 |
| ZIP 路径穿越、符号链接、条目数与解压大小限制 | 通过 |
| 新任务创建、已有任务关联、仅归档 | 通过 |
| dry-run 无状态提交和缓存更新 | 通过 |
| 重复导入及相同内容不同文件名幂等 | 通过 |
| 同一材料显式关联多个任务 | 通过 |
| 导入失败和临时事务中断回滚 | 通过 |
| 关联历史材料不修改既有 Head 或 revision | 通过 |
| 检查后文件变化时拒绝导入 | 通过 |
| 材料中的指令不执行 | 通过 |
| 导入不自动上传，显式推送后可被另一设备发现 | 通过 |
| 真实用户私人聊天数据 | 未作为测试夹具；真实格式兼容性待验收 |

## V0.5

| 场景 | 自动化状态 |
|---|---|
| L0/L1 提供紧凑状态且不读取文档或材料对象 | 通过 |
| L2 按父链顺序汇总全部 Checkpoint、下一步和材料引用 | 通过 |
| L3 增加已存交接文档和 Session 引用，不包含原始材料正文 | 通过 |
| L4 显式输出 Markdown/JSONL 原文和 ZIP 文本、二进制条目 | 通过 |
| 原文件删除后仍从加密归档生成 L4 | 通过 |
| 原始材料被标记为不可信数据且不执行其中指令 | 通过 |
| 材料指纹不匹配、父链缺失或成环时拒绝生成 | 通过 |
| 未知项目与代码版本保持 `null`/未知 | 通过 |
| 近似 token 预算包含截断标记，非法预算被拒绝 | 通过 |
| context 不提交任务状态、不自动推送 | 通过 |
| 远端 context 与 resume 共用 L2，包含完整历史摘要 | 通过 |
| 真实新 Agent 是否准确理解并继续工作 | 待 V0.6 双机验收 |

## V0.6

| 场景 | 自动化状态 | 真实环境状态 |
|---|---|---|
| Mac 修改代码、推送并交接回 Ubuntu | 端到端通过 | 待验收 |
| Ubuntu 切到 Mac 代码提交并读取 Mac 最新摘要 | 端到端通过 | 待验收 |
| Ubuntu 新 Checkpoint 关联 Mac 交接父节点 | 端到端通过 | 待验收 |
| Mac 识别 Ubuntu `remote_ahead` 并读取最新上下文 | 端到端通过 | 待验收 |
| 两端基于同一父节点创建不同 Checkpoint | 端到端通过 | 待验收 |
| 后推送失败且本地、远端状态提交均不变 | 端到端通过 | 待验收 |
| 收件箱显示 `diverged`，local/remote 上下文均可读 | 端到端通过 | 待验收 |
| 真实 GitHub、新 Pi Session 理解与继续修改 | — | 待验收 |

真实环境按 [V0.6 验收手册](V0.6-ACCEPTANCE.md) 逐项记录。分叉的统一解决入口属于 V0.9，本阶段验收检测、保留和双向审查。

## V0.7

| 场景 | 自动化状态 | 真实环境状态 |
|---|---|---|
| Pi/Kimi 能力声明与未知 Harness 拒绝 | 通过 | — |
| Pi JSONL v3 与旧版本只读检查 | 通过，源字节不变 | 真实版本待验收 |
| Kimi 索引、状态与显式 wire 正文读取 | 临时公开格式夹具通过 | 真实版本待验收 |
| 默认隐藏正文，损坏记录与路径越界拒绝 | 通过 | — |
| Pi JSONL 导出不覆盖已有文件且源字节不变 | 通过 | 真实导出待验收 |
| Kimi ZIP 使用官方导出并排除全局日志 | 模拟命令参数通过 | ZIP 内容与全局日志排除待验收 |
| Pi `--fork`、新 ID、目标 cwd 和参数透传 | 模拟命令端到端通过 | 真实 fork、历史恢复与源文件不变待验收 |
| Kimi `--session` 原工作区恢复 | 模拟命令端到端通过 | 真实原会话恢复待验收 |
| Kimi 跨工作区与目标 fork ID 拒绝 | 通过 | — |
| 原生 Session 路径不进入远端任务模型 | 代码审查与现有加密测试通过 | 双机场景待验收 |

真实环境按 [V0.7 验收手册](V0.7-ACCEPTANCE.md) 记录。模拟命令测试不调用真实模型，也不读取私人 Session。

## 验证命令

从 `pi/packages/agit` 运行全部定向测试：

```bash
node ../../node_modules/vitest/dist/cli.js --run \
  test/crypto.test.ts test/discovery.test.ts test/launcher.test.ts \
  test/background-service.test.ts test/notifications.test.ts \
  test/materials.test.ts test/material-inspection.test.ts test/state.test.ts \
  test/context.test.ts test/harness.test.ts test/e2e.test.ts
```

从 `pi` 运行构建：

```bash
npm run build
npm run build:offline
```

从 `pi/packages/agit` 验证实际构建产物：

```bash
AGIT_CLI="$PWD/dist/cli.js" node ../../node_modules/vitest/dist/cli.js --run test/e2e.test.ts
```

## 全仓检查基线

V0.4 开发前，在分支 `kimi/1226-7c88` 执行 `tsc --noEmit --pretty false`，得到 142 行既有错误，均位于 `packages/ai` 和 `packages/coding-agent`；`packages/agit` 错误为 0。主要类别为旧模型 ID 与 `maxTokensField` 类型问题。

基线保存在开发过程的临时日志中，不进入仓库。最终检查必须与该基线比较，不能为了让全仓检查通过而批量修改无关包。格式、依赖、导入、入口图和 install-lock 检查应单独保持通过。

本次验证结果：11 个定向测试文件共 74 项通过；构建产物端到端测试 20 项通过；正常构建和离线构建通过。`npm run check` 的格式、依赖、导入、入口图和 install-lock 检查通过，随后停在既有 TypeScript 错误；V0.7 最终日志与基线逐行一致，共 142 行，`packages/agit` 新增错误为 0。`git diff --check` 通过。

## 发布前仍需完成

- 真实 GitHub 私有状态仓库和代码仓库。
- Ubuntu 与 macOS 双向接力、无项目克隆和双机冲突。
- 真实 Pi 终端交互、macOS 通知、Ubuntu Wayland 通知。
- launchd/systemd 安装、登录、唤醒、网络恢复和长期运行。
- 真实 Pi、Agentao、Kimi Code 导出材料的格式兼容性。
