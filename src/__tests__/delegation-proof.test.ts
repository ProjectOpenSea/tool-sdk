import type { WalletAdapter } from "@opensea/wallet-adapters"
import type { Account } from "viem"
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { normalizePredicateGateAudience } from "../lib/predicate-gate-audience.js"
import type { ToolContext } from "../types.js"

/**
 * Real-signature coverage for the delegation proof: the agent signs with a
 * real key, viem's recoverTypedDataAddress is NOT mocked, and the gates
 * verify the actual signatures. This is what proves the client-side signer
 * and the gate-side verifier agree on the EIP-712 domain and types, and that
 * the reported attack (replaying a captured X-Payment with a substituted
 * holder) is closed.
 */

const TEST_TOOL_ID = 42n
const TEST_OPERATOR =
  "0x5ECA0441311643608a8c9Ab8B250f695Dd32E2a8" as `0x${string}`
const TOOL_URL = "https://example.com/api"
const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
const HOLDER = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as `0x${string}`
const OTHER_HOLDER =
  "0x3333333333333333333333333333333333333333" as `0x${string}`
const BASE_CHAIN_ID = 8453
const PAYMENT_NONCE = `0x${"cd".repeat(32)}` as `0x${string}`
const FROZEN_NOW = new Date("2026-01-01T00:00:00Z")

const agentAccount = privateKeyToAccount(generatePrivateKey())
const attackerAccount = privateKeyToAccount(generatePrivateKey())

const mockTryHasAccess = vi.fn(async () => ({ ok: true, granted: true }))
const mockGetToolConfig = vi.fn(async () => ({
  creator: "0xcreatorcreatorcreatorcreatorcreatorcreator",
  metadataURI: "https://example.com/manifest.json",
  manifestHash: "0x0",
  accessPredicate: "0xpredicatepredicatepredicatepredicatepredi",
}))

vi.mock("../lib/onchain/registry.js", () => ({
  ToolRegistryClient: class {
    tryHasAccess = mockTryHasAccess
    getToolConfig = mockGetToolConfig
  },
}))

const mockReadContract = vi.fn().mockResolvedValue(true)

vi.mock("viem", async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    createPublicClient: () => ({
      readContract: mockReadContract,
    }),
  }
})

