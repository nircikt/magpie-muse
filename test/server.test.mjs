// The engine's loopback surface, driven with stubs: no browser, no muse.ai.
import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { createServer } from "../engine/server.mjs"
import { AuthError } from "../engine/muse.mjs"

const KEY = "test-key"
const ACCOUNT = "muse-ok"
const SITE = "https://muse.ai"
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeMuse(chat) {
  return {
    chat: chat || (async function* () {
      yield "he"
      await sleep(120)
      yield "llo"
    }),
    closeTab: async () => {},
    usageOf: () => null,
    state: () => ({ ready: false }),
    readUsage: async () => null,
    sessionState: async () => ({}),
    refreshAccount: async () => ({ cookies: {}, cookies_exp: {}, vm: "", vmState: "" }),
    sessionReport: () => ({}),
    site: SITE,
  }
}

const store = {
  get: (id) => (id === ACCOUNT ? { id, label: "", cookies: {}, cookies_exp: {} } : null),
  handles: () => [ACCOUNT],
  count: () => 1,
}

const logins = { start: async () => "login-1", status: () => ({ status: "pending" }) }

// A video job runner as engine/main.mjs passes one in: start, status, filePath, active.
function makeVideo({ active = () => false } = {}) {
  return {
    start: async () => ({ id: "v1", status: "queued" }),
    status: (id) => (id === "v1" ? { id, status: "queued" } : null),
    filePath: () => null,
    active,
  }
}

async function withServer(options, fn) {
  const server = createServer({ muse: makeMuse(), logins, store, key: KEY, site: SITE, log: () => {}, ...options })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    return await fn(base, server)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

function parseJSON(text) {
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

function request(base, pathname, { method = "POST", body, headers = {}, auth = KEY, account = ACCOUNT } = {}) {
  const url = new URL(pathname, base)
  const payload = body === undefined ? null : (typeof body === "string" ? body : JSON.stringify(body))
  const all = {
    ...(auth ? { authorization: `Bearer ${auth}` } : {}),
    ...(account ? { "x-muse-account": account } : {}),
    ...(payload !== null ? { "content-type": "application/json" } : {}),
    ...headers,
  }
  return new Promise((resolve, reject) => {
    const req = http.request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method, headers: all, agent: false }, (res) => {
      const chunks = []
      res.on("data", (chunk) => chunks.push(chunk))
      res.on("error", reject)
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8")
        resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, text, json: parseJSON(text) })
      })
    })
    req.setTimeout(15_000, () => req.destroy(new Error(`${method} ${pathname} timed out`)))
    req.on("error", reject)
    req.end(payload ?? undefined)
  })
}

// Read an SSE answer only for as long as `ms`, then hang up: what a client sees first is the point.
function readFor(base, pathname, { body, ms = 300 } = {}) {
  const url = new URL(pathname, base)
  const payload = JSON.stringify(body)
  return new Promise((resolve) => {
    let raw = ""
    let status = 0
    let headers = {}
    let settled = false
    let req
    const finish = () => {
      if (settled) return
      settled = true
      resolve({ raw, status, headers })
      req?.destroy()
    }
    req = http.request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: "POST",
        agent: false,
        headers: { authorization: `Bearer ${KEY}`, "x-muse-account": ACCOUNT, "content-type": "application/json" },
      },
      (res) => {
        status = res.statusCode
        headers = res.headers
        res.setEncoding("utf8")
        res.on("data", (chunk) => {
          raw += chunk
        })
        res.on("error", () => {})
      },
    )
    req.on("error", () => {
      if (!settled) {
        settled = true
        resolve({ raw, status, headers })
      }
    })
    req.end(payload)
    setTimeout(finish, ms)
  })
}

function deltas(text) {
  const out = []
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue
    const data = line.slice(6).trim()
    if (!data || data === "[DONE]") continue
    out.push(JSON.parse(data))
  }
  return out
}

const contentOf = (text) => deltas(text).map((d) => d?.choices?.[0]?.delta?.content || "").join("")

test("a request without a Bearer key is refused with engine_key_invalid", async () => {
  await withServer({}, async (base) => {
    const res = await request(base, "/v1/chat/completions", { auth: null, body: { messages: [{ role: "user", content: "hi" }] } })
    assert.equal(res.status, 401)
    assert.equal(res.json?.error?.code, "engine_key_invalid")
  })
})

test("parameters the web page cannot honor are refused", async () => {
  await withServer({}, async (base) => {
    const n = await request(base, "/v1/chat/completions", { body: { n: 2, messages: [{ role: "user", content: "hi" }] } })
    assert.equal(n.status, 400)
    assert.equal(n.json?.error?.code, "unsupported_parameter")

    const format = await request(base, "/v1/chat/completions", {
      body: { response_format: { type: "json_object" }, messages: [{ role: "user", content: "hi" }] },
    })
    assert.equal(format.status, 400)
  })
})

