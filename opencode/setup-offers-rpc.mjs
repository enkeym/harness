const text = { type: "string" }
const flag = { type: "boolean" }
const object = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false
})

export default {
  id: "harness.setup",
  methods: {
    claim: {
      input: object({}),
      output: object({
        impactMap: flag,
        models: { type: "array", items: object({ title: text, value: text }) }
      })
    },
    saveModel: {
      input: object({ value: text }),
      output: object({ saved: flag })
    }
  },
  events: {}
}
