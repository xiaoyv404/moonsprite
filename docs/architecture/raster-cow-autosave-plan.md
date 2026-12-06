# 分块写时复制栅格与自动保存优化方案

> 状态：待实施的架构提案。本文不代表现行实现或已验证的性能收益。属于 D3 高风险跨模块改造，按阶段实施、验收和回退；不改变现有文件格式及用户行为契约。

## 1. 背景与目标

当前自动恢复保存默认开启，每 5 分钟触发，筛选 dirty 且未禁止恢复的文档，等待录像帧落地，经 `RecoveryService` 串行队列合并请求并按版本去重，调用 `encodeProjectAsync`（无预览、压缩等级 1），通过二进制 Tauri IPC 写入恢复文件及记录。它不是覆盖用户原工程的普通保存，不清除 dirty。

编码与 ZIP 压缩已经在 Web Worker 执行，Rust `write_recovery` 使用 `spawn_blocking` 原子写入；当前主要待验证的 UI 阻塞风险是 Worker 分发前同步遍历和复制像素。`project-save-transfer.ts` 对独立 ArrayBuffer 使用 `slice(0)`，然后转移副本；`postMessage` 还可能同步克隆其他资源和元数据。无 Worker 环境会回退同步编码。现有固定周期没有画布交互避让。以上为源码判断，尚无专项实测结论。

目标：栅格快照不复制像素；局部编辑仅复制必要瓦片；首次上传可分片让出 UI；后续只传 Worker 缺少的瓦片；保存期间允许继续编辑且恢复结果对应一致的已发布版本；控制 CPU、内存、GC 和长任务；保持 RGBA / Indexed、蒙版、动画链接、历史、坐标以及文件格式兼容。不是承诺任何设备上完全零 UI 开销。

## 2. 现有基础与设计选择

- `core/runtime-raster.ts` 已有 `RuntimeRasterTiles`、延迟稠密展开、`shareRasterSurface`、`rasterStorageIdentity` 及区域、行读取接口。现有稀疏数据集中于单个 data buffer，且共享 TypedArray 可变，不是真正 COW。
- `core/document-model.ts` 的内容版本和 `markRasterSurfaceContentChanged` 是写后通知，不是写前隔离。直接索引写入、`set/fill`、`subarray`、buffer 别名及历史回放必须迁移。
- `core/project-format-save.ts` 已支持普通保存的资源级增量 ZIP；恢复保存目前仍是完整档案编码。传输增量与磁盘增量是不同层次。
- 整图层 COW 会把保存时复制转移到首次绘画时（4096² RGBA 图层为 64 MiB）；推荐瓦片 COW，初始候选 64²（16 KiB），对照 32²、128² 后确定。运行时瓦片大小不进入文件 schema。
- 第一版使用独立 ArrayBuffer 和 Transferable，不引入 SharedArrayBuffer，不使用 Proxy 拦截 TypedArray 热路径。

## 3. 存储与写入模型

建议接口（示意，非现有 API）：

```ts
interface RasterStorage {
  readonly id: number
  readonly revision: number
  readonly width: number
  readonly height: number
  readonly format: RasterFormat
  readonly tileSize: number
  readonly root: RasterTileDirectory
}
interface RasterMutation {
  readPacked(x: number, y: number): number
  writePacked(x: number, y: number, value: number): void
  writeRegion(x: number, y: number, width: number, height: number, pixels: RasterPixels): void
  fillRegion(rect: Rect, value: number): void
  commit(): { storage: RasterStorage; changedBounds: Rect | null; changedTileIds: readonly number[] }
  abort(): void
}
```

每个瓦片拥有唯一、不可复用的版本 ID、尺寸及私有像素缓冲区。发布后不可变；TypeScript readonly 不能保护 TypedArray 元素，因此不得向普通调用者泄露可写视图、buffer 或别名。空瓦片不分配，只有实际值全部为规范空值才能删除（透明但非零 RGB、索引色 ID 不得按可见性丢弃）。边界瓦片保留真实尺寸。

采用分页持久化索引：root → page → tile，改动只替换受影响的索引路径，未改页面与瓦片共享。第一版允许有界根页复制，若测量证明根表成为瓶颈再升级持久化树；不可每次写一个像素就 `new Map(allTiles)`。单个存储快照保留根引用，文档快照仍需捕获资源引用和元数据，不承诺整文档 O(1)。

RasterMutation 为有界同步事务：首次修改某瓦片时复制到私有 draft，后续同事务写入直接复用，commit 发布不可变版本，abort 丢弃草稿；无变化不发布新版本。一次笔画可以包含多个 raster mutation，仍按原 Store stroke transaction 合并为一次撤销。不得跨 await 暴露可写 draft；快照只捕获已发布的安全版本。发布点由 Store 统一负责内容 revision、dirty、invalidation 和历史，不允许组件直接更新。

读取继续复用 `readSurfacePackedLocal`、`readSurfacePackedRegion`、`readSurfaceRgbaRegion`、`visitSurfaceRasterRows`，兼容旧稠密/稀疏表示并逐步迁移。渲染按可见区域/行访问，缓存键基于存储版本、调色板及区域，不序列化像素。完整展开为明确的兼容操作，记录原因并受预算约束；不把返回整张可写 pixels 的 getter 当成新编辑 API。

## 4. 文档、动画、历史与文件边界

- 普通复制图层/帧共享不可变 storage，编辑各自分叉；链接 Cel 使用逻辑可变内容句柄指向当前不可变 storage，编辑更新共享句柄；快照固定旧 storage，不能靠数组引用相等推断链接关系。
- 原子捕获文档元数据、图层及 Cel/蒙版版本、调色板、瓦片集、参考图和其他二进制资源、录像引用等。元数据必须独立于实时可变对象；未迁移资源须经明确的安全拷贝/冻结协议。录像本地数据的引用存续须覆盖整个快照任务。画布变换等跨事件事务在安全点捕获，不能混入半完成操作。
- 第一阶段保留 HistoryStack 和已有像素增量/区域历史，回放走统一 mutation。后期可混用前后 storage 版本引用，大范围修改优先评估；共享瓦片按实际独占/可达字节计算历史预算。不得用工程编解码做撤销快照，视图操作不进入文档历史。
- 保持 `.moonsprite` schema 不变，通过 Worker 读取适配输出原有资源格式。解码可逐步直接构建 COW，避免稀疏展开后再切块；普通保存的增量 baseline 不得与恢复文件混用。恢复文件增量写入为独立后续方案，初期保持完整档案和原子写入。

## 5. Worker 同步与自动恢复保存

COW 只解决快照和写入隔离，不会让普通 ArrayBuffer 跨线程自动零复制。直接转移原始缓冲区会使画布失效；structured clone 也可能同步复制。推荐 Worker 持有不可变瓦片缓存，UI 只复制缺失版本的小批量数据并转移副本。

协议：`snapshot.begin`（快照 ID、worker epoch、版本、清单），`snapshot.tiles`（分批资源及 ID），`snapshot.ack`（确认接收/缺失 ID），`snapshot.commit`（资源完整才编码），`snapshot.abort/release` 与缓存 reset/evict。每次 Worker 重启生成新 epoch，忽略旧消息；UI 已同步索引以 ACK 为准，淘汰须同步通知或 commit 时校验补传。正在编码/上传的资源不可淘汰。首轮允许上传全部数据，后续只上传缺失、不重复的瓦片，元数据和索引也按预算分批处理。

初始上传预算：每任务约 2 ms 或 1 MiB（先到者），实际按设备测量自适应，限制未 ACK 批次数；真正让出事件循环（可用 scheduler.yield 或任务级回退，不使用 Promise.resolve 微任务循环）。单个操作可能超预算，须记录最大批耗时。前台交互优先，可避开活跃画笔、拖动、变换，建议恢复截止时间初始 10 秒，达到期限仍需在安全点以有界批次推进，不能因连续绘画无限延后，也不能强行捕获半完成事务。

保存流程：队列实际执行时捕获已发布版本 → 获取快照引用 → 注册 Worker 清单 → 分批复制/上传缺失瓦片并让出 UI → Worker 校验完整性、编码和压缩 → 原有二进制 IPC 与 Rust 后台原子写入 → 成功后记录捕获版本 → finally 释放快照。后续编辑保持 dirty 且参与下一轮；失败不推进 saved revision。删除/关闭和写入维持原串行排序，取消后迟到结果不得复活恢复文件。每文档最多一个执行中与一个合并待执行请求，不为排队任务提前冻结像素。

无 Worker 的环境不声称后台编码；应明确报告降级，并评估禁用自动后台编码/有界替代策略的产品影响，不静默转为整工程 UI 同步压缩。Worker 故障清理缓存索引，失败可在后续恢复周期从新快照同步。

## 6. 内存生命周期与理论收益

分别计量：实时瓦片、历史独占瓦片、保存快照独占瓦片、Worker 缓存、上传副本、编码工作区及渲染/稠密展开缓存。采用 GC + 显式快照生命周期（finally 释放），不依赖 GC 及时回收作为限流策略。Worker 按字节预算和活跃引用淘汰，关闭文档释放其缓存引用；缓存预算不足时允许低命中与重新上传，不无限增长。过大快照触发明确背压或失败，保留上一份恢复文件。

理论示例：2048² RGBA × 20 个独立稠密图层为 320 MiB。当前完整传输可能复制 320 MiB；整图层 COW 首次写共享图层复制 16 MiB；64² 分块 COW 修改一个共享瓦片只需 16 KiB，修改 10 个瓦片为 160 KiB。Worker 缓存已全部命中时纯元数据变更无需上传像素。首次保存仍需上传缺失数据，现有稀疏/共享去重会降低当前基线；上述是模型而非实测，不包含索引、元数据及编码开销。

## 7. 专项插桩方案（先于改造落地）

### 7.1 工具选型与集成

优先复用现有 `core/runtime-diagnostics.ts`、`runtime-diagnostic-stages.ts`、平台诊断写入器及 lag 模式，不建立第二套常驻日志系统。现有 `beginRuntimeDiagnosticOperation` 记录异步生命周期，`measureRuntimeDiagnostic` / `measureRuntimeStages` 记录同步耗时；已有 `project.encode.worker` 的 post-message 耗时将细分为构建、复制、发送。现有 watchdog 默认 500ms 心跳、750ms stall、120ms long-task 门槛，无法单凭这些门槛验证 8–16ms 掉帧，需要专项采样配置。

