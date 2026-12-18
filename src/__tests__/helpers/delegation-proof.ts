import { NONCE as X_PAYMENT_NONCE } from "./x402.js"

/**
 * Shared builder for the base64 X-Delegate-Proof header that delegation specs
 * feed to `predicateGate` and `paidPredicateGate`.
 *
 * The signature is fake: this builder is for specs that mock viem's
 * `recoverTypedDataAddress`. Specs that exercise real signature recovery
 * should sign with `signDelegationProof` instead. With one builder a shape
 * change is a single edit, and the specs cannot quietly drift apart into
 * passing against a payload no client produces.
 *
 * Test-tree only. This is deliberately not in `src/testing/`, which is the
 * published `./testing` subpath.
 */

/** Proof fields a single call overrides, e.g. `{ holder: "0x..." }`. */
export type DelegateProofOverrides = Record<string, unknown>

export interface DelegateProofHeaderDefaults {
  /** The agent (delegation grantee) the proof claims. */
  agent: string
  /** The holder being acted for. */
  holder: string
  /** The endpoint audience the proof is bound to. */
  audience: string
}

/**
 * Builds a header. `overrides` merge into the proof object, so a spec can
 * forge field mismatches (holder, audience, expiry) per call.
 */
export type DelegateProofHeaderBuilder = (
  overrides?: DelegateProofOverrides,
) => string

const NONCE = `0x${"ab".repeat(32)}`
const SIGNATURE = "0xdeadbeef"
/** The payment nonce the gate's X-Payment builder signs, so paired headers agree. */
const PAYMENT_NONCE = X_PAYMENT_NONCE
/** Seconds of validity ahead of now, inside the proof's one hour cap. */
const VALID_FOR_SECONDS = 300
const VALID_AFTER_OFFSET_SECONDS = 60

/** Binds a spec's own addresses and audience, then returns its header builder. */
export function createDelegateProofHeaderBuilder({
  agent,
  holder,
  audience,
}: DelegateProofHeaderDefaults): DelegateProofHeaderBuilder {
  return (overrides = {}) => {
    const nowSec = Math.floor(Date.now() / 1000)
    const proof = {
      agent,
      holder,
      audience,
      paymentNonce: PAYMENT_NONCE,
      validAfter: String(nowSec - VALID_AFTER_OFFSET_SECONDS),
      validBefore: String(nowSec + VALID_FOR_SECONDS),
      nonce: NONCE,
      signature: SIGNATURE,
      ...overrides,
    }
    return Buffer.from(JSON.stringify(proof)).toString("base64")
  }
}
