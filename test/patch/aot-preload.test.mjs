import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { embedPreloadElf, verifyEmbeddedPreloadElf } from '../../lib/patch/aot/embed-elf.mjs'
import {
  CODE_EMBEDDED_ACTIVE,
  CODE_EXEC_ARGV_UNAUDITED,
  CODE_FORMAT_UNAUDITED,
  CODE_HEADER_UNAUDITED,
  CODE_NOT_AOT,
  applyAotUnlock,
  detectAotPreload,
  reverseAotUnlock,
} from '../../lib/patch/aot/preload.mjs'

const REPO = path.resolve(import.meta.dir, '../..')

function buildSyntheticAotBlob({
  formatVersion = 5,
  b59 = 1,
  b5c = 0,
  strHdrLen = 48,
  execArgv = '--zero-fill-buffers --no-env-options',
  includeSourceHashes = true,
  aotFlag = true,
} = {}) {
  const imageOff = 16
  const imageLen = 512
  const textOff = 400
  const textBytes = Buffer.from('Claude-User (claude-code/2.9.9; +https://support.anthropic.com/)', 'latin1')
  const nameBytes = Buffer.from('/$bunfs/root/cli', 'latin1')
  const spBytes = Buffer.from('/$bunfs/root/src/cli.js', 'latin1')
  const execBytes = Buffer.from(execArgv, 'latin1')

  const arena = Buffer.alloc(1024)
  Buffer.from('BUNAOT01', 'latin1').copy(arena, imageOff)
  arena.writeBigUInt64LE(BigInt(imageLen), imageOff + 32)
  arena.writeBigUInt64LE(BigInt(464), imageOff + 40)
  arena.writeBigUInt64LE(BigInt(48), imageOff + 48)
  arena.writeUInt32LE(formatVersion, imageOff + 72)
  arena[imageOff + 0x59] = b59
  arena[imageOff + 0x5c] = b5c
  arena.writeUInt32LE(textOff, imageOff + 112 + 13 * 8)
  arena.writeUInt32LE(textBytes.length, imageOff + 112 + 13 * 8 + 4)
  arena.writeUInt32LE(400, imageOff + 0xf8)
  arena.writeUInt32LE(strHdrLen, imageOff + 0xfc)
  textBytes.copy(arena, imageOff + textOff)

  const nameOff = imageOff + imageLen + 16
  nameBytes.copy(arena, nameOff)
  const spOff = nameOff + 32
  spBytes.copy(arena, spOff)

  const modOff = spOff + 48
  const rec = Buffer.alloc(52)
  rec.writeUInt32LE(nameOff, 0)
  rec.writeUInt32LE(nameBytes.length, 4)
  rec.writeUInt32LE(imageOff + imageLen, 8)
  rec.writeUInt32LE(0, 12)
  rec[48] = 1
  rec[49] = 1
  rec[50] = 1

  const tailParts = []
  let flags = (1 << 4) | (aotFlag ? (1 << 14) : 0)
  if (includeSourceHashes) {
    flags |= 1 << 5
    tailParts.push(Buffer.alloc(4))
  }
  const cpRec = Buffer.alloc(32)
  cpRec.writeUInt32LE(imageOff, 0)
  cpRec.writeUInt32LE(imageLen, 4)
  cpRec.writeUInt32LE(1, 8)
  cpRec.writeUInt32LE(0, 12)
  cpRec.writeUInt32LE(0, 16)
  cpRec.writeUInt32LE(2, 20)
  cpRec.writeUInt32LE(spOff, 24)
  cpRec.writeUInt32LE(spBytes.length, 28)
  tailParts.push(cpRec)
  const tail = Buffer.concat(tailParts)

  const execOff = modOff + 52 + tail.length
  const execWithNul = Buffer.concat([execBytes, Buffer.from([0])])
  const byteCount = execOff + execWithNul.length
  const offsets = Buffer.alloc(32)
  offsets.writeBigUInt64LE(BigInt(byteCount), 0)
  offsets.writeUInt32LE(modOff, 8)
  offsets.writeUInt32LE(52, 12)
  offsets.writeUInt32LE(0, 16)
  offsets.writeUInt32LE(execOff, 20)
  offsets.writeUInt32LE(execBytes.length, 24)
  offsets.writeUInt32LE(flags >>> 0, 28)

  return Buffer.concat([arena.subarray(0, modOff), rec, tail, execWithNul, offsets, Buffer.from('\n---- Bun! ----\n', 'latin1')])
}

