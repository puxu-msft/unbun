// test/extract.test.mjs — JS 源码抽取正确性（入口 + 代码分割 chunk）+ 美化增行 + version best-effort。
//
// 权威切靠 module-graph 精确 offset/length（非启发式扫描）。**判据必须形态无关**：
//   - 单体形态（claude ≤2.1.217）：入口 blob 自身就是整个应用（~18MB 的 `@bun-cjs` IIFE）。
//   - 代码分割形态（claude 2.1.247 起）：入口塌成 ~19KB 的 ESM shim，源码摊在上千个 chunk blob 里。
// 旧版本文件断言过 `app.slice(0,64)).toContain('@bun-cjs')` 与 `app.length > 5MB`，那是把**单体形态**焊进了判据 —— 2.1.251 上这两条直接变红，而它们本该表达的「抽出来的是可观的应用源码」其实成立（只是搬到了 chunk 里）。
// 现在改断言 **JS 源码总量**（入口加 chunk），对两种形态都成立、也才是真正要守的东西。
import { test, expect } from 'bun:test'
import { defaultBinary } from '../lib/bun-binary.mjs'
import { parseModuleGraph } from '../lib/module-graph.mjs'
import { extractApp, extractJsModules } from '../lib/extract.mjs'
import { beautify } from '../lib/beautify.mjs'
import { cachedSplitFixture } from './fixtures/build-fixture.mjs'

test('extracts app entry blob that re-parses; version best-effort', async () => {
  const bin = defaultBinary()
  if (parseModuleGraph(bin).compiledProgram) {
    expect(() => extractApp(bin)).toThrow(/BUNAOT01.*no embedded JavaScript source.*unbun layout.*unbun assets/)
    return
  }
  const { app, version } = extractApp(bin)
  expect(app.length).toBeGreaterThan(0)
  // 入口恒是 JS bundle：头部必带 bun 的 banner 之一（`// @bun` 通用、`@bun-cjs` 是单体形态特有）。
  expect(app.slice(0, 64)).toContain('@bun')
  const pretty = await beautify(app)
  expect(pretty.split('\n').length).toBeGreaterThan(app.split('\n').length) // 美化增行
  // defaultBinary() 即 claude 二进制，P0-d 唯一锚必然存在 → 断言非 null（防锚回归静默变绿·非空测），
  // 且须是 x.y.z。通用 SFX 无此锚时 parseVersion best-effort 返回 null，但那不走本用例。
  expect(version).not.toBeNull()
  expect(version).toMatch(/^\d+\.\d+\.\d+$/)
  // 超时随目标体量走，不是随本机手感走：本用例要切入口 blob 再用真 esbuild 反 minify，而 live 二进制在 2.1.222→2.1.233 之间从 289MB 涨到 324MB。默认 5s 因此在干净检出上失效（单跑约 4.6s 本就勉强，全量并发下实测 5003ms / 5186ms 两次打红，体量涨上来后更是直接 8994ms），而它失败时报的是超时，看不出根因是体量增长。
  // 取 120s 而非刚好够用的值，与 split / cli-extract 这些同样「读整个二进制再跑 esbuild」的用例一致：这类用例的耗时由目标体量决定，不该每涨一次就回来改一次数字。
}, 120_000)

// 本仓最要紧的那条不变式：**提取必须覆盖全部 JS 源码 blob，一个都不能漏**。
// 独立 oracle 直接从 parseModuleGraph 复刻「哪些 blob 算 JS 源码」（非入口且 loader 属 JS 族，加上入口本身），不复用被测的 isJsModuleBlob —— 拿被测判据当 oracle，判据写错时两边会一起错、测试照绿。
test('extractJsModules：覆盖 module-graph 里全部 JS blob，逐项 offset/length 相符', () => {
  const bin = defaultBinary()
  const { blobs, compiledProgram } = parseModuleGraph(bin)
  if (compiledProgram) {
    expect(() => extractJsModules(bin)).toThrow(/BUNAOT01.*no embedded JavaScript source.*unbun layout.*unbun assets/)
    return
  }
  const result = extractJsModules(bin)

  const JS_LOADERS = ['js', 'jsx', 'ts', 'tsx']
  const oracle = blobs.filter((b) => b.isEntry || JS_LOADERS.includes(b.loader))
  expect(result.count).toBe(oracle.length)
  expect(result.modules.map((m) => [m.offset, m.length])).toEqual(oracle.map((b) => [b.offset, b.length]))
  expect(result.totalBytes).toBe(oracle.reduce((a, b) => a + b.length, 0))

  // 恰有一个入口，且它就是 extractApp 认的那一个（两条命令绝不能对入口有分歧）。
  const entries = result.modules.filter((m) => m.isEntry)
  expect(entries.length).toBe(1)
  expect(entries[0].offset).toBe(result.entry.offset)
  expect(entries[0].length).toBe(result.entry.length)

  // 形态无关的量级判据：claude 的应用源码总量必然可观（真机 2.1.251 实测 31.86MB）。
  // 这一条是本次修复的**回归闸门**：若 extract 退回「只取入口」，代码分割形态下 totalBytes 会塌到约 19KB，本断言立刻转红。
  expect(result.totalBytes).toBeGreaterThan(5 * 1024 * 1024)
  expect(result.version).toMatch(/^\d+\.\d+\.\d+$/)
}, 120_000)

// 回调交付的源码必须与元数据自洽（长度相符），且真的是**应用代码**而非空壳。
// 用自建 split-form fixture：它的两个 chunk 里各有一个可辨认的函数体，恰好证明「入口之外的代码确实被取到了」。
test('extractJsModules：代码分割形态下取到的是 chunk 里的真实源码，不是入口空壳', () => {
  const { binPath } = cachedSplitFixture()
  const seen = []
  const result = extractJsModules(binPath, (m) => {
    expect(m.source.length).toBe(m.length) // 交付的源码长度 === 权威 length（切片没有错位）
    seen.push(m)
  })
  expect(seen.length).toBe(result.count)
  expect(result.count).toBeGreaterThanOrEqual(3) // entry 加至少 2 个 chunk

  const entry = seen.find((m) => m.isEntry)
  expect(entry).toBeTruthy()
  // 入口是 shim：它 import 别的 blob，而两个模块函数体**不在**它里面。
  expect(entry.source).toContain('/$bunfs/root/')
  const nonEntry = seen.filter((m) => !m.isEntry).map((m) => m.source).join('\n')
  // 真实应用代码只存在于 chunk 里 —— 这正是旧实现（只写入口）会漏掉的部分。
  expect(nonEntry).toContain('alpha-')
  expect(nonEntry).toContain('beta-')
  expect(entry.source).not.toContain('alpha-')
}, 120_000)
