import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportChatBundle } from './bundle.mjs'

function validateSshTarget(target) {
  const s = String(target ?? '').trim()
  if (!s || s.startsWith('-')) {
    throw new Error('Invalid SSH target host.')
  }
  if (/[\s;&|`$<>\\]/.test(s)) {
    throw new Error('SSH target contains unsupported characters.')
  }
  return s
}

function findTailscaleBin() {
  const candidates = [
    'tailscale',
    join(homedir(), '.local', 'bin', 'tailscale'),
    '/opt/homebrew/bin/tailscale',
    '/usr/local/bin/tailscale',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
  ]
  for (const bin of candidates) {
    try {
      const res = spawnSync(bin, ['version'], { stdio: 'ignore', timeout: 2000 })
      if (res.status === 0) return bin
    } catch {
      // continue
    }
  }
  return null
}

export function listTailscalePeers() {
  const bin = findTailscaleBin()
  if (!bin) return []
  try {
    const raw = execFileSync(bin, ['status', '--json'], {
      encoding: 'utf8',
      timeout: 4000
    })
    const parsed = JSON.parse(raw)
    const peers = []
    for (const p of Object.values(parsed?.Peer ?? {})) {
      if (!p || typeof p !== 'object') continue
      const hostName = String(p.HostName || '')
      const dnsName = String(p.DNSName || '').replace(/\.$/, '')
      if (!hostName && !dnsName) continue
      peers.push({
        hostName: hostName || dnsName.split('.')[0],
        dnsName: dnsName || hostName,
        os: String(p.OS || 'unknown'),
        online: Boolean(p.Online),
        ips: Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : []
      })
    }
    return peers.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1
      return a.hostName.localeCompare(b.hostName)
    })
  } catch {
    return []
  }
}

const SSH_OPTS = [
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=8',
  '-o',
  'StrictHostKeyChecking=accept-new'
]

function runSsh(sshTarget, remoteScript) {
  const res = spawnSync('ssh', [...SSH_OPTS, sshTarget, 'sh', '-s'], {
    input: remoteScript,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 25 * 1024 * 1024
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim()
    throw new Error(detail || `SSH command exited with code ${res.status}`)
  }
  return res.stdout
}

function getModuleBundleArchive() {
  const srcDir = dirname(fileURLToPath(import.meta.url))
  const files = ['profile-parts.mjs', 'migrator.mjs', 'bundle.mjs', 'detached-runner.mjs']
  return execFileSync('tar', ['-czf', '-', '-C', srcDir, ...files])
}

// Remote shell helper: locates Node >= 22 (with node:sqlite) or Orca's ELECTRON_RUN_AS_NODE=1
const REMOTE_FIND_NODE_SH = `
find_node() {
  for cand in "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node" "$HOME/.openclaw/tools/node/bin/node"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      if "$cand" -e "require('node:sqlite')" >/dev/null 2>&1; then
        echo "$cand"
        return 0
      fi
    fi
  done
  if [ -x "/Applications/Orca.app/Contents/MacOS/Orca" ]; then
    echo "ELECTRON_RUN_AS_NODE=1 /Applications/Orca.app/Contents/MacOS/Orca"
    return 0
  fi
  return 1
}
`

export function inspectRemoteOrca(sshTargetRaw) {
  const sshTarget = validateSshTarget(sshTargetRaw)
  const modulesTar = getModuleBundleArchive()
  const remoteId = randomUUID().slice(0, 8)
  const remoteDir = `/tmp/orca-cm-${remoteId}`

  const uploadRes = spawnSync(
    'ssh',
    [...SSH_OPTS, sshTarget, `mkdir -p ${remoteDir} && tar -xzf - -C ${remoteDir}`],
    { input: modulesTar, encoding: 'utf8', timeout: 30_000 }
  )
  if (uploadRes.error) throw uploadRes.error
  if (uploadRes.status !== 0) {
    throw new Error((uploadRes.stderr || uploadRes.stdout || 'SSH upload failed').trim())
  }

  try {
    const script = `
set -e
${REMOTE_FIND_NODE_SH}
NODE_CMD=$(find_node) || { echo "No Node >=22 with node:sqlite or Orca binary found on remote host." >&2; exit 1; }
cd ${remoteDir}
eval "$NODE_CMD" -e '
import("./migrator.mjs").then(async ({ scanOrcaState }) => {
  const os = await import("node:os");
  const scan = scanOrcaState();
  console.log(JSON.stringify({
    hostname: os.hostname(),
    platform: process.platform,
    dataDir: scan.dataDir,
    profileId: scan.profileId,
    orcaRunning: scan.orcaRunning,
    projects: scan.projects,
    workspaces: scan.workspaces
  }));
}).catch(err => { console.error(err.message); process.exit(1); });
'
`
    const out = runSsh(sshTarget, script)
    const parsed = JSON.parse(out.trim().split('\n').pop())
    return {
      sshTarget,
      ...parsed
    }
  } finally {
    spawnSync('ssh', [...SSH_OPTS, sshTarget, `rm -rf ${remoteDir}`], {
      stdio: 'ignore',
      timeout: 10_000
    })
  }
}

export function pushChatOverSsh(orcaDataDir, options) {
  const {
    sshTarget: sshTargetRaw,
    sourceWorktreeId,
    sessionIds,
    targetRepoId,
    targetWorktreeId,
    newDisplayName,
    importAsCopy = false
  } = options

  const sshTarget = validateSshTarget(sshTargetRaw)
  const tmpLocalDir = mkdtempSync(join(tmpdir(), 'orca-ssh-push-'))
  const localBundle = join(tmpLocalDir, 'chat-bundle.orca-chat.tar.gz')
  const remoteId = randomUUID().slice(0, 8)
  const remoteDir = `/tmp/orca-cm-${remoteId}`
  let keepRemoteDir = false

  try {
    const exported = exportChatBundle(orcaDataDir, {
      sourceWorktreeId,
      sessionIds,
      outputPath: localBundle
    })

    const modulesTar = getModuleBundleArchive()
    const uploadMod = spawnSync(
      'ssh',
      [...SSH_OPTS, sshTarget, `mkdir -p ${remoteDir} && tar -xzf - -C ${remoteDir}`],
      { input: modulesTar, encoding: 'utf8', timeout: 30_000 }
    )
    if (uploadMod.error) throw uploadMod.error
    if (uploadMod.status !== 0) {
      throw new Error((uploadMod.stderr || uploadMod.stdout || 'SSH upload failed').trim())
    }

    const bundleBytes = readFileSync(localBundle)
    const uploadBundle = spawnSync(
      'ssh',
      [...SSH_OPTS, sshTarget, `cat > ${remoteDir}/bundle.orca-chat.tar.gz`],
      { input: bundleBytes, encoding: 'utf8', timeout: 120_000 }
    )
    if (uploadBundle.error) throw uploadBundle.error
    if (uploadBundle.status !== 0) {
      throw new Error(
        (uploadBundle.stderr || uploadBundle.stdout || 'Failed uploading bundle over SSH').trim()
      )
    }

    const jobSpec = JSON.stringify({
      jobId: `ssh-${remoteId}`,
      action: 'import-bundle',
      bundlePath: `${remoteDir}/bundle.orca-chat.tar.gz`,
      statusPath: `${remoteDir}/status.json`,
      importOptions: {
        targetRepoId,
        targetWorktreeId,
        newDisplayName,
        importAsCopy
      }
    })

    const remoteScript = `
set -e
${REMOTE_FIND_NODE_SH}
NODE_CMD=$(find_node) || { echo "No Node >=22 with node:sqlite or Orca binary found on remote host." >&2; exit 1; }
cat > ${remoteDir}/job.json << 'ORCA_JOB_EOF'
${jobSpec}
ORCA_JOB_EOF
cd ${remoteDir}
eval "$NODE_CMD" -e '
import { scanOrcaState } from "./migrator.mjs";
import { runJob } from "./detached-runner.mjs";
const scan = scanOrcaState();
if (scan.orcaRunning) {
  console.log(JSON.stringify({ staged: true, pids: scan.orcaPids }));
  process.exit(0);
}
const result = await runJob("./job.json");
console.log(JSON.stringify({ staged: false, result }));
'
`
    const out = runSsh(sshTarget, remoteScript)
    const parsed = JSON.parse(out.trim().split('\n').pop())
    if (parsed.staged) {
      keepRemoteDir = true
      return {
        ok: true,
        sshTarget,
        bundleSizeBytes: exported.sizeBytes,
        staged: true,
        remoteCommand: `node ${remoteDir}/detached-runner.mjs ${remoteDir}/job.json`
      }
    }

    return {
      ok: true,
      sshTarget,
      bundleSizeBytes: exported.sizeBytes,
      staged: false,
      remoteResult: parsed.result
    }
  } finally {
    rmSync(tmpLocalDir, { recursive: true, force: true })
    if (!keepRemoteDir) {
      spawnSync('ssh', [...SSH_OPTS, sshTarget, `rm -rf ${remoteDir}`], {
        stdio: 'ignore',
        timeout: 10_000
      })
    }
  }
}
