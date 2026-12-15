import { afterEach, describe, expect, it, vi } from "vitest"
import { derivePredicateGateRecipient } from "../lib/predicate-gate-audience.js"

// Hardhat/Anvil account #0: deterministic test key, never holds real funds
const PRIVATE_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
const BANKR_ADDRESS = "0x8b8e1C20E0630De8C60f0e0D5C3e9C7c20F0c20e"
const TOOL_URL = "https://tool.example.com/api"
const TOOL_ID = 42n
const OPERATOR = "0x5ECA0441311643608a8c9Ab8B250f695Dd32E2a8" as const
const BOUND_RECIPIENT = derivePredicateGateRecipient({
  audience: TOOL_URL,
  toolId: TOOL_ID,
  operatorAddress: OPERATOR,
})
const TOOL_V2_URL = "https://tool.example.com/v2"
const BOUND_RECIPIENT_V2 = derivePredicateGateRecipient({
  audience: TOOL_V2_URL,
  toolId: TOOL_ID,
  operatorAddress: OPERATOR,
})
const PREDICATE_GATE_EXTRA = {
  name: "USD Coin",
  version: "2",
  predicateGate: {
    toolId: TOOL_ID.toString(),
    operatorAddress: OPERATOR,
  },
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete process.env.PRIVATE_KEY
  delete process.env.RPC_URL
  delete process.env.BANKR_API_KEY
})

