import { CUT, type RetryPolicy, type StatusRule } from "./attempts.js"
import type { ModelAgent } from "./launch.js"

const once = (perRound: number, refresh: StatusRule["refresh"] = "none"): StatusRule => ({ perRound, rounds: 1, refresh })

export const CLAUDE_POLICY: RetryPolicy = {
  rules: {
    [CUT]: once(11),
    401: once(11, "each"),
    403: once(11, "each"),
    429: once(11),
    529: once(3),
  },
  serverErrors: once(11),
  retryDelayMs: (retry) => Math.min(500 * 2 ** retry, 32_000),
  roundDelayMs: () => 0,
}

export const CODEX_POLICY: RetryPolicy = {
  rules: {
    [CUT]: { perRound: 1, rounds: 6, refresh: "none" },
    401: { perRound: 1, rounds: 6, refresh: "first-in-round" },
    403: { perRound: 1, rounds: 6, refresh: "none" },
  },
  serverErrors: { perRound: 5, rounds: 6, refresh: "none" },
  retryDelayMs: (retry) => 200 * 2 ** retry,
  roundDelayMs: (round) => 200 * 2 ** round,
}

export const POLICIES: Readonly<Record<ModelAgent, RetryPolicy>> = { claude: CLAUDE_POLICY, codex: CODEX_POLICY }

export interface FinalAnswer {
  readonly status: number
  readonly message: string
  readonly url: string
}

export type FinalFrame =
  | { readonly kind: "error"; readonly message: string; readonly said: string; readonly errorKind: string }
  | { readonly kind: "ended"; readonly text: string }

const REASONS: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  409: "Conflict",
  413: "Payload Too Large",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
}

function gateway(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function claudeFinal({ status, message, url }: FinalAnswer): FinalFrame {
  const error = (said: string, errorKind: string): FinalFrame => ({ kind: "error", message: `Internal error: ${said}`, said, errorKind })
  if (status === 401 || status === 403) return error(`Failed to authenticate. API Error: ${status} ${message}`, "authentication_failed")
  if (status === 429) return error(`API Error: Request rejected (429) · ${message}`, "rate_limit")
  const persists = `If it persists, check your inference gateway (${gateway(url)}).`
  if (status === 529)
    return error(`API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment. ${persists}`, "server_error")
  if (status >= 500) return error(`API Error: ${status} ${message}. This is a server-side issue, usually temporary — try again in a moment. ${persists}`, "server_error")
  return error(`API Error: ${status} ${message}`, "invalid_request")
}

function codexFinal({ status, message, url }: FinalAnswer): FinalFrame {
  if (status === 429) return { kind: "ended", text: "exceeded retry limit, last status: 429 Too Many Requests\n\n" }
  if (status === 500) return { kind: "ended", text: "We're currently experiencing high demand, which may cause temporary errors.\n\n" }
  return { kind: "ended", text: `unexpected status ${status} ${REASONS[status] ?? "<unknown status code>"}: ${message}, url: ${url}\n\n` }
}

export function finalFrame(agent: ModelAgent, answer: FinalAnswer): FinalFrame {
  return agent === "claude" ? claudeFinal(answer) : codexFinal(answer)
}

export function cutFrame(agent: ModelAgent): FinalFrame {
  const said = "API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again."
  return agent === "claude"
    ? { kind: "error", message: `Internal error: ${said}`, said, errorKind: "server_error" }
    : { kind: "ended", text: "stream disconnected before completion: Transport error: network error: error decoding response body\n\n" }
}
