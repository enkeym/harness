export default {
  id: "harness.notify",
  methods: {},
  events: {
    warning: {
      schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          message: { type: "string" }
        },
        required: ["title", "message"],
        additionalProperties: false
      }
    }
  }
}