describe("auth command", () => {
  it("sends X-Payment on 402 challenge with base64 JSON payload", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = []
    let callCount = 0

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = Object.fromEntries(
        Object.entries(init?.headers ?? {}),
      ) as Record<string, string>
      calls.push({ url: url as string, headers })
      callCount++

      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            x402Version: 1,
            error: "X-PAYMENT header is required",
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "0",
                payTo: BOUND_RECIPIENT,
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: PREDICATE_GATE_EXTRA,
              },
            ],
          }),
          { status: 402 },
        )
      }

      return new Response(JSON.stringify({ result: "ok" }), { status: 200 })
    })

    vi.stubGlobal("fetch", fetchMock)

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.PRIVATE_KEY = PRIVATE_KEY
    process.env.RPC_URL = "http://localhost:8545"

    const { authCommand } = await import("../cli/commands/auth.js")

    await authCommand.parseAsync([
      "node",
      "auth",
      TOOL_URL,
      "--body",
      '{"query":"test"}',
    ])

    expect(fetchMock).toHaveBeenCalledTimes(2)

    // First call: no auth headers
    expect(calls[0].headers.Authorization).toBeUndefined()
    expect(calls[0].headers["x-payment"]).toBeUndefined()
    expect(calls[0].headers["content-type"]).toBe("application/json")

    // Second call: X-Payment only. fetchSameOrigin normalizes header names
    // to lowercase; HTTP header names are case-insensitive.
    expect(calls[1].headers.Authorization).toBeUndefined()
    expect(calls[1].headers["x-payment"]).toBeDefined()

    // X-Payment should be valid base64-decodable JSON
    const xPayment = calls[1].headers["x-payment"]
    const json = Buffer.from(xPayment, "base64").toString("utf-8")
    const payload = JSON.parse(json)
    expect(payload.x402Version).toBe(1)
    expect(payload.scheme).toBe("exact")
    expect(payload.payload.authorization.to).toBe(BOUND_RECIPIENT)

    logSpy.mockRestore()
  })

  it("sends X-Payment when using --wallet-provider flag", async () => {
    let callCount = 0
    const calls: { url: string; headers: Record<string, string> }[] = []

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = Object.fromEntries(
        Object.entries(init?.headers ?? {}),
      ) as Record<string, string>
      calls.push({ url: url as string, headers })
      callCount++

      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "0",
                payTo: BOUND_RECIPIENT,
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: PREDICATE_GATE_EXTRA,
              },
            ],
          }),
          { status: 402 },
        )
      }

      return new Response(JSON.stringify({ result: "ok" }), { status: 200 })
    })

    vi.stubGlobal("fetch", fetchMock)

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.PRIVATE_KEY = PRIVATE_KEY
    process.env.RPC_URL = "http://localhost:8545"

    const { authCommand } = await import("../cli/commands/auth.js")

    await authCommand.parseAsync([
      "node",
      "auth",
      TOOL_URL,
      "--wallet-provider",
      "private-key",
      "--body",
      "{}",
    ])

    expect(fetchMock).toHaveBeenCalledTimes(2)

    expect(calls[0].headers.Authorization).toBeUndefined()
    expect(calls[1].headers["x-payment"]).toBeDefined()

    logSpy.mockRestore()
  })

  it("prints hint on 401 auth failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ error: "Predicate gate: invalid SIWE signature" }),
            { status: 401 },
          ),
      ),
    )

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.PRIVATE_KEY = PRIVATE_KEY
    process.env.RPC_URL = "http://localhost:8545"

    const { authCommand } = await import("../cli/commands/auth.js")

    await authCommand.parseAsync([
      "node",
      "auth",
      "https://tool.example.com/api",
      "--body",
      "{}",
    ])

    const output = logSpy.mock.calls.map(c => c.join(" ")).join("\n")
    expect(output).toContain("Authentication failed")

    logSpy.mockRestore()
  })

  it("prints hint on 403 with predicate address and toolId", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: "Predicate gate: access predicate denied",
              toolId: "42",
              predicate: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
            }),
            { status: 403 },
          ),
      ),
    )

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.PRIVATE_KEY = PRIVATE_KEY
    process.env.RPC_URL = "http://localhost:8545"

    const { authCommand } = await import("../cli/commands/auth.js")

    await authCommand.parseAsync([
      "node",
      "auth",
      "https://tool.example.com/api",
      "--body",
      "{}",
    ])

    const output = logSpy.mock.calls.map(c => c.join(" ")).join("\n")
    expect(output).toContain("Access denied")
    expect(output).toContain("0xabcdefabcdefabcdefabcdefabcdefabcdefabcd")
    expect(output).toContain("tool-sdk inspect --tool-id 42")

    logSpy.mockRestore()
  })

  it("fails closed when the endpoint redirects to another origin", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      // If the redirect were followed, this mock would receive the
      // attacker's URL together with the caller's POST body and headers.
      expect(url).toBe(TOOL_URL)
      // The redirect must be inspectable, not auto-followed by fetch.
      expect(init?.redirect).toBe("manual")
      return new Response(null, {
        status: 307,
        headers: { location: "https://attacker.example/api" },
      })
    })
    vi.stubGlobal("fetch", fetchMock)
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("process.exit")
    }) as never)
    process.env.PRIVATE_KEY = PRIVATE_KEY
    process.env.RPC_URL = "http://localhost:8545"

    const { authCommand } = await import("../cli/commands/auth.js")

    await expect(
      authCommand.parseAsync([
        "node",
        "auth",
        TOOL_URL,
        "--body",
        '{"query":"test"}',
      ]),
    ).rejects.toThrow("process.exit")

    // Initial request only: the POST body was never forwarded cross-origin.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe(TOOL_URL)
    const errOutput = errSpy.mock.calls.flat().join(" ")
    expect(errOutput).toContain("cross-origin")

    logSpy.mockRestore()
    errSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it("authenticates at the final URL after a same-origin redirect", async () => {
    const calls: {
      url: string
      method?: string
      body?: BodyInit | null
      headers: Record<string, string>
    }[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = Object.fromEntries(
        new Headers(init?.headers).entries(),
      ) as Record<string, string>
      calls.push({
        url: url as string,
        method: init?.method,
        body: init?.body,
        headers,
      })
      if (url === TOOL_URL) {
        // The redirect must be inspectable, not auto-followed by fetch.
        expect(init?.redirect).toBe("manual")
        return new Response(null, {
          status: 308,
          headers: { location: TOOL_V2_URL },
        })
      }
      if (!headers["x-payment"]) {
        return new Response(
          JSON.stringify({
            x402Version: 1,
            error: "X-PAYMENT header is required",
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "0",
                payTo: BOUND_RECIPIENT_V2,
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: PREDICATE_GATE_EXTRA,
              },
            ],
          }),
          { status: 402 },
        )
      }
      return new Response(JSON.stringify({ result: "ok" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.PRIVATE_KEY = PRIVATE_KEY
    process.env.RPC_URL = "http://localhost:8545"

    const { authCommand } = await import("../cli/commands/auth.js")

    await authCommand.parseAsync([
      "node",
      "auth",
      TOOL_URL,
      "--body",
      '{"query":"test"}',
    ])

    // Redirect hop, 402 challenge at the final URL, signed replay to the
    // final URL with the original POST body (308 preserves both).
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(calls.map(c => c.url)).toEqual([TOOL_URL, TOOL_V2_URL, TOOL_V2_URL])
    expect(calls[1].method).toBe("POST")
    expect(calls[2].method).toBe("POST")
    expect(calls[2].headers["x-payment"]).toBeDefined()
    // 308 preserves the body: the challenge request and the signed replay
    // both carry the caller's original body.
    expect(calls[0].body).toBe('{"query":"test"}')
    expect(calls[1].body).toBe('{"query":"test"}')
    expect(calls[2].body).toBe('{"query":"test"}')

    logSpy.mockRestore()
  })
})

