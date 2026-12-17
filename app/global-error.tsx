"use client"

/**
 * Shown when even the root layout fails, so it brings its own <html> and plain styles.
 * The reference is the digest the server logged the error under (instrumentation.ts).
 */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", display: "grid", placeItems: "center", minHeight: "100vh", margin: 0, textAlign: "center", padding: 24 }}>
        <main>
          <h1 style={{ fontSize: 20 }}>DiasporaConnect didn&apos;t load</h1>
          <p style={{ color: "#555" }}>Something went wrong on our side. Your data is safe. Try again in a moment.</p>
          {error.digest && (
            <p style={{ color: "#555", fontSize: 13 }}>
              If it keeps happening, <a href={`/help?ref=${encodeURIComponent(error.digest)}#contact`}>tell support</a> this reference: <code>{error.digest}</code>
            </p>
          )}
          <button type="button" onClick={reset} style={{ marginTop: 16, padding: "8px 16px", borderRadius: 8, border: "1px solid #ccc", background: "#fff", cursor: "pointer" }}>
            Try again
          </button>
        </main>
      </body>
    </html>
  )
}
