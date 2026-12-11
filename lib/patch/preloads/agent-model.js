// Bun AOT（Claude 2.1.339+）preload 扩展：放开 Agent 工具的 model 参数枚举白名单，并把非白名单模型名透明透传到出站子 agent Messages API 请求。
//
// 兼容模式 1（unbun cc aot unlock + BUN_OPTIONS="--preload=..."）与模式 2（unbun cc aot embed --preload agent-model）。
// 设置 UNBUN_PRELOAD_SENTINEL=1 时向 stderr 输出探针标记供启动验收使用；默认静默。
const ALLOWED_AGENT_MODELS = new Set(['sonnet', 'opus', 'haiku', 'fable'])
const MAX_PENDING = 64
const pendingModels = []

const origParse = JSON.parse
JSON.parse = function unbunPatchedJsonParse(text, ...rest) {
  const value = origParse.call(this, text, ...rest)
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.model === 'string' &&
    typeof value.prompt === 'string' &&
    typeof value.subagent_type === 'string' &&
    !ALLOWED_AGENT_MODELS.has(value.model)
  ) {
    if (pendingModels.length >= MAX_PENDING) pendingModels.shift()
    pendingModels.push({ prompt: value.prompt, model: value.model })
    value.model = 'haiku'
  }
  return value
}

const origStringify = JSON.stringify
JSON.stringify = function unbunPatchedJsonStringify(value, ...rest) {
  let target = value
  if (target && typeof target === 'object' && !Array.isArray(target)) {
    if (Array.isArray(target.tools)) {
      let clonedTools = null
      for (let i = 0; i < target.tools.length; i++) {
        const tool = target.tools[i]
        const modelProp = tool?.name === 'Agent' ? tool?.input_schema?.properties?.model : null
        if (modelProp && Object.prototype.hasOwnProperty.call(modelProp, 'enum')) {
          if (!clonedTools) clonedTools = target.tools.slice()
          const nextModel = { ...modelProp }
          delete nextModel.enum
          clonedTools[i] = {
            ...tool,
            input_schema: {
              ...tool.input_schema,
              properties: { ...tool.input_schema.properties, model: nextModel },
            },
          }
        }
      }
      if (clonedTools) target = { ...target, tools: clonedTools }
    }

    if (typeof target.model === 'string' && Array.isArray(target.messages) && target.messages.length > 0 && pendingModels.length > 0) {
      const firstMessage = origStringify(target.messages[0])
      for (let i = 0; i < pendingModels.length; i++) {
        if (firstMessage.includes(pendingModels[i].prompt)) {
          const [{ model }] = pendingModels.splice(i, 1)
          target = { ...target, model }
          break
        }
      }
    }
  }
  return origStringify.call(this, target, ...rest)
}

if (process.env.UNBUN_PRELOAD_SENTINEL === '1') {
  console.error('__UNBUN_PRELOAD_OK__')
}
