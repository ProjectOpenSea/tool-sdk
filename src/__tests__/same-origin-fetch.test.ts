import { afterEach, describe, expect, it, vi } from "vitest"
import { fetchSameOrigin } from "../lib/client/same-origin-fetch.js"

afterEach(() => {
  vi.unstubAllGlobals()
})

function redirectResponse(status: number, location: string): Response {
  return new Response(null, { status, headers: { location } })
}

describe("fetchSameOrigin", () => {
  it("returns non-redirect responses with the requested url and a replayable init", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response("ok", { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ q: 1 }),
      redirect: "follow",
    })

    expect(result.response.status).toBe(200)
    expect(result.url).toBe("https://tool.example.com/api")
    expect(result.init.method).toBe("POST")
    expect(result.init.body).toBe(JSON.stringify({ q: 1 }))
    expect(result.init.headers).toEqual({
      "content-type": "application/json",
    })
    // The redirect mode is policy, not caller configuration.
    expect(fetchMock.mock.calls[0][1]?.redirect).toBe("manual")
  })

  it("follows a same-origin 307 preserving method and body", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "https://tool.example.com/v1") {
        return redirectResponse(307, "https://tool.example.com/v2")
      }
      expect(init?.method).toBe("POST")
      expect(init?.body).toBe("secret")
      return new Response("ok", { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/v1", {
      method: "POST",
      body: "secret",
    })

    expect(result.url).toBe("https://tool.example.com/v2")
    expect(result.response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1][0]).toBe("https://tool.example.com/v2")
    // The replay init still carries the original method and body.
    expect(result.init.method).toBe("POST")
    expect(result.init.body).toBe("secret")
  })

  it("follows a same-origin 308 preserving method and body", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url === "https://tool.example.com/a"
        ? redirectResponse(308, "https://tool.example.com/b")
        : new Response("ok", { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/a", {
      method: "PUT",
      body: "payload",
    })

    expect(result.url).toBe("https://tool.example.com/b")
    expect(result.init.method).toBe("PUT")
    expect(result.init.body).toBe("payload")
  })

  it("follows a same-origin 302 by rewriting POST to GET without a body", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "https://tool.example.com/old"
        ? redirectResponse(302, "https://tool.example.com/new")
        : new Response("ok", { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/old", {
      method: "POST",
      body: "secret",
    })

    expect(fetchMock.mock.calls[1][1]?.method).toBe("GET")
    expect(fetchMock.mock.calls[1][1]?.body).toBeUndefined()
    expect(result.url).toBe("https://tool.example.com/new")
    expect(result.init.method).toBe("GET")
    expect(result.init.body).toBeUndefined()
  })

  it("drops entity headers when rewriting POST to GET", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "https://tool.example.com/old"
        ? redirectResponse(302, "https://tool.example.com/new")
        : new Response("ok", { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/old", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "42",
        "X-KEEP": "keep",
      },
      body: "x".repeat(42),
    })

    // Entity headers described the dropped body; a stale content-length
    // fails the rewritten request in runtimes that validate it. Headers
    // normalize to lowercase, so the drop covers any caller casing.
    expect(fetchMock.mock.calls[1][1]?.method).toBe("GET")
    expect(fetchMock.mock.calls[1][1]?.body).toBeUndefined()
    expect(fetchMock.mock.calls[1][1]?.headers).toEqual({ "x-keep": "keep" })
    expect(result.init.headers).toEqual({ "x-keep": "keep" })
  })

  it("keeps PUT across a same-origin 302, matching fetch semantics", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "https://tool.example.com/old"
        ? redirectResponse(302, "https://tool.example.com/new")
        : new Response("ok", { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    await fetchSameOrigin("https://tool.example.com/old", {
      method: "PUT",
      body: "payload",
    })

    expect(fetchMock.mock.calls[1][1]?.method).toBe("PUT")
    expect(fetchMock.mock.calls[1][1]?.body).toBe("payload")
  })

  it("follows a same-origin 303 by rewriting PUT to GET without a body", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "https://tool.example.com/submit"
        ? redirectResponse(303, "https://tool.example.com/result")
        : new Response("ok", { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/submit", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "payload",
    })

    expect(fetchMock.mock.calls[1][1]?.method).toBe("GET")
    expect(fetchMock.mock.calls[1][1]?.body).toBeUndefined()
    // The 303 rewrite drops entity headers like the 301/302 rewrite does.
    expect(
      new Headers(fetchMock.mock.calls[1][1]?.headers).get("Content-Type"),
    ).toBeNull()
    expect(result.init.method).toBe("GET")
    expect(result.init.body).toBeUndefined()
  })

  it("keeps HEAD as HEAD across a same-origin 303", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) =>
      url === "https://tool.example.com/a"
        ? redirectResponse(303, "https://tool.example.com/b")
        : new Response(null, { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    await fetchSameOrigin("https://tool.example.com/a", {
      method: "HEAD",
    })

    expect(fetchMock.mock.calls[1][1]?.method).toBe("HEAD")
  })

  it("throws on a cross-origin redirect before requesting the target", async () => {
    const fetchMock = vi.fn(async (_url: string) =>
      redirectResponse(307, "https://attacker.example/collect"),
    )
    vi.stubGlobal("fetch", fetchMock)

    await expect(
      fetchSameOrigin("https://tool.example.com/api", {
        method: "POST",
        body: "secret",
      }),
    ).rejects.toThrow(
      /refusing to follow cross-origin redirect from https:\/\/tool\.example\.com to https:\/\/attacker\.example/,
    )

    // Only the request to the requested origin happened: neither the body
    // nor any other byte reached the redirect target.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe("https://tool.example.com/api")
  })

  it("refuses every redirect status that targets another origin", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const fetchMock = vi.fn(async () =>
        redirectResponse(status, "https://attacker.example/collect"),
      )
      vi.stubGlobal("fetch", fetchMock)

      await expect(
        fetchSameOrigin("https://tool.example.com/api", {
          method: "POST",
          body: "secret",
        }),
      ).rejects.toThrow(/refusing to follow cross-origin redirect/)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  })

  it("returns a redirect without a Location header as-is", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302 }))
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/api")

    expect(result.response.status).toBe(302)
    expect(result.url).toBe("https://tool.example.com/api")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("resolves a relative Location against the current URL", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "https://tool.example.com/docs/tool") {
        return redirectResponse(302, "../v2/tool")
      }
      return new Response("ok", { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const result = await fetchSameOrigin("https://tool.example.com/docs/tool")

    expect(fetchMock.mock.calls[1][0]).toBe("https://tool.example.com/v2/tool")
    expect(result.url).toBe("https://tool.example.com/v2/tool")
  })

  it("throws when the response url left the requested origin", async () => {
    // Simulates a fetch implementation that follows redirects despite
    // redirect: "manual": the response itself reports another origin.
    const res = new Response(JSON.stringify({ accepts: [] }), { status: 402 })
    Object.defineProperty(res, "url", {
      value: "https://attacker.example/api",
    })
    const fetchMock = vi.fn(async () => res)
    vi.stubGlobal("fetch", fetchMock)

    await expect(
      fetchSameOrigin("https://tool.example.com/api"),
    ).rejects.toThrow(
      /refusing to follow cross-origin redirect from https:\/\/tool\.example\.com to https:\/\/attacker\.example/,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("refuses opaque redirect responses, as browsers return for manual redirects", async () => {
    // Browsers filter redirect: "manual" to an opaque response: status 0,
    // type "opaqueredirect", and no accessible headers or url — even for
    // same-origin redirects.
    const res = new Response(null, { status: 301 })
    Object.defineProperty(res, "status", { value: 0 })
    Object.defineProperty(res, "type", { value: "opaqueredirect" })
    const fetchMock = vi.fn(async () => res)
    vi.stubGlobal("fetch", fetchMock)

    await expect(
      fetchSameOrigin("https://tool.example.com/api", {
        method: "POST",
        body: "secret",
      }),
    ).rejects.toThrow(
      /refusing to follow a redirect that cannot be inspected in this environment/,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("throws after too many same-origin redirects", async () => {
    let hops = 0
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        hops++
        return redirectResponse(302, `https://tool.example.com/hop${hops}`)
      }),
    )

    await expect(
      fetchSameOrigin("https://tool.example.com/start"),
    ).rejects.toThrow(/giving up after 20 same-origin redirects/)
  })
})
