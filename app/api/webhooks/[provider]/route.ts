import { connectDB } from "@/lib/db"
import { processProviderEvent, recordProviderEvent } from "@/lib/services/payment-records"
import { MAX_WEBHOOK_BYTES, webhookAdapter } from "@/lib/webhooks"
import { log, newRef, withLogContext } from "@/lib/log"

export const dynamic = "force-dynamic"

/**
 * Payment provider webhooks: the event inbox (roadmap §5.3–5.4).
 *
 * 1. The signature is checked against the raw body, before it's parsed. A request
 *    that fails is refused and nothing is stored: unauthenticated input never reaches
 *    the database.
 * 2. The event is stored, unique per provider and event id, before anything acts on
 *    it. A redelivery is recognised and acknowledged without being handled again.
 * 3. It's handled once stored, under a lease, so the scheduled job can't handle it at
 *    the same time. If that fails, it's still acknowledged: the event is safe in the
 *    inbox and the scheduled job retries it with backoff, rather than the provider
 *    resending it for days.
 */
/**
 * The body as text, or null once it passes `limit` bytes. Read in chunks and stopped at
 * the limit, so a body without a Content-Length (chunked) can't make the server buffer
 * more than that.
 */
async function readAtMost(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export async function POST(request: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params
  return withLogContext({ ref: newRef(), provider: provider.slice(0, 40), vercelId: request.headers.get("x-vercel-id")?.slice(0, 100) ?? undefined }, () => receive(request, provider))
}

async function receive(request: Request, provider: string) {
  const adapter = webhookAdapter(provider)
  if (!adapter) return new Response("Not found", { status: 404 })

  const declared = Number(request.headers.get("content-length") ?? 0)
  if (declared > MAX_WEBHOOK_BYTES) return new Response("Payload too large", { status: 413 })
  const rawBody = await readAtMost(request, MAX_WEBHOOK_BYTES)
  if (rawBody === null) return new Response("Payload too large", { status: 413 })

  const verified = adapter.verify(rawBody, request.headers.get(adapter.signatureHeader))
  if (!verified.ok) {
    log.warn("webhooks", "refused a webhook", { provider, reason: verified.reason })
    return new Response(verified.reason === "invalid_body" ? "Bad request" : "Unauthorized", { status: verified.reason === "invalid_body" ? 400 : 401 })
  }

  await connectDB()
  const { event, duplicate } = await recordProviderEvent({ provider, ...verified.event, signatureVerified: true })
  if (!duplicate) {
    try {
      await processProviderEvent(event._id)
    } catch (error) {
      log.error("webhooks", "couldn't handle an event; the scheduled job will retry it", { provider, eventId: event.eventId, error })
    }
  }
  return Response.json({ received: true, duplicate })
}