| 工具 | 用途 | 接入选择 |
|---|---|---|
| User Timing / performance.now / PerformanceObserver | 精确同步阶段、批次时间、长任务（支持时） | 默认专项插桩，无新依赖；及时 clearMarks/clearMeasures |
| rAF 帧间隔 + 现有输入等待统计 | 画笔跟手性、掉帧和 WebKit 回退 | 前台诊断窗口启用，后台/隐藏不计为卡顿 |
| Perfetto UI / Chrome Trace Event JSON | 将 UI、Worker、Rust 时序放在独立轨道分析 | 优先实现本地诊断导出适配器，不需要内嵌运行库或上传 |
| `tracing` + `tracing-subscriber`（Rust，可选 `tracing-chrome`） | 原生 IPC、排队、磁盘写入和本地 trace | 若现有 Rust 诊断不足，经依赖/开销审查后可引入；复用现有 subscriber，不能重复全局安装 |
| Chrome/Edge DevTools、Safari Web Inspector、macOS Instruments（Time Profiler/Allocations） | CPU 栈、GC、WebView 原生内存与合成器归因 | 离线现场对照；不能将 Chromium 专属 API 当成 WKWebView 通用能力 |
| Vitest bench（已有测试体系；必要时评估 Tinybench） | 瓦片复制、区域读写、索引和消息构造微基准 | 定向基准；真实 UI 卡顿仍须桌面测量 |

不默认引入 OpenTelemetry/Sentry 或远端服务：本任务需要本地高频性能时序而不是网络调用遥测。新增依赖应锁定版本、审查许可证、Tauri 平台兼容性与关闭状态成本。本方案不立即安装库。

### 7.2 事件模型与跨线程关联

每次保存分配 `saveId`，与现有 operationId 关联；快照建立后增加 `snapshotId`、捕获 revision、workerEpoch。统一事件字段：`schemaVersion, runId, sessionId, saveId, snapshotId, parentSpanId, spanId, domain, phase, timingKind, startUs, durationUs, outcome`；资源统计追加 `bytes, tileCount, uniqueBuffers, batchId, cacheHitBytes, queueDepth` 等必要字段。文档使用会话内匿名编号，不记录名称、路径、像素、调色板内容、文本或录像数据。

`domain` 区分 renderer / worker / native；`timingKind` 区分 sync（实际同步墙钟）、wait（异步等待）、counter（计数）与 resource（进程/内存采样）。不得把整个 Promise 耗时算为 UI 阻塞，避免相互嵌套 span 重复求和。各线程使用自身单调时钟，Worker 采 `performance.timeOrigin + performance.now()` 或握手校准；Rust `Instant` 相对进程锚点并通过 IPC 往返校准时钟偏移及误差，禁止直接相减不同进程的单调时间。有误差的区间明确标注，不作精确因果推断。Trace 导出使用不同 pid/tid 轨道及 flow ID。

### 7.3 Phase 0：现有保存链路插桩点

| 事件/阶段 | 位置 | 关键字段与类型 |
|---|---|---|
| `recovery.trigger` / `recovery.select` | `useAppDocumentIO` / `workspace-commands-recovery` | 计划与实际触发差、dirty 数、跳过数、交互状态；筛选 sync |
| `recovery.recording.flush` / `recovery.queue` | `workspace-recording` / `RecoveryService` | 待编码帧、合并数、队列长度、等待 wait；失败单独记录 |
| `recovery.recording.persist` | `timelapse-library-service` | 帧数、持久化字节、同步遍历与 IPC wait 分开 |
| `project.snapshot.revisions` | `project-format-save.ts` | 资源数量、版本收集 sync |
| `project.snapshot.prepare` | `project-save-transfer.ts:projectDocumentForWorkerTransfer` | 图层/Cel/蒙版数量、包装对象 sync、稀疏转稠密次数 |
| `project.snapshot.copy` | `projectDocumentTransferables` | 实际 `slice` 字节、唯一 buffer 数、共享去重字节、总耗时和最大单次复制 sync；其他 structured clone 资源单独估计，不混入已知复制量 |
| `project.worker.post` / `project.worker.queue` | `project-save-worker-client` | postMessage 调用 sync、首次创建耗时、发送至 Worker 收到的 wait |
| `project.worker.rehydrate` / `project.worker.resources` / `project.worker.zip` | `project-encode.worker` / `project-format-save` | Worker 内同步阶段耗时、资源字节、输出字节；结果附带有限摘要 |
| `recovery.ipc.dispatch` / `recovery.ipc.wait` | `platform/tauri-api.ts:writeRecovery` | 二进制字节、invoke 返回 Promise 前 sync、ACK wait |
| `recovery.native.request` / `recovery.native.queue` / `recovery.native.archive` / `recovery.native.metadata` | `src-tauri/src/platform_recovery.rs` | 请求解析/复制、blocking pool 排队、原子写入及元数据各自耗时、成功/失败 |
| `recovery.finish` | `RecoveryService` | 完整耗时、实际确认版本、失败阶段、跳过/取消原因 |

所有耗时通过 finally 或 finish 对称结束，失败/超时也记录；不得因诊断异常改变保存结果。Rust 关联 ID 可通过内部可选 IPC header 透传并限制格式/长度；不进入恢复文件。既有二进制 IPC 不改为 JSON 数组。

### 7.4 COW 新增插桩点

| 事件 | 计量 |
|---|---|
| `raster.snapshot.capture/release` | 元数据耗时、引用瓦片数、实际复制字节、未迁移资源复制、快照寿命/释放原因 |
| `raster.cow.copy` | 每 mutation 独占/共享瓦片、首次复制字节、索引页复制字节、重复写命中 |
| `raster.cow.commit/abort` | touched/changed/empty 瓦片、耗时、版本变化、无效写次数 |
| `raster.materialize` | 原因、调用域、展开字节、是否命中缓存、耗时（扩展现有事件） |
| `raster.worker.upload` | 每批字节、复制与 post 分段 sync、预算超额、让出次数/等待、ACK 延迟 |
| `raster.worker.cache` | 缺失/命中/淘汰字节、活跃引用、workerEpoch、重建次数 |
| `raster.memory` | 实时/快照/历史可达字节按 buffer 去重；Worker、暂存及展开缓存独立统计 |

同步测量可使用如下示意（具体签名沿用仓库实现）：

```ts
const result = measureRuntimeDiagnostic('project.snapshot.copy', () => {
  // 现有同步复制逻辑；仅在诊断开启时累计字节和数量。
  return copyTransferBuffers()
}, () => ({ saveId, copiedBytes, uniqueBuffers }))
```

同步 span 使用现有环形缓冲区归因长任务；另用 operation span 关联完整保存。不能在每个像素调用 performance.now、生成字符串、提交日志或 IPC；仅在 mutation、批次、保存阶段聚合。大复制的最大单次耗时可在专项模式采样，不必默认逐 buffer 计时。

### 7.5 输入、帧与内存观测

- 复用输入事件时间至 handler 入口及实际 handler 耗时，结合可用的 Event Timing/Long Animation Frame API；记录浏览器呈现证据时明确时间定义，rAF 不是实际屏幕呈现时间。按刷新率报告帧间隔 P50/P95/P99/max 和超过 1/2 帧预算的次数；Long Tasks API 通常只见 ≥50ms 任务，不能替代短任务级同步 span。
- 专项模式将现有 watchdog 门槛按需求调低，并使用受限的 rAF/任务延迟采样发现小于 long-task 阈值的停顿。仅前台活跃窗口计入帧统计，注明隐藏/节流及刷新率；不增加常驻空 RAF。
- 原生后台进程采样独立于 UI，收集 Host/Renderer 可用的 RSS/working set、CPU、峰值；JS 堆及 ArrayBuffer 外部内存若平台无法采集，标为 unavailable，不能用 RSS 当作 JS 堆。COW 逻辑字节计数与 OS 内存分别报告。GC 仅用平台实际暴露证据，不能将单纯帧延迟推断为 GC。
- span 与长任务重叠仅是归因线索；使用关闭自动保存、启用旧实现及启用新实现的对照实验验证因果，避免把其他 WebView 合成异常误归因于恢复保存。

### 7.6 开销、开关、隐私与产物

沿用现有 diagnostics off/采集/lag 模式，新增可选的 raster-save 专项采集配置，而非默认常开。关闭时不计时、不分配事件、不遍历资源、不启用定时器。启用时固定大小环形缓冲区（初始例如 8192 events/4 MiB，先到为准），高频数据每秒聚合直方图并记录溢出计数，保留异常与失败。关闭/卸载清理观察器、计时器和缓冲，日志后台批量写入，严禁每事件 IPC。不得保存画布数据或发送到外部服务。

本地产物：现有诊断目录中的 `raster-save-summary.json`（配置、环境、分位数、复制与传输字节、错误、采样缺失）、可选 `raster-save-trace.json`（Chrome Trace Event，Perfetto 可读）及已有诊断日志。保留版本、系统/WebView、PID、显示刷新率、工程匿名摘要、场景、runId 和诊断配置；按原有诊断保留/导出策略管理，不提交现场产物。对比诊断 off/on 同场景，目标热路径 CPU/耗时增量低于 5%，超限先减少采样，不以开启日志作为修复方式。

## 8. 实施阶段与交付门槛

| 阶段 | 实施内容 | 门槛 |
|---|---|---|
| 0：插桩与基线 | 完成现有链路专项插桩，审计直接/别名写入点，采集固定工程和交互数据 | 能分离 UI 复制、发送、Worker、IPC、磁盘等待；明确实测瓶颈及开销 |
| 1：统一读写 | 仍使用现有 TypedArray，通过统一 mutation/API 迁移画笔、填充、变换、动画蒙版、历史、颜色重映射、Tilemap/Tileset、Lua/扩展等写入 | 生产写路径不逃逸；真实架构 guard 防新增绕行；现有行为不变 |
| 2：独立 Tile COW | 瓦片、索引、读写事务、快照、生命周期及稠密/稀疏适配 | 像素零复制快照、每事务每共享瓦片至多复制一次、旧快照不变、abort 正确 |
| 3：接入文档与动画 | 内容句柄、蒙版、渲染缓存、坐标和历史兼容；迁移大型其他资源 | 链接/独立 Cel、撤销、渲染结果匹配；无全量展开回归 |
| 4：快照及分片上传 | 捕获文档版本，分片调度、Worker 完整性校验、恢复队列接入 | 首次保存无整份像素同步复制，持续编辑时恢复内容一致；失败释放 |
| 5：Worker 增量缓存 | ACK、缺失瓦片、epoch、淘汰和重建 | 传输与变化瓦片相关，缓存生命周期有界，Worker 崩溃可恢复 |
| 6：可选扩展 | 版本引用历史、导出、恢复档案增量写入、直接 COW 解码 | 独立性能及格式验收，不阻塞前五阶段交付 |

Phase 0 可先独立交付，即使后续 COW 暂缓也能定位卡顿。阶段性回退应保留旧后端直到新后端通过验证；不可在未完成写路径迁移的文档上启用不可变快照。回退走安全适配或重开工程，不让两套存储同时成为写入权威。

当前 Phase 0 进度：已接入现有诊断系统。读取一次恢复保存时，使用以下口径：

