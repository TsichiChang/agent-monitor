// A synchronous hook has 50 ms including startup. Compile once during npm ci.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import Ajv, { _ } from 'ajv/dist/2020.js'
import standalone from 'ajv/dist/standalone/index.js'
import addFormats from 'ajv-formats'

const dir = new URL('../schemas/v1/', import.meta.url)
const ajv = new Ajv({ code: { source: true }, inlineRefs: false, strictTypes: false })
addFormats(ajv)
// JSON Schema counts code points. The v1 wire contract budgets UTF-8 bytes.
ajv.addKeyword({
  keyword: 'maxBytes', type: 'string', schemaType: 'number',
  code(context) {
    context.fail(_`Buffer.byteLength(${context.data}) > ${context.schema}`)
  },
})
const schemas = {}
for (const file of readdirSync(dir).filter(name => name.endsWith('.schema.json'))) {
  const schema = JSON.parse(readFileSync(new URL(file, dir), 'utf8'), (key, value) => {
    if (value?.maxLength) value.maxBytes = value.maxLength
    return value
  })
  schemas[file.split('.')[0]] = schema
  ajv.addSchema(schema, file)
}

// Derive the payload allowlist from the same discriminators as the validator.
const common = schemas.common.$defs
const fields = definition => Object.keys(definition.properties)
const payloads = { 'state.snapshot': fields(schemas['state-snapshot'].$defs.StateSnapshotPayload) }
for (const name of ['semantic-events', 'adapter-events']) {
  const { $defs } = schemas[name]
  for (const [key, def] of Object.entries($defs)) {
    if (!key.endsWith('Frame')) continue
    payloads[def.properties.type.const] = fields($defs[def.properties.payload.$ref.split('/').at(-1)])
  }
}

const catalog = {
  envelope: [...fields(schemas.envelope.$defs.EnvelopeBase).filter(k => k !== 'ext'), 'instance_id'],
  payloads,
  reasons: common.CanonicalStateReason.enum,
  objects: {
    metadata: fields(common.InstanceMetadata),
    process: fields(common.ProcessFingerprint),
    topology: fields(common.TopologyInfo),
    pending_blockers: fields(common.PendingBlocker),
    background_tasks: fields(common.BackgroundTask),
  },
}
const validators = standalone(ajv, {
  validFrame: 'frame.schema.json',
  validReadModel: 'read-model.schema.json',
})
writeFileSync(new URL('../src/validators.cjs', import.meta.url),
  validators + '\nexports.catalog = ' + JSON.stringify(catalog) + '\n')
