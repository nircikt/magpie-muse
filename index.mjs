import { spawn } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { dataDir, enginePort } from "./engine/paths.mjs"
import { browserOptions } from "./engine/browser.mjs"
import { VERSION } from "./engine/version.mjs"

const PROVIDER = "muse-web"
const MODEL = "muse-spark"
const CONTROL_TIMEOUT_MS = 10_000
const ENGINE_START_MS = 20_000
// the engine's 15 minutes to sign in, then the test message it sends to the new account
const LOGIN_LIMIT_MS = 18 * 60_000
const REFRESH_LEAD_MS = 10 * 60_000
// muse.ai names no limits. These are what one web prompt comfortably holds, so clients
// compact long conversations before the page has to take them.
const CONTEXT_TOKENS = 128_000
const OUTPUT_TOKENS = 16_000
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_MAIN = path.join(HERE, "engine", "main.mjs")
const ICON = (() => {
  try {
    return `data:image/svg+xml;base64,${readFileSync(path.join(HERE, "icon.svg")).toString("base64")}`
  } catch {
    return ""
  }
})()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// An engine at least as new as this plugin is kept: a Magpie that has not reloaded the plugin
// yet must not keep replacing the engine a newer copy of the plugin started.
function current(version) {
  if (!version) return false
  const a = version.split(".").map(Number)
  const b = VERSION.split(".").map(Number)
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  return true
}

function originFrom(value) {
  return String(value).trim().replace(/\/+$/, "").replace(/\/v1$/, "")
}

// A loopback address is this machine; anything else must be https, so the engine key and the
// account handle never cross a network in the clear. One engine shared by several machines is a
// pool of web accounts behind one key, which is why the documented setup keeps it on loopback.
function checkedOrigin(origin) {
  let url
  try {
    url = new URL(origin)
  } catch {
    throw new Error(`引擎地址不是有效的 URL：${origin}`)
  }
  const host = url.hostname.replace(/^\[|\]$/g, "")
  const local = host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host)
  if (!local && url.protocol !== "https:") {
    throw new Error(`引擎地址必须是本机回环（127.0.0.1 / localhost），或者用 https://；不向 ${origin} 明文发送 engine key 和账号句柄`)
  }
  return origin
}

function isOurs(input) {
  const id = input?.model?.providerID || input?.provider?.info?.id || input?.message?.model?.providerID || ""
  return id === PROVIDER || id === `${PROVIDER}-plugin`
}

function handleOf(auth) {
  const value = auth?.type === "api" ? auth.key : auth?.type === "oauth" ? auth.refresh || auth.access : ""
  return typeof value === "string" ? value.trim() : ""
}

function engineHeaders(key, handle) {
  const headers = {}
  if (handle) headers["x-muse-account"] = handle
  if (key) headers.authorization = `Bearer ${key}`
  return headers
}

function structured(windows) {
  if (!Array.isArray(windows)) return []
  // One malformed meter should not throw away the valid ones.
  return windows.filter((item) => {
    return item && typeof item.name === "string" && item.name.trim() !== "" && typeof item.used === "number" && item.used >= 0 && item.used <= 100
  })
}

// Connection failures that mean the request never reached the engine: only those are worth a second
// attempt. A reset or a timeout may have arrived after the engine read the body.
const NEVER_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"])
function neverSent(err) {
  for (let at = err, depth = 0; at && depth < 4; at = at.cause, depth++) {
    if (NEVER_SENT.has(at.code)) return true
    if (Array.isArray(at.errors) && at.errors.some((e) => NEVER_SENT.has(e?.code))) return true
  }
  return false
}

// A body that is not a string cannot be sent a second time: the stream behind it was already read by
// the first attempt, and the retry's own failure ("body already used") would hide the failure that
// actually stopped the first attempt. The original error keeps its type and extra fields (signIn).
function cannotResend(err) {
  const message = `${err instanceof Error ? err.message : String(err)}（请求体是流，不能重发）`
  if (!(err instanceof Error)) return new Error(message, { cause: err })
  try {
    err.message = message
    return err
  } catch {
    return new Error(message, { cause: err })
  }
}

