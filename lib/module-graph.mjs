// lib/module-graph.mjs — 定位 .bun 内真 trailer + 解码 Bun StandaloneModuleGraph。
//
// 这是 Stage 0 闸门的收口：把 lib/containers/ 给出的 Bun 载荷字节窗口（ELF/PE 的 `.bun`、Mach-O 的 `__BUN,__bun`），解成一组具名 blob（模块/资产）。下游 extract/assets/split/layout 只消费 `parseModuleGraph(bin) → { trailerOffset, entryPointId, blobs }`，不再碰原始字节布局。
//
// 字节级布局权威见 docs/bun-sfx-format.md（Task 0.2 逆向确证、跨 195/201/205 三版核验；原始逆向记录 FINDINGS-phase0.md 属开发过程材料，按 docs/README.md 的分类政策不再入库，下文的 P0-x 与「降级项 #N」是那份记录里的历史编号）。此处只固化两个实证结构常量：sizeof(Offsets)=32、记录 =52 字节。二者未来 Bun 版本可能变，故解码后 **fail-loud 自证**（名含该容器格式的 bunfs 前缀 + contents 头字节按 loader 分类 sniff + 边界不变式），自证失败即显式 throw，绝不静默产坏切片。
//
// P4：全程走 BinaryReader 的按需 pread（reader.slice/u32/toString/lastIndexOf），**从不**把整块二进制读进内存。trailer 恒在 .bun 尾，只 pread 一个宽裕尾窗搜 magic；Offsets 头/记录数组各 pread 一次；名字与 64B 自证头逐 blob 小 pread。总读取量 ~几 MB，而非整块 257MB。
import { readBinary } from './bun-binary.mjs'

// trailer（真 magic）恒在 .bun 段**末尾** ~50KB 内。只 pread 这个宽裕尾窗（2MB）搜 lastIndexOf，
// 避免把整块 .bun（活 claude ~245MB）读进来。极端情形（尾窗内没找到）回落全窗搜——宁可慢也不静默错。
const TRAILER_WINDOW = 2 * 1024 * 1024

const MAGIC = Buffer.from('---- Bun! ----') // 无换行 14 字节（真 trailer 是 "\n---- Bun! ----\n"）

// 实证结构常量（phase-0 findings P0-a）——带自证，勿当作永恒真理。
const OFFSETS_SIZE = 32 // sizeof(Offsets)：trailer 前 32 字节头
const RECORD_SIZE = 52 // 每条模块记录 13×u32。

// Offsets.flags 可选记录链（按位序排列，与 Bun StandaloneModuleGraph::from_bytes 一致；bit 0–4 与 bit 10 无附加记录）。
const FLAG_SOURCE_HASHES = 1 << 5
const FLAG_BUILTIN_BYTECODE = 1 << 6
const FLAG_BYTECODE_STRING_TABLE = 1 << 7
const FLAG_STARTUP_MODULE_COUNT = 1 << 8
const FLAG_MODULE_INFO_STRING_TABLE = 1 << 9
const FLAG_PRELINKED_MODULE_GRAPH = 1 << 11
const FLAG_RUNTIME_OPTIONS = 1 << 12
const FLAG_LINKED_BYTECODE_PAYLOAD = 1 << 13
const FLAG_COMPILED_PROGRAM = 1 << 14

// JSC::AOT::ImageHeader（BUNAOT01）稳定头偏移，与 WebKit AOTImageFormat.h 静态断言一致。
const AOT_MAGIC = 'BUNAOT01'
const AOT_HEADER_MIN = 392
const AOT_TEXT_SECTION_INDEX = 13

// Bun `Loader` enum（byte[record+49]）。分类只用 byte[49]（FINDINGS 降级项 #3）。
const LOADER = {
  0: 'jsx', 1: 'js', 2: 'ts', 3: 'tsx', 4: 'css',
  5: 'file', 6: 'json', 7: 'toml', 8: 'wasm', 9: 'napi', 10: 'napi/node',
}

