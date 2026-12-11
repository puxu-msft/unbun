// lib/layout.mjs — 二进制体积 / 布局分解：把 Bun --compile SFX（活 claude ~245MB）拆成可解释的份额。
//
// 边界全来自 **module-graph 精确 blob 偏移/长度 + 容器 section 元数据**——engine 与载荷窗口都取容器层归一化的角色（ELF `.text+.rodata`、PE `.text+.rdata`、Mach-O `__TEXT` 三节；载荷在 ELF/PE 是 `.bun`、Mach-O 是 `__BUN,__bun`），载荷内的已知内容按 blob（app cli.js / 各 .node / 辅助 js / mermaid）逐块归类，载荷剩余（blob 覆盖不到的）≈ JSC 字节码 + 图元数据。**绝不对启发式可打印 run 做 latin1 扫描**（Global Constraints / FINDINGS B1 教训：可打印 run 会把字节码里的 ASCII 误算进「源码」，边界不权威）—— 与 archive/analyze-binary-layout.mjs 的启发式扫描相比，本模块用 module-graph 精确边界，量级复现但更准。
//
// 全程静态纯读，绝不执行目标 binary。下游 cli `layout` 子命令消费 computeLayout 打表 + 写 layout.json。
import { readBinary } from './bun-binary.mjs'
import { parseModuleGraph } from './module-graph.mjs'
import { isJsModuleBlob, versionFromBlobs } from './extract.mjs'

// blob 归类：入口 app cli.js → 'app'；非入口的 JS 源码 blob（代码分割 chunk）→ 'js'；.node napi 原生模块 → 'native'；其余（mermaid 等 file-loader 资产、md/txt 数据）→ 'asset'。
//
// **'js' 这一类是 2026-08-30 拆出来的**：claude 2.1.247 起改用代码分割，应用源码从入口 blob 搬进了上千个 chunk blob（2.1.251 实测 1795 个、31.86MB）。
// 拆之前这些 chunk 全被算进 `bunAssets`，于是 layout report 会说「bun app js 0.02MB / bun assets 37.72MB」—— 数字都对，读者却会得出「这个二进制里几乎没有 JS 代码」的错误结论。
// 源码份额必须自己成一行，才看得出代码到底在哪。
function classifyBlob(b) {
  if (b.isEntry) return 'app'
  if (isJsModuleBlob(b)) return 'js'
  if (typeof b.loader === 'string' && b.loader.startsWith('napi')) return 'native'
  return 'asset'
}

// computeLayout(bin) → { fileSize, engine, sections, blobs, breakdown }
//   engine   : 容器层归一化的 engine 角色各节之和（ELF `.text+.rodata`、PE `.text+.rdata`、Mach-O `__TEXT` 三节；字节）
//   sections : readBinary 的全 section 元数据（richest-context：完整传下去，不预裁剪）
//   blobs    : module-graph 的 blob 数组，每个附 category（app/js/native/asset）
//   breakdown: 六分类 { engine, bunAppJs, bunJsChunks, bunAssets, bunBytecodeAndMeta, otherSections }
//              各项 { bytes, pct }（pct = bytes/fileSize×100，两位小数）。六项之和 === fileSize（精确，              otherSections 与 bunBytecodeAndMeta 都是余项、把账做平；exp 的启发式版只能 ≈）。
export function computeLayout(bin) {
  const reader = readBinary(bin) // 开 fd + pread 建 sections；下方复用给 parseModuleGraph，用完 close
  try {
    const { sections, container } = reader
    const fileSize = reader.size

    // engine 与 bun 走容器层归一化的角色，不写死 ELF 名字：PE 的只读数据段叫 .rdata， Mach-O 的载荷在 __BUN,__bun 而非顶层 .bun（spec §3.3）。
    const engineSections = container.roles.engine
    const engine = engineSections.reduce((a, s) => a + s.size, 0)

    const bunSection = container.roles.bun
    if (!bunSection) throw new Error(`computeLayout: no ${container.bunName} section (not a Bun --compile SFX?)`)

    const { blobs: rawBlobs, entryPointId, compiledProgram } = parseModuleGraph(bin, reader) // 复用 reader，不重开 fd（E1）
    const blobs = rawBlobs.map((b) => ({ ...b, category: classifyBlob(b) }))
    // version：从入口 blob 或 BUNAOT01 Text 段解出（复用同一 reader），供 cli `layout` 命令用 outdirName 统一命名 `claude-code-<version>`（E3 = A4），并顺带写进 layout.json（richest-context）。无锚 → null。
    const version = versionFromBlobs(reader, rawBlobs, compiledProgram)

    // 精确边界分账：app = 入口 blob；jsChunks = 非入口 JS 源码 blob 之和；assets = 其余非入口 blob（native + file 等）之和；bytecodeAndMeta = .bun 内 blob 覆盖不到的余量（非 AOT ≈ JSC 预编译字节码 + 图元数据；AOT ≈ BUNAOT01 镜像 + 图元数据）。
    const blobSum = blobs.reduce((a, b) => a + b.length, 0)
    const appBlob = blobs.find((b) => b.isEntry)
    const bunAppJs = appBlob ? appBlob.length : 0
    const bunJsChunks = blobs.reduce((a, b) => a + (b.category === 'js' ? b.length : 0), 0)
    const bunAssets = blobSum - bunAppJs - bunJsChunks
    const bunBytecodeAndMeta = bunSection.size - blobSum
    // otherSections = 文件里既非 engine 也非 Bun 载荷的字节（容器头 / 符号表 / .data 等余量； PE 尾部的 Authenticode 与 Mach-O 的 __LINKEDIT+签名也落在这里）。余项语义保证六分类之和恒等于 fileSize，三格式通用。
    const otherSections = fileSize - engine - bunSection.size

    const pct = (n) => +((n / fileSize) * 100).toFixed(2)
    const item = (bytes) => ({ bytes, pct: pct(bytes) })
    const breakdown = {
      engine: item(engine),
      bunAppJs: item(bunAppJs),
      bunJsChunks: item(bunJsChunks),
      bunAssets: item(bunAssets),
      bunBytecodeAndMeta: item(bunBytecodeAndMeta),
      otherSections: item(otherSections),
    }

    return {
      fileSize,
      engine,
      version,
      entryPointId,
      format: container.format,
      engineNames: engineSections.map((s) => s.name),
      bunName: container.bunName,
      compiledProgram: compiledProgram
        ? {
            offset: compiledProgram.offset,
            length: compiledProgram.length,
            formatVersion: compiledProgram.formatVersion,
            codeOffset: compiledProgram.codeOffset,
            codeSize: compiledProgram.codeSize,
            metadataBytes: compiledProgram.length - compiledProgram.codeSize,
            textBytes: compiledProgram.textSection.length,
            entryPoints: compiledProgram.entryPoints.length,
          }
        : null,
      sections,
      blobs,
      breakdown,
    }
  } finally {
    reader.close() // 成败都关 fd（try/finally）
  }
}

