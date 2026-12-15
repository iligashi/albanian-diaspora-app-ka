/**
 * Post-deploy check (DC-012): does the deployment at <url> answer like a healthy one?
 * Exits 1 when a check fails. See lib/ops/smoke.ts for what is checked.
 *
 * Usage: npm run smoke -- https://disaspora-connect.vercel.app
 *        npm run smoke -- https://disaspora-connect.vercel.app --commit <sha>  (waits for that build to be live)
 */
import { smokeCheck } from "../lib/ops/smoke"

async function main() {
  const [url] = process.argv.slice(2).filter((a) => !a.startsWith("--"))
  const commitAt = process.argv.indexOf("--commit")
  const expectCommit = commitAt > 0 ? process.argv[commitAt + 1] : undefined
  if (!url) throw new Error("Usage: npm run smoke -- <url> [--commit <sha>]")
  const results = await smokeCheck(url, { expectCommit })
  for (const r of results) console.info(`${r.ok ? (r.warning ? "WARN" : "ok  ") : "FAIL"}  ${r.name}: ${r.detail}`)
  const failed = results.filter((r) => !r.ok)
  if (failed.length) {
    console.error(`${failed.length} check(s) failed. See docs/operations/incident-response.md.`)
    process.exit(1)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
