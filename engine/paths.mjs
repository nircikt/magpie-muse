import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs"
import { randomBytes } from "node:crypto"
import os from "node:os"
import path from "node:path"

export const DEFAULT_PORT = 18611

export function dataDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.MUSE_WEB_HOME) return env.MUSE_WEB_HOME
  if (platform === "darwin") return path.posix.join(home, "Library", "Application Support", "muse-web")
  if (platform === "win32") return path.win32.join(env.APPDATA || path.win32.join(home, "AppData", "Roaming"), "muse-web")
  return path.posix.join(env.XDG_DATA_HOME || path.posix.join(home, ".local", "share"), "muse-web")
}

export function enginePort(env = process.env) {
  const n = Number(env.MUSE_WEB_ENGINE_PORT)
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT
}

// Owner-only where the platform has modes; Windows keeps the user profile's own ACL.
export function writePrivate(file, contents) {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, contents, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch {}
  renameSync(tmp, file)
}

export function engineKey(dir) {
  const file = path.join(dir, "engine.key")
  mkdirSync(dir, { recursive: true })
  for (let i = 0; i < 20; i++) {
    if (existsSync(file)) {
      // A key someone copied in, or one an older build created with wider rights, is tightened here.
      try { chmodSync(file, 0o600) } catch {}
      const key = readFileSync(file, "utf8").trim()
      if (key) return key
      // Another engine created the file and has not written its key yet; give it a moment.
      pause(25)
      continue
    }
    try {
      const key = randomBytes(24).toString("hex")
      // "wx" makes creation exclusive: two engines starting together cannot each install a key.
      const fd = openSync(file, "wx", 0o600)
      writeSync(fd, key + "\n")
      closeSync(fd)
      try { chmodSync(file, 0o600) } catch {}
      return key
    } catch (err) {
      if (err.code !== "EEXIST") throw err
    }
  }
  // The file is there but empty (a crash between create and write): replace it atomically.
  const key = randomBytes(24).toString("hex")
  writePrivate(file, key + "\n")
  return key
}

// A few runtimes refuse Atomics.wait on the main thread; a short spin is enough for this wait.
function pause(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) { /* the file is being written by another process */ }
  }
}
