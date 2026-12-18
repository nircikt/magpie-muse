// Video jobs: muse.ai's chat also makes short videos from a prompt. The request goes into the
// account's open chat page; the page shows `chat-video-placeholder` while it renders, then a
// `hatch-chat-attachment-presentation-video` card. The card opens a lightbox holding a <video>
// whose src is a blob: URL — those bytes exist only inside that browser, so they are fetched
// there (fetch → ArrayBuffer in window.__mv) and carried out in base64 chunks.
//
// One job per account: a render owns the account's page for minutes. A finished job keeps its
// record for half an hour so the caller can still ask for its state, its file, or its bytes.
import { chmodSync, closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeSync } from "node:fs"
import { randomUUID } from "node:crypto"
import os from "node:os"
import path from "node:path"

const ASPECTS = ["16:9", "9:16", "4:3", "3:4", "1:1", "21:9"]
const MIN_SECONDS = 4
const MAX_SECONDS = 30
// A 30-second clip measured ~50 MB; past this the page is telling us something else.
const MAX_BYTES = 80 << 20
// 2 MB, cut down to a multiple of 3: a full chunk's base64 then carries no padding, so the
// pieces decode one by one and still join into the file the page reported.
const CHUNK = (2 << 20) - ((2 << 20) % 3)
// The page says "quota spent" or "that failed" within this window of the message going out.
const ACCEPT_MS = 20_000
// A chat reply still streaming on the page would swallow the prompt: wait for it, briefly.
const IDLE_MS = 15_000
const DEFAULT_TIMEOUT_MS = 360_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 30 * 60_000
const KEEP_DONE_MS = 30 * 60_000
const SWEEP_MS = 60_000

const CARD = '[data-testid="hatch-chat-attachment-presentation-video"]'
const PLACEHOLDER = '[data-testid="chat-video-placeholder"]'
// muse.ai's own wording for an allowance that is gone, and for a render that did not happen.
const QUOTA = /已用完使用[额額]度|[额額]度不足|[积積]分不足|[达達]到上限|out of credits|usage limit|reached your (?:weekly )?limit/i
const FAILED = /视频.{0,16}(?:失败|失敗|出错|出錯|无法生成|無法生成|不支持)|(?:失败|失敗|出错|出錯|无法|無法).{0,16}视频|failed to generate|generation failed|something went wrong|could ?n.t (?:generate|create)/i

// What the page says about the render right now. Bubble text is blanked out first: the user's
// own prompt (and the model's prose) must never read as a notice from muse.ai.
const PROBE_JS = `(function(){
  var ph = document.querySelectorAll(${JSON.stringify(PLACEHOLDER)}).length;
  var cards = document.querySelectorAll(${JSON.stringify(CARD)}).length;
  var t = document.body ? (document.body.innerText || '') : '';
  document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]').forEach(function(b){
    var s = (b.innerText || '').trim(); if (s) t = t.split(s).join(' ');
  });
  t = t.slice(-1500);
  var quota = ${String(QUOTA)}.test(t);
  return JSON.stringify({placeholder: ph, cards: cards, text: t, quota: quota});
})()`

// A reply that is still streaming holds the composer; sending then would lose the prompt.
const BUSY_JS = `(function(){
  return !!(document.querySelector('[data-testid="hatch-composer-stop-button"]')
    || document.querySelector('button[aria-label*="Stop" i]')
    || document.querySelector('button[aria-label*="停止"]'));
})()`

// A render left over from an earlier attempt would put a card in this thread that is not this
// job's. Next.js's router changes threads without dropping the page's VM connection.
const NEW_THREAD_JS = `(function(){
  if (location.pathname === '/thread/new') return 'here';
  var r = window.next && window.next.router;
  if (r && typeof r.push === 'function') { r.push('/thread/new'); return 'router'; }
  location.href = '/thread/new';
  return 'href';
})()`

const THREAD_JS = `(function(){
  return location.pathname === '/thread/new' && !!document.querySelector('textarea');
})()`

