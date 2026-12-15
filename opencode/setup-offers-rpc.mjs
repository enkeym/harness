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
    claimImpactMap: {
      input: object({}),
      output: object({ impactMap: flag })
    },
    claimModel: {
      input: object({}),
      output: object({
        models: { type: "array", items: object({ title: text, value: text }) }
      })
    },
    saveModel: {
      input: object({ value: text }),
      output: object({ saved: flag, applied: flag })
    }
  },
  events: {}
}
