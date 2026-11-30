import { checkToolAccess } from "@opensea/tool-sdk"

// The same staticcall as predicateGate, without authentication, so a client
// can gate UI before invoking. ok === false means the predicate misbehaved and
// the answer is unknown: treat it as a transient failure, not a denial.
const { ok, granted } = await checkToolAccess({
  toolId: 42n,
  account: "0x3333333333333333333333333333333333333333",
  rpcUrl: "https://mainnet.base.org", // optional
})

if (ok && granted) {
  // enable the "Use Tool" affordance
}
