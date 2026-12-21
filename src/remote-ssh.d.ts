import type { ImportBundleResult, RemoteHostInfo } from './bundle.mjs'
import type { WorkspaceSummary } from './migrator.mjs'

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
  staged: boolean
  remoteCommand?: string
  remoteResult?: ImportBundleResult
}

export function listTailscalePeers(): TailscalePeer[]
export function inspectRemoteOrca(sshTarget: string): RemoteScanResult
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
  }
): SshPushResult
