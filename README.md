<p align="center"><img src="icon.svg" width="72" height="72" alt=""></p>

<h1 align="center">muse</h1>

<p align="center">
  muse.ai 网页 → OpenAI 兼容：加固版（基于上游 0.7.5）
</p>

<p align="center">
  Provider id：<code>muse-web</code> · 模型：<code>muse-web/muse-spark</code> · macOS / Windows / Linux · MIT
</p>

---

muse.ai 没有公开 API。这个插件自带一个本机引擎，用一个无头 Chrome 打开 muse.ai 的聊天页，
把 Magpie 发来的 Chat Completions 请求变成网页上的一条消息，再把回复流式送回去。

登录多个账号后，选哪个账号、忙时换号、失败重试都交给 Magpie 自己的调度；引擎只执行被点名的那一个账号。

整条链路依赖网页本身，网页改版会直接影响可用性，具体依赖了哪些选择器和端点见[页面脆弱点](#页面脆弱点)。

## 本版改了什么

相对上游 0.7.5，本分支只做加固，不改 provider id、模型名和账号数据的存放位置。以下都是行为变化，不是路线图。

1. **Node 22+**：引擎用到全局 `WebSocket`，Node 22 起才有；Node 20 在启动阶段直接报错退出，不会带着半截功能跑起来。用 Bun 也可以。
2. **SSE 心跳与提前响应**：流式回答每 10 秒发一条注释帧，长时间没有新增量也不会被中间层当成死连接；页面迟迟不出声时（默认 5 秒）先回 200 再发心跳，这段时间内的失败仍保留自己的状态码。
3. **取消即点停止**：调用方断开或取消时，引擎在页面上点停止按钮结束这一轮，不重载页面，也不丢弃这个账号的页面。
4. **`accounts.json` 损坏自愈**：文件解析失败时先改名备份为 `accounts.json.corrupt-<时间戳>`，再重建空库继续启动；账号需要重新登录，坏文件留着供排查。
5. **参数守卫**：`n > 1`、`response_format`（`json_object` / `json_schema`）返回 400 `unsupported_parameter`；`stop` 只取第一条并按它截断；`temperature`、`top_p`、`max_tokens`、`seed` 等被忽略的参数写进响应头 `x-muse-ignored`。
6. **同账号排队**：同一账号已有请求在跑时，后来的请求先排队等（`MUSE_WEB_QUEUE_MS`，默认 25000 ms），等满才返回 429 `account_busy`；以前是立刻 429。
7. **`/v1/stats` 与 `x-muse-request-id`**：每个响应带请求 id，`engine.log` 同一行有同一个 id，可以对上；`GET /v1/stats` 给出对话数、失败数、排队超时数、当前忙的账号数和最后一条错误。
8. **请求体裁剪**：回复里的媒体内联上限 2 MB，超过只给链接或本地文件，不再塞 base64；提示词超出预算时按整轮丢弃最早的对话（不切断工具调用与结果），保留 system 和最近若干轮，并在开头注明省略条数；单条过长时保留首尾 70% / 30% 并注明省略字数。
9. **借用指纹浏览器**：`MUSE_WEB_CDP`（或插件选项 `cdp`）给出一个已开着远程调试端口的指纹浏览器地址，登录和对话都在那个浏览器里进行。引擎不另开 Chrome，也不关掉它；登录时直接读取它已有的 muse.ai 会话。见[用指纹浏览器登录](#用指纹浏览器登录可选)。

## 环境要求

- [Magpie](https://github.com/yetone/magpie)，在 0.1.1223 上验证过。
- **Node.js 22 或更新**，或者 Bun。引擎直接用全局 `WebSocket` 连 Chrome DevTools，Node 20 及更早没有这个全局对象，启动时会报 `WebSocket is not defined` 并退出；这不是可以忽略的警告，引擎起不来就没有任何接口。用 Magpie 自带的 Bun 运行时也可以，不必另装 Node。
- 本机装有 Chrome、Edge、Chromium 或 Brave 中的任意一个。登录窗口只用这几种，不会调用系统默认浏览器，也不会复用你日常浏览器里已有的登录状态；装了多个时，登录前会让你选一个。Firefox 不能当登录窗口：引擎靠 Chrome DevTools Protocol 操作页面，Firefox 已不再提供。
- 不想让引擎自己开浏览器时，可以借你已经在用的指纹浏览器（见[用指纹浏览器登录](#用指纹浏览器登录可选)），这样不需要本机另装 Chrome。
- 能访问 muse.ai 的网络。需要代理时见[设置](#设置)。

## 安装

```sh
magpie plugin add github:nircikt/magpie-muse
magpie plugin login muse-web
```

也可以在 Magpie 的插件页添加 `github:nircikt/magpie-muse`，然后在账号页登录 `muse-web`。
想登录多个账号，就多登录几次。

更新用 `magpie plugin update`；卸载用 `magpie plugin rm`，后面跟 `magpie plugin list` 里显示的名字。
卸载不会删除引擎的数据目录（见[登录信息存在哪](#登录信息存在哪)），不再使用时可以手动删掉。

想跑本地副本：

```sh
git clone https://github.com/nircikt/magpie-muse.git
magpie plugin add ./magpie-muse
```

## 在 Agent 里使用

```sh
magpie codex muse-web/muse-spark       # 让 Codex 用 Muse Spark
magpie opencode muse-web/muse-spark    # 让 OpenCode 用 Muse Spark
magpie provider test muse-web          # 发一条真实的小请求，检查整条链路
```

也可以在 Magpie 配置的任何 Agent 里选 `muse-web/muse-spark`。Agent 的请求经 Magpie 网关分到各个账号。

插件按 OpenCode 插件规范编写。不经过 Magpie、直接装进 OpenCode 的用法还没有实测；
多账号调度和额度卡片是 Magpie 的功能，OpenCode 自己只保存一个登录。

## 和 muse2api 方案怎么选

[muse2api](https://github.com/czg86389-hub/muse2api) 是一个独立运行的 muse.ai 转 API 服务，
[magpie-muse2api-plugin](https://github.com/d0nkey8urger-bot/magpie-muse2api-plugin) 把它接进 Magpie。两者的区别：

| | magpie-muse | muse2api + 插件 |
|---|---|---|
| Magpie 里看到的 | 每个 muse.ai 账号单独一个 | 一个 key，账号池在 muse2api 里 |
| 选号、换号 | Magpie 按账号调度 | muse2api 自己调度 |
| 额度卡片 | 每个账号的每周用量和重置时间 | 账号池里有几个可用 |
| 运行依赖 | 只要一个浏览器 | Docker 或 Python，外加浏览器 |
| 后台进程 | 跟着 Magpie 走，闲置时关浏览器 | 常驻服务，Magpie 关掉后还在 |
| 工具调用 | 支持 | muse2api 默认关闭 |
| 视频 | 支持，作为宿主里的 `video` 工具 | 依 muse2api 版本而定 |
| 生图、给其他工具用 | 不支持 | 支持 |

只在 Magpie 里用、想让 Magpie 管理多个账号，选这个插件；要生图，或者要给 Magpie 以外的工具一个统一的 API，选 muse2api。
两者的 provider id 不同（`muse-web` 和 `muse2api`），可以同时安装。

另一个同类是 `magpie-muse-auth`（provider id `muse`）：它走 Meta 的 Muse Code API，设备码登录，
支持 Wonder / Spark 1.1–1.3、约 1M 上下文、原生工具调用、reasoning 和 web search；需要 Muse Code 订阅，
属于非官方 API 接入。`muse-web` 用的是 muse.ai 网页账号，只有 Spark、128K 上下文、prompt 工具。
要原生工具、大上下文、多模型，选 `muse`；要在网页账号上跑、让 Magpie 按账号显示额度，选 `muse-web`。

| | magpie-muse | magpie-muse-auth（Meta API） |
|---|---|---|
| 账号 | muse.ai 网页账号 | Meta Muse Code 订阅 |
| 模型 | `muse-spark` | Wonder、Spark 1.1–1.3 |
| 上下文 | 128K | 约 1M |
| 工具调用 | prompt 解析 | 原生 Responses tools |
| 浏览器 | 需要 Chrome/Edge/Chromium/Brave | 不需要 |
| 主要风险 | 网页改版、地区/代理 | 订阅条款、非官方 API |

## Connector 版

如果引擎要和 Magpie 分开运行（在社区市场装 connector 版，或想自己管理引擎进程），用 [`connector/`](connector/README.md)：

```sh
npm i -g github:nircikt/magpie-muse   # 引擎（也可固定到某个 commit）
muse-web-engine                     # 启动引擎，默认监听 127.0.0.1:18611
magpie plugin add magpie-muse-connector
export MUSE_WEB_ENGINE=http://127.0.0.1:18611
export MUSE_WEB_ENGINE_KEY="$(cat "$HOME/Library/Application Support/muse-web/engine.key")"
magpie plugin login muse-web
```

Connector 不启动浏览器、不读 cookie、不 spawn 进程，只经本机回环连接你自己运行的 `muse-web-engine`。
引擎不在本机时必须用 `https://`：明文 HTTP 只允许回环，key 和账号句柄不会明文过网。
和完整版使用同一个 provider id `muse-web`，**不要同时安装**。自己起的引擎同样要满足 Node 22+。

## 登录

- **muse.ai（浏览器登录）**：会开两个窗口。系统默认浏览器里打开的是本机进度页（`http://127.0.0.1:<端口>/login/…`），只显示进度、每 2 秒刷新，那里不能登录。真正的登录在引擎另外打开的 Chrome、Edge、Chromium 或 Brave 窗口里（装了多个时，登录前会先让你选一个），打开的是 muse.ai。请在那个窗口里照常登录，什么都不用复制。
  登录后引擎向 muse.ai 确认会话，关掉登录窗口，再发一条很短的测试消息：
  账号真的能回答，才算登录成功。账号额度已用完的也算成功，只是暂时用不了。
  账号默认以登录时间命名，例如「muse.ai 2026-10-13 14:03 登录」。
  15 分钟内没登录完，这次登录作废，并说明卡在哪一步。
- **引擎账号 ID（高级）**：自己另外运行引擎（`MUSE_WEB_ENGINE`）时，填引擎给出的账号 ID。

测试消息会在 muse.ai 的对话记录里留下一条“连通测试”。

再登录一次同一个 muse.ai 账号，会更新原来那个账号（按 muse.ai 给每个账号分配的虚拟机 ID 识别），
名字和位置都不变，不会多出一个。

没有桌面的 Linux 打不开登录窗口，插件会直接说明。

### 用指纹浏览器登录（可选）

不想让引擎自己开 Chrome、想让 muse.ai 看到的就是你日常那个指纹浏览器（AdsPower、BitBrowser、
HubStudio、MoreLogin、比特浏览器……）的指纹和出口 IP，可以让引擎借它来登录和对话。

1. 在这个指纹浏览器里打开 muse.ai 并登录（已经登录就不用动）。
2. 让它的环境带上远程调试端口：启动参数里加 `--remote-debugging-port=9222`。多数指纹浏览器在环境
   设置里叫「启动参数」或「命令行参数」；AdsPower 也可以用它自己的 local API 拿到 ws 调试地址。
3. 把调试地址交给插件，在 `~/.config/magpie/plugins.json` 的 muse 条目里加一个选项（`spec` 保持
   安装时的 commit 不变）：

   ```json
   {
     "spec": "github:nircikt/magpie-muse#<commit>",
     "options": { "cdp": "http://127.0.0.1:9222" }
   }
   ```

   也可以设环境变量 `MUSE_WEB_CDP=http://127.0.0.1:9222`（插件选项优先）。改完重启 Magpie：
   引擎的调试地址变了，插件会先关掉旧引擎再起新的。
4. `magpie plugin login muse-web`。引擎连上那个浏览器，直接读它已有的 muse.ai 会话；没有会话时，
   它会在这个浏览器里新开一个 muse.ai 标签页让你登录。**引擎不会关闭你的浏览器，也不会关那个
   标签页**；它只在里面用独立的浏览器上下文聊天，你别的标签页和登录态都不受影响。

限制与代价：

- 调试端口必须在本机回环上（`127.0.0.1`），和 Magpie 在同一台机器。
- 引擎仍然把 cookie 存进自己的数据目录（`accounts.json`），因为 Magpie 要用它续期和读额度；
  变化的是这些 cookie 从你自己的浏览器里读出来，而不是由引擎新开的 Chrome 登录一遍。
- 指纹浏览器关掉后，引擎会报「连不上指纹浏览器」，对话不可用；把它重新开着就恢复。设了 `cdp`
  时不会有回退到引擎自带 Chrome 的情况，避免忽然换一个出口 IP。

### 登录信息存在哪

Magpie 里只存引擎账号 ID，cookie 留在引擎的数据目录里，文件只有当前用户可读：

| 系统 | 数据目录 |
|---|---|
| macOS | `~/Library/Application Support/muse-web` |
| Windows | `%APPDATA%\muse-web` |
| Linux | `$XDG_DATA_HOME/muse-web`，默认 `~/.local/share/muse-web` |

目录里有 `accounts.json`（账号和 cookie）、`engine.key`（Magpie 访问引擎用的密钥）、
`engine.log`（请求日志，超过 5 MB 轮转）、`media/`（视频工具生成的 MP4）和浏览器配置。日志不记录对话内容和 cookie。
macOS 上还有 `apps/`：引擎专用的浏览器副本，用来和日常 Chrome 分开（见排查表），
用 APFS 克隆，不占额外磁盘；浏览器更新后旧副本会在一个月内自动清掉。

Magpie 在会话到期前 10 分钟自动续期；续不上时额度卡片显示「已过期」，重新登录即可。

### 安全边界

- 引擎只监听 `127.0.0.1`，所有 `/v1/*` 都要求 `engine.key`；登录进度页只带一个随机 ID，不显示 cookie。
- `accounts.json` 和 `engine.key` 以 0600 写入（Windows 用当前用户目录的 ACL）；cookie 只在引擎、账号自己的浏览器上下文和 muse.ai 之间流动。
- `engine.log` 不记录对话正文或 cookie；错误体和日志里的 Bearer/token/hatch cookie 会脱敏，但上游返回的普通文本仍可能出现在错误里，分享日志前请自己检查一遍。
- 插件不会复用你日常浏览器的登录态；登录窗口用的是临时资料目录，完成后删除。
- 视频文件落在 `media/` 里，只有当前用户可读，但没有任何清理策略：不用的文件请自己删。

## 对话

请求走 OpenAI 兼容的 Chat Completions，流式和非流式都支持。

- 每个账号在浏览器里只开一个页面，一直连着 muse.ai 的虚拟机。每个 Magpie 会话对应 muse.ai 的一个对话，切换会话就在这个页面里跳到对应的对话，不重新加载，约 0.5 秒。
- 同一会话继续聊时回到它的对话，只发最新一条消息。新会话或页面卡住时开新对话，把历史一次发过去；历史超过预算（约 40 万字符、80 轮）时按整轮丢弃最早的对话，保留 system 和最近若干轮，并在开头注明省略了多少条。单轮内的长文本保留首尾，中间注明省略字数。
- 一个账号同时只回答一条（`maxConcurrency: 1`）；按[设置](#设置)里的 `MUSE_WEB_QUEUE_MS` 排队，等满仍忙才返回 429，由 Magpie 换账号。
- 页面提示额度用完（「已用完使用额度」等）时立刻返回 429，不用等首字超时。只看页面自己的提示，模型回答里出现这些字不算。
- 调用方断开或取消时点页面上的停止按钮，结束这一轮；页面留着，下一个请求继续用。
- 流式回答带心跳，长时间没有新增量时发注释帧；中途失败会补 `[DONE]`，同时给出 `stream_interrupted` 错误帧。
- 登录失效返回 401，Magpie 会提示重新登录。
- 错误响应带机器可读的 `error.code`；429/503 还带 `Retry-After`。完整列表见[排查问题](#排查问题)。
- `tool_choice` 为 `required` 或指定工具时，如果模型只回文本，引擎会追加一次 repair 提示；仍不调用则返回 422 `tool_call_not_parsed`。
- 只发文本：消息里的图片、文件换成「[图片]」「[文件]」字样，其余内容照常发送。
- 页面在回答下方显示的“建议回复”按钮不算回答内容。

### 工具调用

muse.ai 的网页没有工具接口，而且它的助手自带云端虚拟机，默认会在自己的虚拟机里执行命令，而不是请求你的电脑。
插件这样处理：

1. 请求带 `tools` 时，把工具列表写进提示词，并明确告诉模型：用户的文件和命令行在用户自己的电脑上，它的虚拟机碰不到；
2. 要求模型把工具调用写成 `tool_call` 代码块，里面是 `{"name": ..., "arguments": ...}`。
   必须用代码块，因为页面会按 Markdown 渲染回答，代码块外的反斜杠、星号和尖括号标签会被改掉；
3. 引擎从回答里解析出调用，只认请求里真有的工具名，作为标准的 `tool_calls` 返回，`finish_reason` 是 `tool_calls`；
4. 工具结果和历史里的工具调用以同样的格式写回提示词。

流式回答里，正文按整行发出；从可能是工具调用的位置起先压住，回答结束后再发剩余正文和 `tool_calls`。

这是靠提示词实现的，不是原生的函数调用：模型偶尔不按格式回答，或者不调用工具，直接让你自己去运行命令。
这时就当成普通文本回答返回。`tool_choice` 为 `none` 时不写工具说明；为 `required` 或指定工具时，提示词会要求模型必须调用。

## 生成视频

muse.ai 的聊天页自己能出视频。插件把它包装成宿主里的一个**工具**，叫 `video`，不属于 Chat Completions 的一部分。

- 参数：`prompt`（必填）、`seconds`（4–30，默认 10）、`aspect`（`16:9`、`9:16`、`4:3`、`3:4`、`1:1`、`21:9`，默认 `16:9`）、`job_id`（给已有任务 id 时只查询，不新建）。
- 能力：文字生成视频，4–30 秒。网页本身也接受参考图（文字/图片→MP4），v1 没有打开这个入口，原因见[不支持](#不支持)。10 秒的成片约 10.8 MB，30 秒可达 50 MB。
- 耗时：渲染 40–120 秒。工具单次最多等约 45 秒，等不到就返回 `job_id` 和一个「仍在渲染」的状态，由宿主拿同一个 `job_id` 再调一次。
- 结果：完成后返回本地 MP4 的绝对路径和引擎地址（`http://127.0.0.1:<端口>/v1/media/<任务 id>`，取文件要带 `engine.key`）。文件存在数据目录的 `media/` 下，不内联进对话。
- 额度：按秒计费，从每周额度里扣。实测一段 10 秒视频约 +3% 周额度；30 秒的成片会明显更多，先看卡片上的余量。
- 接口：`POST /v1/video` 提交，返回 202 和 `{ id, status, poll }`（`poll` 就是 `/v1/video/<id>`）；`GET /v1/video/<id>` 查进度，`GET /v1/media/<id>` 取回 MP4。都要带 `engine.key`，任务总时限由 `MUSE_WEB_VIDEO_TIMEOUT_MS` 控制。
- 占用：渲染期间这个账号被占住（视频和对话共用同一个页面），同一账号的对话请求返回 429 `account_busy`，`Retry-After: 20`。
- 为什么不做成 Chat Completions 的字段：OpenAI 没有视频生成的请求/响应 schema，硬塞字段会让客户端按图片或文本解析出错。工具调用的形态在 Codex、OpenCode 里都能直接拿到本地文件路径。

## 模型

| 模型 | 输入 / 输出 | 上下文 | 工具调用 | 费用 |
|---|---|---|---|---|
| `muse-spark` | 文本 / 文本 | 按 128K 声明，输出 16K | 支持（见上） | 记为 0 |

muse.ai 没有公开上下文上限。按 128K 声明，是为了让客户端在对话过长前自己压缩。

文本对话不单独计价（记为 0）；视频按秒扣每周额度，见[生成视频](#生成视频)。

## 额度卡片

额度取自 muse.ai 自己的「设置 → 使用情况」：引擎在账号的浏览器里开一个临时标签页读取，读完就关。

- **每周**：方案的每周限额用了多少，什么时候重置。
- **额外额度**：额外额度用了多少、还剩多少（例如「剩余 10 亿个词元」）。
- **状态**：`免费版 · 已就绪`，也可能是 `正在回答`，或 `闲置，下一条约需 30 秒唤醒`。

引擎预热后读一次；每次回答结束后最多每 2 分钟读一次；卡片数据超过 30 分钟也会重读。
账号的虚拟机还在预热时读不到数据，2 分钟后再试。浏览器因闲置关掉后，不会为了读额度把它重新打开，卡片显示上一次的读数。

## 速度

- 账号页面已连上时，不管是新会话还是继续旧会话，准备页面约 0.5 秒，首字通常 2～5 秒，主要是 muse.ai 自己生成的时间。
- 只有打开页面时要连 muse.ai 的虚拟机，约 10～20 秒：引擎刚启动、浏览器闲置后被关掉、页面卡住需要重新加载时。
- 闲置超过 60 分钟，引擎会关掉浏览器省资源（`MUSE_WEB_IDLE_MIN` 可调长）。
- Magpie 加载插件时就启动引擎；引擎启动和每次登录后都会预热各账号，第一条消息不用等冷启动。
- 引擎每 30 分钟检查一次：超过 6 小时没被唤醒的账号，会续一次会话并唤醒它的虚拟机。这不计入使用，也不会推迟浏览器的闲置关闭。
- 视频是例外：一次生成 40–120 秒，工具单次只等约 45 秒，其余时间靠 `job_id` 续查。

## 设置

都是可选的环境变量，在启动 Magpie（或自己启动引擎）的环境里设置：

| 变量 | 默认 | 作用 |
|---|---|---|
| `MUSE_WEB_HOME` | macOS `~/Library/Application Support/muse-web`；Windows `%APPDATA%\muse-web`；Linux `$XDG_DATA_HOME/muse-web`（默认 `~/.local/share/muse-web`） | 数据目录：`accounts.json`、`engine.key`、`engine.log`、`media/` 和浏览器配置都在这里 |
| `MUSE_WEB_ENGINE_PORT` | `18611` | 引擎监听端口，只绑 `127.0.0.1` |
| `MUSE_WEB_PROXY` | 未设置时依次用 `https_proxy` 等环境变量、系统代理，都没有就直连 | 代理地址；`direct` 表示强制直连 |
| `MUSE_WEB_BROWSER` | `headless` | 对话窗口形态：`headless`、`hidden`（窗口放到屏幕外）、`show` |
| `MUSE_WEB_CHROME` | 自动查找 Chrome、Edge、Chromium、Brave | 登录和对话默认用的浏览器路径，必须是 Chromium 系；`firefox.exe` 不行。登录时选的浏览器只覆盖那一次登录窗口 |
| `MUSE_WEB_CDP` | 空 | 指纹浏览器的调试地址，例如 `http://127.0.0.1:9222` 或 `ws://127.0.0.1:9222/devtools/browser/…`。设了之后引擎借它登录和对话，不再启动自己的 Chrome，也不会关掉它；插件选项 `cdp` 优先。见[用指纹浏览器登录](#用指纹浏览器登录可选) |
| `MUSE_WEB_SITE` | `https://muse.ai` | 换成别的 muse.ai 兼容站点（测试、镜像） |
| `MUSE_WEB_IDLE_MIN` | `60` | 闲置多少分钟后关浏览器 |
| `MUSE_WEB_PREWARM` | 开启 | 设为 `0` 时不预热 |
| `MUSE_WEB_VERIFY_LOGIN` | 开启 | 设为 `0` 时登录后不发测试消息 |
| `MUSE_WEB_LOGIN_HEADLESS` | 关闭（登录窗口可见） | 设为 `1` 时登录窗口无头；只给自动化测试用，人看不到窗口就没法登录 |
| `MUSE_WEB_QUEUE_MS` | `25000` | 同账号排队上限（毫秒）；`0` 关闭排队，忙时立刻 429 |
| `MUSE_WEB_EARLY_HEADERS_MS` | `5000` | 流式请求最多静默这么久就先回 200 并开始发心跳；这段时间内的失败仍带自己的状态码（401/413/429/503），超过之后才开流，错误码改成流内 `error` 帧 |
| `MUSE_WEB_VIDEO_TIMEOUT_MS` | `360000` | 视频任务从提交到完成的总时限；工具单次只等约 45 秒，其余时间靠 `job_id` 续查 |
| `MUSE_WEB_ACCOUNT` | 空 | 宿主没有账号上下文时，`video` 工具用这个账号（引擎里的账号 ID 或名称）；请求里带 `x-muse-account` 时以请求为准 |
| `MUSE_WEB_PARENT_PID` | 由插件设置 | 插件启动引擎时传入 Magpie 的 pid；该进程退出后引擎自行退出。手动运行 `muse-web-engine` 时为空，不受影响 |

另有 `MUSE_WEB_ENGINE` 和 `MUSE_WEB_ENGINE_KEY`，只在 Connector 版使用，见 [Connector 版](#connector-版)。

## 排查问题

先看数据目录里的 `engine.log`。每条请求一行，带 `x-muse-request-id` 的同一个 id，写明用了哪个账号、页面是复用（`kept`）还是新开（`new`）、是回到旧对话（`back`）还是开新对话（`new-thread`）、发了整段历史还是最新一条、首字用时；
带工具的请求还会写 `tools=2→shell`（请求里有 2 个工具，模型调用了 shell）或 `tools=2→text`（模型直接用文字回答）。

| 现象 | 原因和处理 |
|---|---|
| 启动即报 `WebSocket is not defined` | Node 版本低于 22，换 Node 22+ 或用 Bun |
| 卡片显示「已过期」或请求返回 401 | 会话失效，重新登录该账号 |
| 一直返回 429 | 账号正忙（排队已满），或额度已用完，看卡片上的每周用量 |
| 首字等了很久，提示虚拟机正在预热 | muse.ai 那边的虚拟机还没就绪，稍后再试 |
| 卡片上没有百分比 | 虚拟机还在连接，2 分钟后自动重读 |
| 登录反复不完成，账号数一直是 0 | 默认浏览器里那个页面只是进度。请在另开的 Chromium 窗口里登录，并等引擎确认会话后它自己关掉。看 `engine.log` 有没有 `verify` 或 `warm`；状态页上的错误若是 `/api/session HTTP 403`，是出口地区或代理问题，可试 `MUSE_WEB_PROXY=direct` |
| 报「连不上指纹浏览器」 | `MUSE_WEB_CDP` / 选项 `cdp` 指向的浏览器没开、没加 `--remote-debugging-port`，或端口被别的程序占着。用 `curl http://127.0.0.1:9222/json/version` 确认它答应调试请求；`engine.log` 启动行会写 `browser attached …` |
| 登录失败：「已登录，但账号没有回答测试消息」 | 会话拿到了但对话不通，常见于虚拟机还在预热，稍后重新登录 |
| 账号一个都没了，日志里有 `accounts.json` 相关字样 | 文件损坏，已备份为 `accounts.json.corrupt-<时间戳>` 并重建空库；重新登录，备份留着排查 |
| Agent 说它看不到你的文件，或让你自己运行命令 | 模型这次没按工具格式回答，重试或换种说法；日志里会是 `tools=…→text` |
| 参数没生效 | 看响应头 `x-muse-ignored`，被忽略的参数列在那里 |
| 视频工具只返回 `job_id` | 还在渲染（40–120 秒）；用同一个 `job_id` 再调一次，别重新提交 |
| 视频路径打不开或 404 | 文件在数据目录的 `media/` 下，换了 `MUSE_WEB_HOME` 就找不到旧文件 |
| 连不上 muse.ai | 检查网络，或用 `MUSE_WEB_PROXY` 指定代理 |
| macOS 上点 Chrome 图标没反应，或只弹出 Magpie 的窗口 | 0.7.4 起已修复：引擎改用带独立 bundle ID 的浏览器副本，不再顶替日常 Chrome 的 app 身份。升级后重启 Magpie 即可；`apps/` 里的旧副本会自动清理 |

错误码（响应里的 `error.code`）：

| code | HTTP | 含义 | 处理 |
|---|---|---|---|
| `engine_key_invalid` | 401 | 访问引擎的 key 不对（connector 版的 `MUSE_WEB_ENGINE_KEY` 与 `engine.key` 不一致） | 重读 `engine.key`，或去掉覆盖值 |
| `host_not_allowed` | 421 | 请求的 `Host` 不是 `127.0.0.1`/`localhost`/`[::1]` 加本机端口（DNS rebinding 或手写的反代地址） | 直连引擎端口，别用别的域名指过来 |
| `account_unknown` | 401 | 句柄指向的账号不在引擎里（已移除、或换了数据目录） | 重新登录该账号 |
| `session_expired` | 401 | 会话被 muse.ai 登出 | 重新登录该账号 |
| `account_busy` | 429 | 这个账号正在回答（或正在渲染视频），排队等满了 `MUSE_WEB_QUEUE_MS` | Magpie 换号；`Retry-After: 5`，视频占用时 20 |
| `quota_spent` | 429 | 这个账号额度用完 | 等重置或换号；`Retry-After: 60` |
| `prompt_too_long` | 413 | 页面拒收过长的消息 | 开新会话或减少历史 |
| `unsupported_parameter` | 400 | 请求带了不支持的参数（`n > 1`、`response_format`） | `n` 取 1，去掉 `response_format` |
| `tool_call_not_parsed` | 422 | required/指定工具没有被调用 | 重试，或放宽 `tool_choice` |
| `vm_warming` | 503 | 账号虚拟机还在预热 | 10 秒后重试 |
| `page_unavailable` | 503 | 页面没加载出来，或输入框不见了 | 10 秒后重试 |
| `upstream_timeout` | 503 | 首字或整轮超过时限（心跳只保连接不断，不延长回答时限） | 重试 |
| `send_failed` | 503 | 消息没有发出去 | 重试 |
| `engine_unavailable` | 503 | 引擎没起、端口不对，或正在退出 | 启动引擎，核对 `MUSE_WEB_ENGINE` 与端口 |
| `stream_interrupted` | 流内 `error` 帧 | 流式回答中途失败，之后补 `[DONE]` | 重试该轮 |

请求体层面还有几个：`request_too_large` 413、`invalid_json` 400、`account_missing` 400、`invalid_request` 400，以及视频相关的 `video_unavailable` 503、`video_not_found` 404、`media_not_found` 404。

## 页面脆弱点

下面这些是引擎对网页的全部依赖。muse.ai 改版时按这张表逐项核对；改动只会让对应功能退化，不会静默改掉别的东西。

| 位置 | 现在依赖什么 | 改版后的表现 | 处理方向 |
|---|---|---|---|
| 输入框 | 页面上第一个 `textarea` | 找不到即 `page_unavailable`；能写但不发即 `send_failed` | 换选择器，从 composer 容器里找 |
| 停止按钮 | `[data-testid="hatch-composer-stop-button"]` | 「还在生成」判断失效，回答被提前判定结束；取消时点不到停止 | 同时用按钮文案兜底 |
| 额度进度条 | `[role="progressbar"][aria-valuenow]`，`aria-label` 区分每周/额外 | 卡片没有百分比，或读数错位 | 改从设置页文本解析 |
| 发送按钮容器 | composer 内按精确文案（`发送`/`發送`/`傳送`/`Send`，可带「消息/message」）或 `data-testid` 含 `send`；排除 Stop 与侧栏 | 找不到按钮即 `send_failed`；文案改了会点错 | 先限定容器再上溯，最后才全页兜底 |
| cookie | `hatch_sess`、`hatch_native_auth_device`（必需）；`hatch_vml`（过期时间）；`hatch_gw`（有就保存，不作必需） | 登录卡在「领取会话」直到超时；续期时间读不到 | 按实际下发情况调整必需项 |
| `GET /api/session` | 会话确认与续期；401 判失效，403 提示地区/代理 | 登录验证失败，或 403 被当成地区问题 | 先合并 `Set-Cookie`，再判错误 |
| `/thread/new` | 开新对话 | 新会话失败，只能整段重发历史 | 退回「每轮新开对话」路径 |
| `/thread/<id>` | 回到已有对话（页面路由，不重载） | 复用失效，退化成每轮新开会话（慢，但还能用） | 用 `Page.navigate` 兜底 |
| `[data-testid="chat-video-placeholder"]` | 视频渲染中的占位块 | 判断不出「还在渲染」，把空结果当成失败 | 退回按停止按钮 + 时长判断 |
| `[data-testid="hatch-chat-attachment-presentation-video"]` | 回复里的视频附件容器 | 取不到 MP4，只有文字 | 退回扫气泡里的 `video` 元素 |
| `[data-hatch-media-lightbox] video` | 点开预览里的 `<video>`，拿真实地址 | 拿不到 `blob:` 或 `https` 地址 | 触发一次下载，看 `Network` 里的响应 |
| `blob:` URL | 只在这个浏览器上下文里有效 | 直接外传会打不开；必须先转 data URL 或就近落盘 | 在页面里转，别把 `blob:` 交给调用方 |

## 不支持

- 把图片、文件传给 muse.ai（会降级成「[图片]」「[文件]」占位），以及单独的生图接口。聊天页自己生成的图片和视频会以链接附在回复文字后面。
- `n > 1`：返回 400 `unsupported_parameter`。一个账号一次只回答一条，多候选会同时压垮页面和额度。
- `response_format`（`json_object`、`json_schema`）：返回 400。网页没有结构化输出，硬转出来的 JSON 不可信。
- 视频不走 Chat Completions 的标准字段：OpenAI 没有视频的请求/响应 schema，视频只能经 `video` 工具。也不支持参考图、参考视频和上一段续接——v1 只做文生视频。
- `temperature`、`top_p`、`max_tokens`、`seed` 等采样参数：不生效，名字写在响应头 `x-muse-ignored` 里。`max_tokens` 只是声明，不能真的截断网页输出。
- 用 Firefox 登录：进度页可以开在默认的 Firefox 里，登录窗口不行。
- 账号密码登录：只支持在浏览器窗口里登录。
- Responses、Messages 接口：引擎只提供 Chat Completions，Agent 的其他接口由 Magpie 转换。

## 开发

```sh
npm test    # 插件契约 + 引擎测试；引擎测试用真实无头 Chrome 对着本机的仿 muse.ai 页面
```

需要 Node 22+；低版本会在测试启动阶段就失败。没装浏览器时，用到浏览器的测试会自动跳过。Linux 环境可以用 Docker 跑：

```sh
docker build -t magpie-muse-linux-test test/linux
docker run --rm -v "$PWD:/plugin:ro" -w /plugin magpie-muse-linux-test node --test contract.test.mjs "test/*.test.mjs"
```

代码结构：

| 文件 | 内容 |
|---|---|
| `index.mjs` | Magpie / OpenCode 插件：登录方式、续期、额度卡片、启动引擎 |
| `engine/main.mjs` | 引擎入口：登录后的测试消息、预热、保活、闲置关浏览器 |
| `engine/server.mjs` | 引擎的 HTTP 接口（对话、视频、登录、续期、额度、统计） |
| `engine/muse.mjs` | 浏览器里的 muse.ai 页面操作 |
| `engine/tools.mjs` | 工具调用：提示词和解析 |
| `engine/prompt.mjs` | 把对话历史拼成发到页面的文本 |
| `engine/login.mjs` | 浏览器登录窗口（自开窗口，或读指纹浏览器里已有的会话） |
| `engine/video.mjs` | 聊天页里的视频任务：提交、轮询、取回 MP4 |
| `engine/store.mjs` | 账号存储 |

另外几个文件不含逻辑分支，但改浏览器行为时要动：`engine/cdp.mjs` 是 CDP 封装（含扁平会话），`engine/browser.mjs` 负责查找、启动浏览器以及连上别人开的浏览器（`attachBrowser`、`cdpEndpoint`），`engine/parent.mjs` 看护插件进程。

## 致谢

本仓库是 `magpie-muse-web` 0.7.5 的加固分支，保留原作者 JohnWang（[GitHub](https://github.com/JohnWangggg)）的 MIT 归属，许可证见 [LICENSE](LICENSE)。
页面操作逻辑移植自 [muse2api](https://github.com/czg86389-hub/muse2api)（MIT）。
登录后发测试消息的做法参考了 [magpie-muse2api-plugin](https://github.com/d0nkey8urger-bot/magpie-muse2api-plugin)。

## 声明

这是非官方的社区插件，和 muse.ai、Magpie 都没有关联。它通过 muse.ai 的网页会话工作，
muse.ai 改版后可能失效；请遵守 muse.ai 的服务条款，账号使用风险由使用者自己承担。
视频生成消耗的是同一个每周额度，按秒计费，跑之前先看余量。

## English

A hardened fork of the upstream 0.7.5 release: an unofficial [Magpie](https://github.com/yetone/magpie)
provider for muse.ai. Sign in to each muse.ai account in a browser window; Magpie then chats with
Muse Spark (`muse-web/muse-spark`) through a headless Chrome the plugin's local engine drives,
schedules requests across the accounts, and shows each account's weekly usage on its card.

It requires **Node.js 22+** (or Bun): the engine uses the global `WebSocket` to reach Chrome DevTools,
and Node 20 fails at startup with `WebSocket is not defined`. Tool calls are supported through the
prompt: the model writes them in `tool_call` code blocks, which come back as standard `tool_calls`;
`tool_choice: required` gets one repair turn. Video generation is exposed as a host tool named
`video` (prompt, seconds, aspect, job_id), not as a Chat Completions field, because OpenAI has no
video schema.

Long histories are trimmed by dropping the oldest whole turns (never separating a tool call from its
results) down to roughly 400K characters / 80 turns, keeping the system prompt and the most recent
turns, with an explicit omission note; an over-long single turn keeps its head and tail (70/30) and
says how much was cut. Streaming responses carry SSE keep-alive comments every 10 seconds and a
request id (`x-muse-request-id`); cancelling clicks the
page's stop button instead of reloading. Unsupported parameters (`n > 1`, `response_format`) return
400 `unsupported_parameter`, `stop` is truncated to its first entry, and ignored sampling parameters
are listed in `x-muse-ignored`. Errors carry `error.code`; 429/503 responses carry `Retry-After`.

Install with `magpie plugin add github:nircikt/magpie-muse`, then `magpie plugin login muse-web`.
The connector edition is `magpie-muse-connector` and needs an engine you run yourself.
Set `MUSE_WEB_CDP` (or the plugin option `cdp`) to the debugging address of a fingerprint /
anti-detect browser you already have open (`http://127.0.0.1:9222`, or the `ws://…/devtools/browser/…`
URL its launcher prints) and the engine borrows it: sign-in reads the muse.ai session that browser
already holds, chat runs in its own browser contexts, and the engine neither starts nor closes a
browser of yours — your tabs and their sign-ins are left alone.
Sign-in opens two windows: the system browser shows a local progress page, and a separate
Chrome, Edge, Chromium or Brave window is where you actually sign in. Firefox cannot be that window.
Needs one of those browsers. Text only for chat input. MIT licensed. For the Meta Muse Code API
instead of the web account, see `magpie-muse-auth` (provider `muse`).
