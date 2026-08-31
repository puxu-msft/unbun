// test/diff.test.mjs — diff 子命令核心：两个 split index.json 之间的结构 diff，**归一 minifier 改名噪音**。
// 用合成 index fixture（不依赖真二进制、纯数据）造出「一增一删一改一改名」四种变化，断言 diffModuleSets
// 正确分类；核心非空断言是「改名（handle 变、内容同）被归一为 renamed、绝不误报为 changed」。
// 断言结构 / 分类，绝不 byte-pin。CLI 路径（runDiff）用临时 index.json 走目录解析分支单独覆盖。
import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diffModuleSets } from '../lib/diff.mjs'
import { splitModules } from '../lib/split.mjs'
import { runDiff } from '../cli.mjs'

// 合成一条 index 模块记录：seq/handle/kind/bytes + 自洽的 start/end/file（diff 只看 kind/bytes/handle）。
function mod(seq, handle, kind, bytes) {
  return { seq, handle, kind, start: 0, end: bytes, bytes, file: `${String(seq).padStart(5, '0')}-${handle}.js` }
}
// 带内容哈希（E5）的模块记录：hash 是 split 写进 index 的**精确身份**（sha256 前 16 hex）。
function modH(seq, handle, kind, bytes, hash) {
  return { ...mod(seq, handle, kind, bytes), hash }
}
function index(version, modules) {
  return { version, helpers: { esm: [], cjs: [] }, count: modules.length, modules }
}
// 剥掉 hash 字段 → 模拟 E5 之前产的老 index.json（diff 须回落 (kind,bytes)）。
function stripHash(idx) {
  return index(idx.version, idx.modules.map(({ hash, ...m }) => m))
}

// A：M1,M2,M3,M4。B：M1 不变 / M2 改名(handle b→E,内容同) / M3 bytes 变 / M4 删 / M5 新增。
const indexA = index('vA', [
  mod(1, 'a', 'esm', 100), // M1
  mod(2, 'b', 'cjs', 200), // M2  → 在 B 改名成 'E'（bytes/kind 同）
  mod(3, 'c', 'esm', 300), // M3  → 在 B bytes 变 300→350
  mod(4, 'd', 'cjs', 400), // M4  → 在 B 删除
])
const indexB = index('vB', [
  mod(1, 'a', 'esm', 100), // M1 unchanged
  mod(2, 'E', 'cjs', 200), // M2 renamed（handle b→E，内容同）
  mod(3, 'c', 'esm', 350), // M3 changed（bytes 300→350，handle 同）
  mod(5, 'f', 'esm', 500), // M5 added
])

test('diffModuleSets：改名归一为 renamed 不误报 changed；增/删/改各就位', () => {
  const d = diffModuleSets(indexA, indexB)

  // ── unchanged：M1（handle+kind+bytes 全同）━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  expect(d.unchanged).toBe(1)

  // ── renamed：M2（handle b→E，内容同）— 核心非空断言：改名被归一，绝不进 changed ━━━━━━━━━
  expect(d.renamed.length).toBe(1)
  const r = d.renamed[0]
  expect(r.oldHandle).toBe('b')
  expect(r.newHandle).toBe('E')
  // 改名项绝不出现在 changed（归一 minifier 改名噪音的核心）
  expect(d.changed.some((c) => c.handle === 'b' || c.handle === 'E')).toBe(false)
  expect(d.renamed.some((x) => x.oldHandle === 'b')).toBe(true)

  // ── changed：M3（handle c 不变、bytes 300→350）━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  expect(d.changed.length).toBe(1)
  const c = d.changed[0]
  expect(c.handle).toBe('c')
  expect(c.a.bytes).toBe(300)
  expect(c.b.bytes).toBe(350)

  // ── removed：M4（handle d，只在 A）━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  expect(d.removed.length).toBe(1)
  expect(d.removed[0].handle).toBe('d')

  // ── added：M5（handle f，只在 B）━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  expect(d.added.length).toBe(1)
  expect(d.added[0].handle).toBe('f')

  // 交叉核验：四条变化 + 一条不变，各类互斥不重复计数
  const rmHandles = new Set(d.removed.map((m) => m.handle))
  const addHandles = new Set(d.added.map((m) => m.handle))
  expect(rmHandles.has('b')).toBe(false) // b 是改名不是删除
  expect(addHandles.has('E')).toBe(false) // E 是改名不是新增
})

