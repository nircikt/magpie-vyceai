// 发布前自检 —— 动态 import 真调用 + 契约真值断言 + 运行时行为探针
// 用法：node scripts/check.mjs （exit 0 = 全过）
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(import.meta.url)) + "/.."
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
const fails = []
const check = (cond, label) => { if (!cond) fails.push(label) }

check(pkg.type === "module", "type=module")
check(pkg.main === pkg.exports, "main == exports")
check(pkg.magpie?.name === "Vyce AI", "magpie.name")
check(pkg.magpie?.providers?.vyceai?.id === "vyceai", "magpie.providers.vyceai")
check(pkg.magpie?.maxConcurrency === 4, "maxConcurrency 4")
check(Array.isArray(pkg.files) && pkg.files.includes("tests"), "files 含 tests")
check(Array.isArray(pkg.files) && pkg.files.includes("scripts/check.mjs"), "files 含 scripts/check.mjs")
check(Array.isArray(pkg.files) && pkg.files.includes("extension"), "files 含 extension")
check(!(pkg.files ?? []).some((f) => f.includes("verify-release")), "发布工具不入包")

const icon = pkg.magpie?.icon ?? ""
const svg = icon.startsWith("data:image/svg+xml;base64,") ? Buffer.from(icon.split(",")[1], "base64").toString("utf8") : ""
check(svg.includes("<svg") && svg.includes("</svg>"), "SVG 图标合法闭合")
check((svg.match(/"/g) ?? []).length % 2 === 0, "SVG 引号成对")

const entry = new URL(pkg.main, `file://${root}/`).href
const mod = await import(entry)
const factories = Object.entries(mod).filter(([, v]) => typeof v === "function")
check(factories.length === 1, "入口只导出一个插件工厂")
const hooks = await factories[0][1]({ client: {} }, { fetch: globalThis.fetch })
check(hooks.auth?.provider === "vyceai" && hooks.provider?.id === "vyceai", "provider id 一致")
check(typeof hooks.auth?.checkin === "function", "checkin 显式 inactive")
{
  const action = await hooks.auth.action(async () => ({}), {}, { id: "signup" })
  check(action?.url?.startsWith("https://vyceai.com/signup?ref="), "signup 动作带邀请码")
  check(!hooks.auth.methods[0]?.prompts?.[0]?.message?.includes("signup?ref="), "登录提示不显式显示邀请码")
  check(!action?.message?.includes("邀请"), "动作文案不显式提及邀请")

// 登录方式：① API key ② 读本机真实 profile ③ 受控浏览器小窗 ④ 粘贴 Cookie ⑤ 浏览器扩展桥
check(hooks.auth.methods.length === 5, "登录方式五个")
{
  const mApi = hooks.auth.methods[0]
  check(mApi?.type === "api" && typeof mApi.authorize === "function", "methods[0] 仍是 API key")
  for (const i of [1, 2, 3, 4]) {
    const m = hooks.auth.methods[i]
    check(m?.type === "oauth", `methods[${i}] 是 oauth`)
    check(typeof m?.authorize === "function", `methods[${i}] 有 authorize`)
    const out = m?.authorize({ cookie: "vyce_session=x" }, {}) ?? {}
    check(typeof out.callback === "function", `methods[${i}] authorize 返回 callback`)
    check(out.method === "auto", `methods[${i}] method=auto`)
    check(typeof out.url === "string" && out.url.startsWith("https://"), `methods[${i}] url 非空 https`)
    check(typeof out.instructions === "string" && out.instructions.length > 0, `methods[${i}] instructions`)
  }
  const mCookie = hooks.auth.methods[3]
  check(Array.isArray(mCookie?.prompts) && mCookie.prompts[0]?.key === "cookie", "methods[3] 有 cookie prompt")
  check(mCookie?.authorize({}, {})?.type === "failed", "methods[3] 空 Cookie → failed")
  check(String(hooks.auth.methods[2]?.label ?? "").includes("受控浏览器"), "methods[2] 是受控浏览器")
  check(String(hooks.auth.methods[4]?.label ?? "").includes("扩展"), "methods[4] 是扩展桥")
  check(String(hooks.auth.methods[4]?.authorize({}, {})?.instructions ?? "").includes("extension"), "扩展桥说明含 extension 目录")
}
for (const f of ["extension/manifest.json", "extension/popup.html", "extension/popup.js"]) {
  check(existsSync(join(root, f)), `extension 文件存在：${f}`)
}
{
  const manifest = JSON.parse(readFileSync(join(root, "extension/manifest.json"), "utf8"))
  check(manifest.manifest_version === 3, "扩展 manifest_version 3")
  check(JSON.stringify(manifest.permissions) === JSON.stringify(["cookies"]), "扩展只申请 cookies 权限")
  check(manifest.action?.default_popup === "popup.html", "扩展 popup 配置")
  check(JSON.stringify(manifest.host_permissions ?? []) === JSON.stringify(["https://vyceai.com/*", "http://127.0.0.1/*"]), "扩展 host_permissions 限定 vyceai 与本机回环")
}
}

const cfg = {}
await hooks.config(cfg)
const models = cfg.provider?.vyceai?.models ?? {}
check(Object.keys(models).length >= 2, "config 未登录有静态模型")
for (const [id, m] of Object.entries(models)) {
  check(!!m.id && !!m.name && !!m.api?.id, `${id} 基本字段`)
  check(typeof m.free === "boolean" && typeof m.tool_call === "boolean", `${id} free/tool_call 布尔`)
  check(typeof m.capabilities?.input?.image === "boolean" && typeof m.capabilities?.output?.text === "boolean", `${id} 五类模态布尔`)
  check(Array.isArray(m.modalities?.input) && Array.isArray(m.modalities?.output), `${id} modalities 数组`)
  check(!("apiId" in m), `${id} 无过时 apiId`)
}

const dyn = await hooks.provider.models(cfg.provider.vyceai, { auth: { type: "api", key: "" } })
check(Object.keys(dyn ?? {}).length > 0 && "toolcall" in Object.values(dyn)[0], "动态模型顶层 toolcall")

const unlogged = await hooks.auth.loader(async () => null)
const unres = await unlogged.fetch("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" })
check(unres.status === 401 && unres.headers.get("x-magpie-sign-in") === "expired", "未登录 401 + sign-in expired")

// 运行时：POST 不重试、GET 重试一次、流请求收 JSON 错误信封归一、invalid_api_key→401、429 Retry-After
const { createRelay } = await import(new URL("src/relay.mjs", entry))
let posts = 0
const relayPost = createRelay({
  fetchImpl: async () => { posts++; throw new Error("ECONNRESET") },
  getAuth: async () => ({ type: "api", key: "sk-vyce-test" }), tokenOf: (a) => a.key,
})
try { await relayPost("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" }) } catch {}
check(posts === 1, `POST 连接错误不重试（calls=${posts}）`)

let gets = 0
const relayGet = createRelay({
  fetchImpl: async () => {
    gets++
    if (gets === 1) throw new Error("ECONNRESET")
    return new Response('{"data":[]}', { status: 200, headers: { "content-type": "application/json" } })
  },
  getAuth: async () => ({ type: "api", key: "sk-vyce-test" }), tokenOf: (a) => a.key,
})
await relayGet("https://vyceai.com/v1/models", { method: "GET" })
check(gets === 2, `GET 连接错误重试一次（calls=${gets}）`)

const relayJsonErr = createRelay({
  fetchImpl: async () => new Response(JSON.stringify({ error: { message: "missing", type: "invalid_api_key" } }), {
    status: 401, headers: { "content-type": "application/json" },
  }),
  getAuth: async () => ({ type: "api", key: "sk-vyce-test" }), tokenOf: (a) => a.key,
})
const e401 = await relayJsonErr("https://vyceai.com/v1/chat/completions", { method: "POST", body: JSON.stringify({ stream: true }) })
check(e401.status === 401, `invalid_api_key → 401（实际 ${e401.status}）`)

const relay429 = createRelay({
  fetchImpl: async () => new Response(JSON.stringify({ error: { message: "rate limit", type: "rate_limit" } }), {
    status: 429, headers: { "content-type": "application/json", "retry-after": "12" },
  }),
  getAuth: async () => ({ type: "api", key: "sk-vyce-test" }), tokenOf: (a) => a.key,
})
const e429 = await relay429("https://vyceai.com/v1/chat/completions", { method: "POST", body: "{}" })
check(e429.status === 429 && e429.headers.get("retry-after") === "12", "429 透传 Retry-After")

const relayHost = createRelay({
  fetchImpl: async () => new Response("{}"),
  getAuth: async () => ({ type: "api", key: "k" }), tokenOf: (a) => a.key,
})
const badHost = await relayHost("https://evil.example/v1/chat/completions", { method: "POST", body: "{}" })
check(badHost.status === 502, "拒绝非 vyceai.com 上游")

// usage：无 Cookie 不标失效；Cookie 失效 kept；正常解析
const { readUsage } = await import(new URL("src/usage.mjs", entry))
const uNone = await readUsage(async () => ({ key: "k" }), async () => { throw new Error("must not fetch") })
check(uNone.windows?.[0]?.display === "未绑定控制台 Cookie" && !uNone.signIn, "无 Cookie 提示且不标失效")
check(Array.isArray(uNone.actions) && uNone.actions.length <= 4 && uNone.actions[0]?.id === "signup", "actions ≤4 且含 signup")
const uBad = await readUsage(async () => ({ key: "k", metadata: { cookieHeader: "vyce_session=x" } }), async () => new Response("{}", { status: 401 }))
check(uBad.signIn === "kept", "控制台 Cookie 401 → signIn kept")
const sample = { limits: { daily: 1_000_000, extra: 1_000_000, used: 208, resetsAt: 1798416000000, perMinute: 20, parallel: 4 } }
const uOk = await readUsage(async () => ({ key: "k", metadata: { cookieHeader: "vyce_session=x" } }), async () => new Response(JSON.stringify(sample), { status: 200 }))
check(uOk.windows?.[0]?.used > 0 && uOk.windows?.[0]?.used < 1 && !uOk.signIn, "正常额度解析 + 干净读取不设 signIn")

console.log(fails.length ? `FAIL (${fails.length}):\n- ` + fails.join("\n- ") : "PASS: all checks green")
process.exit(fails.length ? 1 : 0)
