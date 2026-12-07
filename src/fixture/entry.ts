import { readFileSync } from "node:fs"
import { connect } from "node:net"
import { Peer } from "../engine/jsonrpc.js"
import { startMock } from "./mock.js"
import { runCli } from "./cli.js"
import { AgentMode } from "./script.js"

const config = JSON.parse(readFileSync(process.argv[2]!, "utf8"))
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, config.env)
const socket = connect(config.socket)
const control = new Peer(socket, socket)

if (config.mode === AgentMode.Mock) startMock(config.agent, control, config.endpoint)
else {
  await runCli(config.executable, config.env, control, config.server, config.agent)
  socket.end()
  process.stdin.destroy()
}
