import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { derivePredicateGateRecipient } from "../lib/predicate-gate-audience.js"
import type { ToolContext } from "../types.js"
import { createDelegateProofHeaderBuilder } from "./helpers/delegation-proof.js"
import { createXPaymentHeaderBuilder } from "./helpers/x402.js"

const TEST_TOOL_ID = 42n
const AGENT_ADDRESS =
  "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as `0x${string}`
const HOLDER_ADDRESS =
  "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as `0x${string}`
const TEST_PREDICATE =
  "0xpredicatepredicatepredicatepredicatepredi" as `0x${string}`
const TEST_OPERATOR =
  "0x5ECA0441311643608a8c9Ab8B250f695Dd32E2a8" as `0x${string}`
const TEST_GATE_RECIPIENT = derivePredicateGateRecipient({
  audience: "https://example.com/api",
  toolId: TEST_TOOL_ID,
  operatorAddress: TEST_OPERATOR,
})

const mockTryHasAccess = vi.fn(async () => ({ ok: true, granted: true }))
const mockGetToolConfig = vi.fn(async () => ({
  creator: "0xcreatorcreatorcreatorcreatorcreatorcreator",
  metadataURI: "https://example.com/manifest.json",
  manifestHash: "0x0",
  accessPredicate: TEST_PREDICATE,
}))

const mockReadContract = vi.fn()

// Controls what address signature recovery yields: the X-Payment recovery
// runs first, the X-Delegate-Proof recovery second. Defaults recover the
// agent for both.
const mockRecoverTypedDataAddress = vi.fn()

vi.mock("../lib/onchain/registry.js", () => ({
  ToolRegistryClient: class {
    tryHasAccess = mockTryHasAccess
    getToolConfig = mockGetToolConfig
  },
}))

vi.mock("viem", async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: mockReadContract,
    }),
    recoverTypedDataAddress: (...args: unknown[]) =>
      mockRecoverTypedDataAddress(...args),
  }
})

beforeEach(() => {
  mockTryHasAccess.mockReset()
  mockTryHasAccess.mockResolvedValue({ ok: true, granted: true })
  mockReadContract.mockReset()
  mockReadContract.mockResolvedValue(true)
  mockRecoverTypedDataAddress.mockReset()
  mockRecoverTypedDataAddress.mockResolvedValue(AGENT_ADDRESS)
})

afterEach(() => {
  vi.clearAllMocks()
})

// The agent signs the payment authorization here; the holder it acts for is
// named by the X-Delegate-For header instead.
const makeXPaymentHeader = createXPaymentHeaderBuilder({
  from: AGENT_ADDRESS,
  to: TEST_GATE_RECIPIENT,
})

// The delegation proof binds the holder to this endpoint; recovery of its
// (fake) signature is mocked to AGENT_ADDRESS by default.
const makeProofHeader = createDelegateProofHeaderBuilder({
  agent: AGENT_ADDRESS,
  holder: HOLDER_ADDRESS,
  audience: "https://example.com/api",
})

function makeRequest(
  headers?: Record<string, string>,
  withProof = true,
): Request {
  const delegateFor = headers?.["X-Delegate-For"]
  return new Request("https://example.com/api", {
    method: "POST",
    headers: {
      "X-Payment": makeXPaymentHeader(),
      ...(delegateFor && withProof
        ? { "X-Delegate-Proof": makeProofHeader() }
        : {}),
      ...headers,
    },
  })
}