const VIDEO_ASPECTS = ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"]
// A tool call gets the host's 55 s; the plugin stops at 45 s and hands back the job id instead.
const VIDEO_WAIT_MS = 45_000
const VIDEO_POLL_MS = 1500
const VIDEO_CALL_MS = 12_000

function numberOf(...values) {
  for (const value of values) if (Number.isFinite(value)) return value
  return null
}

// A tool argument can arrive as null or "" (Number(null) is 0), which must mean "the default".
function secondsOf(value) {
  if (value === undefined || value === null || value === "") return 10
  const n = Math.round(Number(value))
  return Number.isFinite(n) ? Math.min(30, Math.max(4, n)) : 10
}

function sizeOf(file) {
  if (!file) return null
  try {
    return statSync(file).size
  } catch {
    return null
  }
}

function reasonOf(err) {
  const code = err?.cause?.code || err?.code || ""
  const message = String(err?.cause?.message || err?.message || err || "")
  return code && !message.includes(code) ? `${code} ${message}`.trim() : message || code || "unknown"
}

// The host's cancel signal and this call's own timeout, whichever ends first. A hung engine must not
// eat the whole budget, and a runtime without AbortSignal.any keeps the cancel signal only.
function withinBudget(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  if (!signal) return timeout
  return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : signal
}

// A tool call is handed no getAuth(), so the account handle is resolved here: the plugin option or
// MUSE_WEB_ACCOUNT first, then the host's own credential store, which keeps a plugin's accounts under
// its provider id (the id alone, or id#label when there is more than one).
function storedHandle() {
  try {
    const file = path.join(os.homedir(), ".config", "magpie", "plugin-auth.json")
    if (!existsSync(file)) return ""
    const all = JSON.parse(readFileSync(file, "utf8"))
    const names = Object.keys(all && typeof all === "object" ? all : {}).filter((name) => name === PROVIDER || name.startsWith(`${PROVIDER}#`))
    names.sort((a, b) => (a === PROVIDER ? -1 : b === PROVIDER ? 1 : a.localeCompare(b)))
    for (const name of names) {
      const handle = handleOf(all[name])
      if (handle) return handle
    }
  } catch {}
  return ""
}

async function toolHandle(input, opt) {
  const own = String(opt?.account ?? "").trim() || String(process.env.MUSE_WEB_ACCOUNT ?? "").trim()
  if (own) return own
  try {
    const get = input?.auth?.get
    if (typeof get === "function") {
      const handle = handleOf(await get())
      if (handle) return handle
    }
  } catch {}
  return storedHandle()
}

