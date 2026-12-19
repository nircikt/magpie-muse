// Loopback HTTP surface of the engine. Same contract as the Python engine:
// chat SSE · 401 sign-in expired · 429 account busy · 503 engine trouble.
import http from "node:http"
import { createReadStream, statSync } from "node:fs"
import { randomUUID, timingSafeEqual } from "node:crypto"
import { AuthError, expiryMs, PromptTooLongError, QuotaError, redact } from "./muse.mjs"
import { buildPrompt, PromptError } from "./prompt.mjs"
import { functions, parseToolCalls, stripLabels, TOOLS_REMINDER, toolChoiceRequired, toolsPrompt } from "./tools.mjs"

import { VERSION } from "./version.mjs"

export { VERSION }
const MODEL = "muse-spark"
const USAGE_STALE_MS = 30 * 60_000
const USAGE_AFTER_CHAT_MS = 2 * 60_000
// How long a streamed answer may stay silent before the 200 goes out with keep-alives. A failure
// in that window still carries its own status line (401/413/429/503); after it, the stream is
// already open and the code has to ride on an error frame.
const EARLY_HEADERS_MS = envMs("MUSE_WEB_EARLY_HEADERS_MS", 5_000)
// The only names this engine answers to: it binds 127.0.0.1, so a request carrying another Host
// came from a browser that was told a public name resolves here.
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"]
// /v1/usage gives a reading this long to arrive before answering with the one it has
const USAGE_WAIT_MS = 5_000
// how often a queued request looks at its account again
const QUEUE_POLL_MS = 250
// parameters this engine cannot honour: it names them in x-muse-ignored instead of pretending
const IGNORED_PARAMS = ["temperature", "top_p", "max_tokens", "seed", "presence_penalty", "frequency_penalty", "logprobs", "user", "parallel_tool_calls"]

// stop: a string or a list of them; an empty or non-text entry is dropped
function stopList(stop) {
  const list = Array.isArray(stop) ? stop : stop == null ? [] : [stop]
  return list.filter((s) => typeof s === "string" && s)
}

// where the first stop sequence cuts the text, -1 when none does
function stopAt(text, stops) {
  let at = -1
  for (const s of stops) {
    const i = text.indexOf(s)
    if (i !== -1 && (at === -1 || i < at)) at = i
  }
  return at
}

// the tail that may still turn into a stop sequence: held back until the next delta says so
function stopTail(buffer, stops) {
  let keep = 0
  for (const s of stops) {
    for (let k = Math.min(s.length - 1, buffer.length); k > keep; k--) {
      if (buffer.endsWith(s.slice(0, k))) { keep = k; break }
    }
  }
  return keep
}

// a duration from the environment, the caller's default when it is absent or not a number
function envMs(name, fallback) {
  const raw = String(process.env[name] ?? "").trim()
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

class HttpError extends Error {
  constructor(status, message, code = "", retryAfter = 0) {
    super(message)
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

function same(a, b) {
  const x = Buffer.from(String(a))
  const y = Buffer.from(String(b))
  return x.length === y.length && timingSafeEqual(x, y)
}

function json(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) })
  res.end(data)
}

function fail(res, status, message, { code = "", retryAfter = 0 } = {}) {
  const type = status === 401 ? "authentication_error"
    : status === 429 ? "rate_limit_error"
    : status >= 400 && status < 500 ? "invalid_request_error"
    : "engine_error"
  const data = JSON.stringify({ error: { message: redact(message), type, ...(code ? { code } : {}) } })
  const headers = { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(data) }
  if (retryAfter > 0) headers["retry-after"] = String(Math.max(1, Math.ceil(retryAfter)))
  res.writeHead(status, headers)
  res.end(data)
}

// A GenerationError's message is the only thing the page gave us; turn it into a code the
// gateway and the agent can act on (retry now, wait for the VM, or re-sign-in).
function generationCode(err) {
  const text = String(err?.message || "")
  if (/预热|warming/i.test(text)) return ["vm_warming", 10]
  if (/页面|page|加载/i.test(text)) return ["page_unavailable", 10]
  if (/超时|timeout/i.test(text)) return ["upstream_timeout", 5]
  if (/没有发出去|send/i.test(text)) return ["send_failed", 2]
  return ["engine_unavailable", 5]
}