// The card of this job, not one the conversation already had: cards[base] is the new one.
// deep: some builds put the open handler on the thumbnail rather than the card itself.
const clickCard = (base, deep = false) => `(function(index, deep){
  var nodes = document.querySelectorAll(${JSON.stringify(CARD)});
  if (!nodes.length) return 'no-card';
  var el = nodes[Math.min(index, nodes.length - 1)] || nodes[nodes.length - 1];
  try { el.scrollIntoView({ block: 'center', inline: 'nearest' }); } catch (e) {}
  if (deep) {
    var inner = el.querySelector('button, [role="button"], video, img');
    if (inner) { inner.click(); return 'clicked-inner'; }
  }
  el.click();
  return 'clicked';
})(${Number(base) || 0},${deep ? "true" : "false"})`

const LIGHTBOX_JS = `(function(){
  var box = document.querySelector('[data-hatch-media-lightbox]');
  if (!box) return JSON.stringify({open: false});
  var v = box.querySelector('video');
  if (!v) return JSON.stringify({open: true, video: false});
  return JSON.stringify({
    open: true,
    video: true,
    src: v.currentSrc || v.src || '',
    duration: Number.isFinite(v.duration) ? v.duration : 0,
    ready: v.readyState || 0,
    width: v.videoWidth || 0,
    height: v.videoHeight || 0
  });
})()`

// Escape is the page's own way out of the lightbox; the in-page fallback covers a focused
// element that swallowed the key.
const CLOSE_JS = `(function(){
  var box = document.querySelector('[data-hatch-media-lightbox]');
  if (!box) return 'closed';
  var opts = {key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true};
  try { document.dispatchEvent(new KeyboardEvent('keydown', opts)); } catch (e) {}
  try { window.dispatchEvent(new KeyboardEvent('keydown', opts)); } catch (e) {}
  var b = box.querySelector('button[aria-label*="close" i], button[aria-label*="关闭"], button[aria-label*="關閉"]');
  if (b) b.click();
  return document.querySelector('[data-hatch-media-lightbox]') ? 'still' : 'closed';
})()`

// blob: → bytes, kept in the page's own window: the only place that URL resolves.
const loadBlob = (src) => `(async function(src){
  try {
    var r = await fetch(src, {cache: 'no-store'});
    if (!r.ok) return JSON.stringify({error: 'HTTP ' + r.status});
    var b = new Uint8Array(await r.arrayBuffer());
    window.__mv = b;
    return JSON.stringify({size: b.length, type: r.headers.get('content-type') || ''});
  } catch (e) {
    return JSON.stringify({error: String((e && e.message) || e)});
  }
})(${JSON.stringify(String(src || ""))})`

// One slice of window.__mv as base64. 0x8000 arguments per call keeps apply() inside limits.
const chunkOf = (offset, length) => `(function(off, len){
  var b = window.__mv;
  if (!b || !b.length) return JSON.stringify({error: 'no buffer'});
  var end = Math.min(off + len, b.length);
  var s = b.subarray(off, end), out = '', step = 0x8000;
  for (var k = 0; k < s.length; k += step) {
    out += String.fromCharCode.apply(null, s.subarray(k, Math.min(k + step, s.length)));
  }
  return JSON.stringify({b64: btoa(out)});
})(${Number(offset) || 0},${Number(length) || 0})`

const DROP_JS = `(function(){ try { window.__mv = null; delete window.__mv; } catch (e) {} return true; })()`

const stamp = () => new Date().toTimeString().slice(0, 8)
const tidy = (text) => String(text || "").replace(/\s+/g, " ").trim().slice(0, 120)
// Log lines end up in bug reports: keep the cookie-shaped parts out of them.
const safe = (text) =>
  String(text ?? "")
    .replace(/\bBearer\s+\S+/gi, "Bearer ***")
    .replace(/\b(hatch_[a-z_]+)=([^;\s]+)/gi, "$1=***")

const positive = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback)

// An error the server can turn into a status: validation of a start, or a job's own end.
export class VideoError extends Error {
  constructor(code, message, status = 0) {
    super(message)
    this.name = "VideoError"
    this.code = code
    this.status = status || (code === "account_busy" ? 429 : code === "invalid_request" ? 400 : 500)
    this.retryAfter = code === "account_busy" ? 1 : 0
  }
}

// The shortest form of the ask that muse.ai acts on. Duration and ratio only work through the
// prompt, so they are spelled out; a missing one is simply left out.
export function videoPrompt(prompt, seconds = 0, aspect = "") {
  const ask = ["生成一段视频。"]
  if (seconds) ask.push(`时长约 ${Math.round(seconds)} 秒。`)
  if (aspect) ask.push(`画面比例 ${aspect}。`)
  ask.push("只输出视频，不要解释。")
  return `${String(prompt || "").trim()}\n\n${ask.join("")}`
}

