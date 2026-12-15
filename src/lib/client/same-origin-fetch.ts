/**
 * Paid fetches carry two things no redirect target may receive: the caller's
 * request body and, on the retry, a signed EIP-3009 payment authorization. A
 * method-preserving 307/308 forwards both to whatever origin a redirect
 * points at, so paid flows must never follow a cross-origin redirect.
 */

/** Redirect statuses `fetch` follows by default. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** Cap on same-origin hops, matching undici's default redirect limit. */
const MAX_REDIRECTS = 20

export interface SameOriginFetchResult {
  response: Response
  /**
   * Absolute URL that produced {@link response}: the requested URL after any
   * same-origin redirects. Send the payment retry here so it does not
   * re-traverse the redirect chain.
   */
  url: string
  /**
   * Replayable request init: the caller's options with headers normalized to
   * a plain record, `redirect` removed (the same-origin policy always
   * applies), and method, body, and entity headers rewritten per redirect
   * semantics. Spread and extend it to retry this request with payment
   * headers.
   */
  init: Omit<RequestInit, "headers" | "redirect"> & {
    headers: Record<string, string>
  }
}

/**
 * Fetch `url` following only same-origin redirects.
 *
 * Same-origin redirects (path rewrites, trailing slashes) keep working with
 * the fetch spec's method semantics: 301/302 rewrite POST to GET and drop the
 * body, 303 rewrites every non-GET/HEAD method to GET and drops the body, and
 * 307/308 preserve the method and body. A method rewritten to GET also drops
 * the entity headers (`Content-Length`, `Content-Type`) that described the
 * removed body. `init.body` must therefore be a re-readable type (string,
 * ArrayBuffer, Blob); a `ReadableStream` cannot survive a redirect.
 *
 * Browsers return an opaque filtered response (status 0, no headers) for
 * `redirect: "manual"`, even same-origin: the target can be neither inspected
 * nor followed there, so the call throws with an actionable error instead of
 * silently returning an unusable response.
 *
 * A redirect whose `Location` resolves to another origin throws before any
 * byte of the request is sent to that origin, and a final response whose
 * `url` left the requested origin (a fetch implementation that followed a
 * redirect despite `redirect: "manual"`) throws before the caller can act on
 * it. The caller's own `redirect` option is ignored: the policy is not
 * configurable, so request bodies and payment signatures can never be
 * forwarded to an origin the caller did not choose.
 */
export async function fetchSameOrigin(
  url: string,
  init: RequestInit = {},
): Promise<SameOriginFetchResult> {
  const requested = toAbsoluteUrl(url)
  let currentUrl = requested.href
  let currentInit = normalizeInit(init)

  for (let redirects = 0; ; redirects++) {
    if (redirects === MAX_REDIRECTS) {
      throw new Error(
        `x402: giving up after ${MAX_REDIRECTS} same-origin redirects from ${requested.href}`,
      )
    }

    const res = await fetch(currentUrl, { ...currentInit, redirect: "manual" })

    // Browsers filter a manual redirect to an opaque response (status 0,
    // no headers): the target can be neither inspected nor followed there.
    if (res.type === "opaqueredirect" || res.status === 0) {
      throw new Error(
        "x402: refusing to follow a redirect that cannot be inspected in this environment — browsers hide redirect targets from fetch callers; request the tool's final URL directly or run the paid call outside a browser",
      )
    }

    if (!REDIRECT_STATUSES.has(res.status)) {
      assertResponseOrigin(requested, res)
      return { response: res, url: currentUrl, init: currentInit }
    }

    const location = res.headers.get("location")
    if (location == null) {
      return { response: res, url: currentUrl, init: currentInit }
    }
    let target: URL
    try {
      target = new URL(location, currentUrl)
    } catch {
      // Unparseable Location: surface the redirect response, like fetch.
      return { response: res, url: currentUrl, init: currentInit }
    }

    if (target.origin !== requested.origin) {
      throw new Error(
        `x402: refusing to follow cross-origin redirect from ${requested.origin} to ${target.origin} — request bodies and payment signatures may only be sent to the origin of the requested URL; update the endpoint URL if it has permanently moved`,
      )
    }

    currentInit = rewriteInitForRedirect(currentInit, res.status)
    currentUrl = target.href
  }
}

function toAbsoluteUrl(url: string): URL {
  const base =
    typeof globalThis.location === "object"
      ? globalThis.location.href
      : undefined
  return new URL(url, base)
}

function normalizeInit(init: RequestInit): SameOriginFetchResult["init"] {
  const rest = { ...init }
  // The redirect mode is policy, not caller configuration.
  delete rest.redirect
  return {
    ...rest,
    headers: Object.fromEntries(new Headers(init.headers).entries()),
  }
}

function rewriteInitForRedirect(
  init: SameOriginFetchResult["init"],
  status: number,
): SameOriginFetchResult["init"] {
  const method = (init.method ?? "GET").toUpperCase()
  const rewriteToGet =
    status === 303
      ? method !== "GET" && method !== "HEAD"
      : (status === 301 || status === 302) && method === "POST"
  if (!rewriteToGet) {
    return init
  }
  const rest = { ...init }
  // fetch rejects a GET request that carries a body.
  delete rest.body
  // Entity headers describe the dropped body; a stale content-length makes
  // the rewritten request fail in runtimes that validate it.
  const headers = { ...rest.headers }
  delete headers["content-length"]
  delete headers["content-type"]
  return { ...rest, method: "GET", headers }
}

/**
 * Last line of defense for fetch implementations that ignore
 * `redirect: "manual"` and follow anyway: never hand back a response that
 * left the requested origin, so no challenge from it can be signed.
 */
function assertResponseOrigin(requested: URL, res: Response): void {
  if (!res.url) return
  const actual = new URL(res.url)
  if (actual.origin !== requested.origin) {
    throw new Error(
      `x402: refusing to follow cross-origin redirect from ${requested.origin} to ${actual.origin} — request bodies and payment signatures may only be sent to the origin of the requested URL; update the endpoint URL if it has permanently moved`,
    )
  }
}
