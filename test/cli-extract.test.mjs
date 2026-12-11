// test/cli-extract.test.mjs — extract 子命令端到端 + dispatch 骨架烟测。
// 真 claude 二进制纯读（defaultBinary，不执行）→ 写盘 app.js/app.pretty.js/strings-n6.txt/manifest.json 与 js-modules/ 到一个自建临时 outdir。
// 断言结构 / 行为（产物存在非空、manifest 字段合理、js-modules/ 与 index.json 逐项相符、app.js 能被独立 oracle `node --check` 重解析），**绝不 byte-pin 专有文案**。
// js-modules/ 的细节用自建 split-form fixture 验（形态与真机同构、跑得快、不依赖本机装的是哪个 claude）。写临时目录用 mkdtempSync，afterAll 只清自己建的。
import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runExtract, dispatch, PLACEHOLDER } from '../cli.mjs'
import { defaultBinary } from '../lib/bun-binary.mjs'
import { parseModuleGraph } from '../lib/module-graph.mjs'
import { beautify } from '../lib/beautify.mjs'
import { cachedSplitFixture } from './fixtures/build-fixture.mjs'

const created = []
function tmp() {
  const d = mkdtempSync(join(tmpdir(), 'unbun-cli-'))
  created.push(d)
  return d
}
afterAll(() => {
  for (const d of created) rmSync(d, { recursive: true, force: true })
})

