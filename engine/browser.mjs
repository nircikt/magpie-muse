// Find and start a Chromium-family browser on macOS, Windows or Linux.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync } from "node:fs"
import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import path from "node:path"
import { CDP, httpJSON } from "./cdp.mjs"
import { isolateApp, realAppBundle } from "./macos-app.mjs"

export function browserCandidates(platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    const apps = [
      ["Google Chrome", "Google Chrome"],
      ["Microsoft Edge", "Microsoft Edge"],
      ["Chromium", "Chromium"],
      ["Brave Browser", "Brave Browser"],
    ]
    const roots = ["/Applications", path.join(env.HOME || "", "Applications")]
    return roots.flatMap((root) => apps.map(([app, bin]) => path.join(root, `${app}.app`, "Contents", "MacOS", bin)))
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean)
    const rels = [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["Chromium", "Application", "chrome.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
    ]
    return rels.flatMap((rel) => roots.map((root) => path.win32.join(root, ...rel)))
  }
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave-browser"]
  const dirs = (env.PATH || "/usr/bin:/usr/local/bin").split(path.delimiter).concat(["/usr/bin", "/snap/bin", "/opt/google/chrome"])
  return [...new Set(dirs)].flatMap((dir) => names.map((name) => path.join(dir, name))).concat(["/opt/google/chrome/chrome"])
}

export function findBrowser(env = process.env, platform = process.platform, exists = existsSync) {
  const own = (env.MUSE_WEB_CHROME || "").trim()
  if (own) return exists(own) ? own : null
  return browserCandidates(platform, env).find((p) => exists(p)) ?? null
}

// The name a person recognizes for a browser executable, used in the sign-in choices.
function browserName(file) {
  const lower = file.toLowerCase()
  // Linux ships the binary as microsoft-edge / microsoft-edge-stable, Windows as msedge.exe,
  // macOS as "Microsoft Edge.app/…/Microsoft Edge".
  if (lower.includes("msedge") || lower.includes("microsoft-edge") || lower.includes("microsoft edge")) return "Microsoft Edge"
  if (lower.includes("brave")) return "Brave"
  if (lower.includes("chromium")) return "Chromium"
  return "Google Chrome"
}

// The sign-in prompt's choices: only browsers that are actually installed, one entry per browser.
// MUSE_WEB_CHROME comes first when it points at an installed file, since the engine would have
// picked it by itself; choosing an entry overrides that default for this sign-in only.
export function browserOptions(env = process.env, platform = process.platform, exists = existsSync) {
  const out = []
  const seen = new Set()
  // One entry per browser, not per path: one Linux install offers google-chrome,
  // google-chrome-stable and /opt/google/chrome/chrome for the same Chrome, and a person
  // choosing at sign-in wants to see each browser once.
  const add = (file, name, label = name) => {
    if (seen.has(name)) return
    seen.add(name)
    out.push({ label, value: file })
  }
  const own = (env.MUSE_WEB_CHROME || "").trim()
  if (own && exists(own)) add(own, browserName(own), `MUSE_WEB_CHROME（${browserName(own)}）`)
  for (const file of browserCandidates(platform, env)) {
    if (exists(file)) add(file, browserName(file))
  }
  return out
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

// proxy: "" leaves the browser on the system's own setting, "direct" ignores it, a URL forces it.
// hidden: a real window placed off-screen, for sites that treat headless differently.
export function browserArgs({ port, profileDir, headless, hidden = false, proxy, url = "about:blank" }) {
  const args = [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    "--remote-allow-origins=*",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    // Each engine browser starts on a new profile; without these Chrome downloads its components
    // and on-device models (about 100 MB) into every one of them.
    "--disable-component-update",
    "--disable-features=OptimizationGuideModelDownloading,OptimizationHintsFetching,OptimizationTargetPrediction,OptimizationHints,Translate,MediaRouter",
    "--disable-sync",
    "--disable-domain-reliability",
    "--disable-dev-shm-usage",
    "--autoplay-policy=no-user-gesture-required",
    "--window-size=1280,900",
    "--proxy-bypass-list=<-loopback>",
    // Cookies go in and out through CDP, so the profile needs no OS keychain; without these
    // macOS asks for one (and shows "keychain not found" under a HOME that has none).
    "--use-mock-keychain",
    "--password-store=basic",
  ]
  if (headless) args.push("--headless=new", "--disable-gpu")
  else {
    // Chrome's background mode keeps a tray process on Windows that later launches hand off to;
    // the flag also stops an engine browser from outliving the engine.
    args.push("--disable-background-mode", "--new-window")
    if (hidden) args.push("--window-position=-32000,-32000")
  }
  if (proxy === "direct") args.push("--no-proxy-server")
  // Chrome rejects a proxy with a path: --proxy-server=http://h:1/ ends in ERR_NO_SUPPORTED_PROXIES.
  else if (proxy) args.push(`--proxy-server=${String(proxy).replace(/\/+$/, "")}`)
  if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) args.push("--no-sandbox")
  args.push(url)
  return args
}

