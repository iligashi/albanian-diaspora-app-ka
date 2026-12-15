/** "Chrome on Windows" from a browser's user-agent string, to tell signed-in devices apart. Best effort. */
export function describeUserAgent(userAgent: string | null | undefined) {
  if (!userAgent) return "Unknown device"
  const ua = userAgent
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : null
  const system = /Windows/.test(ua)
    ? "Windows"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iOS"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : null
  if (browser && system) return `${browser} on ${system}`
  return browser ?? system ?? "Unknown device"
}
