#!/usr/bin/env node
// Engine process. The plugin starts it detached with Magpie's own Bun; `node main.mjs` works too.
// Settings (all optional): MUSE_WEB_HOME, MUSE_WEB_ENGINE_PORT, MUSE_WEB_PROXY, MUSE_WEB_BROWSER
// (headless | hidden | show), MUSE_WEB_CHROME, MUSE_WEB_SITE, MUSE_WEB_IDLE_MIN, MUSE_WEB_CDP
// (debugging address of a fingerprint browser already open: the engine borrows it instead of
// starting its own Chromium and never closes it).
// MUSE_WEB_PARENT_PID is set by the plugin: the engine stops when that process exits.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import path from "node:path"
import { findBrowser } from "./browser.mjs"
import { Logins } from "./login.mjs"
import { AuthError, Muse, QuotaError, redact } from "./muse.mjs"
import { proxiedFetch, resolveProxy } from "./net.mjs"
import { watchParent } from "./parent.mjs"
import { dataDir, engineKey, enginePort } from "./paths.mjs"
import { createServer, VERSION } from "./server.mjs"
import { Store } from "./store.mjs"
import { VideoJobs } from "./video.mjs"

const env = process.env
const dir = dataDir(env)
mkdirSync(dir, { recursive: true })
const logFile = path.join(dir, "engine.log")

function log(line) {
  const text = /^\d{2}:\d{2}:\d{2}/.test(line) ? line : `${new Date().toTimeString().slice(0, 8)} ${line}`
  process.stderr.write(text + "\n")
  try {
    if (statSync(logFile, { throwIfNoEntry: false })?.size > 5 << 20) renameSync(logFile, `${logFile}.1`)
    appendFileSync(logFile, text + "\n")
  } catch {}
}

const masked = (url) => String(url).replace(/\/\/[^@/]+@/, "//***@")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// A new account's VM can still be warming when the test message goes out. Retry that, but not
// a refused session (AuthError) or a spent allowance (QuotaError, still a working sign-in).
async function verifyAccount(account, tries = 3) {
  let last
  for (let i = 0; i < tries; i++) {
    try {
      return await muse.verify(account)
    } catch (err) {
      last = err
      if (err instanceof AuthError || err instanceof QuotaError) throw err
      if (i < tries - 1) await sleep(8_000 * (i + 1))
    }
  }
  throw last
}
const key = engineKey(dir)
const port = enginePort(env)
const site = (env.MUSE_WEB_SITE || "https://muse.ai").replace(/\/+$/, "")
const proxy = resolveProxy(env)
// The sign-in window can leave through its own exit, e.g. a fixed clean US node; chats keep
// using the engine's normal proxy. Empty means the login window follows the normal proxy.
const loginProxy = String(env.MUSE_WEB_LOGIN_PROXY || "").trim()
const loginBrowserProxy = loginProxy || proxy
const fetchImpl = proxiedFetch(proxy)
const executable = findBrowser(env)
const attach = String(env.MUSE_WEB_CDP || "").trim()
const mode = ["headless", "hidden", "show"].includes(env.MUSE_WEB_BROWSER) ? env.MUSE_WEB_BROWSER : "headless"
const idleMs = (Number(env.MUSE_WEB_IDLE_MIN) || 60) * 60_000
const prewarm = env.MUSE_WEB_PREWARM !== "0"
const verifyLogin = env.MUSE_WEB_VERIFY_LOGIN !== "0"
// How often an idle account's sign-in is renewed over HTTP (/api/session, no browser, no VM wake).
const renewMinutes = Math.max(1, Math.floor(Number(env.MUSE_WEB_SESSION_RENEW_MIN) || 30))
const RENEW_EVERY_MS = renewMinutes * 60_000
// A startup prewarm spends a VM wake per account; only one used or created in the last day gets it.
const PREWARM_FRESH_MS = 24 * 3600_000

