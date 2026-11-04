// test/layout-formats.test.mjs — layout 分账在三种容器格式下的角色映射与恒等式。
//
// 核心不变量：breakdown 各项之和**精确**等于文件大小。它在三格式下都必须成立，因为 otherSections 是余项（PE 尾部的 Authenticode/调试数据、Mach-O 的 __LINKEDIT 与签名都被它自然吸收）。
//
// engine 的构成按格式不同（spec §3.3）：ELF 是 .text+.rodata，PE 是 .text+.rdata（**不是** .rodata）， Mach-O 是 __TEXT 下的 __text+__cstring+__const。写死 ELF 名字会让 PE 的 engine 一栏少算整个只读数据段。
import { test, expect, describe } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'bun:test'
import { computeLayout, formatLayout } from '../lib/layout.mjs'
import { syntheticSfx } from './fixtures/containers.mjs'

const dirs = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

function sfxFile(format, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), `unbun-layout-${format}-`))
  dirs.push(dir)
  const built = syntheticSfx({ format, version: '9.9.9', ...opts })
  const path = join(dir, `sfx.${format}`)
  writeFileSync(path, built.bytes)
  return { path, built }
}

const CASES = [
  { format: 'elf', engineNames: ['.text', '.rodata'], bunName: '.bun' },
  { format: 'pe', engineNames: ['.text', '.rdata'], bunName: '.bun', bunPadding: 64 },
  { format: 'macho', engineNames: ['__TEXT,__text', '__TEXT,__cstring', '__TEXT,__const'], bunName: '__BUN,__bun' },
]

describe.each(CASES)('layout on $format', ({ format, engineNames, bunName, bunPadding = 0 }) => {
  test('every breakdown category sums exactly to the file size', () => {
    const { path, built } = sfxFile(format, { bunPadding })
    const layout = computeLayout(path)
    const sum = Object.values(layout.breakdown).reduce((a, item) => a + item.bytes, 0)
    expect(sum).toBe(layout.fileSize)
    expect(layout.fileSize).toBe(built.bytes.length)
  })

  test('engine uses this format\'s section names', () => {
    const { path, built } = sfxFile(format, { bunPadding })
    const layout = computeLayout(path)
    // 独立 oracle：engineBytes 由 fixture 构造时确定，不问被测代码
    expect(layout.engine).toBe(built.engineBytes)
    for (const name of engineNames) expect(layout.sections[name]).toBeDefined()
  })

  test('exposes native section names and resolves the version', () => {
    const { path } = sfxFile(format, { bunPadding })
    const layout = computeLayout(path)
    expect(layout.sections[bunName]).toBeDefined()
    expect(layout.version).toBe('9.9.9')
  })

  test('formatted output names the actual engine sections, not ELF defaults', () => {
    const { path } = sfxFile(format, { bunPadding })
    const text = formatLayout(computeLayout(path))
    for (const name of engineNames) expect(text).toContain(name)
    if (format !== 'elf') expect(text).not.toContain('.rodata')
    if (format !== 'elf') expect(text).not.toContain('ELF/symtab')
  })
})

// PE 专项：.bun 的 SizeOfRawData 带零填充时，分账必须按 VirtualSize 记账，否则 bunBytecodeAndMeta 会把填充字节算成「字节码」，且各项之和不再等于文件大小。
test('pe: zero padding after the bun payload is accounted as other, not bytecode', () => {
  const { path, built } = sfxFile('pe', { bunPadding: 64 })
  const layout = computeLayout(path)
  expect(layout.sections['.bun'].size).toBe(built.graph.bytes.length)
  expect(layout.sections['.bun'].rawSize).toBe(built.graph.bytes.length + 64)
  const sum = Object.values(layout.breakdown).reduce((a, item) => a + item.bytes, 0)
  expect(sum).toBe(layout.fileSize)
})