// contents 头字节 sniff：**按 loader 分类**（latin1，取每个 blob 前 64 字节判存在）。
// 这是**冗余末端 sniff**——真正钉死切片的是下面的**结构不变式**（graph_base+cOff 的 offset 数学、
// 边界无重叠、末 blob 贴记录数组）。head sniff 只在「头类型已知」时有附加意义，故按 loader 分类：
//
//   • js 族（jsx/js/ts/tsx）+ 入口 blob：头**必**含 JS 类 marker。cli.js/*.js 走 `@bun-cjs`     （在首行注释里，非 byte0）；`// @bun` 是 bun `--compile` 通用 bundle banner——claude 的入口是     **预打包 CJS**（含 `@bun-cjs`），而一个直接 `bun build --compile` 的 ESM 入口（如自建 fixture）     头是 `// @bun\n…`（无 `@bun-cjs`）；收录该 banner 使解析对任意 bun SFX 通用（版本/构建无关）。
//     入口本体恒是 JS bundle → 无论其 loader 字节读成什么都强制此检查（多一道守卫）。
//   • napi（napi/napi.node）：头**必**是目标平台的原生动态库 magic（ELF→`\x7fELF`、PE→`MZ`、     Mach-O→`\xcf\xfa\xed\xfe`）。内嵌原生模块是**目标平台**的产物，故按容器格式取值，见 FORMAT_PROFILES。
//   • file/json/css/toml/wasm/其它「任意-内容」loader（如 5=file）：**跳过** head sniff——     file-loader 资产内容任意（mermaid 头是 `"use strict"`、chart.umd.min.js 头是 `/*!` 法律 banner、     下个新内嵌 file 资产可能又是别的甚至非 JS 文件），用 JS/原生头字节 sniff 它天然脆弱、每加一个新     file 资产就误报一次。这类 blob 的正确性仍由**结构不变式**（offset 落在文件内、边界无重叠、     name 是 bunfs 路径）照旧强制兜住——head sniff 对它们既无意义也不该做。
const JS_HEAD_MARKERS = ['// @bun', '@bun-cjs', '"use strict"', '#!']
const JS_LOADERS = new Set(['jsx', 'js', 'ts', 'tsx']) // Bun Loader enum 0/1/2/3
const NAPI_LOADERS = new Set(['napi', 'napi/node']) // Bun Loader enum 9/10 ── 按容器格式取值的格式知识（spec §2.4 / §2.5，实测非推断，唯一例外已标注）────────
//
// 两处特征随**目标平台**分化，不随构建主机、也不是 Bun 版本漂移——在 Linux 主机上交叉编译的 Windows 产物同样是 `B:/~BUN/`，且与真实 claude.exe 2.1.233 一致。故按容器格式索引是可靠映射。
//
// 取**严格**映射而非三格式并集：本项目对格式漂移的既定态度是「显式拒绝而非放宽到模糊扫描」（docs/bun-sfx-format.md）。并集会让 PE 产物里冒出 ELF 前缀时静默通过，白丢一次真实漂移信号。
const FORMAT_PROFILES = {
  elf: { bunfsPrefix: '/$bunfs/', nativeHeads: ['\x7fELF'], nativeLabel: 'ELF' },
  pe: { bunfsPrefix: 'B:/~BUN/', nativeHeads: ['MZ'], nativeLabel: 'PE (MZ)' },
  // Mach-O 的 napi 头是**推断**：手上无 darwin .node，造不出带 napi blob 的 Mach-O SFX。
  // 见 docs/roadmap.md 的 `macho-napi-head-evidence`。容器解析与非 napi blob 均已由真实产物验证。
  macho: { bunfsPrefix: '/$bunfs/', nativeHeads: ['\xcf\xfa\xed\xfe', '\xfe\xed\xfa\xcf'], nativeLabel: 'Mach-O' },
}

// 三格式的 bunfs 前缀全集。**只给「拿不到 container 的纯文本判据」用**（split 的 shim 判据只拿到 app 字符串，没有 reader）。
// 解析路径一律走 profileFor 的严格映射，不许用这个并集：那条严格性是为了让 PE 产物里冒出 ELF 前缀时**显式失败**、不白丢漂移信号。
// 两者不矛盾，因为它们守的东西不同——解析要的是「认准这一种」，指路启发式要的是「别把人丢在原地」，后者误判的方向只是从「指路」退回「泛泛报错」，不会产出坏切片。
export const BUNFS_PREFIXES = Object.freeze([...new Set(Object.values(FORMAT_PROFILES).map((p) => p.bunfsPrefix))])

