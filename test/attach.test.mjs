// Borrowing a fingerprint browser: a browser someone opened themselves (AdsPower, BitBrowser,
// HubStudio, a daily Chromium started with --remote-debugging-port) that already holds the muse.ai
// sign-in. The engine reads that sign-in and chats inside that browser, and never closes it.
import test, { after, before, describe } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { attachBrowser, cdpEndpoint, findBrowser, freePort, killBrowsersUnder, launchBrowser } from "../engine/browser.mjs"
import { httpJSON } from "../engine/cdp.mjs"
import { Logins } from "../engine/login.mjs"
import { Muse } from "../engine/muse.mjs"
import { Store } from "../engine/store.mjs"
import { goodCookies, startFakeMuse } from "./fake-muse.mjs"

const executable = findBrowser()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

describe("cdpEndpoint: what a person pastes as the browser's debugging address", () => {
  test("host:port, an http URL and a ws launcher URL all resolve", () => {
    assert.deepEqual(cdpEndpoint("127.0.0.1:9222"), { base: "http://127.0.0.1:9222" })
    assert.deepEqual(cdpEndpoint("http://127.0.0.1:9222/"), { base: "http://127.0.0.1:9222" })
    const ws = cdpEndpoint("ws://127.0.0.1:55555/devtools/browser/abc")
    assert.equal(ws.base, "http://127.0.0.1:55555")
    assert.equal(ws.ws, "ws://127.0.0.1:55555/devtools/browser/abc")
  })
  test("nothing usable is refused, not guessed", () => {
    assert.equal(cdpEndpoint(""), null)
    assert.equal(cdpEndpoint("ftp://127.0.0.1:1"), null)
  })
})