const store = new Store(path.join(dir, "accounts.json"), {
  // A file a power cut half wrote is renamed aside, not fatal: the engine starts with no accounts
  // and the line below says where the bytes went, so the user knows to sign in again.
  onCorrupt: (file, backup, err) =>
    log(
      `${new Date().toTimeString().slice(0, 8)} accounts.json 读不了（${redact(err.message)}），已改名备份 → ` +
        `${backup || "（改名失败，原文件未动）"}，账号列表从空开始，请重新登录`,
    ),
})
const muse = new Muse({
  site,
  executable,
  appCacheDir: path.join(dir, "apps"),
  profileDir: path.join(dir, "browser"),
  headless: mode === "headless",
  hidden: mode === "hidden",
  proxy,
  attach,
  fetchImpl,
  onCookies: (id, cookies, exp, vm, options) => store.update(id, cookies, exp, vm, options),
  onLost: (why) => log(`${new Date().toTimeString().slice(0, 8)} browser lost (${why}) — a new one starts with the next request`),
})
const logins = new Logins({
  site,
  executable,
  appCacheDir: path.join(dir, "apps"),
  dir: path.join(dir, "login"),
  proxy: loginBrowserProxy,
  attach,
  fetchImpl,
  headless: env.MUSE_WEB_LOGIN_HEADLESS === "1", // tests only: a person has to see the sign-in window
  onDone: async (c, e, label, vm) => {
    const saved = store.add(c, e, label, vm)
    // a refusal cached before this sign-in says nothing about the cookies saved now
    muse.forgetSession(saved.handle)
    // the account's context still holds the cookies of before
    if (saved.again) await muse.closeAccount(saved.handle).catch(() => {})
    woken.set(saved.handle, Date.now())
    store.markWoken(saved.handle)
    // signing in is use: this account is wanted now, whatever its lastUsed said before
    store.touch(saved.handle)
    if (verifyLogin) {
      const t0 = Date.now()
      const at = new Date().toTimeString().slice(0, 8)
      try {
        await verifyAccount(store.get(saved.handle))
        log(`${at} verify account=${saved.handle} ${Date.now() - t0}ms`)
      } catch (err) {
        log(`${at} verify account=${saved.handle} failed reason=${redact(err.message)}`)
        // a used-up account is still a working sign-in
        if (!(err instanceof QuotaError)) {
          if (!saved.again) {
            await muse.closeAccount(saved.handle).catch(() => {})
            store.remove(saved.handle)
          }
          throw new Error(`已登录，但账号没有回答测试消息：${err.message}`)
        }
      }
    }
    if (prewarm) warm([saved.handle])
    return saved
  },
})

// Which accounts the startup prewarm is worth: a wake spends the VM owner's time, so an account
// nobody has touched in the last day waits for its first message instead. Each skip is one line.
function prewarmHandles() {
  const now = Date.now()
  const fresh = []
  for (const handle of store.handles()) {
    const used = store.lastUsedAt(handle)
    if (used && now - used < PREWARM_FRESH_MS) fresh.push(handle)
    else log(`${new Date().toTimeString().slice(0, 8)} warm skipped account=${handle} (idle)`)
  }
  return fresh
}

// All the handles it is given at once: each page spends its ~10 s waiting on its own VM, not on this
// machine, and Magpie may send the first message to any of them. Usage is read after, one at a time.
async function warm(handles) {
  const ready = await Promise.all(handles.map(async (handle) => {
    const account = store.get(handle)
    if (!account) return null
    const t0 = Date.now()
    try {
      await muse.warm(account)
      log(`${new Date().toTimeString().slice(0, 8)} warm account=${handle} ${Date.now() - t0}ms`)
      return account
    } catch (err) {
      log(`${new Date().toTimeString().slice(0, 8)} warm account=${handle} failed reason=${redact(err.message)}`)
      return null
    }
  }))
  for (const account of ready) if (account) await readUsage(account)
}

async function readUsage(account, maxAgeMs = 0) {
  const t0 = Date.now()
  const at = () => new Date().toTimeString().slice(0, 8)
  try {
    const u = await muse.readUsage(account, { maxAgeMs })
    // Someone is looking at this account's meters, which is use: the account stays worth prewarming.
    if (u) store.touch(account.id)
    if (u && u.at >= t0) log(`${at()} usage account=${account.id} ${Date.now() - t0}ms ${u.windows.map((w) => `${w.name}=${w.used}%`).join(" ")}`)
  } catch (err) {
    log(`${at()} usage account=${account.id} failed reason=${redact(err.message)}`)
  }
}

let lastUse = Date.now()
// Video jobs own the account's browser context while they render; the server decides what "busy"
// means, so these three hooks stay empty and the server folds video.active into its own answer.
const video = new VideoJobs({
  muse,
  store,
  dir,
  log,
  // a renderer that never finishes must not keep the account for ever
  renderTimeoutMs: Number(env.MUSE_WEB_VIDEO_TIMEOUT_MS) > 0 ? Number(env.MUSE_WEB_VIDEO_TIMEOUT_MS) : 360_000,
})
const server = createServer({
  muse,
  logins,
  store,
  video,
  key,
  port,
  site,
  attach,
  loginProxy,
  log,
  onActivity: () => { lastUse = Date.now() },
  readUsage,
  onShutdown: () => shutdown("asked to stop"),
})

