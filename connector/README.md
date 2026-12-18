<p align="center"><img src="icon.svg" width="72" height="72" alt=""></p>

<h1 align="center">magpie-muse-connector</h1>

<p align="center">
  把 <a href="https://muse.ai">muse.ai</a> 接进 <a href="https://github.com/yetone/magpie">Magpie</a> 的
  <b>connector 版</b>：它不启动浏览器、不读 cookie、不 spawn 进程，只连接你自己运行的
  <code>muse-web</code> 引擎。
</p>

<p align="center">
  Provider id：<code>muse-web</code> · 模型：<code>muse-web/muse-spark</code> · 引擎需另行运行 · MIT
</p>

---

## 和完整版怎么选

| | 本 connector | [magpie-muse](https://github.com/nircikt/magpie-muse) 完整版 |
|---|---|---|
| 引擎 | 你另行运行 | 插件自带，随 Magpie 启停 |
| 浏览器 | 引擎打开 | 引擎打开 |
| 读 cookie | 不读；cookie 在引擎自己的数据目录 | 引擎通过 CDP 读取并保存 |
| 启动进程 | 不启动 | 启动引擎和 Chrome |
| 安装 | npm 包 + 一个运行中的引擎 | 一个包，开箱即用 |
| 适合 | 引擎和 Magpie 在同一台机器上，只经本机回环连接；社区市场收录 | 只想在 Magpie 里点一下就用 |

两者使用同一个 provider id `muse-web`，**不要同时安装**。

## 先运行引擎

引擎和完整版是同一份代码（`magpie-muse`），从 npm 装固定版本，不追分支：

```sh
npm i -g github:nircikt/magpie-muse   # 换版本时改 commit
muse-web-engine
```

**引擎需要 Node.js 22 或更新**（或 Bun）。它用全局 `WebSocket` 连 Chrome DevTools，Node 20 及更早会在启动时直接报 `WebSocket is not defined` 并退出；connector 这边只会看到连不上引擎。connector 自己跑在 Magpie 的运行时里，不需要另装 Node。

`muse-web-engine` 由引擎包提供（就是 `engine/main.mjs`）。启动后它会打印监听地址和数据目录。默认：

```text
http://127.0.0.1:18611
```

`engine.key` 在数据目录里：

| 系统 | 文件 |
|---|---|
| macOS | `~/Library/Application Support/muse-web/engine.key` |
| Windows | `%APPDATA%\muse-web\engine.key` |
| Linux | `$XDG_DATA_HOME/muse-web/engine.key`，默认 `~/.local/share/muse-web/engine.key` |

引擎本来只监听 `127.0.0.1`。`MUSE_WEB_ENGINE` 也可以指向别的机器，但那时必须用 `https://`：
明文 HTTP 只允许回环地址，connector 会拒绝连接非回环的明文地址，engine key 和账号句柄不会明文过网。
把同一个引擎分给多台机器或多个 Magpie 实例，等于把多个网页账号放进一个账号池，不建议这样做。

## 安装和配置

```sh
magpie plugin add magpie-muse-connector

export MUSE_WEB_ENGINE=http://127.0.0.1:18611
export MUSE_WEB_ENGINE_KEY="$(cat "$HOME/Library/Application Support/muse-web/engine.key")"   # macOS
# Linux:   "$(cat "$HOME/.local/share/muse-web/engine.key")"
# Windows: 从 %APPDATA%\muse-web\engine.key 读取

magpie plugin login muse-web
```

也可以在 Magpie 的插件选项里设置 `engine` 和 `key`，它们的优先级高于环境变量。

## 两种登录方式

1. **在已运行的引擎里登录 muse.ai**：connector 调用引擎的 `POST /v1/login`，引擎打开一个浏览器窗口；
   你在窗口里登录，引擎验证账号能回答后把账号 ID 返回给 Magpie。connector 自己不打开浏览器、不读 cookie。
2. **引擎账号 ID**：引擎里已经有账号时，先列出来：

   ```sh
   curl -s -H "Authorization: Bearer $MUSE_WEB_ENGINE_KEY" \
     http://127.0.0.1:18611/v1/accounts
   ```

   把返回的 `id`（`muse-...`）粘贴到登录提示里。

## 它会做什么

- 每个账号在 Magpie 里是一个独立的 auth；Magpie 负责选号、换号、并发和额度卡片。
- 请求走 `POST /v1/chat/completions`，流式/非流式、工具调用、参数守卫、历史裁剪、`tool_choice` repair
  都由引擎负责，connector 只做转发。
- 会话 ID 通过 `x-muse-session` 传给引擎，`x-muse-account` 指定账号，`Authorization` 带 `engine.key`。
- 引擎返回 401/429/503 时，connector 把响应的 `x-magpie-sign-in` 和 `error.code` / `Retry-After` 原样交给 Magpie。
- 引擎的 `x-muse-request-id` 会保留在响应里，排查时按同一个 id 去引擎日志里对照。

## 它不会做什么

- **不启动任何浏览器**，也不启动 `engine/main.mjs`：引擎要你自己起。这是它和完整版的唯一实质区别。
- 不读取 `accounts.json`、不读取 cookie，也不把 cookie 写进 Magpie。
- 引擎没运行时不会自动拉起；请求会返回 503 `engine_unavailable`，先去启动引擎。
- 不下载、不保存视频：`video` 工具由引擎执行，成片落在引擎数据目录的 `media/`，connector 只把路径交给宿主。
- 不提供图片输入、生图接口；这些能力仍由引擎和 muse.ai 网页决定。

## 排查

| 现象 | 处理 |
|---|---|
| `muse-web 引擎没有响应` / `engine_unavailable` | 启动 `muse-web-engine`，确认 `MUSE_WEB_ENGINE` 地址和端口 |
| 引擎启动即报 `WebSocket is not defined` | Node 版本低于 22，换 Node 22+ 或改用 Bun 跑引擎 |
| `引擎地址必须是本机回环` | 非回环的 `MUSE_WEB_ENGINE` 改成了明文 `http://`；换成 `https://` 或改回 `127.0.0.1` |
| `engine_key_invalid` / 401 | `MUSE_WEB_ENGINE_KEY` 与数据目录里的 `engine.key` 不一致 |
| `account_unknown` / `session_expired` | 账号 ID 过期或引擎里已移除，重新登录 |
| `account_busy` / `quota_spent` | 引擎返回的 429；Magpie 会换号或等重置 |
| 所有账号都不可用 | 在引擎里重新登录；引擎日志在数据目录的 `engine.log` |

## English

A connector edition of `magpie-muse`: it talks to a `muse-web` engine you run yourself. It never
starts a browser, never reads cookie files and never spawns a process — the only thing you add on the
Magpie side is a client for an engine that is already running.

The engine needs **Node.js 22+** (or Bun), because it uses the global `WebSocket` for Chrome DevTools;
Node 20 exits at startup with `WebSocket is not defined`, and the connector then simply reports that the
engine is unreachable. Install the engine at a pinned version and run it:

```sh
npm i -g github:nircikt/magpie-muse
muse-web-engine
```

then set `MUSE_WEB_ENGINE` and `MUSE_WEB_ENGINE_KEY`, `magpie plugin add magpie-muse-connector` and
`magpie plugin login muse-web`. The address is loopback by default; an engine on another machine must be
`https://`, because plain HTTP is only accepted on loopback and the engine key and account handle are
never sent over the network in the clear. Use the full edition if you want the bundled engine. Same
provider id (`muse-web`), so install one, not both.

## 致谢

connector 和完整版共享同一套引擎协议；引擎与页面操作来自上游 `magpie-muse-web` 0.7.5 的加固分支，
原作者 JohnWang 的 MIT 归属保留在 `LICENSE` 中。页面操作、会话续期和额度解析移植自
[muse2api](https://github.com/czg86389-hub/muse2api)（MIT）。
