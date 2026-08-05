import {afterEach, expect, test} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {trackedFiles} from '../scripts/lib/repository-roster.mjs'
import {runLongTermChecks} from '../scripts/check-docs.mjs'
import {runMigrationChecks} from '../scripts/check-doc-migration.mjs'
import {stageExact} from '../scripts/stage-exact.mjs'
import {commitExact} from '../scripts/commit-exact.mjs'

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
})

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'unbun-doc-gate-'))
  roots.push(root)
  mkdirSync(path.join(root, 'docs', 'agents', 'topic', 'archive-2026-08-05'), {recursive: true})
  mkdirSync(path.join(root, 'exp', 'probe'), {recursive: true})
  writeFileSync(path.join(root, 'README.md'), '# Project\n\n[Docs](docs/README.md)\n')
  writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n\n[Architecture](architecture.md)\n\n[Topic](agents/topic/README.md)\n')
  writeFileSync(path.join(root, 'docs', 'architecture.md'), '# Architecture\n\n## Current\n\nCurrent.\n')
  writeFileSync(path.join(root, 'docs', 'agents', 'topic', 'README.md'), '# Topic\n\n[Archive](archive-2026-08-05/README.md)\n')
  writeFileSync(path.join(root, 'docs', 'agents', 'topic', 'archive-2026-08-05', 'README.md'), '# Archive\n\n[Report](report.md)\n')
  writeFileSync(path.join(root, 'docs', 'agents', 'topic', 'archive-2026-08-05', 'report.md'), '# Report\n')
  writeFileSync(path.join(root, 'exp', 'probe', 'run.mjs'), 'export const ok = true\n')
  execFileSync('git', ['init', '-q'], {cwd: root})
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], {cwd: root})
  execFileSync('git', ['config', 'user.name', 'Test'], {cwd: root})
  execFileSync('git', ['add', '--', '.'], {cwd: root})
  execFileSync('git', ['commit', '-qm', 'fixture'], {cwd: root})
  const roster = execFileSync('git', ['ls-files'], {cwd: root, encoding: 'utf8'}).trim().split('\n')
  writeFileSync(path.join(root, 'roster.json'), `${JSON.stringify({files: roster}, null, 2)}\n`)
  return root
}

test('repository roster supports worktree, index, and archive modes', () => {
  const root = fixture()
  const rosterPath = path.join(root, 'roster.json')
  expect(trackedFiles({root, mode: 'worktree', rosterPath})).toContain('README.md')
  writeFileSync(path.join(root, 'new.md'), '# New\n')
  execFileSync('git', ['add', '--', 'new.md'], {cwd: root})
  expect(trackedFiles({root, mode: 'index', rosterPath})).toContain('new.md')
  rmSync(path.join(root, '.git'), {recursive: true})
  expect(trackedFiles({root, mode: 'archive', rosterPath})).not.toContain('new.md')
})

test('DOC-LINK-001 rejects retired Markdown destinations but permits provenance text', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n\nOriginal path: docs/ARCHITECTURE.md\n\n[Old](ARCHITECTURE.md)\n')
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: ['docs/ARCHITECTURE.md']})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-LINK-001')
  expect(rule.errors).toContainEqual(expect.objectContaining({destination: 'docs/ARCHITECTURE.md', reason: 'retired-destination'}))
  expect(rule.errors).not.toContainEqual(expect.objectContaining({reason: 'provenance-text'}))
})

test('DOC-NAV-001 starts only from public entrypoints and enforces navigation distance', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'docs', 'orphan.md'), '# Orphan\n')
  writeFileSync(path.join(root, 'docs', 'README.md'), '# Docs\n\n[Architecture](architecture.md)\n')
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-NAV-001')
  expect(rule.errors).toContainEqual(expect.objectContaining({file: 'docs/orphan.md', reason: 'unreachable-live-document'}))
  expect(rule.errors).toContainEqual(expect.objectContaining({file: 'docs/agents/topic/README.md', reason: 'unreachable-live-document'}))
})

test('DOC-IDX-001 rejects recursive archive member complement drift', () => {
  const root = fixture()
  const nested = path.join(root, 'docs', 'agents', 'topic', 'archive-2026-08-05', 'reviews')
  mkdirSync(nested)
  writeFileSync(path.join(nested, 'extra.md'), '# Extra\n')
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: []})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-IDX-001')
  expect(rule.errors).toContainEqual(expect.objectContaining({member: 'reviews/extra.md', reason: 'unindexed-member'}))
})

