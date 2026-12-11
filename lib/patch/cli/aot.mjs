// `unbun cc aot <status|unlock|lock|embed|restore>` — Bun AOT（BUNAOT01 v5，Claude 2.1.339+）双模式补丁命令。
// 模式 1（unlock / lock）：18 字节等长可逆解锁，零体积增长，运行时配合 BUN_OPTIONS="--preload=..."。
// 模式 2（embed / restore）：ELF64 `.bun` 自包含 preload 追加，运行时无需任何环境变量。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { embedPreloadElf } from '../aot/embed-elf.mjs'
import { applyAotUnlock, detectAotPreload, reverseAotUnlock } from '../aot/preload.mjs'
import { sha256 } from '../store/manifests.mjs'
import { resolveStoreRoot } from '../store/root.mjs'
import { inspectClaudeBytes } from '../targets/claude/probe.mjs'
import { defaultClaudeBinary } from './binaries.mjs'
import { targetContext } from './context.mjs'
import { CliUsageError } from './errors.mjs'
import { writeJson } from './output.mjs'

const PRELOAD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'preloads')
const BUILTIN_PRELOADS = Object.freeze({
  'agent-model': path.join(PRELOAD_DIR, 'agent-model.js'),
})

function parseAotArgs(args) {
  const options = { json: false, inPlace: false, out: null, binary: null, preload: null }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--json') options.json = true
    else if (arg === '--in-place') options.inPlace = true
    else if (arg === '--binary' || arg === '--out' || arg === '--preload') {
      const value = args[++i]
      if (!value || value.startsWith('--')) throw new CliUsageError(`${arg} requires a value`)
      options[arg.slice(2)] = value
    } else if (arg.startsWith('--')) {
      throw new CliUsageError(`unknown option: ${arg}`)
    } else {
      throw new CliUsageError(`unexpected aot argument: ${arg}`)
    }
  }
  return options
}

function resolvePreloadSource(spec) {
  if (!spec) throw new CliUsageError('aot embed requires --preload <agent-model|path>')
  const resolved = BUILTIN_PRELOADS[spec] ?? path.resolve(spec)
  if (!existsSync(resolved)) throw new CliUsageError(`preload script not found: ${resolved}`)
  return { path: resolved, source: readFileSync(resolved) }
}

function aotBackupPath(context, version) {
  const storeRoot = resolveStoreRoot()
  const backupsDir = path.join(storeRoot, 'aot-backups')
  const name = path.basename(context.binary).replace(/[^A-Za-z0-9._-]/g, '_')
  return {
    backupsDir,
    backupPath: path.join(backupsDir, `${context.identity.pathKey}__${name}__${version}.orig`),
  }
}

