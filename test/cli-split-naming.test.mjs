// test/cli-split-naming.test.mjs — split 对「已提取 app.js」输入的默认 outdir 命名。
//
// 回归缺陷：`unbun split <dir>/app.js` 必然抛 `outdirName: Claude version must be a safe semver filename segment: "app"`。成因是 app.js 分支把 version 从**文件名**猜（`basename` 去掉 `.js`，对 `app.js` 即字面 `"app"`），而 `outdirName` 见 version 非空就按 semver 校验。
//
// 它躲过既有测试是因为 `test/cli-split.test.mjs` 总是显式传 `outdir`——传了就绕过 `outdirName`，而缺陷只在**默认 outdir**（真实 CLI 用法）这条路上触发。故此处刻意不传 outdir，并自清理产物。
//
// 修法是让 app.js 分支和二进制分支用**同一个真相源**：从 app 正文的 P0-d 锚（`parseVersion`）解析，而不是从文件名猜。副产品是 `split <dir>/app.js` 与 `extract <bin>` 现在落进同一个 `claude-code-<version>/` 目录，下游 rebuild/diff 找得到配套产物。
import { test, expect, afterAll, beforeAll, describe } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { runSplit, repoRoot } from '../cli.mjs'

const created = []
const producedOutdirs = []
// 本文件断言的是「未设置 `UNBUN_REFS_ROOT` 时」的默认落点，并在结束时删掉产物目录。使用者若在 shell 里导出了这个变量（例如指向 ~/.claude/refs），不隔离就会在他的真实产物目录里写删东西。
const previousRefsRoot = process.env.UNBUN_REFS_ROOT
beforeAll(() => { delete process.env.UNBUN_REFS_ROOT })
afterAll(() => {
  if (previousRefsRoot !== undefined) process.env.UNBUN_REFS_ROOT = previousRefsRoot
  // 本测试走默认 outdir，产物落在 repo 的 gitignored `refs/` 下；只删自己造的那几个目录。
  for (const d of producedOutdirs) rmSync(dirname(d), { recursive: true, force: true })
  for (const d of created) rmSync(d, { recursive: true, force: true })
})

function tmp(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix))
  created.push(d)
  return d
}

// 最小可 split 的 app bundle（外层 @bun-cjs IIFE + 一个 esm helper 和两个模块），形态取自 test/split.test.mjs 的合成 bundle。
function appSource({ version = null } = {}) {
  const anchor = version
    ? `PACKAGE_URL:"@anthropic-ai/claude-code",README_URL:"https://x",VERSION:"${version}"`
    : ''
  const meta = anchor ? `var __meta={${anchor}};` : ''
  return `// @bun @bun-cjs\n(function(exports){${meta}var h=(e,t)=>()=>(e&&(t=e(e=0)),t);var A=h(()=>1),B=h(()=>2);})`
}

function splitAppFile(source, name = 'app.js') {
  const dir = tmp('unbun-split-naming-')
  const path = join(dir, name)
  writeFileSync(path, source)
  return path
}

describe('split on an extracted app.js, default outdir', () => {
  // 缺陷的直接回归：改前这里抛 semver 错，一行结果都产不出。
  test('does not reject its own default directory name', async () => {
    const input = splitAppFile(appSource({ version: '9.9.9' }))
    const { outdir } = await runSplit({ input })
    producedOutdirs.push(outdir)
    expect(existsSync(outdir)).toBe(true)
  }, 60_000)

  // version 取 app 正文的权威锚，而**不是**文件名——因此与 extract 对同一二进制的产物同名，下游 rebuild/diff 找得到配套目录（E3 = A4 一致性，现在覆盖到 app.js 输入分支）。
  test('names the directory from the version anchor in the app source', async () => {
    const input = splitAppFile(appSource({ version: '9.9.9' }))
    const { outdir } = await runSplit({ input })
    producedOutdirs.push(outdir)
    expect(basename(dirname(outdir))).toBe('claude-code-9.9.9')
    expect(dirname(dirname(outdir))).toBe(join(repoRoot(), 'refs'))
  }, 60_000)

  // 无锚的通用 bundle：version 为 null → outdirName 按既定规则回落 basename （`test/outdir-naming.test.mjs` 已把 `claude-code-app.js` 定为预期回落值）。
  test('falls back to the basename when the app carries no version anchor', async () => {
    const input = splitAppFile(appSource())
    const { outdir } = await runSplit({ input })
    producedOutdirs.push(outdir)
    expect(basename(dirname(outdir))).toBe('claude-code-app.js')
  }, 60_000)

  // 文件名恰好是个 semver 也不该反过来盖掉正文锚——正文是权威，文件名只是回落。
  test('prefers the anchor over a version-shaped file name', async () => {
    const input = splitAppFile(appSource({ version: '9.9.9' }), '1.2.3.js')
    const { outdir } = await runSplit({ input })
    producedOutdirs.push(outdir)
    expect(basename(dirname(outdir))).toBe('claude-code-9.9.9')
  }, 60_000)

  // 显式传入的 version 仍然优先于一切推导（既有契约，别在修复中弄丢）。
  test('still honours an explicitly supplied version', async () => {
    const input = splitAppFile(appSource({ version: '9.9.9' }))
    const { outdir } = await runSplit({ input, version: '1.2.3' })
    producedOutdirs.push(outdir)
    expect(basename(dirname(outdir))).toBe('claude-code-1.2.3')
  }, 60_000)
})
