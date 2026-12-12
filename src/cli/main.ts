import { parseArgs } from "node:util"
import { accountFile, readLogin, removeLogin, writeLogin } from "../accounts/store.js"
import { serve } from "../engine/agent.js"
import { CONTROL_ENV } from "../eval/control.js"
import { recordLaunch } from "../eval/launches.js"
import { serveAcp } from "../native/acp.js"
import { serveClaudeStreamJson } from "../native/claude-stream-json.js"
import { serveCodexAppServer } from "../native/codex-app-server.js"
import { DEFAULT_SCENARIO, loadScenario } from "../fixtures/scenario.js"
import { profileFor } from "../profiles/index.js"
import { usageReport } from "../profiles/antigravity.js"
import { API_KEY_SOURCE, PLAN } from "../profiles/claude-native.js"
import { claudeProvider } from "../model/claude-provider.js"
import { codexProvider } from "../model/codex-provider.js"
import type { Profile } from "../profiles/profile.js"
import { reportedVersion, reporting, versionLine } from "./reported-version.js"

interface Io {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly env: NodeJS.ProcessEnv
}

const defaultIo: Io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
}

function usage(profile: Profile): string {
  const login =
    profile.agent === "codex" || profile.agent === "kiro"
      ? profile.agent === "kiro"
        ? "login [status] | logout | whoami --format json"
        : "login [status] | logout"
      : profile.agent === "antigravity"
        ? "acp --login"
        : profile.account
          ? "auth status|login|logout"
          : ""
  return [
    `usage: ${profile.command} acp [--scenario <file>] [--control <dir>] [--assume-signed-in] [--holds-asks] [--accept-before-pause] [--deadline-ms <ms>]`,
    ...(login ? [`       ${profile.command} ${login} [--account <name>] [--expires-in <seconds>] [--limited] [--api-key]`] : []),
    ...(profile.agent === "antigravity" ? [`       ${profile.command} -p "/usage" --output-format json`] : []),
    `       ${profile.command} --version`,
  ].join("\n")
}

function loginCommand(profile: Profile, args: string[], io: Io): number {
  const location = profile.account
  if (!location) {
    io.err(`${profile.command} signs in with an API key only`)
    return 2
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      account: { type: "string", default: "mock@example.com" },
      "expires-in": { type: "string" },
      limited: { type: "boolean", default: false },
      "api-key": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  })
  const action = positionals[0] ?? "login"
  const file = accountFile(location, io.env)
  if (action === "status") {
    const state = readLogin(file, new Date())
    if (profile.agent === "codex") {
      if (state.kind === "signed-in") {
        io.err(state.login.method === "api-key" ? "Logged in using an API key" : "Logged in using ChatGPT")
        return 0
      }
      io.err("Not logged in")
      return 1
    }
    const provider = profile.agent === "claude" ? claudeProvider(io.env) : null
    if (provider !== null) {
      io.out(JSON.stringify({ loggedIn: true, authMethod: "third_party", apiProvider: provider }, null, 2))
      return 0
    }
    const loggedIn = state.kind === "signed-in"
    const login = state.kind === "signed-in" || state.kind === "expired" ? state.login : null
    io.out(
      JSON.stringify(
        {
          loggedIn,
          authMethod: login ? (login.method === "api-key" ? "api_key" : profile.agent === "kiro" ? "kiro" : "claude.ai") : "none",
          apiProvider: "firstParty",
          ...(login ? { email: login.account } : {}),
          ...(login && login.method === "api-key" ? { apiKeySource: API_KEY_SOURCE } : {}),
          ...(login && login.method !== "api-key" ? { subscriptionType: PLAN } : {}),
          ...(login?.expiresAt ? { loginExpiresAt: login.expiresAt } : {}),
        },
        null,
        2,
      ),
    )
    return loggedIn ? 0 : 1
  }
  if (action === "logout") {
    const removed = removeLogin(file)
    io.err(removed ? "Successfully logged out" : "Not logged in")
    return 0
  }
  if (action === "login") {
    const seconds = values["expires-in"] === undefined ? null : Number(values["expires-in"])
    if (seconds !== null && !Number.isFinite(seconds)) {
      io.err("--expires-in takes a number of seconds")
      return 2
    }
    writeLogin(file, {
      account: values.account ?? "mock@example.com",
      method: values["api-key"] ? "api-key" : "subscription",
      expiresAt: seconds === null ? null : new Date(Date.now() + seconds * 1000).toISOString(),
      limited: values.limited ?? false,
    })
    io.err(`Logged in as ${values.account} (mock)`)
    return 0
  }
  io.err(usage(profile))
  return 2
}

function whoamiCommand(profile: Profile, args: string[], io: Io): number {
  const location = profile.account
  if (!location || args[0] !== "--format" || args[1] !== "json") {
    io.err(usage(profile))
    return 2
  }
  const state = readLogin(accountFile(location, io.env), new Date())
  if (state.kind !== "signed-in") {
    io.out(JSON.stringify({ account: null }))
    return 1
  }
  io.out(`${JSON.stringify({ accountType: "BuilderId", email: state.login.account })}\nSigned in with Builder ID (mock)`)
  return 0
}

