// 控制台接口（Cookie 鉴权）：/api/me 查会话、/api/keys 建 Key —— 全部注入 fetch，便于单测
import { SITE } from "./provider.mjs"
import { normalizeCookie, successOf } from "./auth.mjs"

export const CONSOLE_TIMEOUT_MS = 15_000
export const KEY_NAME = "magpie-vyceai"
const MAX_SNIPPET = 300

export const meUrl = (base = SITE) => `${base}/api/me`
export const keysUrl = (base = SITE) => `${base}/api/keys`

// 上游报错正文只留一段，避免把整页 HTML 灌进登录错误
export function snippet(text, max = MAX_SNIPPET) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

async function call(url, { fetchImpl, cookieHeader, body, timeoutMs = CONSOLE_TIMEOUT_MS, method = "GET", signal }) {
  const ctrl = new AbortController()
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort(new Error("console timeout"))
      reject(new Error("Vyce AI 控制台请求超时"))
    }, timeoutMs)
  })
  const work = (async () => {
    const res = await fetchImpl(url, {
      method,
      headers: {
        cookie: cookieHeader,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: merged,
    })
    const text = await res.text().catch(() => "")
    return { status: res.status, ok: res.ok, text }
  })()
  try { return await Promise.race([work, timeout]) }
  finally { clearTimeout(timer) }
}

// 未登录时站点返回 HTTP 200 + {"user":null}：invalid 只由 401/403 判定
export async function me(cookieHeader, { fetchImpl, base = SITE, timeoutMs, signal } = {}) {
  const cookie = normalizeCookie(cookieHeader)
  if (!cookie) return { user: null, status: 0, invalid: true }
  const res = await call(meUrl(base), { fetchImpl, cookieHeader: cookie, timeoutMs, signal })
  if (res.status === 401 || res.status === 403) return { user: null, status: res.status, invalid: true }
  if (!res.ok) throw new Error(`Vyce AI /api/me ${res.status}：${snippet(res.text)}`)
  let body
  try { body = JSON.parse(res.text) } catch { throw new Error(`Vyce AI /api/me 返回非 JSON：${snippet(res.text)}`) }
  const user = body?.user && typeof body.user === "object" ? body.user : null
  return { user, status: res.status, invalid: false }
}

export async function createApiKey(cookieHeader, name = KEY_NAME, { fetchImpl, base = SITE, timeoutMs, signal } = {}) {
  const cookie = normalizeCookie(cookieHeader)
  if (!cookie) throw new Error("缺少控制台 Cookie")
  const res = await call(keysUrl(base), { fetchImpl, cookieHeader: cookie, body: { name }, method: "POST", timeoutMs, signal })
  if (!res.ok) throw new Error(`Vyce AI /api/keys ${res.status}：${snippet(res.text)}`)
  let body
  try { body = JSON.parse(res.text) } catch { throw new Error(`Vyce AI /api/keys 返回非 JSON：${snippet(res.text)}`) }
  const secret = String(body?.secret ?? body?.key ?? "").trim()
  if (!secret) throw new Error(`Vyce AI /api/keys 未返回 secret：${snippet(res.text)}`)
  return { secret, id: body?.id ?? null }
}

// 登录成功项：type 最后写；key/access 必须在顶层
export function successItem({ secret, id, user, cookieHeader, source, keyName = KEY_NAME, at , extra = {} } = {}) {
  const accountId = String(user?.email ?? user?.id ?? "")
  return successOf({
    key: secret,
    access: secret,
    expires: 0,
    accountId,
    uid: String(user?.id ?? ""),
    metadata: {
      ...(cookieHeader ? { cookieHeader } : {}),
      keyName,
      keyId: id ?? null,
      source,
      importedAt: new Date(at ?? Date.now()).toISOString(),
      ...extra,
    },
  })
}

// 方式③：粘贴控制台 Cookie → 校验会话 → 新建 Key
export async function cookieLogin(rawCookie, { signal, fetchImpl, base = SITE, timeoutMs, at } = {}) {
  const cookie = normalizeCookie(rawCookie)
  if (!cookie) return { type: "failed", error: "请粘贴 Cookie" }
  try {
    const { user } = await me(cookie, { fetchImpl, base, timeoutMs, signal })
    if (!user) return { type: "failed", error: "Cookie 无效或已过期" }
    const { secret, id } = await createApiKey(cookie, KEY_NAME, { fetchImpl, base, timeoutMs, signal })
    return successItem({ secret, id, user, cookieHeader: cookie, source: "cookie", at })
  } catch (error) {
    return { type: "failed", error: String(error?.message ?? error ?? "登录失败").slice(0, 500) }
  }
}
