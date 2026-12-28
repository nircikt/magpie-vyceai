// 本机 cookie bridge 的零依赖客户端：找到/拉起 daemon、带 token 调 /get。
// daemon 由 magpie-cookie-bridge 提供（https://github.com/nircikt/magpie-cookie-bridge），
// 它自己不做任何解密，只是把请求转给已装在本机 Chrome 里的 MV3 扩展，由 chrome.cookies 读。
import { spawn as nodeSpawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export const BRIDGE_HOST = "127.0.0.1"
export const BRIDGE_DEFAULT_PORT = 17892
export const HEALTH_TIMEOUT_MS = 1_200
export const START_TIMEOUT_MS = 6_000
export const CONNECT_WAIT_MS = 10_000
export const COOKIE_TIMEOUT_MS = 20_000
export const BRIDGE_DIR_NAME = "cookie-bridge"

// daemon 端口：MAGPIE_COOKIE_BRIDGE_PORT，非法值回落到 17892
export function bridgePort({ env = process.env } = {}) {
  const n = Number(String(env.MAGPIE_COOKIE_BRIDGE_PORT ?? "").trim() || BRIDGE_DEFAULT_PORT)
  return Number.isFinite(n) && n > 0 && n < 65536 ? n : BRIDGE_DEFAULT_PORT
}

// token / 数据目录：与 daemon 的 lib/constants.mjs 保持一致
export function bridgeDataDir({ env = process.env, home = os.homedir() } = {}) {
  const custom = String(env.MAGPIE_COOKIE_BRIDGE_DIR ?? "").trim()
  if (custom) return custom
  return path.join(home, ".config", "magpie", BRIDGE_DIR_NAME)
}

export function readBridgeToken({ env, home, read = readFileSync } = {}) {
  const file = path.join(bridgeDataDir({ env, home }), "token")
  try {
    const token = String(read(file, "utf8")).trim()
    return token.length >= 32 ? token : ""
  } catch {
    return ""
  }
}

export function nodeExecutable({ env = process.env } = {}) {
  const explicit = String(env.MAGPIE_NODE ?? "").trim()
  if (explicit) return explicit
  if (process.versions.bun || process.versions.electron) return "node"
  return process.execPath
}

// daemon 入口候选：显式环境变量 → installer 的固定目录 → npm -g → 与本插件并排的开发目录
export function bridgeEntryCandidates({ env = process.env, platform = process.platform, home = os.homedir(), dirname } = {}) {
  const out = []
  const explicit = String(env.MAGPIE_COOKIE_BRIDGE_DAEMON ?? "").trim()
  if (explicit) out.push(explicit)
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(env.USERPROFILE || home, "AppData", "Local")
    out.push(path.join(base, "MagpieCookieBridge", "daemon", "bridge.mjs"))
    const npmRoot = path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "node_modules")
    out.push(path.join(npmRoot, "magpie-cookie-bridge", "daemon", "bridge.mjs"))
  } else {
    out.push(path.join(home, ".local", "share", "magpie-cookie-bridge", "daemon", "bridge.mjs"))
    out.push(path.join("/usr", "local", "lib", "node_modules", "magpie-cookie-bridge", "daemon", "bridge.mjs"))
  }
  // 开发态：插件与 bridge 仓库同级（<workspace>/magpie-vyceai 与 <workspace>/magpie-cookie-bridge）
  if (dirname) out.push(path.resolve(dirname, "..", "..", "magpie-cookie-bridge", "daemon", "bridge.mjs"))
  return [...new Set(out)]
}

