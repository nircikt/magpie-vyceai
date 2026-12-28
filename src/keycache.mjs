// 本机 Key 缓存：站点只在创建时返回一次 secret，之后只能看掩码，
// 所以「已经有了就别再建」必须靠自己缓存 —— 有缓存且仍有效就直接复用，绝不重复建 Key。
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export const CACHE_FILE = "vyceai-keys.json"
export const CACHE_VERSION = 1

// 插件自己的数据目录（win32 %LOCALAPPDATA%\magpie-vyceai，其它 ~/.cache/magpie-vyceai）
export function keyCachePath({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const explicit = String(env.MAGPIE_VYCEAI_KEY_CACHE ?? "").trim()
  if (explicit) return explicit
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(env.USERPROFILE || home, "AppData", "Local")
    return path.join(base, "magpie-vyceai", CACHE_FILE)
  }
  const base = env.HOME || home
  return path.join(base, ".cache", "magpie-vyceai", CACHE_FILE)
}

export function readKeyCache(accountId, { file, read = readFileSync } = {}) {
  const id = String(accountId ?? "").trim()
  if (!id || !file) return null
  try {
    const data = JSON.parse(String(read(file, "utf8")))
    const entry = data?.accounts?.[id]
    if (!entry || typeof entry.secret !== "string" || entry.secret.length < 10) return null
    return entry
  } catch {
    return null
  }
}

// 返回写入后的整份缓存（便于测试断言）
export function writeKeyCache(accountId, entry, { file, read = readFileSync, write = writeFileSync, mkdir = mkdirSync } = {}) {
  const id = String(accountId ?? "").trim()
  if (!id || !file) return null
  let data = { version: CACHE_VERSION, accounts: {} }
  try {
    const parsed = JSON.parse(String(read(file, "utf8")))
    if (parsed && typeof parsed === "object" && parsed.accounts && typeof parsed.accounts === "object") data = parsed
  } catch {}
  data.version = CACHE_VERSION
  data.accounts = { ...data.accounts, [id]: entry }
  try { mkdir(path.dirname(file), { recursive: true }) } catch {}
  write(file, `${JSON.stringify(data, null, 2)}\n`)
  return data
}

export function forgetKeyCache(accountId, { file, read = readFileSync, write = writeFileSync } = {}) {
  const id = String(accountId ?? "").trim()
  if (!id || !file) return null
  try {
    const data = JSON.parse(String(read(file, "utf8")))
    if (data?.accounts?.[id]) {
      delete data.accounts[id]
      write(file, `${JSON.stringify(data, null, 2)}\n`)
    }
    return data
  } catch {
    return null
  }
}
