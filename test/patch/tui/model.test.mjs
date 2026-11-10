import { describe, expect, test } from 'bun:test'

import {
  createTuiState,
  planTargets,
  toggleAllVisible,
  toggleRow,
  visibleRows,
} from '../../../lib/patch/tui/model.mjs'
import { CLAUDE_FEATURE_NAMES, featureObservations } from '../claude-fixtures.mjs'

const binaries = [
  {
    path: '/opt/claude/stable',
    version: '2.1.217',
    hasBaseline: true,
    entryDigest: 'stable-entry',
    features: {
      ...featureObservations(),
      'agent-model': { state: 'patched' },
      channels: { state: 'mixed' },
    },
  },
  {
    path: '/srv/claude/canary',
    version: '2.1.218',
    hasBaseline: false,
    entryDigest: 'canary-entry',
    features: {
      ...featureObservations('unsupported'),
      'agent-model': { state: 'clean' },
    },
  },
]

describe('TUI target model', () => {
  test('groups rows by binary and filters by path or feature without dropping hidden targets', () => {
    const state = createTuiState(binaries)
    expect(state.groups).toHaveLength(2)
    expect(state.groups[0].rows.map((row) => [row.feature, row.target])).toEqual(
      CLAUDE_FEATURE_NAMES.map((feature) => [feature, ['agent-model', 'channels'].includes(feature)]),
    )

    expect(visibleRows(state, 'stable source').map((row) => row.feature)).toEqual(['source-exec'])
    expect(visibleRows(state, 'channels').map((row) => row.path)).toEqual(['/opt/claude/stable', '/srv/claude/canary'])
    expect(planTargets(state)).toEqual([
      {
        binary: '/opt/claude/stable',
        targetFeatures: ['source-exec', 'agent-model', 'channels'],
        entryDigest: 'stable-entry',
        kind: 'replay-mixed',
      },
    ])
  })

  test('space ignores unsupported and a only changes visible actionable rows', () => {
    let state = createTuiState(binaries)
    const unsupported = visibleRows(state, 'canary source')[0]
    expect(toggleRow(state, unsupported.id)).toBe(state)

    state = toggleAllVisible(state, 'agent-model')
    expect(planTargets(state)).toEqual([
      {
        binary: '/opt/claude/stable',
        targetFeatures: ['source-exec', 'agent-model', 'channels'],
        entryDigest: 'stable-entry',
        kind: 'replay-mixed',
      },
      {
        binary: '/srv/claude/canary',
        targetFeatures: ['source-exec', 'agent-model'],
        entryDigest: 'canary-entry',
        kind: 'patch',
      },
    ])
  })

  test('every source-level feature submits a target set closed over source-exec', () => {
    const clean = createTuiState([{ ...binaries[0], features: featureObservations() }])
    const agent = toggleRow(clean, '0:agent-model')
    expect(planTargets(agent)[0].targetFeatures).toEqual(['source-exec', 'agent-model'])

    const channels = toggleRow(clean, '0:channels')
    expect(planTargets(channels)[0].targetFeatures).toEqual(['source-exec', 'channels'])

    expect(visibleRows(clean, 'worktree admission').map((row) => row.feature)).toEqual(['worktree-admission'])
    const worktree = toggleRow(clean, '0:worktree-admission')
    expect(planTargets(worktree)[0].targetFeatures).toEqual(['source-exec', 'worktree-admission'])
  })
})