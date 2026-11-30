import {
  computeManifestHash,
  createWellKnownHandler,
  defineManifest,
  findBareExtensionKeys,
  validateManifest,
} from "@opensea/tool-sdk"

// defineManifest is an identity function that narrows the manifest type.
export const manifest = defineManifest({
  type: "https://ercs.ethereum.org/ERCS/erc-8257#tool-manifest-v1",
  name: "my-tool",
  description: "A useful tool",
  endpoint: "https://my-tool.vercel.app",
  inputs: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
  },
  outputs: {
    type: "object",
    properties: { result: { type: "string" } },
  },
  creatorAddress: "0x1234567890abcdef1234567890abcdef12345678",
})

export function checkManifest(jsonData: unknown): void {
  // Validates against the ERC-8257 schema. Namespaced extension fields are kept
  // and no defaults are injected, so the result still matches what you serve
  // and hash.
  const result = validateManifest(jsonData)
  if (result.success) {
    console.log(result.data.name)
  } else {
    console.error(result.error.issues)
  }

  // Top-level fields that are neither in the schema nor namespaced, such as
  // `paymentHint`. ERC-8257 requires extensions to be namespaced
  // (`io.opensea.paymentHint`, or the legacy `x-` prefix).
  const bare = findBareExtensionKeys(jsonData)
  if (bare.length > 0) {
    console.warn(`Namespace these extension fields: ${bare.join(", ")}`)
  }
}

// JCS keccak256 hash (RFC 8785 canonicalization, then keccak256). Pass the
// manifest as served or authored, with every field intact; a schema-stripped
// or defaulted copy hashes differently from what other verifiers compute.
export const manifestHash = computeManifestHash(manifest)

// Serves the manifest at /.well-known/ai-tool/<derived-slug>.json.
export const wellKnown = createWellKnownHandler(manifest)
