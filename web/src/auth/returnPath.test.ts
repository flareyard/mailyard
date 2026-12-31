import { describe, expect, it } from "vitest"
import { pathHere } from "./returnPath.ts"

describe("where sign-in returns to", () => {
  it("keeps a path on this site, with its query and hash", () => {
    for (const path of ["/", "/mail/inbox", "/campaigns?range=7d#top", "/a?next=//b"])
      expect(pathHere(path)).toBe(path)
  })

  it.each([
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r\\evil.example",
    "/.//evil.example",
    "https://evil.example",
    "javascript:alert(1)",
    "mail",
    "",
    undefined,
    7,
  ])("refuses %j", (raw) => {
    expect(pathHere(raw)).toBeUndefined()
  })
})
