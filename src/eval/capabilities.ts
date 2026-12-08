export const KNOWN_CAPABILITIES = [
  "agent.mock",
  "agent.mock.native",
  "agent.modelClient",
  "agent.apiKeyTurn",
  "agent.adversarial",
  "provider.fake",
] as const

export type Capability = (typeof KNOWN_CAPABILITIES)[number]

export const EVAL_CAPABILITIES: readonly Capability[] = ["agent.mock", "agent.mock.native", "provider.fake"]

export interface CapabilityManifest {
  readonly capabilities: readonly Capability[]
}

export function isCapability(name: string): name is Capability {
  return (KNOWN_CAPABILITIES as readonly string[]).includes(name)
}
