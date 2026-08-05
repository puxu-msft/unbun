import { spawn } from 'node:child_process'
import path from 'node:path'

import { parseAndNormalizeOutput } from './normalize-output.mjs'

const ROOT = path.resolve(import.meta.dir, '../..')

export const PUBLIC_CLI_BOUNDARIES = Object.freeze({
  javascript: Object.freeze({
    id: 'unbun-cc',
    implementation: 'js',
    maturity: 'public-contract',
    availability: 'available',
    role: 'public-entrypoint',
    command: ['bun', 'cli.mjs', 'cc'],
    cwd: ROOT,
  }),
  python: Object.freeze({
    id: 'ccpatch',
    implementation: 'python',
    maturity: 'public-contract',
    availability: 'available',
    role: 'public-entrypoint',
    command: ['uv', 'run', '--directory', 'python/cc-patch', 'ccpatch'],
    cwd: ROOT,
  }),
})

export const CONTRACT_RUNNER_BOUNDARIES = Object.freeze({
  javascript: Object.freeze({
    id: 'js-contract-vector-runner',
    implementation: 'js',
    maturity: 'contract-runner',
    availability: 'available',
    role: 'read-only-contract',
    command: ['bun', path.join(ROOT, 'test', 'contract', 'js-vector-runner.mjs')],
    cwd: ROOT,
  }),
  python: Object.freeze({
    id: 'python-contract-prototype',
    implementation: 'python',
    maturity: 'prototype',
    availability: 'available',
    role: 'read-only-contract',
    command: ['python3', path.join(ROOT, 'test', 'contract', 'python-vector-runner.py')],
    cwd: ROOT,
  }),
})

function validateBoundary(boundary) {
  if (!boundary || typeof boundary !== 'object') throw new TypeError('CLI boundary is required')
  if (!boundary.id || !boundary.implementation || !boundary.maturity) {
    throw new TypeError('CLI boundary requires id, implementation, and maturity')
  }
  if (!Array.isArray(boundary.command) || boundary.command.length === 0) {
    throw new TypeError('CLI boundary requires a non-empty command array')
  }
}

// ── uv 环境预热：让 stderr 断言只测被测对象，不测 runner ───────────────────────────────
//
// Python 边界是 `uv run --directory python/cc-patch ccpatch`。在一份**全新检出**里，uv 的第一次
// 调用会顺带建 venv 并把过程打到 **stderr**：
//
//   Creating virtual environment at: .venv
//   Built cc-patch @ file:///.../python/cc-patch
//   Installed 23 packages in 36ms
//
// 于是 `expect(python.stderr).toBe('')` 这类断言在**每台新机器的第一次运行**必失败，第二次起
// 必通过。实测（2026-08-05）在 `git archive HEAD` 解出的新副本里 100% 可复现，不是 flake。
//
// 它之所以危险不在于那一次红，而在于**唯一的应对方式看起来是「再跑一次」**——那会把干净检出
// 验收闸门训练成可以忽略的东西，而它恰恰是唯一能证明「不依赖本机残留」的判据。
//
// 修在这里而不是放宽断言：断言的**主张**是「Python CLI 没有诊断输出」，而它实际**检查**的是
// 「整个 uv 子进程的 stderr 为空」——runner 的引导噪声不属于被测对象。过滤 stderr 会同时盖住
// 真实诊断；正确的做法是让边界为自己的环境就绪负责，把噪声挪到任何断言之前。
//
// 预热只跑一次（模块级 promise），失败**不吞**——环境真起不来时应当在第一个用例上炸掉并带上
// uv 的原始输出，而不是退化成一堆看不懂的 stderr 断言失败。
let uvWarmup = null
function warmUpPythonBoundary(boundary) {
  if (boundary.implementation !== 'python' || boundary.command[0] !== 'uv') return null
  uvWarmup ??= new Promise((resolve, reject) => {
    const child = spawn('uv', ['run', '--directory', 'python/cc-patch', 'python', '-c', ''], {
      cwd: ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.stderr.on('data', (chunk) => chunks.push(chunk))
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) return resolve()
      reject(new Error(`uv environment warm-up failed (exit ${code}):\n${Buffer.concat(chunks).toString('utf8')}`))
    })
  })
  return uvWarmup
}

export async function runCli(boundary, {
  args = [],
  cwd = boundary.cwd ?? ROOT,
  env = {},
  unsetEnv = [],
  stdin = '',
  normalize = {},
} = {}) {
  validateBoundary(boundary)
  await warmUpPythonBoundary(boundary)
  const [executable, ...commandArgs] = boundary.command
  const childEnv = { ...process.env, ...boundary.env, ...env }
  for (const name of unsetEnv) delete childEnv[name]
  const child = spawn(executable, [...commandArgs, ...args], {
    cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const stdoutChunks = []
  const stderrChunks = []
  child.stdout.on('data', (chunk) => stdoutChunks.push(chunk))
  child.stderr.on('data', (chunk) => stderrChunks.push(chunk))
  child.stdin.end(stdin)

  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  const stdout = Buffer.concat(stdoutChunks).toString('utf8')
  const stderr = Buffer.concat(stderrChunks).toString('utf8')

  return {
    boundary: {
      id: boundary.id,
      implementation: boundary.implementation,
      maturity: boundary.maturity,
      availability: boundary.availability,
      role: boundary.role,
    },
    exitCode,
    output: parseAndNormalizeOutput(stdout, normalize),
    stderr,
  }
}

export function classifyInterop(writer, reader) {
  validateBoundary(writer)
  validateBoundary(reader)
  if (writer.implementation === reader.implementation) return 'same-implementation-write-read'
  return `${writer.implementation}-write-${reader.implementation}-read`
}

export async function runInteropScenario({
  writer,
  reader,
  artifactPath,
  normalize = {},
}) {
  const writerResult = await runCli(writer, {
    args: ['write', artifactPath],
    normalize,
  })
  if (writerResult.exitCode !== 0) {
    throw new Error(`${writer.id} write failed with exit ${writerResult.exitCode}: ${writerResult.stderr}`)
  }
  const readerResult = await runCli(reader, {
    args: ['read', artifactPath],
    normalize,
  })
  if (readerResult.exitCode !== 0) {
    throw new Error(`${reader.id} read failed with exit ${readerResult.exitCode}: ${readerResult.stderr}`)
  }
  return {
    mode: classifyInterop(writer, reader),
    writer: writerResult,
    reader: readerResult,
  }
}