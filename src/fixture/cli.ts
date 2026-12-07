import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { mkdirSync, writeFileSync, existsSync, accessSync, constants } from "node:fs"
import { dirname, delimiter, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { once } from "node:events"
import type { Peer } from "../engine/jsonrpc.js"
import { textOf } from "../engine/agent.js"
import { Agent } from "./script.js"

export interface Executable {
  command: string
  args: string[]
}
const commands: Record<Agent, Executable> = {
  claude: { command: "claude-agent-acp", args: [] },
  codex: { command: "codex-acp", args: [] },
  kiro: { command: "kiro-cli", args: ["acp"] },
  opencode: { command: "opencode", args: ["acp", "--pure"] },
  antigravity: { command: "agy", args: ["acp", "--disable-telemetry", "--include-default-customizations=false"] },
}

export function executable(agent: Agent, override?: Executable) {
  const spec = override ?? commands[agent]
  const roots = [
    resolve(dirname(fileURLToPath(import.meta.url)), "../../../node_modules/.bin"),
    resolve("node_modules/.bin"),
    ...(process.env.PATH ?? "").split(delimiter),
  ]
  const paths = spec.command.includes("/") ? [resolve(spec.command)] : roots.map((p) => join(p, spec.command))
  const command = paths.find((p) => {
    try {
      accessSync(p, constants.X_OK)
      return true
    } catch {
      return false
    }
  })
  if (!command)
    throw new Error(`Missing ${agent} executable '${spec.command}'. Install the pinned CLI or pass executable.`)
  return { command, args: spec.args }
}

export function isolatedEnv(home: string) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    TMPDIR: join(home, "tmp"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    NO_PROXY: "127.0.0.1,localhost",
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
  }
  mkdirSync(env.TMPDIR!, { recursive: true })
  return env
}

export function configure(agent: Agent, home: string, url: string) {
  const env = isolatedEnv(home)
  if (agent === Agent.Claude) {
    const bundled = resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../../node_modules/@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    )
    Object.assign(env, {
      ...(existsSync(bundled) ? { CLAUDE_CODE_EXECUTABLE: bundled } : {}),
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: "fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_MAX_RETRIES: "1",
      DISABLE_TELEMETRY: "1",
    })
  } else if (agent === Agent.Codex) {
    const dir = join(home, ".codex")
    mkdirSync(dir, { recursive: true })
    const bin = resolve(dirname(fileURLToPath(import.meta.url)), "../../../node_modules/.bin/codex")
    Object.assign(env, { CODEX_HOME: dir, FIXTURE_API_KEY: "fixture", ...(existsSync(bin) ? { CODEX_PATH: bin } : {}) })
    writeFileSync(
      join(dir, "config.toml"),
      [
        'model = "fixture"',
        'model_provider = "fixture"',
        'approval_policy = "on-request"',
        'sandbox_mode = "read-only"',
        "[model_providers.fixture]",
        'name = "fixture"',
        'base_url = "' + url + '/v1"',
        'wire_api = "responses"',
        'env_key = "FIXTURE_API_KEY"',
      ].join("\n"),
    )
  } else if (agent === Agent.Kiro) {
    Object.assign(env, {
      KIRO_KAS_CONTROL_PLANE_ENDPOINT: url,
      KIRO_KAS_ENDPOINT: url,
      KIRO_KAS_REGION: "us-east-1",
      KIRO_NO_AUTO_UPDATE: "1",
      KIRO_API_KEY: "fixture",
      KIRO_HOME: join(home, ".kiro"),
    })
  } else if (agent === Agent.Antigravity) {
    const dir = join(home, ".gemini", "antigravity-cli")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ modelProvider: "gemini" }))
    Object.assign(env, { GEMINI_API_KEY: "fixture", GOOGLE_GEMINI_BASE_URL: url })
  } else {
    Object.assign(env, {
      OPENCODE_CONFIG: join(home, "opencode.json"),
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    })
  }
  // OpenCode applies permission rules to the registered MCP tool name.
  // Two registrations let a test choose its policy on each model request.
  if (agent === Agent.OpenCode) {
    writeFileSync(
      env.OPENCODE_CONFIG!,
      JSON.stringify({
        model: "fixture/local",
        small_model: "fixture/local",
        enabled_providers: ["fixture"],
        autoupdate: false,
        provider: {
          fixture: {
            npm: "@ai-sdk/anthropic",
            name: "Fixture",
            options: { baseURL: url + "/v1", apiKey: "fixture" },
            models: { local: { name: "Local", limit: { context: 120000, output: 4000 } } },
          },
        },
        permission: { "fixture_approval_*": "ask" },
      }),
    )
  }
  return env
}

