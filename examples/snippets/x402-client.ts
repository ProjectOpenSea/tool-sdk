import {
  paidFetch,
  signX402Payment,
  USDC_BASE_ADDRESS,
} from "@opensea/tool-sdk"
import { privateKeyToAccount } from "viem/accounts"

const toolUrl = "https://tool.example.com/api"
// The signer is a viem Account that supports signTypedData (as
// privateKeyToAccount does) or a WalletAdapter.
const account = privateKeyToAccount("0x01".padEnd(66, "0") as `0x${string}`)

// signX402Payment signs a USDC TransferWithAuthorization and returns the
// base64 X-Payment header value.
const xPayment = await signX402Payment({
  signer: account,
  paymentRequirements: {
    scheme: "exact",
    network: "base",
    maxAmountRequired: "10000",
    payTo: "0x4444444444444444444444444444444444444444",
    asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  },
})

const signed = await fetch(toolUrl, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Payment": xPayment },
  body: JSON.stringify({ query: "hello" }),
})
console.log(signed.status)

// paidFetch handles the 402, signs, and replays. It takes the recipient, token
// and amount from the server's 402, so constrain what it will sign.
const orderId = crypto.randomUUID()
const res = await paidFetch(toolUrl, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ query: "what is this NFT worth?" }),
  signer: account,
  maxAmount: "100000", // reject if the server asks for more than 0.10 USDC
  allowedRecipients: ["0x4444444444444444444444444444444444444444"], // reject unknown payTo addresses
  allowedAssets: [USDC_BASE_ADDRESS], // defaults to the known USDC contract per network
  idempotencyKey: orderId, // a retry with the same key settles at most once
})
console.log(await res.json())
