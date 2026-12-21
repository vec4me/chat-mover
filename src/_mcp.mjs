/*
 * Lifetime Ownership Tree
 *
 * chat-mover MCP stdio process (_mcp.mjs)
 *  +-- owns readline line-by-line reader over process.stdin
 *  +-- sequentially dispatches JSON-RPC 2.0 lines via handleMcpLine (mcp.mjs)
 *  +-- writes newline-delimited JSON-RPC 2.0 responses to process.stdout
 *  +-- when mutating SQLite while Orca is running, spawns detached _runner.mjs child and unrefs it
 *  +-- exits cleanly when stdin closes and the async loop finishes
 */
import { createInterface } from "node:readline"
import { handleMcpLine } from "./mcp.mjs"

async function main() {
   const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
   for await (const line of rl) {
      try {
         const response = await handleMcpLine(line)
         if (response) {
            process.stdout.write(`${JSON.stringify(response)}\n`)
         }
      } catch (err) {
         const msg = err instanceof Error ? err.message : String(err)
         process.stderr.write(`chat-mover MCP error: ${msg}\n`)
      }
   }
}

main()