// reader 没有 container（module-graph 的既有测试手工构造 reader.sections）时回落 elf，保持向后兼容。
function profileFor(reader) {
  const format = reader.container?.format ?? 'elf'
  const profile = FORMAT_PROFILES[format]
  if (!profile) throw new Error(`parseModuleGraph: no format profile for container ${JSON.stringify(format)}`)
  return profile
}

// Bun 载荷窗口：优先取容器层归一化的 roles.bun（Mach-O 是 `__BUN,__bun`，不是顶层 `.bun`），无 container 时回落顶层 `.bun`。
function bunWindow(reader) {
  if (reader.container) return { section: reader.container.roles.bun, name: reader.container.bunName }
  return { section: reader.sections?.['.bun'] ?? null, name: '.bun' }
}

// preRead（可选）：上游若已 readBinary(bin) 过，把 **reader** 透传进来复用，避免重复 openSync + 重复
// pread（活 claude 257MB）。未传则照旧自开 reader（保持既有单参调用不变、向后兼容），并在返回前 close
// 自己开的 fd（解码只在本函数内用 reader，blobs 是纯 offset/length/name 元数据、返回后不再需要 reader）。
export function parseModuleGraph(bin, preRead = null) {
  const reader = preRead ?? readBinary(bin)
  const ownReader = !preRead // 自开的 fd 自己关；透传进来的由调用方持有、不在此关
  try {
    const profile = profileFor(reader)
    const { section: bun, name: bunName } = bunWindow(reader)
    if (!bun) throw new Error(`parseModuleGraph: no ${bunName} section (not a Bun --compile SFX?)`)
    const winEnd = bun.off + bun.size

    // 真 trailer = .bun 窗口内 magic 最后一次出现（排除 .rodata 引擎区的 HMR 常量副本）。trailer 恒在
    // .bun 尾，先只 pread 尾窗（2MB）搜；尾窗内没找到 → 回落全窗（罕见，结构上 trailer 必在尾）。
    const tailFrom = Math.max(bun.off, winEnd - TRAILER_WINDOW)
    const ranges = [[tailFrom, winEnd]]
    if (tailFrom > bun.off) ranges.push([bun.off, tailFrom + MAGIC.length - 1])
    const failures = []
    for (const [rangeStart, rangeEnd] of ranges) {
      let candidateEnd = rangeEnd
      while (candidateEnd > rangeStart) {
        const magicPos = reader.lastIndexOf(MAGIC, rangeStart, candidateEnd)
        if (magicPos < rangeStart) break
        const trailerOffset = magicPos - 1
        try {
          const trailerLiteral = reader.toString('latin1', trailerOffset, trailerOffset + MAGIC.length + 2)
          if (trailerLiteral !== '\n---- Bun! ----\n') throw new Error(`invalid trailer literal at ${trailerOffset}`)
          const { entryPointId, blobs, compiledProgram } = decodeRecords(reader, trailerOffset, bun, profile)
          return { trailerOffset, entryPointId, blobs, compiledProgram }
        } catch (error) {
          failures.push(`@${magicPos}: ${error.message}`)
          candidateEnd = magicPos
        }
      }
    }
    throw new Error(`parseModuleGraph: no structurally valid Bun trailer in ${bunName} window${failures.length ? ` (${failures.join('; ')})` : ''}`)
  } finally {
    if (ownReader) reader.close()
  }
}

