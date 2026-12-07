import type { JsonObject } from "../engine/jsonrpc.js"
import type { ErrorFrame } from "./profile.js"

export const USAGE_LIMIT_MESSAGE =
  "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later."

export const UNAUTHORIZED_MESSAGE =
  "unexpected status 401 Unauthorized: Your authentication token has expired. Please try signing in again."

export function turnError(message: string, codexErrorInfo: string): JsonObject {
  return { message, codexErrorInfo, additionalDetails: null, misalignment: null }
}

export function acpFrame(message: string, codexErrorInfo: string): ErrorFrame {
  return { code: -32603, message: "Internal error", data: { message, codexErrorInfo } }
}
