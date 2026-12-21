import type {
  ChatBundleManifest,
  ExportBundleResult,
  ImportBundleResult,
  LocalBundleFile
} from './bundle.mjs'
import type {
  BatchMoveExecutionResult,
  BatchMovePlan,
  MoveExecutionResult,
  MovePlan,
  MoveRequest,
  OrcaScanResult
} from './migrator.mjs'
import type { RemoteScanResult, SshPushResult, TailscalePeer } from './remote-ssh.mjs'

export type LastJobStatus = {
  jobId: string
  action: 'move' | 'batch-move' | 'restore' | 'import-bundle'
  status: 'running' | 'completed' | 'error'
  step: string
  startedAt: number
  updatedAt?: number
  finishedAt?: number
  restartedOrca?: boolean
  result?:
    | MoveExecutionResult
    | BatchMoveExecutionResult
    | ImportBundleResult
    | { ok: true; backupId: string; restoredAt: number }
  error?: string
}

export type MoveTriggerResult = {
  mode: 'inline' | 'detached'
  jobId: string
  status: 'completed' | 'stopping-orca'
  message: string
  result?:
    | MoveExecutionResult
    | BatchMoveExecutionResult
    | ImportBundleResult
    | { ok: true; backupId: string; restoredAt: number }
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
    /** Apply a move immediately when offline, or restart Orca cleanly via portable detached runner when live. */
    'move.execute': {
      input: { request: MoveRequest }
      output: MoveTriggerResult
    }
    /** Preview a batch move of multiple chats at once. */
    'move.previewBatch': {
      input: { requests: MoveRequest[] }
      output: { batch: BatchMovePlan }
    }
    /** Apply a batch move immediately when offline, or restart Orca cleanly when live. */
    'move.executeBatch': {
      input: { requests: MoveRequest[] }
      output: MoveTriggerResult
    }
    /** Restore both Orca databases from a saved backup. */
    'backup.restore': {
      input: { backupId: string }
      output: MoveTriggerResult
    }
    /** Delete a single saved backup folder. */
    'backup.delete': {
      input: { backupId: string }
      output: { ok: true; deletedId: string }
    }
    /** Keep only the newest `keepCount` backups (default 10). */
    'backup.prune': {
      input: { keepCount?: number }
      output: { ok: true; deletedIds: string[]; deletedCount: number; remainingCount: number }
    }
    /** Dismiss the last completed/errored job banner. */
    'job.dismiss': {
      output: { ok: true }
    }
    /** Export a chat workspace or session(s) as a portable `.orca-chat.tar.gz` bundle. */
    'bundle.export': {
      input: { sourceWorktreeId: string; sessionIds?: string[]; outputPath?: string }
      output: ExportBundleResult
    }
    /** List `.orca-chat.tar.gz` bundles in Downloads/Desktop. */
    'bundle.listLocal': {
      output: { files: LocalBundleFile[] }
    }
    /** Inspect a `.orca-chat.tar.gz` bundle manifest without modifying Orca. */
    'bundle.inspect': {
      input: { bundlePath: string }
      output: { ok: true; bundlePath: string; manifest: ChatBundleManifest }
    }
    /** Import a portable `.orca-chat.tar.gz` bundle into a project on this computer. */
    'bundle.import': {
      input: {
        bundlePath: string
        targetRepoId: string
        targetWorktreeId?: string
        newDisplayName?: string
        importAsCopy?: boolean
      }
      output: MoveTriggerResult
    }
    /** Discover online Tailscale peers for one-click cross-computer transfers. */
    'remote.peers': {
      output: { peers: TailscalePeer[] }
    }
    /** Inspect remote Orca projects and running status over SSH. */
    'remote.inspect': {
      input: { sshTarget: string }
      output: RemoteScanResult
    }
    /** Export, upload, backup, import, and restart remote Orca over SSH in one click. */
    'remote.push': {
      input: {
        sshTarget: string
        sourceWorktreeId: string
        sessionIds?: string[]
        targetRepoId: string
        targetWorktreeId?: string
        newDisplayName?: string
        importAsCopy?: boolean
      }
      output: SshPushResult
    }
  }

  interface PluginEvents {
    'state.updated': {
      state: OrcaScanResult
      lastJob: LastJobStatus | null
    }
  }
}
