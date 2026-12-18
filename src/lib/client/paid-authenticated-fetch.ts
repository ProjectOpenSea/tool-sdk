import type { WalletAdapter } from "@opensea/wallet-adapters"
import { x402HTTPClient } from "@x402/core/client"
import type { Account } from "viem"
import {
  createDelegateProofHeader,
  signDelegationProof,
} from "../delegation-proof.js"
import { normalizePredicateGateAudience } from "../predicate-gate-audience.js"
import type { CallerUsageReporterConfig } from "../usage/caller-reporter.js"
import { reportCallerX402Usage } from "../usage/caller-reporter.js"
import { fetchSameOrigin } from "./same-origin-fetch.js"
import { parseX402Challenge, resolveNetwork } from "./x402-challenge.js"
import {
  assertIdempotencyKeyPinned,
  createX402Client,
  extractSettlementTxHash,
  idempotentSigningOptions,
  rejectServerErrorAfterPayment,
  validatePaymentRequirements,
  xPaymentAuthorizationNonce,
} from "./x402-payment.js"
import { toX402PaymentRequired } from "./x402-scheme.js"

export interface PaidAuthenticatedFetchOptions extends RequestInit {
  account: Account
  signer?: WalletAdapter | Account
  maxAmount?: string
  allowedRecipients?: string[]
  allowedAssets?: string[]
  /**
   * When set, sends a fire-and-forget caller-side usage report after a
   * successful x402 payment. The tool is identified by endpoint URL.
   */
  reportCallerUsage?: CallerUsageReporterConfig | boolean
  /**
   * Makes retries of one logical purchase safe, as in `paidFetch`: the
   * nonzero payment is signed with a nonce derived from this key, so it can
   * settle at most once. Requires `allowedAssets` to be exactly one USDC
   * contract, and the challenge to be on that USDC's network. The
   * predicate gate's zero-value authorization keeps a random nonce.
   */
  idempotencyKey?: string
  /**
   * Holder address to act for via an onchain delegate.xyz delegation. When
   * set, each signed retry carries `X-Delegate-For` plus an agent-signed
   * `X-Delegate-Proof` binding that holder to the challenged resource, which
   * paid predicate gates require. The holder must have delegated to the
   * payment signer at https://delegate.xyz.
   */
  delegateFor?: `0x${string}`
}

/**
 * Combined predicate-gate + x402-paid fetch. Handles multiple 402
 * challenges (predicate gate's zero-value challenge, then x402's real
 * payment challenge) via a retry loop.
 *
 * Redirect policy: only same-origin redirects are followed, and each signed
 * retry goes to the final URL. A cross-origin redirect throws before the
 * request body or any payment signature is sent to the other origin, so a
 * `redirect` option in `init` is ignored. Endpoints that moved to another
 * origin must be called at their new URL.
 *
 * `body` must be a string, `ArrayBuffer`, or other re-readable type.
 * `ReadableStream` bodies are not supported (the body is consumed twice).
 */
