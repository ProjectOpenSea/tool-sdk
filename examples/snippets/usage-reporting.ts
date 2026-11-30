import {
  createEip3009UsageReporter,
  createToolHandler,
  createX402UsageReporter,
} from "@opensea/tool-sdk"
import { manifest } from "./manifest.js"
import { inputSchema, outputSchema } from "./tool-handler.js"

const apiKey = process.env.OPENSEA_API_KEY
if (!apiKey) {
  throw new Error("Set OPENSEA_API_KEY")
}

const registry = {
  toolChainId: 8453, // ERC-8257: chain where the tool is registered
  toolRegistryAddress: "0x5555555555555555555555555555555555555555", // ERC-8257: registry contract
  toolOnchainId: 42, // ERC-8257: tool ID in the registry
  apiKey,
}

// Reports each invocation to OpenSea after the output is computed and gates
// have settled. Reporter failures are logged and never fail the call.
export const handler = createToolHandler({
  manifest,
  inputSchema,
  outputSchema,
  gates: [], // x402 paywall and/or predicateGate
  handler: async input => ({ result: input.query }),
  usageReporting: {
    chainId: 8453, // chain for the EIP-712 USDC domain and x402 fallback
    ...registry,
  },
})

// Standalone reporters, for reporting from outside the handler.
const reportUsage = createEip3009UsageReporter({ chainId: 8453, ...registry })
const reportX402Usage = createX402UsageReporter(registry)

// The caller's zero-value authorization, already verified by your auth layer.
declare const callerAuthorization: Parameters<
  typeof reportUsage
>[0]["callerAuthorization"]

await reportUsage({
  paid: false,
  latencyMs: 123,
  timestamp: Date.now(),
  callerAuthorization,
})

await reportX402Usage({
  callerAddress: "0x6666666666666666666666666666666666666666",
  txHash: `0x${"ab".repeat(32)}`,
  chainId: 8453,
  latencyMs: 200,
})
