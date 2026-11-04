import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ORIGINAL_OUTPUT = 'unbun-bytecode-oracle value=42'
const EDITED_OUTPUT = 'unbun-bytecode-oracle value=48'
const EXPECTED_RUNTIME_GATE = 'not-proven'
const BYTECODE_MARKER = Buffer.from('@bytecode')
const SOURCE_MARKER = Buffer.from('@source__')
const CLEAN_EXPRESSION = Buffer.from('6 * 7')
const EDITED_EXPRESSION = Buffer.from('6 * 8')
const created = []

afterEach(() => {
  for (const target of created.splice(0)) rmSync(target, { recursive: true, force: true })
})

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function run(binaryPath) {
  return execFileSync(binaryPath, { encoding: 'utf8' }).trim()
}

function replaceAll(bytes, from, to) {
  if (from.length !== to.length) throw new Error('runtime oracle replacements must be equal length')
  let count = 0
  for (let offset = 0; (offset = bytes.indexOf(from, offset)) !== -1; offset += from.length) {
    to.copy(bytes, offset)
    count += 1
  }
  return count
}

// 模块图里第一条记录的 bytecode length 字段（记录 +28）。fixture 只有一个模块，所以它就是唯一一条。
// 布局与 lib/patch/targets/claude/source-exec.mjs 的 locateGraph 同源（Bun StandaloneModuleGraph），这里独立重写一份最小读法，避免拿被测代码当 oracle。
const TRAILER = Buffer.from('\n---- Bun! ----\n')
const FLAG_SOURCE_HASHES = 1 << 5

function moduleGraph(bytes) {
  const trailer = bytes.lastIndexOf(TRAILER)
  if (trailer < 32) throw new Error('fixture has no Bun module graph trailer')
  const header = trailer - 32
  const graphBase = header - Number(bytes.readBigUInt64LE(header))
  const records = graphBase + bytes.readUInt32LE(header + 8)
  return { flags: bytes.readUInt32LE(header + 28), firstBytecodeLength: records + 28 }
}

function editCopy(binaryPath, { sourceMode = false, zeroBytecode = false }) {
  const bytes = readFileSync(binaryPath)
  const expressionCount = replaceAll(bytes, CLEAN_EXPRESSION, EDITED_EXPRESSION)
  const markerCount = sourceMode ? replaceAll(bytes, BYTECODE_MARKER, SOURCE_MARKER) : 0
  const graph = moduleGraph(bytes)
  const bytecodeLengthBefore = bytes.readUInt32LE(graph.firstBytecodeLength)
  if (zeroBytecode) bytes.writeUInt32LE(0, graph.firstBytecodeLength)
  writeFileSync(binaryPath, bytes)
  return {
    expressionCount,
    markerCount,
    bytecodeLengthBefore,
    remainingBytecodeMarkers: bytes.toString('latin1').match(/@bytecode/g)?.length ?? 0,
  }
}

function buildRuntimeOracle() {
  const root = mkdtempSync(path.join(tmpdir(), 'unbun-exact-replay-elf-'))
  created.push(root)
  const sourcePath = path.join(root, 'entry.js')
  const originalPath = path.join(root, 'original')
  const bytecodeCopyPath = path.join(root, 'edited-bytecode')
  const sourceCopyPath = path.join(root, 'edited-source')
  const recordCopyPath = path.join(root, 'edited-record')
  writeFileSync(sourcePath, [
    'const value = 6 * 7',
    "console.log('unbun-bytecode-oracle value=' + value)",
    '',
  ].join('\n'))
  execFileSync('bun', ['build', '--compile', '--bytecode', '--outfile', originalPath, sourcePath], {
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  for (const copyPath of [bytecodeCopyPath, sourceCopyPath, recordCopyPath]) {
    copyFileSync(originalPath, copyPath)
    chmodSync(copyPath, 0o755)
  }
  const originalBefore = sha256(readFileSync(originalPath))
  const bytecodeFacts = editCopy(bytecodeCopyPath, {})
  const sourceFacts = editCopy(sourceCopyPath, { sourceMode: true })
  const recordFacts = editCopy(recordCopyPath, { zeroBytecode: true })
  const outputs = {
    original: run(originalPath),
    editedBytecode: run(bytecodeCopyPath),
    editedSource: run(sourceCopyPath),
    editedRecord: run(recordCopyPath),
  }
  const runtimeGate = outputs.original === ORIGINAL_OUTPUT
    && outputs.editedBytecode === ORIGINAL_OUTPUT
    && outputs.editedSource === EDITED_OUTPUT
    ? 'proven'
    : 'not-proven'
  return {
    runtimeGate,
    outputs,
    bytecodeFacts,
    sourceFacts,
    recordFacts,
    sourceHashes: (moduleGraph(readFileSync(originalPath)).flags & FLAG_SOURCE_HASHES) !== 0,
    originalBefore,
    originalAfter: sha256(readFileSync(originalPath)),
  }
}

describe('ELF Bun SFX source-exec runtime oracle', () => {
  // 「标记翻转是让源码补丁生效的必要且充分条件」在任何 Bun 版本上都没被证明，gate 恒为 not-proven；但两个时代失败的方式相反。
  // 旧 Bun 没有源码 hash 表，JSC 用源码 hash 校验 bytecode，改了源码就自然回落到源码：不翻标记也生效（翻转不必要）。
  // Bun 1.4.x 起编译期把 hash 预算进表（`HAS_SOURCE_HASHES`），改源码不再使 bytecode 失效，翻标记也没用（翻转不充分）。
  // 两个时代都成立的开关只有模块记录的 bytecode length：置 0 后 Bun 不加载 bytecode，源码改动生效。期望按 fixture 自己的 flag 分支，而不是按 Bun 版本号。
  test('records the real runtime counterexample as not-proven and keeps the original fixture immutable', () => {
    const evidence = buildRuntimeOracle()
    expect(evidence.originalAfter).toBe(evidence.originalBefore)
    expect(evidence.outputs.original).toBe(ORIGINAL_OUTPUT)
    expect(evidence.bytecodeFacts.expressionCount).toBeGreaterThan(0)
    expect(evidence.bytecodeFacts.remainingBytecodeMarkers).toBeGreaterThan(0)
    expect(evidence.sourceFacts.expressionCount).toBe(evidence.bytecodeFacts.expressionCount)
    expect(evidence.sourceFacts.markerCount).toBe(evidence.bytecodeFacts.remainingBytecodeMarkers)
    expect(evidence.sourceFacts.remainingBytecodeMarkers).toBe(0)
    expect(evidence.recordFacts.bytecodeLengthBefore).toBeGreaterThan(0)
    expect(evidence.runtimeGate).toBe(EXPECTED_RUNTIME_GATE)
    const sourceEditOutput = evidence.sourceHashes ? ORIGINAL_OUTPUT : EDITED_OUTPUT
    expect(evidence.outputs.editedBytecode).toBe(sourceEditOutput)
    expect(evidence.outputs.editedSource).toBe(sourceEditOutput)
    expect(evidence.outputs.editedRecord).toBe(EDITED_OUTPUT)
  })
})