- `recovery.cycle` 的 `selected` 和 `recording-flush-complete` 标记筛选结果与等待录像完成的边界。`recovery.autosave` 的 `queue` 为该请求首次入队至执行的等待；`recovery.queue` 另记合并和取消。等待不计入 UI 同步耗时。
- 以 `recovery.autosave` 的 `operationId` 查找 `saveId` 相同的 `project.encode.worker` 和 `recovery.write` 操作。编码操作下区分快照包装、实际复制字节、Worker 获取、消息发送、栅格重建、资源编码和 ZIP 压缩；IPC 分发的同步时间另计。
- 成功响应中的 `recovery.native.write` 使用同一 `saveId`，`requestMs` 包含原生头解析、数据复制和路径准备；`queueMs` 为 blocking pool 入队至开始执行；`archiveMs` 包含目录创建及工程写入；`metadataMs` 包含记录生成及元数据写入。Rust 仅在收到计时标记时读单调时钟，摘要随原 IPC 返回；失败只走原错误通道，无成功摘要。这些是阶段时长，不能直接换算为 UI 时间轴上的绝对位置。

D3 模块边界、项目类型检查、3 个文件共 25 项定向测试和 macOS `cargo check` 已通过。下一步是短帧采样和真实桌面基线；跨时钟时间线、独立 trace 导出及写入审计仍待完成。测试结果不代表已测得或修复绘画卡顿。

短帧采样已接入画布 pointerdown/move/up 路由入口。它分别记录 rAF 间隔、事件创建至路由入口的等待、该次同步路由耗时（包括被过滤的事件）。仅在显式采集、窗口可见且有焦点时运行；重新获得焦点后的第一帧只建时间锚点。每项上限 8192 个区间，溢出计数不进入分位数。关闭诊断丢弃本轮。两份定向测试共 18 项通过，尚无实机 A/B 数据。

**实机采集入口（Tauri + Vite 开发构建）：** 在专用测试工程中固定设备刷新率，关闭自然恢复定时器，诊断选内存模式；先画一笔并抬笔，确保存在已提交的脏修订。每轮在 Web Inspector 控制台运行以下代码，把 `save` 依次设为 `false` / `true`，`hz` 改为实际固定刷新率。回到画布画同一段连续笔画；从画布按下时开始记录 3 秒，第 500 ms 执行对照动作。每轮前都要再产生脏修订；首次与暖 Worker 分组，交错顺序各重复至少 5 次。

```js
{
  const save = false, hz = 60
  const { startRasterSaveCapture } = await import('/src/core/raster-save-capture.ts')
  const { useWorkspace } = await import('/src/store/workspace.ts')
  const { runtimeDiagnosticSnapshot } = await import('/src/core/runtime-diagnostics.ts')
  document.querySelector('canvas.stage-canvas').addEventListener('pointerdown', () => {
    const before = runtimeDiagnosticSnapshot().at(-1)?.sequence ?? 0
    const capture = startRasterSaveCapture(hz, 3000)
    const operation = new Promise((resolve, reject) => setTimeout(() => {
      Promise.resolve(save ? useWorkspace.getState().autosaveDirty() : undefined).then(resolve, reject)
    }, 500))
    window.rasterRun = Promise.all([capture.finished, operation]).then(([data]) => ({
      save, data, events: runtimeDiagnosticSnapshot().filter(e => data && e.sequence > before && /^(recovery\.|project\.encode\.worker)/.test(e.name))
    }))
  }, { capture: true, once: true })
}
```

抬笔并等采集结束后读取 `await window.rasterRun`。`data.intervals` 是交替排列的 `[rendererStartMs, durationMs, …]`，可与 `copy` 的 `startTimeMs` 求区间交集；异步队列及 Worker 阶段时长不能当作 UI 阻塞区间。仅纳入无溢出、有帧和输入样本、未失焦（`segments === 1`）的轮次；B 组还须见到成功保存及 `copy` 阶段，A 组须没有保存。诊断环最多 200 条；缺事件的样本不作归因，改用现有完整诊断日志并在两组保持同一配置。保存原始样本至本地测试目录，不提交工程或现场日志。

**离线导出：** 将 `JSON.stringify(await window.rasterRun)` 的内容保存为本地 `run.json`，在仓库根目录运行 `node scripts/raster-save-report.mjs run.json 新目录 --native`。每轮一个新目录，不覆写已有结果。`raster-save-summary.json` 包含采样分位数、复制字节与重叠帧间隔；`raster-save-trace.json` 使用 Chrome Trace Event 格式，可在本地 Perfetto 中读取。桌面 B 组缺少同一保存 ID 的原生摘要时命令返回非零，仍保留报告供排查；浏览器样本不加 `--native`。新采集的 Worker 阶段按 `worker.timeOrigin - renderer.timeOrigin` 平移，对照消息发出/响应到达边界做合理性检查；旧样本没有时钟证据，只报告时长。Rust 仍只报告时长。轨道编号为展示用编号，不是系统线程 ID。

**已有证据：** Chromium 前台、1024² 单层 RGBA、首次/暖保存 A/B 各 5 轮（共 20 轮），10 次保存每次复制 4 MiB，复制耗时 0.5–1.2 ms，与复制重叠的帧为 15.7–17.2 ms。最大 482.4 ms 帧出现在无保存对照，原因未定位。20 个已有样本均已成功离线导出。该小工程结果不能替代 Tauri 多图层基线；桌面采样仍需记录构建、设备、输入及显示配置并检查原生摘要。

**Tauri 原生保存基线（2026-12-06，`d36064df`）：** Apple M4、macOS 27.3、WKWebView、Rust debug，按 60 Hz 计算预算。隔离 HOME 与应用标识，专用前台测试页调用生产 `RecoveryService.autosave`、编码 Worker、Tauri IPC 和 Rust 恢复写入。固定 1024²×20 个独立 RGBA 稠密图层×1 帧，每层含可压缩的测试像素，关闭录像。该场景隔离保存成本，未运行编辑器笔画或测量输入。A 不保存，B 在 1 秒采集窗口约 200 ms 时保存。页面重载重建冷 Worker；暖样本前有一次成功保存，使用不同修订绕过去重。A/B 交错，各组各 5 轮；存档读回解码检验尺寸、层数和每层哨兵像素在采集后进行。

| 指标 | 首次：A / B | 暖：A / B |
|---|---|---|
| 各轮最长 rAF 间隔的中位数 | 18 / 23 ms | 18 / 28 ms |
| 各轮帧间隔 P95 的中位数 | 17 / 17 ms | 17 / 17 ms |
| B 的 UI 同步复制时间（中位数；范围） | 13 ms；10–20 ms | 15 ms；7–21 ms |

10 次 B 均复制 80 MiB，即使 Worker 已预热也是全量复制。复制与 18–32 ms 的帧间隔重叠；两组均未记录超过双帧预算的间隔。Rust 工程写入阶段为 4.5–9.3 ms，10 次均成功读回。每轮前台连续段数为 1；一个 A 样本仅 37 个帧间隔，其余为 59–60，因此表中分位数仅描述已采到的间隔。报告器在这些 frame-only 样本上应提示缺失 wait/handler，不能作为绘画测试通过。预试中失焦的批次未计入；相邻轮次用事件序号分界，避免 WebView 时钟舍入将预热事件计入对照组。

**实施判断：** 单次同步复制已能耗尽一个 60 Hz 帧预算，优先审计画笔、动画 Cel、蒙版和历史回放对共享像素的写入及别名，再实施安全的分片上传。尚需真实连续笔画验证输入退化幅度；不可仅把现有可变缓冲区延迟到后续帧复制，否则恢复文件可能混合多个修订的内容。

**Tauri 同条件复测（2026-12-06，`53e5cee8`，`VITE_MOONSPRITE_TILED_RASTER=1`）：** 复用上述 M4/WKWebView、debug Rust、隔离 HOME、前台 A/B 顺序及采集窗口。1024²×20 RGBA 图层的像素与基线相同：各层首像素红通道 `30+i`、末像素黑色，两者不透明，其他像素为透明黑。初始化用 `withPackedRasterPointEdit`，否则取裸 `pixels` 会回退。每层恰有两个非空瓦片。暖保存只改变提交修订，不修改像素。20 轮均为单段前台采样，每轮 60 个帧间隔。

| 指标（每组 5 轮） | 首次：旧 → 新 | 暖：旧 → 新 |
|---|---|---|
| 每次 UI 复制的栅格字节 | 80 MiB → 640 KiB（40 瓦片） | 80 MiB → 0（全部命中） |
| UI 复制耗时中位数 | 13 ms → 0 ms 读数¹ | 15 ms → 无瓦片复制 |
| 保存组各轮最长帧的中位数 | 23 → 18 ms | 28 → 18 ms |
| 无保存对照各轮最长帧的中位数 | 18 → 18 ms | 18 → 18 ms |
| 保存组各轮帧间隔 P95 的中位数 | 17 → 18 ms | 17 → 18 ms |

¹ 新首次的 5 个批次各复制 655,360 字节，起止时间读数在同一时钟刻度，不能据此推断耗时为零。旧首次实际重合帧为 19–24 ms；新首次没有可解析的正时长重合区间，复制开始时间戳所在帧依次为 17、17、16、18、16 ms。旧暖的重合帧为 18–32 ms；新暖无复制，因此无对应重合帧。10 次新保存另有同步文档捕获读数各 1 ms；表中复制时间不含捕获、清单、消息、编码或磁盘。10 份恢复档分别经 Rust 写入、IPC 读回，解码后检查尺寸、层数及每层全部 1,048,576 个像素，全部一致。最长帧中位数下降，但整体帧 P95 未改善；这组稀疏内容不能代表满瓦片工程。

本机原始证据（相对于 `$E=/private/var/folders/41/l7pd858j1z73nkpmh_w6rpk80000gn/T/opencode`）：基线 `native-raster-evidence-7nCmh4`，本次 `native-cow-replay-G2Jf2I/native-raster-evidence-ffvLX9`。两者均保留 20 个 `run-*-*.json`、逐轮 Perfetto 导出及 `frame-only-summary.json`。可用 `node scripts/raster-save-report.mjs "$E/native-cow-replay-G2Jf2I/native-raster-evidence-ffvLX9/run-1-0.json" NEW_OUTPUT_DIR --native` 单独复算；本次所有轮次仅报告 `incomplete-wait`、`incomplete-handler`。测试页无真实笔画输入，这两项须在具备输入采样条件时单独测量。

**满瓦片连续保存（2026-12-06，`fe4f8852`）：** 在上述 Tauri 环境启用瓦片后端，同一窗口、文档和 Worker 连续保存 10 个修订。20 个 1024² RGBA 独立图层分别填满不透明纯色，共 5,120 个 16 KiB 瓦片（80 MiB 未压缩；归档内容易压缩）。每轮在一个图层改一个像素，检查只产生一个新瓦片 ID。每份文件经 Rust 写入后从 IPC 读回、独立解码，比对全部 20,971,520 个像素（含之前轮次的修改），10/10 通过。帧采集覆盖写入前 200 ms 到完成后约 110 ms，读回在采集结束后进行。无真实笔画输入。

