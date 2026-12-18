import type { Account } from "viem"
import {
  createDelegateProofHeader,
  signDelegationProof,
} from "../delegation-proof.js"
import {
  derivePredicateGateRecipient,
  normalizePredicateGateAudience,
} from "../predicate-gate-audience.js"
import type {
  SignZeroValueAuthorizationParams,
  ZeroValueAuthorization,
} from "../usage/eip3009-auth.js"
import { fetchSameOrigin } from "./same-origin-fetch.js"
import { resolveNetwork } from "./x402-challenge.js"
import {
  type PaymentRequirements,
  signX402Payment,
  validatePaymentRequirements,
  xPaymentAuthorizationNonce,
} from "./x402-payment.js"

export type { SignZeroValueAuthorizationParams, ZeroValueAuthorization }

export interface Eip3009AuthenticatedFetchOptions extends RequestInit {
  account: Account
  /** Restrict which `payTo` addresses the client will sign for. */
  allowedRecipients?: string[]
  /**
   * Holder address to act for via an onchain delegate.xyz delegation. When
   * set, the signed retry carries `X-Delegate-For` plus an agent-signed
   * `X-Delegate-Proof` binding that holder to this endpoint, which the
   * predicate gates require. The holder must have delegated to `account`
   * at https://delegate.xyz.
   */
  delegateFor?: `0x${string}`
}

/**
 * Encode a `ZeroValueAuthorization` as an `Authorization: EIP-3009 <token>`
 * header value. The payload is base64url-encoded JSON without padding.
 * Predicate gates in this SDK read only `X-Payment`, not this header; use
 * `eip3009AuthenticatedFetch` to call a predicate-gated tool.
 */
export function createEip3009AuthHeader(
  authorization: ZeroValueAuthorization,
): string {
  const json = JSON.stringify(authorization)
  const encoded = btoa(json)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "")
  return `EIP-3009 ${encoded}`
}

/**
 * Fetch wrapper for predicate-gated tools. Sends the request; on 402,
 * signs an `X-Payment` header (zero-value EIP-3009 `TransferWithAuthorization`)
 * using the advertised `payTo` and retries once. Before signing a zero-value
 * challenge, it verifies that `payTo` binds the final endpoint URL to the
 * advertised tool ID and operator. Same-origin redirects are followed; a
 * cross-origin redirect is refused before any byte — the caller's body and
 * headers on the initial request, the zero-value `X-Payment` header on the
 * retry — is sent to another origin.
 *
 * This is an identity-only flow: the signed authorization always has
 * `value: 0`, so no USDC can move. If the challenge requests a non-zero
 * amount, nothing is signed and the 402 response is returned as-is. Use
 * `paidFetch` or `paidAuthenticatedFetch` for endpoints that require real
 * payment.
 *
 * The challenge's `asset` must be the canonical USDC contract for a
 * supported network. Signing over an arbitrary verifying contract is
 * refused (throws), since a non-USDC contract could assign different
 * semantics to a zero-value `TransferWithAuthorization`.
 */