test('extract 写四产物；app.js 可重解析；manifest 字段合理', async () => {
  const out = tmp()
  if (parseModuleGraph(defaultBinary()).compiledProgram) {
    await expect(runExtract({ outdir: out })).rejects.toThrow(/BUNAOT01.*no embedded JavaScript source.*unbun layout.*unbun assets/)
    return
  }
  // runExtract 现为 async（P3：strings 子进程与 beautify 并行提速）：必须 await，否则拿到 Promise、
  // strings 可能未写完就断言 strings-n6.txt = 假绿/竞态。
  const { outdir, manifest } = await runExtract({ outdir: out })
  expect(outdir).toBe(out)

  const appPath = join(out, 'app.js')
  expect(existsSync(appPath)).toBe(true)
  expect(statSync(appPath).size).toBeGreaterThan(0)

  expect(existsSync(join(out, 'app.pretty.js'))).toBe(true)
  expect(statSync(join(out, 'app.pretty.js')).size).toBeGreaterThan(0)
  expect(existsSync(join(out, 'strings-n6.txt'))).toBe(true)
  expect(statSync(join(out, 'strings-n6.txt')).size).toBeGreaterThan(0)

  // manifest 落盘内容 === 返回值（自洽），且字段结构 / 类型合理（不锁具体值）。
  const m = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'))
  expect(m).toEqual(manifest)
  // version 为 x.y.z（真锚命中）或回落 binary basename；本机二进制两者皆形如 x.y.z。
  expect(String(m.version)).toMatch(/^\d+\.\d+\.\d+$/)
  expect(typeof m.binary).toBe('string')
  expect(m.blob.offset).toBeGreaterThanOrEqual(0)
  expect(m.blob.length).toBeGreaterThan(0)
  expect(m.appBytes).toBeGreaterThan(0)
  expect(m.prettyLines).toBeGreaterThan(0)
  expect(m.extractedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

  // modules 汇总：入口只是全量 JS 源码的一部分（代码分割形态下是极小一部分），二者都要如实记账。
  expect(m.modules.dir).toBe('js-modules')
  expect(m.modules.count).toBeGreaterThan(0)
  expect(m.modules.entryBytes).toBe(m.appBytes)
  expect(m.modules.totalBytes).toBeGreaterThanOrEqual(m.modules.entryBytes)
  // 真机应用源码总量必然可观。这是「extract 退回只取入口」的回归闸门（那时 totalBytes 会塌到约 19KB）。
  expect(m.modules.totalBytes).toBeGreaterThan(5 * 1024 * 1024)

  // 独立 oracle：node --check 重解析原始 bundle（抛非零则本测试失败）。不 byte-pin 内容。
  execFileSync('node', ['--check', appPath])
}, 120_000) // 真二进制读 200MB+ + 切 1795 个 blob 写盘 + esbuild + strings + node --check。

// js-modules/ 产物层：落盘文件与 index.json 必须逐项对得上。
// 用自建 split-form fixture（不依赖本机装的是哪个 claude），跑得快、且形态与真机同构。
test('extract：js-modules/ 落全部 JS 源码，index.json 与落盘文件逐项相符', async () => {
  const { binPath } = cachedSplitFixture()
  const out = tmp()
  const { manifest } = await runExtract({ bin: binPath, outdir: out })

  const modulesDir = join(out, manifest.modules.dir)
  const index = JSON.parse(readFileSync(join(modulesDir, 'index.json'), 'utf8'))
  expect(index.count).toBe(manifest.modules.count)
  expect(index.modules.length).toBe(index.count)
  expect(index.count).toBeGreaterThanOrEqual(3) // entry 加至少 2 个 chunk

  // 落盘文件数 === 模块数加 index.json 一份（多一个少一个都说明有写被吞或有陈旧残留）。
  const files = readdirSync(modulesDir)
  expect(files).toContain('index.json')
  expect(files.length).toBe(index.count + 1)

  let sum = 0
  for (const rec of index.modules) {
    const p = join(modulesDir, rec.file)
    expect(existsSync(p)).toBe(true)
    const bytes = statSync(p).size
    expect(bytes).toBe(rec.length) // 落盘字节 === module-graph 的权威 length
    sum += bytes
    expect(rec.sha256).toMatch(/^[0-9a-f]{16}$/)
    expect(rec.name).toContain('$bunfs')
  }
  expect(sum).toBe(index.totalBytes) // 账做平：文件之和 === 汇总

  // 入口恰好一个，且其落盘内容 === app.js（两个视图不能分裂）。
  const entryRecs = index.modules.filter((r) => r.isEntry)
  expect(entryRecs.length).toBe(1)
  expect(readFileSync(join(modulesDir, entryRecs[0].file), 'utf8')).toBe(readFileSync(join(out, 'app.js'), 'utf8'))

  // 应用代码真的在 chunk 里（入口只是 shim）—— 旧实现漏掉的正是这部分。
  const chunkSource = index.modules.filter((r) => !r.isEntry).map((r) => readFileSync(join(modulesDir, r.file), 'utf8')).join('\n')
  expect(chunkSource).toContain('alpha-')
  expect(chunkSource).toContain('beta-')
}, 120_000)

// 重跑必须**原子替换**整代产物，不留上一版的陈旧 chunk 文件。
// chunk 名带内容 hash，版本一换整批名字全变；残留文件不会被 index 收录，却会静默污染 grep 结果。
test('extract 重跑：js-modules/ 整代替换，不残留上一版文件', async () => {
  const { binPath } = cachedSplitFixture()
  const out = tmp()
  await runExtract({ bin: binPath, outdir: out })
  const modulesDir = join(out, 'js-modules')

  // 注入一个上一代才会有的陈旧文件，重跑后它必须消失（证明是整代替换而非就地覆盖）。
  const stale = join(modulesDir, 'chunk-stale-from-previous-generation.js')
  writeFileSync(stale, '// stale')
  expect(existsSync(stale)).toBe(true)

  const { manifest } = await runExtract({ bin: binPath, outdir: out })
  expect(existsSync(stale)).toBe(false)
  expect(readdirSync(modulesDir).length).toBe(manifest.modules.count + 1)
}, 120_000)

// --pretty：额外产出美化副本，且默认**不**产出（默认关是有意的 —— 真机 31.86MB 源码全量反 minify 既慢又让产物翻倍）。
test('extract --pretty：产出 js-modules-pretty/，不带该 flag 时不产出', async () => {
  const { binPath } = cachedSplitFixture()

  const plain = tmp()
  const r1 = await runExtract({ bin: binPath, outdir: plain })
  expect(existsSync(join(plain, 'js-modules-pretty'))).toBe(false)
  expect(r1.manifest.modules.pretty).toBeNull()

  const fancy = tmp()
  const r2 = await runExtract({ bin: binPath, outdir: fancy, pretty: true })
  const prettyDir = join(fancy, 'js-modules-pretty')
  expect(existsSync(prettyDir)).toBe(true)
  expect(r2.manifest.modules.pretty).toBe('js-modules-pretty')
  // 美化副本按模块一一对应（不含 index.json）。
  expect(readdirSync(prettyDir).length).toBe(r2.manifest.modules.count)
  // 本用例测的是**接线**（--pretty 有没有把 beautify 接到每个 module 上），beautify 自身的正确性由 test 里 beautify 的用例负责，故这里用 beautify 作 oracle 是恰当的。
  // 判别力来自「至少有一个文件美化后与原始不同」：若接线退化成复制，这一条立刻转红。
  const index = JSON.parse(readFileSync(join(fancy, 'js-modules', 'index.json'), 'utf8'))
  let differs = 0
  for (const rec of index.modules) {
    const raw = readFileSync(join(fancy, 'js-modules', rec.file), 'utf8')
    const beautified = readFileSync(join(prettyDir, rec.file), 'utf8')
    expect(beautified).toBe(await beautify(raw))
    if (beautified !== raw) differs++
  }
  expect(differs).toBeGreaterThan(0)
}, 120_000)

// 独立验收（2026-08-31）抓到的反例：先 `--pretty` 提取 A、再默认提取 B 到同一 outdir，两次都退出 0，但 js-modules/ 换成了 B 而 js-modules-pretty/ 整份留着 A —— 两个视图指向不同的二进制，manifest 却写 pretty: null。
// 「一次提取只留下这一次的产物」对两个目录同样成立，这条用例把它钉死。
test('extract 重跑：不带 --pretty 时，上一代的 js-modules-pretty/ 必须消失', async () => {
  const { binPath } = cachedSplitFixture()
  const out = tmp()

  const withPretty = await runExtract({ bin: binPath, outdir: out, pretty: true })
  const prettyDir = join(out, 'js-modules-pretty')
  expect(existsSync(prettyDir)).toBe(true)
  expect(readdirSync(prettyDir).length).toBe(withPretty.manifest.modules.count)

  const plain = await runExtract({ bin: binPath, outdir: out })
  expect(plain.manifest.modules.pretty).toBeNull()
  // manifest 说没有美化副本，目录就不能还在——否则读到的是上一代的陈旧内容。
  expect(existsSync(prettyDir)).toBe(false)
}, 120_000)

test('dispatch：占位子命令 resolves；裸参 / help usage；未知命令 → 非零退出码', async () => {
  // dispatch 现为 async（split/extract 走并发/子进程）：所有断言真 await 其 Promise。旧版 `expect(() =>
  // dispatch(...)).not.toThrow()` 空转——async 函数永不同步抛，`.not.toThrow()` 恒真、拦不住任何 rejection。
  //
  // 占位守卫：迭代 cli.mjs 导出的真实占位集 PLACEHOLDER（单一真相源）。当前 9 命令全实现、PLACEHOLDER
  // 为空集 → 此循环体暂不执行；保留它作「未来新增占位命令」的预留守卫——某命令加进 PLACEHOLDER 就自动
  // 纳入本烟测，某命令实现就从中删名、自动移出，不再硬编码命令字面量、不再每 task 手改本文件。
  for (const c of PLACEHOLDER) {
    // 占位命令 → dispatch 打「not yet implemented」并 resolves（不抛、不设 exitCode）。
    await expect(dispatch(['bun', 'cli.mjs', c])).resolves.toBeUndefined()
  }

  // 裸参（无子命令，cmd===undefined）→ 打 usage、resolves、不设 exitCode（default 分支 `cmd &&…` 短路）。
  await expect(dispatch(['bun', 'cli.mjs'])).resolves.toBeUndefined()
  // help → 同走 usage 分支但 `cmd!=='help'` 短路 → 不设 exitCode、resolves（正常返回、不当作错误）。
  await expect(dispatch(['bun', 'cli.mjs', 'help'])).resolves.toBeUndefined()

  // 未知命令 → dispatch 打 usage + `unknown command` 且**设 process.exitCode=1 并 resolves**（不 reject，
  // 实测行为：default 分支 `process.exitCode = 1`）。真兜断言（非空自证）：删掉该 `process.exitCode = 1`
  // 行，下面的 `toBe(1)` 即变红。finally 复位、别污染 runner 退出码。
  try {
    await expect(dispatch(['bun', 'cli.mjs', 'bogus-cmd'])).resolves.toBeUndefined()
    expect(process.exitCode).toBe(1)
  } finally {
    process.exitCode = 0
  }
})

// 改名之后的遗留物：同一 outdir 里若还留着一个 `modules/`（旧版 extract 的产物，或使用者自己的 split 输出），`diff <outdir>` 会解析到它而不是本次的 js-modules/ —— 正确的产物就躺在旁边却不被看见。
// 只告警不自动删（删不可逆，而 split 产物是使用者的合法资产），所以断言的是「说了这句话」且「没把它删掉」。
// 非空自证：删掉 warnAboutOrphanModulesDir 的调用，第一条断言立刻转红。
test('extract：同 outdir 存在孤儿 modules/ 时告警，且不擅自删除', async () => {
  const { binPath } = cachedSplitFixture()
  const out = tmp()
  const legacy = join(out, 'modules')
  mkdirSync(legacy, { recursive: true })
  // 旧版 extract 的产物形状：无 kind、记录没有 handle。正是它会被 diff 误读。
  writeFileSync(join(legacy, 'index.json'), '{"version":"1.0.0","modules":[{"index":0,"name":"/$bunfs/root/cli","file":"cli","sha256":"aaaaaaaaaaaaaaaa"}]}\n')

  const warnings = []
  const origError = console.error
  console.error = (...args) => { warnings.push(args.join(' ')) }
  try {
    await runExtract({ bin: binPath, outdir: out })
  } finally {
    console.error = origError
  }

  const warned = warnings.filter((w) => w.includes('warning') && w.includes('modules'))
  expect(warned.length).toBeGreaterThan(0)
  expect(warned.join('\n')).toContain('unbun diff')
  // 只告警，不删：孤儿目录与其内容原样还在。
  expect(existsSync(join(legacy, 'index.json'))).toBe(true)
  // 本次的产物照常写出，不受影响。
  expect(existsSync(join(out, 'js-modules', 'index.json'))).toBe(true)
}, 120_000)
