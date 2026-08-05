import { describe, expect, test } from 'bun:test'

import {
  analyzeJavaScript,
  analyzeMarkdown,
  applyFixes,
  classifyBreak,
  classifyTrackedFile,
  scopeInventory,
} from '../scripts/prose-wrap.mjs'

describe('prose-wrap detector', () => {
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

  test('handles blockquote and list-item paragraph continuation markers', () => {
    const source = '> This quote is deliberately long and continues without a sentence ending\n> onto another physical line.\n\n- This item is deliberately long and continues without a sentence ending\n  onto another physical line.\n'
    const findings = analyzeMarkdown('sample.md', source)
    expect(findings.map((finding) => finding.category)).toEqual(['fix', 'fix'])
    expect(applyFixes(source, findings)).toBe('> This quote is deliberately long and continues without a sentence ending onto another physical line.\n\n- This item is deliberately long and continues without a sentence ending onto another physical line.\n')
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

  test('classifies numbered comment steps as structural, not fixes', () => {
    expect(classifyBreak('1. First step', '2. Second step')).toBe('structural')
    expect(classifyBreak('The first sentence is complete.', 'The second is complete.')).toBe('intentional-boundary')
  })

  test('fixing is idempotent', () => {
    const source = '// This comment is deliberately long and continues without ending\n// on another physical line.\n'
    const once = applyFixes(source, analyzeJavaScript('sample.mjs', source))
    const twice = applyFixes(once, analyzeJavaScript('sample.mjs', once))
    expect(twice).toBe(once)
  })

  test('classifies every tracked file exactly once with task support first', () => {
    expect(classifyTrackedFile('scripts/prose-wrap.mjs')).toBe('task-support-source-or-config')
    expect(classifyTrackedFile('test/prose-wrap.test.mjs')).toBe('task-support-source-or-config')
    expect(classifyTrackedFile('lib/module-graph.mjs')).toBe('editable-prose-source')
    expect(classifyTrackedFile('contract/vectors/known-bad-v1/fixtures/hardcoded-receiver-s.txt')).toBe('protocol-or-golden-excluded')
    expect(classifyTrackedFile('contract/golden/claude-v2/synthetic-clean.bin')).toBe('protocol-or-golden-excluded')
    const inventory = scopeInventory(['scripts/prose-wrap.mjs', 'lib/module-graph.mjs', 'bun.lock'])
    expect(inventory.entries).toHaveLength(3)
    expect(inventory.entries.every((entry) => typeof entry.category === 'string')).toBe(true)
  })
})
