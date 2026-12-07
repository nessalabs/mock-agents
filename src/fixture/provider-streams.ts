import type { ServerResponse } from "node:http"
import type { JsonObject } from "../engine/jsonrpc.js"
import { json } from "./http.js"

export type ModelItem = { chunks: string[] } | { name: string; args: JsonObject; namespace?: string }
const usage = { input_tokens: 10, output_tokens: 5 }
function events(res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  return (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
}
export function messages(res: ServerResponse, model: string, id: string, items: ModelItem[], stream: boolean) {
  const blocks = items.map((item, i) =>
    "chunks" in item
      ? { type: "text", text: item.chunks.join("") }
      : { type: "tool_use", id: `toolu_${id}_${i}`, name: item.name, input: item.args },
  )
  const message = {
    id: "msg_" + id,
    type: "message",
    role: "assistant",
    model,
    usage,
    stop_sequence: null,
    stop_reason: items.some((item) => "name" in item) ? "tool_use" : "end_turn",
    content: blocks,
  }
  if (!stream) return json(res, message)
  const event = events(res)
  event("message_start", { message: { ...message, content: [], stop_reason: null } })
  items.forEach((item, index) => {
    const block = blocks[index]!
    event("content_block_start", {
      index,
      content_block: "chunks" in item ? { type: "text", text: "" } : { ...block, input: {} },
    })
    if ("chunks" in item) {
      for (const text of item.chunks) event("content_block_delta", { index, delta: { type: "text_delta", text } })
    } else
      event("content_block_delta", {
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(item.args) },
      })
    event("content_block_stop", { index })
  })
  event("message_delta", {
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: 5 },
  })
  event("message_stop", {})
  res.end()
}
export function responses(res: ServerResponse, model: string, id: string, items: ModelItem[], stream: boolean) {
  const output = items.map((item, i) =>
    "chunks" in item
      ? {
          id: `msg_${id}_${i}`,
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: item.chunks.join(""), annotations: [] }],
          status: "completed",
        }
      : {
          id: `fc_${id}_${i}`,
          type: "function_call",
          call_id: `call_${id}_${i}`,
          name: item.name,
          arguments: JSON.stringify(item.args),
          status: "completed",
          ...(item.namespace ? { namespace: item.namespace } : {}),
        },
  )
  const response = {
    id: "resp_" + id,
    model,
    object: "response",
    status: "completed",
    output,
    usage: {
      ...usage,
      total_tokens: 15,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  }
  if (!stream) return json(res, response)
  const event = events(res)
  event("response.created", { response: { ...response, status: "in_progress", output: [] } })
  items.forEach((input, output_index) => {
    const item = output[output_index]!
    event("response.output_item.added", {
      output_index,
      item: { ...item, status: "in_progress", ...("chunks" in input ? { content: [] } : { arguments: "" }) },
    })
    const index = { output_index, item_id: item.id, content_index: 0 }
    if ("chunks" in input) {
      const part = item.content![0]!
      event("response.content_part.added", { ...index, part: { ...part, text: "" } })
      for (const delta of input.chunks) event("response.output_text.delta", { ...index, delta })
      event("response.output_text.done", { ...index, text: part.text })
      event("response.content_part.done", { ...index, part })
    } else {
      event("response.function_call_arguments.delta", { ...index, delta: JSON.stringify(input.args) })
      event("response.function_call_arguments.done", { ...index, arguments: JSON.stringify(input.args) })
    }
    event("response.output_item.done", { output_index, item })
  })
  event("response.completed", { response })
  res.end()
}
