# 更新记录

## 1.1.3 · 2026-12-19

- 新增：登录窗口可以走独立代理。插件选项 `loginProxy` 或环境变量 `MUSE_WEB_LOGIN_PROXY` 只作用于新开的登录浏览器，对话仍用 `MUSE_WEB_PROXY`；`direct` 让登录窗口直连。借用指纹浏览器（`cdp`）时由那个浏览器自己的代理决定。
- 新增：`/v1/health` 报告 `loginProxy`，选项变化会让插件换引擎但保留账号；启动日志写出实际登录代理，便于确认窗口使用的是哪条出口。
- 测试：登录启动器可注入，验证登录窗口收到独立代理；health 测试确认有/无 `loginProxy` 两种引擎能被插件区分。

## 1.1.2 · 2026-12-19

- 修复：后台自动续期（每 30 分钟、keep-alive、Magpie 定时 refresh）更新 cookie 时曾把账号的 `lastUsed` 一起刷新，导致闲置账号都被当成「刚用过」，引擎启动时会给它们全部预热并唤醒虚拟机。现在只有对话、登录、主动查看额度才算使用；cookie 没变时不写盘。
- 修复：重新登录同一账号时清场不完整。`forgetSession` 现在会清掉待处理的旧 401（`dead`）、旧额度和失败标记、进行中的续期与额度读取、会话缓存和统计；每个账号带一个 cookie 代次，用旧 cookie 发出的请求即使在登录之后才返回，也会被丢弃，不会覆盖新 cookie、不会把新会话标成过期，也不会让刚登录后的第一条测试消息失败。
- 修复：启动预热和签到检查、对话续期可能同时调用 `/api/session`，在会轮换 cookie 的网站上有互相覆盖的风险。现在同一账号的续期共用一个 single-flight，`/api/session` 只发一次；需要唤醒虚拟机的调用方在同一航班里追加一次 wake 请求。
- 优化：`/v1/usage` 每次都先用 HTTP 确认会话（成功缓存 1 分钟、被拒缓存 5 分钟，不唤醒虚拟机）。账号中途被登出时，下一次轮询就会报 `session_expired`，不用再等额度读数满 30 分钟；也不再每分钟去敲一次已经拒绝的接口。
- 修复：Magpie 的定时 refresh（`/v1/session/refresh`）现在与日常续期走同一条路：会更新会话缓存和 `lastRenew`，并把轮换后的 cookie 写进已打开的浏览器上下文；任何一次续期成功都会同步上下文，后台续期轮换出的 cookie 不再只留在磁盘上。
- 增强：`/v1/stats` 新增 `sessions`，按账号给出最后一次续期成功、最后一次错误的时间和原因、缓存的会话状态，不包含 cookie。`engine.log` 的所有行统一带时间；失效状态只在发生变化时记一次，恢复时记一条 `ok again`。
- 增强：额度卡片显示读数时间。引擎的 `/v1/usage` 新增 `asOf`、`stale` 字段；插件在展示缓存的旧读数时于详情里写明「额度读于 HH:mm」，并在返回里保留这两个字段。
- 修复：账号重新登录时若 muse.ai 分配了新的虚拟机 ID，`store.add` 现在按邮箱地址认回原来的 handle 并更新 VM ID，不再留下一个永远失效的旧账号。由登录时间自动生成的标签和可能重复的显示名不参与身份匹配。
- 变更：新增环境变量 `MUSE_WEB_SESSION_RENEW_MIN`（默认 30）控制空闲续期间隔。每 30 分钟的会话续期与 6 小时一次的 VM 唤醒合并进同一个调度器；上次 VM 唤醒时间写入 `accounts.json`，引擎重启不再把它重新计时。
- 测试：`appBundle()` 同时识别正斜杠与反斜杠，`an app bundle is found above Contents/MacOS on any platform` 在 Windows 上不再失败。新增后台续期不改变 `lastUsed`、账号按邮箱认回、唤醒时间持久化、并发续期 single-flight、重登清场与旧请求作废、延迟的旧额度读数作废、定时 refresh 同步上下文、额度新鲜时仍校验会话等用例。

## 1.1.1 · 2026-12-19

