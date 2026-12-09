#!/usr/bin/env node
import { Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk/unstable'
import { BoatAcpServer } from './boat-acp.mjs'

async function main() {
  const server = new BoatAcpServer()
  const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
  const connection = server.app().connect(stream)
  try {
    await connection.closed
  } finally {
    server.close()
  }
}

main().catch(err => {
  process.stderr.write(`[boat-acp] fatal: ${err?.stack || err?.message || err}\n`)
  process.exitCode = 1
})