function buildSyntheticAotElf(blobOpts = {}, { trailingAlloc = false } = {}) {
  const blob = buildSyntheticAotBlob(blobOpts)
  const sizePrefix = Buffer.alloc(8)
  sizePrefix.writeBigUInt64LE(BigInt(blob.length), 0)
  const bunPayload = Buffer.concat([sizePrefix, blob])
  const bunOff = 4096
  const bunSize = bunPayload.length
  const bunEnd = bunOff + bunSize

  const shstr = Buffer.from('\0.bun\0.comment\0.shstrtab\0', 'latin1')
  const comment = Buffer.from('test-comment\0', 'latin1')
  const commentOff = bunEnd
  const shstrOff = commentOff + comment.length
  const shoff = Math.ceil((shstrOff + shstr.length) / 8) * 8

  const phoff = 64
  const phnum = 2
  const shnum = 4
  const totalSize = shoff + shnum * 64
  const elf = Buffer.alloc(totalSize)

  // ELF64 header
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(elf, 0)
  elf.writeUInt16LE(3, 16) // ET_DYN
  elf.writeUInt16LE(62, 18) // x86_64
  elf.writeUInt32LE(1, 20)
  elf.writeBigUInt64LE(BigInt(phoff), 32)
  elf.writeBigUInt64LE(BigInt(shoff), 40)
  elf.writeUInt16LE(64, 52)
  elf.writeUInt16LE(56, 54)
  elf.writeUInt16LE(phnum, 56)
  elf.writeUInt16LE(64, 58)
  elf.writeUInt16LE(shnum, 60)
  elf.writeUInt16LE(3, 62)

  // Program headers: PT_BUN_AOT + PT_LOAD ending at bunEnd
  const writePh = (idx, type) => {
    const po = phoff + idx * 56
    elf.writeUInt32LE(type, po)
    elf.writeUInt32LE(4, po + 4)
    elf.writeBigUInt64LE(BigInt(bunOff), po + 8)
    elf.writeBigUInt64LE(BigInt(0x100000 + bunOff), po + 16)
    elf.writeBigUInt64LE(BigInt(0x100000 + bunOff), po + 24)
    elf.writeBigUInt64LE(BigInt(bunSize), po + 32)
    elf.writeBigUInt64LE(BigInt(bunSize), po + 40)
    elf.writeBigUInt64LE(BigInt(4096), po + 48)
  }
  writePh(0, 0x6fb00002)
  writePh(1, 1)

  bunPayload.copy(elf, bunOff)
  comment.copy(elf, commentOff)
  shstr.copy(elf, shstrOff)

  const writeSh = (idx, nameOff, type, flags, offset, size) => {
    const so = shoff + idx * 64
    elf.writeUInt32LE(nameOff, so)
    elf.writeUInt32LE(type, so + 4)
    elf.writeBigUInt64LE(BigInt(flags), so + 8)
    elf.writeBigUInt64LE(BigInt(offset), so + 24)
    elf.writeBigUInt64LE(BigInt(size), so + 32)
    elf.writeBigUInt64LE(BigInt(1), so + 48)
  }
  writeSh(1, 1, 1, 2, bunOff, bunSize) // .bun
  writeSh(2, 6, 1, trailingAlloc ? 2 : 0, commentOff, comment.length) // .comment
  writeSh(3, 15, 3, 0, shstrOff, shstr.length) // .shstrtab
  return elf
}

describe('Mode 1: equal-length reversible AOT preload unlock', () => {
  test('detects, unlocks, and reverses byte-for-byte without changing size', () => {
    const clean = buildSyntheticAotBlob()
    const status = detectAotPreload(clean)
    expect(status.state).toBe('clean')
    expect(status.formatVersion).toBe(5)
    expect(status.sites).toBe(3)

    const unlocked = applyAotUnlock(clean)
    expect(unlocked.edits).toBe(3)
    expect(unlocked.bytes.length).toBe(clean.length)
    expect(detectAotPreload(unlocked.bytes).state).toBe('patched')
    expect(applyAotUnlock(unlocked.bytes).edits).toBe(0)

    const locked = reverseAotUnlock(unlocked.bytes)
    expect(locked.edits).toBe(3)
    expect(locked.bytes).toEqual(clean)
  })

  test('fails closed on non-AOT, unaudited formatVersion, misaligned StringHeaders, and missing --no-env-options', () => {
    expect(detectAotPreload(buildSyntheticAotBlob({ aotFlag: false })).code).toBe(CODE_NOT_AOT)
    expect(detectAotPreload(buildSyntheticAotBlob({ formatVersion: 6 })).code).toBe(CODE_FORMAT_UNAUDITED)
    expect(detectAotPreload(buildSyntheticAotBlob({ strHdrLen: 25 })).code).toBe(CODE_HEADER_UNAUDITED)
    expect(detectAotPreload(buildSyntheticAotBlob({ execArgv: '--zero-fill-buffers' })).code).toBe(CODE_EXEC_ARGV_UNAUDITED)
    expect(() => applyAotUnlock(buildSyntheticAotBlob({ formatVersion: 6 }))).toThrow('substate_unreplayable')
  })
})

