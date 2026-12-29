# 架构

## 工作链路

```text
CLI / Pi 启动包装器 / 后台 watch
                ↓
发现引擎：刷新 → 匹配设备与项目 → 比较检查点 → 分类
                ↓
本地 SQLite 缓存 → 收件箱 / 启动提醒 / 系统通知
                ↓ 用户确认
交接与恢复 / 历史材料导入
                ↓
加密 Git 状态仓库 ← 显式 push / handoff 时发布
```

代码仓库和任务状态仓库独立。状态仓库保存加密的任务、项目、设备、检查点、材料记录和对象；`registry.json` 只保存对象 ID 索引。

## 模块

| 模块 | 职责 |
|---|---|
| `service.ts` | 任务、检查点、交接、导入、上下文读取、恢复的应用事务 |
| `context.ts` | 分层上下文生成、Checkpoint 链遍历、归档正文解码与展示预算 |
| `discovery.ts` | 本地与远端检查点关系及收件箱分类 |
| `state.ts` | 加密状态读写、远端同步、隔离事务与条件发布 |
| `cache.ts` | 本地快照、项目映射、Session 关联和通知状态 |
| `materials.ts` | 候选扫描、格式验证、Harness 结构识别、元数据检查 |
| `zip.ts` | 有界 ZIP 中央目录解析、内存解压与路径校验 |
| `launcher.ts` | Pi 交互式启动包装器 |
| `harness.ts` / `adapters.ts` | Harness 能力契约、原生操作结果与适配器选择 |
| `pi-adapter.ts` | Pi JSONL 只读枚举、检查、导出和基于 `--fork` 的工作区迁移 |
| `kimi-adapter.ts` | Kimi 索引/状态只读检查、官方 ZIP 导出和原生 Session 恢复 |
| `daemon.ts` / `notifications.ts` | 定时检查、去重、忽略与稍后提醒 |
| `background-service.ts` | launchd 与 systemd 用户级服务定义及安装 |

## 历史材料导入

`inspect` 读取原始字节并计算 SHA-256，验证格式后只返回元数据。`import` 要求明确模式，并在隔离的临时 worktree 中重新读取和核对指纹：

1. 同一材料、模式和目标任务已有绑定时直接复用。
2. 原始字节封装为 Base64 JSON 信封，通过现有对象加密写入。
3. 新任务创建未知仓库项目和未知代码版本的初始 Checkpoint。
4. 关联已有任务只增加材料绑定；归档只增加无任务绑定。
5. 原子提交合并到本地状态分支，失败时删除临时 worktree。
6. 不自动推送；用户之后可显式运行 `agit push`。

同一内容只有一个材料对象，但可拥有多个显式绑定。材料关联独立于 Task Head，因此旧聊天不会改变当前进度语义。

## 工作上下文

`context.ts` 从 Snapshot 确定性生成 L0–L4，不调用 LLM，也不写入任务状态。L2 从指定 Head 沿父链收集 Checkpoint，组合当前目标、代码版本、下一步和材料引用；`agit context` 与 `resume` 共用该生成器。L3 才读取 Checkpoint 文档对象，L4 才读取并解密关联材料对象。

本地 context 默认读取 `HEAD`，`--remote` 先刷新再读取 `origin/main`。所有对象仍通过 StateStore 验哈希和解密。L4 对归档原始字节再次核对材料指纹，ZIP 使用现有有界解析器。展示预算按完整内容计算，截断标记也计入近似 token 数。

## 原生 Session 适配

适配器按能力声明提供 `detect`、`listSessions`、`inspectSession`、`exportSession`、`getCapabilities` 和 `resume`。读取操作直接使用有界解析器，不加载 Pi 的交互 SessionManager，也不依赖包入口或改变 Monorepo 构建顺序。

| 能力 | Pi | Kimi Code |
|---|---|---|
| `nativeSessionRead` | JSONL v3 及可解析旧版本 | `session_index.jsonl`、`state.json`，正文显式读取主 Agent wire |
| `nativeSessionExport` | 原样 JSONL | 官方 `kimi export` ZIP |
| `nativeSessionImport` | 通过 fork 导入到目标项目 | 不支持通用原生导入 |
| `nativeSessionResume` | `pi --fork`，创建新 ID | `kimi --session`，继续原 ID |
| `workspaceRelocation` | fork 时更新 cwd | 原生恢复要求原工作区 |
| `portableContext` | Agent Git L2 | Agent Git L2 |
| `lifecycleHooks` | 适配器尚未验证/接入 | 官方 Hooks 已确认；自动 Checkpoint 属于 V0.8 |

```text
Pi 原生任务恢复：
源 JSONL → 只读结构校验 → pi --fork → 新 Session ID + 新 cwd → L2 提示

Kimi 原生任务恢复：
Session ID → 索引与工作区校验 → kimi --session → 原 Session → L2 提示
```

两种恢复都在 `ResumeResult.resume_mode` 中留下明确语义。原生 Session 路径仅存在本机，不进入远端任务模型；跨设备仍依靠加密任务状态和 L2 HANDOFF。

## 通知

后台检查同步执行以避免重入。只有成功刷新后才产生新通知和清理失效状态；离线缓存可以展示但不会触发新通知。macOS 使用 `osascript`，Linux 使用 `notify-send`，点击审查只打开 `agit inbox`。
