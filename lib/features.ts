import "server-only"
import { notFound } from "next/navigation"
import { hiddenRoutes, type Feature } from "./domain/features"
import { env } from "./env"
import { AppError } from "./services/core"

/**
 * Server-side switches for capabilities outside the launch scope. Checked at the
 * edges of the app (pages, server actions, cron) so the services and their tests
 * stay unchanged. Never trust the UI hiding something: every entry point checks.
 */

export function isEnabled(feature: Feature) {
  return env().FEATURES.has(feature)
}

/** For pages and layouts: a disabled feature looks like a page that doesn't exist. */
export function requireFeature(feature: Feature) {
  if (!isEnabled(feature)) notFound()
}

/** For server actions: refuse with a message the form can show. */
export function assertFeature(feature: Feature) {
  if (!isEnabled(feature)) throw new AppError("This isn't available yet.")
}

export function disabledRoutes() {
  return hiddenRoutes(env().FEATURES)
}

/** The link, or null when it points into a switched-off area (history stays visible, just not clickable). */
export function linkIfEnabled(href: string): string | null {
  const off = disabledRoutes()
  return off.some((prefix) => href === prefix || href.startsWith(`${prefix}/`)) ? null : href
}