| 轮次 | 实传瓦片 / 批次 | UI 复制累计 ms | 帧 P95 / 最长 ms | 保存阶段内存采样峰值 MiB | 读回校验阶段峰值 MiB |
|---:|---:|---:|---:|---:|---:|
| 1 | 5120 / 80 | 10 | 18 / 26 | 587.7 | 733.2 |
| 2 | 1024 / 16 | 3 | 17 / 21 | 768.0 | 694.3 |
| 3 | 1025 / 17 | 5 | 18 / 18 | 558.5 | 512.9 |
| 4 | 1024 / 16 | 3 | 18 / 18 | 606.9 | 700.2 |
| 5 | 1024 / 16 | 3 | 17 / 18 | 699.9 | 490.9 |
| 6 | 1025 / 17 | 2 | 18 / 18 | 484.6 | 470.6 |
| 7 | 1024 / 16 | 5 | 17 / 20 | 465.1 | 459.4 |
| 8 | 1025 / 17 | 7 | 18 / 18 | 459.4 | 459.3 |
| 9 | 1025 / 17 | 4 | 18 / 18 | 459.6 | 459.4 |
| 10 | 1025 / 17 | 6 | 17 / 18 | 459.3 | 459.3 |

从 `copy` 批次的 `copiedBytes/uniqueBuffers` 汇总并检查序号连续。64 MiB LRU 只能跨任务保留 4096 个瓦片，暖轮实际上传 **16 MiB 或 16 MiB + 16 KiB**，远多于变更本身。各轮最大单批复制读数均为 1 ms；正时长复制与 13–17 ms 帧间隔重合，更长的帧不能直接归因于复制。首次保存端到端 1423 ms，暖轮 768–1022 ms。

内存用 macOS `proc_pid_rusage` 的 `ri_phys_footprint`，逐时间点合计宿主及由宿主负责的 WebContent、GPU、Networking 三个服务。全程 740 次采样，间隔中位 31.4 ms、最大 36.0 ms；报告的是采样峰值，包含运行时、历史读回分配等，并非单次保存的净分配。首轮保存前 264.7 MiB；第二轮保存前已达 761.0 MiB，保存时最高 768.0 MiB；末三轮保存峰值约 459 MiB，结束等待后的最后一个采样为 269.5 MiB。这 10 轮不能证明长期无泄漏。

证据相对前述 `$E`：`dense-raster-Ka2a1f/{run.mjs,page.mjs,memory.py}`；`dense-raster-Ka2a1f/evidence-aySKTK/` 含 `run-0.json` 至 `run-9.json`、逐轮 trace、`memory.jsonl` 与 `summary.json`。使用 `node scripts/raster-save-report.mjs "$E/dense-raster-Ka2a1f/evidence-aySKTK/run-0.json" NEW_OUTPUT_DIR --native` 可单轮复算；全部报告仅缺 `wait`、`handler`。

**满瓦片工程的关闭/重开生命周期（2026-12-06，`2aa6c47c`）：内存稳定性尚未通过。** 两次独立启动隔离 Tauri 编辑器，每次保持同一宿主和 WebView，重复 6 个周期。每周期 `openPath` 打开同一个 1024² × 20 层 RGBA 工程，等待 CanvasStage 挂载，检查 5,120 个瓦片都已发布；每次在第一层改一个不同位置的像素、提交编辑并调用工作区 `autosaveDirty`，连续 12 次。每次检查实际 Worker `tiles` 字节及成功返回的 `writeRecovery`；每个周期首轮 5,120 块，暖轮 1,024 或 1,025 块。工作区关闭时选择丢弃测试编辑，等待 `waitForDocumentCloseTasks(PATH)` 并确认会话移除，释放探针对文档的局部引用，再计空闲时间。下轮从原档重开。每组 72 次写入、6 份周期末恢复档全图正确（每档 20,971,520 个像素）。

第一组 A 在每周期关闭前解码读回档，预试曾出现一次有写入但无 `tiles` 消息（该轮没有计入），正式 A 组带可写视图访问栈诊断。第二组 B 不带该诊断，每周期只读回并保存压缩字节，所有像素解码校验都推迟到末次关闭满 60 秒且完成采样标记之后。下表合计是**同一采样时刻**的宿主加受其负责的 WebContent、GPU 和 Networking；空闲取关闭完成后第 6–8 秒的样本中位数，单位 MiB。保存峰值仅取 `autosaveDirty` 的调用窗口，周期峰值还含打开、读回、关闭等阶段。

| 周期 | A 周期峰值 | A 空闲 | B 保存峰值 | B 周期峰值 | B 空闲 | B 空闲 WebContent |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 627.9 | 306.3 | 504.4 | 697.0 | 398.5 | 340.7 |
| 2 | 373.6 | 308.5 | 641.1 | 641.1 | 463.0 | 406.3 |
| 3 | 445.2 | 338.5 | 666.0 | 716.4 | 380.4 | 323.7 |
| 4 | 738.6 | 516.4 | 772.9 | 772.9 | 561.8 | 458.4 |
| 5 | 848.1 | 658.8 | 700.0 | 818.1 | 432.3 | 377.4 |
| 6 | 918.0 | 610.7 | 981.8 | 981.8 | 613.1 | 554.1 |

两组制作完测试文件、首次打开前的空闲基线分别为 179.0 / 171.6 MiB。B 组宿主从未超过 29.9 MiB；WebContent、GPU、Networking 各自的采样峰值为 920.7、71.9、12.3 MiB（不同时间，不能相加取峰值）。B 第六次关闭后继续等待，58–60 秒窗口仍为 **609.9 MiB**，分项 29.7 / 552.4 / 16.7 / 11.1 MiB。空闲占用不是逐周期单调增长，但两组末次均明显高于首周期；延后归档解码未消除这个现象。进程 footprint 不能区分仍可达的文档、Worker 缓存和分配器留存。下一步应把同样的打开/关闭与**不执行恢复保存**的对照相比较，再检查关闭后文档及其瓦片/Worker 缓存的可达性，不将本结果当作泄漏定论。

复验：使用前述 rasterbench debug binary，`D="$E/dense-life-control-0Fe5np"; VITE_MOONSPRITE_TILED_RASTER=1 node "$D/run.mjs"`，随后 `python3 "$D/report.py" "$D/<新 evidence 目录>"`。A 的探针及证据在 `$E/dense-life-v954Hi/evidence-NyBlHW`（探针脚本在上一级）；B 在 `$D/evidence-2vVB1h`。`cycle-*.json` 是各轮时标、修订及上传数；`memory.jsonl` 是原始 `ri_phys_footprint`；`summary.json` 给出逐进程峰值和空闲中位数，B 另有 `late-idle.json`、`verified.json`。A/B 采得 6,832 / 8,585 个样本，间隔中位均 32.0 ms，最大 39.8 / 38.0 ms。两组均不涉及真实输入延迟。

**零恢复写入对照及诊断回退修复（2026-12-06）：** 在独立 HOME 复用 B 组的同一工程文件（SHA-256 `ac751ac304f7369ecfcc3f82af44747dd5a7c4d7c788038b9d058b06e71d129c`）。启动编辑器前关闭恢复偏好，取消显式保存；原生 `writeRecovery` 的桥接包装仍转发并累计调用/成功次数，另计 Worker 上传和最终磁盘恢复列表。按 B 组每周期打开后的实测时标执行 12 个相同点编辑并关闭。首个完整无保存对照中 72 次编辑、0 次恢复写入；60 秒占用 477.4 MiB，但每次关闭前 20 层均已退回稠密存储。另一次短探针记录首次回退栈：`renderCanvasFrame → recordRuntimeDiagnostic → currentContext → runtimeRasterResidentBytes → pixels`。诊断自身改变了被测对象。

修复后，内存诊断按发布版本去重枚举、按瓦片 ID 去重计字节，不复制像素；别名和分叉后仍共享的瓦片只计一次。用修复版各运行一次零保存和正常保存。零保存组每笔的提交时标与旧 B 组计划偏差最多 7 ms，关闭请求最多 5 ms；`verified.json` 原始计数为 `{"done":true,"attempts":0,"writes":0,"wire":0,"records":0}`。保存组按实际保存用时推进，72 次写入成功，6 份周期末档案延至所有空闲采样后解码，每档 20,971,520 个像素全部匹配。两组每次关闭前 20 层均保持 COW。

| 关闭后空闲窗口 | 无保存：宿主 / WebContent / GPU / Networking | 无保存合计 | 保存：宿主 / WebContent / GPU / Networking | 保存合计 |
|---|---|---:|---|---:|
| 首次打开前 | 29.6 / 148.6 / 17.1 / 11.7 | 207.0 | 29.4 / 126.3 / 17.5 / 11.5 | 184.6 |
| 周期 1，6–8 秒 | 29.8 / 210.0 / 20.8 / 9.9 | 270.5 | 30.0 / 202.2 / 25.0 / 9.6 | 267.0 |
| 周期 2 | 29.9 / 355.1 / 22.0 / 9.9 | 416.9 | 30.3 / 240.0 / 22.1 / 10.4 | 302.8 |
| 周期 3 | 30.1 / 336.6 / 22.6 / 10.4 | 399.7 | 30.3 / 279.0 / 21.9 / 10.4 | 341.7 |
| 周期 4 | 30.1 / 233.6 / 22.7 / 10.3 | 296.7 | 30.4 / 418.4 / 24.6 / 10.4 | 483.8 |
| 周期 5 | 28.9 / 225.9 / 21.6 / 10.3 | 286.8 | 30.4 / 373.2 / 24.4 / 10.4 | 438.4 |
| 周期 6 | 28.9 / 231.8 / 20.6 / 10.3 | 291.7 | 29.6 / 434.4 / 24.1 / 10.5 | 498.4 |
| 周期 6，58–60 秒 | 27.6 / 232.2 / 20.5 / 10.3 | 290.6 | 29.6 / 459.4 / 23.6 / 10.4 | 523.0 |

单位为 MiB，同步采样合计再取中位数。无保存也比自身基线高 83.6 MiB；保存组高 338.4 MiB。末次空闲两组相差 232.4 MiB，其中 WebContent 相差 227.2 MiB。后 3 个周期保存组占用较高，前 3 个周期则没有这个规律。此结果表明留存不只来自恢复保存，且执行恢复保存的这次运行出现额外留存；差值不能解释为某个缓存的大小或证明泄漏。下一步在 Worker 内记录任务结束/文档关闭时的 LRU 字节及在途任务，并对照关闭后的对象可达性。

