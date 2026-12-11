/**
 * Optional capabilities that are built but not part of the gift-delivery pilot
 * (see docs/product/launch-scope.md). Gift ordering itself is always on.
 *
 * Configured with the FEATURES environment variable: a comma-separated list such
 * as "bills,bookings", "all", or empty for the pilot (gift delivery only).
 */
export const FEATURES = ["bills", "bookings", "plans", "wallets", "voice_notes"] as const
export type Feature = (typeof FEATURES)[number]

export class FeatureConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FeatureConfigError"
  }
}

export function parseFeatures(value: string | undefined): ReadonlySet<Feature> {
  const names = (value ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  if (names.includes("all")) return new Set(FEATURES)
  const unknown = names.filter((n) => !(FEATURES as readonly string[]).includes(n))
  if (unknown.length > 0) {
    throw new FeatureConfigError(`Unknown feature(s): ${unknown.join(", ")}. Use any of: ${FEATURES.join(", ")}, or "all".`)
  }
  return new Set(names as Feature[])
}

/** Navigation entries that belong to a feature, hidden while it is off. */
export const FEATURE_ROUTES: Record<Feature, readonly string[]> = {
  bills: ["/bills", "/admin/bills"],
  bookings: ["/services", "/vendor/bookings"],
  plans: ["/plans"],
  wallets: ["/wallet"],
  voice_notes: [],
}

export function hiddenRoutes(enabled: ReadonlySet<Feature>): string[] {
  return FEATURES.filter((f) => !enabled.has(f)).flatMap((f) => FEATURE_ROUTES[f])
}
