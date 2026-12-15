import { connectDB } from "@/lib/db"
import { env } from "@/lib/env"
import { jobHealth } from "@/lib/services/job-runs"

export const dynamic = "force-dynamic"

/**
 * Whether the scheduled job is keeping up, for an uptime monitor: 200 when its latest run
 * was recent and clean, 503 when it's late, failing or has never run. Says which, and when it
 * last ran; step names and errors are for admins only (Operations page).
 */
export async function GET() {
  const headers = { "Cache-Control": "no-store" }
  try {
    await connectDB()
    const health = await jobHealth("daily", env().CRON_INTERVAL_MINUTES)
    return Response.json(
      { status: health.state, lastStartedAt: health.lastStartedAt, lastFinishedAt: health.lastFinishedAt },
      { status: health.state === "ok" ? 200 : 503, headers },
    )
  } catch {
    return Response.json({ status: "unknown" }, { status: 503, headers })
  }
}
