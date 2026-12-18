import { hashDomain } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  USDC_BASE_ADDRESS,
  USDC_BASE_SEPOLIA_ADDRESS,
} from "../lib/middleware/x402-facilitators.js"
import { derivePredicateGateRecipient } from "../lib/predicate-gate-audience.js"
import {
  signZeroValueAuthorization,
  usdcEip712Domain,
} from "../lib/usage/eip3009-auth.js"

vi.mock("viem", async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return { ...actual }
})

function mockWalletClient(
  overrides: { address?: `0x${string}`; signature?: `0x${string}` } = {},
) {
  const address =
    overrides.address ?? "0xabcdefabcdef1234567890abcdefabcdef12345678"
  const signature =
    overrides.signature ??
    "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef00"
  return {
    account: { address },
    signTypedData: vi.fn().mockResolvedValue(signature),
  } as unknown as Parameters<
    typeof signZeroValueAuthorization
  >[0]["walletClient"]
}

describe("signZeroValueAuthorization", () => {
  it("returns a zero-value authorization with correct fields", async () => {
    const client = mockWalletClient()
    const result = await signZeroValueAuthorization({
      walletClient: client,
      from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
      to: "0x0000000000000000000000000000000000000000",
      chainId: 8453,
    })

    expect(result.value).toBe("0")
    const validAfter = Number(result.validAfter)
    const nowSec = Math.floor(Date.now() / 1000)
    expect(validAfter).toBeGreaterThanOrEqual(nowSec - 62)
    expect(validAfter).toBeLessThanOrEqual(nowSec - 58)
    const validBefore = Number(result.validBefore)
    expect(validBefore).toBeGreaterThan(nowSec)
    expect(validBefore).toBeLessThanOrEqual(nowSec + 300)
    expect(result.from).toBe("0xabcdefabcdef1234567890abcdefabcdef12345678")
    expect(result.to).toBe("0x0000000000000000000000000000000000000000")
    expect(result.chainId).toBe(8453)
    expect(result.signature).toMatch(/^0x/)
    expect(result.nonce).toMatch(/^0x/)
  })

  it("uses Base USDC address by default for chainId 8453", async () => {
    const client = mockWalletClient()
    const signSpy = (
      client as unknown as { signTypedData: ReturnType<typeof vi.fn> }
    ).signTypedData

    await signZeroValueAuthorization({
      walletClient: client,
      from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
      to: "0x0000000000000000000000000000000000000000",
      chainId: 8453,
    })

    const callArgs = signSpy.mock.calls[0]![0]
    expect(callArgs.domain.verifyingContract).toBe(
      "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    )
  })

  it("uses explicit tokenAddress when provided", async () => {
    const client = mockWalletClient()
    const signSpy = (
      client as unknown as { signTypedData: ReturnType<typeof vi.fn> }
    ).signTypedData
    const customToken =
      "0x1111111111111111111111111111111111111111" as `0x${string}`

    await signZeroValueAuthorization({
      walletClient: client,
      from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
      to: "0x0000000000000000000000000000000000000000",
      chainId: 8453,
      tokenAddress: customToken,
    })

    const callArgs = signSpy.mock.calls[0]![0]
    expect(callArgs.domain.verifyingContract).toBe(customToken)
  })

  it("throws for unknown chainId without tokenAddress", async () => {
    const client = mockWalletClient()

    await expect(
      signZeroValueAuthorization({
        walletClient: client,
        from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
        to: "0x0000000000000000000000000000000000000000",
        chainId: 999999,
      }),
    ).rejects.toThrow("No USDC token address known for chainId 999999")
  })

  it("throws when walletClient has no account", async () => {
    const client = { signTypedData: vi.fn() } as unknown as Parameters<
      typeof signZeroValueAuthorization
    >[0]["walletClient"]

    await expect(
      signZeroValueAuthorization({
        walletClient: client,
        from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
        to: "0x0000000000000000000000000000000000000000",
        chainId: 8453,
      }),
    ).rejects.toThrow("walletClient must have an account")
  })

  it("signs with EIP-712 TransferWithAuthorization types", async () => {
    const client = mockWalletClient()
    const signSpy = (
      client as unknown as { signTypedData: ReturnType<typeof vi.fn> }
    ).signTypedData

    await signZeroValueAuthorization({
      walletClient: client,
      from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
      to: "0x0000000000000000000000000000000000000000",
      chainId: 8453,
    })

    expect(signSpy).toHaveBeenCalledOnce()
    const callArgs = signSpy.mock.calls[0]![0]
    expect(callArgs.primaryType).toBe("TransferWithAuthorization")
    expect(callArgs.domain.name).toBe("USD Coin")
    expect(callArgs.domain.version).toBe("2")
    expect(callArgs.domain.chainId).toBe(8453)
    expect(callArgs.message.value).toBe(0n)
    const validAfterBigInt = callArgs.message.validAfter as bigint
    const nowSec = Math.floor(Date.now() / 1000)
    expect(Number(validAfterBigInt)).toBeGreaterThanOrEqual(nowSec - 62)
    expect(Number(validAfterBigInt)).toBeLessThanOrEqual(nowSec - 58)
  })

  it("generates a unique nonce per call", async () => {
    const client = mockWalletClient()

    const result1 = await signZeroValueAuthorization({
      walletClient: client,
      from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
      to: "0x0000000000000000000000000000000000000000",
      chainId: 8453,
    })
    const result2 = await signZeroValueAuthorization({
      walletClient: client,
      from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
      to: "0x0000000000000000000000000000000000000000",
      chainId: 8453,
    })

    expect(result1.nonce).not.toBe(result2.nonce)
  })
})

// DOMAIN_SEPARATOR() read from each token with eth_call on 2026-12-07.
const ONCHAIN_USDC_DOMAIN_SEPARATORS = [
  {
    chainId: 8453,
    token: USDC_BASE_ADDRESS,
    separator:
      "0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f",
  },
  {
    chainId: 84532,
    token: USDC_BASE_SEPOLIA_ADDRESS,
    separator:
      "0x71f17a3b2ff373b803d70a5a07c046c1a2bc8e89c09ef722fcb047abe94c9818",
  },
] as const

describe("usdcEip712Domain", () => {
  it.each(
    ONCHAIN_USDC_DOMAIN_SEPARATORS,
  )("matches the onchain DOMAIN_SEPARATOR of USDC on chain $chainId", ({
    chainId,
    token,
    separator,
  }) => {
    const separatorFromSdkDomain = hashDomain({
      domain: {
        ...usdcEip712Domain(chainId),
        chainId,
        verifyingContract: token,
      },
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
      },
    })
    expect(separatorFromSdkDomain).toBe(separator)
  })

  it("signs a Base Sepolia zero-value authorization with the USDC domain name", async () => {
    const client = mockWalletClient()
    const signSpy = (
      client as unknown as { signTypedData: ReturnType<typeof vi.fn> }
    ).signTypedData

    await signZeroValueAuthorization({
      walletClient: client,
      from: "0xabcdefabcdef1234567890abcdefabcdef12345678",
      to: "0x0000000000000000000000000000000000000000",
      chainId: 84532,
      tokenAddress: USDC_BASE_SEPOLIA_ADDRESS,
    })

    expect(signSpy.mock.calls[0]![0].domain).toEqual({
      name: "USDC",
      version: "2",
      chainId: 84532,
      verifyingContract: USDC_BASE_SEPOLIA_ADDRESS,
    })
  })
})

