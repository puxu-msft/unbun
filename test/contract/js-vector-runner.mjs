import { readFile } from 'node:fs/promises'


function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortValue(value[key])]),
    )
  }
  return value
}

const CLAUDE_V1_GRAPH = Object.freeze({
  order: Object.freeze(['source-exec', 'agent-model', 'channels']),
  requires: Object.freeze({
    'source-exec': Object.freeze([]),
    'agent-model': Object.freeze(['source-exec']),
    channels: Object.freeze(['source-exec']),
  }),
})

function contractGraph(document) {
  const order = document.registry_order
  const requires = document.requires
  if (!Array.isArray(order) || !requires || typeof requires !== 'object' || Array.isArray(requires)) {
    throw new TypeError('contract graph requires registry_order and requires')
  }
  if (new Set(order).size !== order.length || Object.keys(requires).length !== order.length) {
    throw new Error('contract graph names must be unique and complete')
  }
  for (const name of order) {
    if (!Array.isArray(requires[name])) throw new TypeError(`requires.${name} must be an array`)
  }
  return { order, requires }
}

function closeRequest(requestSet, graph) {
  if (!Array.isArray(requestSet)) throw new TypeError('request_set must be an array')
  const selected = new Set()
  function add(feature) {
    if (!graph.order.includes(feature)) throw new Error(`unknown feature: ${feature}`)
    if (selected.has(feature)) return
    for (const dependency of graph.requires[feature]) add(dependency)
    selected.add(feature)
  }
  for (const feature of requestSet) add(feature)
  return graph.order.filter((feature) => selected.has(feature))
}

function requestSets(requests, graph) {
  if (!Array.isArray(requests)) throw new TypeError('requests must be an array')
  return requests.map((requestSet) => ({
    request_set: requestSet,
    closed_set: closeRequest(requestSet, graph),
  }))
}

function evaluateVector(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new TypeError('vector root must be an object')
  }
  const common = {
    feature_contract: 'claude-v1',
    implementation: 'js',
    runner_role: 'read-only-contract',
  }
  if (Array.isArray(document.requests) && Array.isArray(document.registry_order)) {
    return {
      ...common,
      kind: 'dependency-closure',
      request_sets: requestSets(document.requests, contractGraph(document)),
    }
  }
  if (document.algorithm === 'claude-v1-exact-replay' && Array.isArray(document.targets)) {
    return {
      ...common,
      kind: 'lineage-targets',
      algorithm: document.algorithm,
      baseline: document.baseline ?? null,
      cases: document.cases ?? null,
      targets: requestSets(document.targets, CLAUDE_V1_GRAPH),
    }
  }
  return {
    ...common,
    kind: 'contract-vector',
    document,
  }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').trim()
}

try {
  const vectorPath = await readStdin()
  if (!vectorPath) throw new Error('stdin must contain a vector path')
  const document = JSON.parse(await readFile(vectorPath, 'utf8'))
  process.stdout.write(`${JSON.stringify(sortValue(evaluateVector(document)))}\n`)
} catch (error) {
  process.stderr.write(`js-vector-runner: ${error.message}\n`)
  process.exitCode = 1
}