describe('Mode 2: self-contained ELF64 .bun preload embedder', () => {
  test('embeds agent-model.js cleanly, shifts trailing ELF metadata, refuses double-embed and locking', () => {
    const cleanElf = buildSyntheticAotElf()
    const preloadJs = readFileSync(path.join(REPO, 'lib/patch/preloads/agent-model.js'))
    const { bytes: embedded, delta } = embedPreloadElf(cleanElf, preloadJs)

    expect(delta).toBeGreaterThanOrEqual(4096)
    expect(delta % 4096).toBe(0)
    expect(embedded.length).toBe(cleanElf.length + delta)
    verifyEmbeddedPreloadElf(embedded, preloadJs)

    const status = detectAotPreload(embedded)
    expect(status.embedded.active).toBe(true)
    expect(status.embedded.module.length).toBe(preloadJs.length)
    expect(() => embedPreloadElf(embedded, preloadJs)).toThrow(/already embedded/)
    expect(() => reverseAotUnlock(embedded)).toThrow(CODE_EMBEDDED_ACTIVE)
  })

  test('refuses ELF binaries with allocated sections after .bun', () => {
    const badElf = buildSyntheticAotElf({}, { trailingAlloc: true })
    expect(() => embedPreloadElf(badElf, 'console.log(1)\n')).toThrow(/allocated section/)
  })

  test('CLI unlock/embed/restore round-trip and JS/Python byte-for-byte parity', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'unbun-aot-cli-test-'))
    try {
      const store = path.join(root, 'store')
      const cleanPath = path.join(root, 'claude')
      const cleanElf = buildSyntheticAotElf()
      writeFileSync(cleanPath, cleanElf)

      const jsUnlockOut = path.join(root, 'js-unlocked')
      const pyUnlockOut = path.join(root, 'py-unlocked')
      const jsEmbedOut = path.join(root, 'js-embedded')
      const pyEmbedOut = path.join(root, 'py-embedded')

      const env = { ...process.env, UNBUN_CC_STORE: store }
      const runJs = (args) => spawnSync('bun', ['cli.mjs', 'cc', 'aot', ...args], { cwd: REPO, env, encoding: 'utf8' })
      const runPy = (args) => spawnSync('uv', ['run', '--frozen', '--directory', 'python/cc-patch', 'ccpatch', 'aot', ...args], { cwd: REPO, env, encoding: 'utf8' })

      expect(runJs(['unlock', '--binary', cleanPath, '--out', jsUnlockOut, '--json']).status).toBe(0)
      expect(runPy(['unlock', '--binary', cleanPath, '--out', pyUnlockOut, '--json']).status).toBe(0)
      expect(readFileSync(jsUnlockOut)).toEqual(readFileSync(pyUnlockOut))

      expect(runJs(['embed', '--binary', cleanPath, '--preload', 'agent-model', '--out', jsEmbedOut, '--json']).status).toBe(0)
      expect(runPy(['embed', '--binary', cleanPath, '--preload', 'agent-model', '--out', pyEmbedOut, '--json']).status).toBe(0)
      expect(readFileSync(jsEmbedOut)).toEqual(readFileSync(pyEmbedOut))

      // --in-place 创建干净备份并可经 restore 逐字节还原。
      const inPlaceEmbed = runJs(['embed', '--binary', cleanPath, '--preload', 'agent-model', '--in-place', '--json'])
      expect(inPlaceEmbed.status).toBe(0)
      expect(JSON.parse(inPlaceEmbed.stdout).backup).toContain(path.join(store, 'aot-backups'))
      expect(existsSync(JSON.parse(inPlaceEmbed.stdout).backup)).toBe(true)

      const restored = runPy(['restore', '--binary', cleanPath, '--json'])
      expect(restored.status).toBe(0)
      expect(readFileSync(cleanPath)).toEqual(cleanElf)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})
