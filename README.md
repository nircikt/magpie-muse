<p align="center"><img src="icon.svg" width="72" height="72" alt=""></p>

# muse

Magpie provider plugin for muse.ai: the web chat as OpenAI-compatible Chat Completions, many
accounts scheduled by Magpie, tool calls through the prompt, and a video tool.

Provider id `muse-web`, model `muse-web/muse-spark`. macOS / Windows / Linux. MIT.

Install:

```powershell
magpie plugin add github:nircikt/magpie-muse
magpie plugin login muse-web
magpie codex muse-web/muse-spark
magpie provider test muse-web
```

Sign in once per muse.ai account; Magpie picks which account answers, moves on when one is busy or
out of quota, and shows each account's weekly usage. The plugin runs a local engine, which needs
Node 22+ (or Bun) and one of Chrome, Edge, Chromium, Brave — unless it borrows a fingerprint
browser. To pin a commit, append `#<sha>` to the spec; to upgrade, `magpie plugin rm muse` and
install the new spec. Back up `~/.config/magpie/plugins.json` before switching.

Borrow a fingerprint browser (no browser of its own, your tabs untouched):

```powershell
magpie plugin options muse '{"cdp":"http://127.0.0.1:9222"}'
magpie plugin options muse off
```

`cdp` is the debugging address of an anti-detect browser you already have open (launch it with
`--remote-debugging-port=9222`): the engine reads the muse.ai sign-in that browser holds and chats
in its own contexts inside it, and never starts or closes a browser of yours. `MUSE_WEB_CDP` sets
the same thing as an env var; the option wins. Without it, the engine opens its own headless Chrome.

Sign-in can use its own exit while chats keep using the normal proxy:

```powershell
magpie plugin options muse '{"loginProxy":"http://127.0.0.1:17890"}'
```

The option (or `MUSE_WEB_LOGIN_PROXY`) is applied only to the browser window opened for sign-in;
`direct` forces that window to connect directly. It has no effect when `cdp` borrows another
browser — set that browser's own proxy instead. Changing it restarts the engine; the old accounts
are kept.

Video is a host tool, `muse_video` (`prompt`, `seconds` 4–30, `aspect`, `job_id`). A render takes
40–120 s; the tool answers with `job_id` after about 45 s, poll it with the same id. Files land in
the engine's data directory under `media/`.

Settings (optional env): `MUSE_WEB_HOME`, `MUSE_WEB_ENGINE_PORT` (18611), `MUSE_WEB_PROXY`, `MUSE_WEB_LOGIN_PROXY`
(`direct` to ignore), `MUSE_WEB_BROWSER` (`headless` | `hidden` | `show`), `MUSE_WEB_CHROME`,
`MUSE_WEB_CDP`, `MUSE_WEB_SITE`, `MUSE_WEB_IDLE_MIN` (60), `MUSE_WEB_QUEUE_MS` (25000),
`MUSE_WEB_VIDEO_TIMEOUT_MS` (360000). Data directory: macOS `~/Library/Application Support/muse-web`,
Windows `%APPDATA%\muse-web`, Linux `~/.local/share/muse-web` — `accounts.json` (account cookies),
`engine.key`, `engine.log`, `media/`.

Development: `npm test` — plugin contract, engine and connector tests; browser tests use a local
stand-in for muse.ai and skip when no Chromium is installed.

Full guide (Chinese): [docs/GUIDE.md](docs/GUIDE.md). License: MIT, see `LICENSE` and `NOTICE`.
