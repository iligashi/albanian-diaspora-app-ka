import "server-only"
import { z } from "zod"
import { APP_ENVS, resolveAppEnv, type AppEnv } from "./domain/app-env"
import { FeatureConfigError, parseFeatures } from "./domain/features"
import { DEFAULT_JOB_INTERVAL_MINUTES } from "./domain/job-health"

const schema = z.object({
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required (use \"memory\" for an in-memory dev database)"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  NEXT_PUBLIC_APP_URL: z.string().url().default("http://localhost:3000"),
  PAYMENT_PROVIDER: z.enum(["test"]).default("test"),
  /**
   * Where the app runs: development, staging, demo or production (lib/domain/app-env.ts).
   * Unset, a production build is production, where card payments need a provider that
   * moves real money and no setting allows the test provider (review finding DC-005).
   */
  APP_ENV: z.enum(APP_ENVS).optional(),
  /**
   * Signs the test provider's webhooks (/api/webhooks/test). Leave unset to refuse them.
   * Only accepted where the app takes test payments, never in production.
   */
  TEST_WEBHOOK_SECRET: z.string().min(32, "TEST_WEBHOOK_SECRET must be at least 32 characters").optional(),
  /**
   * Encrypts two-step sign-in secrets and keys recovery-code hashes (lib/auth/mfa-crypto.ts).
   * Unset, keys are derived from SESSION_SECRET; set it so rotating SESSION_SECRET doesn't
   * lock out everyone with two-step sign-in. Secrets made before it was set keep working.
   */
  MFA_KEY: z.string().min(32, "MFA_KEY must be at least 32 characters").optional(),
  /**
   * Keys the audit log's hash chain (lib/services/audit.ts), so someone who can write to the
   * database can't rewrite history without it showing. Unset, a key derived from SESSION_SECRET
   * is used; set it so rotating SESSION_SECRET doesn't make older entries unverifiable.
   */
  AUDIT_KEY: z.string().min(32, "AUDIT_KEY must be at least 32 characters").optional(),
  /** Lowest level written to the logs (lib/log.ts): debug, info (default), warn or error. */
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional(),
  /** Protects /api/cron/daily (recurring plans, reminders). Leave unset to disable the endpoint. */
  CRON_SECRET: z.string().min(24, "CRON_SECRET must be at least 24 characters").optional(),
  /**
   * How often the scheduler calls /api/cron/daily. The job counts as late (/api/health/jobs
   * answers 503) once no run has started for two intervals plus 15 minutes.
   */
  CRON_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(1440).default(DEFAULT_JOB_INTERVAL_MINUTES),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  /** Capabilities beyond gift delivery, e.g. "bills,bookings" or "all". Empty means the gift-only pilot. */
  FEATURES: z
    .string()
    .optional()
    .transform((value, ctx) => {
      try {
        return parseFeatures(value)
      } catch (error) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: error instanceof FeatureConfigError ? error.message : "Invalid FEATURES" })
        return z.NEVER
      }
    }),
})

export type Env = Omit<z.infer<typeof schema>, "APP_ENV"> & { APP_ENV: AppEnv }

let cached: Env | null = null

/**
 * Validated server environment. Read lazily so `next build` does not need secrets,
 * but the first request fails loudly when configuration is missing.
 */
export function env(): Env {
  if (cached) return cached
  const parsed = schema.safeParse(process.env)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n")
    throw new Error(`Invalid environment configuration:\n${issues}\nSee .env.example.`)
  }
  if (parsed.data.NODE_ENV === "production" && parsed.data.MONGODB_URI === "memory") {
    throw new Error("MONGODB_URI=memory is for local development only.")
  }
  const APP_ENV = resolveAppEnv(parsed.data)
  if (parsed.data.NODE_ENV === "production" && APP_ENV === "development") {
    throw new Error("APP_ENV=development is for local development only: a deployment is staging, demo or production.")
  }
  cached = { ...parsed.data, APP_ENV }
  return cached
}

/**
 * Where the app runs, read without the rest of env(): the root layout reads it while
 * `next build` prerenders pages, where the app's secrets needn't be set. env() reports
 * an invalid APP_ENV; here it counts as production.
 */
export function appEnv(): AppEnv {
  return resolveAppEnv(process.env)
}

/** For tests that change the environment: the next env() call reads it again. */
export function resetEnvForTests() {
  cached = null
}
