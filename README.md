# TapNow Harness

仅操作你有权访问的画布。生成图片或视频可能消耗账户积分。请勿公开本地桥接令牌、检查点或导出数据。

通过已登录网页加载的原生模块读取服务器节点，通过画布自身的变更回调移动节点。Python 标准库 + 一个页面脚本；不调用 TapNow 内置 Agent，不逐个点击或拖动节点。

## 已实测（2026-09-08）

对一张测试画布 执行一条导出命令，自动遍历 8 页，9.396 秒读到 767 个节点：

| 类型 | 节点数 | 非空当前提示词 | 空字符串 | 无字段 |
| --- | ---: | ---: | ---: | ---: |
| 图片 | 494 | 316 | 178 | 0 |
| 视频 | 34 | 0 | 1 | 33 |

图片中 176 个上传素材的提示词为空，另有 2 个生成节点为空。33 个上传视频没有提示词字段，1 个生成视频节点提示词为空。读取完整节点并不代表原始素材一定保存过提示词。

另外读到 564 个图片历史提示词字段，其中 562 个非空，已保存在每行 `prompt_fields` 中。这里只保证读取服务器节点数据中已有的字段，不保证穷尽独立生成任务系统的历史记录。分页读取不是数据库原子快照；画布同时编辑时可能跨版本。

导出目录包含以下文件。

- `prompts.json`：完整提示词、嵌套提示词字段、原始节点数据。
- `prompts.csv`：Excel 可读，一行一个图片或视频节点，保留完整多行文本。
- `summary.json`：数量、耗时、画布 ID、读取时间和作业 ID。

测试画布 中，文本节点由命令创建；移动 `(100,100)` → `(640,360)` 已经服务器回读确认保存，随后撤回至原坐标并确认保存。

## 运行

在本目录运行（需要 Python 3 和已经登录的 TapNow Chrome 页面）：

```sh
python3 harness.py serve
```

服务生成 `.harness-run/bootstrap.js`。把这个文件的完整内容在一个已加载的 TapNow 画布页面的开发者控制台执行一次，看到 `TAPNOW_HARNESS_CONNECTED` 即连接成功。这是一次性加载代码；之后操作由终端命令执行。页面刷新、跳转或服务重启后需要重新加载。该文件包含本机桥接令牌，勿分享。

macOS Chrome 已开启“允许 Apple 事件中的 JavaScript”时，也可全程用程序接入，无需控制台粘贴或模拟点击：

```sh
python3 harness.py connect --tab 实际Chrome标签ID --canvas 画布UUID
```

自定义运行目录时，服务、连接和命令均使用相同的 `TAPNOW_HARNESS_RUN_DIR`。连接会核对精确画布地址，并验证本次加载的独立回执。

在另一终端执行全画布导出：

```sh
python3 harness.py export-prompts --canvas YOUR_CANVAS_UUID --output outputs/my-export
python3 test-export.py outputs/my-export
```

“一次性”指一条命令完成；接口分页由 harness 自动处理。可通过同一账号已连接的测试页读取其他有权限的画布。写操作必须连接目标画布本身。

移动示例（测试节点）：

```sh
python3 harness.py call '{"op":"move","canvas":"YOUR_CANVAS_UUID","node":"YOUR_NODE_ID","x":640,"y":360}'
```

新建并切换到私有画布（仍由外部 harness 驱动）：

```sh
python3 harness.py create-canvas --tab <Chrome标签ID> \
  --canvas <当前已连接的可编辑画布UUID> \
  --name '方法蒸馏｜夜班便利店'
```

该命令调用页面原生 `createCanvas`，拿到服务器返回的 UUID 后由 harness 导航同一标签并重新连接；只有新标签返回 `builtinAgent:false` 且能 `read` 后，才继续写入节点。源画布不会被写入。

批量移动用 `{"op":"layout","canvas":"画布UUID","positions":[{"node":"节点ID","x":100,"y":200}, ...]}`，每批最多 200 个节点。组内节点坐标相对于父组。`undo` 仅覆盖原有编辑命令，不支持撤销 `import_graph` 或生成任务；检测到相关节点发生其他改动时拒绝覆盖。