- 修复：muse.ai 把会话交给 Meta 登录页（`auth.meta.com` / `auth.muse.ai`，页面写着「Welcome to Muse · Continue with Facebook」）时，曾因为页面上没有聊天输入框而等满 30 秒，再报「页面加载超时；未确认登录失效」，额度卡片同时把账号显示成「闲置」并带上次的额度和有效期。现在加载途中就认出来：页面离开 muse.ai 或出现登录字样即按「会话已被登出，需要重新登录」处理，不再等超时。
- 修复：读额度前先用 HTTP `/api/session` 确认会话（不启动浏览器、不唤醒虚拟机）。muse.ai 已经忘了这个会话时，`GET /v1/usage` 返回 401 `session_expired`，Magpie 的卡片显示需要重新登录，而不是「暂无额度数据」加一个早就过时的「有效期」。
- 修复：长时间不用时会话会被 muse.ai 忘掉，而原来只有「6 小时没被唤醒」才续期，引擎每次重启还会把这个计时重置，于是会话可能在两次使用之间静默失效。现在每 30 分钟用 HTTP `/api/session` 续一次（`wakeVm: false`，不占虚拟机），轮换出的 cookie 立即写回 `accounts.json`；6 小时那次带唤醒的 keep-alive 保持不变。引擎启动 5 秒后也会做一次。
- 变更：`/v1/usage` 的后台额度刷新失败不再可能变成未处理的 Promise 拒绝。
- 变更：引擎启动日志带上时间，便于对照 `engine.log` 判断是哪一次启动。

## 1.1.0 · 2026-12-19

- 新增：借用指纹浏览器。`MUSE_WEB_CDP`（或插件选项 `cdp`）给出一个已开着远程调试端口的指纹浏览器地址（`http://127.0.0.1:9222` 或 `ws://…/devtools/browser/…`）后，登录和对话都在那个浏览器里进行：登录直接读取它已有的 muse.ai 会话（没有会话就在里面新开一个标签页让你登录），对话在该浏览器的独立上下文里跑。引擎不另开 Chrome，也不会关掉你这个浏览器或它的标签页；关掉指纹浏览器后明确报「连不上指纹浏览器」，不会悄悄换回自带 Chrome。
- 新增：`/v1/health` 带上 `attach`，插件据此判断运行中的引擎是不是「借同一个浏览器」的那一个，选项变化时自动换引擎。
- 变更：包名与插件名改为 `muse`（仓库仍是 `nircikt/magpie-muse`），图标换成 muse.ai 官方应用图标。
- 修复：引擎启动时若 Chrome 把浏览器交给新进程、启动器以 0 退出，曾被误判成启动失败（`page_unavailable`）；现在以调试端口是否应答为准，并能在关闭时按 profile 目录结束真正的浏览器进程，测试进程也不再挂住不退出。
- 修复：`/v1/health` 之外的错误响应在首字前失败时恢复自己的状态码，不再变成 200 空流。
- 修复：同一会话历史被回退（重新生成、编辑旧轮）时开新 thread，不再把这一轮重复追加到旧对话。
- 修复：只接受 `127.0.0.1`/`localhost`/`[::1]` 加本端口的 `Host`，其余返回 421 `host_not_allowed`。
- 修复：已存在的 `engine.key` 读到即 `chmod 0600`。
- 修复：视频工具的错误信息不再打印 `[object Object]`；旧引擎拒绝退出时会在日志里说明，而不是让每次调用都白等 20 秒。

## 1.0.0 · 2026-12-19

基于上游 0.7.5 的加固分支。provider id、模型名和账号数据目录都没有变。

### 协议