// 按 phase-0 实测的记录布局逐条解码，返回 { entryPointId, blobs }。
// blob = { name, offset, length, loader, isEntry }：offset/length 是文件内绝对偏移与长度，
// reader.slice(offset, length) 即该 blob 原始字节。全程走 reader 的按需 pread。
function decodeRecords(reader, trailerOffset, bun, profile) {
  const fileSize = reader.size

  // ── Offsets 头（trailer 前 32 字节，小端）：pread 一次 ─────────────────────────
  //   [-32] byte_count      u64  graph 序列化区总字节数（graph_base..offsets_start）
  //   [-24] modules_ptr.off u32  记录数组相对 graph_base 的偏移
  //   [-20] modules_ptr.len u32  记录数组字节数（= N × 52）
  //   [-16] entry_point_id  u32  入口模块下标（从此读取，勿硬编码 0）
  //   [-12..] 尾部 12 字节语义未确证 → 不读取（FINDINGS 降级项 #1）
  const os = trailerOffset - OFFSETS_SIZE
  if (os < bun.off) throw new Error(`decodeRecords: Offsets header @${os} precedes .bun window @${bun.off}`)
  const oh = reader.slice(os, OFFSETS_SIZE)
  const byteCount = Number(oh.readBigUInt64LE(0))
  const mpOff = oh.readUInt32LE(8)
  const mpLen = oh.readUInt32LE(12)
  const entryPointId = oh.readUInt32LE(16)
  const flags = oh.readUInt32LE(28)

  // graph_base = 所有 StringPointer 的绝对基址（权威推导，别靠 ".bun+8" 巧合）。
  const graphBase = os - byteCount
  if (graphBase < bun.off || graphBase >= os) {
    throw new Error(`decodeRecords: graph_base ${graphBase} outside .bun window [${bun.off}, ${os})`)
  }

  // 记录数 N = mpLen / 52（随版本变：205=6, 201/195=5；必须从 mpLen 算，绝不写死）。
  if (mpLen <= 0 || mpLen % RECORD_SIZE !== 0) {
    throw new Error(`decodeRecords: modules_ptr.length ${mpLen} not a positive multiple of record size ${RECORD_SIZE}`)
  }
  const n = mpLen / RECORD_SIZE
  const recordsArrayStart = graphBase + mpOff // 记录数组绝对起点
  // mpOff 是 readUInt32LE（无符号恒 ≥0），故 recordsArrayStart ≥ graphBase 恒成立——不做
  // `recordsArrayStart < graphBase` 的死检查（learn-by-analogy：与 nameOff<0 同类死守卫）；
  // 真正有风险的是上界越界。
  const recordsArrayEnd = recordsArrayStart + mpLen
  if (!Number.isSafeInteger(recordsArrayEnd) || recordsArrayEnd > os) {
    throw new Error(`decodeRecords: records array [${recordsArrayStart}, ${recordsArrayEnd}) outside graph region [${graphBase}, ${os}) before Offsets header`)
  }

  // entry_point_id 边界前置：n 已知即可校验，fail-fast at source（越界值别先进记录循环再暴露）。
  if (entryPointId >= n) {
    throw new Error(`decodeRecords: entry_point_id ${entryPointId} out of range (N=${n})`)
  }

  // 记录数组：pread 一次（~N×52 字节），逐条从本地 buffer 读字段（省 syscall、语义不变）。
  const rec = reader.slice(recordsArrayStart, mpLen)
  const blobs = []
  for (let i = 0; i < n; i++) {
    const r = i * RECORD_SIZE
    // 记录字段（相对 graph_base）：[0]name.off [4]name.len [8]contents.off [12]contents.len
    const nameOff = rec.readUInt32LE(r)
    const nameLen = rec.readUInt32LE(r + 4)
    const cOff = rec.readUInt32LE(r + 8)
    const cLen = rec.readUInt32LE(r + 12)
    const loaderByte = rec[r + 49] // byte[49] = Loader enum

    const nameAbs = graphBase + nameOff
    const offset = graphBase + cOff // blob 字节的文件内绝对偏移
    const nameEnd = nameAbs + nameLen
    const contentEnd = offset + cLen
    if (!Number.isSafeInteger(nameEnd) || nameAbs < graphBase || nameEnd > recordsArrayStart) {
      throw new Error(`decodeRecords: record #${i} name [${nameAbs}, ${nameEnd}) outside graph region [${graphBase}, ${recordsArrayStart}) before records`)
    }
    if (!Number.isSafeInteger(contentEnd) || offset < graphBase || contentEnd > recordsArrayStart) {
      throw new Error(`decodeRecords: record #${i} contents [${offset}, ${contentEnd}) outside graph region [${graphBase}, ${recordsArrayStart}) before records`)
    }
    const name = reader.toString('latin1', nameAbs, nameAbs + nameLen) // 小 pread
    blobs.push({
      name,
      offset,
      length: cLen,
      loader: LOADER[loaderByte] ?? loaderByte,
      isEntry: i === entryPointId,
    })
  }

  const compiledProgram = decodeCompiledProgram(reader, graphBase, byteCount, recordsArrayStart, n, mpOff, mpLen, flags)

  // ── fail-loud 自证：结构常量若被未来 Bun 改动，坏切片会在此暴露、显式报错 ────────
  // (1) 每条：name 可打印且含 "$bunfs"；contents 头 64 字节按 loader 分类 sniff（js/入口→JS marker、
  //     napi→ELF、file 等任意-内容 loader→跳过 head sniff，靠下面的结构不变式兜）。逐 blob 小 pread。
  for (const b of blobs) {
    if (!/^[\x20-\x7e]+$/.test(b.name) || !b.name.includes(profile.bunfsPrefix)) {
      throw new Error(`decodeRecords self-check: blob name is not a printable ${profile.bunfsPrefix} path: ${JSON.stringify(b.name.slice(0, 80))}`)
    }
    if (JS_LOADERS.has(b.loader) || b.isEntry) {
      // AOT（HAS_COMPILED_PROGRAM）产物把 JS 编译进 BUNAOT01 镜像，模块表里对应的 JS 入口记录 contents 长度为 0；非 AOT 或非空 JS 仍强制校验 JS marker。
      if (compiledProgram && b.length === 0) continue
      // 入口/JS bundle 确实该有这些头——这个检查有意义、保留（入口无论 loader 字节如何都强制）。
      const head = reader.toString('latin1', b.offset, b.offset + Math.min(b.length, 64))
      if (!JS_HEAD_MARKERS.some((m) => head.includes(m))) {
        throw new Error(`decodeRecords self-check: js/entry blob "${b.name}" head has no JS marker (${JSON.stringify(head.slice(0, 48))})`)
      }
    } else if (NAPI_LOADERS.has(b.loader)) {
      const head = reader.toString('latin1', b.offset, b.offset + Math.min(b.length, 64))
      if (!profile.nativeHeads.some((m) => head.startsWith(m))) {
        throw new Error(`decodeRecords self-check: napi blob "${b.name}" head is not ${profile.nativeLabel} (${JSON.stringify(head.slice(0, 48))})`)
      }
    }
    // else：file/json/css/toml/wasm/未知 loader —— 内容任意，**不做** head sniff（见上方注释）。
    // 其正确性由下面的结构不变式（边界无重叠 + 末 blob 贴记录数组 + offset 越界守卫）照旧强制。
  }
  // (2) 边界不变式：按 offset 排序后相邻 blob 无重叠；全部 blob 位于记录数组之前
  //     （末 blob 结束贴到记录数组起点，205 实测差 1）。二者一起把 length 钉死。
  const sorted = [...blobs].sort((a, b) => a.offset - b.offset)
  for (let i = 1; i < sorted.length; i++) {
    const prevEnd = sorted[i - 1].offset + sorted[i - 1].length
    if (sorted[i].offset < prevEnd) {
      throw new Error(`decodeRecords self-check: blobs overlap — "${sorted[i - 1].name}" ends @${prevEnd} > next "${sorted[i].name}" @${sorted[i].offset}`)
    }
  }
  if (compiledProgram) {
    const imgStart = compiledProgram.offset
    const imgEnd = imgStart + compiledProgram.length
    for (const b of sorted) {
      if (b.length === 0) continue
      const bEnd = b.offset + b.length
      if (b.offset < imgEnd && bEnd > imgStart) {
        throw new Error(`decodeRecords self-check: blob "${b.name}" [${b.offset}, ${bEnd}) overlaps compiled program [${imgStart}, ${imgEnd})`)
      }
    }
  }
  const lastEnd = sorted[sorted.length - 1].offset + sorted[sorted.length - 1].length
  if (lastEnd > recordsArrayStart) {
    throw new Error(`decodeRecords self-check: last blob ends @${lastEnd} past records array start @${recordsArrayStart}`)
  }

  return { entryPointId, blobs, compiledProgram }
}

