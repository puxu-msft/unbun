import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { PUBLIC_CLI_BOUNDARIES, runCli } from './cli-harness.mjs'
import { statesWith } from './claude-fixtures.mjs'

const repositoryRoot = path.resolve(import.meta.dir, '../..')
const goldenPath = path.join(repositoryRoot, 'contract/golden/claude-v2/synthetic-clean.bin')
const temporaryRoots = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(label) {
  const root = await mkdtemp(path.join(os.tmpdir(), `unbun-cli-${label}-`))
  temporaryRoots.push(root)
  const binary = path.join(root, 'claude')
  const original = await readFile(goldenPath)
  await writeFile(binary, original, { mode: 0o751 })
  return { root, binary, original, store: path.join(root, 'store') }
}

function commandArgs(implementation, action, binary, features = []) {
  if (action === 'status') {
    return implementation === 'javascript'
      ? ['status', '--binary', binary, '--json']
      : ['--check', '--binary', binary, '--json']
  }
  return [action, '--binary', binary, ...features.flatMap((feature) => ['--feature', feature]), '--json']
}

async function invoke(implementation, context, action, features = []) {
  const result = await runCli(PUBLIC_CLI_BOUNDARIES[implementation], {
    args: commandArgs(implementation, action, context.binary, features),
    env: { UNBUN_CC_STORE: context.store },
  })
  expect(result.exitCode, result.stderr).toBe(0)
  return result.output
}

function singleStatus(output) {
  return Array.isArray(output) ? output[0] : output
}

function states(status) {
  return Object.fromEntries(Object.entries(status.features).map(([slug, feature]) => [slug, feature.state]))
}

function expectWrite(envelope, { action, applied, edits }) {
  expect(envelope).toMatchObject({
    schema_version: 1,
    success: true,
    exit_code: 0,
    action,
    results: [{ applied, edits, resigned: false }],
    errors: [],
  })
}

async function expectStatus(implementation, context, expected, { hasBaseline = true } = {}) {
  const status = singleStatus(await invoke(implementation, context, 'status'))
  expect(status.has_baseline).toBe(hasBaseline)
  expect(states(status)).toEqual(expected)
  for (const feature of Object.values(status.features)) {
    expect(feature.substates.map((substate) => substate.state)).toEqual(
      Array(feature.sites).fill(feature.state),
    )
  }
  return status
}

describe('alternating public CLIs on one shared store', () => {
  for (const [label, first, second] of [
    ['scenario A', 'javascript', 'python'],
    ['scenario B', 'python', 'javascript'],
  ]) {
    test(`${label}: both CLIs patch all feature families, then alternate reverts`, async () => {
      const context = await fixture(label.replace(' ', '-').toLowerCase())

      const channels = await invoke(first, context, 'patch', ['channels'])
      expectWrite(channels, {
        action: 'patch',
        applied: ['source-exec', 'channels'],
        edits: 9,
      })
      await expectStatus(second, context, statesWith({
        'source-exec': 'patched',
        channels: 'patched',
      }))

      const retention = await invoke(second, context, 'patch', ['agent-model', 'session-gc', 'draft-retention', 'worktree-admission'])
      expectWrite(retention, {
        action: 'patch',
        applied: ['source-exec', 'agent-model', 'channels', 'session-gc', 'draft-retention', 'worktree-admission'],
        edits: 12,
      })
      await expectStatus(first, context, statesWith({
        'source-exec': 'patched',
        'agent-model': 'patched',
        channels: 'patched',
        'session-gc': 'patched',
        'draft-retention': 'patched',
        'worktree-admission': 'patched',
      }))

      const agentOnly = await invoke(first, context, 'revert', ['channels', 'session-gc', 'draft-retention', 'worktree-admission'])
      expectWrite(agentOnly, {
        action: 'revert',
        applied: ['source-exec', 'agent-model'],
        edits: 15,
      })
      // agent-model 依赖 source-exec，所以它留在 patched：tag 仍是 `@source__`。
      await expectStatus(second, context, statesWith({ 'source-exec': 'patched', 'agent-model': 'patched' }))
      expect((await readFile(context.binary)).toString('latin1')).not.toContain('@bytecode')

      const clean = await invoke(second, context, 'revert')
      expectWrite(clean, { action: 'revert', applied: [], edits: 6 })
      await expectStatus(first, context, statesWith())
      expect(await readFile(context.binary)).toEqual(context.original)
    }, 30_000)
  }
})