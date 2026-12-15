import mongoose from "mongoose"
import { connectDB } from "@/lib/db"

export const dynamic = "force-dynamic"

/** The commit this deployment was built from (Vercel sets it), so a deploy check can tell the new build is live. */
const commit = process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ?? null

/** Liveness and readiness for load balancers and uptime checks. Reveals nothing beyond up/down and the public commit. */
export async function GET() {
  const started = Date.now()
  try {
    await connectDB()
    await mongoose.connection.db?.admin().ping()
    return Response.json({ status: "ok", db: "up", latencyMs: Date.now() - started, commit }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    return Response.json({ status: "degraded", db: "down", commit }, { status: 503, headers: { "Cache-Control": "no-store" } })
  }
}