// 解析 HAS_COMPILED_PROGRAM（bit 14）可选记录并自证 BUNAOT01 镜像头；非 AOT 产物返回 null。
function decodeCompiledProgram(reader, graphBase, byteCount, recordsArrayStart, count, mpOff, mpLen, flags) {
  if (!(flags & FLAG_COMPILED_PROGRAM)) return null
  const optStart = mpOff + mpLen
  const optLen = byteCount - optStart
  if (optLen < 16) throw new Error(`decodeCompiledProgram: optional records region too short (${optLen} bytes)`)
  const opt = reader.slice(graphBase + optStart, optLen)
  let at = 0
  const need = (size) => {
    if (at + size > optLen) throw new Error(`decodeCompiledProgram: optional record truncated at +${at} (need ${size}, have ${optLen - at})`)
  }
  if (flags & FLAG_SOURCE_HASHES) { need(count * 4); at += count * 4 }
  if (flags & FLAG_BUILTIN_BYTECODE) {
    need(4)
    const builtins = opt.readUInt32LE(at)
    at += 4
    need(builtins * 12)
    at += builtins * 12
  }
  if (flags & FLAG_BYTECODE_STRING_TABLE) { need(8); at += 8 }
  if (flags & FLAG_STARTUP_MODULE_COUNT) { need(4); at += 4 }
  if (flags & FLAG_MODULE_INFO_STRING_TABLE) { need(8); at += 8 }
  if (flags & FLAG_PRELINKED_MODULE_GRAPH) {
    need(12)
    const files = opt.readUInt32LE(at + 8)
    at += 12
    if (files > count) throw new Error(`decodeCompiledProgram: prelinked file count ${files} > module count ${count}`)
    need(files * 4)
    at += files * 4
  }
  if (flags & FLAG_RUNTIME_OPTIONS) { need(8); at += 8 }
  if (flags & FLAG_LINKED_BYTECODE_PAYLOAD) { need(32); at += 32 }

  need(16)
  const imageOff = opt.readUInt32LE(at)
  const imageLen = opt.readUInt32LE(at + 4)
  const entryPointCount = opt.readUInt32LE(at + 8)
  const cpFlags = opt.readUInt32LE(at + 12)
  at += 16

  const imageAbs = graphBase + imageOff
  const imageEnd = imageAbs + imageLen
  if (imageLen < AOT_HEADER_MIN || !Number.isSafeInteger(imageEnd) || imageAbs < graphBase || imageEnd > recordsArrayStart) {
    throw new Error(`decodeCompiledProgram: image [${imageAbs}, ${imageEnd}) outside graph region [${graphBase}, ${recordsArrayStart})`)
  }
  const hdr = reader.slice(imageAbs, AOT_HEADER_MIN)
  const magic = hdr.subarray(0, 8).toString('latin1')
  if (magic !== AOT_MAGIC) {
    throw new Error(`decodeCompiledProgram: expected ${AOT_MAGIC} magic at @${imageAbs}, got ${JSON.stringify(magic)}`)
  }
  const headerSize = Number(hdr.readBigUInt64LE(32))
  const codeOffset = Number(hdr.readBigUInt64LE(40))
  const codeSize = Number(hdr.readBigUInt64LE(48))
  const formatVersion = hdr.readUInt32LE(72)
  const textOff = hdr.readUInt32LE(112 + AOT_TEXT_SECTION_INDEX * 8)
  const textLen = hdr.readUInt32LE(112 + AOT_TEXT_SECTION_INDEX * 8 + 4)
  if (headerSize !== imageLen) {
    throw new Error(`decodeCompiledProgram: BUNAOT01 header size ${headerSize} != record length ${imageLen}`)
  }
  if (codeOffset <= 0 || codeOffset > imageLen || codeOffset + codeSize > imageLen) {
    throw new Error(`decodeCompiledProgram: BUNAOT01 code range [${codeOffset}, ${codeOffset + codeSize}) exceeds image length ${imageLen}`)
  }
  if (textOff + textLen > imageLen) {
    throw new Error(`decodeCompiledProgram: BUNAOT01 Text section [${textOff}, ${textOff + textLen}) exceeds image length ${imageLen}`)
  }

  need(entryPointCount * 16)
  const entryPoints = []
  for (let i = 0; i < entryPointCount; i++) {
    const fileIndex = opt.readUInt32LE(at)
    const moduleId = opt.readUInt32LE(at + 4)
    const spOff = opt.readUInt32LE(at + 8)
    const spLen = opt.readUInt32LE(at + 12)
    at += 16
    const spAbs = graphBase + spOff
    if (!Number.isSafeInteger(spAbs + spLen) || spAbs < graphBase || spAbs + spLen > recordsArrayStart) {
      throw new Error(`decodeCompiledProgram: entry point #${i} source path outside graph region`)
    }
    entryPoints.push({
      fileIndex,
      moduleId,
      sourcePath: reader.toString('latin1', spAbs, spAbs + spLen),
    })
  }

  return {
    offset: imageAbs,
    length: imageLen,
    formatVersion,
    codeOffset,
    codeSize,
    flags: cpFlags,
    textSection: { offset: imageAbs + textOff, length: textLen },
    entryPoints,
  }
}
