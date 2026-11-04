import {afterEach, expect, test} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {trackedFiles} from '../scripts/lib/repository-roster.mjs'
import {runLongTermChecks} from '../scripts/check-docs.mjs'

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
})

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'unbun-doc-gate-'))
  roots.push(root)
  mkdirSync(path.join(root, 'docs'), {recursive: true})
  writeFileSync(path.join(root, 'README.md'), '# Project\n\n[Docs](docs/README.md)\n')
  writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n\n[Architecture](architecture.md)\n\n[Section](architecture.md#current)\n')
  writeFileSync(path.join(root, 'docs', 'architecture.md'), '# Architecture\n\n## Current\n\nCurrent.\n')
  execFileSync('git', ['init', '-q'], {cwd: root})
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], {cwd: root})
  execFileSync('git', ['config', 'user.name', 'Test'], {cwd: root})
  execFileSync('git', ['add', '--', '.'], {cwd: root})
  execFileSync('git', ['commit', '-qm', 'fixture'], {cwd: root})
  const roster = execFileSync('git', ['ls-files'], {cwd: root, encoding: 'utf8'}).trim().split('\n')
  writeFileSync(path.join(root, 'roster.json'), `${JSON.stringify({files: roster}, null, 2)}\n`)
  return root
}

test('repository roster supports worktree, index, and archive modes', () => {
  const root = fixture()
  const rosterPath = path.join(root, 'roster.json')
  expect(trackedFiles({root, mode: 'worktree', rosterPath})).toContain('README.md')
  writeFileSync(path.join(root, 'new.md'), '# New\n')
  execFileSync('git', ['add', '--', 'new.md'], {cwd: root})
  expect(trackedFiles({root, mode: 'index', rosterPath})).toContain('new.md')
  rmSync(path.join(root, '.git'), {recursive: true})
  expect(trackedFiles({root, mode: 'archive', rosterPath})).not.toContain('new.md')
})

// 正样本必须真的含有被检查的结构，否则「通过」只是空跑。先断言链接数非零，再断言零错误。
test('DOC-LINK-001 passes a fixture that actually contains resolvable links and anchors', () => {
  const root = fixture()
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-LINK-001')
  expect(rule.hits).toBeGreaterThan(0)
  expect(rule.errors).toEqual([])
  expect(result.ok).toBe(true)
})

// 验收闸门在整个 `bun test` 期间导出 `UNBUN_PROSE_TRACKED_FILES`（本仓 revision 的名册）。临时 root 必须对它免疫，否则这里读的是本仓的文件名、找的却是 fixture 里的文件——曾经只在干净 checkout 闸门里转红的正是这一类。
test('DOC-LINK-001 on a foreign root ignores the roster exported for this repository', () => {
  const root = fixture()
  const exported = path.join(root, 'exported-roster.txt')
  writeFileSync(exported, 'README.md\n.claude/memory/MEMORY.md\n')
  const previous = process.env.UNBUN_PROSE_TRACKED_FILES
  process.env.UNBUN_PROSE_TRACKED_FILES = exported
  try {
    const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
    expect(result.rules.find((entry) => entry.rule_id === 'DOC-LINK-001').hits).toBeGreaterThan(0)
    expect(result.ok).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.UNBUN_PROSE_TRACKED_FILES
    else process.env.UNBUN_PROSE_TRACKED_FILES = previous
  }
})

test('DOC-LINK-001 rejects a destination that does not exist', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n\n[Gone](gone.md)\n')
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-LINK-001')
  expect(rule.errors).toContainEqual(expect.objectContaining({destination: 'docs/gone.md', reason: 'missing-destination'}))
  expect(result.ok).toBe(false)
})

test('DOC-LINK-001 rejects an anchor absent from the destination headings', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n\n[Missing](architecture.md#nowhere)\n')
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-LINK-001')
  expect(rule.errors).toContainEqual(expect.objectContaining({destination: 'docs/architecture.md#nowhere', reason: 'missing-anchor'}))
})

test('DOC-LINK-001 rejects retired Markdown destinations but permits provenance text', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n\nOriginal path: docs/ARCHITECTURE.md\n\n[Old](ARCHITECTURE.md)\n')
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: ['docs/ARCHITECTURE.md']})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-LINK-001')
  expect(rule.errors).toContainEqual(expect.objectContaining({destination: 'docs/ARCHITECTURE.md', reason: 'retired-destination'}))
  expect(rule.errors).not.toContainEqual(expect.objectContaining({reason: 'provenance-text'}))
})

// 闸门检的是本仓拥有的 Markdown，不是磁盘上碰巧存在的。`refs/` 下是从二进制里抽出来的第三方文档，它们指向自己包内没被一起抽出来的文件；把它们算进来会让闸门恒定长红，而长红的门等于没有门。
//
// 先用负控证明这条断链**真的会被判红**（把同一个文件纳入跟踪），否则「跟踪外零错误」也可能只是断链根本没成形的空跑。
test('DOC-LINK-001 checks tracked Markdown only, and would have caught the same link if tracked', () => {
  const root = fixture()
  mkdirSync(path.join(root, 'refs'), {recursive: true})
  writeFileSync(path.join(root, 'refs', 'extracted.md'), '# Extracted\n\n[Sibling](never-extracted.md)\n')

  const ignored = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
  const ignoredRule = ignored.rules.find((entry) => entry.rule_id === 'DOC-LINK-001')
  expect(ignoredRule.hits).toBeGreaterThan(0)
  expect(ignoredRule.errors).toEqual([])

  execFileSync('git', ['add', '--', 'refs/extracted.md'], {cwd: root})
  execFileSync('git', ['commit', '-qm', 'track the extracted doc'], {cwd: root})
  const tracked = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
  const trackedRule = tracked.rules.find((entry) => entry.rule_id === 'DOC-LINK-001')
  expect(trackedRule.errors).toContainEqual(expect.objectContaining({destination: 'refs/never-extracted.md', reason: 'missing-destination'}))
})

// 名册由抽取方在抽取时导出（`clean-checkout-gate.sh`），因为 `git archive` 解出的副本没有 .git。两者都拿不到时必须大声失败：一个安静给出错误文件集合的检查器比没有检查器更糟。
test('DOC-LINK-001 takes an exported roster when there is no git index, and refuses to guess otherwise', () => {
  const root = fixture()
  const rosterPath = path.join(root, 'exported-roster.txt')
  writeFileSync(rosterPath, 'README.md\ndocs/README.md\ndocs/architecture.md\n')
  rmSync(path.join(root, '.git'), {recursive: true})

  const exported = runLongTermChecks({root, mode: 'archive', retiredPaths: [], rosterPath})
  expect(exported.rules.find((entry) => entry.rule_id === 'DOC-LINK-001').hits).toBeGreaterThan(0)
  expect(exported.ok).toBe(true)

  expect(() => runLongTermChecks({root, mode: 'archive', retiredPaths: []})).toThrow(/cannot enumerate tracked files/u)
})