describe("predicateGate with delegate.xyz delegation", () => {
  it("passes and sets callerAddress to holder + agentAddress to agent", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({ "X-Delegate-For": HOLDER_ADDRESS }),
      ctx,
    )

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(HOLDER_ADDRESS)
    expect(ctx.agentAddress).toBe(AGENT_ADDRESS)
    expect(ctx.gates?.predicate).toEqual({ granted: true })
    expect(mockTryHasAccess).toHaveBeenCalledWith(
      TEST_TOOL_ID,
      HOLDER_ADDRESS,
      "0x",
    )
    expect(mockReadContract).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "checkDelegateForAll",
        args: [
          AGENT_ADDRESS,
          HOLDER_ADDRESS,
          "0x0000000000000000000000000000000000000000000000000000000000000000",
        ],
      }),
    )
  })

  it("returns 403 when delegate.xyz delegation not found", async () => {
    mockReadContract.mockResolvedValue(false)

    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({ "X-Delegate-For": HOLDER_ADDRESS }),
      ctx,
    )

    expect(response?.status).toBe(403)
    const body = await response?.json()
    expect(body.error).toMatch(/delegation not found/i)
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("returns 400 for invalid X-Delegate-For address", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({ "X-Delegate-For": "not-an-address" }),
      ctx,
    )

    expect(response?.status).toBe(400)
    const body = await response?.json()
    expect(body.error).toMatch(/invalid X-Delegate-For/i)
  })

  it("returns 502 when delegate registry call fails", async () => {
    mockReadContract.mockRejectedValue(new Error("RPC timeout"))

    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({ "X-Delegate-For": HOLDER_ADDRESS }),
      ctx,
    )

    expect(response?.status).toBe(502)
    const body = await response?.json()
    expect(body.error).toMatch(/delegate registry call failed/i)
  })

  it("returns 403 when holder does not pass predicate", async () => {
    mockTryHasAccess.mockResolvedValue({ ok: true, granted: false })

    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({ "X-Delegate-For": HOLDER_ADDRESS }),
      ctx,
    )

    expect(response?.status).toBe(403)
    const body = await response?.json()
    expect(body.error).toMatch(/access predicate denied/i)
    expect(mockTryHasAccess).toHaveBeenCalledWith(
      TEST_TOOL_ID,
      HOLDER_ADDRESS,
      "0x",
    )
  })

  it("does not set agentAddress when X-Delegate-For is absent", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })

    mockTryHasAccess.mockResolvedValue({ ok: true, granted: true })

    const ctx: Partial<ToolContext> = { gates: {} }
    const response = await gate.check(makeRequest(), ctx)

    expect(response).toBeNull()
    expect(ctx.callerAddress).toBe(AGENT_ADDRESS)
    expect(ctx.agentAddress).toBeUndefined()
    expect(mockReadContract).not.toHaveBeenCalled()
  })

  it("uses custom delegateRegistryAddress when provided", async () => {
    const customAddress = "0xaB5801a7D398351b8bE11C439e05C5B3259aeC9B" as const

    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
      delegateRegistryAddress: customAddress,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    await gate.check(makeRequest({ "X-Delegate-For": HOLDER_ADDRESS }), ctx)

    expect(mockReadContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: customAddress,
      }),
    )
  })

  // ---------------------------------------------------------------------
  // Delegation proof enforcement: a captured X-Payment header alone must
  // not be enough to act as a holder the agent never chose.
  // ---------------------------------------------------------------------

  it("returns 401 when X-Delegate-For has no X-Delegate-Proof", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // A captured X-Payment replayed with a substituted holder, no proof.
    const response = await gate.check(
      makeRequest({ "X-Delegate-For": HOLDER_ADDRESS }, false),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/requires an agent-signed X-Delegate-Proof/i)
    // Fails before the onchain delegation check and the predicate.
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("returns 401 when the delegation proof is signed by another wallet", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // X-Payment recovery yields the agent; proof recovery yields an
    // unrelated signer, as when an attacker forges the proof with their key.
    mockRecoverTypedDataAddress
      .mockResolvedValueOnce(AGENT_ADDRESS)
      .mockResolvedValueOnce(
        "0x9999999999999999999999999999999999999999" as `0x${string}`,
      )

    const response = await gate.check(
      makeRequest({ "X-Delegate-For": HOLDER_ADDRESS }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/X-Delegate-Proof signer does not match/i)
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("returns 401 when the proof names a different holder than X-Delegate-For", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({
        "X-Delegate-For": HOLDER_ADDRESS,
        "X-Delegate-Proof": makeProofHeader({
          holder: "0x3333333333333333333333333333333333333333",
        }),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/holder does not match X-Delegate-For/i)
    expect(mockReadContract).not.toHaveBeenCalled()
  })

  it("returns 401 when the proof is bound to a different audience", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({
        "X-Delegate-For": HOLDER_ADDRESS,
        "X-Delegate-Proof": makeProofHeader({
          audience: "https://evil.example.com/api",
        }),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/audience mismatch/i)
    expect(mockReadContract).not.toHaveBeenCalled()
  })

  it("returns 401 when the proof is expired", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({
        "X-Delegate-For": HOLDER_ADDRESS,
        "X-Delegate-Proof": makeProofHeader({
          validBefore: String(Math.floor(Date.now() / 1000) - 10),
        }),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/X-Delegate-Proof expired/i)
    expect(mockReadContract).not.toHaveBeenCalled()
  })

  it("returns 401 when the proof validBefore is too far in the future", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const response = await gate.check(
      makeRequest({
        "X-Delegate-For": HOLDER_ADDRESS,
        "X-Delegate-Proof": makeProofHeader({
          validBefore: String(Math.floor(Date.now() / 1000) + 7200),
        }),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/too far in the future/i)
    expect(mockReadContract).not.toHaveBeenCalled()
  })

  it("returns 401 when the proof is bound to a different payment", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // Same agent, holder, and endpoint, but signed for another payment.
    const response = await gate.check(
      makeRequest({
        "X-Delegate-For": HOLDER_ADDRESS,
        "X-Delegate-Proof": makeProofHeader({
          paymentNonce: `0x${"ff".repeat(32)}`,
        }),
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/payment nonce mismatch/i)
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })
})
