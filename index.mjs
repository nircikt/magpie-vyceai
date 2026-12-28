// Vyce AI magpie provider 插件 —— 只做装配，协议细节在 src/
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import {
  PROVIDER, PROVIDER_NAME, SITE, BASE, ICON, SDK,
  REFERRAL_CODE, SIGNUP_URL, modelsForConfig, modelsForProvider,
} from "./src/provider.mjs"
import { tokenOf, normalizeToken, normalizeCookie, successOf, failedOf } from "./src/auth.mjs"
import { createRelay } from "./src/relay.mjs"
import { createCatalogReader } from "./src/catalog.mjs"
import { readUsage } from "./src/usage.mjs"
import { browserCookieLogin, profileCandidates, vyceCookieHeader } from "./src/browser.mjs"
import { controlledBrowserLogin, controlledProfileDir, findControlledExe } from "./src/controlled.mjs"
import { extensionBridgeLogin, EXT_PORT_BASE, EXT_PORTS } from "./src/extension.mjs"
import { cookieLogin, KEY_NAME } from "./src/console.mjs"
import { errorResponse } from "./src/errors.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version
const USER_AGENT = `magpie-vyceai/${VERSION}`
const getHeaders = () => ({ "user-agent": USER_AGENT })
const EXTENSION_DIR = fileURLToPath(new URL("./extension", import.meta.url))

