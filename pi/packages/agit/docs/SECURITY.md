# 安全边界

## 材料处理

- 只扫描用户显式指定的目录或文件；目录扫描不跟随符号链接，并跳过 `.git`、`node_modules`。
- `discover`、`inspect` 和 `import --dry-run` 不注册任务。`inspect` 默认不输出正文。
- 历史内容只作为数据处理，不执行其中的命令，不写入 Harness 原生 Session。
- 单文件上限 16 MiB；ZIP 最多 128 项，单条解压上限 8 MiB，总解压上限 16 MiB。
- ZIP 只支持 Store 和 Deflate，不支持加密、ZIP64 或多磁盘归档。
- 拒绝绝对路径、`..` 路径穿越、重复路径、符号链接条目和校验和错误；只在内存中解压，不写入正式工作目录。
- 输入符号链接、非法 UTF-8、损坏 JSONL 和未知扩展名会被拒绝。JSONL 错误不包含原始正文。
- 导入可携带此前指纹，并在事务中重新读取核对；变化时拒绝导入。
- L0–L3 不输出原始材料正文；只有显式请求 L4 才解密归档正文，并标记为不可信历史数据。
- L4 从加密对象恢复字节并重新校验材料指纹，ZIP 仍在内存中按相同边界解析，不读取或创建原路径文件。
- 上下文预算只截断输出，不删除材料或修改任务。近似 token 数不是模型计费或上下文窗口保证。

## 原生 Session

- `session inspect` 和 `session export` 不调用会迁移或重写源文件的 `SessionManager.open()`。Pi 使用现有有界 JSONL 解析；Kimi 只读取公开索引、`state.json` 和显式请求的主 Agent `wire.jsonl`。
- 原生读取单文件上限 16 MiB，枚举最多 1000 个 Session；损坏记录会报错，错误不包含聊天正文。正文仅在 `--content` 下输出。
- 拒绝输入符号链接；Kimi Session 的真实路径必须位于其 `$KIMI_CODE_HOME/sessions` 内，避免索引路径穿越和符号链接越界。
- Pi 导出在同一输出目录写临时文件并以排他硬链接发布，不覆盖已有导出。Kimi 导出调用官方 `kimi export`，始终带 `--no-include-global-log`，且拒绝已有输出路径。
- 原生导出可能包含代码、命令输出、路径和会话级诊断日志。导出只写入用户指定位置，不上传；分享前必须审查。
- Pi 原生恢复显式使用 `pi --fork <源路径> --session-id <新 ID>`，保留源 Session。Kimi 使用 `kimi --session <原 ID>` 继续原会话，并要求原工作区；不手工复制或改写原生目录来模拟跨工作区迁移。
- `resume` 仍需用户确认（非交互调用为 `--yes`）。适配器拒绝额外 Harness 参数覆盖 Session 选择、fork、worktree 等保留选项。
- 原生 Session 文件不会随 Agent Git 任务自动同步。跨设备上下文使用 L2 HANDOFF；Pi `parentSession` 的绝对源路径只是本机来源记录，不是可移植引用。

Kimi 的公开格式与操作依据：[Sessions and context](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/sessions.html)、[Data locations](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/data-locations.html)、[kimi command](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html) 和 [Hooks](https://www.kimi.com/code/docs/en/kimi-code-cli/customization/hooks.html)。

## 状态与传输

任务记录、材料元数据、原始材料信封和文档使用 AES-256-GCM 加密，路径作为附加认证数据。对象读取验证哈希。密钥与状态仓库分开配置。

导入只提交到本地状态仓库，不自动上传。`agit push` 是显式同步，`agit handoff` 是显式交接；普通保存、归档和 Auto Save 不应隐式发布交接。

公司数据只能使用获准的存储中转。标题、摘要、路径、指纹和会话内容都可能敏感；通知正文只显示数量，普通错误和日志不输出聊天正文。

## 工作区与冲突

发现、检查和材料导入不会切换代码分支、安装依赖或覆盖项目文件。恢复前检查工作树、仓库身份和提交可用性。本地与远端检查点分叉时保留双方并标记冲突。

本地 SQLite 缓存包含解密后的元数据，不是安全边界；应依赖 Agent Git 主目录权限和操作系统全盘保护。真实权限、锁屏通知和系统服务行为需在目标平台单独验收。
