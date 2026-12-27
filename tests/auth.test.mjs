import { test } from "node:test"
import assert from "node:assert/strict"
import { tokenOf, normalizeToken, normalizeCookie, cookieOf, successOf, failedOf } from "../src/auth.mjs"

test("tokenOf: key 优先，空串 key 回退 access", () => {
  assert.equal(tokenOf({ key: "K", access: "A" }), "K")
  assert.equal(tokenOf({ key: "", access: "A" }), "A")
  assert.equal(tokenOf(null), "")
})

test("normalizeToken 剥 Bearer 与空白", () => {
  assert.equal(normalizeToken("  Bearer sk-vyce-…  "), "sk-vyce-…")
  assert.equal(normalizeToken(null), "")
})

test("normalizeCookie 支持裸值 / 整条 Cookie 头 / 旧 session= 名", () => {
  assert.equal(normalizeCookie(""), "")
  assert.equal(normalizeCookie("-"), "")
  assert.equal(normalizeCookie("  abc.def  "), "vyce_session=abc.def")
  assert.equal(normalizeCookie("Cookie: vyce_session=abc; vyce_did=1"), "vyce_session=abc; vyce_did=1")
  assert.equal(normalizeCookie("session=sess_xyz"), "vyce_session=sess_xyz")
  assert.equal(normalizeCookie("vyce_session=abc; session=old"), "vyce_session=abc; session=old")
})

test("cookieOf 从 metadata.cookieHeader 与旧字段读取", () => {
  assert.equal(cookieOf({ metadata: { cookieHeader: "vyce_session=abc" } }), "vyce_session=abc")
  assert.equal(cookieOf({ metadata: { cookie: "raw" } }), "vyce_session=raw")
  assert.equal(cookieOf({ cookie: "vyce_session=top" }), "vyce_session=top")
  assert.equal(cookieOf({}), "")
})

test("successOf 的 type=success 写最后；failedOf 截断错误", () => {
  const s = successOf({ type: "api", key: "K", metadata: { cookieHeader: "vyce_session=x" } })
  assert.equal(s.type, "success")
  assert.equal(s.key, "K")
  assert.equal(s.metadata.cookieHeader, "vyce_session=x")
  assert.equal(failedOf(new Error("boom")).type, "failed")
  assert.equal(failedOf("x".repeat(1000)).error.length, 500)
})