export async function runCli(
  spec: Executable,
  env: Record<string, string>,
  control: Peer,
  server: object,
  agent: Agent,
) {
  const child = spawn(spec.command, spec.args, {
    env,
    stdio: ["pipe", "pipe", "inherit"],
    detached: process.platform !== "win32",
  })
  const terminate = () => {
    if (!child.pid) return
    try {
      if (process.platform === "win32") child.kill("SIGKILL")
      else process.kill(-child.pid, "SIGKILL")
    } catch {}
  }
  control.onNotification("crash", (p) => {
    terminate()
    process.exit(Number(p.code))
  })
  control.onClose(terminate)
  control.onNotification("shutdown", terminate)
  process.once("exit", terminate)
  const prompts = new Set<unknown>()
  const modes = new Map<string, string>()
  const restore = new Map<unknown, { sessionId: string; modeId: string }>()
  const pendingModes = new Map<string, (error?: Error) => void>()
  function setMode(sessionId: string, modeId: string) {
    const id = randomUUID()
    return new Promise<void>((resolve, reject) => {
      pendingModes.set(id, (error) => {
        if (error) reject(error)
        else {
          modes.set(sessionId, modeId)
          resolve()
        }
      })
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method: "session/set_mode", params: { sessionId, modeId } }) + "\n",
      )
    })
  }
  async function inbound() {
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line)
      if (
        message.method === "session/new" ||
        message.method === "session/load" ||
        message.method === "session/resume"
      ) {
        const servers = message.params.mcpServers ?? []
        const registered = [...servers]
        if (!servers.some((s: { name: string }) => s.name === "fixture")) registered.push(server)
        if (agent === Agent.OpenCode) registered.push({ ...server, name: "fixture_approval" })
        message.params.mcpServers = registered
      }
      if (
        message.method === "session/set_mode" ||
        (message.method === "session/set_config_option" && message.params.configId === "mode")
      ) {
        for (const [id, previous] of restore) if (previous.sessionId === message.params.sessionId) restore.delete(id)
        modes.set(message.params.sessionId, message.params.modeId ?? message.params.value)
      }
      if (message.method === "session/prompt") {
        try {
          const start = await control.request("turn", { prompt: textOf(message.params.prompt), id: message.id }).result
          if (typeof start === "number") process.exit(start)
          const sessionId = message.params.sessionId
          const previous = modes.get(sessionId) ?? "agent"
          if (
            agent === Agent.Codex &&
            start &&
            typeof start === "object" &&
            !Array.isArray(start) &&
            start.guarded &&
            previous !== "read-only"
          ) {
            await setMode(sessionId, "read-only")
            restore.set(message.id, { sessionId, modeId: previous })
          }
          prompts.add(message.id)
        } catch (error) {
          await control.request("settled", { id: message.id }).result
          process.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: String(error) } }) + "\n",
          )
          continue
        }
      }
      if (!child.stdin.write(JSON.stringify(message) + "\n")) await once(child.stdin, "drain")
    }
    child.stdin.end()
  }
  async function outbound() {
    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line)
      const internal = !message.method && pendingModes.get(message.id)
      if (internal) {
        pendingModes.delete(message.id)
        internal(message.error ? new Error(message.error.message) : undefined)
        continue
      }
      if (message.result?.sessionId && message.result.modes?.currentModeId)
        modes.set(message.result.sessionId, message.result.modes.currentModeId)
      const tool =
        message.method === "session/request_permission"
          ? message.params?.toolCall
          : message.method === "session/update"
            ? message.params?.update
            : undefined
      if (tool?.toolCallId && tool.title) control.notify("toolIdentity", { id: tool.toolCallId, title: tool.title })
      if (!message.method && prompts.delete(message.id)) {
        const previous = restore.get(message.id)
        restore.delete(message.id)
        if (previous) {
          // Read the adapter's reply to set_mode on this loop before delivering
          // the prompt result. A recovery prompt then sees the original policy.
          void setMode(previous.sessionId, previous.modeId)
            .then(async () => {
              await control.request("settled", { id: message.id }).result
              process.stdout.write(line + "\n")
            })
            .catch(terminate)
          continue
        }
        await control.request("settled", { id: message.id }).result
      }
      if (!process.stdout.write(line + "\n")) await once(process.stdout, "drain")
    }
  }
  const exit = once(child, "close")
  try {
    void inbound().catch(terminate)
    await outbound()
    const [code] = await exit
    process.exitCode = typeof code === "number" ? code : 1
  } finally {
    terminate()
  }
}
