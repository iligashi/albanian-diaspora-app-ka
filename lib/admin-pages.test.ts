/**
 * Every admin page checks the role itself, not only through the middleware's `/admin`
 * prefix rule: if that rule were changed or bypassed, the pages still refuse others.
 */
import { it } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const ADMIN_PAGES = join(process.cwd(), "app", "(app)", "admin")

function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? pages(join(dir, e.name)) : e.name === "page.tsx" ? [join(dir, e.name)] : []))
}

it("every admin page requires an admin before reading anything", () => {
  const found = pages(ADMIN_PAGES)
  assert.ok(found.length >= 9, `found only ${found.length} admin pages`)
  const unguarded = found.filter((file) => !/^\s*(?:const \w+ = )?await requireUser\("admin"\)/m.test(readFileSync(file, "utf8")))
  assert.deepEqual(unguarded, [])
})