export async function paidAuthenticatedFetch(
  url: string,
  options: PaidAuthenticatedFetchOptions,
): Promise<Response> {
  const {
    account,
    signer,
    maxAmount,
    allowedRecipients,
    allowedAssets,
    reportCallerUsage,
    idempotencyKey,
    delegateFor,
    ...fetchOptions
  } = options

  if (!account.signMessage) {
    throw new Error(
      "account.signMessage is required — use privateKeyToAccount, createExternalSignerAccount, or createBankrAccount",
    )
  }

  if (delegateFor !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(delegateFor)) {
    throw new Error(
      "paidAuthenticatedFetch: delegateFor must be a 0x-prefixed address (the holder who delegated to the signer)",
    )
  }

  if (fetchOptions.body instanceof ReadableStream) {
    throw new Error(
      "paidAuthenticatedFetch does not support ReadableStream bodies — pass a string or ArrayBuffer instead",
    )
  }
  assertIdempotencyKeyPinned(idempotencyKey, allowedAssets)

  const paymentSigner = signer ?? account
  const MAX_402_RETRIES = 2
  // Same-origin redirects only (see fetchSameOrigin). `current` tracks the
  // final URL and replayable init so each signed retry goes where its
  // challenge came from instead of re-traversing the redirect chain.
  let current = await fetchSameOrigin(url, fetchOptions)
  // The caller's own headers, normalized: each retry merges its payment
  // header over these, never over a previous retry's payment header.
  const baseHeaders = current.init.headers
  let res = current.response

  // maxAmount is a per-invocation spending cap. The two-challenge loop only
  // exists for the legacy predicate-gate flow (zero-value challenge, then the
  // real paid challenge), so at most one nonzero authorization may be signed
  // per invocation, and cumulative authorized value may never exceed maxAmount.
  let cumulativeAuthorized = 0n
  let nonzeroAuthorizationSigned = false

  for (let i = 0; i < MAX_402_RETRIES && res.status === 402; i++) {
    // Handles both x402 wire formats: v1 (challenge in body) and v2 (challenge
    // in the PAYMENT-REQUIRED header, signed payload in PAYMENT-SIGNATURE).
    const parsed = await parseX402Challenge(res)
    if (!parsed.ok) {
      throw new Error(`${parsed.reason} (attempt ${i + 1}/${MAX_402_RETRIES})`)
    }
    const { requirements, x402Version, raw, resource } = parsed

    validatePaymentRequirements(requirements, {
      maxAmount,
      allowedRecipients,
      allowedAssets,
    })

    const requestedAmount = BigInt(requirements.maxAmountRequired)

    if (nonzeroAuthorizationSigned) {
      throw new Error(
        "x402: refusing to sign another challenge after a payment authorization was already signed in this call",
      )
    }

    if (
      maxAmount !== undefined &&
      cumulativeAuthorized + requestedAmount > BigInt(maxAmount)
    ) {
      throw new Error(
        `x402: cumulative authorized amount ${cumulativeAuthorized + requestedAmount} would exceed maxAmount ${maxAmount}`,
      )
    }

    // A delegation proof binds the URL the caller chose and needs the
    // network's chainId, so an unsupported network or a challenge advertising
    // a different resource is refused before any payment signature exists.
    // Delegation itself needs the v1 X-Payment flow the predicate gates read.
    if (delegateFor) {
      const proofAudience = normalizePredicateGateAudience(current.url)
      const advertised = delegationProofAudience(resource, raw, current.url)
      if (normalizePredicateGateAudience(advertised) !== proofAudience) {
        throw new Error(
          `paidAuthenticatedFetch: refusing to sign a delegation proof — the challenge advertises ${advertised}, not the URL being called (${current.url})`,
        )
      }
      if (x402Version >= 2) {
        throw new Error(
          "paidAuthenticatedFetch: delegation proofs require an X-Payment (x402 v1) flow",
        )
      }
      if (!resolveNetwork(requirements.network)) {
        throw new Error(
          `x402: network ${requirements.network} is not supported — refusing to sign`,
        )
      }
    }

    const client = createX402Client(
      paymentSigner,
      requirements.network,
      x402Version,
      idempotentSigningOptions(idempotencyKey, requirements),
    )
    const httpClient = new x402HTTPClient(client)

    const paymentRequired = toX402PaymentRequired({
      requirements,
      x402Version,
      raw,
      resource,
    })
    const paymentPayload = await client.createPaymentPayload(paymentRequired)
    cumulativeAuthorized += requestedAmount
    if (requestedAmount > 0n) {
      nonzeroAuthorizationSigned = true
    }
    const paymentHeaders =
      httpClient.encodePaymentSignatureHeader(paymentPayload)

    const delegationHeaders: Record<string, string> = {}
    if (delegateFor) {
      // The gate only honors X-Delegate-For when the wallet that signed the
      // payment also signed a proof binding this holder to the URL being
      // called, so a captured payment header cannot be replayed with a
      // substituted holder. The proof also names this payment's nonce, so it
      // cannot be paired with a different payment.
      const resolvedNetwork = resolveNetwork(requirements.network)
      if (!resolvedNetwork) {
        throw new Error(
          `x402: network ${requirements.network} is not supported — refusing to sign`,
        )
      }
      const xPaymentHeader = Object.entries(paymentHeaders).find(
        ([name]) => name.toLowerCase() === "x-payment",
      )?.[1]
      if (!xPaymentHeader) {
        throw new Error(
          "paidAuthenticatedFetch: delegation proofs require an X-Payment (x402 v1) flow",
        )
      }
      const proof = await signDelegationProof({
        signer: paymentSigner,
        holder: delegateFor,
        audience: normalizePredicateGateAudience(current.url),
        paymentNonce: xPaymentAuthorizationNonce(xPaymentHeader),
        chainId: resolvedNetwork.chainId,
      })
      delegationHeaders["X-Delegate-For"] = delegateFor
      delegationHeaders["X-Delegate-Proof"] = createDelegateProofHeader(proof)
    }

    // Replay against the final URL the challenge came from so the signed
    // request cannot be bounced to another origin by a redirect.
    const next = await fetchSameOrigin(current.url, {
      ...current.init,
      headers: {
        ...baseHeaders,
        ...paymentHeaders,
        ...delegationHeaders,
      },
    })
    current = next
    res = next.response

    rejectServerErrorAfterPayment(res)

    if (reportCallerUsage && res.ok) {
      const settlement = extractSettlementTxHash(res)
      const resolved = resolveNetwork(requirements.network)
      if (settlement && resolved) {
        const config =
          typeof reportCallerUsage === "object" ? reportCallerUsage : {}
        reportCallerX402Usage(
          {
            toolEndpoint: url,
            callerAddress: account.address,
            txHash: settlement,
            chainId: resolved.chainId,
          },
          config,
        ).catch(() => {})
      }
    }
  }

  return res
}

/**
 * The audience a paid predicate gate's challenge advertises for the request
 * being answered: a v2 challenge's `resource` descriptor (or its URL), a v1
 * requirements' `resource` (paid predicate gates advertise their bound
 * resource there), or the URL that was called. Compared against the called
 * URL before signing, so a challenge cannot steer a proof to another
 * endpoint.
 */
function delegationProofAudience(
  resource: unknown,
  raw: Record<string, unknown>,
  fallbackUrl: string,
): string {
  if (typeof resource === "string") return resource
  if (
    typeof resource === "object" &&
    resource !== null &&
    typeof (resource as { url?: unknown }).url === "string"
  ) {
    return (resource as { url: string }).url
  }
  if (typeof raw.resource === "string") return raw.resource
  return fallbackUrl
}
