import type { DatabaseSync } from "node:sqlite"

export type SessionSummary = {
   sessionId: string
   workspaceId: string
   provider: string
   conversationName: string
   createdAt: number
   updatedAt: number
   isLive: boolean
   lastPrompt: string
   itemCount: number
}

export type WorkspaceSummary = {
   worktreeId: string
   repoId: string
   repoName: string
   repoKind: "folder" | "git"
   repoHidden: boolean
   displayName: string
   isMainWorktree: boolean
   isFolderInstance: boolean
   instanceId: string | null
   path: string
   hostId: string
   workspaceStatus: string | null
   tabCount: number
   sessions: SessionSummary[]
   isLive: boolean
   lastActivityAt: number
}

export type ProjectSummary = {
   id: string
   projectId: string
   displayName: string
   path: string
   kind: "folder" | "git"
   hidden: boolean
   hostId: string
   setupId: string
   workspaceCount: number
   chatCount: number
}

export type BackupInfo = {
   id: string
   createdAt: number
   summary: string
   sourceWorktreeId: string | null
   targetWorktreeId: string | null
}

export type OrcaScanResult = {
   dataDir: string
   profileId: string
   orcaRunning: boolean
   orcaPids: number[]
   orcaRole?: string | null
   projects: ProjectSummary[]
   workspaces: WorkspaceSummary[]
   backups: BackupInfo[]
}

export type MoveRequest = {
   mode?: "workspace" | "sessions"
   sourceWorktreeId: string
   sessionIds?: string[]
   targetRepoId: string
   targetWorktreeId?: string
   newDisplayName?: string
   cleanupEmptySource?: boolean
}

export type MovePlan = {
   effectiveMode: "workspace" | "sessions"
   sourceWorktreeId: string
   targetWorktreeId: string
   targetInstanceId: string | null
   targetRepoId: string
   targetRepoName: string
   targetRepoPath: string
   targetHostId: string
   targetSetupId: string
   sourceRepoId: string | null
   sourceRepoName: string | null
   isSourceMain: boolean
   willCreateNewWorkspace: boolean
   willCleanupSourceWorkspace: boolean
   displayName: string
   sessionIds: string[]
   warnings: string[]
   dbOperations: string[]
   summary: string
}

export type MoveExecutionResult = {
   ok: true
   backupId: string
   backupDir: string
   plan: MovePlan
}

export type BatchMovePlan = {
   plans: MovePlan[]
   totalChats: number
   totalSessions: number
   warnings: string[]
   dbOperations: string[]
   summary: string
}

export type BatchMoveExecutionResult = {
   ok: true
   backupId: string
   backupDir: string
   batch: BatchMovePlan
}

export type DomainReadResult = {
   domain: string
   value: unknown
   domainVersion: number
   revision: number
   updatedAt: number
   isParted: boolean
}

export const FOLDER_WORKSPACE_SEP: string
export function sha256Text(text: string): string
export function splitObjectToParts(value: unknown, depth: number): Array<{ path: string[]; key: string; payload: string }>
export function reconstructFromParts(parts: Array<{ path?: string[]; key?: string; part_key?: string; payload: string }>): string
export function getProfileRevision(db: DatabaseSync): number
export function readDomain(db: DatabaseSync, domain: string): DomainReadResult | undefined
export function writeDomain(db: DatabaseSync, domain: string, value: unknown, nextRevision: number, now: number): void
export function setProfileRevision(db: DatabaseSync, nextRevision: number): void
export function verifyProfileStateDb(db: DatabaseSync): void
export function defaultOrcaDataDir(): string
export function resolveOrcaPaths(orcaDataDir?: string): {
   dataDir: string
   profileId: string
   profileDir: string
   profileStateDbPath: string
   agentSessionDbPath: string
   lockPath: string
   runtimeJsonPath: string
   backupsDir: string
}
export function splitWorktreeId(worktreeId: string): {
   repoId: string
   path: string
   instanceId: string | null
   isFolderInstance: boolean
} | null
export function isProcessAlive(pid: number): boolean
export function detectRunningOrca(paths: ReturnType<typeof resolveOrcaPaths>): {
   running: boolean
   pids: number[]
   role: string | null
}
export function copySqliteWithSidecars(srcDbPath: string, destDir: string, baseName: string): void
export function restoreSqliteWithSidecars(backupDir: string, destDbPath: string, baseName: string): void
export function scanOrcaState(orcaDataDir?: string): OrcaScanResult
export function previewMove(orcaDataDir: string | undefined, request: MoveRequest): MovePlan
export function previewBatchMove(orcaDataDir: string | undefined, requests: MoveRequest[]): BatchMovePlan
export function applyMovePlan(
   orcaDataDir: string | undefined,
   request: MoveRequest,
   options?: { allowWhileRunning?: boolean }
): MoveExecutionResult
export function applyBatchMovePlan(
   orcaDataDir: string | undefined,
   requests: MoveRequest[],
   options?: { allowWhileRunning?: boolean }
): BatchMoveExecutionResult
export function restoreBackup(
   orcaDataDir: string | undefined,
   backupId: string,
   options?: { allowWhileRunning?: boolean }
): { ok: true; backupId: string; restoredAt: number }
export function deleteBackup(
   orcaDataDir: string | undefined,
   backupId: string
): { ok: true; deletedId: string }
export function pruneBackups(
   orcaDataDir: string | undefined,
   keepCount?: number
): { ok: true; deletedIds: string[]; deletedCount: number; remainingCount: number }
export function removeLocalSource(
   orcaDataDir: string | undefined,
   spec: {
      sourceWorktreeId: string
      sessionIds?: string[]
      summary?: string
      remoteTargetWorktreeId?: string | null
   },
   options?: { allowWhileRunning?: boolean }
): {
   ok: true
   backupId: string
   backupDir: string
   removedWorkspace: boolean
   removedSessionIds: string[]
}
