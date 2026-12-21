/*
 * Lifetime Ownership Tree (_runner.mjs detached process entry)
 * - _runner.mjs (CLI process)
 *   -> reads process.argv[2] (job.json path)
 *   -> runner.mjs: runJob(jobPath)
 *      -> sqlite.mjs: lock check, backup, transaction, verify, restore
 *      -> transfer.mjs: bundle read + import
 *      -> child_process: spawns "orca open" detached before process exit
 */
import { runJob } from "./runner.mjs"

const jobPath = process.argv[2]
if (!jobPath) {
   console.error("Usage: node src/_runner.mjs <job.json>")
   process.exit(1)
}
runJob(jobPath)
   .then((result) => {
      console.log("Chat Mover completed cleanly:", JSON.stringify(result.backupId ?? result))
   })
   .catch((err) => {
      console.error("Chat Mover failed:", err instanceof Error ? err.message : String(err))
      process.exit(1)
   })