function usageCommand(profile: Profile, args: string[], io: Io): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { "output-format": { type: "string", default: "text" } },
  })
  if (positionals[0] !== "/usage" || values["output-format"] !== "json") {
    io.err(usage(profile))
    return 2
  }
  const location = profile.account
  const state = location ? readLogin(accountFile(location, io.env), new Date()) : { kind: "signed-out" as const }
  if (state.kind !== "signed-in") {
    io.err("Authentication required. Run `agy acp --login` to sign in.")
    return 1
  }
  io.out(JSON.stringify(usageReport(state.login.limited, new Date()), null, 2))
  return 0
}

function nativeOptions(env: NodeJS.ProcessEnv): { scenario?: ReturnType<typeof loadScenario>; control?: string; assumeSignedIn?: boolean } {
  return {
    ...(env["MOCK_AGENTS_SCENARIO"] ? { scenario: loadScenario(env["MOCK_AGENTS_SCENARIO"]) } : {}),
    ...(env[CONTROL_ENV] ? { control: env[CONTROL_ENV] } : {}),
    ...(env["MOCK_AGENTS_ASSUME_SIGNED_IN"] === "1" ? { assumeSignedIn: true } : {}),
  }
}

export function main(agent: string, argv: string[], io: Io = defaultIo, entry: string | undefined = process.argv[1]): number | "serving" {
  const reported = reportedVersion(io.env, entry)
  const profile = reporting(profileFor(agent), reported)
  const [command, ...rest] = argv
  if (command === "--version" || command === "-v") {
    io.out(
      reported === undefined
        ? `${profile.command} ${profile.adapter.version} (mock of ${profile.adapter.name})`
        : versionLine(profile, reported),
    )
    return 0
  }
  if (command === "--help" || command === "-h") {
    io.out(usage(profile))
    return 0
  }
  if (command === "auth" && profile.agent !== "codex") return loginCommand(profile, rest, io)
  if (command === "login" && (profile.agent === "codex" || profile.agent === "kiro"))
    return loginCommand(profile, rest[0] === "status" ? rest : ["login", ...rest], io)
  if (command === "whoami" && profile.agent === "kiro") return whoamiCommand(profile, rest, io)
  if (command === "logout" && (profile.agent === "codex" || profile.agent === "kiro"))
    return loginCommand(profile, ["logout", ...rest], io)
  if (profile.agent === "antigravity" && command === "acp" && rest.includes("--login")) {
    return loginCommand(profile, ["login", ...rest.filter((arg) => arg !== "--login")], io)
  }
  if (profile.agent === "antigravity" && command === "-p") return usageCommand(profile, rest, io)
  if (command === "app-server" && profile.agent === "codex") {
    stopOnSignals(
      serveCodexAppServer({
        profile,
        scenario: DEFAULT_SCENARIO,
        env: io.env,
        exit: (code) => process.exit(code),
        ...nativeOptions(io.env),
      }),
    )
    return "serving"
  }
  const flag = (name: string): boolean => argv.some((arg) => arg === name || arg.startsWith(`${name}=`))
  if (profile.agent === "claude" && flag("--output-format") && flag("--input-format")) {
    stopOnSignals(
      serveClaudeStreamJson(
        { profile, scenario: DEFAULT_SCENARIO, env: io.env, exit: (code) => process.exit(code), ...nativeOptions(io.env) },
        argv,
      ),
    )
    return "serving"
  }
  if (command === "acp" || command === undefined) {
    const { values } = parseArgs({
      args: rest,
      options: {
        scenario: { type: "string" },
        control: { type: "string" },
        "agent-engine": { type: "string" },
        "assume-signed-in": { type: "boolean", default: false },
        "holds-asks": { type: "boolean", default: false },
        "accept-before-pause": { type: "boolean", default: false },
        "deadline-ms": { type: "string" },
      },
    })
    const deadline = values["deadline-ms"] === undefined ? undefined : Number(values["deadline-ms"])
    if (deadline !== undefined && !(Number.isInteger(deadline) && deadline > 0)) {
      io.err("--deadline-ms takes a whole number of milliseconds")
      return 2
    }
    const provider = profile.agent === "claude" ? claudeProvider(io.env) : profile.agent === "codex" ? codexProvider(io.env) : null
    recordLaunch(values.control, argv, io.env, provider)
    const start = profile.agent === "opencode" || profile.agent === "kiro" ? serveAcp : serve
    const agent = start({
      profile,
      assumeSignedIn: values["assume-signed-in"] ?? false,
      ...(profile.agent === "codex" && provider !== null ? { provider } : {}),
      scenario: values.scenario ? loadScenario(values.scenario) : DEFAULT_SCENARIO,
      ...(values.control ? { control: values.control } : {}),
      ...(values["holds-asks"] ? { holdsAsks: true } : {}),
      ...(values["accept-before-pause"] ? { acceptBeforePause: true } : {}),
      ...(deadline !== undefined ? { deadlines: { permission: deadline, question: deadline, accept: deadline } } : {}),
      env: io.env,
      exit: (code) => process.exit(code),
    })
    stopOnSignals(agent)
    return "serving"
  }
  io.err(usage(profile))
  return 2
}

const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const

function stopOnSignals(host: { exit(code: number): void }): void {
  for (const [signal, code] of Object.entries(SIGNALS)) process.once(signal, () => host.exit(code))
}

export function run(agent: string): void {
  try {
    const code = main(agent, process.argv.slice(2))
    if (code !== "serving") process.exitCode = code
  } catch (caught) {
    process.stderr.write(`${caught instanceof Error ? caught.message : String(caught)}\n`)
    process.exitCode = 2
  }
}
