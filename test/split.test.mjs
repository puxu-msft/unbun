// test/split.test.mjs — 动态 helper 识别 + 按模块 wrapper 切分 app bundle。
// 判据不是「非空」（评审 M2）：helper 集合规模有界（≤5，反过匹配护栏，防把 45 个体内 memoizer
// lookalike 全认成 helper）；esm/cjs 计数落量级带（跨小版本稳、不 pin 精确数）；总模块数不因
// 误捞 body-local memoizer（其调用点 ~600 量级）而暴涨；跨区间抽样模块可 acorn 独立重解析。
//
// **形态门（2026-08-30）**：split 只对**单体**入口（`@bun-cjs` 外层 IIFE，claude ≤2.1.217 那种）有意义。
// claude 2.1.247 起入口是代码分割 ESM shim，模块边界由 bun 自己的 chunk blob 给出、没有可切的 wrapper —— 那条路归 `unbun extract`。
// 故下面依赖真机单体形态的用例按实际形态**条件跳过**（本机装的若是新版就跳），而「新形态必须被明确拒绝并指路」由一条**恒可跑**的用例（用 split-form fixture）正面兜住，不靠跳过来掩盖。
import { test, expect, beforeAll } from 'bun:test'
import { createHash } from 'node:crypto'
import { extractApp } from '../lib/extract.mjs'
import { splitModules } from '../lib/split.mjs'
import { defaultBinary } from '../lib/bun-binary.mjs'
import { cachedSplitFixture, cachedRoundTripFixture } from './fixtures/build-fixture.mjs'
import { Parser } from 'acorn'

// 形态判定要在**注册期**就完成（`test.skipIf` 在注册时求值），故顶层同步取一次真机入口 bundle。
//
// **跳过的理由必须说出来**：空 `catch {}` 会把「本机没装 claude」「二进制读不动」「extractApp 真的回归了」三种情况一律吞成 skip —— 那样一次真实回归会表现为「4 条用例安静地跳过」，而不是转红。
// 所以这里区分原因并打到 stderr，让读测试输出的人看得见少跑了什么、为什么少跑。
let app = null
let isMonolithic = false
let skipReason = null
try {
  const bin = defaultBinary()
  app = extractApp(bin).app
  // 单体形态的判据 = 入口头部的 `@bun-cjs` banner（与 module-graph 自证、extract 文档同一条锚）。
  isMonolithic = app.slice(0, 64).includes('@bun-cjs')
  if (!isMonolithic) skipReason = `${bin} 是代码分割形态（入口 64 字节内没有 @bun-cjs banner），单体形态的真机用例无从跑起`
} catch (error) {
  skipReason = `取不到真机入口 bundle：${error.message}`
}
if (skipReason) console.error(`[split.test] 跳过依赖单体形态的真机用例 —— ${skipReason}`)
const monolithicOnly = test.skipIf(!isMonolithic)

// app 抽取要读 257MB binary + 权威切 ~19MB；splitModules 又 acorn 全解析 ~19MB（~3s/次）。二者都在
// beforeAll 缓存一次：extractApp 一次得 app；splitModules 一次得 split，供多用例复用（不改 lib 接口）。
// 复用红线：① M2 判别式的**独立 oracle**（自建 Parser.parse(app) 复刻识别池）绝不复用 split 的内部 AST；
// ② E5 的确定性判据仍**独立重算**一次 splitModules 做 b（缓存的 split 作 a）——两次独立运行同 hash 才算
// 确定性成立，绝不拿同一对象自比而空转。
let split
// hook 超时显式给足：这里做的是**冷启动重活**，不是性能断言。
// `bun:test` 的 hook 默认超时是 5 秒，而本文件的 beforeAll 在冷缓存下要读 257MB 真机二进制 /
// 编译夹具，注释里自己写着 ~3s 量级——余量按设计就是勉强的，任何并发负载都会把它推过线。
// 实测（2026-08-05）干净检出第一轮 `test/split.test.mjs` 报 `a beforeEach/afterEach hook timed
// out`，该文件 6 个用例整体未运行，而汇总只显示一条 `✗ (unnamed)`：**冷启动开销落在被计时的
// hook 里**，与被测代码无关。同批六个文件同形态，一并给足。
beforeAll(() => {
  if (isMonolithic) split = splitModules(app)
}, 120_000)

function bundle(body) {
  return `(function(exports){${body}})`
}

