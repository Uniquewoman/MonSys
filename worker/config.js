// Builds the same shaped config object src/config.js exposes, but from a
// Worker's per-request `env` instead of process.env loaded once at startup —
// there is no startup in the Workers model, every request gets a fresh env.
export function buildConfig(env) {
  return {
    supabaseUrl: (env.SUPABASE_URL || '').replace(/\/+$/, ''),
    supabaseServiceKey: env.SUPABASE_SERVICE_KEY || '',
    publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),

    resendApiKey: env.RESEND_API_KEY || '',
    resendFromAddress: env.RESEND_FROM_ADDRESS || 'MonSys <alerts@monsys.auniquedeveloper.com>',

    telegramBotToken: env.TELEGRAM_BOT_TOKEN || '',

    openaiApiKey: env.OPENAI_API_KEY || '',
    openaiModel: env.OPENAI_MODEL || 'gpt-5.1',
    anthropicApiKey: env.ANTHROPIC_API_KEY || '',
    anthropicModel: env.ANTHROPIC_MODEL || 'claude-sonnet-5',
    openrouterApiKey: env.OPENROUTER_API_KEY || '',
    openrouterModel: env.OPENROUTER_MODEL || 'anthropic/claude-sonnet-5',

    freeMonthlyTokens: env.FREE_MONTHLY_TOKENS ? Number(env.FREE_MONTHLY_TOKENS) : 50000,
    proMonthlyTokens: env.PRO_MONTHLY_TOKENS ? Number(env.PRO_MONTHLY_TOKENS) : 1000000,

    checkRetentionHours: env.CHECK_RETENTION_HOURS ? Number(env.CHECK_RETENTION_HOURS) : 24,
    agentToken: env.AGENT_TOKEN || '',

    // Raw env, for the one place that needs an arbitrary caller-named
    // variable rather than one of the fixed fields above: a node's monitor
    // headers can reference `{{SOME_SECRET}}` to pull a credential from an
    // env var instead of storing it in the database — see checker.js.
    raw: env
  };
}
