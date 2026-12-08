import type { JsonObject } from "../engine/jsonrpc.js"

export enum Agent {
  Claude = "claude",
  Codex = "codex",
  OpenCode = "opencode",
  Kiro = "kiro",
  Antigravity = "antigravity",
}
export enum AgentMode {
  Mock = "mock",
  Cli = "cli",
}
export enum AgentError {
  UsageLimit = "usage-limit",
  Throttled = "throttled",
}
export enum ApprovalChoice {
  AllowOnce = "allow_once",
  AllowAlways = "allow_always",
  RejectOnce = "reject_once",
  RejectAlways = "reject_always",
}
export enum ModelApi {
  OpenAIResponses = "openai-responses",
  OpenAIChatCompletions = "openai-chat-completions",
  AnthropicMessages = "anthropic-messages",
  GeminiGenerateContent = "gemini-generate-content",
}

export type Script =
  | { type: "reply"; chunks: string[] }
  | { type: "tool"; name: string; args: JsonObject; requireApproval?: boolean }
  | { type: "error"; error: AgentError }
  | { type: "hang" }
  | { type: "crash"; exitCode: number }

export interface StatusReply {
  type: "status"
  status: number
  message?: string
  retryAfterSeconds?: number
}

export type ModelReply = Script | StatusReply

export const answer = (status: number, options: { message?: string; retryAfterSeconds?: number } = {}): StatusReply => {
  if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error(`answer: ${status} is not an HTTP status`)
  return { type: "status", status, ...options }
}

export const reply = (text: string, ...chunks: string[]): Script => ({ type: "reply", chunks: [text, ...chunks] })
export const callTool = (name: string, args: JsonObject, options: { requireApproval?: boolean } = {}): Script => ({
  type: "tool",
  name,
  args,
  ...options,
})
export const fail = (error: AgentError): Script => ({ type: "error", error })
export const hang = (): Script => ({ type: "hang" })
export const crash = ({ exitCode = 1 } = {}): Script => ({ type: "crash", exitCode })

export function approvalOption<T extends { kind: string; optionId: string }>(
  options: readonly T[],
  choice: ApprovalChoice,
): T {
  const selected = options.find((option) => option.kind === choice)
  if (!selected) throw new Error(`Unavailable approval ${choice}. Offered: ${JSON.stringify(options)}`)
  return selected
}
