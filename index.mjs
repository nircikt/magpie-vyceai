// Vyce AI magpie provider 插件 —— 只做装配，协议细节在 src/
import { createRequire } from "node:module"
import {
  PROVIDER, PROVIDER_NAME, BASE, ICON, SDK,
  REFERRAL_CODE, SIGNUP_URL, modelsForConfig, modelsForProvider,
} from "./src/provider.mjs"
import { tokenOf, normalizeToken, normalizeCookie, successOf, failedOf } from "./src/auth.mjs"
import { createRelay } from "./src/relay.mjs"
import { createCatalogReader } from "./src/catalog.mjs"
import { readUsage } from "./src/usage.mjs"
import { errorResponse } from "./src/errors.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version
const USER_AGENT = `magpie-vyceai/${VERSION}`
const getHeaders = () => ({ "user-agent": USER_AGENT })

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
              message: `Vyce AI API key（控制台 › API keys，形如 sk-…；没有账号？用邀请链接注册：${SIGNUP_URL}）`,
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

      // 卡片动作：一键打开带邀请码的注册链接
      async action(_getAuth, _provider, { id } = {}) {
        if (id === "signup") return { url: SIGNUP_URL, message: "用邀请链接注册 Vyce AI（邀请码已自动带入）" }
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
      PROVIDER, PROVIDER_NAME, BASE, VERSION,
      REFERRAL_CODE, SIGNUP_URL,
      modelsForConfig, modelsForProvider, tokenOf, normalizeToken, normalizeCookie, successOf,
    },
  }
}