- 新增：流式回答长时间没有新增量时发 SSE 注释帧保活，中间层不再按连接空闲掐断。
- 变更：页面迟迟不出声时（`MUSE_WEB_EARLY_HEADERS_MS`，默认 5000 ms）先回 200 再发心跳；这段窗口内的失败仍带自己的状态码（401/413/429/503），超过之后开流，错误码改成流内 `error` 帧。
- 修复：流式请求在首字之前失败时曾一律变成 200 空流，`session_expired`、`account_busy`、`quota_spent`、`prompt_too_long` 都看不到；现在恢复原状态码。
- 修复：同一 `x-muse-session` 的历史被重写（重新生成、编辑旧轮）时，曾把这一轮追加到旧 thread 里，页面上出现重复的用户消息；现在历史不再严格增长就开新 thread。
- 新增：调用方断开或取消时点页面的停止按钮结束这一轮，不再重载页面，也不再丢弃该账号的页面。
- 新增：每个响应带 `x-muse-request-id`，流式和非流式都有。
- 新增：视频生成工具 `video`——异步任务，`POST /v1/video` 返回 202 与 `{ id, status, poll }`，`GET /v1/video/<id>` 查进度、`GET /v1/media/<id>` 取 MP4；文件放数据目录的 `media/`。

### 稳定性

- 新增：同账号排队，忙时先等 `MUSE_WEB_QUEUE_MS`（默认 25000 ms），等满才返回 429。
- 新增：回复里的媒体内联上限 2 MB，超过只给链接或本地文件，不再塞 base64。
- 修复：提示词超预算时按字符硬截，可能切掉消息中间；现在按整轮丢弃最早的对话（不切断工具调用与结果），保留 system 和最近若干轮，并注明省略条数。
- 新增：视频任务总时限 `MUSE_WEB_VIDEO_TIMEOUT_MS`（默认 360000 ms）；工具单次最多等约 45 秒，其余时间靠 `job_id` 续查。
- 修复：Chrome 的启动器把浏览器交给新进程后自己以 0 退出，引擎曾据此判定启动失败（真机上表现为 `page_unavailable`）；现在以调试端口是否打开为准，关闭时先关页面、等端口不再应答再删 profile。
- 修复：失败或超时的浏览器用例会留下 Chrome 子进程并让 `node --test` 永不退出；现在按进程树结束，并主动关掉子进程的 stdio。
- 修复：`engine.key` 已存在时不收紧权限；现在读到就 `chmod 0600`，`Atomics.wait` 不可用时退回自旋等待。
- 修复：`engine.key` 校验之外，引擎现在拒绝 Host 不是本机的请求（421 `host_not_allowed`），DNS rebinding 下网页读不到任何路由。
- 修复：插件对 `POST /v1/chat/completions` 曾在校验引擎后重发，连接重置时同一轮会被追加两次；现在只有「请求确定没送达」的连接错误才重试。
- 修复：旧引擎拒绝退出（key 不匹配）时无任何日志，表现为升级后每次请求等 20 秒再报不可达；现在记下状态码与「8 秒后仍在应答」。

### 参数

- 新增：`n > 1` 返回 400 `unsupported_parameter`，不再静默只回一条。
- 新增：`response_format` 为 `json_object` 或 `json_schema` 返回 400。
- 新增：`stop` 只取第一条字符串并按它截断，其余项忽略。
- 新增：被忽略的 `temperature`、`top_p`、`max_tokens`、`seed` 等写进响应头 `x-muse-ignored`。

### 存储

- 修复：`accounts.json` 损坏时引擎直接起不来；现在先改名备份为 `accounts.json.corrupt-<时间戳>`，再重建空库继续启动，账号需重新登录。
- 修复：改名失败（文件被占用）时仍继续用空表覆盖，唯一副本就此丢失；现在先复制一份备份，复制也失败则本次运行拒绝写入。
- 修复：读到更新版本写出的 `accounts.json`（`schema` 大于本版）时仍会覆盖；现在只读不写。
- 新增：`media/` 目录存放视频成片，路径写进工具结果；不做自动清理，由使用者删。

### 观测

- 新增：`GET /v1/stats`，返回对话数、失败数、排队超时数、当前忙的账号数和最后一条错误。
- 变更：`engine.log` 每行带请求 id，与 `x-muse-request-id` 是同一个值。

### 文档

- 新增：环境变量表（15 项）、错误码表（14 项）、页面脆弱点表（12 项）。
- 变更：环境要求改为 Node 22+，说明 Node 20 会在启动时报 `WebSocket is not defined`。
- 变更：包名与仓库地址改为 `magpie-muse` 和 `github:nircikt/magpie-muse`，connector 包名为 `magpie-muse-connector`。
- 变更：connector/README.md 同步新名称与 Node 22 要求，写明连接器自身不 spawn 浏览器。