test("stop sequences cut the stream short and it still ends with [DONE]", async () => {
  await withServer({}, async (base) => {
    const res = await request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "hi" }], stop: "ll" } })
    assert.equal(res.status, 200)
    assert.match(res.headers["content-type"], /event-stream/)
    assert.ok(!res.text.includes("llo"), `the stream carried the stop sequence: ${JSON.stringify(res.text.slice(0, 400))}`)
    assert.equal(contentOf(res.text), "he")
    assert.match(res.text.trimEnd(), /\[DONE\]$/)
  })
})

test("a slow page gets a keep-alive and the assistant role before it answers", async () => {
  const muse = makeMuse(async function* (acct, prompt, opts) {
    await sleep(600)
    if (opts?.signal?.aborted) return
    yield "slow"
  })
  await withServer({ muse, heartbeatMs: 40, earlyHeadersMs: 60 }, async (base) => {
    const res = await readFor(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "hi" }] }, ms: 300 })
    assert.equal(res.status, 200)
    assert.match(String(res.headers["content-type"]), /event-stream/)
    assert.ok(res.raw.includes(": keep-alive"), `no keep-alive in the first 300 ms: ${JSON.stringify(res.raw.slice(0, 400))}`)
    const first = deltas(res.raw)[0]
    assert.equal(first?.choices?.[0]?.delta?.role, "assistant", `first frame: ${JSON.stringify(first)}`)
    assert.equal(contentOf(res.raw), "", "the page had not answered yet")
  })
})

test("a failure before the first word keeps its status line on a streamed request", async () => {
  const muse = makeMuse(async function* () {
    await sleep(20)
    throw new AuthError("session expired")
  })
  await withServer({ muse }, async (base) => {
    const res = await request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "hi" }] }, stream: true })
    assert.equal(res.status, 401, `got ${res.status}: ${res.text.slice(0, 200)}`)
    assert.equal(res.json?.error?.code, "session_expired")
  })
})

test("a failure after the stream opened rides on an error frame and closes with [DONE]", async () => {
  const muse = makeMuse(async function* () {
    yield "part"
    throw new Error("page went away")
  })
  await withServer({ muse }, async (base) => {
    const res = await request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "hi" }] }, stream: true })
    assert.equal(res.status, 200)
    assert.match(res.text, /"code":"stream_interrupted"/)
    assert.match(res.text, /\[DONE\]\s*$/)
    assert.equal(contentOf(res.text), "part")
  })
})

test("a conversation continues, except when the client rewinds it", async () => {
  const seen = []
  const muse = makeMuse(async function* (acct, prompt, opts) {
    seen.push(opts.continuing)
    yield "ok"
  })
  const turn = (content) => ({ role: "user", content })
  const reply = (content) => ({ role: "assistant", content })
  await withServer({ muse }, async (base) => {
    const headers = { "x-muse-session": "s1" }
    const send = (messages) => request(base, "/v1/chat/completions", { body: { messages, stream: false }, headers })
    const one = [turn("a"), reply("1"), turn("b")]
    const two = [...one, reply("2"), turn("c")]
    await send(one)
    await send(two)
    // the very same request again: the thread already holds that turn
    await send(two)
    // regenerating: the last answer is dropped and its question asked again
    await send(one)
    // an edited earlier turn is not a rewind, so the thread is continued as before
    await send([turn("a"), reply("edited"), turn("b")])
  })
  assert.deepEqual(seen, [true, true, false, false, true])
})

test("a sampling parameter the page cannot honor is named in the response headers", async () => {
  await withServer({}, async (base) => {
    const res = await request(base, "/v1/chat/completions", { body: { temperature: 0.2, messages: [{ role: "user", content: "hi" }] } })
    assert.equal(res.status, 200)
    const named = res.rawHeaders.join("\n").toLowerCase()
    assert.ok(named.includes("temperature"), `no response header names temperature: ${res.rawHeaders.join(" | ")}`)
    if (res.headers["x-muse-ignored"] !== undefined) {
      assert.match(String(res.headers["x-muse-ignored"]), /temperature/i)
    }
  })
})

test("a 9 MB body is refused with 413 request_too_large", async () => {
  await withServer({}, async (base) => {
    const huge = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(9 * 1024 * 1024) }] })
    assert.ok(huge.length > 8 * 1024 * 1024, `body is ${huge.length} bytes`)
    const res = await request(base, "/v1/chat/completions", { body: huge })
    assert.equal(res.status, 413)
    assert.equal(res.json?.error?.code, "request_too_large")
  })
})

test("a second request waits for the account when the engine is told to queue", async () => {
  const muse = makeMuse(async function* () {
    await sleep(400)
    yield "ok"
  })
  await withServer({ muse, queueMs: 800 }, async (base) => {
    const first = request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "one" }] } })
    await sleep(80)
    const second = await request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "two" }] } })
    const firstRes = await first
    assert.equal(firstRes.status, 200)
    assert.equal(second.status, 200, `second request answered ${second.status}: ${second.text.slice(0, 300)}`)
    assert.equal(contentOf(second.text), "ok")
  })
})