// Whether a Chrome is still using this profile. On macOS and Linux its SingletonLock is a
// symlink to "host-pid"; Windows keeps the profile's files open, so removing it fails there.
function inUse(dir) {
  try {
    const pid = Number(readlinkSync(path.join(dir, "SingletonLock")).split("-").pop())
    if (!(pid > 0)) return false
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === "EPERM"
  }
}

// Removes the temporary profiles of browsers that are gone: an engine killed outright or a
// power cut skips the cleanup on close. The list is read before returning, so a profile made
// after the call is never touched; the removal itself runs on in the background.
export function sweepProfiles(root) {
  let names = []
  try {
    names = readdirSync(root).filter((n) => n.startsWith("run-"))
  } catch {
    return Promise.resolve()
  }
  return Promise.all(names.map((n) => path.join(root, n)).filter((dir) => !inUse(dir))
    .map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}

const STDERR_LIMIT = 4096

// Chrome's own message (a missing library, a locked profile, a rejected flag) is the only useful
// clue when it exits before its debugging port opens; a bare "exited during start" hides all of it.
function startFailure({ code, signal, stderr }) {
  const status = signal ? `signal ${signal}` : `code ${code ?? "unknown"}`
  const detail = String(stderr || "").trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" | ")
  return new Error(`browser exited during start (${status})${detail ? `: ${detail}` : ""}`)
}

// Every browser this process started and has not seen exit. A launch that hangs keeps its Chrome
// alive and its profile locked long after the caller gave up, so the engine can end them all.
const LIVE = new Set()
export function killAllBrowsers() {
  for (const proc of LIVE) {
    LIVE.delete(proc)
    killTree(proc)
    dropStreams(proc)
  }
}