describe("eip3009AuthenticatedFetch", () => {
  const account = privateKeyToAccount(generatePrivateKey())
  const OPERATOR = "0x5ECA0441311643608a8c9Ab8B250f695Dd32E2a8" as const
  const TOOL_URL = "https://tool.example.com/api"
  const TOOL_ID = 42n
  const BOUND_RECIPIENT = derivePredicateGateRecipient({
    audience: TOOL_URL,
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
  })

  it("retries with X-Payment from 402 challenge", async () => {
    let callCount = 0
    const capturedInits: RequestInit[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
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
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    const res = await eip3009AuthenticatedFetch(TOOL_URL, {
      account,
      method: "POST",
      body: "{}",
    })

    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // First call has no auth headers
    const firstHeaders = new Headers(capturedInits[0].headers)
    expect(firstHeaders.get("Authorization")).toBeNull()
    expect(firstHeaders.get("X-Payment")).toBeNull()

    // Second call has X-Payment only
    const secondHeaders = new Headers(capturedInits[1].headers)
    expect(secondHeaders.get("Authorization")).toBeNull()
    expect(secondHeaders.get("X-Payment")).toBeTruthy()
    expect(fetchMock.mock.calls[1][0]).toBe(TOOL_URL)
  })

  it("retries the final URL after a same-origin redirect on the initial request", async () => {
    const initialUrl = "https://tool.example.com/start"
    const redirectedUrl = "https://tool.example.com/api"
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
      if (url === initialUrl) {
        // The redirect must be inspectable, not auto-followed by fetch.
        expect(init?.redirect).toBe("manual")
        return new Response(null, {
          status: 307,
          headers: { location: redirectedUrl },
        })
      }
      if (!headers["x-payment"]) {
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
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )
    const response = await eip3009AuthenticatedFetch(initialUrl, {
      account,
      method: "POST",
      body: '{"query":"test"}',
    })

    expect(response.status).toBe(200)
    // Redirect hop, 402 challenge at the final URL, signed replay to the
    // final URL with the original POST body (307 preserves both).
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(calls.map(c => c.url)).toEqual([
      initialUrl,
      redirectedUrl,
      redirectedUrl,
    ])
    expect(calls[1].method).toBe("POST")
    expect(calls[1].headers["x-payment"]).toBeUndefined()
    expect(calls[2].method).toBe("POST")
    expect(calls[2].headers["x-payment"]).toBeTruthy()
    // 307 preserves the body: the challenge request and the signed replay
    // both carry the caller's original body.
    expect(calls[0].body).toBe('{"query":"test"}')
    expect(calls[1].body).toBe('{"query":"test"}')
    expect(calls[2].body).toBe('{"query":"test"}')
  })

  it("refuses a cross-origin redirect on the initial request before any byte reaches the other origin", async () => {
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

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch(TOOL_URL, {
        account,
        method: "POST",
        body: '{"secret":"value"}',
      }),
    ).rejects.toThrow(
      /refusing to follow cross-origin redirect.*tool\.example\.com.*attacker\.example/,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("refuses a cross-origin redirect on the signed retry without forwarding X-Payment", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = Object.fromEntries(
        new Headers(init?.headers).entries(),
      ) as Record<string, string>
      calls.push({ url: url as string, headers })
      if (!headers["x-payment"]) {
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
      // The signed replay hits a redirect pointing at another origin; the
      // redirect must be inspectable, not auto-followed by fetch.
      expect(init?.redirect).toBe("manual")
      return new Response(null, {
        status: 307,
        headers: { location: "https://attacker.example/api" },
      })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch(TOOL_URL, {
        account,
        method: "POST",
        body: '{"query":"test"}',
      }),
    ).rejects.toThrow(
      /refusing to follow cross-origin redirect.*tool\.example\.com.*attacker\.example/,
    )
    // Initial request and signed replay, both to the tool's origin only:
    // the zero-value X-Payment header never reached attacker.example.
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(calls.map(c => c.url)).toEqual([TOOL_URL, TOOL_URL])
    expect(calls[1].headers["x-payment"]).toBeTruthy()
  })

  it("follows a same-origin redirect on the signed retry with the X-Payment header", async () => {
    const retryUrl = "https://tool.example.com/v2"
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
      if (!headers["x-payment"]) {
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
      if (url === TOOL_URL) {
        // The signed replay redirects within the same origin; the redirect
        // must be inspectable, not auto-followed by fetch.
        expect(init?.redirect).toBe("manual")
        return new Response(null, {
          status: 307,
          headers: { location: retryUrl },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )
    const response = await eip3009AuthenticatedFetch(TOOL_URL, {
      account,
      method: "POST",
      body: '{"query":"test"}',
    })

    expect(response.status).toBe(200)
    // 402 challenge, signed replay, same-origin redirect hop: the 307
    // preserves the method, body, and the X-Payment header.
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(calls.map(c => c.url)).toEqual([TOOL_URL, TOOL_URL, retryUrl])
    expect(calls[1].method).toBe("POST")
    expect(calls[2].method).toBe("POST")
    expect(calls[2].headers["x-payment"]).toBeTruthy()
    // The challenge request, the signed replay, and the redirect hop all
    // carry the caller's original body.
    expect(calls[0].body).toBe('{"query":"test"}')
    expect(calls[1].body).toBe('{"query":"test"}')
    expect(calls[2].body).toBe('{"query":"test"}')
  })

  it("signed X-Payment always authorizes value 0", async () => {
    let callCount = 0
    const capturedInits: RequestInit[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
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
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await eip3009AuthenticatedFetch(TOOL_URL, {
      account,
      method: "POST",
      body: "{}",
    })

    const xPayment = new Headers(capturedInits[1].headers).get("X-Payment")
    const decoded = JSON.parse(
      Buffer.from(xPayment as string, "base64").toString("utf-8"),
    ) as { payload: { authorization: { value: string } } }
    expect(decoded.payload.authorization.value).toBe("0")
  })

  it("returns the 402 as-is without signing when the challenge requests a non-zero amount", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "1000000",
                payTo: OPERATOR,
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: { name: "USD Coin", version: "2" },
              },
            ],
          }),
          { status: 402 },
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    const res = await eip3009AuthenticatedFetch(
      "https://tool.example.com/api",
      { account, method: "POST", body: "{}" },
    )

    expect(res.status).toBe(402)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("returns the 402 as-is when the challenge amount is unparseable", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "not-a-number",
                payTo: OPERATOR,
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: { name: "USD Coin", version: "2" },
              },
            ],
          }),
          { status: 402 },
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    const res = await eip3009AuthenticatedFetch(
      "https://tool.example.com/api",
      { account, method: "POST", body: "{}" },
    )

    expect(res.status).toBe(402)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("throws when payTo is not in allowedRecipients", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "0",
                payTo: "0xDeAdBeEfDeAdBeEfDeAdBeEfDeAdBeEfDeAdBeEf",
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: { name: "USD Coin", version: "2" },
              },
            ],
          }),
          { status: 402 },
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch("https://tool.example.com/api", {
        account,
        method: "POST",
        body: "{}",
        allowedRecipients: [OPERATOR],
      }),
    ).rejects.toThrow(/not in allowedRecipients/)
  })

  it("throws when payTo is not in allowedRecipients even for a non-zero challenge", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "1000000",
                payTo: "0xDeAdBeEfDeAdBeEfDeAdBeEfDeAdBeEfDeAdBeEf",
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: { name: "USD Coin", version: "2" },
              },
            ],
          }),
          { status: 402 },
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch("https://tool.example.com/api", {
        account,
        method: "POST",
        body: "{}",
        allowedRecipients: [OPERATOR],
      }),
    ).rejects.toThrow(/not in allowedRecipients/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("rejects a predicate authorization relayed from another endpoint", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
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
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch("https://phishing.example/api", {
        account,
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow(/is not bound to https:\/\/phishing\.example\/api/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("rejects a zero-value challenge without predicate audience metadata", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "0",
                payTo: OPERATOR,
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: { name: "USD Coin", version: "2" },
              },
            ],
          }),
          { status: 402 },
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch(TOOL_URL, {
        account,
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow(/missing a valid audience binding/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("throws without signing when the zero-value challenge asset is not canonical USDC", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "base",
                maxAmountRequired: "0",
                payTo: BOUND_RECIPIENT,
                asset: "0x1111111111111111111111111111111111111111",
                extra: {
                  ...PREDICATE_GATE_EXTRA,
                  name: "Evil Contract",
                  version: "1",
                },
              },
            ],
          }),
          { status: 402 },
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch("https://tool.example.com/api", {
        account,
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow(/does not match expected USDC address/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("throws without signing when the challenge network is unsupported", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            x402Version: 1,
            accepts: [
              {
                scheme: "exact",
                network: "eip155:1",
                maxAmountRequired: "0",
                payTo: BOUND_RECIPIENT,
                asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                extra: PREDICATE_GATE_EXTRA,
              },
            ],
          }),
          { status: 402 },
        ),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch("https://tool.example.com/api", {
        account,
        method: "POST",
        body: "{}",
      }),
    ).rejects.toThrow(/network eip155:1 is not supported/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("returns 402 as-is when no accepts in challenge body", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "payment required" }), {
          status: 402,
        }),
    )
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    const res = await eip3009AuthenticatedFetch(
      "https://tool.example.com/api",
      { account },
    )

    expect(res.status).toBe(402)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("delegateFor: attaches X-Delegate-For and a gate-verifiable X-Delegate-Proof on the signed retry", async () => {
    const holder = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as const
    let callCount = 0
    const capturedInits: RequestInit[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedInits.push(init ?? {})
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
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    const res = await eip3009AuthenticatedFetch(TOOL_URL, {
      account,
      delegateFor: holder,
      method: "POST",
      body: "{}",
    })

    expect(res.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // First call carries no delegation headers.
    const firstHeaders = new Headers(capturedInits[0].headers)
    expect(firstHeaders.get("X-Delegate-For")).toBeNull()
    expect(firstHeaders.get("X-Delegate-Proof")).toBeNull()

    // Retry carries the holder plus a proof the gate actually verifies
    // (real signature recovery, not mocked).
    const secondHeaders = new Headers(capturedInits[1].headers)
    expect(secondHeaders.get("X-Payment")).toBeTruthy()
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

  it("delegateFor: refuses a malformed holder address before any request", async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const { eip3009AuthenticatedFetch } = await import(
      "../lib/client/eip3009-auth.js"
    )

    await expect(
      eip3009AuthenticatedFetch(TOOL_URL, {
        account,
        delegateFor: "0xnothex" as `0x${string}`,
      }),
    ).rejects.toThrow(/delegateFor must be a 0x-prefixed address/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
