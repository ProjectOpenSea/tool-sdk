import { createToolHandler, type ToolHandlerConfig } from "@opensea/tool-sdk"
import { z } from "zod/v4"
import { manifest } from "./manifest.js"

export const inputSchema = z.object({ query: z.string() })
export const outputSchema = z.object({ result: z.string() })

// The config is separate from the handler because toCloudflareHandler takes
// the config, not a built handler.
export const toolConfig: Omit<
  ToolHandlerConfig<z.infer<typeof inputSchema>, z.infer<typeof outputSchema>>,
  "env"
> = {
  manifest,
  inputSchema,
  outputSchema,
  gates: [], // optional: predicateGate, x402Gate
  handler: async input => {
    return { result: `Hello: ${input.query}` }
  },
}

// A Web Request/Response handler. It accepts only POST, rejects malformed JSON
// and inputs that fail inputSchema with a 400, and returns a 500 that leaks no
// internal state when the output fails outputSchema.
export const handler = createToolHandler(toolConfig)