// The ratio the file actually has, when it is one of the six the page offers.
export function aspectFromPixels(width, height) {
  const w = Number(width)
  const h = Number(height)
  if (!(w > 0 && h > 0)) return ""
  const ratio = w / h
  let best = ""
  let gap = Infinity
  for (const label of ASPECTS) {
    const [aw, ah] = label.split(":").map(Number)
    const d = Math.abs(ratio - aw / ah)
    if (d < gap) {
      gap = d
      best = label
    }
  }
  // A 21:9 clip letterboxed into 16:9 still reads as 21:9 in the pair of numbers; only a clear
  // match counts, everything else stays unnamed rather than wrong.
  return gap <= 0.06 * (1 + ratio) ? best : ""
}

export class VideoJobs {
  // muse: the engine's Muse (home/send). store: accounts, read by handle. dir: the engine's data
  // directory; files land in dir/media. holdAccount/releaseAccount let the caller keep an account
  // to itself while its render runs; isAccountBusy says a reply is already using it.
  constructor({
    muse,
    store = null,
    dir,
    log = () => {},
    isAccountBusy = () => false,
    holdAccount = () => {},
    releaseAccount = () => {},
    renderTimeoutMs = DEFAULT_TIMEOUT_MS,
    pollMs = 1_500,
  } = {}) {
    this.muse = muse
    this.store = store
    this.dir = dir || path.join(os.tmpdir(), "muse-web-video")
    this.mediaDir = path.join(this.dir, "media")
    this.log = log
    this.isAccountBusy = isAccountBusy
    this.holdAccount = holdAccount
    this.releaseAccount = releaseAccount
    this.timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, positive(renderTimeoutMs, DEFAULT_TIMEOUT_MS)))
    this.pollMs = Math.max(200, positive(pollMs, 1_500))
    this.jobs = new Map()
    this.sweep = null
    this.stopped = false
    mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 })
    try { chmodSync(this.mediaDir, 0o700) } catch {}
  }

  // Whether this account has a render that has not finished: the caller refuses new work on it.
  active(accountId) {
    for (const job of this.jobs.values()) if (job.accountId === accountId && !job.finishedAt) return true
    return false
  }

  // Validates and queues one render; the work goes on in the background and reports through
  // status(). Throws VideoError (400 invalid_request, 429 account_busy) before anything starts.
  start(acct, body) {
    if (this.stopped) throw new VideoError("engine_stopping", "引擎正在关闭，新的视频任务没有开始", 503)
    const account = this.account(acct)
    const { prompt, seconds, aspect } = this.request(body)
    if (this.active(account.id) || this.busy(account.id)) {
      throw new VideoError("account_busy", "这个账号正在生成视频，等它结束再开始下一个", 429)
    }
    const job = {
      id: randomUUID(),
      accountId: account.id,
      account,
      prompt,
      seconds,
      aspect,
      timeoutMs: this.timeoutFor(body.timeout_ms),
      text: videoPrompt(prompt, seconds, aspect),
      status: "queued",
      phase: "queued",
      startedAt: Date.now(),
      finishedAt: 0,
      result: null,
      error: null,
      cancelled: false,
      held: false,
      waiters: new Set(),
    }
    this.jobs.set(job.id, job)
    this.sweepOn()
    // One turn later, so a caller that asks immediately sees `queued` rather than a race.
    const kick = setImmediate(() => {
      this.run(job).catch((err) => {
        job.status = "failed"
        job.phase = "failed"
        job.error = job.error || { code: "generation_failed", message: String(err?.message || err) }
        job.finishedAt ||= Date.now()
      })
    })
    kick.unref?.()
    return { id: job.id, status: "queued" }
  }

  // The job as the caller sees it: null for an id this engine never had (or has forgotten).
  status(id) {
    const job = this.jobs.get(String(id ?? ""))
    if (!job) return null
    return {
      id: job.id,
      status: job.status,
      phase: job.phase,
      startedAt: job.startedAt,
      elapsedMs: (job.finishedAt || Date.now()) - job.startedAt,
      ...(job.result ? { result: { ...job.result } } : {}),
      ...(job.error ? { error: { code: job.error.code, message: job.error.message } } : {}),
    }
  }

  // The saved file of a finished job, for the route that serves it.
  filePath(id) {
    const job = this.jobs.get(String(id ?? ""))
    return job?.status === "done" && job.result ? job.result.path : null
  }

  // Shutdown: every render is dropped and its timers cleared. The files already written stay.
  async stop() {
    this.stopped = true
    this.sweepOff()
    const jobs = [...this.jobs.values()]
    this.jobs.clear()
    await Promise.all(jobs.map(async (job) => {
      job.cancelled = true
      job.status = "failed"
      job.phase = "failed"
      job.error = { code: "cancelled", message: "引擎在视频生成完成前关闭了" }
      job.finishedAt ||= Date.now()
      for (const wake of [...job.waiters]) {
        try { wake(new VideoError("cancelled", "任务已取消")) } catch {}
      }
      job.waiters.clear()
      await this.release(job)
    }))
  }

  // ---- one job, start to file -----------------------------------------------------------------

  async run(job) {
    if (this.stopped || job.cancelled) return
    let page = null
    try {
      job.status = "running"
      job.phase = "opening"
      await this.hold(job)
      const how = await this.muse.home(job.account)
      page = this.pageOf(job.accountId)
      if (!page) throw new VideoError("page_unavailable", "muse.ai 的聊天页没有打开，稍后重试")
      job.how = String(how || "")

      // The prompt goes out on the page's current thread; a video the thread already had is
      // counted first, so the card this job produces is recognisably new.
      job.phase = "sending"
      await this.prepare(job, page)
      await this.waitIdle(job, page)
      const base = await this.probe(page)
      const sent = await this.muse.send(page, job.text)
      if (sent === "not-sent") throw new VideoError("send_failed", "消息没有发出去（输入框还在，发送按钮没有响应）")
      const sentAt = Date.now()
      const deadline = job.startedAt + job.timeoutMs

      job.phase = "waiting"
      await this.waitAccepted(job, page, base, sentAt, deadline)
      job.phase = "rendering"
      await this.waitCard(job, page, base, deadline)

      job.phase = "downloading"
      const shown = await this.openCard(job, page, base.cards)
      await this.closeLightbox(page)
      // A page that revokes the blob when the lightbox closes gets one more try: the card is
      // still there, so it opens again and its src is read afresh.
      const saved = await this.save(job, page, shown.src, () => this.openCard(job, page, base.cards, { quiet: true }))
      const seconds = shown.duration > 0 ? Math.round(shown.duration * 10) / 10 : (job.seconds || 0)
      job.result = {
        path: saved.path,
        urlPath: `/v1/media/${job.id}`,
        bytes: saved.bytes,
        mime: "video/mp4",
        seconds,
        aspect: job.aspect || aspectFromPixels(shown.width, shown.height),
      }
      job.status = "done"
      job.phase = "done"
    } catch (err) {
      const failure = this.failure(err, job)
      // The page is kept, not closed: the next request reuses it, so leave no lightbox and no
      // leftover buffer behind. Only a page that could not be opened is the caller's to drop.
      if (page && !page.closed) {
        await this.closeLightbox(page).catch(() => {})
        await page.js(DROP_JS, { timeoutMs: 15_000 }).catch(() => {})
      }
      job.status = "failed"
      job.phase = "failed"
      job.error = { code: failure.code, message: failure.message || "视频没有生成" }
    } finally {
      job.finishedAt ||= Date.now()
      job.account = null // the cookies stay in the store, not in a finished job's record
      await this.release(job)
      try { this.log(`${stamp()} ${this.line(job)}`) } catch {}
    }
  }

  // video account=… id=… bytes=… seconds=… ms=…  ·  video account=… id=… failed code=… reason=… ms=…
  line(job) {
    const ms = job.finishedAt - job.startedAt
    if (job.status === "done" && job.result) {
      return `video account=${job.accountId} id=${job.id} bytes=${job.result.bytes} seconds=${job.result.seconds} ms=${ms}`
    }
    return `video account=${job.accountId} id=${job.id} failed code=${job.error?.code || "generation_failed"} reason=${safe(job.error?.message || "")} ms=${ms}`
  }

  // Held for as long as the render runs, whatever the outcome.
  async hold(job) {
    await this.holdAccount(job.accountId)
    job.held = true
  }

  async release(job) {
    if (!job.held) return
    job.held = false
    try { await this.releaseAccount(job.accountId) } catch {}
  }

  // The page muse.home() leaves in place for this account. Muse keeps it under accounts.
  pageOf(accountId) {
    const page = this.muse?.accounts?.get?.(accountId)?.home?.page
    return page && !page.closed ? page : null
  }

  // A page still answering would take the prompt for an interruption; give it a moment.
  async waitIdle(job, page) {
    const end = Date.now() + IDLE_MS
    while (await page.js(BUSY_JS, { timeoutMs: 15_000 }).catch(() => false)) {
      this.check(job, page)
      if (Date.now() > end) break
      await this.wait(job, 500)
    }
  }

  // What an earlier attempt may have left on the page: an open lightbox, or a render that is
  // still going. The second one matters — its card would otherwise be read as this job's.
  async prepare(job, page) {
    const box = await this.lightbox(page)
    if (box.open) await this.closeLightbox(page)
    const now = await this.probe(page)
    if (!now.placeholder) return
    await page.js(NEW_THREAD_JS, { timeoutMs: 20_000 }).catch(() => "none")
    const end = Date.now() + 30_000
    while (Date.now() < end) {
      this.check(job, page)
      if (await page.js(THREAD_JS, { timeoutMs: 15_000 }).catch(() => false)) return
      await this.wait(job, 200)
    }
    throw new VideoError("page_unavailable", "上一个视频还在生成，muse.ai 没能打开新对话")
  }

  // Until the page shows this job is being worked on: the placeholder or the card. Within the
  // first 20 s a notice about a spent allowance or a refusal ends the job at once.
  async waitAccepted(job, page, base, sentAt, deadline) {
    for (;;) {
      this.check(job, page)
      const now = await this.probe(page)
      if (now.cards > base.cards || now.placeholder > base.placeholder) return
      if (Date.now() - sentAt <= ACCEPT_MS) {
        if (now.quota) throw new VideoError("quota_spent", "muse.ai 提示视频生成额度已经用完")
        if (FAILED.test(now.text)) throw new VideoError("generation_failed", `muse.ai 没有生成视频：${tidy(now.text)}`)
      }
      if (Date.now() > deadline) {
        throw new VideoError("video_timeout", `等了 ${Math.round((Date.now() - sentAt) / 1000)} 秒，muse.ai 没有开始生成视频`)
      }
      await this.wait(job, this.pollMs)
    }
  }

  // Until the finished card appears. The placeholder only says "accepted", not "done".
  async waitCard(job, page, base, deadline) {
    for (;;) {
      this.check(job, page)
      const now = await this.probe(page)
      if (now.cards > base.cards) return
      if (now.quota) throw new VideoError("quota_spent", "muse.ai 提示视频生成额度已经用完")
      if (FAILED.test(now.text)) throw new VideoError("generation_failed", `muse.ai 的视频没有生成：${tidy(now.text)}`)
      if (Date.now() > deadline) {
        throw new VideoError("video_timeout", `等了 ${Math.round((Date.now() - job.startedAt) / 1000)} 秒，视频还没有生成完`)
      }
      await this.wait(job, this.pollMs)
    }
  }

  // Clicks the new card and reads what its lightbox holds. quiet: failure is reported as null,
  // which is how the second attempt after a revoked blob is asked for.
  async openCard(job, page, base, { quiet = false } = {}) {
    const clicked = await page.js(clickCard(base), { timeoutMs: 30_000 }).catch(() => "error")
    if (clicked === "no-card" && !quiet) throw new VideoError("generation_failed", "找不到刚生成的视频卡片")
    const at = Date.now()
    const end = Date.now() + 20_000
    let seen = null
    let deep = false
    while (Date.now() < end) {
      if (!quiet) this.check(job, page)
      const box = await this.lightbox(page)
      if (box.video && box.src) {
        seen = box
        // duration is 0 until the metadata lands; the clip itself is there either way
        if (box.duration > 0 || box.ready >= 1) return box
      }
      // The card took the click but nothing opened: the handler may sit on the thumbnail.
      if (!box.open && !deep && Date.now() - at > 2_000) {
        deep = true
        await page.js(clickCard(base, true), { timeoutMs: 30_000 }).catch(() => "")
      }
      await this.wait(job, 300)
    }
    if (seen) return seen
    if (quiet) return null
    throw new VideoError("generation_failed", "视频卡片点开后没有可播放的视频")
  }

  async lightbox(page) {
    const raw = await page.js(LIGHTBOX_JS, { timeoutMs: 30_000 }).catch(() => "{}")
    let d = {}
    try { d = JSON.parse(String(raw || "{}")) } catch {}
    return {
      open: !!d.open,
      video: !!d.video,
      src: String(d.src || ""),
      duration: Number(d.duration) || 0,
      ready: Number(d.ready) || 0,
      width: Number(d.width) || 0,
      height: Number(d.height) || 0,
    }
  }

  // Escape out of the lightbox: the next request must find the chat page as it was.
  async closeLightbox(page) {
    if (!page || page.closed) return false
    for (const type of ["keyDown", "keyUp"]) {
      await page
        .send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 })
        .catch(() => {})
    }
    const state = await page.js(CLOSE_JS, { timeoutMs: 15_000 }).catch(() => "unknown")
    return state === "closed"
  }

  // blob: → dir/media/<id>.part → <id>.mp4, with the byte count checked against the page.
  async save(job, page, src, reopen) {
    const part = path.join(this.mediaDir, `${job.id}.part`)
    const file = path.join(this.mediaDir, `${job.id}.mp4`)
    try {
      let got = await this.load(job, page, src)
      if (!got.ok) {
        const again = await reopen().catch(() => null)
        if (!again?.src) throw new VideoError("generation_failed", `视频数据取不回来：${got.error || "blob 已失效"}`)
        got = await this.load(job, page, again.src)
        if (!got.ok) throw new VideoError("generation_failed", `视频数据取不回来：${got.error || "blob 已失效"}`)
      }
      if (got.size > MAX_BYTES) {
        throw new VideoError("generation_failed", `视频太大（${(got.size / (1 << 20)).toFixed(1)} MB，上限 80 MB），这一次没有保存`)
      }
      await this.chunks(job, page, part, got.size)
      const onDisk = statSync(part).size
      if (onDisk !== got.size) {
        throw new VideoError("generation_failed", `视频大小对不上：页面说 ${got.size} 字节，写下来只有 ${onDisk} 字节`)
      }
      try { chmodSync(part, 0o600) } catch {}
      renameSync(part, file)
      return { path: file, bytes: onDisk }
    } catch (err) {
      rmSync(part, { force: true })
      throw err
    } finally {
      if (page && !page.closed) await page.js(DROP_JS, { timeoutMs: 15_000 }).catch(() => {})
    }
  }

  // Asks the page to pull the blob into window.__mv. The bytes never leave the browser here.
  async load(job, page, src) {
    const raw = await page
      .js(loadBlob(src), { awaitPromise: true, timeoutMs: 180_000 })
      .catch((err) => JSON.stringify({ error: err?.message || String(err) }))
    let d = {}
    try { d = JSON.parse(String(raw || "{}")) } catch {}
    if (d.error) return { ok: false, error: tidy(d.error) }
    const size = Number(d.size) || 0
    if (!size) return { ok: false, error: "视频是空的" }
    return { ok: true, size }
  }

  // window.__mv out in CHUNK-sized base64 pieces, appended to the .part file as they arrive.
  async chunks(job, page, part, size) {
    const fd = openSync(part, "w", 0o600)
    try {
      for (let off = 0; off < size;) {
        this.check(job, page)
        const len = Math.min(CHUNK, size - off)
        const raw = await page
          .js(chunkOf(off, len), { awaitPromise: true, timeoutMs: 180_000 })
          .catch((err) => JSON.stringify({ error: err?.message || String(err) }))
        let d = {}
        try { d = JSON.parse(String(raw || "{}")) } catch {}
        if (d.error) throw new VideoError("generation_failed", `视频第 ${off} 字节处读不出来：${tidy(d.error)}`)
        const b64 = String(d.b64 || "")
        if (!b64) throw new VideoError("generation_failed", `视频第 ${off} 字节处读出来是空的`)
        const buf = Buffer.from(b64, "base64")
        if (buf.length !== len) {
          throw new VideoError("generation_failed", `视频第 ${off} 字节处分片长度不对（${buf.length} ≠ ${len}）`)
        }
        for (let at = 0; at < buf.length;) at += writeSync(fd, buf, at, buf.length - at)
        off += len
      }
    } finally {
      closeSync(fd)
    }
  }

  // ---- small pieces ---------------------------------------------------------------------------

  request(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new VideoError("invalid_request", "请求体必须是 JSON 对象", 400)
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : ""
    if (!prompt) throw new VideoError("invalid_request", "prompt 不能为空，需要是非空字符串", 400)
    return { prompt, seconds: this.seconds(body.seconds), aspect: this.aspect(body.aspect) }
  }

  seconds(value) {
    if (value === undefined || value === null || value === "") return 0
    const n = Number(value)
    if (!Number.isFinite(n)) throw new VideoError("invalid_request", `seconds 必须是 ${MIN_SECONDS}–${MAX_SECONDS} 之间的数字`, 400)
    if (n < MIN_SECONDS || n > MAX_SECONDS) {
      throw new VideoError("invalid_request", `seconds 只能是 ${MIN_SECONDS}–${MAX_SECONDS} 秒`, 400)
    }
    return n
  }

  aspect(value) {
    if (value === undefined || value === null) return ""
    const text = String(value).trim()
    if (!text) return ""
    if (!ASPECTS.includes(text)) throw new VideoError("invalid_request", `aspect 只能是 ${ASPECTS.join("、")} 之一`, 400)
    return text
  }

  timeoutFor(value) {
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) return this.timeoutMs
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)))
  }

  account(acct) {
    const id = acct && typeof acct.id === "string" ? acct.id.trim() : ""
    if (!id) throw new VideoError("invalid_request", "没有指定用哪个账号生成视频", 400)
    const known = this.store?.get?.(id)
    return known ? { ...known, id } : { ...(acct || {}), id }
  }

  busy(accountId) {
    try { return !!this.isAccountBusy(accountId) } catch { return false }
  }

  async probe(page) {
    const raw = await page.js(PROBE_JS, { timeoutMs: 30_000 }).catch(() => "{}")
    let d = {}
    try { d = JSON.parse(String(raw || "{}")) } catch {}
    return {
      placeholder: Number(d.placeholder) || 0,
      cards: Number(d.cards) || 0,
      text: String(d.text || ""),
      quota: !!d.quota,
    }
  }

  check(job, page) {
    if (job.cancelled) throw new VideoError("cancelled", "任务已取消")
    if (!page || page.closed) throw new VideoError("page_unavailable", "muse.ai 的页面已经关闭")
  }

  // A timer that stop() can cut short, so a shutdown is not waited out by a poll interval.
  wait(job, ms) {
    return new Promise((resolve, reject) => {
      if (job.cancelled) {
        reject(new VideoError("cancelled", "任务已取消"))
        return
      }
      const wake = (err) => {
        clearTimeout(timer)
        job.waiters.delete(wake)
        if (err) reject(err)
        else resolve()
      }
      const timer = setTimeout(() => wake(), Math.max(0, ms))
      timer.unref?.()
      job.waiters.add(wake)
    })
  }

  // What a failed run is reported as. The page's own wording decides most of it; the rest is
  // where the run was when it broke.
  failure(err, job) {
    if (err instanceof VideoError) return err
    if (job.cancelled) return new VideoError("cancelled", "任务已取消")
    const text = String(err?.message || err || "视频没有生成")
    const name = err?.constructor?.name || err?.name || ""
    if (name === "AuthError" || /登出|重新登录|401/.test(text)) return new VideoError("page_unavailable", text)
    if (name === "QuotaError" || QUOTA.test(text)) return new VideoError("quota_spent", text)
    if (/页面|输入框|加载|浏览器|page|browser/i.test(text)) return new VideoError("page_unavailable", text)
    if (/超时|timeout|timed out|没有回应/i.test(text)) return new VideoError("video_timeout", text)
    const code = typeof err?.code === "string" && err.code ? err.code : "generation_failed"
    return new VideoError(code, text)
  }

  sweepOn() {
    if (this.sweep || this.stopped) return
    this.sweep = setInterval(() => this.sweepNow(), SWEEP_MS)
    this.sweep.unref?.()
  }

  sweepOff() {
    if (!this.sweep) return
    clearInterval(this.sweep)
    this.sweep = null
  }

  sweepNow() {
    const now = Date.now()
    for (const [id, job] of this.jobs) {
      if (job.finishedAt && now - job.finishedAt > KEEP_DONE_MS) this.jobs.delete(id)
    }
    if (!this.jobs.size) this.sweepOff()
  }
}
