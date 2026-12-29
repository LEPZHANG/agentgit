# 数据模型

## 身份与进度

- `Project`：稳定项目 ID；`repository` 和 `identity` 可为 `null`。
- `Task`：稳定任务 ID、状态、revision、当前 Head 和可选交接。
- `Checkpoint`：不可变 ID、父节点、摘要、文档对象、设备与代码版本。
- `SessionReference`：Harness、原生 Session ID 与设备，独立于 Task ID。
- `CodeVersion`：`remote` 和 `commit` 必须同时已知或同时为 `null`。

普通开发命令使用 `KnownCodeVersion`，两个字段均为字符串。历史导入不读取当前 HEAD 填补未知值。

## 历史材料

```ts
interface ImportedMaterial {
  schema_version: 1;
  material_id: string;       // material_<原始字节 SHA-256>
  fingerprint: string;
  format: "jsonl" | "markdown" | "zip";
  source_harness: string | null;
  source_path: string;
  object_id: string;
  imported_at: string;
  bindings: MaterialBinding[];
}

interface MaterialBinding {
  task_id: string | null;
  checkpoint_id: string | null;
  import_mode: "new_task" | "attach" | "archive";
  imported_at: string;
}
```

`new_task` 绑定包含任务和初始 Checkpoint；`attach` 只包含任务；`archive` 两者均为 `null`。同一材料可关联多个任务，同一模式与任务的重复导入复用原绑定。

原材料对象的内容为带 `schema_version`、`encoding: "base64"` 和 `content` 的 JSON 字符串，再使用对象加密。材料指纹对应原始文件字节，对象 ID 对应封装后的明文字符串，两者用途不同。

## Registry 与 Snapshot

`registry.json` 包含 `projects`、`tasks`、`devices` 和 `materials` ID 数组。旧注册表缺少 `materials` 时按空数组读取。Snapshot 同时保存四类实体、Checkpoint 和读取错误；缓存为空不代表远端为空。

## 检查点关系

版本比较只使用父节点链，不使用时间戳、编号或标题相似度。历史材料关联不追加到当前 Head 后方：

```text
Task ── Head → 当前 Checkpoint
  ├── 历史 Checkpoint 链
  └── ImportedMaterial bindings → 独立材料对象
```

## 分层工作上下文

上下文是按 Task、Checkpoint 父链和材料绑定确定性生成的只读视图，不新增持久化实体：

- L0/L1 只使用 Task 和当前 Checkpoint 摘要。
- L2 遍历完整父链，加入项目、代码版本、下一步和材料引用，默认限制为 8000 个近似 token。
- L3 通过 `document_object` 读取各 Checkpoint 保存时的交接文档，并保留 Session 引用。
- L4 通过材料的 `object_id` 解密原始字节信封，校验原始 SHA-256 后输出文本或 ZIP 条目，不要求原文件仍存在。

`resume` 动态生成 L2；Checkpoint 的 `document_object` 仍作为该检查点创建时的文档快照供 L3 追溯。预算使用 UTF-8 字节数除以 3 向上取整，截断标记计入预算，不修改任何任务状态。

## 原生 Session 适配

`HarnessSession` 和 `HarnessSessionInspection` 是适配器返回的临时只读元数据，不写入远端 Registry。`session_id`、原生路径、工作区、标题和时间来自可验证的原生记录；无法确认的消息统计、版本或父路径保持 `null`。正文只在显式请求时出现在检查结果的 `content` 字段。

`NativeResumeResult` 用 `action: "fork" | "resume"` 区分 Pi 创建新 Session 与 Kimi 继续原 Session。`ResumeResult.resume_mode` 进一步区分 `view_only`、`portable_context`、`native_fork`、`native_resume` 和 `none`。原生 Session 路径只用于本机调用，不加入 `SessionReference`，也不作为跨设备通用标识。

Pi fork 后缓存关联新的 Session ID；Kimi 原生恢复关联原 Session ID。两种方式都把任务 L2 HANDOFF 作为用户确认后的提示传入，原生历史与可移植任务上下文保持独立。

## 本地缓存

SQLite 保存本地和远端 Snapshot、项目路径映射、Session 关联、通知去重和忽略状态。缓存可能包含明文标题和材料元数据，应位于仅当前用户可读的 Agent Git 主目录中。
