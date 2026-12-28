import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const root = new URL("../", import.meta.url)
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"))

test("manifest contract", () => {
  assert.equal(pkg.type, "module")
  assert.equal(pkg.main, pkg.exports)
  assert.equal(pkg.magpie.name, "Vyce AI")
  assert.equal(pkg.magpie.providers.vyceai.id, "vyceai")
  assert.equal(pkg.magpie.maxConcurrency, 4)
  assert.ok(pkg.files.includes("tests"))
  assert.ok(pkg.magpie.icon.startsWith("data:image/svg+xml;base64,"))
  const svg = Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8")
  assert.ok(svg.startsWith("<svg") && svg.endsWith("</svg>"))
})

test("entry exports exactly one factory and returns complete hooks", async () => {
  const mod = await import(new URL("index.mjs", root))
  const factories = Object.entries(mod).filter(([, v]) => typeof v === "function")
  assert.equal(factories.length, 1)
  const hooks = await factories[0][1]({ client: {} }, { fetch: globalThis.fetch })
  assert.equal(hooks.auth.provider, "vyceai")
  assert.equal(hooks.provider.id, "vyceai")
  assert.equal(typeof hooks.config, "function")
  assert.equal(typeof hooks.auth.loader, "function")
  assert.equal(typeof hooks.auth.usage, "function")
  assert.equal(typeof hooks.provider.models, "function")
  assert.deepEqual(await hooks.auth.checkin(), { outcome: "inactive" })
  const signup = await hooks.auth.action(async () => ({}), {}, { id: "signup" })
  assert.equal(typeof signup.url, "string")
  assert.ok(signup.url.startsWith("https://vyceai.com/signup?ref="))
  const { SIGNUP_URL, REFERRAL_CODE } = await import(new URL("src/provider.mjs", root))
  assert.equal(SIGNUP_URL, `https://vyceai.com/signup?ref=${REFERRAL_CODE}`)
  assert.ok(REFERRAL_CODE.length > 0)
  // 第一种是零输入的「自动读取 Chrome 登录」；提示文案里不许出现邀请链接/邀请码
  const auto = hooks.auth.methods[0]
  assert.equal(auto.type, "oauth")
  assert.equal(auto.prompts, undefined)
  const apiMethod = hooks.auth.methods.find((m) => m.type === "api")
  assert.ok(!apiMethod.prompts[0].message.includes("signup?ref="))
  assert.ok(!apiMethod.prompts[0].message.includes(REFERRAL_CODE))
  assert.ok(!signup.message.includes(REFERRAL_CODE))
  const { SIGNUP_ACTIONS } = await import(new URL("src/usage.mjs", root))
  assert.ok(!SIGNUP_ACTIONS.some((a) => a.label.includes("邀请")))
  assert.equal(hooks.auth.methods.length, 5)
  assert.equal(hooks.auth.methods[1].type, "api")
  for (const [i, m] of hooks.auth.methods.entries()) {
    if (m.type === "api") continue
    assert.equal(m.type, "oauth", `methods[${i}] 是 oauth`)
    assert.equal(typeof m.authorize, "function")
    const out = m.authorize({ cookie: "sid=test" }, {})
    assert.equal(typeof out.callback, "function")
    assert.equal(out.method, "auto")
    assert.ok(out.url.startsWith("https://vyceai.com/"))
    assert.ok(out.instructions.length > 0)
  }
  assert.equal(hooks.auth.methods[4].prompts[0].key, "cookie")
  assert.equal(hooks.auth.methods[4].authorize({}, {}).type, "failed")
  assert.match(hooks.auth.methods[3].label, /受控浏览器/)
})

test("static config models satisfy capability contract", async () => {
  const { VyceAiPlugin } = await import(new URL("index.mjs", root))
  const hooks = await VyceAiPlugin({}, {})
  const cfg = {}
  await hooks.config(cfg)
  const models = cfg.provider.vyceai.models
  assert.ok(Object.keys(models).length >= 2)
  for (const m of Object.values(models)) {
    assert.equal(typeof m.id, "string")
    assert.equal(typeof m.name, "string")
    assert.ok(m.api.id)
    assert.equal(m.api.url, "https://vyceai.com/v1")
    assert.equal(typeof m.free, "boolean")
    assert.equal(typeof m.tool_call, "boolean")
    assert.equal(typeof m.capabilities.input.image, "boolean")
    assert.equal(typeof m.capabilities.output.text, "boolean")
    assert.ok(Array.isArray(m.modalities.input))
    assert.equal("apiId" in m, false)
  }
  assert.equal(models["gpt-6-luna"].tool_call, true)
  assert.equal(models["deepseek-v4.1-flash-1214"].capabilities.reasoning, true)
})
