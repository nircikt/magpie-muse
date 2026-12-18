// What the engine keeps between runs. A file it cannot read must not keep it from starting, and the
// account list must survive a restart intact.
import test, { afterEach, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Store } from "../engine/store.mjs"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let dir
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "mw-store-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})
const fileIn = () => path.join(dir, "accounts.json")

test("a corrupt accounts file starts empty and keeps its bytes aside", () => {
  const file = fileIn()
  writeFileSync(file, "{oops")

  let store
  assert.doesNotThrow(() => {
    store = new Store(file)
  }, "a half-written file must not keep the engine from starting")
  assert.deepEqual(store.handles(), [])
  assert.equal(store.count(), 0)
  assert.equal(store.get("muse-ok"), null)

  const backups = readdirSync(dir).filter((name) => name.startsWith("accounts.json.corrupt-"))
  assert.equal(backups.length, 1, `expected one accounts.json.corrupt-* backup, found: ${readdirSync(dir).join(", ")}`)
  assert.equal(readFileSync(path.join(dir, backups[0]), "utf8"), "{oops", "the backup holds the unreadable bytes")
})

test("accounts are added, read, updated, touched and removed", async () => {
  const file = fileIn()
  const store = new Store(file)

  const first = store.add({ sid: "a" }, { sid: 1 }, "Alice")
  assert.match(first.handle, /^muse-[0-9a-f]+$/)
  assert.equal(first.label, "Alice")
  assert.deepEqual(store.handles(), [first.handle])
  assert.equal(store.count(), 1)

  const found = store.get(first.handle)
  assert.equal(found.id, first.handle)
  assert.equal(found.label, "Alice")
  assert.deepEqual(found.cookies, { sid: "a" })
  assert.deepEqual(found.cookies_exp, { sid: 1 })
  assert.equal(store.get("muse-missing"), null, "an unknown handle reads as null")

  const second = store.add({ sid: "b" }, { sid: 2 }, "Bob")
  assert.equal(store.count(), 2)
  assert.deepEqual(store.handles().sort(), [first.handle, second.handle].sort())

  store.update(first.handle, { sid: "a2" }, { sid: 9 })
  assert.deepEqual(store.get(first.handle).cookies, { sid: "a2" })
  assert.deepEqual(store.get(first.handle).cookies_exp, { sid: 9 })
  assert.equal(store.get(first.handle).label, "Alice", "update keeps the label")

  const before = JSON.parse(readFileSync(file, "utf8")).accounts[first.handle].lastUsed
  assert.equal(typeof before, "number", "every account is stamped with when it was last used")
  await sleep(5)
  store.touch(first.handle)
  const after = JSON.parse(readFileSync(file, "utf8")).accounts[first.handle].lastUsed
  assert.ok(after > before, `touch moved lastUsed from ${before} to ${after}`)
  assert.deepEqual(store.get(first.handle).cookies, { sid: "a2" }, "touch keeps the cookies")

  const beforeUnknown = readFileSync(file, "utf8")
  assert.doesNotThrow(() => store.touch("muse-missing"))
  assert.equal(store.count(), 2, "an unknown handle is not added")
  assert.equal(readFileSync(file, "utf8"), beforeUnknown, "an unknown handle writes nothing")

  store.remove(first.handle)
  assert.equal(store.get(first.handle), null)
  assert.deepEqual(store.handles(), [second.handle])
  assert.doesNotThrow(() => store.remove("muse-missing"))
  assert.equal(store.count(), 1)
})

test("the file is versioned, and a new Store reads back the same accounts", () => {
  const file = fileIn()
  const store = new Store(file)
  const alice = store.add({ sid: "a" }, { sid: 1 }, "Alice")
  const bob = store.add({ sid: "b" }, {}, "Bob")

  const text = readFileSync(file, "utf8")
  assert.match(text, /"schema"\s*:\s*1/)
  assert.equal(JSON.parse(text).schema, 1)

  const reopened = new Store(file)
  assert.deepEqual(reopened.handles().sort(), [alice.handle, bob.handle].sort())
  assert.equal(reopened.count(), 2)
  for (const handle of [alice.handle, bob.handle]) {
    assert.deepEqual(reopened.get(handle), store.get(handle))
  }
})
