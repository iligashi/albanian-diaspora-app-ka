/**
 * For integration tests that hold a worker part way through its work, to see what other
 * workers do meanwhile. Test code only: nothing in the app imports it.
 */

/** A gate the test opens: whatever awaits `passed` waits until then. */
export function gate() {
  let open!: () => void
  const passed = new Promise<void>((resolve) => (open = resolve))
  return { open, passed }
}

type Query = { exec: () => Promise<unknown> }

/**
 * Holds the first query `model[method](…)` builds, once it runs: `entered` is called,
 * the query waits for `release`, then fails with `error` if one is given, else runs.
 * Later queries go through as usual. Returns the undo.
 */
export function stallFirstQuery<T extends object>(model: T, method: keyof T & string, entered: () => void, release: Promise<void>, error?: Error) {
  const methods = model as unknown as Record<string, (...args: unknown[]) => Query>
  const original = methods[method]
  let calls = 0
  methods[method] = function (this: unknown, ...args: unknown[]) {
    const query = original.apply(this, args)
    if (++calls === 1) {
      const exec = query.exec.bind(query)
      query.exec = async () => {
        entered()
        await release
        if (error) throw error
        return exec()
      }
    }
    return query
  }
  return () => {
    methods[method] = original
  }
}
