#!/usr/bin/env node
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
const log = process.env.TAP_LOG
const real = process.env.TAP_REAL
const write = (dir, line) => appendFileSync(log, JSON.stringify({ dir, argv: process.argv.slice(2), line }) + "\n")
const child = spawn(real, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] })
createInterface({ input: process.stdin }).on("line", (l) => { write("in", l); child.stdin.write(l + "\n") })
process.stdin.on("end", () => child.stdin.end())
createInterface({ input: child.stdout }).on("line", (l) => { write("out", l); process.stdout.write(l + "\n") })
child.on("exit", (code) => process.exit(code ?? 0))