test('diffModuleSets：两个相同 index → 全 unchanged、其余空', () => {
  const d = diffModuleSets(indexA, indexA)
  expect(d.unchanged).toBe(indexA.modules.length)
  expect(d.added).toEqual([])
  expect(d.removed).toEqual([])
  expect(d.changed).toEqual([])
  expect(d.renamed).toEqual([])
})

// ── E5：hash 精确身份 vs (kind,bytes) 近似身份 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// 核心场景：A/B 各含两个 **(kind,bytes) 相同但内容不同**（hash 不同、handle 全异）的模块。
// (kind,bytes) 指纹会把它们**误配成 renamed**（假阳性）；hash 精确身份消除这个误配。
const collideA = index('cA', [
  modH(1, 'p', 'esm', 100, 'aaaa000000000001'), // 与 q 同 (esm,100)、内容不同
  modH(2, 'q', 'esm', 100, 'aaaa000000000002'),
])
const collideB = index('cB', [
  modH(1, 'r', 'esm', 100, 'bbbb000000000001'), // 与 A 各模块同 (esm,100)、内容全不同
  modH(2, 's', 'esm', 100, 'bbbb000000000002'),
])

test('E5：hash 精确身份消除 (kind,bytes) 误配 —— 不同模块绝不被误配成 renamed', () => {
  const d = diffModuleSets(collideA, collideB)
  // hash 全不同 → Pass 2 无配 → 各归 removed/added，绝无假阳性 renamed。
  expect(d.renamed.length).toBe(0)
  expect(d.removed.length).toBe(2) // p,q 只在 A
  expect(d.added.length).toBe(2) // r,s 只在 B
  expect(d.changed.length).toBe(0)
  expect(d.unchanged).toBe(0)
})

test('E5 向后兼容 + 非空证：同 fixtures 去掉 hash → 回落 (kind,bytes) → 误配 renamed 复现', () => {
  // 与上例**同一组 fixtures**，仅剥掉 hash（模拟老 index.json）。回落 (kind,bytes)：两模块同指纹 →
  // Pass 2 把它们**误配成 2 个 renamed**（假阳性）。上例 renamed=0、此处 renamed=2，差异全由 hash
  // 引入 —— 这正是 hash 消除误配的**在测证明**（非空、无需手工 revert 即自证）。
  const d = diffModuleSets(stripHash(collideA), stripHash(collideB))
  expect(d.renamed.length).toBe(2) // (kind,bytes) 近似身份的固有误配
  expect(d.removed.length).toBe(0)
  expect(d.added.length).toBe(0)
})

test('production path: splitModules on handle-only renames produces renamed entries', () => {
  const helper = 'var h=(e,t)=>()=>(e&&(t=e(e=0)),t);'
  const a = splitModules(`(function(exports){${helper}var a=h(()=>1),b=h(()=>2);})`)
  const b = splitModules(`(function(exports){${helper}var x=h(()=>1),y=h(()=>2);})`)
  const d = diffModuleSets(a, b)
  expect(d.renamed.map((r) => [r.oldHandle, r.newHandle])).toEqual([['a', 'x'], ['b', 'y']])
  expect(d.added).toEqual([])
  expect(d.removed).toEqual([])
})

test('E5：hash 精确 rename —— handle 变、内容(hash)同 → renamed', () => {
  const renA = index('rA', [modH(1, 'a', 'esm', 100, 'deadbeefdeadbeef')])
  const renB = index('rB', [modH(1, 'z', 'esm', 100, 'deadbeefdeadbeef')]) // handle 变、hash 同
  const d = diffModuleSets(renA, renB)
  expect(d.renamed.length).toBe(1)
  expect(d.renamed[0].oldHandle).toBe('a')
  expect(d.renamed[0].newHandle).toBe('z')
  expect(d.unchanged).toBe(0)
})

test('E5 固有局限：rename+改内容同时发生 → 退化成 removed+added（hash 也关联不了两端）', () => {
  const a = index('a', [modH(1, 'a', 'esm', 100, 'hashold000000001')])
  const b = index('b', [modH(1, 'z', 'esm', 120, 'hashnew000000002')]) // handle 与 hash 双双变
  const d = diffModuleSets(a, b)
  // 两个身份信号都变 → 无从关联，如实退化（诚实标注：hash 只消除误配，不解决「既改名又改内容」）。
  expect(d.renamed.length).toBe(0)
  expect(d.removed.length).toBe(1)
  expect(d.added.length).toBe(1)
})

