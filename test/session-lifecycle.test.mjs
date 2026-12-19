// Sign-in lifecycle without a browser or muse.ai: renewal single-flight, new-sign-in reset,
// stale results after a re-login, and the scheduled refresh. A small injected fetch stands in
// for /api/session and /api/hatch/vm/wake.
import test from "node:test"
import assert from "node:assert/strict"
import { AuthError, Muse } from "../engine/muse.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SITE = "https://muse.ai"
const ID = "muse-life"
const essentials = { hatch_sess: "good-session", hatch_native_auth_device: "good-device" }

function reply({ status = 200, set = [], body } = {}) {
  return {
    status,
    headers: { getSetCookie: () => set },
    json: async () => body ?? { status: "assigned", vm_id: "vm-1", vm_state: "RUNNING" },
  }
}

function makeMuse(fetchImpl, onCookies = () => {}) {
  return new Muse({ site: SITE, fetchImpl, onCookies, onLost: () => {} })
}

test("a session check and a chat opening at once share one /api/session call and one wake", async () => {
  let release
  const gate = new Promise((r) => (release = r))
  let sessionCalls = 0
  let wakeCalls = 0
  const fetchImpl = async (url) => {
    if (url === `${SITE}/api/session`) {
      sessionCalls++
      if (sessionCalls === 1) await gate
      return reply({ set: ["hatch_vml=renewed-1; Path=/; Max-Age=86400; HttpOnly"] })
    }
    if (url === `${SITE}/api/hatch/vm/wake`) {
      wakeCalls++
      return reply()
    }
    throw new Error(`unexpected ${url}`)
  }
  const written = []
  const muse = makeMuse(fetchImpl, (id, cookies, exp, vm, options) => written.push({ id, cookies, options }))
  const account = { id: ID, ...essentials }

  const check = muse.sessionState(account, { maxAgeMs: 0 })
  await sleep(0)
  // The chat opening needs the VM awake; it joins the check already in flight.
  const chat = muse.renewCookies(account, { contextId: null, lastRenew: 0 }, {}, account, {})
  await sleep(0)
  release()
  const [ok, renewed] = await Promise.all([check, chat])

  assert.equal(sessionCalls, 1, "one /api/session request, so one cookie rotation")
  assert.equal(wakeCalls, 1, "the shared flight wakes the VM once")
  assert.match(renewed.cookies.hatch_vml, /^renewed/)
  assert.equal(ok.vmState, "RUNNING")
  // Background persistence is not use; the chat caller stamps use afterwards.
  assert.deepEqual(written.map((w) => w.options?.touch), [false, true])
})