async function body(req, limit = 8 << 20) {
  const chunks = []
  let size = 0
  // Past the limit the rest is read and dropped instead of refused mid-upload: answering while the
  // client is still sending tears the connection down and the 413 never reaches it.
  let over = false
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      if (!over) chunks.length = 0
      over = true
      continue
    }
    chunks.push(chunk)
  }
  if (over) throw new HttpError(413, "request too large", "request_too_large")
  if (!size) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new HttpError(400, "invalid JSON body", "invalid_json")
  }
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])

function loginPage(state, attach = "") {
  const done = state?.status === "done"
  const failed = state?.status === "failed" || !state
  const title = done ? "登录完成" : failed ? "登录没有完成" : attach ? "请在你自己的指纹浏览器里登录 muse.ai" : "请到另一个浏览器窗口登录 muse.ai"
  const note = done
    ? "可以关掉这个页面，回到 Magpie。"
    : failed
      ? esc(state?.error || "找不到这次登录，请回到 Magpie 重新发起。")
      : attach
        ? `这个页面只显示进度，这里不能登录。请在你自己的指纹浏览器（${esc(attach)}）里完成登录；已登录的话引擎会直接读取会话，你的浏览器和标签页都不会被关闭。${esc(state.step || "")}${state.note ? `（上一次出错：${esc(state.note)}）` : ""}。`
        : `这个页面只显示进度，这里不能登录。请在引擎另外打开的 Chrome、Edge、Chromium 或 Brave 窗口里完成登录。${esc(state.step || "")}${state.note ? `（上一次出错：${esc(state.note)}）` : ""}。登录成功后那个窗口会自动关闭，这个页面也会更新。`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>muse-web 登录</title>
${done || failed ? "" : '<meta http-equiv="refresh" content="2">'}
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}
main{max-width:30rem;padding:2rem}
h1{font-size:1.25rem;margin:0 0 .5rem;font-weight:600}
p{margin:0;opacity:.75}
.dot{display:inline-block;width:.6rem;height:.6rem;border-radius:50%;margin-right:.5rem;vertical-align:middle;background:${done ? "#2f9e44" : failed ? "#e03131" : "#f59f00"}}
</style></head><body><main><h1><span class="dot"></span>${title}</h1><p>${note}</p></main></body></html>`
}

export function createServer({ muse, logins, store, key, port = 18611, log = () => {}, onActivity = () => {}, onShutdown = () => {}, readUsage = (a, maxAgeMs) => muse.readUsage(a, { maxAgeMs }).catch(() => null), site = muse?.site, video = null, attach = "", loginProxy = "", heartbeatMs = 10_000, queueMs = envMs("MUSE_WEB_QUEUE_MS", 25_000), earlyHeadersMs = EARLY_HEADERS_MS }) {
  const busy = new Set()
  // What each conversation last sent, so a client that rewrites its history (regenerate, edit an
  // earlier turn) gets a thread of its own instead of being appended to one that already holds it.
  const sent = new Map()
  const startedAt = Date.now()
  // what the engine answered, what failed, what queued out: the numbers /v1/stats reports
  const stats = { chats: 0, failures: 0, queueTimeouts: 0, lastError: "" }

  // One answer at a time per account. A second request waits for the first, up to queueMs,
  // instead of being turned away at once; a client that hangs up while waiting is not kept.
  async function lease(acct, res) {
    if (!busy.has(acct.id)) {
      busy.add(acct.id)
      return
    }
    if (!(queueMs > 0)) throw new HttpError(429, "account busy", "account_busy", 5)
    let left = false
    const gone = () => { left = true }
    res.once("close", gone)
    const deadline = Date.now() + queueMs
    try {
      while (busy.has(acct.id)) {
        if (left || res.destroyed) throw new HttpError(499, "client closed while queued", "client_closed")
        if (Date.now() >= deadline) {
          stats.queueTimeouts++
          throw new HttpError(429, "account busy", "account_busy", 5)
        }
        await new Promise((r) => setTimeout(r, QUEUE_POLL_MS).unref?.())
      }
      busy.add(acct.id)
    } finally {
      res.off("close", gone)
    }
  }

  function authorize(req) {
    const header = String(req.headers.authorization || "")
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : ""
    if (!token || !same(token, key)) throw new HttpError(401, "bad engine key", "engine_key_invalid")
  }

  function account(req) {
    const id = String(req.headers["x-muse-account"] || "").trim()
    if (!id) throw new HttpError(400, "missing X-Muse-Account", "account_missing")
    const item = store.get(id)
    if (!item) throw new HttpError(401, "unknown account; sign in again", "account_unknown")
    return item
  }

  async function chat(req, res, meta) {
    const payload = await body(req)
    const acct = account(req)
    meta.account = acct.id
    // A video is rendering on this account's page: the answer would fight it for the same tab.
    if (video?.active?.(acct.id)) throw new HttpError(429, "account busy", "account_busy", 20)
    // What this engine cannot do is refused before any page opens; what it merely ignores is named
    // in a header, so the client can tell which of its parameters did not reach the model.
    if (Number(payload.n) > 1) throw new HttpError(400, "n>1 not supported", "unsupported_parameter")
    const format = payload.response_format
    if (format != null && format.type !== "text") throw new HttpError(400, `response_format ${format.type || "unknown"} not supported; only text`, "unsupported_parameter")
    const ignored = IGNORED_PARAMS.filter((name) => payload[name] != null)
    if (ignored.length) res.setHeader("x-muse-ignored", ignored.join(","))
    let prompt
    try {
      prompt = buildPrompt(payload.messages)
    } catch (err) {
      if (err instanceof PromptError) throw new HttpError(400, err.message, "invalid_request")
      throw err
    }
    const toolNote = toolsPrompt(payload.tools, payload.tool_choice)
    const requiredTool = toolChoiceRequired(payload.tools, payload.tool_choice)
    if (toolNote) prompt = { ...prompt, full: `${prompt.full}\n\n${toolNote}`, last: prompt.last && `${prompt.last}\n\n${TOOLS_REMINDER}` }
    const session = String(req.headers["x-muse-session"] || "").trim()
    meta.session = session
    // Each conversation has its own tab; the engine knows whether that tab already holds it.
    const sentKey = `${acct.id}\u0000${session}`
    const previous = sent.get(sentKey)
    // A client that drops the last answer and asks again ("regenerate") — or retries the very same
    // request — sends a history that is a prefix of what the thread already holds. That turn is
    // there already, so it gets a thread of its own instead of being appended a second time.
    const rewind = !!previous && previous.startsWith(prompt.full)
    const continuing = !!(session && prompt.turns > 1 && !rewind)
    if (session) {
      sent.delete(sentKey)
      sent.set(sentKey, prompt.full)
      // a long session's map must not grow with every conversation the engine has ever served
      if (sent.size > 200) sent.delete(sent.keys().next().value)
    }
    const timing = {}
    const stream = payload.stream !== false
    const stops = stopList(payload.stop)
    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)
    const ac = new AbortController()
    res.on("close", () => { if (!res.writableFinished) ac.abort() })
    let started = false
    let text = ""
    const chunk = (delta, finish = null) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    const begin = () => {
      if (started || res.destroyed || res.writableEnded) return
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" })
      res.write(chunk({ role: "assistant", content: "" }))
      started = true
    }
    // With tools, text goes out a whole line at a time, code block labels left out, and from the
    // first "<", "{" or "`" on it is held back: that may open a tool call.
    let shown = ""
    // A required tool must be parsed before any text goes out; otherwise the client would see a
    // normal answer and never learn that the tool was expected.
    let holding = !!requiredTool
    let pending = ""
    // stop: text goes out up to the first sequence, a tail that may still become one waits for
    // the next delta, and nothing past the match follows
    let tail = ""
    let halted = false
    const send = (piece) => {
      if (!piece || halted || res.destroyed || res.writableEnded) return
      res.write(chunk({ content: piece }))
      shown += piece
    }
    let held = false
    let beat = null
    let gate = null
    // Waking a page takes half a minute and the client must see its request is being served, so the
    // stream opens on its own after EARLY_HEADERS_MS even when nothing has been said yet. Opening it
    // earlier would throw away the status line of every failure that follows.
    const open = () => {
      if (!stream) return
      clearTimeout(gate)
      gate = null
      begin()
      if (beat || !(heartbeatMs > 0)) return
      beat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(": keep-alive\n\n") }, heartbeatMs)
      beat.unref?.()
    }
    try {
      // A busy account is waited for, not turned away; the lock is taken here and let go at the end.
      await lease(acct, res)
      held = true
      stats.chats++
      if (stream) gate = setTimeout(open, earlyHeadersMs > 0 ? earlyHeadersMs : 0)
      gate?.unref?.()
      for await (const delta of muse.chat(acct, prompt, { conversation: session, continuing, signal: ac.signal, timing, expectTools: !!toolNote })) {
        // the first word ends the silence: headers now, keep-alives only if nothing follows
        if (stream && !started) { clearTimeout(gate); gate = null; open() }
        text += delta
        if (!stream || holding) continue
        let piece = delta
        if (toolNote) {
          pending += delta
          const at = pending.search(/[<{`]/)
          if (at !== -1) {
            piece = pending.slice(0, at)
            holding = true
          } else {
            const nl = pending.lastIndexOf("\n")
            if (nl === -1) continue
            piece = pending.slice(0, nl + 1)
            pending = pending.slice(nl + 1)
          }
          piece = stripLabels(piece)
        }
        if (!piece) continue
        const buffer = tail + piece
        const stopAt_ = stopAt(buffer, stops)
        if (stopAt_ !== -1) {
          send(buffer.slice(0, stopAt_))
          halted = true
          tail = ""
          continue
        }
        const keep = stopTail(buffer, stops)
        send(buffer.slice(0, buffer.length - keep))
        tail = buffer.slice(buffer.length - keep)
      }
      let whole = timing.text || text
      // stop cuts the final text too: what is past the first sequence never reaches the client
      const cut = stopAt(whole, stops)
      if (cut !== -1) {
        whole = whole.slice(0, cut)
        text = text.slice(0, cut)
        halted = true
      }
      let parsed = toolNote ? parseToolCalls(whole, payload.tools) : { calls: [], content: whole }
      let calls = parsed.calls
      let content = parsed.content
      const satisfied = () => requiredTool === "required"
        ? calls.length > 0
        : !requiredTool || calls.some((c) => c.name === requiredTool)
      if (requiredTool && !satisfied() && session) {
        // One repair turn: the model answered with prose although the client required a tool.
        const repair = "你刚才没有按格式调用工具。请只输出一个 tool_call 代码块，里面是一个 JSON 对象：{\"name\": \"工具名\", \"arguments\": {参数}}。不要输出其他文字。"
        let repaired = ""
        try {
          for await (const delta of muse.chat(acct, { full: repair, last: repair, turns: 1 }, { conversation: session, continuing: true, signal: ac.signal, timing: {}, expectTools: true })) repaired += delta
          const again = parseToolCalls(repaired, payload.tools)
          if (again.calls.length) {
            calls = again.calls
            content = again.content
            whole = repaired
            text = repaired
          }
        } catch (err) {
          if (err instanceof AuthError || err instanceof QuotaError) throw err
          // Keep the first answer; the 422 below still tells the client the contract was missed.
        }
      }
      if (requiredTool && !satisfied()) {
        throw new HttpError(422, "model did not call the required tool", "tool_call_not_parsed")
      }
      const toolCalls = calls.map((c) => ({ id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`, type: "function", function: c }))
      const finish = toolCalls.length ? "tool_calls" : "stop"
      if (toolNote) meta.tools = `${functions(payload.tools).length}→${toolCalls.map((c) => c.function.name).join(",") || "text"}`
      if (!stream) {
        const message = { role: "assistant", content: toolCalls.length ? content || null : whole }
        if (toolCalls.length) message.tool_calls = toolCalls
        json(res, 200, { id, object: "chat.completion", created, model: MODEL, choices: [{ index: 0, message, finish_reason: finish }] })
        return
      }
      begin()
      // what is left of the text: past what streamed, when the final text still begins with it
      const rest = toolNote ? stripLabels(toolCalls.length ? content : whole) : whole
      const more = rest.startsWith(shown) ? rest.slice(shown.length) : ""
      if (more) res.write(chunk({ content: more }))
      toolCalls.forEach((c, index) => {
        res.write(chunk({ tool_calls: [{ index, id: c.id, type: "function", function: { name: c.function.name, arguments: "" } }] }))
        res.write(chunk({ tool_calls: [{ index, function: { arguments: c.function.arguments } }] }))
      })
      res.write(chunk({}, finish))
      res.end("data: [DONE]\n\n")
    } catch (err) {
      stats.failures++
      stats.lastError = redact(err.message)
      if (err instanceof HttpError) throw err
      await muse.closeTab(acct.id, session).catch(() => {})
      if (err instanceof AuthError) throw new HttpError(401, err.message, "session_expired")
      if (err instanceof QuotaError) {
        setTimeout(() => readUsage(acct, 0), 1500).unref?.()
        throw new HttpError(429, err.message, "quota_spent", 60)
      }
      if (err instanceof PromptTooLongError) throw new HttpError(413, err.message, "prompt_too_long")
      if (!started) {
        const [code, retryAfter] = generationCode(err)
        throw new HttpError(503, err.message || "engine unavailable", code, retryAfter)
      }
      meta.reason = redact(err.message)
      // the status line already said 200 when the stream opened, so the code rides on the frame
      const [code] = generationCode(err)
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify({ error: { message: redact(err.message), type: "engine_error", code: "stream_interrupted", detail: code } })}\n\n`)
        res.end("data: [DONE]\n\n")
      }
    } finally {
      clearTimeout(gate)
      clearInterval(beat)
      if (held) busy.delete(acct.id)
      // what the answer spent shows on the card soon after, read at most every 2 minutes
      if (!ac.signal.aborted) setTimeout(() => readUsage(acct, USAGE_AFTER_CHAT_MS), 1500).unref?.()
      meta.timing = [
        timing.how && `tab=${timing.how}`,
        timing.sent && `sent=${timing.sent}`,
        timing.tabMs != null && `page=${timing.tabMs}ms`,
        timing.firstMs != null && `first=${timing.firstMs}ms`,
      ].filter(Boolean).join(" ")
    }
  }

  async function refresh(req, res, meta) {
    const acct = account(req)
    meta.account = acct.id
    try {
      // Renew, cache the verdict, and write the rotated cookies into any open chat context too.
      const renewed = await muse.refreshAccount(acct)
      json(res, 200, { expires: expiryMs(renewed.cookies_exp) })
    } catch (err) {
      if (err instanceof AuthError) throw new HttpError(401, err.message, "session_expired")
      const [code, retryAfter] = generationCode(err)
      throw new HttpError(503, err.message, code, retryAfter)
    }
  }

  // A video renders on the same page a chat uses, so it holds the account like a chat does:
  // the job is accepted and polled, never waited for.
  async function startVideo(req, res, meta) {
    const acct = account(req)
    meta.account = acct.id
    const payload = await body(req)
    if (busy.has(acct.id) || video?.active?.(acct.id)) throw new HttpError(429, "account busy", "account_busy", 20)
    if (!video) throw new HttpError(503, "this engine has no video renderer", "video_unavailable")
    let job
    try {
      job = await video.start(acct, payload)
    } catch (err) {
      // the renderer says how its own trouble is answered; its code travels with it
      if (err?.status) throw new HttpError(err.status, err.message, err.code || "", err.retryAfter || 0)
      throw err
    }
    json(res, 202, { id: job.id, status: job.status, poll: `/v1/video/${job.id}` })
  }

  // bytes=a-b · bytes=a- · bytes=-n; anything else is not a range this engine honours
  function byteRange(header, size) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || "").trim())
    if (!m || (!m[1] && !m[2])) return null
    if (!m[1]) {
      const len = Number(m[2])
      if (!len) return null
      return { start: Math.max(0, size - len), end: size - 1 }
    }
    const start = Number(m[1])
    const end = m[2] ? Number(m[2]) : size - 1
    if (start > end || start >= size) return null
    return { start, end: Math.min(end, size - 1) }
  }

  // The rendered mp4 as the player asked for it: the whole file, or the bytes of its Range.
  async function media(req, res, id) {
    const file = video?.filePath?.(id) || null
    let size = 0
    try {
      if (!file) throw new Error("no such media")
      size = statSync(file).size
    } catch {
      throw new HttpError(404, "no such media", "media_not_found")
    }
    const range = byteRange(req.headers.range, size)
    if (!range) {
      res.writeHead(200, { "content-type": "video/mp4", "content-length": size, "accept-ranges": "bytes", "cache-control": "no-store" })
      createReadStream(file).on("error", () => res.destroy()).pipe(res)
      return
    }
    res.writeHead(206, {
      "content-type": "video/mp4",
      "content-length": range.end - range.start + 1,
      "content-range": `bytes ${range.start}-${range.end}/${size}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    })
    createReadStream(file, { start: range.start, end: range.end }).on("error", () => res.destroy()).pipe(res)
  }

  const routes = {
    // attach is the debugging address of the fingerprint browser this engine borrowed, if any:
    // the plugin compares it with its own setting to know whether the running engine is the right one.
    "GET /v1/health": (req, res) => json(res, 200, { ok: true, engine: "muse-web", version: VERSION, accounts: store.count(), ...(attach ? { attach } : {}), ...(loginProxy ? { loginProxy } : {}) }),
    "GET /v1/models": (req, res) => {
      authorize(req)
      json(res, 200, { object: "list", data: [{ id: MODEL, object: "model", owned_by: "muse.ai" }] })
    },
    // Account handles only: a connector edition needs to let the user pick one without reading
    // the engine's accounts.json or any cookie.
    "GET /v1/accounts": (req, res) => {
      authorize(req)
      const accounts = store.handles().map((id) => {
        const account = store.get(id)
        // A handle whose entry has no cookies is a leftover: it is listed, never dereferenced.
        if (!account) return { id, label: "", expires: 0, expired: true }
        return { id, label: account.label || "", expires: expiryMs(account.cookies_exp) }
      })
      json(res, 200, { accounts })
    },
    "POST /v1/chat/completions": async (req, res, meta) => {
      authorize(req)
      await chat(req, res, meta)
    },
    "POST /v1/session/refresh": async (req, res, meta) => {
      authorize(req)
      await refresh(req, res, meta)
    },
    // The account's meters as muse.ai's settings page shows them, read in its browser context;
    // the plan line also says whether the next message is quick (page ready) or has to wake it.
    // A reading older than USAGE_STALE_MS is renewed: waited for when there is none yet.
    "GET /v1/usage": async (req, res, meta) => {
      authorize(req)
      const acct = account(req)
      meta.account = acct.id
      let u = muse.usageOf(acct.id)
      const { ready } = muse.state(acct.id)
      // A session muse.ai has forgotten must not be shown as an idle account with old meters:
      // confirm the sign-in over HTTP on every ask. sessionState caches a success for a minute and
      // a refusal for five, and wakes no VM, so a polled card is cheap and an account revoked
      // between two meter readings stops showing "kept" at the next poll, not 30 minutes later.
      try {
        await muse.sessionState(acct)
      } catch (err) {
        if (err instanceof AuthError) throw new HttpError(401, err.message, "session_expired")
      }
      if (ready && !busy.has(acct.id) && (!u || Date.now() - u.at > USAGE_STALE_MS)) {
        const reading = readUsage(acct, USAGE_STALE_MS)
        // under the plugin's 10 s for an engine call; a slower reading shows on the next ask
        if (!u) {
          try {
            u = (await Promise.race([reading, new Promise((r) => setTimeout(r, USAGE_WAIT_MS).unref?.())])) || muse.usageOf(acct.id)
          } catch (err) {
            if (err instanceof AuthError) throw new HttpError(401, err.message, "session_expired")
          }
        } else {
          // a background renewal that fails must not surface as an unhandled rejection
          reading.catch(() => {})
        }
      }
      const status = busy.has(acct.id) ? "正在回答" : ready ? "已就绪" : "闲置，下一条约需 30 秒唤醒"
      const expires = expiryMs(acct.cookies_exp)
      const stale = !u || Date.now() - u.at > USAGE_STALE_MS
      json(res, 200, {
        plan: `${u?.plan || "muse.ai"} · ${status}`,
        windows: u?.windows || [],
        // a reading older than USAGE_STALE_MS is answered as it is, and says so
        stale,
        asOf: u?.at || 0,
        ...(acct.label ? { user: acct.label } : {}),
        ...(expires ? { until: new Date(expires).toISOString() } : {}),
      })
    },
    "POST /v1/shutdown": (req, res) => {
      authorize(req)
      json(res, 200, { ok: true })
      res.once("finish", () => onShutdown())
    },
    "POST /v1/login": async (req, res) => {
      authorize(req)
      // The plugin sends the browser the person picked; an older caller sends no body at all.
      const { browser } = await body(req)
      const id = await logins.start(typeof browser === "string" ? browser.trim() : "")
      json(res, 200, { id, url: `http://127.0.0.1:${port}/login/${id}` })
    },
    // The engine's own counters: how much it answered, where it failed, what it queued out.
    "GET /v1/stats": (req, res) => {
      authorize(req)
      json(res, 200, {
        ok: true,
        engine: "muse-web",
        version: VERSION,
        uptimeMs: Date.now() - startedAt,
        accounts: store.count(),
        busy: busy.size,
        chats: stats.chats,
        failures: stats.failures,
        queueTimeouts: stats.queueTimeouts,
        lastError: stats.lastError,
        sessions: muse.sessionReport?.() || {},
      })
    },
    "POST /v1/video": async (req, res, meta) => {
      authorize(req)
      await startVideo(req, res, meta)
    },
  }

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now()
    // every answer says which request it belongs to, in its headers and in the log line
    const reqId = randomUUID().slice(0, 8)
    res.setHeader("x-muse-request-id", reqId)
    onActivity()
    const url = new URL(req.url, "http://127.0.0.1")
    const meta = { account: "", session: "", reason: "", timing: "" }
    try {
      // A page on the internet can point a name at 127.0.0.1; its requests then arrive with its own
      // Host. Only this engine's own names are served.
      const host = String(req.headers.host || "").toLowerCase()
      const mine = `:${server.address()?.port ?? port}`
      if (host && !LOOPBACK_HOSTS.some((name) => host === name + mine)) throw new HttpError(421, "wrong host", "host_not_allowed")
      const route = routes[`${req.method} ${url.pathname}`]
      let m
      if (route) await route(req, res, meta)
      else if (req.method === "GET" && (m = url.pathname.match(/^\/v1\/video\/([\w-]+)$/))) {
        authorize(req)
        const job = video?.status?.(m[1]) || null
        if (!job) throw new HttpError(404, "no such video", "video_not_found")
        json(res, 200, job)
      } else if (req.method === "GET" && (m = url.pathname.match(/^\/v1\/media\/([\w-]+)$/))) {
        authorize(req)
        await media(req, res, m[1])
      } else if (req.method === "GET" && (m = url.pathname.match(/^\/v1\/login\/([\w-]+)$/))) {
        authorize(req)
        const state = logins.status(m[1])
        if (!state) throw new HttpError(404, "no such login", "login_not_found")
        json(res, 200, state)
      } else if (req.method === "GET" && (m = url.pathname.match(/^\/login\/([\w-]+)$/))) {
        const html = loginPage(logins.status(m[1]), attach)
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
        res.end(html)
      } else throw new HttpError(404, "not found", "not_found")
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      meta.reason = redact(err.message)
      stats.lastError = meta.reason
      if (!res.headersSent && !res.destroyed) fail(res, status, err.message, {
        code: err instanceof HttpError ? err.code : "",
        retryAfter: err instanceof HttpError ? err.retryAfter : 0,
      })
      else if (!res.writableEnded && !res.destroyed) {
        // The status line already said 200. A client that only reads the body still learns the code,
        // so an expired session or a spent quota is not mistaken for a model that said nothing.
        const type = String(res.getHeader("content-type") || "")
        if (type.startsWith("text/event-stream")) {
          const frame = { error: { message: redact(err.message), type: "engine_error", code: err instanceof HttpError ? err.code : "engine_error", status } }
          if (err instanceof HttpError && err.retryAfter) frame.error.retry_after = err.retryAfter
          res.end(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`)
        } else res.end()
      }
    } finally {
      onActivity()
      const at = new Date().toTimeString().slice(0, 8)
      const who = meta.account ? ` account=${meta.account}` : ""
      const ses = meta.session ? ` session=${meta.session.slice(0, 12)}` : ""
      log(`${at} ${res.statusCode} ${req.method} ${url.pathname} req=${reqId}${who}${ses} ${Date.now() - t0}ms${meta.timing ? ` ${meta.timing}` : ""}${meta.tools ? ` tools=${meta.tools}` : ""}${meta.reason ? ` reason=${meta.reason}` : ""}`)
    }
  })
  // a chat may think for minutes; the old 0 let a half-open request sit for ever
  server.requestTimeout = 600_000
  server.headersTimeout = 30_000
  return server
}