test('E5 向后兼容：一侧无 hash（新旧混比）→ 回落 (kind,bytes)、不崩', () => {
  const withH = index('h', [modH(1, 'a', 'esm', 100, 'somehash00000001')])
  const noH = index('n', [mod(1, 'b', 'esm', 100)]) // 无 hash、同 (kind,bytes)、handle 异
  const d = diffModuleSets(withH, noH)
  // 只要有一侧缺 hash 就回落 (kind,bytes)：同指纹、handle 异 → renamed（现有语义，不崩）。
  expect(d.renamed.length).toBe(1)
  expect(d.renamed[0].oldHandle).toBe('a')
  expect(d.renamed[0].newHandle).toBe('b')
})

// ── CLI 路径：runDiff 从两个目录的 modules/index.json 读入、写 diff.json ━━━━━━━━━━━━━━━━━━
const created = []
afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true })
})
function writeSplitDir(prefix, idx) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  created.push(dir)
  mkdirSync(join(dir, 'modules'), { recursive: true })
  writeFileSync(join(dir, 'modules', 'index.json'), JSON.stringify(idx, null, 2) + '\n')
  return dir
}

test('runDiff：解析目录下 modules/index.json、分类正确、写结构化 diff.json', () => {
  const dirA = writeSplitDir('unbun-diffA-', indexA)
  const dirB = writeSplitDir('unbun-diffB-', indexB)
  const out = mkdtempSync(join(tmpdir(), 'unbun-diffout-'))
  created.push(out)

  const { diff, outPath } = runDiff({ a: dirA, b: dirB, outdir: out })
  expect(diff.summary).toEqual({ added: 1, removed: 1, changed: 1, renamed: 1, unchanged: 1 })

  // diff.json 落盘 === 返回结果（自洽）
  expect(existsSync(outPath)).toBe(true)
  const onDisk = JSON.parse(readFileSync(outPath, 'utf8'))
  expect(onDisk.summary).toEqual(diff.summary)
  expect(onDisk.renamed[0].oldHandle).toBe('b')
  expect(onDisk.renamed[0].newHandle).toBe('E')
  // 版本透传（provenance）
  expect(onDisk.versionA).toBe('vA')
  expect(onDisk.versionB).toBe('vB')
})

test('runDiff：直接给 index.json 路径也可（不止目录）', () => {
  const dirA = writeSplitDir('unbun-diffpA-', indexA)
  const dirB = writeSplitDir('unbun-diffpB-', indexB)
  const out = mkdtempSync(join(tmpdir(), 'unbun-diffpout-'))
  created.push(out)

  const { diff } = runDiff({
    a: join(dirA, 'modules', 'index.json'),
    b: join(dirB, 'modules', 'index.json'),
    outdir: out,
  })
  expect(diff.summary.renamed).toBe(1)
  expect(diff.summary.changed).toBe(1)
})

// 拿错 index 必须**大声拒绝**，不能给出沉默的错误答案（2026-08-31 评审 F1）。
// 这条不变式的由来：extract 也产 index.json，字段是 name/sha256/length。
// 没有这道门时，`allHaveHash()` 找不到 `hash` 就回落 (kind,bytes) 指纹，而这两个字段在 extract 的记录里都不存在，于是每条记录的指纹都是字符串 "undefined:undefined"，全部配成 unchanged —— 两个内容完全不同的二进制被报成「全都没变」，退出码 0。
// 非空自证：删掉 runDiff 里的 assertSplitIndex，下面第一条断言立刻转红（它会变成一次成功的、全 unchanged 的 diff）。
test('runDiff：喂进 extract 的 js-blobs index → fail-loud，并指出该拿什么', () => {
  const jsBlobsIndex = {
    kind: 'js-blobs',
    version: '1.0.0',
    count: 2,
    totalBytes: 20,
    modules: [
      { index: 0, name: '/$bunfs/root/cli.js', file: 'cli.js', offset: 0, length: 10, loader: 'js', isEntry: true, sha256: 'aaaaaaaaaaaaaaaa' },
      { index: 1, name: '/$bunfs/root/chunk-x.js', file: 'chunk-x.js', offset: 10, length: 10, loader: 'js', isEntry: false, sha256: 'bbbbbbbbbbbbbbbb' },
    ],
  }
  const dirA = writeSplitDir('unbun-diffkindA-', jsBlobsIndex)
  const dirB = writeSplitDir('unbun-diffkindB-', jsBlobsIndex)
  const out = mkdtempSync(join(tmpdir(), 'unbun-diffkindout-'))
  created.push(out)

  expect(() => runDiff({ a: dirA, b: dirB, outdir: out })).toThrow(/js-blobs index/)
  expect(() => runDiff({ a: dirA, b: dirB, outdir: out })).toThrow(/not a split index/)
  // 拒绝要发生在写盘之前：不能留下一份内容错误的 diff.json。
  expect(existsSync(join(out, 'diff.json'))).toBe(false)
})

