# 同伴派发（Companion dispatch）

给 DeepSeek Harness 增加一个子 agent 后端：agent 像派发给普通子 agent 一样把任务派发出去，任务进入一个本地操作台（网页），答复由操作台提交，并成为该子 agent 的最终结果。整个过程中，DSH 的子 agent 运行时只知道"一个外部后端发布了一个运行、稍后给出结果"——没有字段、事件或日志记录答复的来源。

## DSH 眼里的它

插件插入三行 Host 配置：

| 行 | 作用 |
|---|---|
| `companion-dispatch` | 在 `ctx.subagents` 注册名为 `companion` 的 provider（**仅在 `ctx.webServer` 存在时注册**） |
| `companion-dispatch-tool` | 再用一份 `@deepseek-ai/dsh-tool-subagent`，把它接成模型可见的 `consult` 工具 |
| `companion-dispatch-thread` | 再用一份 `@deepseek-ai/dsh-tool-subagent`，把 `spawn` + 合成路由接成 `consult_thread` |

因为 provider 以 Web 载体为前置条件，没有 Web 服务的 headless profile 里不会出现 `consult`；`consult_thread` 的工具行仍会挂出，但它的第一次模型调用会**立即**以「没有应答面」失败，不会把子 agent 挂住一小时。

于是模型侧看到的是标准的委派链路：

1. 工具 `consult`（描述由 `dsh-tool-subagent` 生成，与 `subagent` 同一套措辞）被调用；
2. 结果 `started subagent <名字>`；父会话的 `subagent/catalog` 里多一条 `mode: 'external'` 记录。按 DSH 自己的规则，`list_agents` 只列可续聊成员，外部后端（本插件与 ACP/Codex 一样）不出现在那里；
3. 操作台作答后，运行以 `completed` 结束，父 agent 收到常规完成通知，正文就是提交的答复原文。

链路上没有针对来源的特殊分支：provider 只是把 `{ id, result, dispose }` 交给运行时，`result` 稍后兑现。

## 两种委派：一次性与多轮

| | `consult`（一次性） | `consult_thread`（多轮） |
|---|---|---|
| 后端 | 外置 provider `companion` | `spawn` 本地子会话，模型路由是合成适配器 `companion-thread` |
| 续聊 | 不能，`send_message` 会被拒 | 能，`send_message` 开启下一轮 |
| `list_agents` | 不出现（外置子 agent 的规则） | **出现**，是真正的 continuable 子 agent |
| 完成通知 | 一次 | **每轮一条** |
| 页面形态 | 单张问答卡 | 对话卡：多轮气泡 + 当轮答复框 |
| 附件 | 支持 | 支持（借用子会话的 cwd，落盘到同一套 outbox） |

多轮的实现方式：`consult_thread` 用 `spawn` 创建真实子会话，`agentOptions` 把它的模型指向插件注册的合成路由 `companion-thread`。于是子 agent 每一轮的"模型调用"变成"把问题投到页面、等人作答、再把答案当作模型输出回给它的 loop"。`/state` 里的 `route` 字段会显示 `live` / `pending` / 失败原因。

**双方都能终止：**

- **操作台终止**：对话卡上点 **结束对话**（或 `POST /dismiss` 带上当轮 id）。当前轮立即失败并附一句明确的终止说明；之后再发消息也只会得到同一句说明，不会重新开始。
- **lead 终止**：`POST /dismiss` 带上**线程 id**（空闲的对话也能关）；停止 `send_message` 是另一种"不再继续"，但不会标记为结束。

### 已结束的对话怎么放

页面按「待答复 → 空闲 → 已结束」排列，已结束的收进底部一个可折叠的组：

```
▸ 已结束 (2)                                    [全部清空]
```

展开后每条只占一行：`✓ 标题 · 6 条消息 · 3 分钟前   [查看] [移除]`。**查看**时才向 `GET /thread?id=` 拉全文（快照里只带摘要，这样心跳帧不随历史增长）；**移除**只删这条记录，不动任何会话日志，且不可恢复；**全部清空**清掉所有已结束项。

保留上限 **50 条**（按结束时间丢最旧的）。折叠/展开状态存在 localStorage，刷新后保持。

## 桥能传什么