写操作先保存本地检查点，返回 `persisted: true` 才表示相应节点的服务器数据已核对；超时或 `persisted: false` 时先用 `job` 查结果，避免重复提交。`status` 查看连接，`read` 读取页面节点与连线，`verify` 回读服务器节点；加 `"edges":true` 分页回读服务器连线。`rename`、`text`、`create_text`、`group` 也有实现；分组只支持未分组的根节点。

## 跨画布复制与生成

- `import_graph`：传入新 ID 的 `nodes`、`edges`、`transaction` 及目标快照 `beforeNodes`、`beforeEdges`。父组须先于子节点，边端点必须属于这次导入；拒绝覆盖现有 ID 或并发修改。通过原生节点和连线变更回调保存，导入后须核对全部连线。已实测复制 564 个节点（含 30 组）与 992 条连线，并经刷新、服务器回读逐项验证；
- `connect`：在目标画布已有节点之间新增 1–200 条有
- `dedupe`：仅在提供不同的 `sourceCanvas`、保留/删除节点快照，且两节点类型相同并且内容完全一致或非空媒体地址完全一致时执行；否则在任何写入前拒绝。通过原生回调删除重复节点、把入边和出边改接到保留节点，跳过自环和已存在的重复边，服务器回读确认删除节点及残留边均消失后才返回 `persisted:true`。
- `generation_info`：传入画布 UUID、图片或视频生成节点 `node`，读取原生控制器的就绪状态、模型参数、估价、任务状态和结果地址。
- `analyze_assets`：对 1–50 个资产执行只读质量闸门，检查 `src/file_id`、任务完成态、提示词引用槽位、画幅/尺寸和视觉可读性，返回逐项 `pass/reject` 与失败原因；未通过资产不得进入下游。
- `generate`：支持空结果的单张图片或视频生成节点，要求 `transaction`、`expectedPrompt`、`expectedParams` 与当前状态一致。调用节点已挂载的原生 `onGenerate` 控制器，保留原有输入组装、额度、模型和权限校验；不模拟点击、不调用内置 Agent。控制器需要已挂载，例如创建时选中该节点。
- 返回 `generation_submitted`（控制器返回 true）或 `generation_requested`（视频控制器未返回布尔值），均只表示请求已交给原生控制器。必须等待真实任务状态和结果 `src`，再用 `generation_info`/`verify` 确认保存。不要重复提交状态未明确的任务。

2026-09-09 已实测“文字创意 → 图片生成”：程序创建两个节点和一条连线，调用原生生成控制器，以 GPT Image 2 生成一张 1024×1024 玻璃鲸鱼图片；任务完成、图片文件和服务器节点均已核对。

## 检查

```sh
node test-harness.cjs
python3 test-bridge.py
python3 test-export.py outputs/my-export
```

## 全局画布管理

`global_manager.py` 会枚举当前 Chrome 中所有已打开的 TapNow 画布，逐页接入同一个本地桥接服务，建立 prompt、图片／视频节点和来源画布索引；`watch` 每 15 秒刷新一次。连接注册始终使用 `builtinAgent:false`。

```sh
python3 -u global_manager.py watch
python3 global_manager.py search "玻璃肌"
python3 global_manager.py copy 源画布UUID 源节点UUID 目标画布UUID
```

TapNow 没有公开的画布目录 API，因此“全部可访问”以当前账号已打开且能被页面 harness 连接的画布页为边界。`copy` 只复制根节点，要求目标画布已打开；写入通过 `import_graph`，服务器回读确认 `persisted:true` 后才返回成功。没有 prompt 的上传照片仍会出现在索引中，不能伪称有原始提示词。

这是针对当前网页实现的非官方适配器；TapNow 更新模块导出、节点结构或画布状态结构后可能需要调整。它沿用当前登录账号的权限，不导出账号凭据。桥接服务仅绑定本机，校验随机令牌和网页来源，命令白名单不包含 Agent 或任意脚本执行。

## 许可证

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) 限制 Anthropic 等主体使用，不符合 OSI 开源定义。