test("with no queue a second request is refused at once with retry-after", async () => {
  const muse = makeMuse(async function* () {
    await sleep(400)
    yield "ok"
  })
  await withServer({ muse, queueMs: 0 }, async (base) => {
    const first = request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "one" }] } })
    await sleep(80)
    const started = Date.now()
    const second = await request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "two" }] } })
    assert.equal(second.status, 429, `second request answered ${second.status}: ${second.text.slice(0, 300)}`)
    assert.equal(second.json?.error?.code, "account_busy")
    assert.ok(second.headers["retry-after"], `no retry-after: ${JSON.stringify(second.headers)}`)
    assert.ok(Date.now() - started < 400, "the refusal waited for the running answer")
    assert.equal((await first).status, 200)
  })
})

test("/v1/stats reports the chats answered and the engine's state", async () => {
  await withServer({}, async (base) => {
    const chat = await request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "hi" }] } })
    assert.equal(chat.status, 200)
    assert.equal(contentOf(chat.text), "hello")

    const res = await request(base, "/v1/stats", { method: "GET" })
    assert.equal(res.status, 200)
    assert.ok(res.json?.chats >= 1, `chats=${JSON.stringify(res.json?.chats)}`)
    assert.equal(typeof res.json?.busy, "number")
    assert.equal(typeof res.json?.version, "string")
    assert.ok(res.json.version.length > 0)
  })
})

test("/v1/usage confirms the sign-in even when a fresh meter reading is cached", async () => {
  let checks = 0
  const muse = makeMuse()
  muse.usageOf = () => ({ at: Date.now(), plan: "免费版", windows: [{ name: "每周", used: 12 }] })
  muse.sessionState = async () => {
    checks++
    return { at: Date.now(), vmState: "RUNNING" }
  }
  await withServer({ muse }, async (base) => {
    const res = await request(base, "/v1/usage", { method: "GET" })
    assert.equal(res.status, 200)
    assert.equal(checks, 1, "the sign-in is checked on every usage ask, not only when the meters are 30 minutes old")
    assert.equal(res.json.stale, false)
    assert.ok(res.json.asOf > 0)
  })
})

test("/v1/usage refuses a revoked sign-in even when the meters are still fresh", async () => {
  const muse = makeMuse()
  muse.usageOf = () => ({ at: Date.now(), plan: "免费版", windows: [{ name: "每周", used: 12 }] })
  muse.sessionState = async () => {
    throw new AuthError("会话认证失败，需要重新登录")
  }
  await withServer({ muse }, async (base) => {
    const res = await request(base, "/v1/usage", { method: "GET" })
    assert.equal(res.status, 401)
    assert.equal(res.json?.error?.code, "session_expired")
  })
})

test("a video request needs the key and is queued", async () => {
  const video = makeVideo()
  await withServer({ video }, async (base) => {
    const anonymous = await request(base, "/v1/video", { auth: null, body: { prompt: "x" } })
    assert.equal(anonymous.status, 401)

    const started = await request(base, "/v1/video", { body: { prompt: "x" } })
    assert.equal(started.status, 202, `POST /v1/video answered ${started.status}: ${started.text.slice(0, 300)}`)
    assert.equal(started.json?.id, "v1")
  })
})

test("a queued video's state can be read back", async () => {
  const video = makeVideo()
  await withServer({ video }, async (base) => {
    const res = await request(base, "/v1/video/v1", { method: "GET" })
    assert.equal(res.status, 200, `GET /v1/video/v1 answered ${res.status}: ${res.text.slice(0, 300)}`)
    assert.equal(res.json?.status, "queued")
  })
})

test("an unknown media name is a 404 media_not_found", async () => {
  const video = makeVideo()
  await withServer({ video }, async (base) => {
    const res = await request(base, "/v1/media/nope", { method: "GET" })
    assert.equal(res.status, 404)
    assert.equal(res.json?.error?.code, "media_not_found")
  })
})

test("a chat is refused while a video renders on the account", async () => {
  const flag = { value: false }
  const video = makeVideo({ active: (id) => id === ACCOUNT && flag.value })
  await withServer({ video, queueMs: 0 }, async (base) => {
    flag.value = true
    const res = await request(base, "/v1/chat/completions", { body: { messages: [{ role: "user", content: "hi" }] } })
    assert.equal(res.status, 429, `chat answered ${res.status}: ${res.text.slice(0, 300)}`)
    assert.equal(res.json?.error?.code, "account_busy")
    assert.ok(res.headers["retry-after"], `no retry-after: ${JSON.stringify(res.headers)}`)
  })
})