const esmDefinition = (name) => `var ${name}=(e,t)=>()=>(e&&(t=e(e=0)),t);`
const cjsDefinition = (name) => `var ${name}=(e,t)=>()=>(t||e((t={exports:{}}).exports,t),t.exports);`

test('synthetic: top-level lookalike calls without a helper definition are excluded', () => {
  const result = splitModules(bundle('var A=f(()=>1),B=f(()=>2);'))
  expect(result.modules).toEqual([])
  expect(result.helpers).toEqual({ esm: [], cjs: [] })
})

test('synthetic: mixed callback arity for a recognized helper fails loudly', () => {
  const source = bundle(esmDefinition('h') + 'var A=h(()=>1),B=h((exports)=>2);')
  expect(() => splitModules(source)).toThrow(/helper.*arity|mixed.*arity/i)
})

test('synthetic: renamed helpers with the same definitions are discovered by semantics', () => {
  for (const [esm, cjs] of [['E', 'Q'], ['x1', 'z9']]) {
    const result = splitModules(bundle(esmDefinition(esm) + cjsDefinition(cjs) + `var A=${esm}(()=>1),B=${esm}(()=>2),C=${cjs}((exports)=>1),D=${cjs}((exports,module)=>2);`))
    expect(result.helpers).toEqual({ esm: [esm], cjs: [cjs] })
    expect(result.modules.map((m) => m.kind)).toEqual(['esm', 'esm', 'cjs', 'cjs'])
  }
})

// 形态门的**正面**一半，恒可跑（用自建 split-form fixture，不依赖本机装的是哪个 claude）：代码分割入口必须被 split 明确拒绝，且错误要把人指到 `unbun extract`。
// 这条是非空的：把 findOuterIife 的 ESM 分支删掉，报错会退回泛泛的「no outer IIFE」，本用例立刻转红。
test('代码分割形态的入口被 split 明确拒绝，并指向 extract', () => {
  const { binPath } = cachedSplitFixture()
  const { app: shim } = extractApp(binPath)
  // 先证 fixture 确实是代码分割形态（否则本用例会在一个单体产物上空转）。
  expect(shim).toContain('/$bunfs/root/')
  expect(shim.slice(0, 64)).not.toContain('@bun-cjs')
  expect(() => splitModules(shim)).toThrow(/code-splitting shim/)
  expect(() => splitModules(shim)).toThrow(/unbun extract/)
}, 120_000)

// 上面那条只跑得到**宿主平台**的 fixture（Linux 上就是 ELF），而 bunfs 前缀随目标平台分化：PE 用 `B:/~BUN/`，不是 `/$bunfs/`。
// 判据一旦写死 ELF 前缀，Windows 产物就走不到指路分支、退回泛泛的「no outer IIFE」——2026-09-02 的合并复核用真实 `bun-windows-x64 --splitting` 产物实测到过这个缺口。
// 这里不再建 98MB 交叉编译产物：判据只吃入口源码字符串，合成 shim 就足以逐前缀钉住它，且与本机装什么、能不能交叉编译无关。
for (const [format, prefix] of [['ELF/Mach-O', '/$bunfs/'], ['PE', 'B:/~BUN/']]) {
  test(`代码分割入口在 ${format} 前缀（${prefix}）下同样被拒绝并指向 extract`, () => {
    const shim = `// @bun\nimport { __require } from "${prefix}root/entry-n7hm2jbd.js";\nvar a = await import("${prefix}root/mod-a.js");\n`
    expect(() => splitModules(shim)).toThrow(/code-splitting shim/)
    expect(() => splitModules(shim)).toThrow(/unbun extract/)
  })
}

// 负控：不带 `--splitting` 的**扁平** ESM bundle 是单体、自包含、没有任何 chunk。
// 把它也判成 shim，会让使用者拿到一句「去读 <outdir>/js-modules/」而那里空无一物——指错路比不指路更糟。
// 没有这条，上面的前缀并集可以靠「凡 ESM 皆判 shim」作弊通过。
test('扁平 ESM bundle（无 --splitting）不被误判成代码分割 shim', () => {
  expect(() => splitModules('// @bun\nvar a = 1;\nexport { a };\n')).toThrow(/no outer @bun-cjs/)
})