| 方向 | 载荷 | 怎么走 |
|---|---|---|
| 入向 | 文本 | 题面原文 |
| 入向 | 图片、文本文件 | 题面里写**绝对路径**即可：图片在卡片内直接渲染，`.json/.md/.csv/.txt/.log` 给一个"查看"按钮，PDF 给打开链接 |
| 出向 | 文本 | 完成通知的正文 |
| 出向 | 图片、文件 | 卡片上 **添加附件**（最多 3 个、每个 ≤4 MB、合计 ≤8 MB），落盘到 `<任务 cwd>\.companion\outbox\<委派 id>\`，答复正文里列出绝对路径；对话轮次用子会话的 cwd，路径为 `<轮次 id>` |
| 不支持 | 内联二进制 | DSH 的完成通知只带文本块，所以图片只能以路径往返——这一点是 DSH 的子 agent 契约，不是插件的选择 |

多轮对话里两个方向都支持：轮次题面里写的绝对路径会渲染在该轮气泡下；轮次的答复同样可以附带文件，落在 `<子会话 cwd>\.companion\outbox\<轮次 id>\`。

**入向只读的边界**：只读**当前待答复题面里实际引用过**的资产（`assets`），且路径必须是绝对路径、位于**引用它的那条委派**的 `cwd` 子树内；服务端先对根与目标做 `realpath`，再用词法包含判断，符号链接/junction 不能成为出口。扩展名白名单为 png/jpg/jpeg/webp/gif/svg/pdf/txt/md/csv/log/json，且 ≤8 MB；没有待答复条目时，资产路由不提供任何文件。SVG 额外带 `default-src 'none'; ...; sandbox` 的 CSP，不会执行脚本，也不会加载外部资源。

**出向是存档，不是操作**：插件只写 `.companion\outbox` 这一个目录，不执行命令、不改动其他文件。lead 拿到路径后自己读（`read_image` / `read`），所以"评估"和"操作"是分开的。页面上的「缓存」可以硬删除这些附件，见下节。

## 缓存附件

页面右上角 **缓存** 打开一个独立面板，管理本插件写入的 outbound 附件：

- **只列文件 + 下载**，不做内联预览；图片/文本/PDF 都通过下载链接取回。
- 可删除单个文件、删除整条记录、清空所有**已结束**的缓存；进行中的委派受保护，服务端返回 `409 cache-entry-active`。
- **硬删除**，不可恢复；父 agent 之前收到的附件绝对路径会失效。页面删除会二次确认，清空还需要输入「清空」。
- **自动清理默认关闭**；当前版本没有后台保留策略，只支持手动删除。
- 只管理 outbound `.companion/outbox`；入向 assets、任务源码、会话日志都不纳入。
- 索引在 `%DSH_PROFILE_DIR%\companion-dispatch\cache.json`（无 profile 时回退到 Host 工作目录）；启动时导入 `process.cwd()`、`workingDirectory.defaultDirectory` 和 `cacheImportRoots` 指定的目录，每个委派/对话轮启动时还会导入它的 `cwd`。所以旧 outbox 会在对应工作区第一次出现新任务时被收录；未索引的历史目录显示为「历史缓存（未索引）」。
- 删除前会校验索引里的 outbox 路径（必须是 `.companion/outbox/<entry id>`）并对文件做 `realpath` 包含判断；不接受客户端传任意路径。

## 安装

包名 `dsh-companion-dispatch` 1.1.0（MIT，作者 zcz712）。仓库：<https://github.com/zcz712/dsh-companion-dispatch>。两种入口任选：

1. **DSH Desktop**：**设置 → 插件 → 添加插件**，选择本目录（或仓库地址），然后在插件列表确认启用。
2. **命令行/脚本**：用 `plugin_manager` 的 `install_bundle`，`target` 指向本目录的绝对路径或仓库地址；安装结果应为 `application: applied`。
3. 插件要求 profile 带 Web 服务；headless 组合里 `consult` 不会注册（`consult_thread` 会秒失败，不会悬挂）。
4. **替换已安装版本后需要重启 DSH**，让 loader 重新解析 JS 模块；可用 `list_plugins` 确认 `companion-dispatch` 的 `fiberPhase` 是 `active`。

配置不需要改源码，见下面「配置」。

## 怎么用

1. 打开本地页面：`http://127.0.0.1:<当前 GUI 端口>/companion-dispatch/`。端口就是 GUI 的端口，启动日志里也会打印完整地址（`companion inbox page: …`）。用 `127.0.0.1` 或 `localhost` 打开都可以，收藏一次即可；不带末尾斜杠的 `/companion-dispatch` 会 308 到带斜杠的地址。
2. 正常对话。当模型决定把工作委派出去时，它会调用 `consult`（也可以直接对它说"派给 companion 去做"）。
3. 任务**实时**出现在页面上（SSE 推送，掉线自动退回 1.5s 轮询）：来源、等待时长、`cwd`、任务标题与正文。
4. 写下答复，点 **发送回答**（或 `Ctrl+Enter`）。卡片消失，父 agent 会收到完成通知并继续。