export const VyceAiPlugin = async (input, options) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch

  const catalog = createCatalogReader({ fetchImpl, getHeaders })
  const makeRelay = (getAuth) => createRelay({
    fetchImpl, getAuth, tokenOf, getHeaders,
  })

  return {
    config: async (cfg) => {
      if (cfg == null || typeof cfg !== "object") return
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(),
        searches: false,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 4,                 // 实测站点允许 4 并发 / 20 req/min

      methods: [
        {
          type: "api",
          label: "Vyce AI API key（可选填控制台 Cookie 显示额度）",
          prompts: [
            {
              key: "key",
              type: "password",
              message: "Vyce AI API key（控制台 › API keys，形如 sk-…）",
              placeholder: "sk-…",
              validate: (v) => String(v ?? "").trim().length >= 10 ? undefined : "API key 太短",
            },
            {
              key: "cookie",
              type: "text",
              message: "控制台 Cookie（可选）：F12 › Application › Cookies › vyceai.com，复制 vyce_session 的值或整条 Cookie 头；留空或填 - 跳过",
              placeholder: "留空跳过，对话不受影响",
            },
          ],
          authorize: (inputs) => {
            const key = normalizeToken(inputs?.key)
            if (key.length < 10) return failedOf(new Error("API key 太短"))
            const cookie = normalizeCookie(inputs?.cookie)
            return successOf({
              key,
              ...(cookie ? { metadata: { cookieHeader: cookie } } : {}),
            })
          },
        },
        {
          // 方式②：读取本机浏览器已登录的 vyceai 会话（浏览器需先退出），自动建 Key
          type: "oauth",
          label: "读取本机浏览器登录（自动建 API Key）",
          authorize(_inputs, ctx = {}) {
            return {
              url: `${SITE}/dashboard`,
              method: "auto",
              instructions: "读取本机 Chrome/Edge 里已登录的 vyceai 会话并自动创建 API Key（浏览器需先完全退出，含后台/托盘）；读取期间会起一个临时无头实例，读完自动关闭。",
              callback: (_code, cbCtx = {}) => browserCookieLogin({
                signal: cbCtx?.signal ?? ctx?.signal,
                deps: { fetchImpl },
              }),
            }
          },
        },
        {
          // 方式④：受控浏览器登录 —— 插件自己的持久 profile，不碰日常浏览器
          type: "oauth",
          label: "受控浏览器登录（不动日常浏览器，自动建 Key）",
          authorize(_inputs, ctx = {}) {
            return {
              url: `${SITE}/dashboard`,
              method: "auto",
              instructions: "会在独立的小窗口里打开 vyceai；你登录一次就会自动创建 API Key 并关窗（不会动你日常浏览器的标签页）。",
              callback: (_code, cbCtx = {}) => controlledBrowserLogin({
                signal: cbCtx?.signal ?? ctx?.signal,
                deps: { fetchImpl },
              }),
            }
          },
        },
        {
          // 方式③：兜底 —— 粘贴控制台 Cookie，校验后同样自动建 Key
          type: "oauth",
          label: "粘贴控制台 Cookie（自动建 Key）",
          prompts: [
            {
              key: "cookie",
              type: "password",
              message: "vyceai 控制台 Cookie（F12 › Application › Cookies › vyceai.com 的 vyce_session，或整条 Cookie 头）",
              validate: (v) => normalizeCookie(v) ? undefined : "请粘贴 Cookie",
            },
          ],
          authorize(inputs, ctx = {}) {
            const cookie = normalizeCookie(inputs?.cookie)
            if (!cookie) return failedOf("请粘贴 Cookie")
            return {
              url: `${SITE}/dashboard`,
              method: "auto",
              instructions: "校验 Cookie 并新建 API Key…",
              callback: (_code, cbCtx = {}) => cookieLogin(cookie, {
                signal: cbCtx?.signal ?? ctx?.signal,
                fetchImpl,
              }),
            }
          },
        },
        {
          // 方式⑤：浏览器扩展桥 —— 不关浏览器、读真实 profile 的登录态（由扩展的 chrome.cookies 授权）
          type: "oauth",
          label: "浏览器扩展桥（不关浏览器，自动建 Key）",
          authorize(_inputs, ctx = {}) {
            return {
              url: `${SITE}/dashboard`,
              method: "auto",
              instructions:
                `先在浏览器地址栏打开 chrome://extensions → 打开「开发者模式」→ 点「加载已解压的扩展程序」→ 选择目录：${EXTENSION_DIR}；` +
                "然后点扩展图标「Vyce AI 登录态桥（Magpie）」→ 点「发送 vyceai 登录态给 Magpie」。本步最多等 120 秒。",
              callback: (_code, cbCtx = {}) => extensionBridgeLogin({
                signal: cbCtx?.signal ?? ctx?.signal,
                deps: { fetchImpl },
              }),
            }
          },
        },
      ],

      async loader(getAuth) {
        const base = { baseURL: BASE, apiKey: "", headers: getHeaders() }
        if (typeof getAuth !== "function") {
          return { ...base, fetch: () => errorResponse(401, "sign_in_required", "请先登录 Vyce AI", { "x-magpie-sign-in": "expired" }) }
        }
        const auth = await getAuth()
        const key = tokenOf(auth)
        if (!key) {
          return { ...base, fetch: () => errorResponse(401, "sign_in_required", "请先登录 Vyce AI", { "x-magpie-sign-in": "expired" }) }
        }
        return { ...base, apiKey: key, fetch: makeRelay(getAuth) }
      },

      async usage(getAuth, _provider, opts = {}) {
        return readUsage(getAuth, fetchImpl, { signal: opts?.signal, getHeaders })
      },

      // 卡片动作：打开的注册链接里已内置邀请信息（文案不显示邀请码）
      async action(_getAuth, _provider, { id } = {}) {
        if (id === "signup") return { url: SIGNUP_URL, message: "打开 Vyce AI 注册页" }
        return { message: "未知操作" }
      },

      // 2026-12-25 改版后站点已移除美元余额与每日签到；只保留显式 inactive，不谎报到账
      async checkin() {
        return { outcome: "inactive" }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, ctx = {}) {
        const key = tokenOf(ctx?.auth)
        return key ? catalog.read(key) : modelsForProvider()
      },
    },

    _internal: {
      PROVIDER, PROVIDER_NAME, SITE, BASE, VERSION, KEY_NAME,
      REFERRAL_CODE, SIGNUP_URL,
      browserCookieLogin, profileCandidates, vyceCookieHeader, cookieLogin,
      controlledBrowserLogin, controlledProfileDir, findControlledExe,
      extensionBridgeLogin, EXT_PORT_BASE, EXT_PORTS, EXTENSION_DIR,
      modelsForConfig, modelsForProvider, tokenOf, normalizeToken, normalizeCookie, successOf,
    },
  }
}
