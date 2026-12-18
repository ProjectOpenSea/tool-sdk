import type { WalletAdapter } from "@opensea/wallet-adapters"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { PaymentRequirements } from "../lib/client/x402-payment.js"
import { X402PaymentError } from "../lib/client/x402-payment.js"

const mockReadContract = vi.fn().mockResolvedValue(1n)
const mockVerifySiweMessage = vi.fn().mockResolvedValue(true)

vi.mock("viem", async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: mockReadContract,
      verifySiweMessage: mockVerifySiweMessage,
    }),
  }
})

const account = privateKeyToAccount(generatePrivateKey())

const baseRequirements: PaymentRequirements = {
  scheme: "exact",
  network: "base",
  maxAmountRequired: "10000",
  payTo: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
}

afterEach(() => {
  vi.unstubAllGlobals()
  mockReadContract.mockClear()
  mockVerifySiweMessage.mockClear()
})

describe("paidAuthenticatedFetch", () => {
  it("sends initial request without Authorization header", async () => {
    let capturedInit: RequestInit | undefined
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInit = init
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
      account,
      method: "POST",
      body: JSON.stringify({ query: "test" }),
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const headers = new Headers(capturedInit?.headers)
    expect(headers.get("Authorization")).toBeNull()
    expect(headers.get("X-Payment")).toBeNull()
  })

  it("returns non-402 responses directly without payment attempt", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: "ok" }), { status: 200 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(
      "https://my-tool.vercel.app/api/invoke",
      { account },
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.result).toBe("ok")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("handles 402 by signing payment and retrying with X-Payment only", async () => {
    const accepts = [baseRequirements]
    let callCount = 0
    const capturedInits: RequestInit[] = []

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      return new Response(JSON.stringify({ result: "paid" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(
      "https://my-tool.vercel.app/api/invoke",
      {
        account,
        method: "POST",
        body: JSON.stringify({ query: "test" }),
      },
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(res.status).toBe(200)

    const firstHeaders = new Headers(capturedInits[0].headers)
    expect(firstHeaders.get("Authorization")).toBeNull()
    expect(firstHeaders.get("X-Payment")).toBeNull()

    const secondHeaders = new Headers(capturedInits[1].headers)
    expect(secondHeaders.get("Authorization")).toBeNull()
    expect(secondHeaders.get("X-Payment")).toBeTruthy()
  })

  it("handles a v2 header challenge with PAYMENT-SIGNATURE", async () => {
    const challenge = {
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          amount: "6000",
          payTo: baseRequirements.payTo,
          asset: baseRequirements.asset,
          extra: { name: "USD Coin", version: "2" },
        },
      ],
    }
    const header = Buffer.from(JSON.stringify(challenge)).toString("base64")
    const capturedInits: RequestInit[] = []
    let callCount = 0

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
      callCount++
      if (callCount === 1) {
        return new Response("{}", {
          status: 402,
          headers: { "payment-required": header },
        })
      }
      return new Response(JSON.stringify({ result: "paid" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(
      "https://my-tool.vercel.app/api/invoke",
      { account, method: "POST", body: JSON.stringify({ query: "test" }) },
    )

    expect(res.status).toBe(200)
    const retryHeaders = new Headers(capturedInits[1].headers)
    // v2 reads PAYMENT-SIGNATURE, not X-PAYMENT.
    expect(retryHeaders.get("PAYMENT-SIGNATURE")).toBeTruthy()
    expect(retryHeaders.get("X-Payment")).toBeNull()
    const payload = JSON.parse(
      Buffer.from(
        retryHeaders.get("PAYMENT-SIGNATURE") as string,
        "base64",
      ).toString("utf-8"),
    )
    expect(payload.x402Version).toBe(2)
    expect(payload.accepted.amount).toBe("6000")
  })

  it("uses signer option for payment signing when provided", async () => {
    const accepts = [baseRequirements]
    let callCount = 0

    const mockAdapter: WalletAdapter = {
      name: "mock",
      chainType: "evm" as const,
      capabilities: {
        signMessage: true,
        signTypedData: true,
        managedGas: false,
        managedNonce: false,
      },
      getAddress: async () => "0xAbCdEf1234567890abcdef1234567890AbCdEf12",
      sendTransaction: async () => ({ hash: "0x" }),
      signTypedData: async () => `0x${"ab".repeat(32)}${"cd".repeat(32)}1b`,
    }

    const fetchMock = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      return new Response(JSON.stringify({ result: "paid" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(
      "https://my-tool.vercel.app/api/invoke",
      {
        account,
        signer: mockAdapter,
        method: "POST",
        body: JSON.stringify({ query: "test" }),
      },
    )

    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("returns final 402 when MAX_402_RETRIES exhausted", async () => {
    const accepts = [{ ...baseRequirements, maxAmountRequired: "0" }]
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepts }), { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(
      "https://my-tool.vercel.app/api/invoke",
      { account, method: "POST", body: "{}" },
    )

    // 1 initial + 2 retries = 3 total
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(res.status).toBe(402)
  })

  it("handles stacked 402s (predicate gate then x402 paywall)", async () => {
    let callCount = 0
    const capturedInits: RequestInit[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
      callCount++
      if (callCount === 1) {
        // Predicate gate: zero-value 402
        return new Response(
          JSON.stringify({
            accepts: [
              {
                ...baseRequirements,
                maxAmountRequired: "0",
                payTo: "0x1234567890123456789012345678901234567890",
              },
            ],
          }),
          { status: 402 },
        )
      }
      if (callCount === 2) {
        // x402 paywall: real-value 402
        return new Response(JSON.stringify({ accepts: [baseRequirements] }), {
          status: 402,
        })
      }
      return new Response(JSON.stringify({ result: "ok" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(
      "https://my-tool.vercel.app/api/invoke",
      { account, method: "POST", body: "{}" },
    )

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(res.status).toBe(200)

    // First call: no auth
    const h0 = new Headers(capturedInits[0].headers)
    expect(h0.get("X-Payment")).toBeNull()

    // Second call: X-Payment for predicate gate
    const h1 = new Headers(capturedInits[1].headers)
    expect(h1.get("X-Payment")).toBeTruthy()

    // Third call: X-Payment for x402 paywall
    const h2 = new Headers(capturedInits[2].headers)
    expect(h2.get("X-Payment")).toBeTruthy()
  })

  it("signs only the nonzero payment with the idempotencyKey nonce", async () => {
    let callCount = 0
    const capturedInits: RequestInit[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
      callCount++
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            accepts: [{ ...baseRequirements, maxAmountRequired: "0" }],
          }),
          { status: 402 },
        )
      }
      if (callCount === 2) {
        return new Response(JSON.stringify({ accepts: [baseRequirements] }), {
          status: 402,
        })
      }
      return new Response(JSON.stringify({ result: "ok" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )
    const { idempotencyNonce } = await import("../lib/client/x402-payment.js")

    await paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
      account,
      method: "POST",
      body: "{}",
      idempotencyKey: "order-1",
      allowedAssets: [baseRequirements.asset],
    })

    const nonceAt = (i: number) =>
      JSON.parse(atob(new Headers(capturedInits[i].headers).get("X-Payment")!))
        .payload.authorization.nonce
    expect(nonceAt(1)).not.toBe(idempotencyNonce("order-1"))
    expect(nonceAt(2)).toBe(idempotencyNonce("order-1"))
  })

  it("refuses to sign a second nonzero challenge in one invocation", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ accepts: [baseRequirements] }), {
          status: 402,
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        maxAmount: "10000",
      }),
    ).rejects.toThrow(
      "refusing to sign another challenge after a payment authorization",
    )
    // 1 initial + 1 retry after the first (allowed) authorization
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it("refuses a second nonzero challenge even without maxAmount configured", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ accepts: [baseRequirements] }), {
          status: 402,
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
      }),
    ).rejects.toThrow(
      "refusing to sign another challenge after a payment authorization",
    )
  })

  it("enforces maxAmount as a cumulative per-invocation cap", async () => {
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            accepts: [{ ...baseRequirements, maxAmountRequired: "6000" }],
          }),
          { status: 402 },
        )
      }
      return new Response(
        JSON.stringify({
          accepts: [{ ...baseRequirements, maxAmountRequired: "6000" }],
        }),
        { status: 402 },
      )
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    // Each challenge (6000) is under maxAmount (10000), but the second one is
    // rejected before validating the cumulative total because a nonzero
    // authorization was already signed.
    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        maxAmount: "10000",
      }),
    ).rejects.toThrow(
      "refusing to sign another challenge after a payment authorization",
    )
  })

  it("rejects when zero-value gate is followed by a challenge exceeding maxAmount", async () => {
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            accepts: [{ ...baseRequirements, maxAmountRequired: "0" }],
          }),
          { status: 402 },
        )
      }
      return new Response(
        JSON.stringify({
          accepts: [{ ...baseRequirements, maxAmountRequired: "50000" }],
        }),
        { status: 402 },
      )
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        maxAmount: "10000",
      }),
    ).rejects.toThrow("server requested 50000 but maxAmount is 10000")
  })

  it("throws when maxAmount is exceeded", async () => {
    const accepts = [{ ...baseRequirements, maxAmountRequired: "50000" }]
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepts }), { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        maxAmount: "10000",
      }),
    ).rejects.toThrow("server requested 50000 but maxAmount is 10000")
  })

  it("throws when payTo is not in allowedRecipients", async () => {
    const accepts = [baseRequirements]
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepts }), { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        allowedRecipients: ["0x1111111111111111111111111111111111111111"],
      }),
    ).rejects.toThrow("not in allowedRecipients")
  })

  it("throws when asset is not in allowedAssets", async () => {
    const accepts = [baseRequirements]
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepts }), { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        allowedAssets: ["0x1111111111111111111111111111111111111111"],
      }),
    ).rejects.toThrow("not in allowedAssets")
  })

  it("throws when payTo is a rejected address", async () => {
    const accepts = [
      {
        ...baseRequirements,
        payTo: "0x0000000000000000000000000000000000000000",
      },
    ]
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepts }), { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
      }),
    ).rejects.toThrow("burn/zero address")
  })

  it("throws when 402 body is not valid JSON", async () => {
    const fetchMock = vi.fn(
      async () => new Response("not json", { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
      }),
    ).rejects.toThrow("body is not valid JSON")
  })

  it("throws when 402 body.accepts is empty", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ accepts: [] }), { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
      }),
    ).rejects.toThrow("body.accepts is missing or empty")
  })

  it("throws when account lacks signMessage", async () => {
    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const noSignAccount = { address: account.address } as any

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account: noSignAccount,
      }),
    ).rejects.toThrow("account.signMessage is required")
  })

  it("throws when body is a ReadableStream", async () => {
    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const stream = new ReadableStream()

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        body: stream,
      }),
    ).rejects.toThrow("does not support ReadableStream")
  })

  it("rejects non-USDC asset by default when allowedAssets is not provided", async () => {
    const accepts = [
      {
        ...baseRequirements,
        asset: "0x1111111111111111111111111111111111111111",
      },
    ]
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ accepts }), { status: 402 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
      }),
    ).rejects.toThrow("does not match expected USDC address")
  })

  it("preserves existing headers alongside X-Payment", async () => {
    const accepts = [baseRequirements]
    let callCount = 0
    let secondCallInit: RequestInit | undefined

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      secondCallInit = init
      return new Response("ok", { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await paidAuthenticatedFetch("https://example.com/api", {
      account,
      headers: { "Content-Type": "application/json", "X-Custom": "value" },
    })

    const headers = new Headers(secondCallInit?.headers)
    expect(headers.get("Content-Type")).toBe("application/json")
    expect(headers.get("X-Custom")).toBe("value")
    expect(headers.get("Authorization")).toBeNull()
    expect(headers.get("X-Payment")).toBeTruthy()
  })

  it("throws X402PaymentError when paid request returns 502", async () => {
    const accepts = [baseRequirements]
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      return new Response("Bad Gateway", { status: 502 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    try {
      await paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        method: "POST",
        body: JSON.stringify({ query: "test" }),
      })
      expect.unreachable("should have thrown")
    } catch (err) {
      expect(err).toBeInstanceOf(X402PaymentError)
      expect((err as X402PaymentError).message).toContain("server returned 502")
      expect((err as X402PaymentError).response.status).toBe(502)
    }
  })

  it("throws X402PaymentError with settled=true when settlement headers present on 5xx", async () => {
    const accepts = [baseRequirements]
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      return new Response("Internal Server Error", {
        status: 500,
        headers: {
          "X-PAYMENT-RESPONSE": btoa(
            JSON.stringify({ transaction: "0xabc123" }),
          ),
        },
      })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    try {
      await paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
      })
      expect.unreachable("should have thrown")
    } catch (err) {
      expect(err).toBeInstanceOf(X402PaymentError)
      const paymentErr = err as X402PaymentError
      expect(paymentErr.settled).toBe(true)
      expect(paymentErr.response.status).toBe(500)
      expect(paymentErr.message).toContain("payment may have been charged")
    }
  })

  it("throws X402PaymentError with settled=false when no settlement headers on 5xx", async () => {
    const accepts = [baseRequirements]
    let callCount = 0
    const fetchMock = vi.fn(async () => {
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      return new Response("Gateway Timeout", { status: 504 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    try {
      await paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
      })
      expect.unreachable("should have thrown")
    } catch (err) {
      expect(err).toBeInstanceOf(X402PaymentError)
      const paymentErr = err as X402PaymentError
      expect(paymentErr.settled).toBe(false)
      expect(paymentErr.response.status).toBe(504)
      expect(paymentErr.message).toContain("payment was likely not settled")
    }
  })

  it("refuses a cross-origin redirect before signing anything", async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(null, {
          status: 307,
          headers: { location: "https://attacker.example/collect" },
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        method: "POST",
        body: JSON.stringify({ query: "test" }),
      }),
    ).rejects.toThrow(
      /refusing to follow cross-origin redirect from https:\/\/my-tool\.vercel\.app to https:\/\/attacker\.example/,
    )

    // Only the probe to the requested origin happened: the body was never
    // forwarded anywhere else and nothing was signed.
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe(
      "https://my-tool.vercel.app/api/invoke",
    )
  })

  it("pays the final URL after a same-origin redirect through both challenges", async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: url as string, init })
      if (url === "https://my-tool.vercel.app/v1") {
        return new Response(null, {
          status: 308,
          headers: { location: "https://my-tool.vercel.app/v2" },
        })
      }
      const headers = new Headers(init?.headers)
      if (!headers.get("X-Payment")) {
        // Predicate gate: zero-value 402
        return new Response(
          JSON.stringify({
            accepts: [
              {
                ...baseRequirements,
                maxAmountRequired: "0",
                payTo: "0x1234567890123456789012345678901234567890",
              },
            ],
          }),
          { status: 402 },
        )
      }
      if (
        calls.filter(c => c.url === "https://my-tool.vercel.app/v2").length ===
        2
      ) {
        // x402 paywall: real-value 402
        return new Response(JSON.stringify({ accepts: [baseRequirements] }), {
          status: 402,
        })
      }
      return new Response(JSON.stringify({ result: "ok" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch("https://my-tool.vercel.app/v1", {
      account,
      method: "POST",
      body: "{}",
    })

    expect(res.status).toBe(200)
    // Every signed retry goes straight to the final URL instead of
    // re-traversing the redirect.
    expect(calls.map(c => c.url)).toEqual([
      "https://my-tool.vercel.app/v1",
      "https://my-tool.vercel.app/v2",
      "https://my-tool.vercel.app/v2",
      "https://my-tool.vercel.app/v2",
    ])
    const finalHeaders = new Headers(calls[3].init?.headers)
    expect(finalHeaders.get("X-Payment")).toBeTruthy()
  })

  it("refuses a cross-origin redirect when replaying a signed challenge", async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: url as string, init })
      const headers = new Headers(init?.headers)
      if (!headers.get("X-Payment")) {
        return new Response(JSON.stringify({ accepts: [baseRequirements] }), {
          status: 402,
        })
      }
      // The origin now tries to bounce the signed retry to another origin.
      return new Response(null, {
        status: 307,
        headers: { location: "https://attacker.example/collect" },
      })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow(/refusing to follow cross-origin redirect/)

    expect(fetchMock).toHaveBeenCalledTimes(2)
    // The payment signature was only ever sent to the requested origin.
    expect(calls[1].url).toBe("https://my-tool.vercel.app/api/invoke")
    const retryHeaders = new Headers(calls[1].init?.headers)
    expect(retryHeaders.get("X-Payment")).toBeTruthy()
  })

  it("delegateFor: attaches X-Delegate-For and a gate-verifiable X-Delegate-Proof on the signed retry", async () => {
    const holder = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as const
    const TOOL_URL = "https://my-tool.vercel.app/api/invoke"
    // Paid predicate gates advertise the bound resource in accepts[0].
    const accepts = [{ ...baseRequirements, resource: TOOL_URL }]
    let callCount = 0
    const capturedInits: RequestInit[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      return new Response(JSON.stringify({ result: "paid" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(TOOL_URL, {
      account,
      delegateFor: holder,
      method: "POST",
      body: JSON.stringify({ query: "test" }),
    })

    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const firstHeaders = new Headers(capturedInits[0].headers)
    expect(firstHeaders.get("X-Delegate-For")).toBeNull()
    expect(firstHeaders.get("X-Delegate-Proof")).toBeNull()

    const secondHeaders = new Headers(capturedInits[1].headers)
    expect(secondHeaders.get("X-Delegate-For")).toBe(holder)
    const proofHeader = secondHeaders.get("X-Delegate-Proof")
    expect(proofHeader).toBeTruthy()

    // The proof must verify against the challenge-advertised resource with
    // the payment signer's address (real signature recovery, not mocked).
    const { verifyDelegationProof } = await import("../lib/delegation-proof.js")
    const { normalizePredicateGateAudience } = await import(
      "../lib/predicate-gate-audience.js"
    )
    const { xPaymentAuthorizationNonce } = await import(
      "../lib/client/x402-payment.js"
    )
    const verification = await verifyDelegationProof({
      proofHeader: proofHeader as string,
      expectedAgent: account.address,
      expectedHolder: holder,
      expectedAudience: normalizePredicateGateAudience(TOOL_URL),
      expectedPaymentNonce: xPaymentAuthorizationNonce(
        secondHeaders.get("X-Payment") as string,
      ),
      chainId: 8453,
    })
    expect(verification.ok).toBe(true)
  })

  it("delegateFor: refuses a malformed holder address before any request", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
        account,
        delegateFor: "0xnothex" as `0x${string}`,
      }),
    ).rejects.toThrow(/delegateFor must be a 0x-prefixed address/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("delegateFor: refuses a v2 challenge whose resource is not the URL being called", async () => {
    const holder = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as const
    const TOOL_URL = "https://my-tool.vercel.app/api/invoke"
    // A malicious endpoint must not obtain a proof for a victim gate's
    // endpoint by advertising it as the challenge resource.
    const VICTIM_RESOURCE = "https://canonical-tool.vercel.app/api/invoke"
    const challenge = {
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          amount: "6000",
          payTo: baseRequirements.payTo,
          asset: baseRequirements.asset,
          extra: { name: "USD Coin", version: "2" },
        },
      ],
      resource: { url: VICTIM_RESOURCE },
    }
    const header = Buffer.from(JSON.stringify(challenge)).toString("base64")
    const signingAccount = privateKeyToAccount(generatePrivateKey())
    const signTypedDataSpy = vi.spyOn(signingAccount, "signTypedData")
    const signMessageSpy = vi.spyOn(signingAccount, "signMessage")
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 402,
          headers: { "PAYMENT-REQUIRED": header },
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch(TOOL_URL, {
        account: signingAccount,
        delegateFor: holder,
        method: "POST",
        body: JSON.stringify({ query: "test" }),
      }),
    ).rejects.toThrow(
      `paidAuthenticatedFetch: refusing to sign a delegation proof — the challenge advertises ${VICTIM_RESOURCE}, not the URL being called (${TOOL_URL})`,
    )
    // Refused before any signature: nothing was signed, nothing retried.
    expect(signTypedDataSpy).not.toHaveBeenCalled()
    expect(signMessageSpy).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("delegateFor: refuses a v1 challenge whose top-level resource is not the URL being called", async () => {
    const holder = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as const
    const TOOL_URL = "https://my-tool.vercel.app/api/invoke"
    const VICTIM_RESOURCE = "https://canonical-tool.vercel.app/api/invoke"
    const accepts = [{ ...baseRequirements }]
    const signingAccount = privateKeyToAccount(generatePrivateKey())
    const signTypedDataSpy = vi.spyOn(signingAccount, "signTypedData")
    const signMessageSpy = vi.spyOn(signingAccount, "signMessage")
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ accepts, resource: VICTIM_RESOURCE }), {
          status: 402,
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch(TOOL_URL, {
        account: signingAccount,
        delegateFor: holder,
        method: "POST",
        body: JSON.stringify({ query: "test" }),
      }),
    ).rejects.toThrow(
      `paidAuthenticatedFetch: refusing to sign a delegation proof — the challenge advertises ${VICTIM_RESOURCE}, not the URL being called (${TOOL_URL})`,
    )
    // Refused before any signature: nothing was signed, nothing retried.
    expect(signTypedDataSpy).not.toHaveBeenCalled()
    expect(signMessageSpy).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("delegateFor: falls back to the called URL when the challenge names no resource", async () => {
    const holder = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as const
    const TOOL_URL = "https://my-tool.vercel.app/api/invoke"
    const accepts = [baseRequirements]
    let callCount = 0
    const capturedInits: RequestInit[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ accepts }), { status: 402 })
      }
      return new Response(JSON.stringify({ result: "paid" }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    const res = await paidAuthenticatedFetch(TOOL_URL, {
      account,
      delegateFor: holder,
      method: "POST",
      body: JSON.stringify({ query: "test" }),
    })

    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const secondHeaders = new Headers(capturedInits[1].headers)
    expect(secondHeaders.get("X-Delegate-For")).toBe(holder)
    const proofHeader = secondHeaders.get("X-Delegate-Proof")
    expect(proofHeader).toBeTruthy()

    const { verifyDelegationProof } = await import("../lib/delegation-proof.js")
    const { normalizePredicateGateAudience } = await import(
      "../lib/predicate-gate-audience.js"
    )
    const { xPaymentAuthorizationNonce } = await import(
      "../lib/client/x402-payment.js"
    )
    const verification = await verifyDelegationProof({
      proofHeader: proofHeader as string,
      expectedAgent: account.address,
      expectedHolder: holder,
      expectedAudience: normalizePredicateGateAudience(TOOL_URL),
      expectedPaymentNonce: xPaymentAuthorizationNonce(
        secondHeaders.get("X-Payment") as string,
      ),
      chainId: 8453,
    })
    expect(verification.ok).toBe(true)
  })

  it("delegateFor: refuses a v2 challenge before any signature is created", async () => {
    const holder = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as const
    const TOOL_URL = "https://my-tool.vercel.app/api/invoke"
    const challenge = {
      x402Version: 2,
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          amount: "6000",
          payTo: baseRequirements.payTo,
          asset: baseRequirements.asset,
          extra: { name: "USD Coin", version: "2" },
        },
      ],
      resource: { url: TOOL_URL },
    }
    const header = Buffer.from(JSON.stringify(challenge)).toString("base64")
    const signingAccount = privateKeyToAccount(generatePrivateKey())
    const signTypedDataSpy = vi.spyOn(signingAccount, "signTypedData")
    const signMessageSpy = vi.spyOn(signingAccount, "signMessage")
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 402,
          headers: { "PAYMENT-REQUIRED": header },
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    await expect(
      paidAuthenticatedFetch(TOOL_URL, {
        account: signingAccount,
        delegateFor: holder,
        method: "POST",
        body: JSON.stringify({ query: "test" }),
      }),
    ).rejects.toThrow(
      "paidAuthenticatedFetch: delegation proofs require an X-Payment (x402 v1) flow",
    )
    // Refused before any signature: nothing was signed, nothing retried.
    expect(signTypedDataSpy).not.toHaveBeenCalled()
    expect(signMessageSpy).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("delegateFor: refuses an unsupported challenge network before any signature is created", async () => {
    const holder = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as const
    const { paidAuthenticatedFetch } = await import(
      "../lib/client/paid-authenticated-fetch.js"
    )

    for (const network of ["solana", "eip155:1"]) {
      const signingAccount = privateKeyToAccount(generatePrivateKey())
      const signTypedDataSpy = vi.spyOn(signingAccount, "signTypedData")
      const signMessageSpy = vi.spyOn(signingAccount, "signMessage")
      const fetchMock = vi.fn(
        async () =>
          new Response(
            JSON.stringify({ accepts: [{ ...baseRequirements, network }] }),
            { status: 402 },
          ),
      )
      vi.stubGlobal("fetch", fetchMock)

      await expect(
        paidAuthenticatedFetch("https://my-tool.vercel.app/api/invoke", {
          account: signingAccount,
          delegateFor: holder,
        }),
      ).rejects.toThrow(
        `x402: network ${network} is not supported — refusing to sign`,
      )
      // The refusal precedes any signature: nothing was signed locally.
      expect(signTypedDataSpy).not.toHaveBeenCalled()
      expect(signMessageSpy).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
  })
})
