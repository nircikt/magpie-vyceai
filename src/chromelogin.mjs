// 方式⓪：全程自动 —— 从本机 Chrome 已登录的会话取 Cookie，校验后自动建 API Key。
// 不关浏览器、不装驱动、不粘 Cookie：Cookie 由装在 Chrome 里的 MV3 扩展用 chrome.cookies 读出，
// 经本机回环 daemon 交给插件（所以 Chrome 127+ 的 App-Bound Encryption 不再是问题）。
import { SITE } from "./provider.mjs"
import { failedOf } from "./auth.mjs"
import { successItem, me, createApiKey, KEY_NAME } from "./console.mjs"
import { getCookieHeader, isBridgeError } from "./bridge.mjs"

export const CHROME_LOGIN_DOMAIN = "vyceai.com"
export const CHROME_LOGIN_PAGE = `${SITE}/dashboard`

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

// 方式⓪主入口：读到 Cookie → /api/me 校验 → /api/keys 建 Key → success
export async function chromeBridgeLogin({ signal, deps = {} } = {}) {
  const { fetchImpl = globalThis.fetch, ...bridgeDeps } = deps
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
    const { secret, id } = await createApiKey(header, KEY_NAME, { fetchImpl, signal })
    return successItem({ secret, id, user, cookieHeader: header, source: "chrome-bridge" })
  } catch (error) {
    return failedOf(error)
  }
}