monolithicOnly('discovers exactly the two real helper families; excludes body-local lookalikes', () => {
  const { modules, helpers } = split
  // 正向：两族均识别到，且 helper 集合规模有界（不该把 45 个 memoizer 全认成 helper）
  expect(helpers.esm.length).toBeGreaterThan(0)
  expect(helpers.cjs.length).toBeGreaterThan(0)
  expect(helpers.esm.length + helpers.cjs.length).toBeLessThanOrEqual(5) // 反过匹配护栏
  // 计数落在量级带内（余量足、跨小版本稳；不 pin 精确数）
  const esm = modules.filter((m) => m.kind === 'esm').length
  const cjs = modules.filter((m) => m.kind === 'cjs').length
  expect(esm).toBeGreaterThan(3000); expect(esm).toBeLessThan(6000)
  expect(cjs).toBeGreaterThan(1000); expect(cjs).toBeLessThan(2500)
  // 反向：body-local memoizer（其调用点数量级 ~600）不得被当模块——总模块数不该暴涨到含它们
  expect(modules.length).toBeLessThan(esm + cjs + 200)
  // 每个模块可被 acorn 独立重解析（跨区间抽样，非只前 5）
  for (const i of [0, (modules.length >> 1), modules.length - 1]) {
    const m = modules[i]
    expect(() => Parser.parse(app.slice(m.start, m.end), { ecmaVersion: 'latest' })).not.toThrow()
  }
})

// M2 判别式（评审 Important 1）：直接兜「高频 body-local memoizer lookalike 绝不被当 helper」，
// 独立于 helpers≤5 护栏（那道要两族全崩才红）、也**不依赖频率巧合**。用**独立 oracle** 从 AST
// 复刻识别池：找所有满足 naive「name(单个 fn callback)」签名、全深度**高频（>50）**被调、却**从不**
// 在外层顶层作 `var X=name(cb)` 的 identifier —— 这些正是「频率不排、唯有顶层作用域才排」的
// lookalike（205 实测 Se×749、Ve×189、ar×164…共 6 个，频率远高于任何绝对阈值）。断言：① 确有此类
// lookalike 存在（非空测，否则本用例空转）；② 它们无一落入 helpers。若把 split 的「只扫顶层」退化成
// 全深度扫，这些高频 lookalike 立刻被认成 helper → 本用例转红（revert-red 证其非空）。
monolithicOnly('M2 discriminant: high-frequency body-local memoizer lookalikes are never treated as helpers', () => {
  const { helpers } = split
  const helperNames = new Set([...helpers.esm, ...helpers.cjs])

  const ast = Parser.parse(app, { ecmaVersion: 'latest', ranges: true })
  // 独立找外层 IIFE（不复用 split 的内部函数）
  let outer
  for (const stmt of ast.body) {
    if (stmt.type !== 'ExpressionStatement') continue
    let n = stmt.expression
    while (n && n.type === 'CallExpression') n = n.callee
    if (n && n.type === 'FunctionExpression' && n.params[0]?.name === 'exports') { outer = n; break }
  }
  expect(outer).toBeDefined()

  // 外层顶层出现集（真 helper 只在此）
  const topLevel = new Set()
  for (const stmt of outer.body.body) {
    if (stmt.type !== 'VariableDeclaration') continue
    for (const d of stmt.declarations) {
      const c = d.init
      if (c?.type === 'CallExpression' && c.callee.type === 'Identifier' && c.arguments.length === 1) {
        const cb = c.arguments[0]
        if (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression') topLevel.add(c.callee.name)
      }
    }
  }
  // 全深度 `name(单个 fn callback)` 频率
  const freq = new Map()
  ;(function walk(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const x of node) walk(x); return }
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.arguments.length === 1) {
      const cb = node.arguments[0]
      if (cb.type === 'ArrowFunctionExpression' || cb.type === 'FunctionExpression') {
        freq.set(node.callee.name, (freq.get(node.callee.name) ?? 0) + 1)
      }
    }
    for (const k in node) { if (k === 'start' || k === 'end' || k === 'range' || k === 'loc') continue; walk(node[k]) }
  })(outer.body)

  const lookalikes = [...freq].filter(([name, f]) => f > 50 && !topLevel.has(name)).map(([n]) => n)
  expect(lookalikes.length).toBeGreaterThan(0) // 非空测：binary 里确有高频体内 memoizer，本判别式不空转
  for (const name of lookalikes) {
    expect(helperNames.has(name)).toBe(false) // 高频 ≠ helper：唯顶层作用域才是判别器
  }
}, 30000) // 二次解析 ~19MB app + 全深度 walk，放宽超时（默认 5s 不够）

