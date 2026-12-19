// Accounts kept by the engine: handle → {cookies, cookies_exp, label, created, lastUsed, lastWoken, vm}.
// Cookies never leave this file except into that account's own browser context and muse.ai requests.
import { copyFileSync, existsSync, readFileSync, renameSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { expiryMs } from "./muse.mjs"
import { writePrivate } from "./paths.mjs"

// What save() writes. Reading also accepts the older shape, where the file held the accounts
// mapping itself with no version around it.
const SCHEMA = 1
const isMap = (value) => !!value && typeof value === "object" && !Array.isArray(value)

export class Store {
  // A half-written file (a power cut, a kill) must not keep the engine from starting ever again:
  // the bytes are renamed aside, the list starts empty, and onCorrupt(file, backup, err) is told
  // where they went. Nothing here throws over a file it cannot read.
  constructor(file, { onCorrupt } = {}) {
    this.file = file
    this.accounts = {}
    if (!existsSync(file)) return
    let raw
    try {
      raw = JSON.parse(readFileSync(file, "utf8"))
    } catch (err) {
      const backup = `${file}.corrupt-${Date.now()}`
      let moved = ""
      try {
        renameSync(file, backup)
        moved = backup
      } catch {
        // Rename can fail while another process holds the file; a copy still keeps the bytes, and
        // this store refuses to write over the only copy it could not move aside.
        try {
          copyFileSync(file, backup)
          moved = backup
        } catch {}
      }
      if (!moved) this.readonly = true
      if (onCorrupt) {
        try {
          onCorrupt(file, moved, err)
        } catch {}
      }
      return
    }
    const wrapped = typeof raw?.schema === "number" && isMap(raw?.accounts)
    const accounts = wrapped ? raw.accounts : raw
    if (isMap(accounts)) this.accounts = accounts
    // A file written by a newer engine keeps its accounts readable here, and this one never writes
    // its older shape back over them.
    if (wrapped && raw.schema > SCHEMA) this.readonly = true
  }

  get(handle) {
    const item = this.accounts[handle]
    return item?.cookies ? { id: handle, label: item.label || "", cookies: item.cookies, cookies_exp: item.cookies_exp || {} } : null
  }

  handles() {
    return Object.keys(this.accounts)
  }

  count() {
    return Object.keys(this.accounts).length
  }

  // When this account was last used or created, in ms; 0 for one an older file never stamped.
  lastUsedAt(handle) {
    const item = this.accounts[handle]
    return Number(item?.lastUsed || item?.created) || 0
  }

  // When this account's VM was last renewed on purpose; survives engine restarts so the 6-hour
  // keep-alive is not postponed forever by every restart.
  lastWokenAt(handle) {
    const item = this.accounts[handle]
    return Number(item?.lastWoken) || 0
  }

  markWoken(handle, at = Date.now()) {
    const item = this.accounts[handle]
    if (!item) return false
    this.accounts[handle] = { ...item, lastWoken: at }
    this.save()
    return true
  }

  save() {
    if (this.readonly) return
    writePrivate(this.file, JSON.stringify({ schema: SCHEMA, accounts: this.accounts }, null, 2) + "\n")
  }

  // label: what Magpie shows for the account; the sign-in time when muse.ai names no one.
  // vm: muse.ai's id for the account's VM, one per account. Signing in again to an account
  // already here renews that one, under its handle and name, rather than adding another.
  add(cookies, exp, label = "", vm = "") {
    const named = typeof label === "string" ? label.trim() : ""
    // A label that ends in 登录 is the engine's own fallback (a sign-in time), not an identity:
    // two different accounts can share a minute. A display name is not unique either, so only an
    // email address is treated as the account; anything else needs the VM id to match.
    const namedAccount = named.includes("@") && !named.endsWith("登录") ? named : ""
    const known =
      (vm && Object.keys(this.accounts).find((h) => this.accounts[h].vm === vm)) ||
      (namedAccount && Object.keys(this.accounts).find((h) => this.accounts[h].label === namedAccount))
    if (known) {
      this.accounts[known] = {
        ...this.accounts[known],
        cookies,
        cookies_exp: exp || {},
        lastUsed: Date.now(),
        ...(vm ? { vm } : {}),
      }
      this.save()
      return { handle: known, expires: expiryMs(exp), label: this.accounts[known].label, again: true }
    }
    const handle = `muse-${randomBytes(6).toString("hex")}`
    const created = Date.now()
    const name = label || `muse.ai ${new Date(created).toLocaleString("sv-SE").slice(0, 16)} 登录`
    // lastUsed starts at created: an account nobody has used yet is still new, not idle.
    this.accounts[handle] = {
      cookies,
      cookies_exp: exp || {},
      label: name,
      created,
      lastUsed: created,
      lastWoken: created,
      ...(vm ? { vm } : {}),
    }
    this.save()
    return { handle, expires: expiryMs(exp), label: name }
  }

  // touch: only real use (a chat, a viewing of the meters) moves lastUsed. Background renewals
  // pass false: a session kept alive overnight is not an account the person used overnight.
  update(handle, cookies, exp, vm = "", { touch = true } = {}) {
    const prev = this.accounts[handle]
    if (!prev) return false
    const same = (a, b) => JSON.stringify(a || {}) === JSON.stringify(b || {})
    const nextExp = exp || {}
    if (!touch && same(prev.cookies, cookies) && same(prev.cookies_exp, nextExp) && (!vm || prev.vm === vm)) return false
    this.accounts[handle] = {
      ...prev,
      cookies,
      cookies_exp: nextExp,
      ...(vm ? { vm } : {}),
      ...(touch ? { lastUsed: Date.now() } : {}),
    }
    this.save()
    return true
  }

  // Use, as opposed to a keep-alive: the startup prewarm wakes only accounts touched in the last
  // day, so a personal account list does not pay for every VM the moment the engine starts.
  // An account that is no longer here is not an error; it is gone.
  touch(handle) {
    const item = this.accounts[handle]
    if (!item) return
    this.accounts[handle] = { ...item, lastUsed: Date.now() }
    this.save()
  }

  remove(handle) {
    if (!this.accounts[handle]) return
    delete this.accounts[handle]
    this.save()
  }
}