export const MuseWebPlugin = async (_input, options) => {
  const opt = options && typeof options === "object" ? options : {}
  // A fingerprint browser already open on this machine (its debugging address, e.g.
  // "http://127.0.0.1:9222"): the engine borrows it for sign-in and chat instead of starting
  // its own Chromium, and never closes it. Plugin option "cdp" wins over MUSE_WEB_CDP.
  const attach = String(opt.cdp ?? process.env.MUSE_WEB_CDP ?? "").trim()
  // Sign-in window only: a separate proxy (e.g. a fixed clean US exit) for the login page; chats
  // keep the engine's normal proxy. Empty follows the normal proxy. Ignored when cdp is borrowed.
  const loginProxy = String(opt.loginProxy ?? process.env.MUSE_WEB_LOGIN_PROXY ?? "").trim()
  // An engine named in options or MUSE_WEB_ENGINE is run by someone else; otherwise the plugin runs its own.
  const external = () => Boolean(opt.engine || process.env.MUSE_WEB_ENGINE)
  const engineOrigin = () => checkedOrigin(originFrom(opt.engine || process.env.MUSE_WEB_ENGINE || `http://127.0.0.1:${enginePort()}`))
  const engineBaseURL = () => `${engineOrigin()}/v1`
  const engineKey = () => {
    const own = String(opt.key ?? process.env.MUSE_WEB_ENGINE_KEY ?? "").trim()
    if (own || external()) return own
    const file = path.join(dataDir(), "engine.key")
    return existsSync(file) ? readFileSync(file, "utf8").trim() : ""
  }

  // The running engine's version and the browser it borrows, or null when nothing of ours answers.
  async function running() {
    try {
      const res = await fetch(`${engineOrigin()}/v1/health`, { signal: AbortSignal.timeout(1500) })
      const body = res.ok ? await res.json() : null
      return body?.engine === "muse-web"
        ? { version: String(body.version || "?"), attach: String(body.attach || ""), loginProxy: String(body.loginProxy || "") }
        : null
    } catch {
      return null
    }
  }

  async function retire() {
    // A refused shutdown (a key this engine does not know) is otherwise invisible: the new engine
    // then finds the port taken and the plugin reports "engine unreachable" twenty seconds later.
    try {
      const res = await fetch(`${engineOrigin()}/v1/shutdown`, {
        method: "POST",
        headers: engineHeaders(engineKey(), ""),
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      })
      if (!res.ok) console.error(`muse-web: the old engine refused to stop (HTTP ${res.status}); it may keep the port`)
    } catch (err) {
      console.error(`muse-web: could not ask the old engine to stop: ${err.message}`)
    }
    const end = Date.now() + 8000
    let alive = await running()
    while (alive && Date.now() < end) {
      await sleep(250)
      alive = await running()
    }
    if (alive) console.error("muse-web: the old engine still answers after 8 s; starting anyway")
  }

  let starting = null
  let checkedAt = 0
  // Makes sure the bundled engine answers, starting it with this runtime (Magpie's Bun) if needed.
  function ensureEngine({ force = false } = {}) {
    if (external()) return Promise.resolve(true)
    if (!force && Date.now() - checkedAt < 30_000) return Promise.resolve(true)
    starting ??= (async () => {
      const run = await running()
      if (run && current(run.version) && run.attach === attach && run.loginProxy === loginProxy) return true
      // An engine left from an older plugin version, or one that borrows a different browser,
      // is replaced; same data dir, same accounts.
      if (run) await retire()
      const child = spawn(process.execPath, [ENGINE_MAIN], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: { ...process.env, NODE_USE_ENV_PROXY: "1", MUSE_WEB_PARENT_PID: String(process.pid), MUSE_WEB_CDP: attach, MUSE_WEB_LOGIN_PROXY: loginProxy },
      })
      child.on("error", () => {})
      child.unref()
      const end = Date.now() + ENGINE_START_MS
      while (Date.now() < end) {
        await sleep(300)
        const now = await running()
        if (now && current(now.version) && now.attach === attach && now.loginProxy === loginProxy) return true
      }
      return false
    })().then((ok) => {
      if (ok) checkedAt = Date.now()
      return ok
      // A start that throws must not pin every later call to the same rejection.
    }).finally(() => { starting = null })
    return starting
  }

  // Returns null when the engine is down or silent, so callers never mistake that for a refused sign-in.
  async function control(pathname, method, handle, payload) {
    if (!(await ensureEngine())) return null
    const origin = engineOrigin()
    const headers = engineHeaders(engineKey(), handle)
    if (payload !== undefined) headers["content-type"] = "application/json"
    try {
      return await fetch(`${origin}${pathname}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
      })
    } catch {
      checkedAt = 0
      return null
    }
  }

  async function browserLogin(inputs = {}) {
    const browser = typeof inputs?.browser === "string" ? inputs.browser.trim() : ""
    const res = await control("/v1/login", "POST", "", browser && !attach ? { browser } : undefined)
    if (!res?.ok) throw new Error(res ? `muse-web 引擎没能开始登录（HTTP ${res.status}）` : "muse-web 引擎没有启动；日志在数据目录的 engine.log")
    const { id, url } = await res.json()
    return {
      url,
      instructions: attach
        ? `已连接指纹浏览器（${attach}）。若里面已登录 muse.ai，会自动读取会话；没登录的话，请在该浏览器新开的 muse.ai 标签页里登录。登录完成后你的浏览器和标签页都不会被关闭，引擎再发一条测试消息确认账号能回答。`
        : "在弹出的浏览器窗口里登录 muse.ai。登录后窗口会自动关闭，引擎再发一条测试消息，账号能回答才算登录成功。",
      method: "auto",
      async callback() {
        const end = Date.now() + LOGIN_LIMIT_MS
        while (Date.now() < end) {
          await sleep(1500)
          const poll = await control(`/v1/login/${id}`, "GET", "")
          if (!poll) continue
          if (!poll.ok) return { type: "failed", error: `muse-web 登录状态读不到（HTTP ${poll.status}）` }
          const state = await poll.json()
          if (state.status === "done") {
            const expires = Number.isFinite(state.expires) ? state.expires : Date.now() + 86_400_000
            return {
              type: "success",
              refresh: state.handle,
              access: state.handle,
              expires,
              ...(state.label ? { accountId: state.label } : {}),
              ...(state.label?.includes("@") ? { email: state.label } : {}),
            }
          }
          if (state.status === "failed") return { type: "failed", error: `muse.ai 登录：${state.error || "没有完成"}` }
        }
        return { type: "failed", error: "muse.ai 登录：没有在时限内完成" }
      },
    }
  }

  // Start (and so pre-warm) the engine as soon as Magpie loads the plugin, not at the first message.
  if (!external()) ensureEngine().catch(() => {})

  // An engine someone else runs may be on another machine, so its browsers are not ours to list;
  // a fingerprint browser is the only browser involved, so there is nothing to choose either.
  const browsers = external() || attach ? [] : browserOptions()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: "Muse Web",
        npm: "@ai-sdk/openai-compatible",
        api: engineBaseURL(),
        ...was,
        models: {
          // Text in, text out through the web chat; images and files never reach the page.
          // Tools are told in the prompt and the model's <tool_call> tags come back as tool calls.
          [MODEL]: {
            name: "Muse Spark",
            reasoning: false,
            attachment: false,
            tool_call: true,
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: CONTEXT_TOKENS, output: OUTPUT_TOKENS },
            cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
          },
          ...(was.models ?? {}),
        },
      }
    },

    auth: {
      provider: PROVIDER,
      maxConcurrency: 1,
      ...(ICON ? { icon: ICON } : {}),
      // magpie renews the sign-in this long before it ends, through refresh() below
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "oauth",
          label: "muse.ai（浏览器登录）",
          // Only a local engine can use a path from this machine; an external one keeps its own default.
          ...(browsers.length ? { prompts: [{ type: "select", key: "browser", message: "用哪个浏览器登录 muse.ai？（只列本机已装的 Chromium 系）", options: browsers }] } : {}),
          authorize: browserLogin,
        },
        { type: "api", label: "引擎账号 ID（高级：配合自己运行的引擎）", placeholder: "muse-xxxxxxxxxxxx" },
      ],
      async refresh(auth) {
        const handle = handleOf(auth)
        if (!handle) throw Object.assign(new Error("muse-web account has no engine handle"), { signIn: "expired" })
        const res = await control("/v1/session/refresh", "POST", handle)
        if (!res) throw new Error("engine unreachable")
        if (res.status === 401) throw Object.assign(new Error("session refused"), { signIn: "expired" })
        if (!res.ok) throw new Error("session refresh unavailable")
        const body = await res.json()
        // muse.ai does not always expose a cookie expiry. Keep the account usable with the old
        // deadline when it is still in the future, otherwise give it a day and try again later.
        const expires = Number.isFinite(body.expires)
          ? body.expires
          : Number.isFinite(auth?.expires) && auth.expires > Date.now()
            ? auth.expires
            : Date.now() + 86_400_000
        return auth?.type === "oauth" ? { access: handle, refresh: handle, expires } : { expires }
      },
      async usage(getAuth) {
        const handle = handleOf(await getAuth())
        if (!handle) return { error: "muse-web account has no engine handle", signIn: "expired" }
        const res = await control("/v1/usage", "GET", handle)
        if (!res) return { error: "engine unreachable" }
        if (res.status === 401) return { error: "session refused", signIn: "expired" }
        let body = {}
        try {
          body = await res.json()
        } catch {
          body = {}
        }
        if (!res.ok) return { error: "usage unavailable" }
        const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")
        const card = {
          ...(text(body.plan) ? { plan: text(body.plan) } : {}),
          ...(text(body.user) ? { user: text(body.user) } : {}),
          ...(text(body.until) ? { until: text(body.until) } : {}),
        }
        const windows = structured(body.windows)
        const asOf = Number.isFinite(body.asOf) && body.asOf > 0 ? body.asOf : 0
        const stale = body.stale === true
        // A cached reading is still shown when its VM cannot be read right now, but it says since
        // when: meters without a time read like live numbers.
        if (stale && card.plan && asOf) {
          card.plan = `${card.plan} · 额度读于 ${new Date(asOf).toLocaleTimeString("sv-SE", { hour12: false })}`
        }
        const freshness = { ...(asOf ? { asOf } : {}), ...(stale ? { stale: true } : {}) }
        // No quota to show is not an error when the engine described the account.
        if (windows.length || card.plan) return { ...card, windows, ...freshness, signIn: "kept" }
        return { error: text(body.error) || "no structured quota" }
      },
      async loader(getAuth) {
        return {
          baseURL: engineBaseURL(),
          async fetch(input, init) {
            const auth = await getAuth()
            const handle = handleOf(auth)
            if (!handle) throw Object.assign(new Error("muse-web account has no engine handle"), { signIn: "expired" })
            const incoming = new Headers(init?.headers)
            const send = async () => {
              await ensureEngine()
              const headers = new Headers(engineHeaders(engineKey(), handle))
              for (const name of ["content-type", "accept", "x-muse-session"]) {
                const value = incoming.get(name)
                if (value) headers.set(name, value)
              }
              return fetch(input, { method: init?.method, headers, body: init?.body, signal: init?.signal })
            }
            let res
            try {
              res = await send()
            } catch (err) {
              // The engine may have been stopped or crashed since the last check; start it and try once more.
              // A retry starts the request over, so it is only safe when the body can be sent again: nothing,
              // or a string. A stream is already spent, so the original error is what the caller gets.
              if (external() || init?.signal?.aborted) throw err
              const body = init?.body
              if (!(body == null || typeof body === "string")) throw cannotResend(err)
              // A request that was already on the wire is not retried: the engine may have started
              // answering it, and a second copy would be appended to the same thread.
              if (!neverSent(err)) throw err
              if (!(await ensureEngine({ force: true }))) throw err
              res = await send()
            }
            const out = new Headers(res.headers)
            out.delete("content-length")
            if (res.status === 401) out.set("x-magpie-sign-in", "expired")
            else if (res.ok) out.set("x-magpie-sign-in", "kept")
            return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
          },
        }
      },
    },

    "chat.headers": async (input, output) => {
      if (!isOurs(input)) return
      if (input.sessionID) output.headers["x-muse-session"] = input.sessionID
    },

    // The engine renders in the very page a chat uses, so a job holds the account until it ends: a
    // call starts it or asks about it, and a job still rendering comes back as its id.
    tool: {
      video: {
        description: "用 muse.ai 网页生成视频（4–30 秒，MP4）。会占用账号直到渲染完成；一次调用最多等 45 秒，超时返回 job id，再用同一个工具查。",
        args: {
          type: "object",
          properties: {
            prompt: { type: "string", description: "画面描述：主体、场景、动作、镜头；可写台词" },
            seconds: { type: "integer", minimum: 4, maximum: 30, description: "时长（秒），默认 10" },
            aspect: { type: "string", enum: ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"], description: "画面比例，默认 16:9" },
            job_id: { type: "string", description: "已有任务 id：只查询，不新建" },
          },
          required: [],
        },
        async execute(args = {}, ctx = {}) {
          const asked = args && typeof args === "object" ? args : {}
          // ctx.abort is the host's 55 s budget; ctx.signal is the same cancel in older builds.
          const signal = ctx?.abort instanceof AbortSignal ? ctx.abort : ctx?.signal instanceof AbortSignal ? ctx.signal : null
          const handle = await toolHandle(_input, opt)
          if (!handle) return "未登录：请先在 Magpie 里登录 muse.ai（也可以用 MUSE_WEB_ACCOUNT 或插件的 account 选项给引擎账号 ID）"
          if (!(await ensureEngine())) return "引擎不可达：muse-web 引擎没有启动；日志在数据目录的 engine.log"
          const origin = engineOrigin()
          const started = Date.now()
          const running = (id) => `视频还在渲染（job ${id}，已 ${Math.round((Date.now() - started) / 1000)}s）。用同一工具带 job_id=${id} 再查。`

          // One engine call: its body, or the reason there is none (worded by the caller, not here).
          async function ask(method, pathname, payload) {
            const headers = new Headers(engineHeaders(engineKey(), handle))
            const init = { method, headers, signal: withinBudget(signal, VIDEO_CALL_MS) }
            if (payload !== undefined) {
              headers.set("content-type", "application/json")
              init.body = JSON.stringify(payload)
            }
            let res
            try {
              res = await fetch(`${origin}${pathname}`, init)
            } catch (err) {
              return { unreachable: reasonOf(err) }
            }
            let body = {}
            try {
              body = await res.json()
            } catch {
              body = {}
            }
            if (!res.ok) {
              // the engine words its errors as {error:{message,code}}, a proxy may pass a bare string
              const why = typeof body?.error === "object" ? body.error?.message || body.error?.code : body?.error
              return { refused: `HTTP ${res.status}${why ? ` ${why}` : ""}` }
            }
            return { body }
          }

          // A job's state in the tool's own words; anything still working says so with its id.
          function view(body, id) {
            const status = String(body?.status || "").toLowerCase()
            if (status === "done" || status === "succeeded" || status === "completed") {
              const file = String(body?.result?.path || "")
              const urlPath = String(body?.result?.urlPath || "")
              const bytes = numberOf(body?.result?.bytes, body?.bytes, sizeOf(file))
              const seconds = numberOf(body?.result?.seconds, body?.seconds) ?? (asked.seconds === undefined ? "?" : secondsOf(asked.seconds))
              return [
                `视频已生成：${file}（${bytes ?? "?"} 字节，${seconds}s）`,
                `本地路径：${file}`,
                `引擎地址：${origin}${urlPath}`,
              ].join("\n")
            }
            if (status === "failed" || status === "error" || status === "cancelled" || status === "canceled") {
              const why = typeof body?.error === "object"
                ? body.error?.message || body.error?.code || `状态 ${status}`
                : String(body?.error || body?.result?.error || body?.message || `状态 ${status}`)
              return `视频生成失败：${why}`
            }
            return running(id)
          }

          let id = String(asked.job_id || "").trim()
          let pathname = id ? `/v1/video/${encodeURIComponent(id)}` : ""
          if (!id) {
            const prompt = String(asked.prompt || "").trim()
            if (!prompt) return "缺少 prompt：先写画面（主体、场景、动作、镜头），或带 job_id 查询已有任务"
            const payload = { prompt, seconds: secondsOf(asked.seconds), aspect: VIDEO_ASPECTS.includes(asked.aspect) ? asked.aspect : "16:9" }
            const made = await ask("POST", "/v1/video", payload)
            if (made.unreachable) return `引擎不可达：${made.unreachable}`
            if (made.refused) return `视频生成失败：${made.refused}`
            id = String(made.body?.id || "").trim()
            if (!id) return "视频生成失败：引擎没有给出任务 id"
            pathname = typeof made.body?.poll === "string" && made.body.poll.startsWith("/") ? made.body.poll : `/v1/video/${encodeURIComponent(id)}`
            const first = view(made.body ?? {}, id)
            if (!first.startsWith("视频还在渲染")) return first
          }

          // Stop before the host's budget runs out, and hand back the id so the next call can ask again.
          while (Date.now() - started < VIDEO_WAIT_MS) {
            if (signal?.aborted) break
            await sleep(VIDEO_POLL_MS)
            const read = await ask("GET", pathname)
            if (read.unreachable) return `引擎不可达：${read.unreachable}`
            if (read.refused) return `视频生成失败：读不到任务状态（${read.refused}）`
            const text = view(read.body ?? {}, id)
            if (!text.startsWith("视频还在渲染")) return text
          }
          return running(id)
        },
      },
    },
  }
}