test('DOC-ENTRY-001 rejects module entries missing their canonical local README', () => {
  const root = fixture()
  const dispositions = {modules: [{path: 'exp/probe', disposition: 'requires-local-entry', canonical_entry: 'exp/probe/README.md'}]}
  writeFileSync(path.join(root, 'modules.json'), JSON.stringify(dispositions))
  const result = runLongTermChecks({root, mode: 'worktree', retiredPaths: [], moduleDispositionsPath: 'modules.json'})
  const rule = result.rules.find((entry) => entry.rule_id === 'DOC-ENTRY-001')
  expect(rule.hits).toBe(1)
  expect(rule.errors).toContainEqual(expect.objectContaining({path: 'exp/probe', reason: 'required-local-entry-missing'}))
})

test('DOC-ENTRY-001 rejects missing and extra module dispositions against the frozen roster', () => {
  const root = fixture()
  const sourceManifest = {module_directories: [{path: 'exp/probe', entry_status: 'covered-by-local-entry'}]}
  writeFileSync(path.join(root, 'source.json'), JSON.stringify(sourceManifest))
  writeFileSync(path.join(root, 'exp', 'probe', 'README.md'), '# Probe\n\n[Architecture](../../docs/architecture.md)\n\nRun tests to verify behavior; the risk boundary is documented.\n')
  writeFileSync(path.join(root, 'modules.json'), JSON.stringify({modules: []}))
  let result = runLongTermChecks({root, mode: 'worktree', retiredPaths: [], moduleDispositionsPath: 'modules.json', sourceManifestPath: 'source.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-ENTRY-001').errors).toContainEqual(expect.objectContaining({path: 'exp/probe', reason: 'module-disposition-missing'}))
  writeFileSync(path.join(root, 'modules.json'), JSON.stringify({modules: [{path: 'exp/probe', disposition: 'covered-by-local-entry', canonical_entry: 'exp/probe/README.md'}, {path: 'exp/extra', disposition: 'covered-by-local-entry', canonical_entry: 'exp/probe/README.md'}]}))
  result = runLongTermChecks({root, mode: 'worktree', retiredPaths: [], moduleDispositionsPath: 'modules.json', sourceManifestPath: 'source.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-ENTRY-001').errors).toContainEqual(expect.objectContaining({path: 'exp/extra', reason: 'extra-module-disposition'}))
})

test('DOC-ENTRY-001 requires a parent entry to name the covered module', () => {
  const root = fixture()
  const entry = path.join(root, 'docs', 'testing.md')
  const dispositions = {modules: [{path: 'test/fixtures', disposition: 'covered-by-parent-entry', canonical_entry: 'docs/testing.md'}]}
  writeFileSync(entry, '# Testing\n\n[Architecture](architecture.md)\n\nRun tests to verify behavior and document risk boundaries.\n')
  writeFileSync(path.join(root, 'modules.json'), JSON.stringify(dispositions))
  let result = runLongTermChecks({root, mode: 'worktree', retiredPaths: [], moduleDispositionsPath: 'modules.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-ENTRY-001').errors).toContainEqual(expect.objectContaining({path: 'test/fixtures', reason: 'parent-entry-does-not-name-module'}))
  writeFileSync(entry, '# Testing\n\n[Architecture](architecture.md)\n\n`test/fixtures/` 由测试验证；风险边界是不证明真实 runtime。\n')
  result = runLongTermChecks({root, mode: 'worktree', retiredPaths: [], moduleDispositionsPath: 'modules.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-ENTRY-001').errors).not.toContainEqual(expect.objectContaining({path: 'test/fixtures'}))
})

