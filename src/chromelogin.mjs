// 方式⓪：全程自动 —— 从本机 Chrome 已登录的会话取 Cookie，校验后复用/创建 API Key。
// 不关浏览器、不装驱动、不粘 Cookie：Cookie 由装在 Chrome 里的 MV3 扩展用 chrome.cookies 读出，
// 经本机回环 daemon 交给插件（所以 Chrome 127+ 的 App-Bound Encryption 不再是问题）。
//
// 站点只在「创建」时返回一次 secret，之后列表只有掩码，因此这里带一个本机 Key 缓存：
// 已经建过且仍然有效就复用，绝不重复创建（避免账号里堆一长串同名 Key）。
import { SITE, BASE } from "./provider.mjs"
import { failedOf } from "./auth.mjs"
import { successItem, me, createApiKey, KEY_NAME } from "./console.mjs"
import { getCookieHeader, isBridgeError } from "./bridge.mjs"
import { keyCachePath, readKeyCache, writeKeyCache } from "./keycache.mjs"

export const CHROME_LOGIN_DOMAIN = "vyceai.com"
export const CHROME_LOGIN_PAGE = `${SITE}/dashboard`
export const KEY_CHECK_TIMEOUT_MS = 8_000

const INSTALL_HINT =
  "安装本机 bridge：npm i -D github:nircikt/magpie-cookie-bridge，" +
  "然后跑一次它的 scripts/install.ps1 装 Chrome 扩展（一次性，装完保持启用即可）"

// 把 bridge 的各种失败翻成能直接照做的中文提示
export function bridgeHint(error) {
  const message = String(error?.message ?? error ?? "登录失败")
  if (!isBridgeError(error)) return message.slice(0, 500)
  switch (error.code) {
    case "daemon-missing":
      return `没找到本机 cookie bridge daemon。${INSTALL_HINT}`
    case "spawn-failed":
      return `cookie bridge daemon 无法启动（${message}）。${INSTALL_HINT}`
    case "daemon-timeout":
      return `cookie bridge daemon 启动超时：${message}`
    case "no-token":
      return `cookie bridge 还没初始化：先跑一次 SDK（node sdk/cli.mjs --health）或重启 magpie 后再试`
    case "unauthorized":
      return "cookie bridge 的 token 不匹配：删掉 ~/.config/magpie/cookie-bridge/token 后重试（daemon 会重新生成）"
    case "extension-not-connected":
    case "extension-timeout":
      return "Chrome 扩展没有连上：确认 Chrome 正在运行、扩展「Magpie Cookie Bridge」已启用（chrome://extensions 里开关为蓝、徽标显示 on）"
    case "too-many-requests":
      return "同时进行的 cookie 请求太多，请稍后重试"
    default:
      return `读取 Chrome 登录状态失败：${message}`.slice(0, 500)
  }
}

// 缓存里的 Key 还能不能用：只有明确的 401/403 才算失效（网络抖动不该让我们再建一把）
export async function cachedKeyWorks(secret, { fetchImpl = globalThis.fetch, base = BASE, signal, timeoutMs = KEY_CHECK_TIMEOUT_MS } = {}) {
  if (!secret) return false
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error("key check timeout")), timeoutMs)
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  try {
    const res = await fetchImpl(`${base}/models`, { headers: { authorization: `Bearer ${secret}` }, signal: merged })
    await res.text().catch(() => "")
    return res.status !== 401 && res.status !== 403
  } catch {
    return true
  } finally {
    clearTimeout(timer)
  }
}

// 方式⓪主入口：读 Cookie → /api/me 校验 → 复用缓存 Key（有效）或建一把新的 → success
export async function chromeBridgeLogin({ signal, deps = {} } = {}) {
  const {
    fetchImpl = globalThis.fetch, now = Date.now,
    cachePath, read = undefined, write = undefined,
    ...bridgeDeps
  } = deps
  if (signal?.aborted) return failedOf("登录已取消")

  let header = ""
  try {
    header = await getCookieHeader(CHROME_LOGIN_DOMAIN, { ...bridgeDeps, signal })
  } catch (error) {
    return failedOf(bridgeHint(error))
  }
  if (!header) {
    return failedOf(`Chrome 里没有 vyce.ai 的登录 Cookie：请先在 Chrome 打开 ${CHROME_LOGIN_PAGE} 登录，再回来点登录（不用关闭浏览器）`)
  }

  try {
    const { user } = await me(header, { fetchImpl, signal })
    if (!user) return failedOf("Chrome 里的 vyce.ai 会话已失效：请在该浏览器里重新登录后重试")

    const accountId = String(user.email ?? user.id ?? "")
    const file = cachePath ?? keyCachePath(bridgeDeps.env ? { env: bridgeDeps.env } : undefined)
    const cached = readKeyCache(accountId, { file, ...(read ? { read } : {}) })

    if (cached?.secret && await cachedKeyWorks(cached.secret, { fetchImpl, signal })) {
      return successItem({
        secret: cached.secret, id: null, user, cookieHeader: header,
        source: "chrome-bridge", extra: { reused: true, cachedAt: cached.at ?? null },
      })
    }

    const { secret, id } = await createApiKey(header, KEY_NAME, { fetchImpl, signal })
    if (accountId) {
      writeKeyCache(accountId, { secret, keyName: KEY_NAME, at: new Date(now()).toISOString() },
        { file, ...(read ? { read } : {}), ...(write ? { write } : {}) })
    }
    return successItem({
      secret, id, user, cookieHeader: header,
      source: "chrome-bridge", extra: { reused: false },
    })
  } catch (error) {
    return failedOf(error)
  }
}