// One scheduler for the account's sign-in. Every RENEW_EVERY_MS (default 30 minutes, set by
// MUSE_WEB_SESSION_RENEW_MIN) each account gets a cheap HTTP /api/session renewal — no browser,
// no VM wake — which keeps the sign-in fresh and saves rotated cookies. An account nobody has
// woken for 6 hours gets the fuller keep-alive from muse2api 1.6.1 instead: one renewal that also
// wakes its VM. Neither counts as use: lastUsed and the idle clock below don't move.
// The 6-hour timestamp is persisted in accounts.json, so engine restarts no longer postpone the
// VM keep-alive forever. A refusal is logged once per failure streak, not every 30 minutes.
const KEEPALIVE_EVERY_MS = 6 * 3600_000
const woken = new Map(store.handles().map((h) => [h, store.lastWokenAt(h) || Date.now()]))
const sessionBad = new Set()

async function checkOne(handle, wakeVm) {
  const account = store.get(handle)
  if (!account) return
  const dueWake = wakeVm && Date.now() - (woken.get(handle) || 0) >= KEEPALIVE_EVERY_MS
  try {
    if (dueWake) {
      woken.set(handle, Date.now())
      const { vmState } = await muse.keepAlive(account)
      store.markWoken(handle)
      log(`keepalive account=${handle} vm=${vmState || "?"}`)
    } else {
      await muse.sessionState(account, { maxAgeMs: 0 })
    }
    if (sessionBad.delete(handle)) log(`session account=${handle} ok again`)
  } catch (err) {
    if (!sessionBad.has(handle)) {
      sessionBad.add(handle)
      log(`session account=${handle} failed reason=${redact(err.message)}`)
    }
  }
}

// Two accounts at a time: one slow /api/session must not hold every other account's renewal.
async function checkSessions({ wakeVm = false } = {}) {
  const handles = store.handles()
  for (let i = 0; i < handles.length; i += 2) {
    await Promise.all(handles.slice(i, i + 2).map((handle) => checkOne(handle, wakeVm)))
  }
}
setInterval(() => checkSessions({ wakeVm: true }), RENEW_EVERY_MS).unref()

// The browser is the heavy part; let it go when nobody has used the engine for a while.
setInterval(() => {
  if (muse.started && Date.now() - lastUse > idleMs) {
    log(`${new Date().toTimeString().slice(0, 8)} idle — browser closed until the next request`)
    muse.stop()
  }
}, 60_000).unref()

server.on("error", async (err) => {
  if (err.code === "EADDRINUSE") {
    const other = await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.json()).catch(() => null)
    if (other?.engine === "muse-web") {
      log(`another muse-web engine already serves port ${port}; leaving it running`)
      process.exit(0)
    }
    log(`port ${port} is taken by something else; set MUSE_WEB_ENGINE_PORT`)
    process.exit(1)
  }
  log(`engine error: ${err.message}`)
  process.exit(1)
})

server.listen(port, "127.0.0.1", () => {
  log(
    `${new Date().toTimeString().slice(0, 8)} muse-web engine ${VERSION} listening on http://127.0.0.1:${port} · ${store.count()} accounts · ` +
      `browser ${attach ? `attached ${attach}` : executable ? `${path.basename(executable)} (${mode})` : "not found"} · proxy ${masked(proxy)} · data ${dir}`,
  )
  log(`video: ${path.join(dir, "media")}`)
  // A session left from an earlier run is checked before a card asks: five seconds in, so the
  // listening line is written first.
  setTimeout(checkSessions, 5_000).unref()
  if (prewarm && (executable || attach)) warm(prewarmHandles())
})

async function shutdown(why) {
  log(`${new Date().toTimeString().slice(0, 8)} engine stopping (${why})`)
  logins.stopAll()
  // A render still running would hold its account's context open under a browser that is closing.
  try {
    await video.stop()
  } catch {}
  await muse.stop().catch(() => {})
  process.exit(0)
}

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => shutdown(sig))

// Detached so a plugin reload or replacement does not kill it; this stops it when Magpie itself goes.
watchParent(env.MUSE_WEB_PARENT_PID, () => shutdown("Magpie exited"))
