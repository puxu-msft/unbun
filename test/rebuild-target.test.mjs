// test/rebuild-target.test.mjs — rebuild 的 --target 透传（spec §3.7）。
//
// 为什么需要：rebuild 现在无条件为**宿主平台**重打包。从 claude.exe 提取出 app 再 rebuild，在 Linux
// 上会静默产出一个 ELF——round-trip 语义断裂而没有任何提示。透传 --target 把这条故事补完整。
//
// 这里只测**命令构造与产物路径推断**（纯函数，离线、毫秒级）。真实交叉编译端到端属 opt-in 路径
// （首次需联网拉目标运行时），见 test/cross-format-e2e.test.mjs。
import { test, expect, describe } from 'bun:test'
import { rebuildArgs, rebuiltArtifactPath } from '../cli.mjs'

describe('rebuildArgs', () => {
  test('omits --target when none is given, preserving host-platform behaviour', () => {
    expect(rebuildArgs({ appJs: '/a/app.js', out: '/a/rebuilt' }))
      .toEqual(['build', '--compile', '/a/app.js', '--outfile', '/a/rebuilt'])
  })

  test('passes a target through to bun build', () => {
    expect(rebuildArgs({ appJs: '/a/app.js', out: '/a/rebuilt', target: 'bun-windows-x64' }))
      .toEqual(['build', '--compile', '/a/app.js', '--outfile', '/a/rebuilt', '--target=bun-windows-x64'])
  })

  test('accepts the real target names bun documents', () => {
    for (const t of ['bun-linux-x64', 'bun-windows-x64', 'bun-darwin-arm64', 'bun-linux-x64-musl', 'bun-linux-arm64-baseline']) {
      expect(() => rebuildArgs({ appJs: '/a/app.js', out: '/a/o', target: t })).not.toThrow()
    }
  })

  // fail-fast：坏 target 交给 bun 会得到一条埋在构建输出里的错，不如在入口就说清楚。
  test('rejects a malformed target at the entry point', () => {
    for (const t of ['windows', 'bun_windows_x64', '--evil', 'bun-windows-x64;rm -rf /', '']) {
      expect(() => rebuildArgs({ appJs: '/a/app.js', out: '/a/o', target: t })).toThrow(/target/i)
    }
  })
})

describe('rebuiltArtifactPath', () => {
  // bun 对 windows target 会自动补 .exe：--outfile out 实际产出 out.exe。
  // 不认这条，chmod 与「产物在哪」的提示都会指向一个不存在的路径。
  test('resolves the .exe bun appends for windows targets', () => {
    const exists = (p) => p === '/a/rebuilt.exe'
    expect(rebuiltArtifactPath('/a/rebuilt', exists)).toBe('/a/rebuilt.exe')
  })

  test('keeps the plain path when that is what was produced', () => {
    const exists = (p) => p === '/a/rebuilt'
    expect(rebuiltArtifactPath('/a/rebuilt', exists)).toBe('/a/rebuilt')
  })

  test('falls back to the requested path when nothing was produced', () => {
    expect(rebuiltArtifactPath('/a/rebuilt', () => false)).toBe('/a/rebuilt')
  })
})