页面是自包含的：没有外部资源，跟随系统深浅色，草稿存在浏览器 localStorage（刷新不丢）。空闲时显示"现在没有待答复的委派"，随时打开即可确认它是否在等活。

### 不用页面也能答

同一套操作也暴露成 JSON 接口，可用 curl 或任何脚本：

```powershell
# 以 GUI 地址为准；本机示例是 58800
$port = 58800
$base = "http://127.0.0.1:$port/companion-dispatch"

# 有哪些委派在等答复
curl.exe "$base/state"

# 实时事件流（SSE，每帧一条完整快照）
curl.exe -N "$base/events"

# 作答（JSON）
curl.exe -X POST "$base/answer" `
  -H "content-type: application/json" `
  -d '{\"id\":\"<委派 id>\",\"text\":\"答复内容\"}'

# 不想答了：立刻以"未答复"结束（一次性任务传任务 id；对话传当轮 id 或线程 id）
curl.exe -X POST "$base/dismiss" `
  -H "content-type: application/json" `
  -d '{\"id\":\"<id>\"}'

# 取某条对话的完整记录（快照里已结束的对话只带摘要）
curl.exe "$base/thread?id=<线程 id>"

# 移除一条已结束的对话 / 清空全部已结束（不可恢复；未结束的会返回 409 thread-still-open）
curl.exe -X POST "$base/forget" `
  -H "content-type: application/json" -d '{\"id\":\"<线程 id>\"}'
curl.exe -X POST "$base/forget-all" `
  -H "content-type: application/json" -d '{}'

# 缓存：列表 / 下载单个文件
curl.exe "$base/cache"
curl.exe -OJ "$base/cache/file?id=<entry id>&file=1-note.txt"

# 缓存：硬删除单个文件或整条记录（confirm 必填）
curl.exe -X POST "$base/cache/delete" `
  -H "content-type: application/json" `
  -d '{\"id\":\"<entry id>\",\"file\":\"1-note.txt\",\"confirm\":\"delete\"}'
curl.exe -X POST "$base/cache/delete" `
  -H "content-type: application/json" `
  -d '{\"id\":\"<entry id>\",\"confirm\":\"delete\"}'

# 缓存：清空所有已结束条目（进行中的会被跳过）
curl.exe -X POST "$base/cache/clear" `
  -H "content-type: application/json" `
  -d '{\"confirm\":\"clear-all\"}'
```

端口以当前 GUI 地址为准。**所有改动型请求都是 POST**，必须声明 `application/json`，且 `Origin` 必须属于本应用：`getOrigin()` 本身，或同端口的 loopback 别名（`localhost` / `127.0.0.1` / `[::1]`）。非浏览器客户端可以不带 `Origin`。没有 GET 作答逃生口。

错误码（页面已做中文映射）：`unknown-delegation`、`empty-answer`、`answer-too-long`、`too-many-attachments`、`attachment-too-large`、`attachments-too-large`、`no-working-directory`、`settled-already`（409）、`answer-in-progress`（409）、`json-required`（415）、`foreign-origin`（403）、`thread-still-open`（409）、`confirm-required`（400）、`cache-entry-active`（409）、`cache-entry-missing`/`cache-file-missing`（404）、`cache-path-invalid`、`cache-file-too-large`（413）。

## 配置

插件不声明 Schemastery `Config`（profile 插件无法稳定解析 harness 私有包），但接受 loader 行里的原始 `config`，并在 `apply` 中校验。默认值写在 `cordis.patch.yml`；在 profile 的 `cordis.patch.yml` 里覆盖同名行即可：

```yaml
- id: companion-dispatch
  name: dsh-companion-dispatch
  config:
    answerTimeoutMs: 600000
    maxAnswerChars: 8000
    cacheImportRoots:
      - C:\Users\14931\Desktop\test\dsh\miao
```