export function resolveBridgeEntry({ exists = existsSync, ...rest } = {}) {
  return bridgeEntryCandidates(rest).find((p) => exists(p)) ?? ""
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function bridgeUrl(urlPath, { env } = {}) {
  return `http://${BRIDGE_HOST}:${bridgePort({ env })}${urlPath}`
}

function bridgeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function isBridgeError(error) {
  return Boolean(error && typeof error === "object" && typeof error.code === "string" && BRIDGE_ERROR_CODES.has(error.code))
}

export const BRIDGE_ERROR_CODES = new Set([
  "daemon-missing", "spawn-failed", "daemon-timeout", "no-token", "unauthorized",
  "extension-not-connected", "extension-timeout", "too-many-requests", "bad-request", "bridge-failed",
])

async function jsonCall(url, { fetchImpl = globalThis.fetch, method = "GET", headers, body, timeoutMs = HEALTH_TIMEOUT_MS, signal } = {}) {
  const ctrl = new AbortController()
  const timeout = setTimeout(() => ctrl.abort(bridgeError("bridge-failed", "bridge request timeout")), timeoutMs)
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  try {
    const res = await fetchImpl(url, {
      method,
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...(headers ?? {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: merged,
    })
    const text = await res.text().catch(() => "")
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = null }
    return { status: res.status, ok: res.ok, json, text }
  } finally {
    clearTimeout(timeout)
  }
}

export async function bridgeHealth({ env, fetchImpl, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  try {
    const res = await jsonCall(bridgeUrl("/health", { env }), { fetchImpl, timeoutMs })
    if (!res.ok || !res.json?.ok) return null
    return res.json
  } catch {
    return null
  }
}

// 已经起来就什么都不做；没起来就 spawn 一个 detached daemon 并等 /health 可用
export async function ensureBridge({
  env = process.env, platform = process.platform, home = os.homedir(),
  exists = existsSync, spawnImpl = nodeSpawn, fetchImpl = globalThis.fetch,
  sleepImpl = sleep, startTimeoutMs = START_TIMEOUT_MS, dirname,
} = {}) {
  const ready = await bridgeHealth({ env, fetchImpl })
  if (ready) return ready

  const entry = resolveBridgeEntry({ env, platform, home, dirname, exists })
  if (!entry) {
    throw bridgeError(
      "daemon-missing",
      "没有找到 cookie bridge daemon：请先安装 magpie-cookie-bridge" +
        "（npm i -D github:nircikt/magpie-cookie-bridge，或把仓库放到插件同级），" +
        "也可以用 MAGPIE_COOKIE_BRIDGE_DAEMON 指向 daemon/bridge.mjs",
    )
  }

  let spawnErr = null
  let child = null
  try {
    child = spawnImpl(nodeExecutable({ env }), [entry], {
      detached: true, stdio: "ignore", windowsHide: true,
      env: { ...process.env, ...env },
    })
    child?.on?.("error", (error) => { spawnErr = error })
    child?.unref?.()
  } catch (error) {
    throw bridgeError("spawn-failed", `无法启动 cookie bridge daemon：${error?.message ?? error}`)
  }

  const deadline = Date.now() + startTimeoutMs
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw bridgeError("spawn-failed", `无法启动 cookie bridge daemon：${spawnErr.message}（可用 MAGPIE_NODE 指向 node 可执行文件）`)
    }
    await sleepImpl(150)
    const health = await bridgeHealth({ env, fetchImpl })
    if (health) return health
  }
  throw bridgeError("daemon-timeout", `cookie bridge daemon 在 ${startTimeoutMs}ms 内没有就绪：${entry}`)
}

// 等扩展连上来（Chrome 刚启动 / service worker 刚醒都需要一点时间）
export async function waitForExtension({ env, fetchImpl, sleepImpl = sleep, now = Date.now, connectWaitMs = CONNECT_WAIT_MS } = {}) {
  const deadline = now() + Math.max(0, connectWaitMs)
  while (true) {
    const health = await bridgeHealth({ env, fetchImpl })
    if (health?.extensionConnected) return true
    if (now() >= deadline) return false
    await sleepImpl(300)
  }
}

export async function requestCookies({ domain, url, timeoutMs = COOKIE_TIMEOUT_MS, env, fetchImpl, signal } = {}) {
  const token = readBridgeToken({ env })
  if (!token) throw bridgeError("no-token", "读不到 cookie bridge 的 token 文件（daemon 是否启动过？数据目录：~/.config/magpie/cookie-bridge）")
  const target = domain ? { domain } : { url }
  const res = await jsonCall(bridgeUrl("/get", { env }), {
    fetchImpl, method: "POST", signal,
    headers: { "x-magpie-token": token },
    body: { ...target, timeoutMs },
    timeoutMs: timeoutMs + 5_000,
  })
  const code = res.json?.error?.code ?? ""
  if (res.ok && Array.isArray(res.json?.cookies)) return res.json.cookies
  if (res.status === 401) throw bridgeError("unauthorized", "cookie bridge 拒绝了 token（token 文件与 daemon 不一致）")
  if (code === "extension-timeout") throw bridgeError("extension-timeout", "Chrome 扩展没有在超时内回应（Chrome 是否在运行？扩展是否被停用？）")
  if (code === "too-many-requests") throw bridgeError("too-many-requests", "同时进行的 cookie 请求太多，请稍后重试")
  throw bridgeError("bridge-failed", `cookie bridge /get ${res.status}：${res.json?.error?.message ?? res.text ?? ""}`.slice(0, 300))
}

// RFC6265 语义拼 Cookie 头：path 前缀匹配、https 才带 secure、同名取最长 path
export function cookieHeaderOf(cookies, { url } = {}) {
  const list = Array.isArray(cookies) ? cookies : []
  const parsed = url ? new URL(url) : null
  const reqPath = parsed?.pathname || "/"
  const host = parsed?.hostname || ""
  const kept = list.filter((cookie) => {
    if (!cookie?.name || cookie.value == null) return false
    if (parsed && cookie.secure && parsed.protocol !== "https:") return false
    const p = cookie.path || "/"
    // 没有 URL（只给了域名）时不做 path 过滤：调用方要的是“这个站点能看到的全部 Cookie”
    if (parsed) {
      const prefixOk = reqPath === p || p === "/" || reqPath.startsWith(p.endsWith("/") ? p : `${p}/`)
      if (!prefixOk) return false
    }
    if (parsed && cookie.hostOnly === false) {
      const domain = String(cookie.domain || "").replace(/^\./, "")
      if (domain && host && host !== domain && !host.endsWith(`.${domain}`)) return false
    }
    return true
  })
  kept.sort((a, b) => String(b.path || "/").length - String(a.path || "/").length)
  const seen = new Set()
  const out = []
  for (const cookie of kept) {
    if (seen.has(cookie.name)) continue
    seen.add(cookie.name)
    out.push(`${cookie.name}=${cookie.value}`)
  }
  return out.join("; ")
}

export const isUrl = (target) => /^https?:\/\//i.test(String(target ?? "").trim())

// 读一条本站的 Cookie 头：target 可以是域名（vyceai.com）或完整 URL
export async function getCookieHeader(target, deps = {}) {
  const value = String(target ?? "").trim()
  if (!value) throw bridgeError("bad-request", "getCookieHeader 需要域名或 URL")
  const url = isUrl(value) ? value : ""
  await ensureBridge(deps)
  await waitForExtension(deps)
  const cookies = await requestCookies({ ...(url ? { url } : { domain: value }), env: deps.env, fetchImpl: deps.fetchImpl, signal: deps.signal })
  return cookieHeaderOf(cookies, url ? { url } : {})
}

export async function stopBridge({ env, fetchImpl } = {}) {
  const token = readBridgeToken({ env })
  if (!token) return false
  try {
    const res = await jsonCall(bridgeUrl("/shutdown", { env }), { fetchImpl, method: "POST", headers: { "x-magpie-token": token }, timeoutMs: 2_000 })
    return res.ok
  } catch {
    return false
  }
}