// 人类可读一行：右对齐字节（MB）+ 占比。
const MB = 1024 * 1024
function fmtMB(n) {
  return (n / MB).toFixed(2).padStart(9) + ' MB'
}

// 容器格式的展示名（只用于人类可读输出，不参与任何判定）。
const FORMAT_LABEL = { elf: 'ELF', pe: 'PE', macho: 'Mach-O' }

// formatLayout(layout) → 多行字符串（供 cli 打 stderr）。不含颜色 / 制表符对齐依赖，纯空格右对齐。
// engine 与「其它」两行的标签按容器格式渲染：写死 `.text+.rodata` / `ELF/symtab` 会在 PE 与 Mach-O 上直接说谎（PE 的只读数据段是 .rdata，尾部余量里是 Authenticode 而非 symtab）。
export function formatLayout(layout) {
  const { fileSize, breakdown, blobs } = layout
  const engineLabel = `engine (${(layout.engineNames ?? []).join('+') || 'none'})`
  const otherLabel = `other sections (${FORMAT_LABEL[layout.format] ?? layout.format} metadata)`
  const bunLabel = layout.bunName ?? '.bun'
  const rows = [
    [engineLabel, breakdown.engine],
    ['bun app js (entry blob)', breakdown.bunAppJs],
    ['bun js chunks (code-split)', breakdown.bunJsChunks],
    // js chunk 已单独成行，assets 只剩 napi 原生模块与 file-loader 资产（mermaid/md/txt），标签里不能再写 js。
    ['bun assets (native/data)', breakdown.bunAssets],
    [layout.compiledProgram ? 'bun aot image (BUNAOT01) + meta' : 'bun bytecode + meta', breakdown.bunBytecodeAndMeta],
    [otherLabel, breakdown.otherSections],
  ]
  const width = Math.max(30, ...rows.map(([label]) => label.length))
  const lines = [`file size            : ${fmtMB(fileSize)}`]
  for (const [label, it] of rows) {
    lines.push(`${label.padEnd(width)}: ${fmtMB(it.bytes)}  ${it.pct.toFixed(2).padStart(6)}%`)
  }
  if (layout.compiledProgram) {
    const cp = layout.compiledProgram
    lines.push('')
    lines.push(`compiled program (BUNAOT01 format v${cp.formatVersion}, ${cp.entryPoints} entry points):`)
    lines.push(`  image total          : ${fmtMB(cp.length)}  (meta/tables ${fmtMB(cp.metadataBytes).trim()}, Text ${fmtMB(cp.textBytes).trim()}, native code ${fmtMB(cp.codeSize).trim()})`)
  }
  // named blob 明细（module-graph 精确边界）
  lines.push('')
  lines.push(`${bunLabel} named blobs (module-graph exact boundaries):`)
  for (const b of blobs) {
    lines.push(`  ${(b.category + '').padEnd(7)} ${(b.loader + '').padEnd(10)} ${fmtMB(b.length)}  ${b.name}`)
  }
  return lines.join('\n')
}
