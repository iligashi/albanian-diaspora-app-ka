/**
 * Checks a deployment answers the way a healthy one does (docs/operations/production-deployment.md,
 * "Checks after a deploy"). Run by scripts/smoke.ts after every production deploy
 * (.github/workflows/deploy-check.yml) and by hand. Reads only public pages and never signs in.
 */

export type SmokeResult = { name: string; ok: boolean; detail: string; warning?: boolean }

type Fetch = (url: string, init?: RequestInit) => Promise<Response>

type Options = {
  /** The commit the deployment should be serving; health must report it (first 12 characters). */
  expectCommit?: string
  fetch?: Fetch
  /** How many times to ask for the expected commit before failing: the domain moves over shortly after the build. */
  commitTries?: number
  waitMs?: number
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function smokeCheck(baseUrl: string, options: Options = {}): Promise<SmokeResult[]> {
  const fetcher = options.fetch ?? fetch
  const base = new URL(baseUrl)
  if (base.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(base.hostname)) {
    throw new Error(`Check over https, not ${base.protocol}`)
  }
  const at = (path: string) => new URL(path, base).toString()
  const get = (path: string) => fetcher(at(path), { redirect: "manual", headers: { "user-agent": "diaspora-connect-smoke-check" }, signal: AbortSignal.timeout(20_000) })
  const results: SmokeResult[] = []

  // Health first: up, database answering, and (after a deploy) serving the new commit.
  const tries = options.expectCommit ? Math.max(1, options.commitTries ?? 10) : 1
  for (let attempt = 1; ; attempt++) {
    const health = await check("/api/health", () => get("/api/health"))
    const expected = options.expectCommit?.slice(0, 12)
    const commit = health.body?.commit
    const serving = !expected || commit === expected
    if ((health.ok && serving) || attempt >= tries) {
      results.push({
        name: "health",
        ok: health.ok && health.body?.db === "up" && serving,
        detail: !health.ok ? health.detail : !serving ? `serving ${commit ?? "an unknown commit"}, expected ${expected}` : `db up${commit ? `, commit ${commit}` : ""}`,
      })
      break
    }
    await sleep(options.waitMs ?? 15_000)
  }

  const expectStatus = async (name: string, path: string, wanted: number[], location?: RegExp) => {
    try {
      const response = await get(path)
      const where = response.headers.get("location") ?? ""
      const ok = wanted.includes(response.status) && (!location || location.test(where))
      results.push({ name, ok, detail: `${response.status}${where ? ` → ${where}` : ""}` })
    } catch (error) {
      results.push({ name, ok: false, detail: (error as Error).message })
    }
  }
  await expectStatus("home page", "/", [200])
  await expectStatus("sign-in page", "/login", [200])
  await expectStatus("signed-out redirect", "/dashboard", [307, 308], /\/login/)
  // 401, not 500: a 500 means the environment is incomplete.
  await expectStatus("scheduled job locked", "/api/cron/daily", [401])

  // The scheduled job's health doesn't depend on the deploy, so it only warns.
  const jobs = await check("/api/health/jobs", () => get("/api/health/jobs"))
  results.push({ name: "scheduled job", ok: true, warning: !jobs.ok, detail: jobs.body?.status ? `${jobs.body.status}` : jobs.detail })
  return results
}

async function check(path: string, call: () => Promise<Response>) {
  try {
    const response = await call()
    const body = (await response.json().catch(() => null)) as Record<string, string> | null
    return { ok: response.status === 200, body, detail: `${path} answered ${response.status}` }
  } catch (error) {
    return { ok: false, body: null, detail: `${path}: ${(error as Error).message}` }
  }
}
