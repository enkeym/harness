export const deepseekModels = {
  flash: { providerID: "deepseek", id: "deepseek-flash" },
  pro: { providerID: "deepseek", id: "deepseek-v4-pro" }
}

const matchesModel = (model, expected) =>
  model?.providerID === expected.providerID && model.id === expected.id

export function applyDeepSeekBudget(model) {
  if (matchesModel(model, deepseekModels.pro)) model.enabled = false
  else if (matchesModel(model, deepseekModels.flash))
    model.limit.output = Math.min(model.limit.output, 2048)
}

export const deepseekBudgetFallback = model =>
  matchesModel(model, deepseekModels.pro) ? deepseekModels.flash : null
