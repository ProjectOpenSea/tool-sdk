import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ToolContext } from "../types.js"
import { createDelegateProofHeaderBuilder } from "./helpers/delegation-proof.js"
import { createXPaymentHeaderBuilder } from "./helpers/x402.js"

const TEST_CALLER = "0xabcdefabcdef1234567890abcdefabcdef123456" as const
const TEST_TOOL_ID = 42n
const TEST_OPERATOR =
  "0x5ECA0441311643608a8c9Ab8B250f695Dd32E2a8" as `0x${string}`
const TEST_PREDICATE =
  "0xpredicatepredicatepredicatepredicatepredi" as `0x${string}`

const mockTryHasAccess = vi.fn(async () => ({ ok: true, granted: true }))
const mockGetToolConfig = vi.fn(async () => ({
  creator: TEST_OPERATOR,
  metadataURI: "https://example.com/manifest.json",
  manifestHash: "0x0",
  accessPredicate: TEST_PREDICATE,
}))

vi.mock("../lib/onchain/registry.js", () => ({
  ToolRegistryClient: class {
    tryHasAccess = mockTryHasAccess
    getToolConfig = mockGetToolConfig
  },
}))

const mockRecoverTypedDataAddress = vi
  .fn()
  .mockResolvedValue(TEST_CALLER as `0x${string}`)

// Shared stub for the delegate.xyz DelegateRegistry `checkDelegateForAll`
// staticcall. Defaults to `true` so non-delegation tests are unaffected;
// delegation tests override it per-case.
const mockReadContract = vi.fn().mockResolvedValue(true)

vi.mock("viem", async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: (...args: unknown[]) => mockReadContract(...args),
    }),
    recoverTypedDataAddress: (...args: unknown[]) =>
      mockRecoverTypedDataAddress(...args),
  }
})

const mockFetch = vi.fn()

beforeEach(() => {
  mockTryHasAccess.mockReset()
  mockTryHasAccess.mockResolvedValue({ ok: true, granted: true })
  mockGetToolConfig.mockReset()
  mockGetToolConfig.mockResolvedValue({
    creator: TEST_OPERATOR,
    metadataURI: "https://example.com/manifest.json",
    manifestHash: "0x0",
    accessPredicate: TEST_PREDICATE,
  })
  mockRecoverTypedDataAddress.mockReset()
  mockRecoverTypedDataAddress.mockResolvedValue(TEST_CALLER as `0x${string}`)
  mockReadContract.mockReset()
  mockReadContract.mockResolvedValue(true)
  mockFetch.mockReset()
  vi.stubGlobal("fetch", mockFetch)
})

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

// The paid gate settles through the facilitator, so its default authorization
// carries a non-zero value.
const makeXPaymentHeader = createXPaymentHeaderBuilder({
  from: TEST_CALLER,
  to: TEST_OPERATOR,
  value: "1000000",
})

function mockFacilitatorVerifySuccess() {
  mockFetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ isValid: true, payer: TEST_CALLER }), {
      status: 200,
    }),
  )
}

function mockFacilitatorSettleSuccess(network = "base") {
  mockFetch.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        success: true,
        transaction: "0xtxhash123",
        network,
      }),
      { status: 200 },
    ),
  )
}