## 0.7.5 · 2026-12-15

- 修复：macOS 上克隆 Chrome 时带过来的扩展属性（`com.apple.FinderInfo`、`com.apple.macl`、`com.apple.provenance`）会让 `codesign` 报 `resource fork, Finder information, or similar detritus not allowed`，私有副本创建失败并悄悄回退到原 Chrome，点图标没窗口的问题再次出现。克隆后、签名前先执行 `xattr -cr` 清掉这些属性（[#17](https://github.com/JohnWangggg/magpie-muse-web/pull/17)）。
- 修复：macOS 上创建副本失败时不再回退到原浏览器——带 `com.google.Chrome` 的无头进程会占住日常 Chrome 的 app 身份；改为直接报错并说明检查方向。`MUSE_WEB_CHROME` 指向符号链接时同样生效。
- 版本：connector 同步为 `0.1.5`，安装示例里的引擎版本号升到 `0.7.5`。

## 0.7.4 · 2026-12-08

- 修复：macOS 上引擎的无头 Chrome 与日常 Chrome 共用 bundle ID，系统认为 Chrome 已在运行（只是没有窗口），点 Dock 里的图标不再打开浏览器窗口。引擎改从一份私有副本启动——APFS 克隆 + 改 `CFBundleIdentifier` 为 `com.magpie.muse-web.browser` + ad-hoc 重签，约 0.3 秒一次、不额外占盘，之后复用；克隆或签名失败时按原样启动，不影响使用（[#15](https://github.com/JohnWangggg/magpie-muse-web/issues/15)）。
- 修复：`MUSE_WEB_CHROME` 指向符号链接时也能找到它所在的 `.app`；浏览器更新会生成新副本，旧副本一个月后自动清理。
- 版本：connector 同步为 `0.1.4`，安装示例里的引擎版本号升到 `0.7.4`。

## 0.7.3 · 2026-11-30

- 修复：zh-TW 页面文案接入——`正在連線`、`仍在傳送中`、`已用完使用額度`、`訊息…過長`、`登入` 不再漏判；`openTab` 和首字超时里的「正在連線 / 正在預熱」也走同一组常量，zh-TW 页面首次加载不再直接报「页面加载超时」（[#14](https://github.com/JohnWangggg/magpie-muse-web/pull/14)）。
- 修复：发送按钮按精确文案（`发送`/`發送`/`傳送`/`Send`，可带「消息/message」）或 `data-testid` 里的 `send` 识别，正文里只是提到「发送」的按钮不再被点到；查找仍是 composer → 逐级上溯 → 全页兜底并排除侧栏。
- 修复：一轮生成失败（首字超时、发送无响应、回复超时）后丢弃该账号保留的页面，下一次请求重新开页，避免 textarea 还在、VM 连接已死的页面被一直复用；页面明确拒收过长消息时不丢页。
- 版本：connector 同步为 `0.1.3`，安装示例里的引擎版本号升到 `0.7.3`。

## 0.7.2 · 2026-11-29

- 安全：回环判断只认 IP 字面量——`127.attacker.example`、`127.0.0.1.nip.io` 这类以 `127.` 开头的域名不再被当成本机，明文 HTTP 下 engine key 和账号句柄不会发出去；`127.0.0.0/8` 的 IP 写法仍受支持。
- 版本：connector 同步为 `0.1.2`，安装示例里的引擎版本号升到 `0.7.2`。

## 0.7.1 · 2026-11-29

- 新增：引擎从 npm 装固定版本就能跑——`npm i -g magpie-muse-web@0.7.1` 后执行 `muse-web-engine`（包里的 `engine/main.mjs`），不再需要 `git clone` 后手动 `node engine/main.mjs`。市场里的 connector 版按这个方式安装引擎。
- 安全：connector 和完整版只向本机回环（`127.0.0.1` / `localhost` / `::1`）发送 engine key 和账号句柄；`MUSE_WEB_ENGINE` 指向别的机器时必须用 `https://`，非回环的明文 HTTP 地址会被拒绝并在错误里点名，不再把 key 和账号句柄明文发出去。
- 文档：connector 版删掉“服务器 / 多 Magpie 实例共享一个引擎”的建议——共享等于把多个网页账号放进一个账号池；排错表补了地址被拒的条目。

## 0.7.0 · 2026-11-22

- 新增：本机装了多个 Chromium 系浏览器时，登录前先让你选一个；候选是本机已安装的 Chrome、Edge、Chromium、Brave，`MUSE_WEB_CHROME` 指定的仍排第一。选择只影响这一次登录窗口，日常浏览器的登录态照旧不会被使用（[#13](https://github.com/JohnWangggg/magpie-muse-web/pull/13)）。
- 修复：Linux 上的 `microsoft-edge`、`microsoft-edge-stable` 会被标成 Google Chrome；同一个浏览器的多个可执行文件（如 `google-chrome`、`google-chrome-stable`、`/opt/google/chrome/chrome`）不再重复列出。
- 测试：新增 Linux / Windows 路径下的浏览器选择列表用例，三平台 CI 通过。

## 0.6.1 · 2026-11-18

- 新增：引擎的 `GET /v1/accounts`，返回账号 handle、名称和过期时间，不返回 cookie；供 connector 版选择账号和诊断使用。
- 新增：`connector/` 独立包 `magpie-muse-web-connector@0.1.0`。它不启动浏览器、不读 cookie、不 spawn 进程，只连接已运行的 `MUSE_WEB_ENGINE`；使用同一个 provider id `muse-web`。
- 修复：`dataDir()` 在 Windows 上模拟 darwin/linux 时用 `path.join` 产生反斜杠；改用 `path.posix.join`，真实平台行为不变。
- 测试：connector 的 6 个契约测试加入根 `npm test` 与三平台 CI。

## 0.6.0 · 2026-11-18

- 修复：muse.ai 在 `/api/session` 返回 200、但没有分配 workspace 时可能同时轮换 cookie；旧实现先抛错、后解析 `Set-Cookie`，导致账号继续使用已被撤销的 cookie（移植 muse2api v1.6.11 的修复）。现在先合并并持久化 `Set-Cookie`，再把错误交给调用方。
- 修复：发送按钮不再全页搜索 `send`，而是先限定在 textarea 所在的 composer 容器内，并排除 Stop/取消，避免点到侧栏按钮（移植 muse2api v1.6.10 的修复）。
- 修复：流式回答中途失败时补 `data: [DONE]`，客户端不会一直等到超时；错误事件带 `stream_interrupted`。
- 新增：错误响应带机器可读的 `error.code`（`session_expired`、`account_busy`、`quota_spent`、`prompt_too_long`、`vm_warming`、`page_unavailable`、`send_failed` 等），429/503 带 `Retry-After`。
- 新增：历史预算约 40 万字符 / 80 轮，超出时保留 system 与最近若干轮并注明省略条数；页面明确拒收过长消息时返回 413 `prompt_too_long`。
- 新增：`tool_choice` 为 `required` 或指定工具时，模型只回文本会追加一次 repair 提示；仍不调用返回 422 `tool_call_not_parsed`。
- 新增：登录后的测试消息在 VM 预热类失败时重试最多 3 次（Auth/Quota 不重试），降低首次登录偶发失败。
- 其他可靠性：`engine.key` 用 `wx` 排他创建，两个引擎同时启动不会各自装一把钥匙；refresh 拿不到 expiry 时回退到旧值/一天后；额度窗口逐条过滤，坏掉一项不再丢掉全部；错误体和日志里的 Bearer/token/hatch cookie 会脱敏。
- 文档：补 `MUSE_WEB_ENGINE_KEY`、`MUSE_WEB_SITE`、安全边界、错误码表，以及与 `magpie-muse-auth`（Meta API）的对比；安装优先写 npm 包名。
- 版本：0.6.0。

## 0.5.10 · 2026-11-11

- 说明：登录会开两个窗口。系统默认浏览器里的是本机进度页，真正登录在引擎另开的 Chrome、Edge、Chromium 或 Brave 窗口里；不会用日常浏览器的登录态，Firefox 不能当登录窗口（[#12](https://github.com/JohnWangggg/magpie-muse-web/issues/12)）。进度页正文也写明了这一点。

## 0.5.9 · 2026-11-09

- 修复：muse.ai 已经在聊天里生成了图片，引擎只读气泡里的文字，图片和写在 `.prose` 外面的说明都不会返回（[#11](https://github.com/JohnWangggg/magpie-muse-web/issues/11)）。现在把最新回复气泡里的图片、视频附在文字后面；`blob:` 地址会转成 data URL。仍不提供单独的生图、生视频接口。

## 0.5.8 · 2026-11-05

- 修复：muse.ai 先输出一句进度、停止按钮消失后才写工具调用时，引擎会把回复提前判定为结束，客户端只收到进度文字（[#10](https://github.com/JohnWangggg/magpie-muse-web/pull/10)）。工具请求现在在文字静止后等待 4 秒；停止按钮消失时会重新开始计时。
- 普通聊天不启用这段等待（0.5 秒），避免每条回复都多等 4 秒；停止按钮一直存在时的上限从约 4.8 秒调整为 15 秒。
- 回归测试覆盖“暂停后写工具调用”和“停止按钮长时间存在后才写工具调用”。

## 0.5.7 · 2026-11-05

- 修复：工具调用解析过宽，模型解释或引用 `{"name":"shell",...}` 时会被当成真实调用执行，引用内容还会从回复里消失（[#8](https://github.com/JohnWangggg/magpie-muse-web/issues/8)）。现在只执行明确的 `<tool_call>`、`tool_call` 代码块，或整段回复就是该 JSON / 带 `tool_call` 标签的 JSON；正文里引用的 JSON 保持文本。
- 修复：引擎以 detached 方式启动后不会随 Magpie 退出，关掉 Magpie 后仍在后台每 30 分钟续期、唤醒账号虚拟机（[#9](https://github.com/JohnWangggg/magpie-muse-web/issues/9)）。插件现在把 Magpie 的 pid 传给引擎，父进程消失后引擎自行退出；手动运行 `node engine/main.mjs` 不受影响。

## 0.5.6 · 2026-11-03

- 修复：多轮工具调用时，空输出的工具结果（例如 `mkdir`、`mv` 这类没有 stdout 的命令）会被丢掉，引擎误以为没有新消息，把整段历史重新发进已有对话，模型于是复读上一轮内容或说“正在等待执行结果”后提前结束（[#7](https://github.com/JohnWangggg/magpie-muse-web/issues/7)）。空结果现在写成「（无输出）」照常发送。
- 修复：同一轮并行调用多个工具时，只有最后一个结果会发给页面。现在最后一个 assistant 回复之后的所有结果按顺序一起发送。

## 0.5.5 · 2026-11-02

- 修复：代理环境变量末尾带斜杠（如 `https_proxy=http://127.0.0.1:7897/`）时，`--proxy-server` 里的斜杠让 Chrome 丢弃代理，登录窗口打不开 muse.ai 并报 `ERR_NO_SUPPORTED_PROXIES`（[#4](https://github.com/JohnWangggg/magpie-muse-web/issues/4)）。代理 URL 现在统一去掉尾部斜杠，环境变量、`MUSE_WEB_PROXY` 和系统代理都一样。
- 修复：Windows 上 Chrome 在启动阶段退出时只报 `browser exited during start`，看不到真正原因（[#5](https://github.com/JohnWangggg/magpie-muse-web/issues/5)）。现在错误里带上退出码（或信号）和 Chrome 自己写到 stderr 的最后几行；窗口模式还加了 `--disable-background-mode` 和 `--new-window`，避免后台常驻的 Chrome 接手新实例后立即退出。
- 登录资料目录里的临时 Chrome 进程不再留在后台：引擎关掉窗口时一并退出。

## 0.5.4 · 2026-10-27

- 修复：muse.ai 不再下发 `hatch_gw` 和 `hatch_vml`，登录会停在「正在打开聊天页领取会话」直到超时（[#2](https://github.com/JohnWangggg/magpie-muse-web/issues/2)、[#3](https://github.com/JohnWangggg/magpie-muse-web/issues/3)）。现在有 `hatch_sess` 和 `hatch_native_auth_device` 就确认会话。这两个 cookie 以后如果又出现，仍然会保存。

## 0.5.3 · 2026-10-26

- 额度卡片认繁体界面：每星期、每週、額外、永不過期，以及设置菜单里的「設定」。用量仍从进度条读取。
- 登录不再等待 `hatch_gw`。它只是网关缓存，有就保存；会话是否完成看 `hatch_sess`、`hatch_vml` 和 `hatch_native_auth_device`。

## 0.5.2 · 2026-10-15

- 修复：0.5.1 起每次启动浏览器都换一个新的资料目录，Chrome 会往里重新下载组件和本地模型，每次约 100 MB。现在关掉了这些下载，新目录保持在几 MB。

## 0.5.1 · 2026-10-15

- 修复：上一个 Chrome 没退干净、还占着浏览器资料目录时，新的浏览器起不来，请求一直返回 503（Windows 上是 `browser exited during start`）。
  引擎的浏览器现在每次用一个新的临时资料目录，关闭时删除；不再强删 Chrome 的锁文件。账号登录信息照旧从账号存储写入，不受影响。感谢 [@lesnolie](https://github.com/lesnolie)（[#1](https://github.com/JohnWangggg/magpie-muse-web/pull/1)）。
- 引擎被强制结束或断电时留下的临时资料目录，下次启动浏览器时自动清理；仍有浏览器在用的不动。

## 0.5.0 · 2026-10-14

- 大幅提速：每个账号只开一个页面并保持和虚拟机的连接，会话之间用页面自己的路由切换对话，不再开新标签或重新加载。
  新会话和切回旧会话，准备页面从 10～37 秒降到约 0.5 秒，首字 2～5 秒。
- 修复：中文界面显示「正在连接…」「仍在发送中」时，引擎当成已就绪就发送，消息卡住直到首字超时。
- 调用方中途断开、上一条回答还在生成时，先点停止按钮，不再重新加载页面。
- 读回答不再扫描整页 DOM；续期 cookie 不再挡住已经打开的页面；页面还在连接时，加载时限延长一次。

## 0.4.1 · 2026-10-13

- 修复：电脑睡眠或闲置很久后，引擎和浏览器的连接断开，之后每个请求都立刻失败（`503 Target.createTarget: connection closed`），只能重启引擎。
  现在连接一断就放下这个浏览器，下一个请求自动开一个新的；引擎日志会记一行 `browser lost`。

## 0.4.0 · 2026-10-13

首个公开版本。

- 工具调用：请求带 `tools` 时，工具写进提示词，模型以 `tool_call` 代码块回答，解析成标准的 `tool_calls`，流式和非流式都支持。
  提示词讲明用户的电脑不是模型自己的云端虚拟机，否则它会在自己的虚拟机里执行命令。
- 登录后发一条测试消息，账号能回答才算登录成功；额度已用完的账号也算成功。
- 消息里的图片、文件换成「[图片]」「[文件]」字样，不再让整条请求失败。
- 修复：页面把列表符号等渲染掉时，回答的开头会重复几遍。
- 修复：回答下方的“建议回复”按钮文字混进回答。
- 修复：读额度失败后没有等 2 分钟就重试。
- 引擎日志记录带工具的请求调用了哪些工具。

## 0.3.0

- 在浏览器窗口里登录 muse.ai；同一个账号再登录会更新原账号，不会多出一个。
- 每个账号一个浏览器上下文，每个 Magpie 会话一个标签页；同一会话继续聊时只发最新一条消息。
- 引擎启动和登录后预热账号；闲置 60 分钟关浏览器；每 6 小时续期并唤醒一次闲置账号的虚拟机。
- 额度卡片读取 muse.ai 设置页的「每周」和「额外额度」，带重置时间。
- 额度用完立刻返回 429，登录失效返回 401，账号忙时返回 429，由 Magpie 换号。
- 插件图标；支持 macOS、Windows、Linux（Linux 无桌面时会说明无法打开登录窗口）。
