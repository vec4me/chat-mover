import type { ProjectSummary, WorkspaceSummary } from "./sqlite.mjs"

export type BundleSessionMeta = {
   sessionId: string
   agyHash: string
   provider: string
   nativeId: string | null
   conversationName: string
   itemCount: number
   hasAgyFiles: boolean
   hasScratchFiles: boolean
   hasProviderTranscript: boolean
}

export type ChatBundleManifest = {
   format: "orca-chat-bundle-v1"
   exportedAt: number
   sourceMachine: {
      hostname: string
      platform: string
      homeDir: string
      dataDir: string
      profileId: string
   }
   workspace: {
      sourceWorktreeId: string
      displayName: string
      comment: string
      workspaceStatus: string
      repoName: string
      repoKind: "folder" | "git"
      repoPath: string
   }
   tabs: {
      unifiedTabs: unknown[]
      tabGroups: unknown[]
      tabGroupLayouts: unknown
   }
   sessions: BundleSessionMeta[]
   integrity?: {
      algorithm: "sha256"
      sessionDbSha256: string
      files: Record<string, string>
   }
}

export type ExportBundleResult = {
   ok: true
   bundlePath: string
   sizeBytes: number
   manifest: ChatBundleManifest
}

export type LocalBundleFile = {
   path: string
   name: string
   sizeBytes: number
   mtimeMs: number
}

export type ImportBundleResult = {
   ok: true
   backupId: string
   backupDir: string
   targetRepoId: string
   targetRepoName: string
   targetWorktreeId: string
   displayName: string
   importedSessionIds: string[]
   sourceMachine: string | null
}

export type RemoteHostInfo = {
   sshTarget: string
   hostname: string
   platform: string
   dataDir: string
   profileId: string
   orcaRunning: boolean
   projects: ProjectSummary[]
}

export type TailscalePeer = {
   hostName: string
   dnsName: string
   os: string
   online: boolean
   ips: string[]
}

export type RemoteScanResult = RemoteHostInfo & {
   workspaces: WorkspaceSummary[]
}

export type SshPushResult = {
   ok: true
   sshTarget: string
   bundleSizeBytes: number
   restartedOrca: boolean
   verifiedRemote?: boolean
   verification?: {
      verified: boolean
      targetWorktreeId: string
      verifiedSessions: number
      totalVerifiedItems: number
   }
   localRemoved?: boolean
   localBackupId?: string | null
   queuedLocalRemoval?: boolean
   localJobId?: string
   displayName?: string
   remoteResult: ImportBundleResult
}

export function agySessionDirHash(sessionId: string): string
export function defaultBundleOutputPath(displayName: string): string
export function listLocalBundleFiles(): LocalBundleFile[]
export function exportChatBundle(
   orcaDataDir: string | undefined,
   options: {
      sourceWorktreeId: string
      sessionIds?: string[]
      outputPath?: string
   }
): ExportBundleResult
export function inspectChatBundle(bundlePath: string): {
   ok: true
   bundlePath: string
   manifest: ChatBundleManifest
}
export function importChatBundle(
   orcaDataDir: string | undefined,
   options: {
      bundlePath: string
      targetRepoId: string
      targetWorktreeId?: string
      newDisplayName?: string
      importAsCopy?: boolean
      allowWhileRunning?: boolean
   }
): ImportBundleResult
export function listTailscalePeers(): TailscalePeer[]
export function listConfiguredSshHosts(sshConfigPath?: string): string[]
export function discoverRemoteTargets(sshConfigPath?: string): string[]
export function inspectRemoteOrca(sshTarget: string): Promise<RemoteScanResult>
export function pushChatOverSsh(
   orcaDataDir: string | undefined,
   options: {
      sshTarget: string
      sourceWorktreeId: string
      sessionIds?: string[]
      targetRepoId: string
      targetWorktreeId?: string
      newDisplayName?: string
      importAsCopy?: boolean
      keepSource?: boolean
      removeSource?: boolean
      removeLocalInline?: boolean
   }
): Promise<SshPushResult>
