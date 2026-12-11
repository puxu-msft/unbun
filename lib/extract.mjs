// lib/extract.mjs — 从 Bun --compile SFX 里权威切出 JS 源码（入口 bundle + 代码分割 chunk）+ best-effort version。
//
// 只消费 module-graph 的具名 blob（精确 offset/length），**绝不启发式扫描**：入口由 Offsets.entry_point_id 权威指认（phase-0 findings P0-b），blob.isEntry 已透出； contents 按记录的权威 length 界定，`buf.toString('utf8', off, off+len)` 无损切出，不对启发式 run 做 latin1 猜边界（B1 教训）。
//
// **两种入口形态**（2026-08-30 实测，决定了本模块为什么不能只切入口）：
//   - **单体形态**（claude ≤2.1.217 等旧版、以及任何不开 `--splitting` 的 `bun build --compile`）：入口 blob 自身就是整个应用（真机 2.1.214 约 18MB 的 `@bun-cjs` IIFE），切它即得全部源码。
//   - **代码分割形态**（claude 2.1.247 起，含 2.1.250/2.1.251）：入口 blob 塌成一个约 19KB 的 **ESM shim**，只做静态 `import` 加动态 `import("/$bunfs/root/chunk-<hash>.js")`；真正的应用源码摊在上千个独立 chunk blob 里（2.1.251 实测 1795 个 js blob 合计 31.86MB）。此时「切入口」只拿到全量源码的约 0.06%——命令会成功退出、产物看着正常，使用者却拿到了一个空壳。
//
// 故 `extractApp` 只保留「取入口 blob」这一窄语义（下游 rebuild/version 仍需要它），而**取全部 JS 源码**由 `extractJsModules` 承担；`unbun extract` 走后者。
//
// version 靠 Claude 专属唯一锚（P0-d）：内联元数据对象 `PACKAGE_URL:"@anthropic-ai/claude-code",README_URL:"…",VERSION:"x.y.z"`。
// 裸 `VERSION:` 有噪声（依赖版本号），必须用完整 PACKAGE_URL 前缀锚定。无锚 → null（best-effort，不阻塞）。
// 代码分割形态下该锚仍在**入口 shim** 里（`--version` 分支内联了整个元数据对象，2.1.251 实测命中），故 version 解析对两种形态同码路、无需改动。
import { readBinary } from './bun-binary.mjs'
import { parseModuleGraph } from './module-graph.mjs'

// Bun Loader enum 里承载 JS 源码的那几类（module-graph 已把字节解成字符串名）。
// 判定**只看 loader**，不看文件名后缀：`mermaid.min.js` / `hljsBundle.generated.min.js` 名字是 .js 但 loader 是 `file`（file-loader 资产，内容任意、不属于应用源码），归 assets 而非 modules。
const JS_LOADERS = new Set(['jsx', 'js', 'ts', 'tsx'])

// isJsModuleBlob(b) — 该 blob 是否算「应用 JS 源码模块」。
// 入口无条件算（入口本体恒是 JS bundle，无论其 loader 字节读成什么，与 module-graph 自证里的同一条判断保持一致）。
export function isJsModuleBlob(b) {
  return Boolean(b.isEntry) || JS_LOADERS.has(b.loader)
}

function aotNoSourceError(op, bin, compiledProgram) {
  return new Error(
    `${op}: ${bin} is a Bun AOT compiled binary (BUNAOT01, format v${compiledProgram.formatVersion}) with no embedded JavaScript source; use \`unbun layout\` or \`unbun assets\` to inspect its structure and assets`,
  )
}

export function extractApp(bin) {
  const reader = readBinary(bin) // 开一个 fd，pread 建 sections；下方按需切字节，用完 close（fd 不泄漏）
  try {
    const { blobs, compiledProgram } = parseModuleGraph(bin, reader) // 复用 reader，不重开 fd（E1 read-once）
    const b = selectEntryBlob(reader, blobs)
    if (compiledProgram && b.length === 0) throw aotNoSourceError('extractApp', bin, compiledProgram)
    const app = reader.slice(b.offset, b.length).toString('utf8') // 只 pread 入口 blob（~18MB），非整块 257MB
    return { app, version: parseVersion(app), blob: { offset: b.offset, length: b.length } }
  } finally {
    reader.close() // 成败都关 fd（try/finally）
  }
}

// 入口 blob 选择：优先 module-graph 的权威 isEntry 指认（entry_point_id 索引）；
// 回落（非 claude 布局 / 无 entry_point_id）到「含 @bun-cjs 头且最大的 blob」（P0-b 三级判据）。
function selectEntryBlob(reader, blobs) {
  const entry = blobs.find((b) => b.isEntry)
  if (entry) return entry
  const cand = blobs
    .map((b) => ({ b, head: reader.toString('utf8', b.offset, b.offset + Math.min(b.length, 64)) })) // 小 pread 头
    .filter((x) => x.head.includes('@bun-cjs'))
  if (!cand.length) throw new Error('extractApp: no @bun-cjs app blob in module graph')
  return cand.sort((x, y) => y.b.length - x.b.length)[0].b
}

