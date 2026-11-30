import { eip3009AuthenticatedFetch } from "@opensea/tool-sdk"
import { privateKeyToAccount } from "viem/accounts"

// An agent calls a predicate-gated tool for an NFT holder who delegated to it
// at delegate.xyz. The middleware runs the access predicate against the holder
// and sets ctx.callerAddress to the holder and ctx.agentAddress to the agent.
const agentAccount = privateKeyToAccount(
  "0x01".padEnd(66, "0") as `0x${string}`,
)
const holderAddress = "0x2222222222222222222222222222222222222222"

const response = await eip3009AuthenticatedFetch("https://tool.example/api", {
  method: "POST",
  headers: {
    "X-Delegate-For": holderAddress, // holder who delegated
  },
  account: agentAccount,
  body: JSON.stringify({ query: "hello" }),
})
console.log(response.status)
