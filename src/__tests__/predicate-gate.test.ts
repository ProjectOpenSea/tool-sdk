import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { derivePredicateGateRecipient } from "../lib/predicate-gate-audience.js"
import type { ToolContext } from "../types.js"
import { createDelegateProofHeaderBuilder } from "./helpers/delegation-proof.js"
import { createXPaymentHeaderBuilder } from "./helpers/x402.js"

const TEST_PREDICATE =
  "0xpredicatepredicatepredicatepredicatepredi" as `0x${string}`
const TEST_CALLER = "0xabcdefabcdef1234567890abcdefabcdef123456" as const
const TEST_TOOL_ID = 42n
const TEST_OPERATOR =
  "0x5ECA0441311643608a8c9Ab8B250f695Dd32E2a8" as `0x${string}`
const TEST_AUDIENCE = "https://example.com/api"
const TEST_GATE_RECIPIENT =
  "0x1a1D056f89d42c3B0fA2F69D3FBd5cF1b2ed0e15" as `0x${string}`

const mockTryHasAccess = vi.fn(async () => ({ ok: true, granted: true }))
const mockGetToolConfig = vi.fn(async () => ({
  creator: "0xcreatorcreatorcreatorcreatorcreatorcreator",
  metadataURI: "https://example.com/manifest.json",
  manifestHash: "0x0",
  accessPredicate: TEST_PREDICATE,
}))

const mockConstructorArgs = vi.fn()

