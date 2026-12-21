import type {
  MoveExecutionResult,
  MovePlan,
  MoveRequest,
  OrcaScanResult
} from './migrator.mjs'

export type LastJobStatus = {
  jobId: string
  action: 'move' | 'restore'
  status: 'running' | 'completed' | 'error'
  step: string
  startedAt: number
  updatedAt?: number
  finishedAt?: number
  result?: MoveExecutionResult | { ok: true; backupId: string; restoredAt: number }
  error?: string
}

export type MoveTriggerResult = {
  mode: 'inline' | 'detached'
  jobId: string
  status: string
  message: string
  result?: MoveExecutionResult | { ok: true; backupId: string; restoredAt: number }
}

declare module 'orca' {
  interface PluginRequests {
    /** Scan Orca's profile-state.db and agent-session-domain.db for projects, chats, and backups. */
    'state.scan': {
      output: {
        state: OrcaScanResult
        lastJob: LastJobStatus | null
      }
    }
    /** Compute a dry-run migration plan and list every DB mutation without touching disk. */
    'move.preview': {
      input: { request: MoveRequest }
      output: { plan: MovePlan }
    }
    /** Execute a move (inline if Orca is stopped, or via detached safe restart runner if running). */
    'move.execute': {
      input: { request: MoveRequest; restartOrca?: boolean }
      output: MoveTriggerResult
    }
    /** Restore both Orca databases from a saved backup. */
    'backup.restore': {
      input: { backupId: string; restartOrca?: boolean }
      output: MoveTriggerResult
    }
    /** Dismiss the last completed/errored job banner. */
    'job.dismiss': {
      output: { ok: true }
    }
  }

  interface PluginPanelEvents {
    'state.updated': {
      state: OrcaScanResult
      lastJob: LastJobStatus | null
    }
  }
}
