export const qwenOAuthUrl = () =>
  process.env.QWEN_OAUTH_BASE_URL || "https://auth.qwen.ai/api/oauth"

export const qwenApiUrl = () =>
  process.env.QWEN_API_BASE_URL || "https://api.qwen.ai/compatible-mode/v1"

export const deepseekBalanceUrl = () =>
  process.env.DEEPSEEK_BALANCE_URL || "https://api.deepseek.com/user/balance"