vi.mock("../lib/onchain/registry.js", () => ({
  ToolRegistryClient: class {
    tryHasAccess = mockTryHasAccess
    getToolConfig = mockGetToolConfig
    constructor(config: Record<string, unknown>) {
      mockConstructorArgs(config)
    }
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

beforeEach(() => {
  mockTryHasAccess.mockReset()
  mockTryHasAccess.mockResolvedValue({ ok: true, granted: true })
  mockGetToolConfig.mockReset()
  mockGetToolConfig.mockResolvedValue({
    creator: "0xcreatorcreatorcreatorcreatorcreatorcreator",
    metadataURI: "https://example.com/manifest.json",
    manifestHash: "0x0",
    accessPredicate: TEST_PREDICATE,
  })
  mockConstructorArgs.mockReset()
  mockRecoverTypedDataAddress.mockReset()
  mockRecoverTypedDataAddress.mockResolvedValue(TEST_CALLER as `0x${string}`)
  mockReadContract.mockReset()
  mockReadContract.mockResolvedValue(true)
})

afterEach(() => {
  vi.clearAllMocks()
})

// The identity gate requires a zero-value authorization, so that is the
// default here. Individual tests pass a second argument for the network.
const makeXPaymentHeader = createXPaymentHeaderBuilder({
  from: TEST_CALLER,
  to: TEST_GATE_RECIPIENT,
})

function makeAuthorizedRequest(
  headerOverrides: Record<string, unknown> = {},
): Request {
  return new Request("https://example.com/api", {
    method: "POST",
    headers: { "X-Payment": makeXPaymentHeader(headerOverrides) },
  })
}

describe("predicateGate", () => {
  it("returns 402 challenge when X-Payment header is missing", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const request = new Request("https://example.com/api", {
      method: "POST",
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(request, ctx)

    expect(response).not.toBeNull()
    expect(response?.status).toBe(402)
    const body = await response?.json()
    expect(body.x402Version).toBe(1)
    expect(body.accepts).toHaveLength(1)
    expect(body.accepts[0].payTo).toBe(TEST_GATE_RECIPIENT)
    expect(body.accepts[0].maxAmountRequired).toBe("0")
    expect(body.accepts[0].scheme).toBe("exact")
    expect(body.accepts[0].network).toBe("base")
    expect(body.accepts[0].extra.predicateGate).toEqual({
      toolId: TEST_TOOL_ID.toString(),
      operatorAddress: TEST_OPERATOR,
    })
  })

  it("binds the identity authorization recipient to the tool ID", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const firstGate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const secondGate = predicateGate({
      toolId: TEST_TOOL_ID + 1n,
      operatorAddress: TEST_OPERATOR,
    })
    const request = new Request("https://example.com/api", { method: "POST" })

    const firstResponse = await firstGate.check(request, { gates: {} })
    const secondResponse = await secondGate.check(request, { gates: {} })
    const firstBody = await firstResponse?.json()
    const secondBody = await secondResponse?.json()

    expect(firstBody.accepts[0].payTo).not.toBe(secondBody.accepts[0].payTo)
  })

  it("uses the configured public audience behind a URL-rewriting proxy", async () => {
    const publicAudience = "https://public.example/tools/secure"
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      audience: publicAudience,
    })

    const response = await gate.check(
      new Request("http://internal-service:3000/api", { method: "POST" }),
      { gates: {} },
    )
    const body = await response?.json()

    expect(body.accepts[0].payTo).toBe(
      "0xB82ed0c05C116396864d7Eee45814C868592f8Cc",
    )
  })

  it("rejects an identity authorization issued for a different tool", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const targetGate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const otherGate = predicateGate({
      toolId: TEST_TOOL_ID + 1n,
      operatorAddress: TEST_OPERATOR,
    })
    const challenge = await otherGate.check(
      new Request("https://example.com/api", { method: "POST" }),
      { gates: {} },
    )
    const challengeBody = await challenge?.json()
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader({
          to: challengeBody.accepts[0].payTo,
        }),
      },
    })

    const response = await targetGate.check(request, { gates: {} })

    expect(response?.status).toBe(401)
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("rejects an identity authorization issued for a different endpoint", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const request = new Request(TEST_AUDIENCE, {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader({
          to: derivePredicateGateRecipient({
            audience: "https://phishing.example/api",
            toolId: TEST_TOOL_ID,
            operatorAddress: TEST_OPERATOR,
          }),
        }),
      },
    })

    const response = await gate.check(request, { gates: {} })

    expect(response?.status).toBe(401)
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("returns 402 with base-sepolia network when chain is baseSepolia", async () => {
    const { baseSepolia } = await import("viem/chains")
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      chain: baseSepolia,
    })
    const request = new Request("https://example.com/api", { method: "POST" })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(402)
    const body = await response?.json()
    expect(body.accepts[0].network).toBe("base-sepolia")
    expect(body.accepts[0].asset).toBe(
      "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
    )
    expect(body.accepts[0].extra.name).toBe("USDC")
    expect(body.accepts[0].extra.version).toBe("2")
  })

  it("X-Payment: verifies a Base Sepolia authorization against the USDC domain name", async () => {
    const { baseSepolia } = await import("viem/chains")
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      chain: baseSepolia,
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader({}, "base-sepolia") },
    })

    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(mockRecoverTypedDataAddress.mock.calls[0]![0].domain).toEqual({
      name: "USDC",
      version: "2",
      chainId: 84532,
      verifyingContract: "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
    })
  })

  it("passes and sets ctx.callerAddress when tryHasAccess returns (true, true)", async () => {
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: true })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(makeAuthorizedRequest(), ctx)

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
    expect(ctx.gates?.predicate).toEqual({ granted: true })
    expect(ctx.callerAuthorization).toMatchObject({
      from: TEST_CALLER,
      value: "0",
      signature: "0xabcd",
      chainId: 8453,
    })
    expect(mockTryHasAccess).toHaveBeenCalledWith(
      TEST_TOOL_ID,
      TEST_CALLER,
      "0x",
    )
  })

  it("rejects a replayed identity authorization when replayGuard is configured", async () => {
    const claimed = new Set<string>()
    const reserve = vi.fn(async (key: string) => {
      if (claimed.has(key)) return false
      claimed.add(key)
      return true
    })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      replayGuard: { reserve },
    })

    const firstContext: Partial<ToolContext> = { gates: {} }
    const secondContext: Partial<ToolContext> = { gates: {} }
    const firstResponse = await gate.check(
      makeAuthorizedRequest(),
      firstContext,
    )
    const secondResponse = await gate.check(
      makeAuthorizedRequest(),
      secondContext,
    )

    expect(firstResponse).toBeNull()
    expect(firstContext.callerAddress).toBe(TEST_CALLER)
    expect(secondResponse?.status).toBe(402)
    expect(await secondResponse?.json()).toMatchObject({
      error: expect.stringMatching(/already used/i),
    })
    expect(secondContext.callerAddress).toBeUndefined()
    expect(reserve).toHaveBeenCalledTimes(2)
    expect(reserve).toHaveBeenCalledWith(
      "x402:base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913:0xabcdefabcdef1234567890abcdefabcdef123456:0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    )
  })

  it("fails closed when replayGuard cannot derive an authorization key", async () => {
    const reserve = vi.fn(async () => true)
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      replayGuard: { reserve },
    })

    const response = await gate.check(
      makeAuthorizedRequest({ nonce: "0x01" }),
      { gates: {} },
    )

    expect(response?.status).toBe(401)
    expect(await response?.json()).toMatchObject({
      error: expect.stringMatching(/cannot be replay-protected/i),
    })
    expect(reserve).not.toHaveBeenCalled()
  })

  it("fails closed when replayGuard storage throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      replayGuard: {
        reserve: async () => {
          throw new Error("store unavailable")
        },
      },
    })

    const response = await gate.check(makeAuthorizedRequest(), { gates: {} })

    expect(response?.status).toBe(402)
    expect(await response?.json()).toMatchObject({
      error: expect.stringMatching(/already used/i),
    })
    expect(log).toHaveBeenCalledWith(
      "[tool-sdk] replayGuard.reserve failed:",
      expect.any(Error),
    )
    log.mockRestore()
  })

  it("accepts a CAIP-2 network (eip155:8453) in the X-Payment payload", async () => {
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: true })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader({}, "eip155:8453") },
    })
    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
    expect(ctx.callerAuthorization).toMatchObject({ chainId: 8453 })
  })

  it("accepts a numeric network (8453) in the X-Payment payload", async () => {
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: true })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader({}, "8453") },
    })
    const response = await gate.check(request, ctx)

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
    expect(ctx.callerAuthorization).toMatchObject({ chainId: 8453 })
  })

  it("returns 401 for a genuinely unsupported network in the X-Payment payload", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader({}, "eip155:1") },
    })
    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/unsupported network/i)
  })

  it("returns 403 with predicate address when tryHasAccess returns (true, false)", async () => {
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: false })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(makeAuthorizedRequest(), ctx)

    expect(response?.status).toBe(403)
    const body = await response?.json()
    expect(body.error).toMatch(/access predicate denied/i)
    expect(body.predicate).toBe(TEST_PREDICATE)
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("returns 502 when tryHasAccess returns (false, *) (predicate misbehaved)", async () => {
    mockTryHasAccess.mockResolvedValueOnce({ ok: false, granted: false })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(makeAuthorizedRequest(), ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/predicate misbehaved/i)
  })

  it("forwards the configured `data` argument to tryHasAccess", async () => {
    const customData = "0xdeadbeef" as const
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: true })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      data: customData,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    await gate.check(makeAuthorizedRequest(), ctx)

    expect(mockTryHasAccess).toHaveBeenCalledWith(
      TEST_TOOL_ID,
      TEST_CALLER,
      customData,
    )
  })

  it("returns 502 when registry.tryHasAccess throws (RPC failure)", async () => {
    mockTryHasAccess.mockRejectedValueOnce(new Error("RPC timeout"))
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(makeAuthorizedRequest(), ctx)

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/registry/i)
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("refreshes the cached predicate address after the TTL elapses", async () => {
    const OLD = "0x0000000000000000000000000000000000000001" as const
    const NEW = "0x0000000000000000000000000000000000000002" as const

    mockGetToolConfig.mockReset()
    mockGetToolConfig
      .mockResolvedValueOnce({
        creator: "0xcreatorcreatorcreatorcreatorcreatorcreator",
        metadataURI: "https://example.com/manifest.json",
        manifestHash: "0x0",
        accessPredicate: OLD,
      })
      .mockResolvedValueOnce({
        creator: "0xcreatorcreatorcreatorcreatorcreatorcreator",
        metadataURI: "https://example.com/manifest.json",
        manifestHash: "0x0",
        accessPredicate: NEW,
      })

    vi.useFakeTimers()
    try {
      const { predicateGate } = await import(
        "../lib/middleware/predicate-gate.js"
      )
      const gate = predicateGate({
        toolId: TEST_TOOL_ID,
        operatorAddress: TEST_OPERATOR,
      })

      // First denial: cache populates with OLD.
      mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: false })
      let response = await gate.check(makeAuthorizedRequest(), { gates: {} })
      expect(response?.status).toBe(403)
      let body = await response?.json()
      expect(body.predicate).toBe(OLD)
      expect(mockGetToolConfig).toHaveBeenCalledTimes(1)

      // Within TTL: cache hits, no refresh.
      vi.advanceTimersByTime(4 * 60 * 1000)
      mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: false })
      response = await gate.check(makeAuthorizedRequest(), { gates: {} })
      body = await response?.json()
      expect(body.predicate).toBe(OLD)
      expect(mockGetToolConfig).toHaveBeenCalledTimes(1)

      // After TTL: cache refreshes to NEW.
      vi.advanceTimersByTime(2 * 60 * 1000)
      mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: false })
      response = await gate.check(makeAuthorizedRequest(), { gates: {} })
      body = await response?.json()
      expect(body.predicate).toBe(NEW)
      expect(mockGetToolConfig).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("passes registryAddress to ToolRegistryClient when provided", async () => {
    const customRegistry =
      "0x1234567890abcdef1234567890abcdef12345678" as `0x${string}`
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      registryAddress: customRegistry,
    })

    expect(mockConstructorArgs).toHaveBeenCalledWith(
      expect.objectContaining({ registryAddress: customRegistry }),
    )
  })

  it("does not pass a concrete registryAddress when omitted", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    predicateGate({ toolId: TEST_TOOL_ID, operatorAddress: TEST_OPERATOR })

    expect(mockConstructorArgs).toHaveBeenCalledWith(
      expect.not.objectContaining({
        registryAddress: expect.any(String),
      }),
    )
  })

  // -------------------------------------------------------------------------
  // X-Payment validation
  // -------------------------------------------------------------------------

  it("X-Payment: rejects an authorization that omits validBefore", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const header = Buffer.from(
      JSON.stringify({
        x402Version: 1,
        scheme: "exact",
        network: "base",
        payload: {
          signature: "0xabcd",
          authorization: {
            from: TEST_CALLER,
            to: TEST_OPERATOR,
            value: "0",
            validAfter: "0",
            // validBefore intentionally omitted
            nonce:
              "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          },
        },
      }),
    ).toString("base64")
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": header },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/missing required authorization fields/i)
  })

  it("X-Payment: returns 400 for unsupported x402Version", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }
    const badVersionPayload = Buffer.from(
      JSON.stringify({
        x402Version: 2,
        scheme: "exact",
        network: "base",
        payload: {
          signature: "0xabcd",
          authorization: {
            from: TEST_CALLER,
            to: TEST_OPERATOR,
            value: "0",
            validAfter: "0",
            validBefore: String(Math.floor(Date.now() / 1000) + 300),
            nonce:
              "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          },
        },
      }),
    ).toString("base64")
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": badVersionPayload },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(400)
    const body = await response?.json()
    expect(body.error).toMatch(/unsupported x402 version/i)
  })

  it("X-Payment: returns 401 when to-mismatch with operatorAddress", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress:
        "0x1111111111111111111111111111111111111111" as `0x${string}`,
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
  })

  it("X-Payment: returns 401 when authorization is expired", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeAuthorizedRequest({
        validBefore: String(Math.floor(Date.now() / 1000) - 60),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/expired/i)
  })

  it("X-Payment: returns 401 when authorization is not yet valid", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeAuthorizedRequest({
        validAfter: String(Math.floor(Date.now() / 1000) + 3600),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/not yet valid/i)
  })

  it("X-Payment: returns 401 when signature recovery fails", async () => {
    mockRecoverTypedDataAddress.mockRejectedValueOnce(
      new Error("bad signature"),
    )
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(makeAuthorizedRequest(), ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/invalid.*signature/i)
  })

  it("X-Payment: returns 401 when recovered address does not match 'from'", async () => {
    mockRecoverTypedDataAddress.mockResolvedValueOnce(
      "0x9999999999999999999999999999999999999999" as `0x${string}`,
    )
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(makeAuthorizedRequest(), ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/signer does not match/i)
  })

  // -------------------------------------------------------------------------
  // Security hardening (audit findings)
  // -------------------------------------------------------------------------

  it("X-Payment: rejects a non-zero-value authorization on the free identity gate", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeAuthorizedRequest({ value: "1000000" }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/zero-value/i)
    expect(ctx.callerAddress).toBeUndefined()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("X-Payment: rejects a negative-value authorization before signature recovery", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeAuthorizedRequest({ value: "-1" }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/zero-value/i)
    expect(ctx.callerAddress).toBeUndefined()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("X-Payment: rejects a validBefore more than 1 hour in the future", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeAuthorizedRequest({
        validBefore: String(Math.floor(Date.now() / 1000) + 7200),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/too far in the future/i)
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("X-Payment: accepts a validBefore exactly at the 1 hour boundary", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // Exactly now + 3600s must pass (the cap rejects only when strictly greater).
    const response = await gate.check(
      makeAuthorizedRequest({
        validBefore: String(Math.floor(Date.now() / 1000) + 3600),
      }),
      ctx,
    )

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
  })

  it("X-Payment: rejects an authorization signed for a different chain", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    // Gate defaults to Base mainnet (8453); authorization declares base-sepolia.
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": makeXPaymentHeader({}, "base-sepolia") },
    })
    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/network mismatch/i)
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("verifies a Base-signed identity against a non-Base registry chain", async () => {
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: true })
    const { mainnet } = await import("viem/chains")
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    // Registry on Ethereum mainnet, identity proof on Base USDC. The identity
    // chain must not be pinned to the registry chain, or every caller fails
    // closed and operators fall back to the leaky Base default.
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      chain: mainnet,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeAuthorizedRequest({
        to: derivePredicateGateRecipient({
          audience: TEST_AUDIENCE,
          toolId: TEST_TOOL_ID,
          operatorAddress: TEST_OPERATOR,
        }),
      }),
      ctx,
    )

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(TEST_CALLER)
    // Reads follow the configured chain (undefined rpcUrl → viem chain default),
    // not a hardcoded Base RPC.
    expect(mockConstructorArgs).toHaveBeenCalledWith(
      expect.objectContaining({ chain: mainnet, rpcUrl: undefined }),
    )
  })

  it("advertises network=base in the 402 challenge for a non-Base registry chain", async () => {
    const { mainnet } = await import("viem/chains")
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      chain: mainnet,
    })
    const request = new Request("https://example.com/api", { method: "POST" })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(402)
    const body = await response?.json()
    expect(body.accepts[0].network).toBe("base")
  })

  it("X-Payment: fails closed with 500 when operatorAddress is unset", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      // Simulate a misconfiguration that reaches verification at runtime.
      operatorAddress: undefined as unknown as `0x${string}`,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeAuthorizedRequest({ to: TEST_OPERATOR }),
      ctx,
    )

    expect(response?.status).toBe(500)
    const body = await response?.json()
    expect(body.error).toMatch(/operator address is not configured/i)
    expect(ctx.callerAddress).toBeUndefined()
  })

  // -------------------------------------------------------------------------
  // Malformed X-Payment payloads
  // -------------------------------------------------------------------------

  it("X-Payment: returns 401 when the header does not decode to valid JSON", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // Base64 of a non-JSON string: decodes cleanly but JSON.parse throws.
    const header = Buffer.from("not-json-at-all").toString("base64")
    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: { "X-Payment": header },
    })

    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/bad json/i)
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------------
  // Delegated agent access (X-Delegate-For)
  // -------------------------------------------------------------------------

  const TEST_HOLDER =
    "0x1111111111111111111111111111111111111111" as `0x${string}`

  // Delegation proof bound to this gate's audience and agent; its (fake)
  // signature recovery is mocked to TEST_CALLER.
  const makeProofHeader = createDelegateProofHeaderBuilder({
    agent: TEST_CALLER,
    holder: TEST_HOLDER,
    audience: TEST_AUDIENCE,
  })

  it("delegation: checks the predicate against the holder and sets agentAddress", async () => {
    mockReadContract.mockResolvedValueOnce(true)
    mockTryHasAccess.mockResolvedValueOnce({ ok: true, granted: true })
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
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
    // Predicate runs against the holder; the recovered signer is the agent.
    expect(mockTryHasAccess).toHaveBeenCalledWith(
      TEST_TOOL_ID,
      TEST_HOLDER,
      "0x",
    )
    expect(ctx.callerAddress).toBe(TEST_HOLDER)
    expect(ctx.agentAddress).toBe(TEST_CALLER)
    expect(ctx.gates?.predicate).toEqual({ granted: true })
  })

  it("delegation: returns 400 for a malformed X-Delegate-For header", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const request = new Request("https://example.com/api", {
      method: "POST",
      headers: {
        "X-Payment": makeXPaymentHeader(),
        "X-Delegate-For": "not-an-address",
      },
    })
    const response = await gate.check(request, ctx)

    expect(response?.status).toBe(400)
    const body = await response?.json()
    expect(body.error).toMatch(/invalid x-delegate-for/i)
    // Neither the delegate registry nor the predicate should be consulted.
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("delegation: returns 403 when the holder has not delegated to the agent", async () => {
    mockReadContract.mockResolvedValueOnce(false)
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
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
    // A missing delegation must not fall through to the predicate.
    expect(mockTryHasAccess).not.toHaveBeenCalled()
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("delegation: returns 502 when the delegate registry call fails", async () => {
    mockReadContract.mockRejectedValueOnce(new Error("rpc down"))
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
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
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })
})