export async function eip3009AuthenticatedFetch(
  url: string,
  options: Eip3009AuthenticatedFetchOptions,
): Promise<Response> {
  const { account, allowedRecipients, delegateFor, ...fetchOptions } = options

  if (delegateFor !== undefined && !EVM_ADDRESS.test(delegateFor)) {
    throw new Error(
      "eip3009: delegateFor must be a 0x-prefixed address (the holder who delegated to this account)",
    )
  }

  // Same-origin redirects only (see fetchSameOrigin): a cross-origin
  // 307/308 would forward this call's body and headers to another origin.
  const current = await fetchSameOrigin(url, fetchOptions)
  const baseHeaders = current.init.headers
  const res = current.response

  if (res.status === 402) {
    const requirements = await extractPaymentRequirements(res)
    if (requirements) {
      if (allowedRecipients) {
        const allowed = new Set(allowedRecipients.map(a => a.toLowerCase()))
        if (!allowed.has(requirements.payTo.toLowerCase())) {
          throw new Error(
            `eip3009: payTo address ${requirements.payTo} is not in allowedRecipients`,
          )
        }
      }
      let isZeroAmount = false
      try {
        isZeroAmount = BigInt(requirements.maxAmountRequired ?? "0") === 0n
      } catch {
        // unparseable amount: treat as non-zero and refuse to sign
      }
      if (!isZeroAmount) {
        // The endpoint is asking for a real payment. This flow only proves
        // identity, so return the 402 untouched rather than signing an
        // authorization that could move USDC.
        return res
      }
      const binding = parsePredicateGateBinding(requirements.extra)
      if (!binding) {
        throw new Error(
          "eip3009: predicate gate challenge is missing a valid audience binding",
        )
      }
      const challengeAudience = resolveChallengeAudience(url, current.url)
      const expectedRecipient = derivePredicateGateRecipient({
        audience: challengeAudience,
        toolId: binding.toolId,
        operatorAddress: binding.operatorAddress,
      })
      if (
        requirements.payTo.toLowerCase() !== expectedRecipient.toLowerCase()
      ) {
        throw new Error(
          `eip3009: payTo address ${requirements.payTo} is not bound to ${challengeAudience}`,
        )
      }
      const resolvedNetwork = resolveNetwork(requirements.network)
      if (!resolvedNetwork) {
        throw new Error(
          `x402: network ${requirements.network} is not supported — refusing to sign`,
        )
      }
      // Rejects burn/zero recipients and any `asset` that is not the
      // canonical USDC contract for the network, so the signature can only
      // ever be a zero-value USDC authorization.
      validatePaymentRequirements(
        { ...requirements, maxAmountRequired: "0" },
        { maxAmount: "0" },
      )
      const xPayment = await signX402Payment({
        signer: account,
        paymentRequirements: { ...requirements, maxAmountRequired: "0" },
      })
      const retryHeaders: Record<string, string> = {
        ...baseHeaders,
        "X-Payment": xPayment,
      }
      if (delegateFor) {
        // The gate only honors X-Delegate-For when the same wallet that
        // signed X-Payment also signed a proof binding this holder to this
        // endpoint, so a captured payment header cannot be replayed with a
        // substituted holder. The proof also names this payment's nonce, so
        // it cannot be paired with a different payment.
        const proof = await signDelegationProof({
          signer: account,
          holder: delegateFor,
          audience: normalizePredicateGateAudience(challengeAudience),
          paymentNonce: xPaymentAuthorizationNonce(xPayment),
          chainId: resolvedNetwork.chainId,
        })
        retryHeaders["X-Delegate-For"] = delegateFor
        retryHeaders["X-Delegate-Proof"] = createDelegateProofHeader(proof)
      }
      // Replay against the final URL the challenge came from so the signed
      // header cannot be bounced to another origin by a redirect.
      const retry = await fetchSameOrigin(current.url, {
        ...current.init,
        headers: retryHeaders,
      })
      return retry.response
    }
  }

  return res
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/

function parsePredicateGateBinding(extra: PaymentRequirements["extra"]): {
  toolId: bigint
  operatorAddress: `0x${string}`
} | null {
  const raw = extra?.predicateGate
  if (!raw || typeof raw !== "object") return null
  const binding = raw as Record<string, unknown>
  if (
    typeof binding.toolId !== "string" ||
    typeof binding.operatorAddress !== "string" ||
    !EVM_ADDRESS.test(binding.operatorAddress)
  ) {
    return null
  }
  try {
    const toolId = BigInt(binding.toolId)
    if (toolId < 0n) return null
    return {
      toolId,
      operatorAddress: binding.operatorAddress as `0x${string}`,
    }
  } catch {
    return null
  }
}

/**
 * Defense in depth on top of `fetchSameOrigin`, which already refuses
 * cross-origin redirects: re-verify that the URL the challenge came from
 * never left the caller's chosen origin before anything is signed, and use
 * that URL as the signing audience.
 */
function resolveChallengeAudience(
  requestedUrl: string,
  finalUrl: string,
): string {
  const base =
    typeof globalThis.location === "object"
      ? globalThis.location.href
      : undefined
  const requested = new URL(requestedUrl, base)
  const response = new URL(finalUrl)
  if (response.origin !== requested.origin) {
    throw new Error(
      `eip3009: refusing to sign after cross-origin redirect from ${requested.origin} to ${response.origin}`,
    )
  }
  return response.href
}

/**
 * Read PaymentRequirements from a 402 response body, if present.
 * Returns `null` when the body is unparseable or has no valid accepts.
 */
async function extractPaymentRequirements(
  res: Response,
): Promise<PaymentRequirements | null> {
  try {
    const body = (await res.clone().json()) as {
      accepts?: PaymentRequirements[]
    }
    const reqs = body.accepts?.[0]
    if (
      reqs?.payTo &&
      reqs.payTo !== "0x0000000000000000000000000000000000000000" &&
      reqs.scheme === "exact"
    ) {
      return reqs
    }
  } catch {
    // non-JSON body: nothing to extract
  }
  return null
}
