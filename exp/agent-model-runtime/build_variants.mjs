// Build temporary copies of a Claude binary for the current-build agent-model runtime oracle, using the repository's own feature implementations.
// Usage: bun exp/agent-model-runtime/build_variants.mjs <clean-binary> <output-directory>
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { agentModelFeature, sourceExecFeature } from '../../lib/patch/targets/claude/index.mjs'

const [source, output] = process.argv.slice(2)
if (!source || !output) throw new Error('usage: build_variants.mjs <clean-binary> <output-directory>')
mkdirSync(output, { recursive: true })
const clean = readFileSync(source)
for (const [name, feature] of [['source-exec', sourceExecFeature], ['agent-model', agentModelFeature]]) {
  const state = feature.detect(clean).state
  if (state !== 'clean') throw new Error(`${name} is ${state} on ${source}; the oracle needs a clean original`)
}
const agentOnly = agentModelFeature.apply(clean).bytes
const both = agentModelFeature.apply(sourceExecFeature.apply(clean).bytes).bytes
const variants = { clean, 'agent-model': agentOnly, 'source-exec+agent-model': both }
const manifest = {}
for (const [name, bytes] of Object.entries(variants)) {
  const file = path.join(output, name)
  writeFileSync(file, bytes)
  chmodSync(file, 0o755)
  manifest[name] = {
    path: file,
    'source-exec': sourceExecFeature.detect(bytes).state,
    'agent-model': agentModelFeature.detect(bytes).state,
  }
}
writeFileSync(path.join(output, 'variants.json'), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(JSON.stringify(manifest))