复算：`D="$E/dense-life-nosave-Nr1KOc"; python3 "$D/report.py" "$D/evidence-1v7Rp8"`；保存组用 `$E/dense-life-fixed-save-ZwibOd/evidence-khhcvV` 及其上一级的 `report.py`。复跑各用 `VITE_MOONSPRITE_TILED_RASTER=1 node "$D/run.mjs"` 和前述隔离 binary。无保存组 7,984 个样本，间隔中位 32.3 ms；保存组 7,922 个样本，中位 29.0 ms。修复前无保存数据 `$D/evidence-jzrqkd`，诊断回退栈 `$D/escape/trial.log`。`VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/runtime-raster{.ts,.test.ts}`：模块边界、Web 类型检查及 9 项测试通过。测试包括无副作用的瓦片去重与边缘瓦片计量。

**关闭后的 Worker 和文档引用（2026-12-06，`2edc420d`）：** 沿用上面的满瓦片工程、6 次打开/关闭和 72 次恢复写入。隔离 Vite 探针用一次性 `MessageChannel` 在编码 Worker 内直接读取 LRU 大小、任务数及任务固定的瓦片引用数，同时采 UI 客户端的待完成请求数。每次写入完成、关闭任务完成、关闭后 8 秒及末次 60 秒检查：缓存均为 **4,096 个瓦片 / 67,108,864 字节**，Worker 任务、固定引用、UI 待完成编码请求均为 **0**。没有随周期累加的 Worker 任务或 LRU 字节。缓存字节仅指可复用瓦片的负载，不含编码器工作内存或分配器开销。

UI 端只保留会话、文档、各层及关闭前最终版本、每次捕获的恢复快照的 `WeakRef`，计数时不保留解引用结果。每个周期关闭后 8 秒均能解引用 1 个会话、1 个文档、20 个图层和 20 个最终版本；6 次检查能解引用的恢复快照分别为 1、0、0、1、0、1 个。末次关闭 60 秒时，会话和文档各剩 1/6，图层和最终版本各剩 20/120，恢复快照 **0/72**。未强制 GC；能解引用不等于已证明存在强引用，已清除的弱引用也不表示底层分配已归还操作系统。

在这个时点，探针确认编码请求和任务均为空，才在测试环境终止编码 Worker。再等 60 秒，客户端已无 Worker，UI 侧上述弱引用计数不变。前后各取最后 2 秒的物理占用中位数（MiB）：

| 检查点 | 宿主 | WebContent | GPU | Networking | 同步合计 |
|---|---:|---:|---:|---:|---:|
| 关闭后 60 秒，Worker 空闲 | 33.3 | 621.9 | 24.8 | 11.4 | 691.4 |
| 终止 Worker 后再等 60 秒 | 33.3 | 444.6 | 21.3 | 11.4 | 510.6 |

WebContent 下降 177.3 MiB，大于已计数的 64 MiB LRU；两个窗口之间还多经过 60 秒，没有同等待时长的未终止对照，不能把差额全部归给 Worker。生产生命周期策略未变。下一步是针对仍可解引用的一组 UI 对象查找强引用链，同时以同样的总空闲时间复核 Worker 退出的效果。内存稳定性尚未验收。

证据与复验：`D="$E/dense-life-owners-RGmEQP"; VITE_MOONSPRITE_TILED_RASTER=1 node "$D/run.mjs"`（隔离 debug binary）；`python3 "$D/report.py" "$D/evidence-yC3VGW"`。`observe.mjs` 仅供探针注入；`cycle-*.json` 有每轮任务/缓存与周期末弱引用记录，`late-idle.json`、`retired.json`、`memory.jsonl` 保留两个空闲窗口的依据。12,030 次进程采样；终止后的采样结束才独立解码归档，`verified.json` 的 6 份档案均通过 20,971,520 像素核对。

**等时空闲对照（2026-12-06）：** 复用终止组的文件（SHA-256 `ac751ac304f7369ecfcc3f82af44747dd5a7c4d7c788038b9d058b06e71d129c`）、观察器、隔离 Tauri 编辑器和 6 个周期 × 12 次恢复保存。新组在第 60 秒只查询空闲编码 Worker，保持它运行至 120 秒。两组都在末次 `waitForDocumentCloseTasks` 完成的时间戳上对齐，从原始进程样本重算 `[58,60)` 和 `[118,120)` 秒的中位数；不使用略晚于窗口的消息到达时间作为锚点。单位 MiB，合计先在同一时点求和再取中位数。

| Worker 策略 | 关闭后窗口 | 宿主 | WebContent | GPU | Networking | 合计 | 样本数 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 保持运行 | 58–60 秒 | 30.9 | 543.5 | 25.8 | 10.6 | 610.8 | 69 |
| 保持运行 | 118–120 秒 | 30.9 | 547.1 | 25.5 | 10.7 | 614.1 | 70 |
| 60 秒后终止 | 58–60 秒 | 33.3 | 621.9 | 24.9 | 11.4 | 691.5 | 70 |
| 60 秒后终止 | 118–120 秒 | 33.3 | 444.6 | 21.3 | 11.4 | 510.6 | 70 |

两组 60 秒起点不同，比较各自的变化：WebContent 保持组 **+3.6 MiB**、终止组 **−177.3 MiB**。保持组两个检查点均为 4,096 块、64 MiB，Worker 任务/固定引用/UI 待完成编码均为 0。两组在两个检查点能解引用的对象数完全相同：文档 1/6、会话 1/6、图层及最终版本各 20/120、恢复快照 0/72。每组仅一次独立启动；相同等待时间没有在保持组重现下降，支持 Worker 退出与这一轮的内存回落有关。不能据此把降幅都算作瓦片缓存，也未定位 UI 文档的强引用链或证明长期稳定性。下一步针对这组 UI 对象采集宿主堆的引用路径。

证据：`D="$E/dense-life-keep-GlFQny"`，复跑 `VITE_MOONSPRITE_TILED_RASTER=1 node "$D/run.mjs"`（隔离 binary）。`python3 "$D/compare.py" "$D/evidence-ypxJJ1" "$E/dense-life-owners-RGmEQP/evidence-yC3VGW"` 同时核对工程哈希、两窗口内进程样本、Worker 状态及两组归档验证结果。新组全程 9,692 次采样；120 秒采样后才解码 6 份周期末恢复档，每份 20,971,520 像素全部匹配。

**关闭后 WebContent 堆快照（2026-12-06）：已找到 GC 根到最后一个关闭会话和文档的强引用路径。** 保持 Worker 的 6 周期 / 72 次写入流程中，为每次关闭的会话和文档各增加一个唯一的、不可枚举的标记属性，属性值是无回指的空对象；探针仍只用 WeakRef 追踪会话和文档。第 6 次关闭后空闲 120 秒、记录完弱引用并退出当前 JS 任务，才由隔离宿主打开该编辑器 WKWebView 的本地 Web Inspector，调用页面目标的 `Heap.snapshot`。原始 Inspector v3 快照 12,583,771 字节，208,619 个节点、553,540 条边。`paths.py` 按标记**属性的源节点**识别目标，从根 0 广度优先搜索，跳过 Weak 类和 FinalizationRegistry 的出边。阳性对照成功还原 `<root> → Window → benchPositiveRoot`；图中仅有第六周期的两个关闭标记。

该快照最短路径（省略中间几个无名词法环境）：`<root> → Function → … → onOpenShortcuts → 词法环境.returnFloatingDocumentToTabs → Function 的词法环境.workspace → sessions → [0] → document`。`workspace` 是节点 22087，`sessions` 数组 22092，第六次关闭的会话 22117，文档 24733。关闭任务已完成，当前 store 的 sessions 中已无该会话；链上持有的是 **UI 回调所捕获的旧 workspace 状态**。代码定位 `src/renderer/src/App.tsx` 的 `onOpenShortcuts` 与 `src/renderer/src/components/app/useAppDocumentPanes.ts` 的 `returnFloatingDocumentToTabs`。堆图证明至少这一条路径，不证明它是唯一持有者，也不能把整个 WebContent 的物理占用归于它。

采集前后均为会话/文档各 1/6、图层/最终版本各 20/120、快照 0/72；之后 6 份磁盘恢复档各 20,971,520 像素仍全部通过。复算：`D="$E/dense-heap-WuirVT"; P="$D/evidence-fee4P5"; python3 "$D/paths.py" "$P/webcontent.heap.json"`；快照 SHA-256 `5b1638abb1bdfc62c290d1177608b7f56f1269f06a57e9ef91cd0a2542966c9b`，节点/边明细在 `$P/paths.json`。桌面复验需先用 `/usr/bin/clang -fobjc-arc -fblocks -c "$D/inspector.m" -o "$D/inspector.o"` 编译隔离宿主探针，以前述 rasterbench `TAURI_CONFIG` 运行 `cargo rustc --locked --manifest-path src-tauri/Cargo.toml --bin moonsprite -- -C "link-arg=$D/inspector.o"` 后运行 `VITE_MOONSPRITE_TILED_RASTER=1 node "$D/run.mjs"`；结束后恢复普通 debug binary。下一步缩小回调捕获范围，再用相同标记及堆图检查是否还有其他强引用链。

**关闭文档强引用修复与堆图复验（2026-12-06）：** `returnFloatingDocumentToTabs` 执行时本来就读取当前 store；真正被闭包带走的是同一 Hook 词法环境中供布局 effect 使用的旧 `workspace`。面板协调现在只订阅活动 ID 和有序文档 ID 列表。快捷键设置入口由对话框 Hook 提供稳定回调，首页诊断错误在回调执行时取当前 store。浮窗返回、重排及分栏仍按当前会话执行。

沿用上次的隔离宿主、同一满瓦片工程、关闭标记和 `paths.py`：6 次打开/关闭、72 次实际恢复写入，编码 Worker 保持运行。末次关闭 **120.023 秒**时，采堆前已无可解引用的被测对象：会话 **0/6**、文档 **0/6**、图层及最终版本各 **0/120**、恢复快照 **0/72**；采堆后结果相同。WebContent 堆图（191,385 个节点，522,500 条边）不含任何 `benchClosedSession*` / `benchClosedDocument*` 对象标记边。阳性对照仍找到根 `0 → Window 51104 → benchPositiveRoot 101189`。相比修复前两类关闭标记各剩 1 个，本次没有从 GC 根到标记会话或文档的路径。第 118–120 秒 WebContent / 同步合计物理占用为 237.0 / 292.8 MiB；一次运行的占用不作为长期稳定性证明。随后独立读回的 6 份周期末归档每份均匹配 20,971,520 个像素。