beforeEach(() => {
  // Frozen clock: proof validity windows are wall-time derived, so every
  // test in this file signs and verifies against a fixed instant.
  vi.useFakeTimers()
  vi.setSystemTime(FROZEN_NOW)
  mockTryHasAccess.mockReset()
  mockTryHasAccess.mockResolvedValue({ ok: true, granted: true })
  mockReadContract.mockReset()
  mockReadContract.mockResolvedValue(true)
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe("signDelegationProof / verifyDelegationProof", () => {
  it("round-trips a proof signed by the agent", async () => {
    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    const proof = await signDelegationProof({
      signer: agentAccount,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    const header = createDelegateProofHeader(proof)

    const result = await verifyDelegationProof({
      proofHeader: header,
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.proof.agent.toLowerCase()).toBe(
        agentAccount.address.toLowerCase(),
      )
      expect(result.proof.holder.toLowerCase()).toBe(HOLDER.toLowerCase())
      expect(result.proof.audience).toBe(TOOL_URL)
    }
  })

  it("rejects a proof whose holder was rewritten after signing", async () => {
    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    const proof = await signDelegationProof({
      signer: agentAccount,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    proof.holder = OTHER_HOLDER
    const result = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(proof),
      expectedAgent: agentAccount.address,
      expectedHolder: OTHER_HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      // Tampering invalidates the signature: recovery either fails or
      // yields an address that is not the agent's.
      expect(result.error).toMatch(
        /invalid X-Delegate-Proof signature|signer does not match/i,
      )
      expect(result.status).toBe(401)
    }
  })

  it("rejects a proof signed by another wallet claiming the agent's address", async () => {
    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    // Forged proof: the attacker signs, then relabels `agent` as the victim.
    const proof = await signDelegationProof({
      signer: attackerAccount,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    proof.agent = agentAccount.address
    const result = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(proof),
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      // The relabeled proof no longer matches the attacker's signature, so
      // recovery yields an address that is not the claimed agent.
      expect(result.error).toMatch(
        /invalid X-Delegate-Proof signature|signer does not match/i,
      )
      expect(result.status).toBe(401)
    }
  })

  it("rejects a proof signed by another wallet under its own address", async () => {
    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    const proof = await signDelegationProof({
      signer: attackerAccount,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    const result = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(proof),
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toMatch(/agent does not match the X-Payment signer/i)
      expect(result.status).toBe(401)
    }
  })

  it("rejects a proof bound to a different audience", async () => {
    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    const proof = await signDelegationProof({
      signer: agentAccount,
      holder: HOLDER,
      audience: "https://evil.example.com/api",
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    const result = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(proof),
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toMatch(/audience mismatch/i)
      expect(result.status).toBe(401)
    }
  })

  it("rejects a proof bound to a different X-Payment nonce", async () => {
    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    const proof = await signDelegationProof({
      signer: agentAccount,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    const result = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(proof),
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: `0x${"ff".repeat(32)}`,
      chainId: BASE_CHAIN_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toMatch(/payment nonce mismatch/i)
      expect(result.status).toBe(401)
    }
  })

  it("refuses to sign with a malformed payment nonce", async () => {
    const { signDelegationProof } = await import("../lib/delegation-proof.js")

    await expect(
      signDelegationProof({
        signer: agentAccount,
        holder: HOLDER,
        audience: TOOL_URL,
        paymentNonce: "0x1234" as `0x${string}`,
        chainId: BASE_CHAIN_ID,
      }),
    ).rejects.toThrow(/paymentNonce must be the 32-byte hex nonce/i)
  })

  it("rejects an expired proof", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN_NOW)
    try {
      const {
        createDelegateProofHeader,
        signDelegationProof,
        verifyDelegationProof,
      } = await import("../lib/delegation-proof.js")

      const now = BigInt(Math.floor(Date.now() / 1000))
      const proof = await signDelegationProof({
        signer: agentAccount,
        holder: HOLDER,
        audience: TOOL_URL,
        paymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
        validBefore: now - 10n,
      })
      const result = await verifyDelegationProof({
        proofHeader: createDelegateProofHeader(proof),
        expectedAgent: agentAccount.address,
        expectedHolder: HOLDER,
        expectedAudience: TOOL_URL,
        expectedPaymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/X-Delegate-Proof expired/i)
        expect(result.status).toBe(401)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("rejects a proof whose validBefore is too far in the future", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN_NOW)
    try {
      const {
        createDelegateProofHeader,
        signDelegationProof,
        verifyDelegationProof,
      } = await import("../lib/delegation-proof.js")

      const now = BigInt(Math.floor(Date.now() / 1000))
      const proof = await signDelegationProof({
        signer: agentAccount,
        holder: HOLDER,
        audience: TOOL_URL,
        paymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
        validBefore: now + 7200n,
      })
      const result = await verifyDelegationProof({
        proofHeader: createDelegateProofHeader(proof),
        expectedAgent: agentAccount.address,
        expectedHolder: HOLDER,
        expectedAudience: TOOL_URL,
        expectedPaymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/too far in the future/i)
        expect(result.status).toBe(401)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("rejects a proof whose validity window exceeds one hour", async () => {
    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    const now = BigInt(Math.floor(Date.now() / 1000))

    const overlong = await signDelegationProof({
      signer: agentAccount,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
      validAfter: now - 7200n,
      validBefore: now + 600n,
    })
    const rejected = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(overlong),
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.error).toMatch(/validity window exceeds/i)
      expect(rejected.status).toBe(401)
    }

    // The full hour remains usable when the interval is exactly the cap.
    const maximal = await signDelegationProof({
      signer: agentAccount,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
      validAfter: now - 3480n,
      validBefore: now + 120n,
    })
    const accepted = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(maximal),
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    expect(accepted.ok).toBe(true)
  })

  it("rejects headers that are not valid proof JSON", async () => {
    const { verifyDelegationProof } = await import("../lib/delegation-proof.js")

    const result = await verifyDelegationProof({
      proofHeader: Buffer.from("not json").toString("base64"),
      expectedAgent: agentAccount.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toMatch(/bad JSON|missing or invalid fields/i)
      expect(result.status).toBe(401)
    }
  })

  it("rejects a proof header whose JSON is not an object", async () => {
    const { verifyDelegationProof } = await import("../lib/delegation-proof.js")

    for (const decoded of ["null", "5", '"a string"']) {
      const result = await verifyDelegationProof({
        proofHeader: Buffer.from(decoded).toString("base64"),
        expectedAgent: agentAccount.address,
        expectedHolder: HOLDER,
        expectedAudience: TOOL_URL,
        expectedPaymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/not a JSON object/i)
        expect(result.status).toBe(401)
      }
    }
  })

  it("rejects proofs with missing or malformed fields", async () => {
    const { createDelegateProofHeader, verifyDelegationProof } = await import(
      "../lib/delegation-proof.js"
    )

    for (const overrides of [
      { nonce: "0x1234" },
      { paymentNonce: "0x1234" },
      { signature: "deadbeef" },
      { validBefore: "soon" },
      { agent: "0xnothex" },
    ]) {
      const proof = {
        agent: agentAccount.address,
        holder: HOLDER,
        audience: TOOL_URL,
        paymentNonce: PAYMENT_NONCE,
        validAfter: String(Math.floor(Date.now() / 1000) - 60),
        validBefore: String(Math.floor(Date.now() / 1000) + 300),
        nonce: `0x${"ab".repeat(32)}`,
        signature: "0xdeadbeef",
        ...overrides,
      }
      const result = await verifyDelegationProof({
        proofHeader: createDelegateProofHeader(
          proof as Parameters<typeof createDelegateProofHeader>[0],
        ),
        expectedAgent: agentAccount.address,
        expectedHolder: HOLDER,
        expectedAudience: TOOL_URL,
        expectedPaymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/missing or invalid fields/i)
        expect(result.status).toBe(401)
      }
    }
  })

  it("signs through a WalletAdapter and the proof verifies", async () => {
    const adapterSigner = privateKeyToAccount(generatePrivateKey())
    const adapter: WalletAdapter = {
      name: "mock",
      chainType: "evm" as const,
      capabilities: {
        signMessage: true,
        signTypedData: true,
        managedGas: false,
        managedNonce: false,
      },
      getAddress: async () => adapterSigner.address,
      sendTransaction: async () => ({ hash: "0x" }),
      // Route through a real local account so recovery actually verifies.
      signTypedData: async request =>
        adapterSigner.signTypedData(
          request as Parameters<typeof adapterSigner.signTypedData>[0],
        ),
    }

    const {
      createDelegateProofHeader,
      signDelegationProof,
      verifyDelegationProof,
    } = await import("../lib/delegation-proof.js")

    const proof = await signDelegationProof({
      signer: adapter,
      holder: HOLDER,
      audience: TOOL_URL,
      paymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    expect(proof.agent.toLowerCase()).toBe(adapterSigner.address.toLowerCase())

    const result = await verifyDelegationProof({
      proofHeader: createDelegateProofHeader(proof),
      expectedAgent: adapterSigner.address,
      expectedHolder: HOLDER,
      expectedAudience: TOOL_URL,
      expectedPaymentNonce: PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    expect(result.ok).toBe(true)
  })

  it("refuses to sign for a malformed holder or empty audience", async () => {
    const { signDelegationProof } = await import("../lib/delegation-proof.js")

    await expect(
      signDelegationProof({
        signer: agentAccount,
        holder: "0xnothex" as `0x${string}`,
        audience: TOOL_URL,
        paymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      }),
    ).rejects.toThrow(/holder must be a 0x address/i)

    await expect(
      signDelegationProof({
        signer: agentAccount,
        holder: HOLDER,
        audience: "",
        paymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      }),
    ).rejects.toThrow(/audience is required/i)
  })

  it("rejects a proof that is not yet valid", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(FROZEN_NOW)
    try {
      const {
        createDelegateProofHeader,
        signDelegationProof,
        verifyDelegationProof,
      } = await import("../lib/delegation-proof.js")

      const now = BigInt(Math.floor(Date.now() / 1000))
      const proof = await signDelegationProof({
        signer: agentAccount,
        holder: HOLDER,
        audience: TOOL_URL,
        paymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
        validAfter: now + 600n,
        validBefore: now + 700n,
      })
      const result = await verifyDelegationProof({
        proofHeader: createDelegateProofHeader(proof),
        expectedAgent: agentAccount.address,
        expectedHolder: HOLDER,
        expectedAudience: TOOL_URL,
        expectedPaymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      })

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error).toMatch(/not yet valid/i)
        expect(result.status).toBe(401)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it("refuses to sign with an account that cannot sign typed data", async () => {
    const { signDelegationProof } = await import("../lib/delegation-proof.js")

    await expect(
      signDelegationProof({
        signer: { address: agentAccount.address } as unknown as Account,
        holder: HOLDER,
        audience: TOOL_URL,
        paymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      }),
    ).rejects.toThrow(/account.signTypedData is required/i)
  })

  it("refuses to sign through an adapter without typed-data support", async () => {
    const { signDelegationProof } = await import("../lib/delegation-proof.js")

    const adapter: WalletAdapter = {
      name: "no-typed-data",
      chainType: "evm" as const,
      capabilities: {
        signMessage: true,
        signTypedData: false,
        managedGas: false,
        managedNonce: false,
      },
      getAddress: async () => agentAccount.address,
      sendTransaction: async () => ({ hash: "0x" }),
    }

    await expect(
      signDelegationProof({
        signer: adapter,
        holder: HOLDER,
        audience: TOOL_URL,
        paymentNonce: PAYMENT_NONCE,
        chainId: BASE_CHAIN_ID,
      }),
    ).rejects.toThrow(/does not support signTypedData/i)
  })
})

describe("predicateGate with real delegation proof signatures", () => {
  // Audience the gate binds when unconfigured: the request URL.
  const audience = normalizePredicateGateAudience(TOOL_URL)

  async function makeSignedXPayment() {
    const { derivePredicateGateRecipient } = await import(
      "../lib/predicate-gate-audience.js"
    )
    const { signX402Payment } = await import("../lib/client/x402-payment.js")
    return signX402Payment({
      signer: agentAccount,
      paymentRequirements: {
        scheme: "exact",
        network: "base",
        maxAmountRequired: "0",
        payTo: derivePredicateGateRecipient({
          audience: TOOL_URL,
          toolId: TEST_TOOL_ID,
          operatorAddress: TEST_OPERATOR,
        }),
        asset: USDC_BASE,
      },
    })
  }

  async function makeProofHeader(
    signer: typeof agentAccount,
    holder: `0x${string}`,
    proofAudience: string = audience,
    xPayment?: string,
  ) {
    const { createDelegateProofHeader, signDelegationProof } = await import(
      "../lib/delegation-proof.js"
    )
    const { xPaymentAuthorizationNonce } = await import(
      "../lib/client/x402-payment.js"
    )
    const proof = await signDelegationProof({
      signer,
      holder,
      audience: proofAudience,
      paymentNonce: xPayment
        ? xPaymentAuthorizationNonce(xPayment)
        : PAYMENT_NONCE,
      chainId: BASE_CHAIN_ID,
    })
    return createDelegateProofHeader(proof)
  }

  it("accepts a delegated request whose proof the X-Payment signer signed", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const xPayment = await makeSignedXPayment()
    const response = await gate.check(
      new Request(TOOL_URL, {
        method: "POST",
        headers: {
          "X-Payment": xPayment,
          "X-Delegate-For": HOLDER,
          "X-Delegate-Proof": await makeProofHeader(
            agentAccount,
            HOLDER,
            undefined,
            xPayment,
          ),
        },
      }),
      ctx,
    )

    expect(response).toBeNull()
    expect(ctx.callerAddress?.toLowerCase()).toBe(HOLDER.toLowerCase())
    expect(ctx.agentAddress?.toLowerCase()).toBe(
      agentAccount.address.toLowerCase(),
    )
    expect(mockTryHasAccess).toHaveBeenCalledWith(TEST_TOOL_ID, HOLDER, "0x")
    expect(mockReadContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "checkDelegateForAll" }),
    )
  })

  it("rejects a captured X-Payment replayed with a substituted holder", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // The attacker holds the victim agent's valid X-Payment header and names
    // any holder delegated-for-all to that agent (readContract says true),
    // but cannot produce the agent's proof for that holder.
    const response = await gate.check(
      new Request(TOOL_URL, {
        method: "POST",
        headers: {
          "X-Payment": await makeSignedXPayment(),
          "X-Delegate-For": OTHER_HOLDER,
        },
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/requires an agent-signed X-Delegate-Proof/i)
    // The onchain delegation and the predicate never run.
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
    expect(ctx.callerAddress).toBeUndefined()
  })

  it("rejects a captured X-Payment with a proof signed by another wallet", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    const xPayment = await makeSignedXPayment()
    const response = await gate.check(
      new Request(TOOL_URL, {
        method: "POST",
        headers: {
          "X-Payment": xPayment,
          "X-Delegate-For": OTHER_HOLDER,
          "X-Delegate-Proof": await makeProofHeader(
            attackerAccount,
            OTHER_HOLDER,
            undefined,
            xPayment,
          ),
        },
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/agent does not match the X-Payment signer/i)
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })

  it("rejects a proof that is bound to a different endpoint", async () => {
    const { predicateGate } = await import(
      "../lib/middleware/predicate-gate.js"
    )
    const gate = predicateGate({
      toolId: TEST_TOOL_ID,
      operatorAddress: TEST_OPERATOR,
    })
    const ctx: Partial<ToolContext> = { gates: {} }

    // Proof the agent legitimately signed for another server, replayed here.
    const xPayment = await makeSignedXPayment()
    const response = await gate.check(
      new Request(TOOL_URL, {
        method: "POST",
        headers: {
          "X-Payment": xPayment,
          "X-Delegate-For": HOLDER,
          "X-Delegate-Proof": await makeProofHeader(
            agentAccount,
            HOLDER,
            "https://other-tool.example.com/api",
            xPayment,
          ),
        },
      }),
      ctx,
    )

    expect(response?.status).toBe(401)
    const body = await response?.json()
    expect(body.error).toMatch(/audience mismatch/i)
    expect(mockReadContract).not.toHaveBeenCalled()
    expect(mockTryHasAccess).not.toHaveBeenCalled()
  })
})
