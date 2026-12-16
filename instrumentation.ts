import type { Instrumentation } from "next"

/**
 * Errors Next.js catches while rendering a page or running a route (DC-014), logged as one
 * structured line. `digest` is what the error page shows people as their reference.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const fields = {
    digest: (error as { digest?: string }).digest,
    method: request.method,
    // The route's pattern (/admin/orders/[id]), not the path, which can hold ids and search terms.
    route: context.routePath,
    routeType: context.routeType,
    vercelId: (request.headers["x-vercel-id"] as string | undefined)?.slice(0, 100),
    error,
  }
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { log } = await import("./lib/log")
    log.error("request", "unhandled error", fields)
  } else {
    // The edge runtime (middleware) gets a plain line: no scrubbing helpers there, so no error text.
    console.error(JSON.stringify({ level: "error", time: new Date().toISOString(), scope: "request", msg: "unhandled error", digest: fields.digest, route: fields.route, routeType: fields.routeType }))
  }
}
