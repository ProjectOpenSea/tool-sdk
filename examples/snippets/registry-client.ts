import { ToolRegistryClient } from "@opensea/tool-sdk"
import { createWalletClient, http } from "viem"
import { privateKeyToAccount } from "viem/accounts"
import { base } from "viem/chains"
import { manifest } from "./manifest.js"

// Client for the onchain ToolRegistry contract. The wallet client needs an
// account.
const walletClient = createWalletClient({
  account: privateKeyToAccount("0x01".padEnd(66, "0") as `0x${string}`),
  chain: base,
  transport: http(),
})

const client = new ToolRegistryClient({ chain: base, walletClient })

const { toolId, txHash } = await client.registerTool({
  metadataURI: "https://example.com/.well-known/ai-tool/my-tool.json",
  manifest,
})
console.log(toolId, txHash)
