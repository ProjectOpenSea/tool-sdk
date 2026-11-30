import { x402Gate } from "@opensea/tool-sdk"

// Your own verifier, for running your own facilitator.
declare function validateX402ProofYourself(proof: unknown): Promise<boolean>

// Without verifyPayment, every request that carries X-Payment gets a 501.
export const gate = x402Gate({
  pricing: [
    {
      amount: "20000",
      asset: "eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      recipient: "eip155:8453:0x4444444444444444444444444444444444444444",
      protocol: "x402",
    },
  ],
  verifyPayment: async proof => {
    return validateX402ProofYourself(proof)
  },
})
