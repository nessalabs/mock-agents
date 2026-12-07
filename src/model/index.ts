import type { Json } from "../engine/jsonrpc.js"

export type CredentialKind = "apiKeyHelper" | "authCommand" | "none"

export interface ModelRequest {
  readonly path: string
  readonly body: Json
}

export interface ModelClient {
  readonly credential: CredentialKind
  call(request: ModelRequest): AsyncIterable<Json>
}

export type AdversarialFaults = { readonly [behaviour: string]: boolean }