function atomicWriteBinary(destPath, bytes, mode) {
  const dir = path.dirname(destPath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.unbun-aot-${process.pid}-${Date.now()}.tmp`)
  writeFileSync(tmpPath, bytes)
  chmodSync(tmpPath, mode)
  renameSync(tmpPath, destPath)
}

function ensurePristineBackup(context, currentBytes, version, aotStatus, mode) {
  if (!version) throw new Error('cannot create AOT backup without embedded version')
  const { backupsDir, backupPath } = aotBackupPath(context, version)
  if (existsSync(backupPath)) return backupPath
  if (aotStatus.state !== 'clean' || aotStatus.embedded.active) {
    throw new Error('cannot establish a pristine AOT backup from an already-modified binary; pass --out or restore clean binary first')
  }
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 })
  atomicWriteBinary(backupPath, currentBytes, mode)
  // 写后自校验：确认备份可读且与原件逐字节一致再动目标二进制（baseline-before-binary）。
  if (sha256(readFileSync(backupPath)) !== sha256(currentBytes)) {
    throw new Error('AOT backup verification failed; refusing to modify target binary')
  }
  return backupPath
}

function requireWriteDestination(options, subcommand) {
  if (options.out && options.inPlace) {
    throw new CliUsageError(`aot ${subcommand}: --out and --in-place are mutually exclusive`)
  }
  if (!options.out && !options.inPlace) {
    throw new CliUsageError(`aot ${subcommand} requires either --out <path> or --in-place`)
  }
}

function emit(payload, json, line) {
  if (json) writeJson(payload)
  else process.stdout.write(`${line}\n`)
}

export async function runAotCommand(args) {
  const sub = args[0]
  if (!sub || ['--help', '-h', 'help'].includes(sub)) {
    process.stdout.write([
      'usage: unbun cc aot <status|unlock|lock|embed|restore> [options]',
      '  status  [--binary PATH] [--json]                             inspect BUNAOT01 preload state',
      '  unlock  [--binary PATH] (--out PATH | --in-place) [--json]   Mode 1: 18-byte equal-length unlock for BUN_OPTIONS="--preload=..."',
      '  lock    [--binary PATH] (--out PATH | --in-place) [--json]   Mode 1: reverse 18-byte unlock back to clean',
      '  embed   [--binary PATH] --preload <agent-model|PATH> (--out PATH | --in-place) [--json]  Mode 2: self-contained ELF preload',
      '  restore [--binary PATH] [--json]                             restore pristine AOT backup',
      '',
    ].join('\n'))
    return
  }
  if (!['status', 'unlock', 'lock', 'embed', 'restore'].includes(sub)) {
    throw new CliUsageError(`unknown aot subcommand: ${sub}`)
  }

  const options = parseAotArgs(args.slice(1))
  const displayPath = path.resolve(options.binary || defaultClaudeBinary())
  const context = await targetContext(displayPath)
  const raw = readFileSync(context.binary)
  const mode = statSync(context.binary).mode & 0o777
  const version = inspectClaudeBytes(raw).embeddedVersion
  const status = detectAotPreload(raw)

  if (sub === 'status') {
    const backup = version ? aotBackupPath(context, version).backupPath : null
    const payload = {
      schema_version: 1,
      path: context.binary,
      version,
      format_version: status.formatVersion,
      mode1_unlock: {
        state: status.state,
        code: status.code,
        sites: status.sites,
        substates: status.substates,
      },
      mode2_embedded: status.embedded,
      has_backup: Boolean(backup && existsSync(backup)),
    }
    const emb = status.embedded.active ? `embedded(${status.embedded.module.length}B)` : 'none'
    emit(payload, options.json, `${context.binary} ${version ?? '?'} aot-v${status.formatVersion ?? '?'} unlock=${status.state} embed=${emb}`)
    return
  }

  if (sub === 'restore') {
    if (!version) throw new Error('aot restore: cannot determine embedded version')
    const { backupPath } = aotBackupPath(context, version)
    if (!existsSync(backupPath)) throw new Error(`aot restore: no backup found at ${backupPath}`)
    const backupBytes = readFileSync(backupPath)
    const backupVersion = inspectClaudeBytes(backupBytes).embeddedVersion
    if (backupVersion !== version) {
      throw new Error(`aot restore: backup version ${backupVersion} does not match target version ${version}`)
    }
    atomicWriteBinary(context.binary, backupBytes, mode)
    const payload = { action: 'aot-restore', path: context.binary, version, backup: backupPath, sha256: sha256(backupBytes) }
    emit(payload, options.json, `Restored ${context.binary} (${version}) from ${backupPath}`)
    return
  }

  requireWriteDestination(options, sub)
  const dest = options.inPlace ? context.binary : path.resolve(options.out)

  if (sub === 'unlock' || sub === 'lock') {
    const result = sub === 'unlock' ? applyAotUnlock(raw) : reverseAotUnlock(raw)
    let backup = null
    if (options.inPlace && sub === 'unlock') {
      backup = ensurePristineBackup(context, raw, version, status, mode)
    }
    atomicWriteBinary(dest, result.bytes, mode)
    const after = detectAotPreload(result.bytes)
    const payload = {
      action: `aot-${sub}`,
      path: dest,
      version,
      edits: result.edits,
      state: after.state,
      backup,
      preload_hint: sub === 'unlock' ? `BUN_OPTIONS="--preload=${BUILTIN_PRELOADS['agent-model']}"` : null,
    }
    emit(payload, options.json, `${sub === 'unlock' ? 'Unlocked' : 'Locked'} ${dest} (${result.edits} edits, state=${after.state})`)
    return
  }

  // sub === 'embed'
  const preload = resolvePreloadSource(options.preload)
  const embedded = embedPreloadElf(raw, preload.source)
  let backup = null
  if (options.inPlace) {
    backup = ensurePristineBackup(context, raw, version, status, mode)
  }
  atomicWriteBinary(dest, embedded.bytes, mode)
  const payload = {
    action: 'aot-embed',
    path: dest,
    version,
    module_name: embedded.moduleName,
    preload_source: preload.path,
    preload_bytes: embedded.preloadBytes,
    delta_bytes: embedded.delta,
    backup,
  }
  emit(payload, options.json, `Embedded ${preload.path} (${embedded.preloadBytes}B) into ${dest} (+${embedded.delta}B)`)
}
