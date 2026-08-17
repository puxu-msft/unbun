import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  analyzeJavaScript,
  analyzeMarkdown,
  analyzePython,
  analyzeShell,
  applyFixes,
  applyResidualLedger,
  classifyBreak,
  compareImmutableHashes,
  classifyTrackedFile,
  scopeInventory,
  residualLedger,
  trackedFiles,
  verifyImmutableBaseline,
} from '../scripts/prose-wrap.mjs'

const ROOT = path.resolve(import.meta.dir, '..')

describe('prose-wrap detector', () => {
  test('loads the single residual ledger and every entry carries a decided category', () => {
    const entries = residualLedger()
    expect(new Set(entries.map((entry) => entry.ledger))).toEqual(new Set(['exp/prose-wrap/residuals.json']))
    // 空账本会让这条断言空跑通过，所以先证明账本里确实有东西可查。
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.every((entry) => entry.category && entry.category !== 'fix')).toBe(true)
  })

  test('marks sentence-internal Markdown breaks as blocking fixes', () => {
    const source = 'This deliberately long sentence keeps explaining the same idea without ending\nand continues on the next physical line.\n'
    expect(source).toContain('ending\nand')
    const findings = analyzeMarkdown('sample.md', source)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ category: 'fix', kind: 'markdown-soft-break' })
    expect(applyFixes(source, findings)).toBe('This deliberately long sentence keeps explaining the same idea without ending and continues on the next physical line.\n')
  })

  test('preserves complete-sentence boundaries and Markdown structures', () => {
    const source = [
      'This is a complete sentence.',
      'This is another complete sentence.',
      '',
      '- one list item',
      '- another list item',
      '',
      '```js',
      'const value = "not prose"',
      '```',
      '',
    ].join('\n')
    const findings = analyzeMarkdown('sample.md', source)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ category: 'intentional-boundary' })
    expect(applyFixes(source, findings)).toBe(source)
  })

  test('does not inject spaces at Chinese or Markdown-marker joins', () => {
    for (const [source, expected] of [
      ['这是一句被列宽切断的中文\n句子。\n', '这是一句被列宽切断的中文句子。\n'],
      ['会在\n**入参解析层**被拒。\n', '会在**入参解析层**被拒。\n'],
      ['中文说明\n`identifier`继续。\n', '中文说明`identifier`继续。\n'],
      ['参见\n[链接](target)继续。\n', '参见[链接](target)继续。\n'],
    ]) {
      const findings = analyzeMarkdown('sample.md', source)
      expect(findings).toHaveLength(1)
      expect(applyFixes(source, findings)).toBe(expected)
    }
  })

  test('handles blockquote and list-item paragraph continuation markers', () => {
    const source = '> This quote is deliberately long and continues without a sentence ending\n> onto another physical line.\n\n- This item is deliberately long and continues without a sentence ending\n  onto another physical line.\n'
    const findings = analyzeMarkdown('sample.md', source)
    expect(findings.map((finding) => finding.category)).toEqual(['fix', 'fix'])
    expect(applyFixes(source, findings)).toBe('> This quote is deliberately long and continues without a sentence ending onto another physical line.\n\n- This item is deliberately long and continues without a sentence ending onto another physical line.\n')
  })

  test('handles multiline block comments without confusing strings or JSDoc structure', () => {
    const source = [
      'const fake = "/* not a comment */"',
      '/* This block comment continues without ending',
      ' * on another physical line. */',
      '/**',
      ' * @param value structural JSDoc',
      ' */',
      '',
    ].join('\n')
    const findings = analyzeJavaScript('sample.mjs', source)
    expect(findings).toContainEqual(expect.objectContaining({ kind: 'js-block-comment-break', category: 'fix' }))
    expect(findings.some((finding) => finding.previous.includes('@param') && finding.category === 'fix')).toBe(false)
  })

  test('uses parser comment ranges and ignores comment-looking JS strings', () => {
    const source = [
      'const fake = "// this is a string, not a comment"',
      '// This comment is deliberately long and continues without ending',
      '// on another physical line.',
      'const regex = /\\/\\/ not-a-comment/',
      '',
    ].join('\n')
    const findings = analyzeJavaScript('sample.mjs', source)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ category: 'fix', kind: 'js-line-comment-break' })
    expect(applyFixes(source, findings)).toContain('// This comment is deliberately long and continues without ending on another physical line.')
    expect(applyFixes(source, findings)).toContain('"// this is a string, not a comment"')
  })

  test('uses Python tokenize and AST ranges without treating ordinary strings as docstrings', () => {
    const source = [
      '"ordinary triple-like text is not a docstring"',
      '# This Python comment continues without ending',
      '# on another physical line.',
      '',
      'def example():',
      '    """This docstring sentence continues without ending',
      '    on another physical line."""',
      '    return "# ordinary string"',
      '',
    ].join('\n')
    const findings = analyzePython('sample.py', source)
    expect(findings.map((finding) => finding.kind)).toEqual([
      'python-line-comment-break',
      'python-docstring-break',
    ])
    expect(findings.every((finding) => finding.category === 'fix')).toBe(true)
    const fixed = applyFixes(source, findings)
    expect(fixed).toContain('# This Python comment continues without ending on another physical line.')
    expect(fixed).toContain('"""This docstring sentence continues without ending on another physical line."""')
    expect(fixed).toContain('return "# ordinary string"')
  })

  test('scans shell comments but excludes heredoc bodies', () => {
    const source = [
      '# This shell comment continues without ending',
      '# on another physical line.',
      "cat <<'EOF'",
      '# heredoc text is data, not a shell comment',
      'EOF',
      '',
    ].join('\n')
    const findings = analyzeShell('sample.sh', source)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ kind: 'shell-comment-break', category: 'fix' })
  })

  test('classifies numbered steps and key/value records as structural, not fixes', () => {
    expect(classifyBreak('1. First step', '2. Second step')).toBe('structural')
    expect(classifyBreak('delivery_complete: true', 'finding_total: 15')).toBe('structural')
    expect(classifyBreak('The first sentence is complete.', 'The second is complete.')).toBe('intentional-boundary')
  })

  test('fixing is idempotent', () => {
    const source = '// This comment is deliberately long and continues without ending\n// on another physical line.\n'
    const once = applyFixes(source, analyzeJavaScript('sample.mjs', source))
    const twice = applyFixes(once, analyzeJavaScript('sample.mjs', once))
    expect(twice).toBe(once)
  })

  test('rejects duplicate and non-contiguous residual identities', () => {
    const finding = {
      file: 'sample.mjs',
      kind: 'js-line-comment-break',
      category: 'intentional-boundary',
      previous: 'One complete sentence.',
      next: 'Another complete sentence.',
    }
    const residual = { ...finding, reason: 'intentional' }
    expect(() => applyResidualLedger([finding], [residual, residual])).toThrow('duplicate residual fingerprint')
    expect(() => applyResidualLedger([finding], [{ ...residual, occurrence: 1 }])).toThrow('non-contiguous residual occurrences')
  })

  // 名册来源错了不会报错，只会安静地换一个文件集合，而 immutable 比对会把差额报成「被检对象新增了受保护数据」。
  // 实测（`--runs 2` 的干净检出）：第一轮 interop 用例经 `uv run` 在副本内生成 96 个 `__pycache__/*.pyc` 与 `.pytest_cache/*`，第二轮的遍历式回退把它们全部收进 `non-text-excluded`，闸门因此判自己跑出来的产物是缺陷。
  test('enumerates tracked files, never build output that git ignores', () => {
    const listed = trackedFiles()
    expect(listed.length).toBeGreaterThan(100)
    expect(listed.filter((file) => /(?:^|\/)(?:__pycache__|\.pytest_cache|node_modules)\//.test(file))).toEqual([])
    // 鉴别力正控：这些产物必须真的在磁盘上，否则「名册里没有」只是因为它们压根不存在。
    expect(existsSync(path.join(ROOT, 'python/cc-patch/src/cc_patch/__pycache__'))
      || existsSync(path.join(ROOT, 'node_modules'))).toBe(true)
  })

  test('takes an exported roster when there is no git index, and refuses to guess otherwise', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'unbun-roster-'))
    try {
      const roster = path.join(directory, 'tracked-files.txt')
      writeFileSync(roster, 'cli.mjs\ncontract/golden/claude-v2/synthetic-clean.bin\n\n')
      expect(trackedFiles({ rosterPath: roster })).toEqual(['cli.mjs', 'contract/golden/claude-v2/synthetic-clean.bin'])
      // 名册缺失时必须**大声失败**。安静回退到遍历文件系统正是上面那条缺陷的成因。
      expect(() => trackedFiles({ rosterPath: path.join(directory, 'absent.txt') })).toThrow(/ENOENT|no such file/i)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('detects modified, missing, and newly tracked immutable data', () => {
    expect(compareImmutableHashes(
      { same: 'a', changed: 'b', missing: 'c' },
      { same: 'a', changed: 'x', added: 'd' },
    )).toEqual([
      { file: 'changed', expected: 'b', actual: 'x' },
      { file: 'missing', expected: 'c', actual: null },
      { file: 'added', expected: null, actual: 'd' },
    ])
    expect(verifyImmutableBaseline()).toEqual([])
  })

  test('classifies every tracked file exactly once with task support first', () => {
    expect(classifyTrackedFile('scripts/prose-wrap.mjs')).toBe('task-support-source-or-config')
    expect(classifyTrackedFile('test/prose-wrap.test.mjs')).toBe('task-support-source-or-config')
    expect(classifyTrackedFile('lib/module-graph.mjs')).toBe('editable-prose-source')
    expect(classifyTrackedFile('contract/golden/claude-v2/_generate.mjs')).toBe('editable-prose-source')
    expect(classifyTrackedFile('python/cc-patch/tests/golden/_generate.py')).toBe('editable-prose-source')
    expect(classifyTrackedFile('contract/vectors/known-bad-v1/fixtures/hardcoded-receiver-s.txt')).toBe('protocol-or-golden-excluded')
    expect(classifyTrackedFile('contract/golden/claude-v2/synthetic-clean.bin')).toBe('protocol-or-golden-excluded')
    const inventory = scopeInventory(['scripts/prose-wrap.mjs', 'lib/module-graph.mjs', 'bun.lock'])
    expect(inventory.entries).toHaveLength(3)
    expect(inventory.entries.every((entry) => typeof entry.category === 'string')).toBe(true)
  })
})
