/**
 * The path on this site that `raw` names, or undefined when it leads anywhere else. Read as a browser
 * reads it: it drops tabs and newlines, and takes a backslash for a slash.
 */
export const pathHere = (raw: unknown): string | undefined => {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.length > 2000) return undefined
  try {
    const here = "https://this.invalid"
    const url = new URL(raw, here)
    const path = `${url.pathname}${url.search}${url.hash}`
    // "/.//host" resolves here but leaves "//host", which a browser would follow elsewhere.
    return url.origin === here && !path.startsWith("//") ? path : undefined
  } catch {
    return undefined
  }
}
