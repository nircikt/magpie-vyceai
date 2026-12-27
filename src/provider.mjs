// Vyce AI 站点事实与模型工厂 —— 不放协议细节
import { createRequire } from "node:module"

export const PROVIDER = "vyceai"
export const PROVIDER_NAME = "Vyce AI"
export const SITE = "https://vyceai.com"
export const BASE = `${SITE}/v1`
export const DASHBOARD = `${SITE}/api/dashboard`
// 默认邀请码：新用户从插件注册链接进入时自动带上
export const REFERRAL_CODE = "b50wpHMp"
export const SIGNUP_URL = `${SITE}/signup?ref=${REFERRAL_CODE}`
export const SDK = "@ai-sdk/openai-compatible"
export const ICON = createRequire(import.meta.url)("../package.json").magpie.icon

// 五类模态显式布尔；只写 {text:true} 会被宿主按 models.dev 投票误判
export const TEXT_ONLY = { text: true, image: false, audio: false, video: false, pdf: false }

// 2026-12-28 实测免费账号限制（服务器权威值以 /api/dashboard 为准）
export const SITE_LIMITS = {
  daily: 1_000_000,
  extra: 1_000_000,
  perMinute: 20,
  parallel: 4,
  maxReply: 32_000,
}

// 静态兜底模型：仅列实测可用（paused 的模型不进静态表，避免死模型卡路由）
export const MODEL_DEFS = [
  {
    id: "gpt-6-luna", name: "GPT-6 Luna",
    context: 1_050_000, output: 32_000,
    toolcall: true, reasoning: false, free: true,
  },
  {
    id: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214",
    context: 1_000_000, output: 32_000,
    toolcall: true, reasoning: true, free: true,
  },
]

// 动态目录遇到未知模型时的保守默认（不臆造多模态/推理能力）
export const UNKNOWN_MODEL_DEFAULTS = {
  context: 1_000_000, output: 32_000,
  toolcall: false, reasoning: false, free: true,
}

export function modelEntry(def, { dynamic = false } = {}) {
  const topToolKey = dynamic ? "toolcall" : "tool_call"
  const upstreamId = def.upstreamId ?? def.id
  const contextLimit = typeof def.context === "number" ? def.context : 200_000
  const outputLimit = typeof def.output === "number" ? def.output : SITE_LIMITS.maxReply
  return {
    id: def.id,
    name: def.name ?? def.id,
    api: { id: upstreamId, url: BASE, npm: SDK },
    status: "active",
    limit: { context: contextLimit, output: outputLimit },
    [topToolKey]: def.toolcall === true,
    attachment: false,
    free: def.free === true,
    cost: def.free === true ? { input: 0, output: 0 } : undefined,
    capabilities: {
      reasoning: def.reasoning === true,
      attachment: false,
      toolcall: def.toolcall === true,
      input: { ...TEXT_ONLY },
      output: { ...TEXT_ONLY },
    },
    modalities: { input: ["text"], output: ["text"] },
  }
}

export const modelsForConfig = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d)]))
export const modelsForProvider = () => Object.fromEntries(MODEL_DEFS.map((d) => [d.id, modelEntry(d, { dynamic: true })]))