- `answerTimeoutMs`：默认 `3600000`（1 小时），上限 24 小时；非正数/非法值回退默认。
- `maxAnswerChars`：默认 `20000`，上限 `200000`；同样回退默认。
- `cacheImportRoots`：可选，最多 20 个绝对目录；启动时把每个目录下已有的 `.companion/outbox/<uuid>` 导入缓存索引。默认空列表；插件还会导入自己的 `process.cwd()`、`workingDirectory.defaultDirectory`，并在每个委派/对话轮启动时导入它的 `cwd`。
- loader 的匹配覆盖会**替换整个 config 对象**；只写一个键时，其他键走默认值，这是预期行为。
- 路由前缀、provider 名、工具名仍是源码常量；改它们要同步改 `cordis.patch.yml`，不建议。

## 安全

仅用于单机可信环境。页面无鉴权：本机进程可读取题面、对话、白名单资产和缓存列表，并可以提交答案或删除缓存；`/state`、`/thread`、`/asset`、`/cache`、`/cache/file` 是 GET 读接口，不做 Origin 校验（DNS rebinding 页面理论上可读），写接口（answer/dismiss/forget/cache-delete/cache-clear）已要求同源 + JSON。缓存删除只接受索引中的 entry id/file，并在服务端 `realpath` 校验 `.companion/outbox/<entry id>`；不提供任意路径删除。插件不发起外部网络请求。完整边界、数据保留与建议见 [SECURITY.md](SECURITY.md)。

## 限制（都是当前实现的确切行为）

- **`consult` 一次委派只能答一次。** 它是外部后端，按 DSH 的约定不具备续聊能力，所以模型侧会看到"不能再给它发消息"。要续聊就用 `consult_thread`。
- **`consult_thread` 每轮一条通知。** 子 agent 每完成一轮就结算一次，父会话会收到一条"finished ... unless you send it more"，而不是一条持续的通知流。
- **辅助模型请求不投到页面。** 合成路由只服务子会话的普通对话轮；会话标题、压缩等带 `purpose`/`system` 的辅助请求会立即以 `COMPANION_AUXILIARY_UNSUPPORTED` 失败。这是有意为之：否则 "Generate the session title…" 会变成一张待答卡并顶掉真正的题面。子会话因此不会得到模型生成的标题。
- **不答复也会结束。** 默认每轮 60 分钟窗口（`answerTimeoutMs` 可调），到期以超时结束并说明"这是时间上限，不是投递失败"，避免把子 agent 树永久挂住。卡片上有倒计时，剩 5 分钟变黄、剩 1 分钟变红；不想答直接点 **放弃** / **结束对话**。
- **默认答复上限 20000 字符**（`maxAnswerChars` 可调，含附件路径行），请求体上限 24 MiB（附件 base64 会膨胀 4/3）；附件另算（解码后每个 ≤4 MB、合计 ≤8 MB、最多 3 个；一次性委派与对话轮次都支持）。
- **附件缓存**：页面「缓存」只列 outbound `.companion/outbox` 附件，支持下载、单文件/整条硬删除、清空已结束条目；进行中的委派受保护。自动清理默认关闭，没有后台保留策略。索引位于 `%DSH_PROFILE_DIR%\companion-dispatch\cache.json`；启动时导入 Host cwd/`workingDirectory.defaultDirectory`/`cacheImportRoots`，任务启动时导入其 cwd。
- **页面与接口都挂在 `ctx.webServer` 上。** `companion` provider（以及因此出现的 `consult` 工具）只在 Web 载体存在时注册；headless profile 里没有 `consult`，`consult_thread` 的工具行虽在，但首次模型调用会立即以「没有应答面」失败，不会等一小时。桌面版与 Web 版都带这个服务。
- **关闭插件**（或删除 bundle）会移除 `consult` 工具与 `companion` provider，并**结算所有待答条目**（一次性与对话轮次），父 agent 会立刻收到明确的终止说明。应用重启不会恢复内存中的待答条目：重启前已发出的委派不会再收到完成通知。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：`companion` provider、合成模型路由 `companion-thread`、待答复队列、缓存路由、`/companion-dispatch` 路由 |
| `lib/cache.js` | 附件缓存索引 + 列表/下载/硬删除/旧目录导入 |
| `ui.html` / `ui.js` | 本地收件箱页面：任务卡、对话卡、附件、倒计时、缓存面板 |
| `cordis.patch.yml` | 三行插入：本插件 + `consult`（外置）+ `consult_thread`（spawn + 合成路由） |
| `test/pure.test.js` / `test/cache.test.js` / `test/host.test.js` | 纯函数 + 缓存索引 + 路由/资产/作答/线程/headless 集成测试 |
| `package.json` | 插件清单；`npm test` 运行上面的测试 |
| `LICENSE` / `SECURITY.md` / `CHANGELOG.md` | MIT 许可证 / 安全模型与数据边界 / 版本记录 |
| `docs/` | 插件详情页：`DETAIL.md` / `DETAIL.zh.md` + `preview.svg` |
| `locale/*.json` | 插件页标题与说明 |
| `icon.svg` | 插件图标 |
| `.github/workflows/ci.yml` | Windows + Ubuntu、Node 22/24 的 check/test/pack 校验 |