原始证据：上文同一 `D`，`P="$D/evidence-T6DoOz"`，`kept.json` / `after-heap.json` / `paths.json` / `verified.json`；`python3 "$D/paths.py" "$P/webcontent.heap.json"`，快照 SHA-256 `440b37fdc0c10d5344159eab5aa3a510b3b547584bb98ee50966a1dc5f753430`。D3 定向复验 `VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/{App.tsx,components/app/{useAppDocumentPanes.ts,useAppDocumentPanes.test.tsx,useAppSettingsDialogs.tsx}}`：模块边界、Web 类型检查和 6 项面板交互测试通过。真实连续笔画与保存重叠时的等待/处理耗时仍待独立采样。

**24 周期满瓦片长测（2026-12-06，`0284564b`）：归档正确，关闭后物理占用仍未稳定。** 同一 1024² × 20 层原档，每次打开检查 5,120 个已发布瓦片，提交 12 个不同的点编辑并逐次等待实际恢复写入，再关闭并等待关闭任务。每周期保留最后一次写入的磁盘归档。末次空闲 120 秒后才独立解码 24 份归档：288 次成功写入，24 × 20,971,520 个像素全部匹配。每次写入完成、关闭任务完成、关闭后 8 秒和末次 60/120 秒，Worker 均有 4,096 块、64 MiB；待完成编码请求、任务及任务固定的瓦片均为 0。

以下为同一时点宿主及归属进程的物理占用（MiB）；每周期以关闭任务完成为零点，取 `[6,8)` 秒窗口中位数，再对各周期取中位数。合计先按同一时点求和。采集 29,897 个样本，间隔中位数 31.8 ms。

| 周期 / 空闲窗口 | 宿主 | WebContent | GPU | Networking | 合计 | 各周期合计范围 |
|---|---:|---:|---:|---:|---:|---:|
| 周期 1–12 | 29.2 | 276.1 | 17.3 | 10.6 | 332.6 | 295.6–480.9 |
| 周期 13–24 | 29.3 | 597.8 | 19.8 | 10.8 | 654.8 | 473.6–790.8 |
| 周期 19–24 | 29.4 | 677.3 | 19.8 | 10.8 | 737.4 | 635.7–790.8 |
| 最后关闭，58–60 秒 | 28.1 | 675.1 | 17.2 | 10.8 | 731.3 | — |
| 最后关闭，118–120 秒 | 28.1 | 678.7 | 17.2 | 10.8 | 734.8 | — |

末次 60 和 120 秒时，会话及文档各 0/24、图层及最终版本各 0/480、恢复快照 0/288 可通过弱引用访问。后半程关闭后 WebContent 中位数比前半程高 321.7 MiB，末段有上下波动，额外等待未使占用回到前半程水平。已检查对象和 Worker LRU 的结果不足以解释该增长；不能仅据物理占用断定 GC 泄漏。下一步优先以相同 24 周期节奏做零恢复写入对照，区分重复打开/编辑的影响与保存相关增量。

复算：`D="$E/dense-life-24-OECiRZ"; python3 "$D/report.py" "$D/evidence-3RhdfF"`。`cycle-*.json`、`memory.jsonl`、`late-idle.json`、`kept.json`、`verified.json` 为原始记录。用前述隔离 binary 和 `VITE_MOONSPRITE_TILED_RASTER=1 node "$D/run.mjs"` 复跑，结束后恢复普通 debug binary。首次尝试 `evidence-zLWHGX` 的第 9 个周期修订号从 1 跳到 4，首层比预定编辑多 369 个变色像素，未纳入结果；复跑在测试页阻止额外的设备输入，逐次断言修订号为 1 至 12。本长测不是设备输入延迟样本。

### 8.1 生产写入与别名审计（第一批）

以下按**最终写到哪份存储**分类。`markLayerContentChanged` 经 `detachRuntimeRaster` 展开/解绑稀疏元数据、增加内容版本，但返回的仍是原像素视图；它并不复制或撤销此前发出的 TypedArray。只修改这个函数不能实现 COW。

| 生产路径（`src/renderer/src/`） | 已核实的写入或别名 | 迁移要求与验收用例 |
|---|---|---|
| `core/tools-brush.ts` 实心印章、`core/tools-fill.ts` 游程、`core/tools-selection-transform-translation.ts` 平移 | RGBA 用带 `byteOffset` 的 `Uint32Array` 指向原 buffer；indexed 直接下标/`fill`。印章在首次变更标记**之前**取得 `packedPixels`，换存储后继续用旧视图会写错版本。 | 在写事务内申请局部 span，同行跨瓦片需拆段；不把 span 存入跨事件的笔画对象。验收 RGBA/Indexed、无变化、跨瓦片、未对齐视图与撤销。 |
| `core/animation.ts` 的 `surfaceFromLayer`、`assignRasterStorage`、`normalizeAnimationCelLinks` | 活动图层与 Cel 可以共用 TypedArray 或稀疏存储；链接 Cel 还可直接共用 surface 对象。`runtime-raster.ts` 的 `shareRasterSurface` 只复制包装。 | 由链接源发布新内容，活动投影与链接成员看到同一编辑；独立复制及已发布快照保留旧内容。切帧时不能以 buffer 相等代替链接关系。 |
| `core/document-model.ts` 的 `writeLayerColor`、`writeLayerPacked`、`writeLayerPackedRun`；`core/animation.ts` 的蒙版复制与链接解析 | 蒙版走 RGBA 存储但有专用颜色归一化。动画有 cel/group 两种蒙版槽位；深复制、链接源、保存用包装有不同所有权。 | 写入按槽位解析 owner 与规范化语义；测试链接/取消链接、非活动帧及蒙版灰度。仅查询版本时用 `rasterStorageIdentity(mask)`，不读 lazy `mask.pixels`。 |
| `core/history.ts` 的 `commitPixelEdit`、`applyRegionPatch` | undo/redo 重新定位帧与存储原点；点回放可直接写四个通道，行走 `writeLayerPackedRun`，矩形按行 `targetPixels.set`。创建 patch 时写新分配的数组则是私有写入。 | 三类回放都经同一写事务；保留相交游程的反向撤销顺序、裁剪与原点映射。不能只迁移交互工具。 |
| `core/local-history-delta.ts` 的 `hydrateLocalHistoryDelta`；`store/workspace-history.ts` 的调整快照 | 前者经持久化路径找到 view，按 `byteOffset` 写原 buffer 后统一失效；后者可重新绑定 `layer.pixels`/`cel.surface.pixels`，或在原层按行 `.set`。 | 必须同时覆盖字节补丁与整存储替换。读取旧日志时仍能解析链接源、执行重叠 patch；缓存与投影在提交时一起更新。 |
| `core/runtime-raster.ts` 的 `visitSurfaceRasterRows`；`core/project-save-transfer.ts` | 行访问回调拿到实际稠密像素或 `runtime.data`，类型并不阻止留存/写入。保存包装也持有活别名，直至 `projectDocumentTransferables` 复制底层 buffer；其他未显式复制的文档字段依赖 `postMessage` 结构化克隆。 | 审查借出视图的消费者。不可在旧包装准备与复制/发送之间插入 `await`，也不可用 `subarray()` 充当快照。 |

本批附带修正：版本收集与基线登记曾读取稀疏动画蒙版的 `pixels` getter，在 UI 端提前展开；已改为读取存储身份。Worker 仍按既有归档格式输出蒙版。新测试分别覆盖 cel/group：完整存档像素、连续保存源蒙版保持稀疏、未改动文件复用，以及编辑后的增量存档重建和读回。

下一批先把点写与同行游程收敛到同步且不返回裸视图的写入口，再接入画笔快路径。Tileset/Tilemap、调色板重映射、Lua/扩展回写和行访问回调的所有消费者仍需逐项跟踪；此表不是全仓不存在逃逸写入的证明。

### 8.2 已验证的迁移单元

**重开工程后的 Cel 蒙版（2026-12-06）：** 解码打包包括帧上的图层及组蒙版，每个槽的存储独立绑定，编辑链接时仍由既有查找逻辑解析到规范蒙版。隔离显示、点采样、缩略图、普通图层合成改用只读栅格；需要暂时忽略源层不透明度时也不通过对象展开索取可写像素。归档仍写原始 RGBA。

隔离 HOME、瓦片开关开启的 Tauri 编辑器经 `openPath` 重开 128² RGBA 工程，底图每像素为 `(18,52,86,255)`，蒙版除了一个灰度 64 的标记外全透明。进入 `selectLayerMask` 隔离编辑，生产铅笔用灰度 96 从 `(61,64)` 画到 `(67,64)`，保存；再从 `(80,65)` 画到 `(82,65)`，保存并撤销。打开、显示、选中、两笔提交、两次保存、撤销共 **8 个检查点**，蒙版、活动图层和源 Cel 均持有瓦片版本。每次写入后从恢复服务分别读回字节；撤销后独立解码两档，全图各对照 16,384 个原始蒙版像素及 16,384 个合成 RGBA 像素。期望值由坐标和底色生成：未画处保持不透明，灰度标记处 alpha=64，笔画处 alpha=96。两档和撤销后的活文档均匹配。

| 恢复保存 | Worker `tiles` 实传 ID（本次运行） | 上传量 |
|---|---|---:|
| 跨界笔画后 | 底图 2、3、4、5；蒙版 7、13、21 | 7 块 / 114,688 字节 |
| 第二笔后 | 蒙版索引 3 的 ID 由 21 变为 27；仅上传 27 | 1 块 / 16,384 字节 |

两轮各观察到一次 `tile-manifest`。复验：使用前述隔离 rasterbench binary 执行 `VITE_MOONSPRITE_TILED_RASTER=1 node "$E/mask-cow-z2yKhp/run.mjs"`；原始数据 `$E/mask-cow-z2yKhp/trial-G7qw3J/result.json`。D3：`VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/{animation-thumbnail.ts,document-model.ts,document-composite-{mask,raster,sampling}.ts,raster-storage/{decoded.ts,decoded.test.ts},document-mask-composite.test.ts,animation-thumbnail.test.ts}`，模块边界、Web 类型检查、3 文件 12 项通过。桌面证据限普通图层的 Cel 蒙版与实心笔画；组蒙版编辑、其他工具、长期内存及真实输入延迟不在本轮样本内。

**磁盘本地历史的跨瓦片字节补丁（2026-12-06）：** `hydrateLocalHistoryDelta` 按存储字节偏移回放，不对齐的首尾在瓦片事务里读改写；撤销仍逆序处理重叠补丁。旧缓冲区别名检查跳过已发布的 owner。检查点传输按逻辑 owner 输出稀疏数据，恢复历史栈时重建 COW 绑定。预试还定位到预览可见边界、投影采样和单层 RGBA 合成的可写视图读取：这些读取也已改走只读瓦片路径。

