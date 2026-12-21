/*
 * Lifetime Ownership Tree (_worker.ts plugin worker entry)
 * - Orca plugin host (Node worker process)
 *   -> _worker.ts: activate(orca)
 *      -> handlers.ts: registerHandlers(orca)
 *         -> sqlite.mjs: profile-state.db & agent-session-domain.db scans, plans, backups
 *         -> transfer.mjs: bundle export/inspect/import & async SSH subprocesses
 *         -> _runner.mjs: detached child process spawned when Orca is live
 */
import type { OrcaWorkerApi } from "orca/worker"
import { registerHandlers } from "./handlers"

export default function activate(orca: OrcaWorkerApi): void {
   registerHandlers(orca)
}