test('DOC-MIG-001 validates document-level dispositions as an exact bijection', () => {
  const root = fixture()
  const sourceManifest = {documents: [{path: 'docs/a.md', headings: []}]}
  writeFileSync(path.join(root, 'source.json'), JSON.stringify(sourceManifest))
  writeFileSync(path.join(root, 'state.json'), JSON.stringify({status: 'active'}))
  writeFileSync(path.join(root, 'disposition.json'), JSON.stringify({entries: []}))
  let result = runMigrationChecks({root, expectStatus: 'active', sourceManifestPath: 'source.json', dispositionPath: 'disposition.json', statePath: 'state.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-MIG-001').errors).toContainEqual(expect.objectContaining({source: 'docs/a.md', reason: 'missing-document-disposition'}))
  writeFileSync(path.join(root, 'disposition.json'), JSON.stringify({entries: [{source: 'docs/a.md', heading_id: null, preservation_mode: 'made-up', target: 'docs/a.md'}, {source: 'docs/extra.md', heading_id: null, preservation_mode: 'rewrite', target: 'docs/extra.md'}]}))
  result = runMigrationChecks({root, expectStatus: 'active', sourceManifestPath: 'source.json', dispositionPath: 'disposition.json', statePath: 'state.json'})
  const errors = result.rules.find((entry) => entry.rule_id === 'DOC-MIG-001').errors
  expect(errors).toContainEqual(expect.objectContaining({source: 'docs/a.md', reason: 'invalid-document-preservation-mode'}))
  expect(errors).toContainEqual(expect.objectContaining({source: 'docs/extra.md', reason: 'extra-document-disposition'}))
})

test('DOC-MIG-001 accepts every preservation mode frozen by the specification', () => {
  const root = fixture()
  const modes = ['verbatim-archive', 'rewrite', 'merge', 'active-agents', 'local-entry', 'memory', 'retire-generated']
  const documents = modes.map((mode, index) => ({path: `docs/${index}.md`, headings: []}))
  const entries = modes.map((preservation_mode, index) => ({source: `docs/${index}.md`, heading_id: null, preservation_mode, target: `docs/${index}.md`}))
  writeFileSync(path.join(root, 'source.json'), JSON.stringify({documents}))
  writeFileSync(path.join(root, 'disposition.json'), JSON.stringify({entries}))
  writeFileSync(path.join(root, 'state.json'), JSON.stringify({status: 'active'}))
  const result = runMigrationChecks({root, expectStatus: 'active', sourceManifestPath: 'source.json', dispositionPath: 'disposition.json', statePath: 'state.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-MIG-001').errors).toEqual([])
})

test('DOC-MIG-001 rejects missing and unknown preservation modes', () => {
  const root = fixture()
  const sourceManifest = {documents: [{path: 'docs/a.md', headings: [{heading_id: 'h1'}]}]}
  writeFileSync(path.join(root, 'source.json'), JSON.stringify(sourceManifest))
  writeFileSync(path.join(root, 'disposition.json'), JSON.stringify({entries: []}))
  writeFileSync(path.join(root, 'state.json'), JSON.stringify({status: 'active'}))
  let result = runMigrationChecks({root, expectStatus: 'active', sourceManifestPath: 'source.json', dispositionPath: 'disposition.json', statePath: 'state.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-MIG-001').errors).toContainEqual(expect.objectContaining({heading_id: 'h1'}))
  writeFileSync(path.join(root, 'disposition.json'), JSON.stringify({entries: [{source: 'docs/a.md', heading_id: 'h1', preservation_mode: 'nonsense-mode', target: 'docs/a.md'}]}))
  result = runMigrationChecks({root, expectStatus: 'active', sourceManifestPath: 'source.json', dispositionPath: 'disposition.json', statePath: 'state.json'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-MIG-001').errors).toContainEqual(expect.objectContaining({reason: 'invalid-preservation-mode'}))
})

test('migration gate rejects unknown machine and improvement terminal dispositions', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'source.json'), JSON.stringify({documents: []}))
  writeFileSync(path.join(root, 'disposition.json'), JSON.stringify({entries: []}))
  writeFileSync(path.join(root, 'state.json'), JSON.stringify({status: 'active'}))
  writeFileSync(path.join(root, 'machine-candidates.json'), JSON.stringify({candidates: [{path: 'data.json'}]}))
  writeFileSync(path.join(root, 'machine-assets.json'), JSON.stringify({assets: [{path: 'data.json', target_disposition: 'made-up', producer: 'p', consumers: [], verification: 'v'}]}))
  writeFileSync(path.join(root, 'improvement-candidates.json'), JSON.stringify({blocks: [{source: 'docs/a.md'}]}))
  writeFileSync(path.join(root, 'improvement-sources.json'), JSON.stringify({sources: [{candidate_id: 'block-00001', disposition: 'non-semantic', terminal_disposition: 'made-up'}]}))
  writeFileSync(path.join(root, 'roadmap.md'), '# Roadmap\n')
  const result = runMigrationChecks({root, expectStatus: 'active', sourceManifestPath: 'source.json', dispositionPath: 'disposition.json', statePath: 'state.json', machineCandidatesPath: 'machine-candidates.json', machineAssetsPath: 'machine-assets.json', improvementCandidatesPath: 'improvement-candidates.json', improvementSourcesPath: 'improvement-sources.json', roadmapPath: 'roadmap.md'})
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-ASSET-001').errors).toContainEqual(expect.objectContaining({reason: 'invalid-machine-asset-disposition'}))
  expect(result.rules.find((entry) => entry.rule_id === 'DOC-ROADMAP-001').errors).toContainEqual(expect.objectContaining({reason: 'invalid-terminal-disposition'}))
})

