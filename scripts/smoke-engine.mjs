#!/usr/bin/env node
// Smoke test for the engine: start engine/main.mjs as a child against a throwaway MUSE_WEB_HOME,
// check the loopback surface it serves before any account exists, then ask it to stop. No browser
// starts (MUSE_WEB_PREWARM=0) and no traffic leaves 127.0.0.1, so it runs on a bare CI runner.
//
// Run: node scripts/smoke-engine.mjs
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const ENGINE = path.join(ROOT, "engine", "main.mjs")
const packageVersion = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version

const HEALTH_TIMEOUT_MS = 10_000
const EXIT_TIMEOUT_MS = 5_000
const REQUEST_TIMEOUT_MS = 5_000
const TAIL_LINES = 20

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// A port nothing listens on: bind :0, read the port the kernel gave out, release it.
async function freePort() {
  const probe = net.createServer()
  probe.unref()
  await new Promise((resolve, reject) => {
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", resolve)
  })
  const { port } = probe.address()
  await new Promise((resolve) => probe.close(resolve))
  return Number(port)
}

// Plain node:http with agent:false, so no keep-alive socket outlives the check.
function request(port, method, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: pathname, headers, agent: false, timeout: REQUEST_TIMEOUT_MS },
      (res) => {
        const chunks = []
        res.on("data", (chunk) => chunks.push(chunk))
        res.on("error", reject)
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          let json = null
          try { json = text ? JSON.parse(text) : null } catch {}
          resolve({ status: res.statusCode, text, json })
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error(`${method} ${pathname} timed out after ${REQUEST_TIMEOUT_MS} ms`)))
    req.on("error", reject)
    req.end()
  })
}

const home = mkdtempSync(path.join(os.tmpdir(), "muse-web-smoke-"))
const port = await freePort()

const child = spawn(process.execPath, [ENGINE], {
  cwd: ROOT,
  env: {
    ...process.env,
    MUSE_WEB_HOME: home,
    MUSE_WEB_ENGINE_PORT: String(port),
    MUSE_WEB_PREWARM: "0",
    MUSE_WEB_VERIFY_LOGIN: "0",
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
})

// Output is kept, not printed, unless something fails: the engine logs to stderr and to
// <home>/engine.log.
const KEEP = 64 * 1024
let stdout = ""
let stderr = ""
child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout = (stdout + chunk).slice(-KEEP) })
child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-KEEP) })

let exit = null
const exited = new Promise((resolve) => {
  child.once("exit", (code, signal) => { exit = { code, signal }; resolve(exit) })
  // A spawn failure (node not found, main.mjs missing) never emits "exit".
  child.once("error", (error) => { exit = { code: null, signal: null, error }; resolve(exit) })
})

async function waitHealthy() {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS
  let last = "no answer yet"
  while (Date.now() < deadline) {
    if (exit) {
      throw new Error(`engine exited before /v1/health answered${exit.error ? `: ${exit.error.message}` : ` (code ${exit.code}, signal ${exit.signal})`}`)
    }
    try {
      const res = await request(port, "GET", "/v1/health")
      if (res.status === 200 && res.json) return res.json
      last = `HTTP ${res.status} ${res.text.slice(0, 200)}`
    } catch (error) {
      last = error.message
    }
    await sleep(200)
  }
  throw new Error(`no healthy /v1/health within ${HEALTH_TIMEOUT_MS} ms (last: ${last})`)
}

try {
  const health = await waitHealthy()
  assert.equal(health.engine, "muse-web", `health.engine is ${JSON.stringify(health.engine)}, expected "muse-web"`)
  assert.equal(health.version, packageVersion, `engine version ${JSON.stringify(health.version)} != package.json ${packageVersion}`)
  assert.equal(health.accounts, 0, `a fresh MUSE_WEB_HOME reported ${health.accounts} accounts`)

  const key = readFileSync(path.join(home, "engine.key"), "utf8").trim()
  assert.ok(key.length >= 32, `engine.key holds ${key.length} chars, expected the engine's 24-byte hex key`)
  const auth = { authorization: `Bearer ${key}` }

  const anonymous = await request(port, "GET", "/v1/accounts")
  assert.equal(anonymous.status, 401, `an authorized route answered ${anonymous.status} without the key`)
  assert.equal(anonymous.json?.error?.code, "engine_key_invalid", `unauthenticated answer: ${anonymous.text.slice(0, 200)}`)

  // The engine's own counters. Optional across revisions (older trees served 404 here), so its
  // absence is tolerated; when it answers, it must agree that no account is known yet.
  const stats = await request(port, "GET", "/v1/stats", auth)
  assert.ok(stats.status === 200 || stats.status === 404, `GET /v1/stats answered ${stats.status}: ${stats.text.slice(0, 200)}`)
  if (stats.status === 200) {
    assert.equal(stats.json?.engine, "muse-web", `/v1/stats engine is ${JSON.stringify(stats.json?.engine)}`)
    assert.equal(stats.json?.accounts, 0, `/v1/stats reported ${stats.json?.accounts} accounts`)
  }

  const accounts = await request(port, "GET", "/v1/accounts", auth)
  assert.equal(accounts.status, 200, `GET /v1/accounts answered ${accounts.status}: ${accounts.text.slice(0, 200)}`)
  assert.ok(Array.isArray(accounts.json?.accounts), `GET /v1/accounts body: ${accounts.text.slice(0, 200)}`)
  assert.equal(accounts.json.accounts.length, 0, `a fresh MUSE_WEB_HOME listed ${accounts.json.accounts.length} accounts`)

  const shutdown = await request(port, "POST", "/v1/shutdown", auth)
  assert.equal(shutdown.status, 200, `POST /v1/shutdown answered ${shutdown.status}: ${shutdown.text.slice(0, 200)}`)
  const stopped = await Promise.race([exited, sleep(EXIT_TIMEOUT_MS).then(() => null)])
  assert.ok(stopped, `the engine was still running ${EXIT_TIMEOUT_MS} ms after POST /v1/shutdown`)
  assert.equal(stopped.code, 0, `the engine exited with code ${stopped.code} (signal ${stopped.signal})`)

  console.log(
    `ok engine=muse-web version=${health.version} port=${port} accounts=0 key=${key.length}ch ` +
      `stats=${stats.status} shutdown=200 exit=${stopped.code}`,
  )
} catch (error) {
  process.exitCode = 1
  console.error(`FAIL ${error.message}`)
  const tail = (stderr.trim() || stdout.trim()).split(/\r?\n/).slice(-TAIL_LINES)
  if (tail.join("")) {
    console.error(`--- engine output (last ${tail.length} lines) ---`)
    for (const line of tail) console.error(`  ${line}`)
  }
} finally {
  // A failed run must not leave the engine behind. A healthy one has exited by now.
  if (!exit) {
    try { child.kill() } catch {}
    const stopped = await Promise.race([exited, sleep(2_000).then(() => null)])
    if (!stopped) {
      try { child.kill("SIGKILL") } catch {}
      await Promise.race([exited, sleep(1_000).then(() => null)])
      console.error(`note: sent SIGKILL to engine process ${child.pid}`)
    }
  }
  rmSync(home, { recursive: true, force: true })
}
