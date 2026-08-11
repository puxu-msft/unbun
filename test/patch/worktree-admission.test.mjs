import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { worktreeAdmissionFeature } from '../../lib/patch/targets/claude/worktree-admission.mjs'

const ROOT = path.resolve(import.meta.dir, '../..')
const VECTOR_ROOT = path.join(ROOT, 'contract', 'vectors', 'worktree-admission-v1', 'fixtures')
const input = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'input.json'), 'utf8'))
const expected = JSON.parse(readFileSync(path.join(VECTOR_ROOT, 'expected.json'), 'utf8'))
const FILLER = ';xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx;'

function corpus(states = {}) {
  return Buffer.from([
    input.name_empty[states.name_empty ?? 'clean'],
    input.managed_root[states.managed_root ?? 'clean'],
    input.managed[states.managed ?? 'clean'],
    input.permission[states.permission ?? 'clean'],
    input.tool_prompt[states.tool_prompt ?? 'clean'],
    ...(states.git_redirect === 'absent' ? [] : [input.git_redirect[states.git_redirect ?? 'clean']]),
    input.shell_exec[states.shell_exec ?? 'clean'],
  ].join(FILLER), 'latin1')
}

function projection(bytes) {
  const status = worktreeAdmissionFeature.detect(bytes)
  return {
    state: status.state,
    sites: status.sites,
    code: status.code,
    substates: worktreeAdmissionFeature.observe_substates(bytes).map(({ id, state }) => [id, state]),
  }
}

describe('worktree-admission feature', () => {
  test('exposes the frozen reversible source-exec-dependent metadata', () => {
    expect({
      name: worktreeAdmissionFeature.name,
      title: worktreeAdmissionFeature.title,
      description: worktreeAdmissionFeature.description,
      requires: worktreeAdmissionFeature.requires,
      reversible: worktreeAdmissionFeature.reversible,
    }).toEqual(expected.metadata)
    expect(worktreeAdmissionFeature.sites).toEqual([
      { kind: 'name-empty-normalization', essential: true },
      { kind: 'managed-root-fallback', essential: true },
      { kind: 'managed-location', essential: true },
      { kind: 'permission-auto-allow', essential: true },
      { kind: 'tool-prompt', essential: true },
      { kind: 'git-explicit-target', essential: false },
      { kind: 'shell-exec-git-guard', essential: true },
    ])
  })

  test('classifies clean, patched, and mixed states with stable substates', () => {
    expect(projection(corpus())).toMatchObject(expected.clean)
    expect(projection(corpus({ name_empty: 'patched', managed_root: 'patched', managed: 'patched', permission: 'patched', tool_prompt: 'patched', git_redirect: 'patched', shell_exec: 'patched' }))).toMatchObject(expected.patched)
    expect(projection(corpus({ managed: 'patched' }))).toMatchObject(expected.mixed)
    expect(projection(corpus({ git_redirect: 'absent' }))).toMatchObject(expected.optional_absent)
  })

  test('fails closed when any essential grammar is unaudited', () => {
    for (const [kind, value] of Object.entries(input.unknown)) {
      const key = kind === 'tool_prompt' ? 'tool_prompt' : kind
      const clean = corpus()
      const anchor = Buffer.from(input[key].clean, 'latin1')
      const unknown = Buffer.from(value, 'latin1')
      const bytes = Buffer.concat([clean.subarray(0, clean.indexOf(anchor)), unknown, clean.subarray(clean.indexOf(anchor) + anchor.length)])
      expect(worktreeAdmissionFeature.detect(bytes)).toMatchObject(expected.unknown)
      expect(() => worktreeAdmissionFeature.apply(bytes)).toThrow('worktree_admission_variant_unsupported')
    }
  })

  test('normalizes only the whole empty optional name while retaining non-empty guards', () => {
    const applied = worktreeAdmissionFeature.apply(corpus())
    const text = applied.bytes.toString('latin1')
    expect(text).toContain('e&&!nameRx.test(segment)')
    expect(text).toContain('segment=="."||segment==".."')
    expect(text).toContain('replace(/\\.+$/,"")==".git"')
    expect(text).not.toContain('if(!nameRx.test(segment))')
  })

  test('allows explicit Git targeting while retaining the rest of the isolation guard', () => {
    const text = worktreeAdmissionFeature.apply(corpus()).bytes.toString('latin1')
    expect(text).toContain('for(let{flag:G,dir:V}of targets)if(chk(r,r))return reject')
    expect(text).not.toContain('if(chk(V,r))return reject')
    expect(text).toContain('redirects git to the shared checkout via ${G}')
  })

  // 被覆盖的是 `if(<verdict>)` 里的标识符，它在 patched 态下已不可读；reverse 之所以仍能逐字节还原，是因为解析器从紧邻且从不被改写的 `let <verdict>=r==="bash"?` 声明恢复该名字。
  test('neutralizes the shell-exec verdict while keeping the parser call and its declaration', () => {
    const text = worktreeAdmissionFeature.apply(corpus()).bytes.toString('latin1')
    expect(text).toContain('let vd=r==="bash"?chk(pc=await prs(e),cw,rt):null;if(!1)return log(')
    expect(text).not.toContain(':null;if(vd)')
    expect(text).toContain('[worktree] blocked shell exec: command redirects git into the shared checkout')
  })

  test('applies idempotently and reverses byte exactly', () => {
    const clean = corpus()
    const applied = worktreeAdmissionFeature.apply(clean)
    expect(applied.edits).toBe(7)
    expect(applied.bytes.length).toBe(clean.length)
    expect(projection(applied.bytes)).toMatchObject(expected.patched)
    expect(worktreeAdmissionFeature.apply(applied.bytes).edits).toBe(0)
    const reversed = worktreeAdmissionFeature.reverse(applied.bytes)
    expect(reversed.edits).toBe(7)
    expect(reversed.bytes).toEqual(clean)
  })

  test('windowed detection is identical to full detection', () => {
    const bytes = Buffer.concat([Buffer.alloc(20_000, 0x78), corpus({ permission: 'patched' }), Buffer.alloc(20_000, 0x79)])
    const windows = worktreeAdmissionFeature.probe_windows({
      size: bytes.length,
      slice(offset, length) { return bytes.subarray(offset, offset + length) },
    })
    expect(windows.length).toBeGreaterThan(0)
    const sliced = windows.map(([start, end]) => ({ offset: start, bytes: bytes.subarray(start, end) }))
    const full = projection(bytes)
    const windowed = worktreeAdmissionFeature.detect_windows(sliced)
    expect(windowed.state).toBe(full.state)
    expect(windowed.sites).toEqual(worktreeAdmissionFeature.observe_substates(bytes).map((site) => site.offset))
    expect(worktreeAdmissionFeature.observe_substates(bytes).map((site) => [site.id, site.state])).toEqual(full.substates)
  })
})