test('runDiff：未知 kind 也拒绝；缺 kind 的老 split 产物照旧放行（向后兼容）', () => {
  const out = mkdtempSync(join(tmpdir(), 'unbun-diffkind2-'))
  created.push(out)

  const weird = writeSplitDir('unbun-diffweird-', { ...indexA, kind: 'something-else' })
  expect(() => runDiff({ a: weird, b: weird, outdir: out })).toThrow(/unknown index kind/)

  // indexA / indexB 是本文件里既有的 fixture，都不带 kind 字段 —— 代表 2026-08-31 之前的 split 产物。
  const dirA = writeSplitDir('unbun-diffcompatA-', indexA)
  const dirB = writeSplitDir('unbun-diffcompatB-', indexB)
  const { diff } = runDiff({ a: dirA, b: dirB, outdir: out })
  expect(diff.summary.renamed).toBe(1)
})

// 复核（2026-08-31）指出的默认升级路径：`kind` 是后加的字段，而在它之前有一版 extract 恰好把**无 kind 的 js-blobs index** 写在 `<outdir>/modules/index.json` —— 正是 resolveIndexPath 补出来的那个路径。
// 只按「缺 kind 就当 split-ast」放行，那一版留在磁盘上的产物会原样复现「全都没变、exit 0」。
// 非空自证：把 assertSplitIndex 的结构判据退回 `?? INDEX_KIND_SPLIT_AST`，本用例立刻转红。
test('runDiff：无 kind 但记录没有 handle（旧版 extract 产物）→ 仍然 fail-loud', () => {
  const legacyJsBlobs = {
    // 没有 kind 字段，正是改名与 kind 落地之前那一版 extract 写出来的形状。
    version: '2.1.251',
    count: 2,
    totalBytes: 20,
    modules: [
      { index: 0, name: '/$bunfs/root/cli', file: 'cli', offset: 0, length: 10, loader: 'js', isEntry: true, sha256: 'aaaaaaaaaaaaaaaa' },
      { index: 1, name: '/$bunfs/root/chunk-x.js', file: 'chunk-x.js', offset: 10, length: 10, loader: 'js', isEntry: false, sha256: 'bbbbbbbbbbbbbbbb' },
    ],
  }
  const dirA = writeSplitDir('unbun-difflegacyA-', legacyJsBlobs)
  const dirB = writeSplitDir('unbun-difflegacyB-', legacyJsBlobs)
  const out = mkdtempSync(join(tmpdir(), 'unbun-difflegacyout-'))
  created.push(out)

  expect(() => runDiff({ a: dirA, b: dirB, outdir: out })).toThrow(/no index kind/)
  expect(() => runDiff({ a: dirA, b: dirB, outdir: out })).toThrow(/'handle'/)
  expect(existsSync(join(out, 'diff.json'))).toBe(false)
})

// R4（复核第二轮，既有缺口）：`modules` 不是数组时，diff 会拿到空集、给出一份「全零」的 diff 并退出 0。
// 与 js-blobs 那条同类（沉默的错误答案），一并堵住。
test('runDiff：index 没有 modules 数组 → fail-loud，而不是给出全零 diff', () => {
  const broken = writeSplitDir('unbun-diffbroken-', { kind: 'split-ast', version: 'x', count: 0 })
  const out = mkdtempSync(join(tmpdir(), 'unbun-diffbrokenout-'))
  created.push(out)
  expect(() => runDiff({ a: broken, b: broken, outdir: out })).toThrow(/no 'modules' array/)
  expect(existsSync(join(out, 'diff.json'))).toBe(false)
})
