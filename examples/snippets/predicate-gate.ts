import {
  createToolHandler,
  paidPredicateGate,
  predicateGate,
} from "@opensea/tool-sdk"
import { mainnet } from "viem/chains"
import { manifest } from "./manifest.js"
import { inputSchema, outputSchema } from "./tool-handler.js"

// The onchain ToolRegistry makes the access decision, so whatever predicate the
// tool creator registered is the policy.
const gate = predicateGate({
  toolId: 42n, // from the ToolRegistered event
  operatorAddress: "0x1111111111111111111111111111111111111111", // included in the audience binding
  rpcUrl: "https://mainnet.base.org", // optional
  // audience: "https://tool.example/api", // only if a proxy rewrites request.url
})

export const handler = createToolHandler({
  manifest,
  inputSchema,
  outputSchema,
  gates: [gate],
  handler: async (_input, ctx) => {
    // ctx.callerAddress is set on success
    // ctx.gates.predicate.granted === true
    console.log(ctx.callerAddress)
    return { result: "access granted" }
  },
})

// Predicate access plus an x402 payment, settled in one 402 round trip. The
// gate checks the predicate before settling, so a denied caller pays nothing.
export const paidHandler = createToolHandler({
  manifest,
  inputSchema,
  outputSchema,
  gates: [
    paidPredicateGate({
      toolId: 1n,
      operatorAddress: "0x1111111111111111111111111111111111111111",
      amountUsdc: "0.05",
      chain: mainnet,
      rpcUrl: "https://ethereum-rpc.publicnode.com",
    }),
  ],
  handler: async () => ({ result: "paid and granted" }),
})