// E5 = A6：每模块带**内容哈希**（sha256 前 16 hex），作 diff 的精确身份。断言：① 每模块 hash 是
// 16 位小写 hex；② 稳定（同输入同 hash）；③ 是归一化初始化表达式哈希（排除 declarator handle）。
monolithicOnly('E5：每模块有稳定内容哈希（16 hex、同输入同 hash、== 独立 sha256 重算）', () => {
  const a = split // 缓存的首次运行结果
  const b = splitModules(app) // **独立**重算一次：与 a 比对才能非空地证「同输入同 hash」（确定性）
  expect(a.modules.length).toBe(b.modules.length)
  // 抽样跨区间若干模块（全量重算 sha256 慢；抽样足以证契约）。
  for (const i of [0, a.modules.length >> 1, a.modules.length - 1]) {
    const m = a.modules[i]
    expect(m.hash).toMatch(/^[0-9a-f]{16}$/) // 16 位小写 hex
    expect(m.hash).toBe(b.modules[i].hash) // 稳定：同输入同 hash
    // 独立 oracle：去掉 declarator handle 与等号后，对初始化表达式字节做 sha256。
    const declarator = app.slice(m.start, m.end)
    const init = declarator.slice(declarator.indexOf('=') + 1)
    const oracle = createHash('sha256').update(init).digest('hex').slice(0, 16)
    expect(m.hash).toBe(oracle)
  }
}, 30000)

// 复核（2026-08-31）指出的误诊：判据一旦退化成「是 ESM 就说是 shim」，一个**单体 ESM bundle**（自包含、没有任何 chunk）也会被告知「去读 <outdir>/js-modules/」，而那里根本没有它要找的东西。指错路比不指路更糟，所以 shim 的判据必须是「它 import 了别的 `$bunfs` blob」。
//
// **判别力在合成样本这一条上**（复核第二轮纠正）：`cachedRoundTripFixture()` 的入口顶层只有 VariableDeclaration 与 ExpressionStatement、**没有任何 import/export 声明**（实测），所以旧判据对它也返回 false —— 拿它当见证样本是空转。
// 真正能区分新旧判据的是「顶层有静态 import/export、但 source 不是 `/$bunfs/`」这一形态，见下面第二条用例。
// 真机夹具那条仍然保留：它证的是「真实产物不受这次判据收窄影响」，与判别力是两件事。
test('单体 ESM bundle（真实产物）不被误报成代码分割 shim', () => {
  const { binPath } = cachedRoundTripFixture() // 不带 --splitting → 扁平 ESM bundle
  const { app: monolithEsm } = extractApp(binPath)
  // 先证这个 fixture 确实是 ESM 且不含 $bunfs import（否则用例空转）。
  expect(monolithEsm.slice(0, 64)).not.toContain('@bun-cjs')
  expect(monolithEsm).not.toContain('/$bunfs/root/')

  // split 对它同样无事可做，但错误必须是泛泛的那一句，而不是把人指向不存在的 chunk。
  expect(() => splitModules(monolithEsm)).toThrow(/no outer @bun-cjs/)
  expect(() => splitModules(monolithEsm)).not.toThrow(/js-modules/)
}, 120_000)

// 判别力见证：顶层**有**静态 import/export，但 source 是普通相对路径而非 `/$bunfs/` blob。
// 旧判据（只看有没有 ImportDeclaration）会把它误判成代码分割 shim 并叫人去读 js-modules/；新判据看 source，正确地退回泛泛错误。
// 非空自证：把 looksLikeCodeSplitShim 的 source 检查去掉（退回只看节点类型），本用例立刻转红 —— 这一条是真的会红，上面那条真实产物的用例不会。
test('顶层有普通 ESM import 的 bundle 不被误报成 shim（判据看的是 source，不是节点类型）', () => {
  const localEsm = 'import { helper } from "./local-module.js"\nexport const value = helper(1)\n'
  expect(() => splitModules(localEsm)).toThrow(/no outer @bun-cjs/)
  expect(() => splitModules(localEsm)).not.toThrow(/js-modules/)

  // 对照：把 source 换成 $bunfs blob，同一段代码就该被认成 shim 并指路。
  const shimEsm = 'import { helper } from "/$bunfs/root/chunk-abc.js"\nexport const value = helper(1)\n'
  expect(() => splitModules(shimEsm)).toThrow(/code-splitting shim/)
  expect(() => splitModules(shimEsm)).toThrow(/js-modules/)
})
