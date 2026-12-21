import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, mkdtempSync, rmSync } from 'node:fs'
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

function formatSshError(sshTarget, detail) {
  const msg = String(detail || '').trim()
  if (/permission denied/i.test(msg)) {
    const userHint = sshTarget.includes('@') ? sshTarget : `<user>@${sshTarget}`
    return `${msg}. Configure key-based auth for non-interactive SSH (e.g. run "ssh-copy-id ${userHint}" in a terminal) or set the SSH username.`
  }
  return msg
}

function runSshStream(sshTarget, remoteCmd, inputSource, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', [...SSH_OPTS, sshTarget, remoteCmd], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const stdoutChunks = []
    const stderrChunks = []
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      reject(new Error(`SSH command timed out after ${Math.round(timeoutMs / 1000)}s`))
    }, timeoutMs)

    child.stdout.on('data', (d) => stdoutChunks.push(d))
    child.stderr.on('data', (d) => stderrChunks.push(d))
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code !== 0) {
        reject(new Error(formatSshError(sshTarget, stderr || stdout) || `SSH exited with code ${code}`))
        return
      }
      resolve(stdout)
    })

    if (typeof inputSource === 'string' || Buffer.isBuffer(inputSource)) {
      child.stdin.end(inputSource)
    } else if (inputSource && typeof inputSource.pipe === 'function') {
      inputSource.on('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          child.kill('SIGTERM')
        } catch {
          // ignore
        }
        reject(err)
      })
      inputSource.pipe(child.stdin)
    } else {
      child.stdin.end()
    }
  })
}

function getModuleBundleArchive() {
  const srcDir = dirname(fileURLToPath(import.meta.url))
  const files = ['profile-parts.mjs', 'migrator.mjs', 'bundle.mjs', 'detached-runner.mjs']
  return execFileSync('tar', ['-czf', '-', '-C', srcDir, ...files])
}

// Remote shell helper: locates Node >= 22 (with node:sqlite) or Orca's ELECTRON_RUN_AS_NODE=1 and runs a .mjs file
const REMOTE_RUN_NODE_SH = `
run_node_file() {
  for cand in "$(command -v node 2>/dev/null || true)" "$HOME/.local/bin/node" "/opt/homebrew/bin/node" "/usr/local/bin/node" "$HOME/.openclaw/tools/node/bin/node"; do
    if [ -n "$cand" ] && [ -x "$cand" ] && "$cand" -e "require('node:sqlite')" >/dev/null 2>&1; then
      "$cand" "$1"
      return $?
    fi
  done
  for app in "/Applications/Orca.app/Contents/MacOS/Orca" "/opt/Orca/orca-ide" "$HOME/.cache/orca/appimage"/*/*/orca-ide; do
    if [ -x "$app" ] && ELECTRON_RUN_AS_NODE=1 "$app" -e "require('node:sqlite')" >/dev/null 2>&1; then
      ELECTRON_RUN_AS_NODE=1 "$app" "$1"
      return $?
    fi
  done
  echo "No Node >=22 with node:sqlite or Orca binary found on remote host." >&2
  return 1
}
`

export async function inspectRemoteOrca(sshTargetRaw) {
  const sshTarget = validateSshTarget(sshTargetRaw)
  const modulesTar = getModuleBundleArchive()
  const remoteId = randomUUID().slice(0, 8)
  const remoteDir = `/tmp/orca-cm-${remoteId}`

  await runSshStream(
    sshTarget,
    `mkdir -p ${remoteDir} && tar -xzf - -C ${remoteDir}`,
    modulesTar,
    60_000
  )

  try {
    const script = `
set -e
${REMOTE_RUN_NODE_SH}
cd ${remoteDir}
cat > _inspect.mjs << 'ORCA_INSPECT_EOF'
import os from 'node:os';
import { scanOrcaState } from './migrator.mjs';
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
ORCA_INSPECT_EOF
run_node_file _inspect.mjs
`
    const out = await runSshStream(sshTarget, 'sh -s', script, 60_000)
    const parsed = JSON.parse(out.trim().split('\n').pop())
    return {
      sshTarget,
      ...parsed
    }
  } finally {
    await runSshStream(sshTarget, `rm -rf ${remoteDir}`, null, 15_000).catch(() => {})
  }
}

export async function pushChatOverSsh(orcaDataDir, options) {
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

  try {
    const exported = exportChatBundle(orcaDataDir, {
      sourceWorktreeId,
      sessionIds,
      outputPath: localBundle
    })

    const modulesTar = getModuleBundleArchive()
    await runSshStream(
      sshTarget,
      `mkdir -p ${remoteDir} && tar -xzf - -C ${remoteDir}`,
      modulesTar,
      60_000
    )

    await runSshStream(
      sshTarget,
      `cat > ${remoteDir}/bundle.orca-chat.tar.gz`,
      createReadStream(localBundle),
      600_000
    )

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
${REMOTE_RUN_NODE_SH}
cat > ${remoteDir}/job.json << 'ORCA_JOB_EOF'
${jobSpec}
ORCA_JOB_EOF
cd ${remoteDir}
cat > _push.mjs << 'ORCA_PUSH_EOF'
import { runJob } from './detached-runner.mjs';
const result = await runJob('./job.json');
console.log(JSON.stringify({ ok: true, result }));
ORCA_PUSH_EOF
run_node_file _push.mjs
`
    const out = await runSshStream(sshTarget, 'sh -s', remoteScript, 180_000)
    const parsed = JSON.parse(out.trim().split('\n').pop())

    return {
      ok: true,
      sshTarget,
      bundleSizeBytes: exported.sizeBytes,
      restartedOrca: Boolean(parsed.result?.restartedOrca),
      remoteResult: parsed.result
    }
  } finally {
    rmSync(tmpLocalDir, { recursive: true, force: true })
    await runSshStream(sshTarget, `rm -rf ${remoteDir}`, null, 15_000).catch(() => {})
  }
}
