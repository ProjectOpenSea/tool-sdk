import {
  cdpX402Gate,
  createToolHandler,
  defineManifest,
  payaiX402Gate,
  x402UsdcPricing,
} from "@opensea/tool-sdk"
import { manifest as baseManifest } from "./manifest.js"
import { inputSchema, outputSchema } from "./tool-handler.js"

const recipient = "0x4444444444444444444444444444444444444444"

// PayAI: community-operated, free, no uptime SLA. Good for first deploys.
const payaiGate = payaiX402Gate({
  recipient,
  amountUsdc: "0.01", // decimal string; "10000" (base units) also accepted
})

// Advertise the same price in the manifest. It is the same for either gate.
export const manifest = defineManifest({
  ...baseManifest,
  pricing: x402UsdcPricing({ recipient, amountUsdc: "0.01" }),
})

export const handler = createToolHandler({
  manifest,
  inputSchema,
  outputSchema,
  gates: [payaiGate],
  handler: async (_input, ctx) => {
    // ctx.gates.x402.paid === true
    console.log(ctx.gates)
    return { result: "paid" }
  },
})

// Your own code: the SDK does not bundle a CDP JWT signer.
declare function generateCdpJwt(options: {
  apiKeyId: string
  apiKeySecret: string
  method: string
  path: string
}): Promise<string>

// CDP: for production once you have CDP credentials. Without
// createAuthHeaders, CDP rejects every verify call and the gate returns 502.
export const cdpGate = cdpX402Gate({
  recipient,
  amountUsdc: "0.01",
  createAuthHeaders: async () => ({
    Authorization: `Bearer ${await generateCdpJwt({
      apiKeyId: process.env.CDP_API_KEY_ID ?? "",
      apiKeySecret: process.env.CDP_API_KEY_SECRET ?? "",
      method: "POST",
      path: "/platform/v2/x402/verify",
    })}`,
  }),
})