test("a new sign-in clears what the old cookies left behind, and an old check cannot overwrite it", async () => {
  let releaseOld
  const oldGate = new Promise((r) => (releaseOld = r))
  let sessionCalls = 0
  const written = []
  const fetchImpl = async (url, init) => {
    if (url !== `${SITE}/api/session`) throw new Error(`unexpected ${url}`)
    sessionCalls++
    if (sessionCalls === 1) await oldGate
    const cookie = String(init.headers.cookie || "")
    if (cookie.includes("old-revoked")) return reply({ status: 401 })
    return reply({ set: ["hatch_vml=fresh-after-login; Path=/; Max-Age=86400; HttpOnly"] })
  }
  const muse = makeMuse(fetchImpl, (id, cookies, exp, vm, options) => written.push({ cookies, options }))
  const account = { id: ID, cookies: { ...essentials, hatch_sess: "old-revoked" }, cookies_exp: {} }
  const a = { dead: new AuthError("旧的 401"), lastRenew: 5, contextId: null, renewing: Promise.resolve() }
  muse.accounts.set(ID, a)
  muse.session.set(ID, { at: Date.now(), err: new AuthError("旧的 401") })
  muse.usage.set(ID, { at: Date.now(), plan: "旧读数" })
  muse.usageFailed.set(ID, Date.now())
  muse.sessionInfo.set(ID, { lastError: "旧错误" })

  // A background check is in flight with the revoked cookies when the person signs in again.
  const oldCheck = muse.sessionState(account, { maxAgeMs: 0 })
  oldCheck.catch(() => {})
  await sleep(0)

  account.cookies = { ...essentials, hatch_sess: "good-fresh" }
  muse.forgetSession(ID)
  assert.equal(a.dead, null, "a pending dead flag must not fail the first request after sign-in")
  assert.equal(a.lastRenew, 0)
  assert.equal(muse.usageOf(ID), null)
  assert.equal(muse.session.has(ID), false)
  assert.equal(muse.usageFailed.has(ID), false)
  assert.equal(muse.sessionInfo.has(ID), false)

  releaseOld()
  await assert.rejects(oldCheck, /会话已更新/)
  assert.equal(written.some((w) => String(w.cookies.hatch_vml || "").includes("old")), false, "old flight wrote nothing")
  assert.equal(muse.session.has(ID), false, "the old refusal was not cached against the new cookies")
  assert.equal(muse.sessionInfo.has(ID), false)

  // The next check uses the new cookies and is cached as healthy.
  const ok = await muse.sessionState(account, { maxAgeMs: 0 })
  assert.equal(ok.vmState, "RUNNING")
  assert.equal(sessionCalls, 2)
  assert.match(written.at(-1).cookies.hatch_vml, /^fresh-after-login/)
  assert.equal(written.at(-1).options?.touch, false)
  assert.equal(muse.session.get(ID).err, undefined)
  assert.ok(muse.sessionInfoOf(ID).lastOkAt > 0)
})

test("a new sign-in also discards an old usage reading that finishes late", async () => {
  let release
  const gate = new Promise((r) => (release = r))
  const muse = makeMuse(async () => reply())
  muse.started = Promise.resolve({ browser: {} })
  muse.accounts.set(ID, { contextId: "ctx-old", dead: null, lastRenew: 0 })
  muse.openUsage = async () => {
    await gate
    return [{ name: "每周", used: 9 }]
  }
  const old = muse.readUsage({ id: ID }, { maxAgeMs: 0 })
  await sleep(0)
  muse.forgetSession(ID)
  muse.accounts.get(ID).contextId = "ctx-new"
  release()
  assert.equal(await old, null)
  assert.equal(muse.usageOf(ID), null, "an old meter reading does not become the new session's card")
})

test("scheduled refresh renews, caches the verdict and writes cookies into an open context", async () => {
  let sessionCalls = 0
  const sent = []
  const written = []
  const fetchImpl = async (url) => {
    if (url !== `${SITE}/api/session`) throw new Error(`unexpected ${url}`)
    sessionCalls++
    return reply({ set: [`hatch_vml=refreshed-${sessionCalls}; Path=/; Max-Age=86400; HttpOnly`] })
  }
  const muse = makeMuse(fetchImpl, (id, cookies, exp, vm, options) => written.push({ cookies, options }))
  const browser = { send: async (method, params) => { sent.push({ method, params }); return {} } }
  muse.started = Promise.resolve({ browser, pageSocket: () => "" })
  const a = { contextId: "ctx-1", dead: new AuthError("旧 401"), lastRenew: 0, renewing: null }
  muse.accounts.set(ID, a)
  const account = { id: ID, ...essentials }

  const r = await muse.refreshAccount(account)
  assert.equal(sessionCalls, 1)
  assert.match(r.cookies.hatch_vml, /^refreshed-1/)
  assert.equal(a.dead, null)
  assert.ok(a.lastRenew > 0)
  assert.equal(muse.session.get(ID).vmState, "RUNNING")
  assert.ok(muse.sessionInfoOf(ID).lastRenewAt > 0)
  assert.equal(written.length, 1)
  assert.equal(written[0].options?.touch, false, "a scheduled refresh is not use")
  const set = sent.filter((s) => s.method === "Storage.setCookies").flatMap((s) => s.params.cookies)
  assert.ok(set.some((c) => c.name === "hatch_vml" && c.value === "refreshed-1"), "open context received the renewed cookie")
})