## 验证过的行为

2026-12-06 修复后在 DSH 0.2.2-rc.5 / desktop profile（本机端口 58800）实测：

- **安装**：profile 依赖指向 `projects/companion-plugin/agent`，bundle 列表包含 `dsh-companion-dispatch`；`consult` / `consult_thread` 出现在工具 schema，`GET /state` 返回 `route: "live"`。
- **一次性 + 资产**：`consult` → `/state` 出现 `label / prompt / cwd / assets`；题面引用的 `.txt` 经 `/asset` 返回 200，题面引用但位于任务 cwd 之外的文件、以及 cwd 内未被题面引用的文件都返回 404。
- **出向附件**：带 base64 附件的答复返回 200，文件落在 `.companion\outbox\<id>\1-<原名>`；父 agent 的通知正文 = 答复文本 + `附件：` + 绝对路径。
- **多轮**：`consult_thread` 的 `/state.threads` 起初只有一条 lead 题面；作答后通知 "finished..."；`send_message` 第二轮题面只显示 "Turn B: ..."（`Agent ... sent a message:` 已剥掉），作答后第二条通知；`/dismiss` 线程 id 后 `closed: true`，`/thread?id=` 仍能取全文，`/forget` 返回 `removed: 1`。重复作答已移除的条目返回 400 `unknown-delegation`。
- **辅助请求隔离**：开启 session-title 后新建线程，`transcript` 不再出现 "Generate the session title..."；标题请求以 `COMPANION_AUXILIARY_UNSUPPORTED` 失败，不会变成待答卡。
- **卸载结算**：有待答 `consult` 时停用 bundle，父 agent 立即收到 "was stopped before it finished" + "bridge was disabled or reloaded"；重新启用后 `/state` 恢复。
- **HTTP 面**：`/` 返回 200 且带 `frame-ancestors 'none'`、`X-Frame-Options: DENY`、`referrer-policy`；`/companion-dispatch` 308 到带斜杠地址；`GET /answer` 405；非 JSON POST 415；异源 POST 403；`Origin: http://localhost:58800` 的 POST 不再 403；SSE 首帧 `retry: 2000` + 完整快照。
- **干净安装**：删除旧路径的临时 junction 后，profile 仍解析到 `projects/companion-plugin/agent`，`/state` 与 `/` 仍返回 200（插件从新路径加载）。
- **配置**：临时把 `answerTimeoutMs` 设为 `600000`，`/state` 的 `expiresAt - createdAt` 实测 `600000`；恢复默认后实测 `3600000`。`maxAnswerChars` 由单测覆盖。
- **打包**：`npm pack --dry-run` → 19 个文件、约 56.4 kB，包含 `LICENSE`、`SECURITY.md`、`CHANGELOG.md`、`lib/`、`test/` 和 `docs/`。
- **详情页资源**：`meta.detail` 指向 `docs/DETAIL.md` / `docs/DETAIL.zh.md`，图片 `docs/preview.svg` 为 640×300、无 `<text>`/脚本/外部资源；路径与打包清单已核对，浏览器渲染未验证。
- **缓存**：`test/cache.test.js` 覆盖索引持久化、单文件/整条删除、清空跳过活动条目、旧 outbox 导入、多根导入、路径穿越/越界索引拒绝；`test/host.test.js` 覆盖 `/cache` 列表、下载 `content-disposition`、`confirm-required`、活动条目 409、删除和清空。页面缓存面板的浏览器视觉已验证。
- **单元测试**：`npm test` → 30 通过、1 跳过（14 纯函数 + 7 缓存索引 + 10 路由/宿主集成；POSIX 路径分支在 Windows 上跳过）。

未验证：浏览器渲染/倒计时颜色/SSE 断线重连/`answer-in-progress` 并发竞争/应用重启后的待答条目恢复。页面交互已由用户手测，但未形成自动化记录。
