// Key 缓存：站点只返回一次 secret，所以「已有就别再建」全靠这层
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { keyCachePath, readKeyCache, writeKeyCache, forgetKeyCache, CACHE_VERSION } from "../src/keycache.mjs"

const withDir = (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "vyce-cache-"))
  try { return fn(path.join(dir, "vyceai-keys.json"), dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test("keyCachePath：win32 放 LOCALAPPDATA，其它平台放 ~/.cache，可用环境变量覆盖", () => {
  assert.equal(
    keyCachePath({ env: { LOCALAPPDATA: "C:\\L" }, platform: "win32", home: "C:\\u" }),
    path.join("C:\\L", "magpie-vyceai", "vyceai-keys.json"),
  )
  assert.equal(
    keyCachePath({ env: { HOME: "/home/u" }, platform: "linux", home: "/home/u" }),
    path.join("/home/u", ".cache", "magpie-vyceai", "vyceai-keys.json"),
  )
  assert.equal(keyCachePath({ env: { MAGPIE_VYCEAI_KEY_CACHE: "D:\\x\\k.json" }, platform: "win32" }), "D:\\x\\k.json")
})

test("writeKeyCache / readKeyCache：按账号存一份，多账号互不干扰", () => withDir((file) => {
  assert.equal(readKeyCache("a@b.c", { file }), null)
  writeKeyCache("a@b.c", { secret: "sk-a-1234567890", keyName: "magpie-vyceai", at: "2026-12-28T00:00:00.000Z" }, { file })
  writeKeyCache("x@y.z", { secret: "sk-x-1234567890", keyName: "magpie-vyceai", at: "2026-12-28T00:00:01.000Z" }, { file })
  assert.equal(readKeyCache("a@b.c", { file }).secret, "sk-a-1234567890")
  assert.equal(readKeyCache("x@y.z", { file }).secret, "sk-x-1234567890")
  const data = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(data.version, CACHE_VERSION)
  assert.equal(Object.keys(data.accounts).length, 2)
}))

test("readKeyCache：坏 JSON / 空 secret / 空账号都返回 null，不抛", () => withDir((file) => {
  writeFileSync(file, "not json")
  assert.equal(readKeyCache("a@b.c", { file }), null)
  writeFileSync(file, JSON.stringify({ accounts: { "a@b.c": { secret: "short" } } }))
  assert.equal(readKeyCache("a@b.c", { file }), null)
  assert.equal(readKeyCache("", { file }), null)
}))

test("writeKeyCache：父目录不存在会自己建；forgetKeyCache 只删指定账号", () => withDir((file) => {
  writeKeyCache("a@b.c", { secret: "sk-a-1234567890" }, { file })
  writeKeyCache("x@y.z", { secret: "sk-x-1234567890" }, { file })
  forgetKeyCache("a@b.c", { file })
  assert.equal(readKeyCache("a@b.c", { file }), null)
  assert.equal(readKeyCache("x@y.z", { file }).secret, "sk-x-1234567890")
}))