// Chrome hands itself off to a new process: the one spawned here exits at once, so its pid says
// nothing about the browser that is really running. Every child still carries the profile directory
// in its command line, which is what this looks for. Windows only; elsewhere the process group ends.
export function killBrowsersUnder(dir) {
  if (process.platform !== "win32" || !dir) return
  const needle = String(dir).replace(/['\r\n]/g, "")
  if (!needle) return
  const script = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' or Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${needle}', [StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  try {
    spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { stdio: "ignore", timeout: 20_000 })
  } catch {}
}

export async function launchBrowser({ executable, profileDir, appCacheDir, temporary = false, headless = true, hidden = false, proxy = "", url, port, waitMs = 30_000 }) {
  if (!executable) throw new Error("没找到 Chrome、Edge 或 Chromium；装一个，或用 MUSE_WEB_CHROME 指定路径")
  // macOS: run from a private bundle, so the engine's window-less Chrome does not take over the
  // Dock icon: the returned path starts the clone and keeps this one alone.
  const app = isolateApp(executable, appCacheDir)
  // Never fall back to the real Chrome bundle on macOS: a window-less process with
  // com.google.Chrome makes every later click on the daily Chrome a no-op.
  if (!app && appCacheDir && process.platform === "darwin" && realAppBundle(executable)) {
    throw new Error("macOS 上没能为浏览器创建独立副本；为避免占用日常 Chrome 的身份，这次不启动浏览器。请检查 Chrome 的扩展属性、签名权限或磁盘空间后重试")
  }
  executable = app || executable
  mkdirSync(profileDir, { recursive: true })
  port ??= await freePort()
  // Cookies are restored from the account store. A fresh profile also isolates us
  // from a browser left alive by a crashed engine or an asynchronous shutdown.
  if (temporary) {
    sweepProfiles(profileDir)
    profileDir = mkdtempSync(path.join(profileDir, "run-"))
  }
  const cleanup = async () => {
    if (temporary) await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
  }
  let proc
  try {
    proc = spawn(executable, browserArgs({ port, profileDir, headless, hidden, proxy, url }), {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: headless || hidden,
    })
  } catch (err) {
    await cleanup()
    throw err
  }
  // A browser that outlives its engine keeps the account's session and a profile directory that
  // cannot be removed. Whoever started them can end every one of them, even a launch that never
  // came back.
  LIVE.add(proc)
  let stderr = ""
  proc.stderr?.setEncoding("utf8")
  proc.stderr?.on("error", () => {})
  proc.stderr?.on("data", (chunk) => {
    if (stderr.length < STDERR_LIMIT) stderr += chunk
  })
  const stderrDone = new Promise((resolve) => {
    if (!proc.stderr) return resolve()
    proc.stderr.once("close", resolve)
    proc.stderr.once("error", resolve)
  })
  let exited = false
  let exitInfo = {}
  let spawnError = null
  proc.on("error", (err) => { spawnError = err })
  proc.on("exit", (code, signal) => {
    exited = true
    exitInfo = { code, signal }
    LIVE.delete(proc)
  })
  let closing
  // Chrome may hand off and exit itself: the process spawned here ends with code 0 while the browser
  // it started keeps the profile and the debugging port. Closing goes through the page then, and the
  // profile is only removed once nothing answers on that port any more.
  const portGone = async (ms = 8000) => {
    const until = Date.now() + ms
    while (Date.now() < until) {
      const v = await httpJSON(`http://127.0.0.1:${port}/json/version`, 800).catch(() => null)
      if (!v) return true
      await new Promise((r) => setTimeout(r, 200))
    }
    return false
  }
  const close = (browser) => closing ??= (async () => {
    try {
      if (browser) await browser.send("Browser.close", {}, 3000).catch(() => {})
      if (proc.exitCode === null && proc.signalCode === null) await stopBrowser(proc, null)
      else await portGone()
    } finally {
      dropStreams(proc)
      LIVE.delete(proc)
      await cleanup()
    }
  })()
  const started = Date.now()
  let last = null
  while (Date.now() - started < waitMs) {
    // code 0 is not a failure by itself: the launcher may have re-exec'd and the port is still coming up
    if (spawnError || (exited && exitInfo.code !== 0)) {
      // Let the last stderr chunks arrive before closing: the exit event can come first.
      if (exited) await Promise.race([stderrDone, new Promise((r) => setTimeout(r, 200))])
      await close()
      throw spawnError || startFailure({ ...exitInfo, stderr })
    }
    try {
      const v = await httpJSON(`http://127.0.0.1:${port}/json/version`, 1500)
      if (v?.webSocketDebuggerUrl) {
        const browser = await CDP.connect(v.webSocketDebuggerUrl)
        // The launcher may already be gone, and a browser that keeps a pipe open keeps node alive.
        // Nothing reads stderr once the page is up.
        if (exited) dropStreams(proc)
        return { proc, port, browser, profileDir, pageSocket: (targetId) => `ws://127.0.0.1:${port}/devtools/page/${targetId}`, close: () => close(browser) }
      }
    } catch (err) {
      last = err
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  await close()
  throw new Error(`browser did not open its debugging port: ${exited ? `it exited with code ${exitInfo.code ?? "unknown"}` : last?.message ?? "timeout"}`)
}

// A browser the engine does not start: a fingerprint / anti-detect browser the person opened
// themselves (AdsPower, BitBrowser, HubStudio, MoreLogin …), or any Chromium started with
// --remote-debugging-port. The value is its debugging address: "127.0.0.1:9222",
// "http://127.0.0.1:9222", or the ws://…/devtools/browser/… URL the launcher hands out.
export function cdpEndpoint(value) {
  const raw = String(value || "").trim()
  if (!raw) return null
  if (/^wss?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw)
      // The same port usually also answers /json/version; that is the address we reconnect through.
      return { ws: raw, base: `${u.protocol === "wss:" ? "https:" : "http:"}//${u.host}` }
    } catch {
      return null
    }
  }
  const asUrl = /^[a-z][\w+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    const u = new URL(asUrl)
    if (u.protocol !== "http:" && u.protocol !== "https:") return null
    return { base: `${u.origin}${u.pathname.replace(/\/+$/, "")}` }
  } catch {
    return null
  }
}

// Connects to that browser without starting or owning it. Closing the returned handle only drops
// this engine's socket: the person's browser and their tabs stay exactly as they are.
export async function attachBrowser(endpoint, { waitMs = 0 } = {}) {
  const target = cdpEndpoint(endpoint)
  if (!target) throw new Error(`指纹浏览器调试地址看不懂：${endpoint || "（空）"}；应形如 http://127.0.0.1:9222 或 ws://127.0.0.1:9222/devtools/browser/…`)
  const started = Date.now()
  let last = null
  for (;;) {
    try {
      let ws = target.ws
      if (target.base) {
        const v = await httpJSON(`${target.base}/json/version`, 1500)
        if (v?.webSocketDebuggerUrl) ws = v.webSocketDebuggerUrl
        else if (!ws) throw new Error("调试端口没有返回 webSocketDebuggerUrl")
      }
      const browser = await CDP.connect(ws)
      const seen = new URL(target.base || "http://127.0.0.1")
      return {
        attached: true,
        endpoint: target.base || target.ws,
        port: 0,
        proc: null,
        profileDir: null,
        browser,
        // a page socket of that browser lives on the same host and port as its debugging address
        pageSocket: (targetId) => `${seen.protocol === "https:" ? "wss:" : "ws:"}//${seen.host}/devtools/page/${targetId}`,
        close: async () => { browser.close() },
      }
    } catch (err) {
      last = err
    }
    if (Date.now() - started >= waitMs) break
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`连不上指纹浏览器 ${endpoint}：${last?.message || "timeout"}。请确认它已启动，并且开着远程调试端口（--remote-debugging-port=…）`)
}

// Chrome starts helper processes of its own. Ending only the one we spawned leaves them holding the
// profile, and holding the stderr pipe node waits on before it can exit.
function killTree(proc) {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => {})
      return
    } catch {}
  }
  try { proc.kill("SIGKILL") } catch {}
}

// node keeps running while a child's stdio is open; a grandchild holding the pipe keeps it open.
function dropStreams(proc) {
  for (const stream of [proc?.stdin, proc?.stdout, proc?.stderr]) {
    try { stream?.destroy() } catch {}
  }
}

// Resolves once the process is gone: asked politely first, killed after 3 s.
export function stopBrowser(proc, browser) {
  if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) {
    dropStreams(proc)
    return Promise.resolve()
  }
  const gone = new Promise((resolve) => proc.once("exit", resolve))
  try {
    browser?.send("Browser.close", {}, 3000).catch(() => {})
  } catch {}
  const kill = setTimeout(() => killTree(proc), 3000)
  return gone.finally(() => {
    clearTimeout(kill)
    dropStreams(proc)
  })
}
