/**
 * Where the app runs (review finding DC-005), set with APP_ENV. Each environment knows
 * whether real money may move in it: production only ever takes real payments, and every
 * other environment only ever takes simulated ones (lib/domain/card-payments.ts).
 *
 * - development: a developer's machine.
 * - staging: a deployment for checking a release before it reaches production.
 * - demo: a public demonstration of the app.
 * - production: real customers and real money.
 */
export const APP_ENVS = ["development", "staging", "demo", "production"] as const
export type AppEnv = (typeof APP_ENVS)[number]

/**
 * The environment APP_ENV names. Unset, a production build is production and anything
 * else is development. A name that isn't an environment counts as production, the
 * strictest; env() reports it as invalid.
 */
export function resolveAppEnv(vars: { APP_ENV?: string; NODE_ENV?: string }): AppEnv {
  if (vars.APP_ENV === undefined) return vars.NODE_ENV === "production" ? "production" : "development"
  return APP_ENVS.find((name) => name === vars.APP_ENV) ?? "production"
}

/**
 * Whether demo data may be written where these variables point. Its logins share a
 * published password, so never in production by either measure: a production build
 * refuses it whatever APP_ENV says, since accounts written while it was misconfigured
 * would outlive the fix.
 */
export function allowsDemoData(vars: { APP_ENV?: string; NODE_ENV?: string }): boolean {
  return vars.NODE_ENV !== "production" && resolveAppEnv(vars) !== "production"
}

/** How a deployment that isn't production introduces itself on every page, so nobody takes it for the real service. */
export function deploymentLabel(appEnv: AppEnv): string | null {
  switch (appEnv) {
    case "staging":
      return "Staging site"
    case "demo":
      return "Demo site"
    default:
      return null
  }
}
