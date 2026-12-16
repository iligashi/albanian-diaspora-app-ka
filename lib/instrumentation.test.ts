/** The hook Next.js calls for errors it catches while rendering or routing (instrumentation.ts, DC-014). */
import { afterEach, it, mock } from "node:test"
import assert from "node:assert/strict"
import { onRequestError } from "../instrumentation"

afterEach(() => {
  mock.restoreAll()
  delete process.env.NEXT_RUNTIME
})

const request = { path: "/admin/orders/65f000000000000000000001?q=ana@demo.test", method: "GET", headers: { "x-vercel-id": "fra1::abc", cookie: "dc_session=secret" } }
const context = { routerKind: "App Router", routePath: "/admin/orders/[id]", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined, renderType: "dynamic" } as const

it("logs one scrubbed line with the digest people are shown and the route's pattern", async () => {
  process.env.NEXT_RUNTIME = "nodejs"
  const lines: string[] = []
  mock.method(console, "error", (text: string) => void (String(text).startsWith("{") && lines.push(text)))
  const error = Object.assign(new Error("query for ana@demo.test failed on mongodb://app:pw@host"), { digest: "123456789" })
  await onRequestError(error, request, context)
  assert.equal(lines.length, 1)
  const line = JSON.parse(lines[0]) as Record<string, unknown>
  assert.deepEqual([line.scope, line.msg, line.digest, line.route, line.routeType, line.method, line.vercelId], ["request", "unhandled error", "123456789", "/admin/orders/[id]", "render", "GET", "fra1::abc"])
  assert.ok(!lines[0].includes("ana@") && !lines[0].includes("pw@") && !lines[0].includes("dc_session"), lines[0])
  assert.ok(!lines[0].includes("65f000000000000000000001"), "the path (ids, searches) isn't logged")
})

it("on the edge runtime, a plain line without the error's text", async () => {
  process.env.NEXT_RUNTIME = "edge"
  const lines: string[] = []
  mock.method(console, "error", (text: string) => void (String(text).startsWith("{") && lines.push(text)))
  await onRequestError(Object.assign(new Error("secret detail"), { digest: "987" }), request, { ...context, routeType: "middleware" })
  const line = JSON.parse(lines[0]) as Record<string, unknown>
  assert.deepEqual([line.digest, line.routeType], ["987", "middleware"])
  assert.ok(!lines[0].includes("secret detail"))
})
