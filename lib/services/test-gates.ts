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
  return stallFirstQueryWhere(model, method, () => true, entered, release, error)
}

/** Same, but holds the first query whose arguments `when` accepts, e.g. an update of one document. */
export function stallFirstQueryWhere<T extends object>(
  model: T,
  method: keyof T & string,
  when: (...args: unknown[]) => boolean,
  entered: () => void,
  release: Promise<void>,
  error?: Error,
) {
  const methods = model as unknown as Record<string, (...args: unknown[]) => Query>
  const original = methods[method]
  let stalled = false
  methods[method] = function (this: unknown, ...args: unknown[]) {
    const query = original.apply(this, args)
    if (!stalled && when(...args)) {
      stalled = true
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

/**
 * Makes two workers' identical queries `model[method](…)` both answer before either
 * worker goes on: each runs, then waits for its twin (same arguments) to have run
 * too. For a check-then-act race: both checks see the state before either acts.
 * Every query must have a twin, so use it for two runs of the same work. Returns the undo.
 */
export function pairQueries<T extends object>(model: T, method: keyof T & string) {
  const methods = model as unknown as Record<string, (...args: unknown[]) => Query>
  const original = methods[method]
  const waiting = new Map<string, () => void>()
  methods[method] = function (this: unknown, ...args: unknown[]) {
    const query = original.apply(this, args)
    const exec = query.exec.bind(query)
    const key = JSON.stringify(args)
    query.exec = async () => {
      const result = await exec()
      const twin = waiting.get(key)
      if (twin) {
        waiting.delete(key)
        twin()
      } else {
        await new Promise<void>((resolve) => waiting.set(key, resolve))
      }
      return result
    }
    return query
  }
  return () => {
    methods[method] = original
  }
}