describe("engine in a fingerprint browser it only borrows", { skip: executable ? false : "no Chrome/Edge/Chromium installed", timeout: 180_000 }, () => {
  let fake, dir, owned, endpoint

  before(async () => {
    fake = await startFakeMuse()
    dir = mkdtempSync(path.join(os.tmpdir(), "mw-attach-"))
    // The person's fingerprint browser: started here only so a test can talk to it. Neither Muse
    // nor Logins starts it, and nothing below may close it.
    owned = await launchBrowser({ executable, profileDir: path.join(dir, "fingerprint-profile"), headless: true, proxy: "direct", url: `${fake.site}/` })
    endpoint = `http://127.0.0.1:${owned.port}`
  })

  after(async () => {
    await owned?.close().catch(() => {})
    killBrowsersUnder(dir)
    await fake?.close().catch(() => {})
    await sleep(400)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    } catch {}
  })

  const sessionCookies = () => Object.entries(goodCookies()).map(([name, value]) => ({ name, value, domain: "127.0.0.1", path: "/", secure: false }))

  test("a browser that is not there is a clear error, not a hang", async () => {
    await assert.rejects(attachBrowser("http://127.0.0.1:1"), /连不上指纹浏览器/)
  })

  test("sign-in reads the cookies that browser already holds, and leaves it running", async () => {
    // the person signed in to muse.ai there earlier: the profile holds the session cookies
    await owned.browser.send("Storage.setCookies", { cookies: sessionCookies() })
    const store = new Store(path.join(dir, "accounts-1.json"))
    // A default that cannot start proves the attached browser is the one used, not a new window.
    const logins = new Logins({
      site: fake.site,
      executable: path.join(dir, "no-such-browser"),
      dir: path.join(dir, "login-1"),
      attach: endpoint,
      headless: true,
      everyMs: 300,
      onDone: (c, e, label, vm) => store.add(c, e, label, vm),
    })
    const id = await logins.start()
    let state
    for (let i = 0; i < 80; i++) {
      state = logins.status(id)
      if (state.status === "done" || state.status === "failed") break
      await sleep(200)
    }
    logins.stopAll()
    assert.equal(state.status, "done", state.error)
    assert.equal(store.count(), 1)
    assert.match(state.handle, /^muse-/)
    // the browser is the person's: still open, still answering on its debugging port
    assert.equal(owned.browser.closed, false)
    assert.ok((await httpJSON(`${endpoint}/json/version`, 1500)).webSocketDebuggerUrl)
    await owned.browser.send("Storage.clearCookies")
  })

  test("a signed-out browser gets a muse.ai tab to sign in; that tab and the browser stay open", async () => {
    await owned.browser.send("Storage.clearCookies")
    // no muse.ai tab yet, as in a freshly opened fingerprint browser
    const { targetInfos: stale = [] } = await owned.browser.send("Target.getTargets")
    for (const t of stale) if (t.type === "page" && String(t.url).startsWith(fake.site)) await owned.browser.send("Target.closeTarget", { targetId: t.targetId })
    const store = new Store(path.join(dir, "accounts-2.json"))
    const logins = new Logins({
      site: fake.site,
      executable: path.join(dir, "no-such-browser"),
      dir: path.join(dir, "login-2"),
      attach: endpoint,
      headless: true,
      everyMs: 300,
      onDone: (c, e, label, vm) => store.add(c, e, label, vm),
    })
    const id = await logins.start()
    let state
    for (let i = 0; i < 60; i++) {
      state = logins.status(id)
      if (state.status === "pending" && /指纹浏览器打开 muse\.ai/.test(state.step || "")) break
      await sleep(150)
    }
    assert.match(state.step || "", /指纹浏览器打开 muse\.ai/, "the sign-in says where to do it")
    let tab
    for (let i = 0; i < 40; i++) {
      const { targetInfos = [] } = await owned.browser.send("Target.getTargets")
      tab = targetInfos.find((t) => t.type === "page" && String(t.url).startsWith(fake.site))
      if (tab) break
      await sleep(150)
    }
    assert.ok(tab, "a muse.ai tab was opened in the fingerprint browser")
    // the person signs in there: the cookies land in that browser's default context
    await owned.browser.send("Storage.setCookies", { cookies: sessionCookies() })
    for (let i = 0; i < 80; i++) {
      state = logins.status(id)
      if (state.status === "done" || state.status === "failed") break
      await sleep(200)
    }
    logins.stopAll()
    assert.equal(state.status, "done", state.error)
    assert.equal(store.count(), 1)
    const { targetInfos = [] } = await owned.browser.send("Target.getTargets")
    assert.ok(targetInfos.some((t) => t.targetId === tab.targetId), "the tab the person signed in on is still open")
    assert.equal(owned.browser.closed, false, "the browser is still open")
    await owned.browser.send("Storage.clearCookies")
  })

  test("a chat runs in the borrowed browser, and stopping the engine closes none of it", async () => {
    const store = new Store(path.join(dir, "accounts-3.json"))
    const account = store.add(goodCookies(), {}).handle
    let lost = 0
    const muse = new Muse({
      site: fake.site,
      executable: path.join(dir, "no-such-browser"),
      profileDir: path.join(dir, "browser"),
      headless: true,
      proxy: "direct",
      attach: endpoint,
      quietMs: 1500,
      shortQuietMs: 300,
      onCookies: (id, c, e) => store.update(id, c, e),
      onLost: () => lost++,
    })
    try {
      const { targetInfos: before } = await owned.browser.send("Target.getTargets")
      const beforeIds = new Set(before.filter((t) => t.type === "page").map((t) => t.targetId))
      await muse.verify(store.get(account))
      const running = await muse.start()
      assert.equal(running.attached, true, "the engine borrowed the browser instead of starting one")
      assert.equal(fake.state.prompts.at(-1).includes("连通测试"), true)
      await muse.stop()
      assert.equal(lost, 0, "stopping on purpose is not a lost connection")
      // the engine's own tabs and contexts are gone; the person's tab is not
      const { targetInfos = [] } = await owned.browser.send("Target.getTargets")
      const pages = targetInfos.filter((t) => t.type === "page")
      assert.ok(!pages.some((t) => !beforeIds.has(t.targetId)), "the engine's chat tab was closed")
      assert.ok(pages.some((t) => String(t.url).startsWith(fake.site)), "the person's own tab is untouched")
      assert.equal(owned.browser.closed, false)
      assert.ok((await httpJSON(`${endpoint}/json/version`, 1500)).webSocketDebuggerUrl)
    } finally {
      await muse.stop().catch(() => {})
    }
  })
})