隔离 HOME 的正常 Tauri 编辑器，开启本地历史。RGBA、Indexed 各写入一个 128×64、三帧工程与一个生产 `packLocalHistory` 打包的 v4 日志；通过 `writeLocalHistory` 落盘，工作区 `openPath` 自动恢复历史栈。日志内是构造的两段相互覆盖的字节补丁：第一段从第 4 行（从 0 计）x=62 的最后一个字节开始，跨过 x=64 瓦片接缝；第二段覆盖 x=64 的低字节。Indexed 工程显式包含全部使用的可见调色板 ID。工作区执行重做 → 恢复保存 → 撤销 → 恢复保存 → 再重做。两种格式均确认活动图层、源 Cel 和链接帧的权属一致且为 COW；普通副本持有独立 owner，版本和全部像素不变。每份恢复档写入后单独读回，最后独立解码检查活动层和全部三帧（每个表面 8,192 个像素）；4/4 档案均与各自状态一致。

证据 `$E/journal-bytes-QNkJoP/trial-pyiCt6/result.json`，实测日志分别为 3,428 / 3,473 字节；复验 `VITE_MOONSPRITE_TILED_RASTER=1 node "$E/journal-bytes-QNkJoP/run.mjs"`（隔离 rasterbench debug binary）。定向检查 `VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/{document-composite-region.ts,document-model.ts,local-history-committed-delta.ts,local-history-delta.ts,local-history-delta.test.ts,local-history-fill.test.ts,preview-projected-renderer.ts,raster-packed-edit.ts,raster-storage/tiled.ts,runtime-raster.ts} src/renderer/src/store/{local-history-service.ts,local-history-service.test.ts,local-history-multiframe.test.ts}`：模块边界、Web 类型检查及 4 文件 47 项通过。这里验证的是持久化日志回放和恢复文件正确性；蒙版写入、长时间内存和真实输入的验收仍单列。

**矩形历史补丁及游程回放（2026-12-06）：** 紧凑点集压缩成矩形补丁时只读目标区域，不索取可写 `pixels`。内存历史按原顺序回放游程、裁剪过的补丁行及独立点；在 COW owner 上一次回放只提交一次事务，行复制跨瓦片拆分，只为实际变化的瓦片创建草稿。RGBA/Indexed 定向测试显式断言点集已压缩成一个矩形补丁；跨右/下边缘瓦片的撤销及重做均保留矩形内未编辑像素、区域外像素以及此前持有的不可变版本。另覆盖变更存储原点后的游程重叠和区域裁剪。

同一 Tauri 编辑器重开 128² RGBA 工程，用 17×17 方笔画出 23×17（391 像素、跨四瓦片）及 19×17（323 像素、位于单瓦片）的两个实心区域。每笔后恢复保存；再执行两次撤销、两次重做。10 个检查点图层及 Cel 均为 COW。首次实际上传 4 块 / 65,536 字节，暖轮仅传变化的 1 块 / 16,384 字节。两份独立读回的归档及每次回放后的图层、Cel 均与按坐标构造的全图期望一致。原始记录 `$E/region-history-DIpw07/trial-IMYXtt/result.json`；复验用隔离 debug binary 运行 `VITE_MOONSPRITE_TILED_RASTER=1 node "$E/region-history-DIpw07/run.mjs"`。生产笔画入口按文档坐标驱动，无输入延迟数据。

`VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/{history.ts,raster-packed-edit.ts,history-raster-replay.test.ts,raster-packed-edit.test.ts,raster-storage/{tiled.ts,tiled.test.ts,production-brush.test.ts}}`：D3 模块边界、web 类型检查、4 文件 12 项通过。此批为内存历史；持久化字节补丁和蒙版的写入仍需独立验收。

**重开工程后的 COW 复验（2026-12-06）：** `VITE_MOONSPRITE_TILED_RASTER=1` 下，普通图层的活动投影与当前规范 Cel、链接帧与源 Cel、同 `linkedContentId` 的对应帧共享可写入新版本的 owner。未链接的副本可以复用初始不可变瓦片，但独立发布更改。大工程由解码 Worker 先保留首帧合成快照，再用私有瓦片替换文档的普通栅格负载，通过 transfer list 发回；UI 只安装版本和别名。小工程及 Worker 传输失败后的本地解码使用同一绑定规则。单纯点编辑的历史回放也走瓦片写事务，避免撤销时索取可写 `pixels`。

在下述稠密基线使用的正常 Tauri 编辑器、隔离 HOME 和 128×128 RGBA 工程中：`openPath → 渲染 → 跨界笔画 → 恢复保存 → 单瓦片笔画 → 恢复保存 → 撤销`，**7 个检查点活动图层和 Cel 均为 COW**。在生产 Worker 的 `postMessage` 处记录 `tiles`，两次保存各有一次清单；批次负载与复制插桩读数一致：

| 恢复档 | 实传 ID（仅本次运行） | 上传字节 | 读回核对 |
|---|---|---:|---|
| 第一笔后 | 2、17、9 | 49,152 | 图层与 Cel 全图等于第一笔后的期望值 |
| 第二笔后 | 23（唯一变化的瓦片） | 16,384 | 图层与 Cel 全图等于第二笔后的期望值 |

恢复服务覆盖同一记录，故每次写入后分别从磁盘读回并保留归档字节。撤销第二笔后，编辑器全图回到第一笔；此时再独立解码两份保留的归档，分别核对图层和 Cel 各 16,384 个像素，全部一致。探针 `VITE_MOONSPRITE_TILED_RASTER=1 node "$E/reopen-cow-hQqgy1/run.mjs"` 使用隔离的 rasterbench debug binary；原始记录 `"$E/reopen-cow-hQqgy1/trial-mVQ6JO/result.json"`。程序驱动生产笔画，不计作真实输入等待或处理耗时。

复验：`VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/{document-files.ts,history.ts,runtime-raster.ts,raster-storage/{decoded.ts,decoded.test.ts,surface.ts,tiled.ts,production-brush.test.ts},project-save-worker-transfer.test.ts} src/renderer/src/workers/{document-decode.worker.ts,document-decode.worker.test.ts} src/renderer/src/store/workspace-open-project.test.ts`。模块边界和 web 类型检查、5 文件 31 项通过。覆盖 RGBA/Indexed 的链接帧、跨层链接和独立副本对照、普通保存 baseline 复用、开关关闭、Worker 缓冲区实际移交及首帧合成。该桌面验收限普通图层与实心画笔；蒙版、特殊图层及混合区域历史仍需分别验证。

**原生编辑器重开工程 → 绘画 → 恢复保存 → 撤销（2026-12-06）：** 隔离 HOME 的 Tauri/WKWebView 加载正常 `index.html`、`main.tsx` 和实际 CanvasStage，启用瓦片开关。128² RGBA 工程经 `writeBinaryAtomic` 写盘、工作区 `openPath` 打开；画布挂载后用生产 `processRasterStrokeMove` 输入文档坐标样本，`commitPixelEdit` 提交一条跨 x=64 的七像素铅笔线，`autosaveDirty` 保存，随后执行工作区 `undo`。绘画通过笔画处理入口驱动，不含 OS 输入路由或延迟测量。检查活动图层与源 Cel 两份全图：打开与源文件一致；绘画后和磁盘恢复档与独立构造的七像素修改一致；撤销恢复原始全图，再次读盘仍为撤销前的绘画版本。

| 检查点 | 活动图层 / 源 Cel |
|---|---|
| `openPath` 返回、画布渲染后 | 旧惰性 `runtimeRaster` / 同左 |
| 笔画提交后、恢复写入后、撤销后 | 稠密 / 稠密 |

诊断：1 条历史、0 次 `tile-manifest`、1 次复制 65,536 字节。此路径并非先获得 COW 再丢失版本，而是工程解码没有建立可发布的 COW owner，首次编辑后沿用稠密路径；新建瓦片工程的性能结果不能套用。首次运行还发现正常页面的 `connect-src` 缺少 WKWebView 本地 `ipc://localhost`，二进制写入报 `Binary file data is required.`。为编辑器补齐精确的本地 IPC 地址后完成上述读写。探针与原始结果：前述 `$E/reopen-editor-trial/{run.mjs,page.mjs,trial-EzRp5Z/result.json}`；拦截证据 `trial-qABFRo/result.json`。下一步优先迁移解码后的 Cel/活动投影，并在相同编辑器路径上检查画笔提交、撤销和渲染前后是否仍持有瓦片版本。

**恢复快照的 Worker 增量传输：** 生产客户端对已捕获的文档发送 `begin`（元数据、逻辑 owner 的槽位与瓦片版本清单），Worker 按本实例的缓存回复 `missing`。UI 让出执行权后复制缺失瓦片，以 transfer list 发送独立副本；每批上限 1 MiB，处理一个瓦片后检查 2 ms 预算，匹配序号的 ACK 到达才开始下一批。Worker 用 64 MiB LRU 跨请求复用数据；执行中的请求保留固定引用，即使发生淘汰，完整请求仍可提交。`commit` 才重建编码用的栅格并写出完整归档。普通保存沿用原协议。混合快照中的非瓦片资产仍随 `begin` 克隆。

**消息与文件证据：** `project-save-worker-transfer.test.ts` 使用 MessageChannel 的实际 transfer list、生产客户端和 Worker 处理器，验证 `begin → missing → (tiles → ack)* → commit → result`。RGBA、Indexed 各在 4097×64 图层连续保存两份快照。首次各传 65 个瓦片、1,048,832 字节（必须多批）；仅修改最右侧一个像素，第二次缺失和上传的 ID 均恰好为更改后的瓦片 ID，1 批、256 字节（1×64 边缘瓦片）。两次 `begin` 中图层和活动 Cel 均为零像素字节。两份文件各自独立读回，图层与 Cel 全图逐像素一致。此处计数仅为瓦片负载，不含清单和文件大小。`project-tile-cache.test.ts` 另验证淘汰后在途快照仍可提交、缓存重置后重新报缺、缺失数据不能提交。报告汇总每批复制耗时/字节，同一帧只计一次；2 ms 是调度预算，桌面帧及输入延迟仍待同条件复测。

复验：`VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/{project-tile-transfer.ts,project-save-worker-client.ts,project-format-manifest-types.ts,recovery-document-snapshot.ts,project-save-worker-transfer.test.ts} src/renderer/src/workers/{project-encode.worker.ts,project-tile-cache.ts,project-tile-cache.test.ts} src/renderer/src/store/recovery-service.test.ts scripts/raster-save-report.mjs`：模块边界、完整类型检查、3 文件 31 项通过；`node --test scripts/raster-save-report.test.mjs`：4 项通过。

**恢复队列的文档级捕获（试验开关）：** `RecoveryService.saveTarget` 在录像持久化完成后、下一次让出执行权之前，同步读取当前会话修订、文档元数据、存储原点和瓦片版本。`captureRecoveryDocument` 为每个逻辑内容创建独立的快照 owner；链接成员共用该 owner，继续编辑和编码时展开快照都不会改写另一侧的内容。捕获时不会读瓦片的裸像素；仍可变的蒙版、旧栅格和其他资源在去除瓦片访问器的元数据图上结构化克隆。只在队列执行中创建快照；无瓦片版本或关闭开关时沿用原保存路径。诊断阶段 `snapshot-captured` 记录同步耗时和捕获的修订。