// versionFromBlobs(reader, blobs, compiledProgram) — 从**已解析的 module-graph** 里拿 claude version，供 assets / layout 复用：它们跑到此处时已 readBinary + parseModuleGraph，复用同一 reader、不重开 fd。
// 非 AOT 选入口 blob（selectEntryBlob）→ parseVersion；AOT（入口长度 0、源码已编译为 BUNAOT01）只读 Text 字符串段按 User-Agent 锚解析。
export function versionFromBlobs(reader, blobs, compiledProgram = null) {
  const b = selectEntryBlob(reader, blobs)
  if (b.length > 0) {
    const app = reader.slice(b.offset, b.length).toString('utf8') // 只 pread 入口 blob，非整块
    const fromApp = parseVersion(app)
    if (fromApp) return fromApp
  }
  if (compiledProgram?.textSection?.length > 0) {
    const text = reader.slice(compiledProgram.textSection.offset, compiledProgram.textSection.length).toString('latin1')
    return parseAotVersion(text)
  }
  return null
}

function validateClaudeSemver(version, caller) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || version.includes('..')) {
    throw new Error(`${caller}: invalid Claude semver ${JSON.stringify(version)}`)
  }
  return version
}

// phase-0 findings P0-d 真锚：完整 PACKAGE_URL 元数据对象里的 VERSION。minifier 内联多份、
// 值一致，取首个即可。命中即取，否则 null（通用 SFX / 未来布局变动 → best-effort，不阻塞）。
// export：assets/layout（经 versionFromBlobs）与测试复用同一正则，绝不重复实现 P0-d 锚（单一真相源）。
export function parseVersion(app) {
  const m = app.match(/PACKAGE_URL:"@anthropic-ai\/claude-code",README_URL:"[^"]*",VERSION:"([^"]+)"/)
  if (!m) return null
  return validateClaudeSemver(m[1], 'parseVersion')
}

// BUNAOT01（Claude 2.1.339+）不再内嵌 JS 源码，版本号位于 AOT 镜像 Text 字符串段的 Claude-User UA 常量中。
export function parseAotVersion(text) {
  const m = text.match(/Claude-User \(claude-code\/([^;)\s]+);/)
  if (!m) return null
  return validateClaudeSemver(m[1], 'parseAotVersion')
}

// extractJsModules(bin, onModule) — 取出**全部** JS 源码 blob（入口 + 所有代码分割 chunk），这是 `unbun extract` 的地基。
//
// 为什么是回调式而不是返回一个带 source 的数组：真机 2.1.251 的 JS 源码合计 31.86MB，一次性把 1795 份源码全留在内存里会让峰值毫无必要地翻倍（Buffer 加 string 两份）。
// 回调逐个交付、调用方写完即弃，峰值压到**单个最大 chunk**（2.1.251 实测 3.99MB）。返回值只带元数据，不带源码。
//
// 顺序 = module-graph 记录顺序（不重排）：同一二进制反复提取产出同一份 index，可 diff、可复现。
// 逐个 blob 只 pread 它自己的字节（reader.slice），**绝不**整读二进制。
//
// onModule({ index, name, offset, length, loader, isEntry, source }) — 可选；不传则只做一次普查（count/totalBytes/version）。
// 返回 { version, count, totalBytes, entry, modules }，其中 modules 是不含 source 的元数据数组。
export function extractJsModules(bin, onModule) {
  const reader = readBinary(bin)
  try {
    const { blobs, compiledProgram } = parseModuleGraph(bin, reader)
    const picked = blobs.filter(isJsModuleBlob)
    if (!picked.length) throw new Error('extractJsModules: module graph has no JS blob')
    if (compiledProgram && picked.every((b) => b.length === 0)) {
      throw aotNoSourceError('extractJsModules', bin, compiledProgram)
    }
    // 入口判据与 extractApp 同源（selectEntryBlob）：两条命令对同一二进制必须认同**同一个**入口，否则 manifest 的 entry 与 app.js 会分裂。
    const entryBlob = selectEntryBlob(reader, blobs)

    let version = null
    let totalBytes = 0
    const modules = []
    for (let index = 0; index < picked.length; index++) {
      const b = picked[index]
      // 入口用**引用相等**：picked 是 blobs.filter 的结果，元素与 entryBlob 本就是同一批对象。
      // 用 offset+length 值相等更弱 —— 若 graph 里出现两条指向同一段字节的记录（内容去重、别名路径），两条都会被标成入口。
      const isEntry = b === entryBlob
      // 只在真的需要源码时才 slice + toString。不带 onModule 的普查趟（runExtract 用它拿 version 与默认 outdir 名）只需要入口那一份：整趟读全部 1795 个 blob、33MB，再立刻丢掉，纯属白费。
      // totalBytes 由权威 length 累加，与是否读取源码无关。
      const source = onModule || isEntry ? reader.slice(b.offset, b.length).toString('utf8') : null
      // version 锚在入口里（P0-d）。此处顺手解析，省掉「为了拿版本号再读一遍入口」的第二次 pread。
      if (isEntry) version = parseVersion(source)
      totalBytes += b.length
      const record = { index, name: b.name, offset: b.offset, length: b.length, loader: b.loader, isEntry }
      modules.push(record)
      if (onModule) onModule({ ...record, source })
    }

    // 入口恒由 entry_point_id 权威指认（decodeRecords 必设一个 isEntry），故 picked 里必然有它命中。
    // 若真没命中，说明 selectEntryBlob 走了非 JS blob 的回落路径 —— 那是结构异常，fail-loud 而不是静默产出一份没有入口的 modules。
    if (!modules.some((m) => m.isEntry)) {
      throw new Error(`extractJsModules: entry blob @${entryBlob.offset} is not among the JS module blobs`)
    }

    return {
      version,
      count: modules.length,
      totalBytes,
      entry: { name: entryBlob.name, offset: entryBlob.offset, length: entryBlob.length },
      modules,
    }
  } finally {
    reader.close() // 成败都关 fd（try/finally）
  }
}
