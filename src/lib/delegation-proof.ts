import type { WalletAdapter } from "@opensea/wallet-adapters"
import { requireEvmAdapter } from "@opensea/wallet-adapters"
import type { Account } from "viem"
import { recoverTypedDataAddress, toHex } from "viem"

/**
 * EIP-712 typed data a delegated agent signs to prove it intends to act for a
 * specific holder at a specific tool endpoint.
 *
 * The `X-Payment` authorization proves control of the agent wallet, but its
 * EIP-3009 struct cannot name the holder being acted for. Without this proof
 * the unsigned `X-Delegate-For` header lets anyone who captures an
 * still-valid `X-Payment` choose the holder themselves.
 */
export const DELEGATION_PROOF_TYPES = {
  DelegationProof: [
    { name: "agent", type: "address" },
    { name: "holder", type: "address" },
    { name: "audience", type: "string" },
    { name: "paymentNonce", type: "bytes32" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const

const DELEGATION_PROOF_DOMAIN_NAME = "opensea-delegation-proof"
const DELEGATION_PROOF_DOMAIN_VERSION = "1"

/**
 * EIP-712 domain of the delegation proof. `chainId` is the x402 payment
 * network the accompanying `X-Payment` is signed for (Base / Base-Sepolia);
 * the proof itself is purely offchain.
 */
export function delegationProofDomain(chainId: number) {
  return {
    name: DELEGATION_PROOF_DOMAIN_NAME,
    version: DELEGATION_PROOF_DOMAIN_VERSION,
    chainId,
  }
}

/**
 * Maximum future window (seconds) allowed for a delegation proof's
 * `validBefore`, mirroring the X-Payment cap: a captured proof must not act
 * as a long-lived bearer token. `signDelegationProof` defaults to 5 minutes.
 */
export const DELEGATION_PROOF_MAX_VALID_BEFORE_SECONDS = 3600

const DELEGATION_PROOF_TTL_SECONDS = 5 * 60
const DELEGATION_PROOF_VALID_AFTER_OFFSET_SECONDS = 60

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/
const BYTES32 = /^0x[0-9a-fA-F]{64}$/
const UNSIGNED_INTEGER = /^\d+$/

/** A signed delegation proof, as carried in the `X-Delegate-Proof` header. */
export interface DelegationProof {
  /** The agent (delegation grantee). Must be the X-Payment signer. */
  agent: `0x${string}`
  /** The holder whose entitlement the agent invokes. */
  holder: `0x${string}`
  /** The endpoint audience the proof authorizes (normalized URL). */
  audience: string
  /** The EIP-3009 nonce of the X-Payment this proof accompanies. */
  paymentNonce: `0x${string}`
  validAfter: string
  validBefore: string
  nonce: `0x${string}`
  signature: `0x${string}`
}

export interface SignDelegationProofParams {
  /**
   * The agent wallet. Must be the same wallet that signs the request's
   * `X-Payment`, or the gate rejects the proof.
   */
  signer: WalletAdapter | Account
  /**
   * Holder the agent acts for. The holder must have delegated to the agent
   * onchain (delegate.xyz), which the gate still verifies separately.
   */
  holder: `0x${string}`
  /**
   * Endpoint audience the proof authorizes. Use the same URL the gate binds
   * the `X-Payment` recipient to (the final request URL, or the resource the
   * 402 challenge advertised).
   */
  audience: string
  /**
   * The EIP-3009 nonce of the X-Payment this proof accompanies. Binds the
   * proof to that exact payment, so a captured proof cannot be paired with
   * a different payment, and a gate's replay guard (keyed on the same
   * nonce) covers the whole delegated triple.
   */
  paymentNonce: `0x${string}`
  /** x402 payment network chainId (Base / Base-Sepolia). */
  chainId: number
  /** Defaults to now - 60s. */
  validAfter?: bigint
  /** Defaults to now + 300s. */
  validBefore?: bigint
}

/**
 * Sign a delegation proof with the agent's key. Encode the result with
 * {@link createDelegateProofHeader} and send it alongside `X-Delegate-For`
 * and the `X-Payment` signed by the same wallet.
 */
export async function signDelegationProof(
  params: SignDelegationProofParams,
): Promise<DelegationProof> {
  const { signer, holder, audience, paymentNonce, chainId } = params
  if (!EVM_ADDRESS.test(holder)) {
    throw new Error("signDelegationProof: holder must be a 0x address")
  }
  if (typeof audience !== "string" || audience === "") {
    throw new Error("signDelegationProof: audience is required")
  }
  if (!BYTES32.test(paymentNonce)) {
    throw new Error(
      "signDelegationProof: paymentNonce must be the 32-byte hex nonce of the accompanying X-Payment",
    )
  }

  const isAdapter = "capabilities" in signer
  const agent = isAdapter
    ? ((await (signer as WalletAdapter).getAddress()) as `0x${string}`)
    : (signer as Account).address

  const nonceBytes = new Uint8Array(32)
  crypto.getRandomValues(nonceBytes)
  const nonce = toHex(nonceBytes)

  const nowSec = BigInt(Math.floor(Date.now() / 1000))
  const validAfter =
    params.validAfter ??
    nowSec - BigInt(DELEGATION_PROOF_VALID_AFTER_OFFSET_SECONDS)
  const validBefore =
    params.validBefore ?? nowSec + BigInt(DELEGATION_PROOF_TTL_SECONDS)

  const typedDataMessage = {
    agent,
    holder,
    audience,
    paymentNonce,
    validAfter,
    validBefore,
    nonce,
  }

  let signature: `0x${string}`
  if (isAdapter) {
    // The proof is EVM typed data, so a Solana adapter cannot sign it.
    const adapter = requireEvmAdapter(
      signer as WalletAdapter,
      "delegation proof",
    )
    if (!adapter.capabilities.signTypedData || !adapter.signTypedData) {
      throw new Error(
        `Wallet provider "${adapter.name}" does not support signTypedData — required for delegation proofs`,
      )
    }
    signature = (await adapter.signTypedData({
      domain: delegationProofDomain(chainId),
      types: DELEGATION_PROOF_TYPES as unknown as Record<
        string,
        { name: string; type: string }[]
      >,
      primaryType: "DelegationProof",
      message: typedDataMessage,
    })) as `0x${string}`
  } else {
    const account = signer as Account
    if (!account.signTypedData) {
      throw new Error(
        "account.signTypedData is required — use a Local Account (e.g. privateKeyToAccount)",
      )
    }
    signature = await account.signTypedData({
      domain: delegationProofDomain(chainId),
      types: DELEGATION_PROOF_TYPES,
      primaryType: "DelegationProof",
      message: typedDataMessage,
    })
  }

  return {
    agent,
    holder,
    audience,
    paymentNonce,
    validAfter: String(validAfter),
    validBefore: String(validBefore),
    nonce,
    signature,
  }
}

/**
 * Encode a delegation proof as an `X-Delegate-Proof` header value
 * (base64 JSON, matching the `X-Payment` encoding).
 */
export function createDelegateProofHeader(proof: DelegationProof): string {
  return Buffer.from(JSON.stringify(proof), "utf-8").toString("base64")
}

export interface VerifyDelegationProofParams {
  /** Raw `X-Delegate-Proof` header value (base64 JSON). */
  proofHeader: string
  /** The agent address recovered from the request's `X-Payment` signature. */
  expectedAgent: `0x${string}`
  /** The holder named by the request's `X-Delegate-For` header. */
  expectedHolder: `0x${string}`
  /** The endpoint audience this gate binds (normalized URL). */
  expectedAudience: string
  /** The EIP-3009 nonce of the request's X-Payment authorization. */
  expectedPaymentNonce: `0x${string}`
  /** x402 payment network chainId the gate verifies `X-Payment` against. */
  chainId: number
}

export type DelegationProofVerification =
  | { ok: true; proof: DelegationProof }
  | { ok: false; error: string; status: number }

/**
 * Verify an `X-Delegate-Proof` header against the request it accompanies.
 *
 * Binds the proof to the X-Payment signer (`expectedAgent`), the holder the
 * request claims (`expectedHolder`), and this gate's audience, then recovers
 * the EIP-712 signature and requires it to be the agent's. Any failure is a
 * `401`: an unproven delegation claim must never be authorized.
 */
export async function verifyDelegationProof(
  params: VerifyDelegationProofParams,
): Promise<DelegationProofVerification> {
  const {
    proofHeader,
    expectedAgent,
    expectedHolder,
    expectedAudience,
    expectedPaymentNonce,
    chainId,
  } = params

  let decoded: string
  try {
    decoded = Buffer.from(proofHeader, "base64").toString("utf-8")
  } catch {
    return {
      ok: false,
      error: "Predicate gate: invalid X-Delegate-Proof header (bad base64)",
      status: 401,
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(decoded)
  } catch {
    return {
      ok: false,
      error: "Predicate gate: invalid X-Delegate-Proof header (bad JSON)",
      status: 401,
    }
  }

  // JSON `null` and primitives parse successfully but are not proofs; they
  // must fail closed here rather than throw on field access.
  if (typeof parsed !== "object" || parsed === null) {
    return {
      ok: false,
      error:
        "Predicate gate: invalid X-Delegate-Proof header (not a JSON object)",
      status: 401,
    }
  }
  const proof = parsed as Record<string, unknown>

  if (
    !EVM_ADDRESS.test(String(proof.agent ?? "")) ||
    !EVM_ADDRESS.test(String(proof.holder ?? "")) ||
    typeof proof.audience !== "string" ||
    !BYTES32.test(String(proof.paymentNonce ?? "")) ||
    !UNSIGNED_INTEGER.test(String(proof.validAfter ?? "")) ||
    !UNSIGNED_INTEGER.test(String(proof.validBefore ?? "")) ||
    !BYTES32.test(String(proof.nonce ?? "")) ||
    typeof proof.signature !== "string" ||
    !proof.signature.startsWith("0x")
  ) {
    return {
      ok: false,
      error: "Predicate gate: X-Delegate-Proof missing or invalid fields",
      status: 401,
    }
  }

  const agent = proof.agent as `0x${string}`
  const holder = proof.holder as `0x${string}`
  const audience = proof.audience as string
  const paymentNonce = proof.paymentNonce as `0x${string}`
  const nonce = proof.nonce as `0x${string}`
  const signature = proof.signature as `0x${string}`

  if (agent.toLowerCase() !== expectedAgent.toLowerCase()) {
    return {
      ok: false,
      error:
        "Predicate gate: X-Delegate-Proof agent does not match the X-Payment signer",
      status: 401,
    }
  }

  if (holder.toLowerCase() !== expectedHolder.toLowerCase()) {
    return {
      ok: false,
      error:
        "Predicate gate: X-Delegate-Proof holder does not match X-Delegate-For",
      status: 401,
    }
  }

  if (audience !== expectedAudience) {
    return {
      ok: false,
      error: `Predicate gate: X-Delegate-Proof audience mismatch (expected ${expectedAudience})`,
      status: 401,
    }
  }

  if (paymentNonce.toLowerCase() !== expectedPaymentNonce.toLowerCase()) {
    return {
      ok: false,
      error:
        "Predicate gate: X-Delegate-Proof is bound to a different X-Payment (payment nonce mismatch)",
      status: 401,
    }
  }

  const validAfter = BigInt(proof.validAfter as string)
  const validBefore = BigInt(proof.validBefore as string)
  const nowSec = BigInt(Math.floor(Date.now() / 1000))
  if (nowSec < validAfter) {
    return {
      ok: false,
      error: "Predicate gate: X-Delegate-Proof not yet valid",
      status: 401,
    }
  }
  if (nowSec >= validBefore) {
    return {
      ok: false,
      error: "Predicate gate: X-Delegate-Proof expired",
      status: 401,
    }
  }
  if (
    validBefore >
    nowSec + BigInt(DELEGATION_PROOF_MAX_VALID_BEFORE_SECONDS)
  ) {
    return {
      ok: false,
      error: `Predicate gate: X-Delegate-Proof validBefore is too far in the future (max ${DELEGATION_PROOF_MAX_VALID_BEFORE_SECONDS}s)`,
      status: 401,
    }
  }

  if (
    validBefore - validAfter >
    BigInt(DELEGATION_PROOF_MAX_VALID_BEFORE_SECONDS)
  ) {
    return {
      ok: false,
      error: `Predicate gate: X-Delegate-Proof validity window exceeds ${DELEGATION_PROOF_MAX_VALID_BEFORE_SECONDS}s`,
      status: 401,
    }
  }

  let recovered: `0x${string}`
  try {
    recovered = await recoverTypedDataAddress({
      domain: delegationProofDomain(chainId),
      types: DELEGATION_PROOF_TYPES,
      primaryType: "DelegationProof",
      message: {
        agent,
        holder,
        audience,
        paymentNonce,
        validAfter,
        validBefore,
        nonce,
      },
      signature,
    })
  } catch {
    return {
      ok: false,
      error: "Predicate gate: invalid X-Delegate-Proof signature",
      status: 401,
    }
  }

  if (recovered.toLowerCase() !== expectedAgent.toLowerCase()) {
    return {
      ok: false,
      error:
        "Predicate gate: X-Delegate-Proof signer does not match the X-Payment signer",
      status: 401,
    }
  }

  return {
    ok: true,
    proof: {
      agent,
      holder,
      audience,
      paymentNonce,
      validAfter: proof.validAfter as string,
      validBefore: proof.validBefore as string,
      nonce,
      signature,
    },
  }
}
