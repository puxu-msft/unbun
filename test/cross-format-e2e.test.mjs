// test/cross-format-e2e.test.mjs — 对**真实** Bun 交叉编译产物跑完整静态链路（opt-in）。
//
// 存在理由是防一类特定的假绿：test/containers.test.mjs 与 test/layout-formats.test.mjs 用的合成容器/合成 SFX 都由本仓库构造，与解析器同源——两边可能对同一个误解一起错、一起绿。
// 这里的输入由 Bun 自己产出，是独立的真相源。
//
// 默认不跑：每个目标 60–100MB，且首次需联网拉对应目标的 Bun 运行时（约 20–40MB）。开启方式：
//
//   UNBUN_CROSS_FIXTURES=1 bun test test/cross-format-e2e.test.mjs
//
// 未开启时显式 skip（bun test 会如实列为 skipped），不假装绿。
import { test, expect, describe } from 'bun:test'
import { readBinary } from '../lib/bun-binary.mjs'
import { parseModuleGraph } from '../lib/module-graph.mjs'
import { computeLayout } from '../lib/layout.mjs'
import { extractApp } from '../lib/extract.mjs'
import { cachedCrossTargetFixture, CROSS_EXPECTED } from './fixtures/build-fixture.mjs'

const ENABLED = process.env.UNBUN_CROSS_FIXTURES === '1'

// spec §2 的实测事实基线，这里当断言用：容器格式、载荷 section 名、bunfs 前缀、engine section 名。
const TARGETS = [
  { target: 'bun-linux-x64', format: 'elf', bunName: '.bun', prefix: '/$bunfs/root/', engine: ['.text', '.rodata'] },
  { target: 'bun-windows-x64', format: 'pe', bunName: '.bun', prefix: 'B:/~BUN/root/', engine: ['.text', '.rdata'] },
  { target: 'bun-darwin-arm64', format: 'macho', bunName: '__BUN,__bun', prefix: '/$bunfs/root/', engine: ['__TEXT,__text', '__TEXT,__cstring', '__TEXT,__const'] },
  { target: 'bun-darwin-x64', format: 'macho', bunName: '__BUN,__bun', prefix: '/$bunfs/root/', engine: ['__TEXT,__text', '__TEXT,__cstring', '__TEXT,__const'] },
]

describe.skipIf(!ENABLED)('real cross-compiled artifacts (UNBUN_CROSS_FIXTURES=1)', () => {
  describe.each(TARGETS)('$target', ({ target, format, bunName, prefix, engine }) => {
    test('container is detected and the payload section is found', () => {
      const { binPath } = cachedCrossTargetFixture({ target })
      const reader = readBinary(binPath)
      try {
        expect(reader.container.format).toBe(format)
        expect(reader.container.bunName).toBe(bunName)
        expect(reader.container.roles.bun).toBeTruthy()
        expect(reader.sections[bunName]).toBeTruthy()
        for (const name of engine) expect(reader.sections[name]).toBeTruthy()
      } finally {
        reader.close()
      }
    }, 300_000)

    test('module graph decodes with this platform\'s bunfs prefix', () => {
      const { binPath } = cachedCrossTargetFixture({ target })
      const { blobs } = parseModuleGraph(binPath)
      expect(blobs.length).toBeGreaterThan(0)
      const entry = blobs.find((b) => b.isEntry)
      expect(entry).toBeTruthy()
      expect(entry.name.startsWith(prefix)).toBe(true)
    }, 300_000)

    test('layout accounts every byte', () => {
      const { binPath } = cachedCrossTargetFixture({ target })
      const layout = computeLayout(binPath)
      expect(layout.format).toBe(format)
      const sum = Object.values(layout.breakdown).reduce((a, item) => a + item.bytes, 0)
      expect(sum).toBe(layout.fileSize)
      // engine 必须真的算到东西——写死 ELF 名字时 PE 会静默得 0/偏小，这条即为该退化的守卫
      expect(layout.engine).toBeGreaterThan(1_000_000)
    }, 300_000)

    test('extract recovers the entry bundle source', () => {
      const { binPath } = cachedCrossTargetFixture({ target })
      const { app } = extractApp(binPath)
      expect(app).toContain(CROSS_EXPECTED.split(' value=')[0])
      expect(app).toContain('6 * 7')
    }, 300_000)
  })
})

// 无论开关如何都跑：把 skip 的原因摆在测试输出里，避免「默认不跑」被误读成「已覆盖」。
test('cross-format e2e coverage is opt-in and says so', () => {
  expect(TARGETS.map((t) => t.format).sort()).toEqual(['elf', 'macho', 'macho', 'pe'])
  if (!ENABLED) {
    console.error('[cross-format] skipped — set UNBUN_CROSS_FIXTURES=1 to build real cross-compiled artifacts (first run downloads ~20-40MB per target)')
  }
})