**归档读回证据：** `recovery-service.test.ts` 在捕获后暂停编码，使用生产画笔修改链接帧，切到普通副本帧再次绘画并改名、改调色板。两种格式各读回两份 `.moonsprite`，对三帧及活动投影进行 132×69 全图逐像素对照；第一份与捕获时一致，第二份记录后续编辑，相同修订不再写第三份。`project-save-worker-transfer.test.ts` 另经消息传输和生产 Worker 处理器验证混合文档中捕获的稠密蒙版、图层原点和实时瓦片不受编码影响。D3：`VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/{recovery-document-snapshot.ts,task-yield.ts,timelapse-task-yield.ts,project-save-worker-transfer.test.ts} src/renderer/src/store/{recovery-service.ts,workspace-commands-recovery.ts,recovery-service.test.ts,memory-lifecycle.test.tsx}`，模块边界、Web 类型检查、3 文件 45 项通过。此阶段编码传输仍可展开快照并复制整块缓冲区，尚无上传或桌面性能收益结论。

- Phase 1：`core/raster-packed-edit.ts` 对旧后端提供局部索引读、规范化后的点写和同行填充；首次写入时才标记变更并重新绑定存储，回调返回或抛错后不可再使用写入口。首批接入实心画笔与 `floodFillSolidRuns`。
- 填充与平移：`tools-fill.ts` 在必要的图层扩展后开启写作用域。通用填充的 Map/紧凑点记录器、实心游程、选区清除/填色及颜色替换均经该入口写入。选区平移的预览、还原、提交和不透明剪贴板助手也不再保留可写像素视图。`fill-translation-replay.test.ts` 在 136×70 的 RGBA 和 Indexed 图层上跨越 x=64、128 与 y=64，逐像素核对连通填充、断开的同色像素、重叠移动的预览/还原、提交及 undo/redo。移动的期望值从独立的移动前副本构造。D3 命令 `pnpm check:dev -- --risk=high src/renderer/src/core/{history.ts,fill-pixel-recorder.ts,tools-fill.ts,tools-selection-transform-translation.ts,tools-selection-transform-opaque-clipboard.ts,fill-translation-replay.test.ts,fill-history-regression.test.ts,fill-compact-history.test.ts,selection-transform-commit.test.ts,tools.test.ts}`：模块边界与 Web 类型检查通过，5 文件 166 项通过。此处验证的是生产工具经旧后端写入口跨边界的像素语义，非生产 Tile COW 性能数据。
- `history.ts` 的 `commitPixelEdit` 现在在每次 undo/redo 时解析目标帧，在一个同步写作用域内依次调用 `fillRow`、`copyRow`、`write`；取消未提交的编辑也通过该入口回放。按当前存储原点求交集，包括起点已被裁掉、尾部仍可见的游程；undo 逆序应用重叠游程。矩形补丁按原生格式批量复制，不做颜色再量化。`history-raster-replay.test.ts` 验证偏移后重叠游程、点与矩形混合回放和两种颜色格式。D3 类型检查及 6 文件 29 项定向测试通过。持久化日志的 `hydrateLocalHistoryDelta` 是另一条待迁移路径。
- Phase 2：`core/raster-storage/tiled.ts` 按 64² 瓦片、每页 256 个索引槽组织不可变版本。页和瓦片无公共可变视图；修改在同步回调内进行，异常丢弃草稿，相同最终值复用旧版本，局部编辑只替换相关页及瓦片。上传接口返回副本，保留旧版本即可取其原始像素。
- 生产试接入（默认关闭）：以 `VITE_MOONSPRITE_TILED_RASTER=1` 启动时，`createLayer` 创建的普通空白图层可直接以瓦片为权威存储。活动投影和链接 Cel 持有同一个可发布版本的 owner；普通图层/帧复制获得独立 owner，初始共享不可变版本。`paintBrush` 实心印章经点写事务发布，`publishedRaster(surface)` 可在写前保留该栅格版本。获取裸 `pixels` 会让该 owner 的所有成员一次性转用同一稠密视图，已有快照与普通副本不受影响。取消启动开关恢复原默认路径。读取已保存工程、蒙版、其他工具与渲染消费者尚未全面迁移；现有传输仍可能触发稠密回退。
- `raster-storage/production-brush.test.ts` 经 `createDocument`、`duplicateAnimationFrame`、`linkAnimationFrameCels` 和 `duplicateLayer`，在链接帧用真实画笔跨 x/y=64 绘制；与旧后端的 132×69 全图比较，验证同步前源 Cel 和链接成员已更新、图层副本/帧副本/保留版本不变，以及裸视图回退后继续绘画。两种格式分别覆盖。D3 实测命令：`VITE_MOONSPRITE_TILED_RASTER=1 pnpm check:dev -- --risk=high src/renderer/src/core/{raster-storage/{surface.ts,tiled.ts,production-brush.test.ts,tiled.test.ts},document-model.ts,runtime-raster.ts,raster-packed-edit.ts,tools-brush.ts,animation-cel-content-cache.ts,raster-packed-edit.test.ts,project-save-worker-transfer.test.ts}`。边界与 Web 类型检查通过，4 文件 23 项通过。这一验收对象是栅格版本，完整文档恢复快照与桌面性能仍待验证。
- 持久化历史：`hydrateLocalHistoryDelta` 将图层、Cel 与动画蒙版的连续字节补丁按目标归入同步写作用域。偏移以视图起点为准，可以跨像素或只改部分通道；撤销按逆序执行，在目标切换、几何修改或存储替换前完成前一批写入。旧日志可经已省略 surface 的链接 Cel 找到源 Cel。整存储替换在同一组别名间共用一个克隆。其他类型资源的通用字节补丁仍按旧路径回放。
- 调整预览：`workspace-history.ts` 用 `copyRow` 恢复裁剪后的局部行；几何不匹配时恢复完整副本并重绑当前图层与 Cel。两种格式的测试逐像素核对裁剪边缘、旧快照与新存储的隔离，以及活动投影的存储身份。验证中发现，结构化克隆产生的视图不能只靠 `instanceof` 判断：曾导致 Indexed 视图被当作四分之一长度的 RGBA 字数组；已修复。D3 命令 `pnpm check:dev -- --risk=high src/renderer/src/core/{local-history-delta.ts,raster-packed-edit.ts,local-history-delta.test.ts,local-history-fill.test.ts,local-history-archive.test.ts,raster-packed-edit.test.ts} src/renderer/src/store/{workspace-history.ts,local-history-multiframe.test.ts,workspace-gradient-map.test.ts}`：模块边界、Web 类型检查、6 文件 34 项通过。
- 定向证据：稀疏仅读保持未展开；未对齐子视图的 RGBA 写入保留前后哨兵；边缘 65² 工程跨两瓦片的写入仅分配 `(64+1)*4` 草稿字节；固定种子 25 批 × 18 次写入与稠密参考逐像素一致。连同实心画笔、对称、填充和历史相关回归共 6 文件 163 项通过。后续生产接入仍须实测热路径开销和恢复一致性。

建议模块：`core/raster-storage/`（types、tile、directory、storage、mutation、read-region、adapters）、`core/document-snapshot/`（capture、lifecycle）、`core/project-worker-sync/`（protocol、upload-scheduler、cache-index）。保留 `runtime-raster.ts` 读取兼容层及既有 Worker client；Core 不依赖 React、Store 或 platform，Store 协调文档事务，平台层负责 IPC。诊断采用现有 core/platform 分层，测试和基准放邻近模块，不新建重复体系。

## 9. 测试与性能验收

正确性：独立/共享瓦片修改、多个快照、删除图层/切换帧期间上传、链接 Cel 与普通复制、索引色/透明非零值、蒙版、边界/负偏移、调色板重映射、事务取消、撤销重做、工程 round-trip、恢复失败/删除竞态、Worker 超时/重启/缓存淘汰、未迁移资源及录像引用生命周期。增加固定种子随机编辑差分测试，对比旧稠密实现逐步像素和元数据；测试直接写入逃逸防护。插桩测试覆盖 off 无数据、异常结束、时钟校准、采样边界及缓存统计去重。

专项性能矩阵：64²×10×1、256²×20×10、512²×50×1、1024²×20×10、2048²×20×1、4096²×10×1（尺寸×图层×帧，按实际内存预算选择，不强制同时驻留全部稠密帧）。每类覆盖稀疏/密集、RGBA/Indexed、首次保存、重复不改、纯元数据、单瓦片、多瓦片、全图填充、连续画笔、选区变换及动画播放；长期连续保存、关闭/重开与 Worker 故障用于生命周期验收。真实桌面测试需明确授权，不作为普通开发默认全量门禁。

实验协议：固定构建、设备、工程、操作序列、录制/历史/备份配置与显示刷新率；预热后分别测试关闭恢复、旧恢复、新恢复，首次与暖缓存分组；至少 5 次独立重复，长时观察至少 10 个恢复周期，报告样本数及 P50/P95/P99/max、异常、峰值和恢复是否可用。输入性能与背景保存耗时分开，保存耗时不能替代交互指标。专项测试可提供明确 debug 触发入口，避免为等待默认 5 分钟盲目轮询；真实周期另行验证。

初始目标（Phase 0 后锁定参考设备，非当前实测）：

| 指标 | 目标 |
|---|---|
| 已迁移栅格快照复制量 | 0 字节；元数据/未迁移资源单独统计 |
| 上传同步批次 | 目标 2ms，P95 <4ms，报告 max 与超预算次数 |
| 保存引入长同步任务 | 参考设备尽量无 >16ms，120Hz 另按 8.33ms 帧预算评价 |
| 单个共享瓦片写入 | 每 mutation 至多复制一次 |
| 暖缓存单瓦片修改 | 只上传 Worker 缺失瓦片及必要元数据 |
| 交互性能 | 无保存时画笔热路径 P95 相比旧实现退化不超过 5%；保存期间输入延迟和掉帧相比旧恢复显著下降且提供实测数据 |
| 内存 | 快照、队列、Worker 缓存满足配置预算；连续保存无单调不可回收增长，关闭后逻辑引用释放 |
| 数据安全 | 任意成功恢复文件对应确定已发布版本；失败保留可用恢复文件，不清除 dirty |

每段 D3 改动运行 `pnpm check:dev -- --risk=high <本阶段源文件...> <真实定向测试...>`；显式列出实际变更的高风险文件。性能审计按项目规则明确文件范围，不默认全仓库运行。阶段验收记录原始证据和未解决问题；未完成基线不能宣称已修复 UI 卡顿。
