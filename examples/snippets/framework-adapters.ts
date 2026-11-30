import { toExpressHandler, toVercelHandler } from "@opensea/tool-sdk"
import { toCloudflareHandler } from "@opensea/tool-sdk/cloudflare"
import { handler, toolConfig } from "./tool-handler.js"

// Vercel: `export default toVercelHandler(handler)` in api/index.ts.
export const vercel = toVercelHandler(handler)

// Cloudflare Workers: `export default toCloudflareHandler(toolConfig)`. It
// takes the handler config rather than a built handler, and passes the
// Worker's ctx.waitUntil to the handler it builds per request.
export const cloudflare = toCloudflareHandler(toolConfig)

// Express: app.post("/api", toExpressHandler(handler)).
export function mountOnExpress(app: {
  post(path: string, route: ReturnType<typeof toExpressHandler>): void
}): void {
  app.post("/api", toExpressHandler(handler))
}
