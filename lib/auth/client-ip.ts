import "server-only"
import { headers } from "next/headers"

/** The caller's address as the hosting proxy reports it (first x-forwarded-for hop), or "local". */
export async function clientIp() {
  const h = await headers()
  return h.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 64) || h.get("x-real-ip")?.slice(0, 64) || "local"
}