test('stage-exact rejects paths outside the allowed universe before changing the index', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'docs', 'architecture.md'), '# Changed\n')
  writeFileSync(path.join(root, 'outside.md'), '# Outside\n')
  const manifest = {tasks: {bundle: {required_paths: ['docs/architecture.md'], allowed_paths: ['docs/architecture.md'], exact: true}}}
  writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(manifest))
  expect(() => stageExact({root, task: 'bundle', manifestPath: path.join(root, 'tasks.json'), candidatePaths: ['docs/architecture.md', 'outside.md']})).toThrow('outside allowed_paths')
  expect(execFileSync('git', ['diff', '--cached', '--name-only'], {cwd: root, encoding: 'utf8'})).toBe('')
})

test('stage-exact owns rename, prepared content, and final index validation', () => {
  const root = fixture()
  const contentRoot = path.join(root, '.prepared')
  mkdirSync(path.join(contentRoot, 'docs'), {recursive: true})
  writeFileSync(path.join(contentRoot, 'docs', 'current.md'), '# Current\n')
  writeFileSync(path.join(root, 'docs', 'old.md'), '# Old\n')
  execFileSync('git', ['add', '--', 'docs/old.md'], {cwd: root})
  execFileSync('git', ['commit', '-qm', 'add old'], {cwd: root})
  const taskManifest = {tasks: {bundle: {required_paths: ['docs/old.md', 'docs/current.md'], allowed_paths: ['docs/old.md', 'docs/current.md'], exact: true}}}
  const migrationMap = {fixed_moves: [{task: 'bundle', source: 'docs/old.md', target: 'docs/current.md'}]}
  writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(taskManifest))
  writeFileSync(path.join(root, 'moves.json'), JSON.stringify(migrationMap))
  const result = stageExact({root, task: 'bundle', manifestPath: path.join(root, 'tasks.json'), migrationMapPath: path.join(root, 'moves.json'), contentRoot})
  expect(result.observed_paths).toEqual(['docs/current.md', 'docs/old.md'])
  expect(execFileSync('git', ['show', ':docs/current.md'], {cwd: root, encoding: 'utf8'})).toBe('# Current\n')
})

test('commit-exact rejects index drift and commits the exact staged set', () => {
  const root = fixture()
  writeFileSync(path.join(root, 'docs', 'architecture.md'), '# Changed\n')
  const manifest = {tasks: {bundle: {required_paths: ['docs/architecture.md'], allowed_paths: ['docs/architecture.md'], exact: true}}}
  writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(manifest))
  const staged = stageExact({root, task: 'bundle', manifestPath: path.join(root, 'tasks.json'), candidatePaths: ['docs/architecture.md']})
  writeFileSync(path.join(root, 'README.md'), '# Drift\n')
  execFileSync('git', ['add', '--', 'README.md'], {cwd: root})
  expect(() => commitExact({root, task: 'bundle', manifestPath: path.join(root, 'tasks.json'), message: 'docs: fixture', expectedIndexTree: staged.index_tree})).toThrow()
  execFileSync('git', ['reset', '-q', 'HEAD', '--', 'README.md'], {cwd: root})
  const result = commitExact({root, task: 'bundle', manifestPath: path.join(root, 'tasks.json'), message: 'docs: fixture', expectedIndexTree: staged.index_tree})
  expect(result.paths).toEqual(['docs/architecture.md'])
  expect(execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], {cwd: root, encoding: 'utf8'}).trim()).toBe('docs/architecture.md')
})
