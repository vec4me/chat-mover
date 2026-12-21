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
  result?:
    | MoveExecutionResult
    | BatchMoveExecutionResult
    | ImportBundleResult
    | { ok: true; backupId: string; restoredAt: number }
  error?: string
}

export type StagedJobInfo = {
  jobId: string
  action: 'move' | 'batch-move' | 'restore' | 'import-bundle'
  summary: string
  jobPath: string
  command: string
  createdAt: number
}

export type MoveTriggerResult = {
  mode: 'inline' | 'staged'
  jobId: string
  status: 'completed' | 'staged'
  message: string
  stagedJob?: StagedJobInfo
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
        stagedJob: StagedJobInfo | null
      }
    }
    /** Compute a dry-run migration plan and list every DB mutation without touching disk. */
    'move.preview': {
      input: { request: MoveRequest }
      output: { plan: MovePlan }
    }
    /** Apply a move immediately when offline, or stage it with a portable apply command when Orca is running. */
    'move.execute': {
      input: { request: MoveRequest }
      output: MoveTriggerResult
    }
    /** Preview a batch move of multiple chats at once. */
    'move.previewBatch': {
      input: { requests: MoveRequest[] }
      output: { batch: BatchMovePlan }
    }
    /** Apply a batch move immediately when offline, or stage it when Orca is running. */
    'move.executeBatch': {
      input: { requests: MoveRequest[] }
      output: MoveTriggerResult
    }
    /** Restore both Orca databases from a saved backup (immediate when offline, staged when running). */
    'backup.restore': {
      input: { backupId: string }
      output: MoveTriggerResult
    }
    /** Dismiss the last completed/errored job banner. */
    'job.dismiss': {
      output: { ok: true }
    }
    /** Clear the currently staged pending job file. */
    'job.clearStaged': {
      output: { ok: true }
    }
    /** Export a chat workspace or session(s) as a portable `.orca-chat.tar.gz` bundle. */
    'bundle.export': {
      input: { sourceWorktreeId: string; sessionIds?: string[]; outputPath?: string }
      output: ExportBundleResult
    }
    /** List `.orca-chat.tar.gz` bundles in Downloads and Desktop. */
    'bundle.listLocal': {
      output: { files: LocalBundleFile[] }
    }
    /** Inspect a `.orca-chat.tar.gz` bundle manifest without modifying Orca. */
    'bundle.inspect': {
      input: { bundlePath: string }
      output: { ok: true; bundlePath: string; manifest: ChatBundleManifest }
    }
    /** Import a `.orca-chat.tar.gz` bundle into a project on this computer. */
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
    /** List Tailscale peers available as quick SSH targets. */
    'remote.peers': {
      output: { peers: TailscalePeer[] }
    }
    /** Inspect a remote computer's Orca projects over SSH. */
    'remote.inspect': {
      input: { sshTarget: string }
      output: RemoteScanResult
    }
    /** Export a local chat and push/import it directly onto a remote computer over SSH. */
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

  interface PluginPanelEvents {
    'state.updated': {
      state: OrcaScanResult
      lastJob: LastJobStatus | null
      stagedJob: StagedJobInfo | null
    }
  }
}
