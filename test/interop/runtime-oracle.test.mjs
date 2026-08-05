import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PUBLIC_CLI_BOUNDARIES, runCli } from './cli-harness.mjs'

const repositoryRoot = path.resolve(import.meta.dir, '../..')
const defaultCleanFixture = '/home/xp/.local/share/claude/versions/2.1.214'
const cleanFixture = process.env.UNBUN_CC_CLEAN_FIXTURE || defaultCleanFixture
const cleanFixtureSha256 = '3c029136f7c81f54ed4a38e9d52e655aad536433dbbde50519c8c31bb646ad14'
const temporaryRoots = []

// L2A-01: the live wire-oracle gate below has TWO undeclared runtime preconditions that this
// suite must probe explicitly rather than silently assume — otherwise a missing fixture or an
// unauthenticated Claude session surfaces as an opaque assertion failure (the acceptance PASS
// was not reproducible for exactly this reason). (1) the real clean claude fixture must exist;
// (2) that claude must be able to run — chiefly, be logged in. We skip (not fail) when either
// precondition is unmet, but a genuine regression (clean claude runs yet does NOT advertise the
// agent tool) still fails, because we only treat the login/auth stderr signature as "skip".
const liveFixturePresent = existsSync(cleanFixture)

// ── 执行闸门：默认**不**执行，必须显式 opt-in ──────────────────────────────────────────
//
// 这是本仓库里**唯一**会执行真实 Claude 二进制的测试。它此前的闸门是「二进制存在就跑」，
// 也就是 fail-open——任何人一句 `bun test` 就会启动一个真 claude 进程。
//
// 2026-08-04 实测代价：一位复核者按常规跑了全量 `bun test`，因此执行了 claude 副本并撞上
// 180 秒超时，事后无法自证真实 `~/.claude` 未被改动（后经三条独立证据确认未受损：
// `.last-cleanup` 的 mtime 早于该窗口、2395 份超 30 天的转录仍在、最老转录停在 77 天前）。
//
// 靠「记得加 UNBUN_CC_CLEAN_FIXTURE=/nonexistent」是纪律，不是机制，而纪律挡不住不知情的人。
// 现在反过来：**没有显式授权就跳过**。这条 gate 的谓词与它要防的 hazard 是同一件事——
// 「有没有人明确说可以执行二进制」，而不是「二进制在不在」。
const EXECUTION_OPT_IN = 'UNBUN_CC_ALLOW_BINARY_EXECUTION'
const executionAuthorized = process.env[EXECUTION_OPT_IN] === '1'
const oracleEnabled = liveFixturePresent && executionAuthorized

if (liveFixturePresent && !executionAuthorized) {
  // 大声跳过，不静默——静默跳过会让「从未跑过」看起来像「跑过且通过」。
  console.warn(
    `[runtime-oracle SKIPPED] this test executes a real Claude binary. Set ${EXECUTION_OPT_IN}=1 to `
    + 'authorize it. Until the sandbox harness closes the host IPC surface (host unix sockets are '
    + 'still reachable through --ro-bind /, including the docker daemon socket), running it cannot '
    + 'be shown to leave the real ~/.claude untouched.',
  )
}

