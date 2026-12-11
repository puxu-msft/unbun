// 默认产物根目录：未设置 `UNBUN_REFS_ROOT` 时是仓库内 gitignored 的 `refs/`；设置后四条命令（extract / split / assets / layout）的默认 outdir 都落在它下面。
// 取值规则与 `UNBUN_CC_STORE` 相同：必须是已经展开的绝对路径，不展开 `~` 或 `$VAR`，也不相对 cwd 解释——同一个变量在不同 cwd 下指向不同目录，是一类安静的错误。
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { defaultRefsRoot } from '../lib/naming.mjs'
import { runSplit } from '../cli.mjs'

const created = []
const previous = process.env.UNBUN_REFS_ROOT
afterEach(() => {
  if (previous === undefined) delete process.env.UNBUN_REFS_ROOT
  else process.env.UNBUN_REFS_ROOT = previous
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('defaultRefsRoot', () => {
  test('falls back to the repository refs directory when the override is unset or empty', () => {
    expect(defaultRefsRoot({ env: {}, repoRoot: '/repo' })).toBe('/repo/refs')
    expect(defaultRefsRoot({ env: { UNBUN_REFS_ROOT: '' }, repoRoot: '/repo' })).toBe('/repo/refs')
  })

  test('uses an absolute override verbatim', () => {
    expect(defaultRefsRoot({ env: { UNBUN_REFS_ROOT: '/home/someone/.claude/refs' }, repoRoot: '/repo' })).toBe('/home/someone/.claude/refs')
  })

  test('rejects relative and unexpanded overrides instead of guessing', () => {
    for (const value of ['refs', './refs', '~/.claude/refs', '/tmp/~/refs', '$HOME/.claude/refs', '/x/${HOME}/refs', '/tmp/${1}/refs', '/tmp/%USERPROFILE%/refs']) {
      expect(() => defaultRefsRoot({ env: { UNBUN_REFS_ROOT: value }, repoRoot: '/repo' }), value).toThrow('UNBUN_REFS_ROOT')
    }
  })
})

test('a command without an explicit outdir writes under the override', async () => {
  const root = mkdtempSync(join(tmpdir(), 'unbun-refs-root-'))
  created.push(root)
  const input = join(root, 'app.js')
  writeFileSync(input, '// @bun @bun-cjs\n(function(exports){var __meta={PACKAGE_URL:"@anthropic-ai/claude-code",README_URL:"https://x",VERSION:"9.8.7"};var h=(e,t)=>()=>(e&&(t=e(e=0)),t);var A=h(()=>1),B=h(()=>2);})')
  const refs = join(root, 'refs')
  process.env.UNBUN_REFS_ROOT = refs
  const { outdir } = await runSplit({ input })
  expect(outdir).toBe(join(refs, 'claude-code-9.8.7', 'modules'))
  expect(existsSync(outdir)).toBe(true)
  expect(dirname(dirname(outdir))).toBe(refs)
}, 60_000)
