import { test } from "node:test"
import assert from "node:assert/strict"
import { createCatalogReader, parseModels } from "../src/catalog.mjs"
import { readUsage, usageOfDashboard, fmtTokens } from "../src/usage.mjs"

test("parseModels 合并静态元数据并过滤无效条目", () => {
  const out = parseModels({ data: [{ id: "gpt-6-luna" }, { id: "new-model-x" }, { id: 123 }] })
  assert.equal(Object.keys(out).length, 2)
  assert.equal(out["gpt-6-luna"].toolcall, true)
  assert.equal(out["gpt-6-luna"].limit.context, 1_050_000)
  assert.equal(out["new-model-x"].toolcall, false)
  assert.equal(out["new-model-x"].capabilities.input.image, false)
  assert.equal(out["new-model-x"].api.id, "new-model-x")
})

test("catalog 失败回退静态且日志不泄 token", async () => {
  const logs = []
  const reader = createCatalogReader({
    fetchImpl: async () => new Response("boom", { status: 503 }),
    log: (m) => logs.push(m),
  })
  const secret = "{{API_KEY_st33zpxa}}"
  const models = await reader.read(secret)
  assert.ok(Object.keys(models).length >= 2)
  assert.equal(logs.join("\n").includes(secret), false)
})

test("catalog 成功读取 live 目录", async () => {
  let seenAuth = ""
  const reader = createCatalogReader({
    fetchImpl: async (_url, init) => {
      seenAuth = init.headers.authorization
      return new Response(JSON.stringify({ data: [{ id: "gpt-6-luna" }, { id: "brand-new" }] }), {
        status: 200, headers: { "content-type": "application/json" },
      })
    },
  })
  const models = await reader.read("sk-vyce-live")
  assert.equal(seenAuth, "Bearer sk-vyce-live")
  assert.ok(models["brand-new"])
  assert.equal(models["gpt-6-luna"].toolcall, true)
})

test("usageOfDashboard 计算 used 百分比与 reset", () => {
  const out = usageOfDashboard({
    user: { name: "tester" },
    limits: { daily: 1_000_000, extra: 1_000_000, used: 208, resetsAt: 1798416000000, perMinute: 20, parallel: 4 },
  })
  assert.equal(out.user, "tester")
  assert.equal(out.windows[0].used, 208 / 2_000_000 * 100)
  assert.equal(out.windows[0].display, "208 / 2M tokens")
  assert.equal(out.windows[0].resetsAt, 1798416000000)
  assert.equal(out.windows[1].aside, true)
  assert.equal(fmtTokens(1_050_000), "1.05M")
  assert.equal(fmtTokens(null), "—")
})

test("readUsage: 无 Cookie 不标失效也不发请求", async () => {
  let calls = 0
  const out = await readUsage(async () => ({ key: "k" }), async () => { calls++; return new Response("{}") })
  assert.equal(calls, 0)
  assert.equal(out.windows[0].display, "未绑定控制台 Cookie")
  assert.equal(out.signIn, undefined)
})

test("readUsage: Cookie 401 → signIn kept，不杀 API key", async () => {
  const out = await readUsage(
    async () => ({ key: "k", metadata: { cookieHeader: "vyce_session=x" } }),
    async () => new Response("{}", { status: 401 }),
  )
  assert.equal(out.signIn, "kept")
})

test("readUsage: 正常读取无 signIn 且带 host signal", async () => {
  let cookieSeen = ""
  const ctrl = new AbortController()
  const out = await readUsage(
    async () => ({ key: "k", metadata: { cookieHeader: "vyce_session=abc" } }),
    async (_url, init) => {
      cookieSeen = init.headers.cookie
      assert.ok(init.signal instanceof AbortSignal && !init.signal.aborted)
      return new Response(JSON.stringify({ limits: { daily: 1_000_000, extra: 1_000_000, used: 500, resetsAt: 1798416000000 } }), { status: 200 })
    },
    { signal: ctrl.signal },
  )
  assert.equal(cookieSeen, "vyce_session=abc")
  assert.equal(out.signIn, undefined)
  assert.equal(out.windows[0].display, "500 / 2M tokens")
})