function runtimeAuthUnavailable(oracleResult) {
  const client = oracleResult?.client || {}
  const text = `${client.stdout || ''}\n${client.stderr || ''}`
  // Claude surfaces an unauthenticated session in its stream output, not process stderr:
  // {"error":"authentication_failed"} and a "Not logged in · Please run /login" message.
  return oracleResult?.agent_tool_advertised !== true
    && /not logged in|authentication_failed|please run \/login/i.test(text)
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function sha256(file) {
  return new Bun.CryptoHasher('sha256').update(await readFile(file)).digest('hex')
}

function commandArgs(binary, action = 'patch') {
  const args = [action, '--binary', binary]
  if (action === 'patch') args.push('--feature', 'agent-model')
  return [...args, '--json']
}

async function writeWithPublicCli(implementation, binary, store, action = 'patch') {
  const result = await runCli(PUBLIC_CLI_BOUNDARIES[implementation], {
    args: commandArgs(binary, action),
    env: { UNBUN_CC_STORE: store },
  })
  expect(result.exitCode, result.stderr).toBe(0)
  expect(result.output).toMatchObject({
    schema_version: 1,
    success: true,
    action,
    exit_code: 0,
    errors: [],
  })
  return result.output
}

async function runProcess(command, options = {}) {
  const process = Bun.spawn(command, {
    cwd: repositoryRoot,
    stdout: 'pipe',
    stderr: 'pipe',
    ...options,
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  return { exitCode, stdout, stderr }
}

async function runOracle(binary, label, root) {
  await mkdir(root)
  const script = `
import json
import sys
from http.server import ThreadingHTTPServer
from pathlib import Path
import threading

sys.path.insert(0, ${JSON.stringify(path.join(repositoryRoot, 'exp/agent-model-runtime'))})
from runtime_probe import MockHandler, MockState, run_variant

state = MockState()
server = ThreadingHTTPServer(("127.0.0.1", 0), MockHandler)
server.state = state
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
host, port = server.server_address
try:
    result = run_variant(Path(sys.argv[1]), sys.argv[2], state, f"http://{host}:{port}", Path(sys.argv[3]), 45)
    print(json.dumps({"host": host, "port": port, "result": result}, separators=(",", ":")))
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
`
  const process = Bun.spawn(['python3', '-c', script, binary, label, root], {
    cwd: repositoryRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  expect(exitCode, stderr).toBe(0)
  expect(stderr).toBe('')
  return JSON.parse(stdout)
}

describe('public CLI agent-model runtime oracle', () => {
  test('ordinary Bun SFX runs but both public CLIs reject it without Claude-specific anchors', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'unbun-runtime-sfx-'))
    temporaryRoots.push(root)
    const source = path.join(root, 'entry.js')
    const original = path.join(root, 'original')
    await writeFile(source, 'console.log(`unbun-runtime-sfx=${6 * 7}`)\n')
    const built = await runProcess(['bun', 'build', '--compile', '--bytecode', '--outfile', original, source])
    expect(built.exitCode, built.stderr).toBe(0)
    expect((await runProcess([original])).stdout.trim()).toBe('unbun-runtime-sfx=42')
    const originalBytes = await readFile(original)

    for (const implementation of ['javascript', 'python']) {
      const binary = path.join(root, `sfx-${implementation}`)
      await copyFile(original, binary)
      await chmod(binary, 0o755)
      const result = await runCli(PUBLIC_CLI_BOUNDARIES[implementation], {
        args: commandArgs(binary),
        env: { UNBUN_CC_STORE: path.join(root, `store-${implementation}`) },
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.output).toMatchObject({
        schema_version: 1,
        success: false,
        action: 'patch',
        results: [],
        errors: [{ binary }],
      })
      expect(await readFile(binary)).toEqual(originalBytes)
      expect((await runProcess([binary])).stdout.trim()).toBe('unbun-runtime-sfx=42')
    }
  }, 30_000)

  test.skipIf(!oracleEnabled)('both implementations patch isolated clean copies that advertise string and send a gpt child request', async () => {
    // 纵深防御：`skipIf` 的接线若被改坏，这个 body 就会**直接跑起来**并启动真 claude——而那正是
    // 不能发生的事。所以在 spawn 任何东西**之前**再自查一次授权。
    //
    // 这不是重复：`skipIf` 决定「跑不跑」，这一句决定「跑起来了也不许 spawn」。前者失效时后者
    // 是唯一还站着的东西，而前者失效的表现恰恰是「测试跑了」——那时任何基于 skip 计数的断言
    // 都已经太晚了。
    if (process.env[EXECUTION_OPT_IN] !== '1') {
      throw new Error(
        `refusing to execute a Claude binary without ${EXECUTION_OPT_IN}=1; `
        + 'the skipIf gate above must have been rewired incorrectly',
      )
    }
    expect(await sha256(cleanFixture)).toBe(cleanFixtureSha256)
    const sourceBefore = { hash: await sha256(cleanFixture), stat: await stat(cleanFixture, { bigint: true }) }

    const cleanRoot = await mkdtemp(path.join(os.tmpdir(), 'unbun-runtime-clean-'))
    temporaryRoots.push(cleanRoot)
    const cleanBinary = path.join(cleanRoot, 'claude')
    await copyFile(cleanFixture, cleanBinary)
    const cleanOracle = await runOracle(cleanBinary, 'clean', path.join(cleanRoot, 'oracle'))
    // Declared precondition (L2A-01): this wire-oracle gate requires an authenticated Claude
    // session. If the clean fixture runs but is not logged in, skip loudly instead of asserting
    // — a silent green here would be a false pass. A genuine regression (clean claude DOES run
    // authenticated yet fails to advertise the agent tool) is NOT caught by runtimeAuthUnavailable
    // and still fails the expects below.
    if (runtimeAuthUnavailable(cleanOracle.result)) {
      console.warn(
        '[runtime-oracle SKIPPED] clean claude is present but not authenticated '
        + `(client stderr: ${JSON.stringify((cleanOracle.result?.client?.stderr || '').slice(0, 120))}). `
        + 'This release gate requires a logged-in session; see docs/agents/dual-patch-manager/archive-2026-08-05/implementation-acceptance.md. '
        + 'Run in an authenticated environment to exercise it.',
      )
      return
    }
    expect(cleanOracle.result.agent_tool_advertised).toBe(true)
    expect(cleanOracle.result.agent_schema.properties.model.enum).toEqual(['sonnet', 'opus', 'haiku', 'fable'])
    expect(cleanOracle.result.tool_use_received_by_client).toBe(true)
    expect(cleanOracle.result.subagent_request_observed).toBe(false)

    for (const implementation of ['javascript', 'python']) {
      const root = await mkdtemp(path.join(os.tmpdir(), `unbun-runtime-${implementation}-`))
      temporaryRoots.push(root)
      const binary = path.join(root, 'claude')
      await copyFile(cleanFixture, binary)
      const originalBytes = await readFile(binary)
      const store = path.join(root, 'store')
      const patched = await writeWithPublicCli(implementation, binary, store)
      expect(patched.results).toEqual([
        expect.objectContaining({ applied: ['agent-model'], edits: 1 }),
      ])

      const oracle = await runOracle(binary, implementation, path.join(root, 'oracle'))
      expect(oracle.host).toBe('127.0.0.1')
      expect(oracle.port).toBeGreaterThan(0)
      expect(oracle.result.client.timed_out).toBe(false)
      expect(oracle.result.agent_tool_advertised).toBe(true)
      expect(oracle.result.agent_schema.properties.model).toMatchObject({ type: 'string' })
      expect(oracle.result.agent_schema.properties.model.enum).toBeUndefined()
      expect(oracle.result.tool_use_received_by_client).toBe(true)
      expect(oracle.result.subagent_request_observed).toBe(true)
      expect(oracle.result.subagent_requests[0].body.model).toBe('gpt-5.5')
      expect(oracle.result.binary_state).toMatchObject({
        bytecode_markers: 5,
        source_markers: 0,
        clean_agent_model_sites: 0,
        patched_agent_model_sites: 1,
      })

      const reverted = await writeWithPublicCli(implementation, binary, store, 'revert')
      expect(reverted.results).toEqual([
        expect.objectContaining({ applied: [], edits: 1 }),
      ])
      expect(await readFile(binary)).toEqual(originalBytes)

      const revertedOracle = await runOracle(binary, `${implementation}-reverted`, path.join(root, 'oracle-reverted'))
      expect(revertedOracle.result.agent_schema.properties.model.enum).toEqual(['sonnet', 'opus', 'haiku', 'fable'])
      expect(revertedOracle.result.subagent_request_observed).toBe(false)
      expect(revertedOracle.result.binary_state).toMatchObject({
        bytecode_markers: 5,
        source_markers: 0,
        clean_agent_model_sites: 1,
        patched_agent_model_sites: 0,
      })
    }

    const sourceAfter = { hash: await sha256(cleanFixture), stat: await stat(cleanFixture, { bigint: true }) }
    expect(sourceAfter.hash).toBe(sourceBefore.hash)
    expect(sourceAfter.stat.mtimeNs).toBe(sourceBefore.stat.mtimeNs)
    expect(sourceAfter.stat.size).toBe(sourceBefore.stat.size)
  }, 180_000)
})