describe("paidPredicateGate", () => {
  it("returns 402 with real payment amount when no X-Payment", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(402)
    const body = await response?.json()
    expect(body.x402Version).toBe(1)
    expect(body.accepts[0].maxAmountRequired).toBe("1000000")
    expect(body.accepts[0].payTo).toBe(TEST_OPERATOR)
    expect(body.accepts[0].scheme).toBe("exact")
    expect(body.accepts[0].network).toBe("base")
  })

  it("succeeds when X-Payment valid + predicate passes + facilitator verifies", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
    expect(ctx.gates?.predicate).toEqual({ granted: true })
    expect(ctx.gates?.x402).toEqual({ paid: true, payer: TEST_CALLER })
  })

  it("rejects a replayed authorization with 402 when a replayGuard is configured", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    // Every /verify passes, so the reservation is the only thing rejecting the
    // replay. Not ordered mocks: both checks must see the same response.
    mockFetch.mockImplementation(
      async () =>
        new Response(JSON.stringify({ isValid: true, payer: TEST_CALLER }), {
          status: 200,
        }),
    )
    const claimed = new Set<string>()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
      replayGuard: {
        reserve: async key => {
          if (claimed.has(key)) return false
          claimed.add(key)
          return true
        },
      },
    })
    const header = makeXPaymentHeader()
    const makeRequest = () =>
      new Request("https://example.com/api", {
        method: "POST",
        headers: { "X-Payment": header },
      })

    const first = await gate.check(makeRequest(), { gates: {} })
    const second = await gate.check(makeRequest(), { gates: {} })

    expect(first).toBeNull()
    expect(second?.status).toBe(402)
    expect((await second?.json())?.error).toBe(
      "payment_authorization_already_used",
    )
  })

  it("releases the reservation when the facilitator throttles settlement", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    // A 429 is refused before processing, so the authorization is untouched.
    // An ambiguous failure keeps the claim instead.
    mockFetch.mockResolvedValueOnce(new Response("slow down", { status: 429 }))
    const release = vi.fn().mockResolvedValue(undefined)
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
      replayGuard: { reserve: async () => true, release },
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    await gate.check(request, ctx)
    await expect(gate.settle?.(ctx as ToolContext)).rejects.toThrow(
      /\/settle returned 429/,
    )

    expect(release).toHaveBeenCalledWith(
      expect.stringContaining(TEST_CALLER.toLowerCase()),
    )
  })

  it("keeps the reservation when the facilitator rejects the authorization", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false, error: "nonce used" }), {
        status: 200,
      }),
    )
    const release = vi.fn().mockResolvedValue(undefined)
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
      replayGuard: { reserve: async () => true, release },
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    await gate.check(request, ctx)
    await expect(gate.settle?.(ctx as ToolContext)).rejects.toThrow(
      /reported failure/,
    )

    expect(release).not.toHaveBeenCalled()
  })

  it("returns 403 when predicate denies access (no payment settled)", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: false })
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(403)
    const body = await response?.json()
    expect(body.error).toMatch(/access predicate denied/i)
    // Facilitator should NOT have been called
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("returns 401 when X-Payment to-address mismatches operatorAddress", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress:
        "0x1111111111111111111111111111111111111111" as `0x${string}`,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader({
          to: "0x2222222222222222222222222222222222222222",
        }),
      },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/address mismatch/i)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("accepts a non-zero-value authorization (paid gate must not enforce zero-value)", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      // Explicit non-zero value. The identity-gate zero-value rule must NOT
      // apply here since the facilitator settles the payment.
      headers: { "X-Payment": makeXPaymentHeader({ value: "1000000" }) },
    })

    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
    expect(ctx.gates?.x402).toEqual({ paid: true, payer: TEST_CALLER })
  })

  it("returns 401 when X-Payment is signed for a different chain", async () => {
    const { baseSepolia } = await import("viem/chains")
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    // Gate configured for base-sepolia; authorization declares base mainnet.
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
      chain: baseSepolia,
      network: "base-sepolia",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/network mismatch/i)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("verifies a Base payment against a non-Base registry chain", async () => {
    const { mainnet } = await import("viem/chains")
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    // Registry on Ethereum mainnet, payment on Base USDC. Identity must pin to
    // the x402 payment network (base), not the registry chain, otherwise every
    // caller fails closed with a network mismatch.
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
      chain: mainnet,
      network: "base",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
    expect(ctx.gates?.x402).toEqual({ paid: true, payer: TEST_CALLER })
  })

  it("fails closed with 500 when operatorAddress is unset", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    // The paid gate shares verifyXPaymentAuth (requireZeroValue: false), so the
    // fail-closed operator guard must also apply here.
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: undefined as unknown as `0x${string}`,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(500)
    const body = await response?.json()
    expect(body.error).toMatch(/operator address is not configured/i)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("returns 502 when facilitator /verify is unreachable", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFetch.mockRejectedValueOnce(new Error("network error"))
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/facilitator unreachable/i)
  })

  it("returns 402 when facilitator says payment is invalid", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ isValid: false, invalidReason: "insufficient_funds" }),
        { status: 200 },
      ),
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(402)
    const body = await response?.json()
    expect(body.error).toBe("insufficient_funds")
  })

  it("settle() calls facilitator /settle and sets settlementTxHash", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    // check() stashes the payment payload
    const response = await gate.check(request, ctx)
    expect(response).toBeNull()

    // settle() calls facilitator
    mockFacilitatorSettleSuccess()
    await gate.settle!(ctx as ToolContext)

    expect(ctx.gates?.x402?.settlementTxHash).toBe("0xtxhash123")
    expect(ctx.gates?.x402?.settlementChainId).toBe(8453)
    // verify was called once, settle was called once
    expect(mockFetch).toHaveBeenCalledTimes(2)
    const settleCall = mockFetch.mock.calls[1]
    expect(settleCall[0]).toContain("/settle")
  })

  it("resolves settlementChainId from a CAIP-2 facilitator network", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)
    expect(response).toBeNull()

    // Facilitator reports the CAIP-2 network form; the usage-reporting
    // chain id must still resolve so downstream reporters get a numeric id.
    mockFacilitatorSettleSuccess("eip155:8453")
    await gate.settle!(ctx as ToolContext)

    expect(ctx.gates?.x402?.settlementTxHash).toBe("0xtxhash123")
    expect(ctx.gates?.x402?.settlementChainId).toBe(8453)
  })

  it("returns 502 when registry call fails", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockTryHasAccess.mockRejectedValueOnce(new Error("rpc error"))
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/registry call failed/i)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("throws on construction when facilitator=cdp without createAuthHeaders", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    expect(() =>
      paidPredicateGate({
        toolId: TEST_TOOL_ID,
        operatorAddress: TEST_OPERATOR,
        amountUsdc: "1.00",
        facilitator: "cdp",
      }),
    ).toThrow(/createAuthHeaders is required/i)
  })

  it("uses base-sepolia network when configured", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "0.50",
      network: "base-sepolia",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(402)
    const body = await response?.json()
    expect(body.accepts[0].network).toBe("base-sepolia")
    expect(body.accepts[0].maxAmountRequired).toBe("500000")
    expect(body.accepts[0].extra).toEqual({ name: "USDC", version: "2" })
  })

  it("converts decimal amountUsdc to base units correctly", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "0.01",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
    })

    const response = await gate.check(request, ctx)

    const body = await response?.json()
    expect(body.accepts[0].maxAmountRequired).toBe("10000")
  })

  it("predicate is checked BEFORE facilitator (safety invariant)", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: false })
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    // Predicate denied → 403, facilitator never called
    expect(response?.status).toBe(403)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("returns 502 when the predicate misbehaves (tryHasAccess ok=false)", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockTryHasAccess.mockResolvedValueOnce({ ok: false, granted: false })
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/predicate misbehaved/i)
    // Payment must never be settled when the predicate result is untrusted.
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("returns 502 when facilitator /verify responds with a non-2xx status", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFetch.mockResolvedValueOnce(
      new Response("upstream boom", { status: 500 }),
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/facilitator unreachable/i)
  })

  // -------------------------------------------------------------------------
  // amountUsdc validation (throws at construction)
  // -------------------------------------------------------------------------

  it("throws at construction for a non-numeric amountUsdc", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    expect(() =>
      paidPredicateGate({
        toolId: TEST_TOOL_ID,
        operatorAddress: TEST_OPERATOR,
        amountUsdc: "not-a-number",
      }),
    ).toThrow(/invalid amountusdc/i)
  })

  it("throws at construction when amountUsdc has more than 6 decimals", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    expect(() =>
      paidPredicateGate({
        toolId: TEST_TOOL_ID,
        operatorAddress: TEST_OPERATOR,
        amountUsdc: "1.1234567",
      }),
    ).toThrow(/more than 6 decimals/i)
  })

  // -------------------------------------------------------------------------
  // CDP facilitator auth headers
  // -------------------------------------------------------------------------

  it("passes createAuthHeaders output to the facilitator /verify request", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    const createAuthHeaders = vi
      .fn()
      .mockResolvedValue({ Authorization: "Bearer cdp-token" })
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
      facilitator: "cdp",
      createAuthHeaders,
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(createAuthHeaders).toHaveBeenCalledOnce()
    const verifyCall = mockFetch.mock.calls[0]
    expect(verifyCall[0]).toContain("/verify")
    expect(
      (verifyCall[1] as { headers: Record<string, string> }).headers
        .Authorization,
    ).toBe("Bearer cdp-token")
  })

  it("returns 502 when createAuthHeaders throws before /verify", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const createAuthHeaders = vi
      .fn()
      .mockRejectedValue(new Error("cdp auth failed"))
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
      facilitator: "cdp",
      createAuthHeaders,
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/facilitator unreachable/i)
    // /verify must not be attempted when we can't authenticate to the facilitator.
    expect(mockFetch).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------------
  // settle() failure handling
  // -------------------------------------------------------------------------

  it("settle() throws when facilitator /settle responds non-2xx", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    expect(await gate.check(request, ctx)).toBeNull()

    mockFetch.mockResolvedValueOnce(new Response("nope", { status: 500 }))
    await expect(gate.settle!(ctx as ToolContext)).rejects.toThrow(
      /settle returned 500/i,
    )
  })

  it("settle() throws when facilitator reports success=false", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockFacilitatorVerifySuccess()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader() },
    })

    expect(await gate.check(request, ctx)).toBeNull()

    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ success: false, errorReason: "settlement_failed" }),
        { status: 200 },
      ),
    )
    await expect(gate.settle!(ctx as ToolContext)).rejects.toThrow(
      /settlement_failed/i,
    )
  })

  it("settle() is a no-op when check() never stashed a payment", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // No prior check() → nothing stashed → settle() returns without any fetch.
    await expect(gate.settle!(ctx as ToolContext)).resolves.toBeUndefined()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------------
  // Delegated agent access (X-Delegate-For)
  // -------------------------------------------------------------------------

  const TEST_HOLDER =
    "0x1111111111111111111111111111111111111111" as `0x${string}`

  // Delegation proof matching the paid gate's audience (canonical request
  // URL) and agent; its (fake) signature recovery is mocked to TEST_CALLER.
  const makeProofHeader = createDelegateProofHeaderBuilder({
    agent: TEST_CALLER,
    holder: TEST_HOLDER,
    audience: "https://example.com/api",
  })

  it("delegation: checks predicate against holder, sets agentAddress, and settles payment", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockReadContract.mockResolvedValueOnce(true)
    mockFacilitatorVerifySuccess()
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": TEST_HOLDER,
        "X-Delegate-Proof": makeProofHeader(),
      },
    })

    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(mockTryHasAccess).toHaveBeenCalledWith(
      TEST_TOOL_ID,
      TEST_HOLDER,
      "0x",
    )
    expect(ctx.callerAddress).toBe(TEST_HOLDER)
    expect(ctx.agentAddress).toBe(TEST_CALLER)
  })

  it("delegation: returns 400 for a malformed X-Delegate-For header", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": "0xnothex",
      },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(400)
    const body = await response?.json()
    expect(body.error).toMatch(/invalid x-delegate-for/i)
    expect(mockTryHasAccess).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("delegation: returns 403 when the holder has not delegated to the agent", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockReadContract.mockResolvedValueOnce(false)
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": TEST_HOLDER,
        "X-Delegate-Proof": makeProofHeader(),
      },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(403)
    const body = await response?.json()
    expect(body.error).toMatch(/delegation not found/i)
    // No payment when delegation is missing.
    expect(mockTryHasAccess).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("delegation: returns 502 when the delegate registry call fails", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    mockReadContract.mockRejectedValueOnce(new Error("rpc down"))
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": TEST_HOLDER,
        "X-Delegate-Proof": makeProofHeader(),
      },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/delegate registry call failed/i)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("delegation: returns 401 when X-Delegate-For has no X-Delegate-Proof", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    // A captured X-Payment replayed with a substituted holder, no proof.
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": TEST_HOLDER,
      },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/requires an agent-signed X-Delegate-Proof/i)
    // Fails before the onchain delegation check, the predicate, and payment.
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("delegation: returns 401 when the proof is signed by another wallet", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    // X-Payment recovery yields the caller; proof recovery yields an
    // unrelated signer, as when an attacker forges the proof with their key.
    mockRecoverTypedDataAddress
      .mockResolvedValueOnce(TEST_CALLER as `0x${string}`)
      .mockResolvedValueOnce(
        "0x9999999999999999999999999999999999999999" as `0x${string}`,
      )
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": TEST_HOLDER,
        "X-Delegate-Proof": makeProofHeader(),
      },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/X-Delegate-Proof signer does not match/i)
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it("delegation: returns 401 when the proof is bound to a different payment", async () => {
    const { paidPredicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = paidPredicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      amountUsdc: "1.00",
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    // Same agent, holder, and endpoint, but signed for another payment.
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": TEST_HOLDER,
        "X-Delegate-Proof": makeProofHeader({
          paymentNonce: `0x${"ff".repeat(32)}`,
        }),
      },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/payment nonce mismatch/i)
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
