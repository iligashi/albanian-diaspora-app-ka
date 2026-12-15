/**
 * Page access (roadmap task 11): every page in the signed-in app, visited by every
 * kind of visitor through the real middleware, plus a check that the page itself
 * asks for the same role. The middleware is only the first line of defence, so a page
 * that forgot `requireUser` would be reachable the moment the middleware changed.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { NextRequest } from "next/server"
import { middleware } from "../middleware"
import { homeFor, SESSION_COOKIE, signSession } from "./auth/token"

process.env.SESSION_SECRET ??= "unit-test-secret-unit-test-secret-unit-test"

type Role = "customer" | "vendor" | "admin"
const ROLES: Role[] = ["customer", "vendor", "admin"]
const APP = join(process.cwd(), "app", "(app)")

/** Every page.tsx under app/(app), as the URL path it serves (dynamic segments filled in). */
function pages(dir = APP): Array<{ file: string; path: string }> {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return pages(full)
    if (name !== "page.tsx") return []
    const segments = relative(APP, dir)
      .split(sep)
      .filter(Boolean)
      .filter((s) => !(s.startsWith("(") && s.endsWith(")")))
      .map((s) => (s.startsWith("[") ? "0123456789abcdef01234567" : s))
    return [{ file: relative(process.cwd(), full), path: `/${segments.join("/")}` }]
  })
}

/** The roles a page asks `requireUser` for; empty means any signed-in role. */
function rolesInPage(file: string): Role[] | null {
  const match = readFileSync(file, "utf8").match(/requireUser\(([^)]*)\)/)
  if (!match) return null
  return [...match[1].matchAll(/"(customer|vendor|admin)"/g)].map((m) => m[1] as Role)
}

async function visit(path: string, role?: Role) {
  const request = new NextRequest(new URL(path, "http://localhost"))
  if (role) request.cookies.set(SESSION_COOKIE, await signSession({ sub: "0123456789abcdef01234567", sid: "0123456789abcdef01234568", role, name: "Policy Test" }))
  const response = await middleware(request)
  const location = response.headers.get("location")
  return location ? new URL(location).pathname + new URL(location).search : "allowed"
}

describe("pages", () => {
  const all = pages()

  it("finds the app's pages", () => {
    assert.ok(all.length >= 30, `found only ${all.length} pages`)
  })

  for (const page of all) {
    it(`${page.path} lets in the same roles in the middleware and the page`, async () => {
      const declared = rolesInPage(page.file)
      assert.ok(declared, `${page.file} must call requireUser()`)
      const allowed = declared.length === 0 ? ROLES : declared

      assert.equal(await visit(page.path), `/login?next=${encodeURIComponent(page.path)}`, "signed-out visitors are sent to sign in")
      for (const role of ROLES) {
        const want = allowed.includes(role) ? "allowed" : homeFor(role)
        assert.equal(await visit(page.path, role), want, `${role} visiting ${page.path}`)
      }
    })
  }

  it("a forged or expired cookie counts as signed out", async () => {
    const request = new NextRequest(new URL("/admin", "http://localhost"))
    request.cookies.set(SESSION_COOKIE, "not-a-real-token")
    const response = await middleware(request)
    assert.equal(new URL(response.headers.get("location")!).pathname, "/login")
  })
})