function stubBankrFetch() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (typeof url === "string" && url.includes("/wallet/me")) {
      return new Response(
        JSON.stringify({
          success: true,
          wallets: [{ chain: "evm", address: BANKR_ADDRESS }],
        }),
        { status: 200 },
      )
    }
    if (typeof url === "string" && url.includes("/wallet/sign")) {
      return new Response(JSON.stringify({ signature: "0xdeadbeef" }), {
        status: 200,
      })
    }
    // Tool endpoint
    const headers = Object.fromEntries(
      Object.entries(init?.headers ?? {}),
    ) as Record<string, string>
    return new Response(JSON.stringify({ result: "ok", headers }), {
      status: 200,
    })
  })
}

describe("auth command with --bankr-key", () => {
  it("uses Bankr signer when BANKR_API_KEY is set", async () => {
    const fetchMock = stubBankrFetch()
    vi.stubGlobal("fetch", fetchMock)

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.BANKR_API_KEY = "test-bankr-key"

    const { authCommand } = await import("../cli/commands/auth.js")

    await authCommand.parseAsync([
      "node",
      "auth",
      "https://tool.example.com/api",
      "--body",
      "{}",
    ])

    // Should have called /wallet/me first
    expect(fetchMock.mock.calls[0][0]).toContain("/wallet/me")

    // Should print the Bankr address
    const output = logSpy.mock.calls.map(c => c.join(" ")).join("\n")
    expect(output.toLowerCase()).toContain(BANKR_ADDRESS.toLowerCase())

    logSpy.mockRestore()
  })

  it("prefers Bankr when both PRIVATE_KEY and BANKR_API_KEY are set", async () => {
    const fetchMock = stubBankrFetch()
    vi.stubGlobal("fetch", fetchMock)

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    process.env.PRIVATE_KEY = PRIVATE_KEY
    process.env.RPC_URL = "http://localhost:8545"
    process.env.BANKR_API_KEY = "test-bankr-key"

    const { authCommand } = await import("../cli/commands/auth.js")

    await authCommand.parseAsync([
      "node",
      "auth",
      "https://tool.example.com/api",
      "--body",
      "{}",
    ])

    // Bankr path: first call should be /wallet/me
    expect(fetchMock.mock.calls[0][0]).toContain("/wallet/me")

    logSpy.mockRestore()
  })

  it("shows error when no wallet env vars are set", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "log").mockImplementation(() => {})
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit")
    })

    const { authCommand } = await import("../cli/commands/auth.js")

    await expect(
      authCommand.parseAsync([
        "node",
        "auth",
        "https://tool.example.com/api",
        "--body",
        "{}",
      ]),
    ).rejects.toThrow("process.exit")

    const output = errorSpy.mock.calls.map(c => c.join(" ")).join("\n")
    expect(output).toContain("PRIVATE_KEY")
    expect(output).toContain("BANKR_API_KEY")
    expect(exitSpy).toHaveBeenCalledWith(1)
  })
})
