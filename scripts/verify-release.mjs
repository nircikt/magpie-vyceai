#!/usr/bin/env node
// 七项发布门：工作树 / tag commit / 版本 / Release 非 draft / 远端 tag / magpie 注册且 on / 装机版本
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const [repoDir, tag, specNeedle] = process.argv.slice(2)
if (!repoDir || !tag) {
  console.error("usage: node scripts/verify-release.mjs <repoDir> <tag> [magpieSpecSubstring]")
  process.exit(2)
}
const fails = []
const check = (cond, m) => { console.log((cond ? "  ok   " : "  FAIL ") + m); if (!cond) fails.push(m) }
const git = (...a) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8" }).trim()
const sh = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }).trim()

const dirty = git("status", "--porcelain")
check(dirty === "", dirty === "" ? "clean working tree" : "dirty:\n" + dirty)
const head = git("rev-parse", "HEAD")
let tagSha = ""
try { tagSha = git("rev-list", "-n1", tag) } catch {}
check(tagSha === head, `HEAD ${head.slice(0, 7)} == ${tag} ${tagSha.slice(0, 7)}`)
const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"))
const want = tag.replace(/^v/, "")
check(pkg.version === want, `package.json ${pkg.version} == ${want}`)

const remote = git("config", "--get", "remote.origin.url")
const slug = (remote.match(/github\.com[:/]([^/]+\/[^/.]+)/) || [])[1]
check(!!slug, `GitHub slug ${slug}`)
if (slug) {
  let rel = null
  try { rel = JSON.parse(sh("gh", ["release", "view", tag, "--repo", slug, "--json", "tagName,isDraft,url"])) } catch {}
  check(rel && rel.isDraft === false, `Release ${tag} published (not draft): ${rel?.url ?? "missing"}`)
  try {
    const ref = JSON.parse(sh("gh", ["api", `repos/${slug}/git/ref/tags/${tag}`]))
    let remoteSha = ref.object.sha
    if (ref.object.type === "tag") remoteSha = JSON.parse(sh("gh", ["api", `repos/${slug}/git/tags/${remoteSha}`])).object.sha
    check(remoteSha === head, `remote tag ${remoteSha.slice(0, 7)} == HEAD`)
  } catch (e) { check(false, "remote tag lookup: " + String(e.message).split("\n")[0]) }
}

try {
  const lines = sh("magpie", ["plugin", "list"]).split(/\r?\n/)
  const needle = specNeedle || (slug ? slug.split("/")[1] : pkg.name)
  const idx = lines.findIndex((l) => l.includes(needle))
  check(idx >= 0, `registered: ${needle}`)
  if (idx >= 0) {
    const line = lines[idx]
    check(/\bon\b/.test(line), "plugin on: " + line.trim())
    const parsed = line.trim().match(/^(.*?)(?:\s+\(([^)]*)\))?\s+(on|off)\s*$/)
    const spec = parsed ? parsed[1].trim() : line.trim()
    const shown = parsed && parsed[2] ? (parsed[2].match(/(\d+\.\d+\.\d+)/) || [])[1] : undefined
    if (shown) check(shown === want, `magpie reports version ${shown} == ${want}`)
    const sha = (spec.match(/#([0-9a-f]{7,40})/) || [])[1]
    check(!!sha && head.startsWith(sha), `github spec sha ${sha} matches HEAD`)
    const pj = join(process.env.USERPROFILE || process.env.HOME, ".config", "magpie", "plugins", "node_modules", pkg.name, "package.json")
    try { check(JSON.parse(readFileSync(pj, "utf8")).version === want, "installed package version matches") }
    catch { check(false, "installed package.json unreadable: " + pj) }
    const provLines = sh("magpie", ["providers"]).split(/\r?\n/)
    const pl = provLines.find((l) => /\svyceai\s/.test(l))
    check(!!pl && !/switched off/.test(pl), `provider vyceai switched on: ${pl?.trim() ?? "missing"}`)
  }
} catch (e) { check(false, "magpie plugin list: " + String(e.message).split("\n")[0]) }

console.log(`RESULT: ${fails.length} fail`)
process.exit(fails.length ? 1 : 0)
