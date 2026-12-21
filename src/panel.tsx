import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Collapsible,
  derived,
  EmptyState,
  Field,
  Heading,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type { MovePlan, OrcaScanResult, ProjectSummary, WorkspaceSummary } from './migrator.mjs'
import type { LastJobStatus } from './protocol'

const scanAtom = atom<OrcaScanResult | null>(null)
const lastJobAtom = atom<LastJobStatus | null>(null)
const loadingAtom = atom<boolean>(true)
const errorAtom = atom<string | null>(null)
const busyActionAtom = atom<string | null>(null)

const activeTabAtom = atom<'move' | 'backups'>('tab', 'move', { persist: 'plugin' })
const searchAtom = atom<string>('search', '', { persist: 'plugin' })
const showHiddenProjectsAtom = atom<boolean>('showHiddenProjects', false, { persist: 'plugin' })

const selectedWorktreeIdAtom = atom<string | null>(null)
const selectedSessionModeAtom = atom<string>('__workspace__')
const targetRepoIdAtom = atom<string>('')
const targetWorktreeIdAtom = atom<string>('__new__')
const customNameAtom = atom<string>('')
const confirmMoveAtom = atom<boolean>(false)
const confirmRestoreIdAtom = atom<string | null>(null)

const previewPlanAtom = atom<MovePlan | null>(null)
const previewErrorAtom = atom<string | null>(null)
const previewLoadingAtom = atom<boolean>(false)
const noticeMessageAtom = atom<string | null>(null)

const visibleProjects = derived<ProjectSummary[]>(() => {
  const scan = read(scanAtom)
  if (!scan) return []
  const showHidden = read(showHiddenProjectsAtom)
  return scan.projects.filter((p) => showHidden || !p.hidden)
})

const filteredWorkspaces = derived<WorkspaceSummary[]>(() => {
  const scan = read(scanAtom)
  if (!scan) return []
  const showHidden = read(showHiddenProjectsAtom)
  const query = read(searchAtom).trim().toLowerCase()
  return scan.workspaces.filter((ws) => {
    if (!showHidden && ws.repoHidden) return false
    if (!query) return true
    const haystack = [
      ws.displayName,
      ws.repoName,
      ...ws.sessions.map((s) => `${s.conversationName} ${s.provider} ${s.lastPrompt}`)
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(query)
  })
})

const selectedWorkspace = derived<WorkspaceSummary | null>(() => {
  const scan = read(scanAtom)
  const wid = read(selectedWorktreeIdAtom)
  if (!scan || !wid) return null
  return scan.workspaces.find((w) => w.worktreeId === wid) ?? null
})

function syncDefaultsAfterScan(scan: OrcaScanResult): void {
  const showHidden = read(showHiddenProjectsAtom)
  const workspaces = scan.workspaces.filter((w) => showHidden || !w.repoHidden)
  const currentWid = read(selectedWorktreeIdAtom)
  const stillExists = currentWid && scan.workspaces.some((w) => w.worktreeId === currentWid)
  const chosenWs = stillExists
    ? scan.workspaces.find((w) => w.worktreeId === currentWid)!
    : (workspaces.find((w) => w.sessions.length > 0) ?? workspaces[0] ?? null)

  set(selectedWorktreeIdAtom, chosenWs ? chosenWs.worktreeId : null)
  set(selectedSessionModeAtom, '__workspace__')
  set(customNameAtom, chosenWs ? chosenWs.displayName : '')

  const visibleProj = scan.projects.filter((p) => showHidden || !p.hidden)
  const currentTarget = read(targetRepoIdAtom)
  const validTarget = visibleProj.some((p) => p.id === currentTarget)
  if (!validTarget || (chosenWs && currentTarget === chosenWs.repoId && !chosenWs.isMainWorktree)) {
    const other =
      visibleProj.find((p) => !chosenWs || p.id !== chosenWs.repoId) ?? visibleProj[0] ?? null
    set(targetRepoIdAtom, other ? other.id : '')
  }
  set(targetWorktreeIdAtom, '__new__')
  set(confirmMoveAtom, false)
}

function buildMoveRequest() {
  const ws = read(selectedWorkspace)
  const targetRepoId = read(targetRepoIdAtom)
  if (!ws || !targetRepoId) return null
  const sessionMode = read(selectedSessionModeAtom)
  const targetWt = read(targetWorktreeIdAtom)
  const customName = read(customNameAtom).trim()

  if (sessionMode === '__workspace__' && targetWt === '__new__') {
    return {
      mode: 'workspace' as const,
      sourceWorktreeId: ws.worktreeId,
      targetRepoId,
      ...(customName ? { newDisplayName: customName } : {})
    }
  }

  const sessionIds =
    sessionMode === '__workspace__'
      ? ws.sessions.map((s) => s.sessionId)
      : [sessionMode]

  return {
    mode: 'sessions' as const,
    sourceWorktreeId: ws.worktreeId,
    sessionIds,
    targetRepoId,
    ...(targetWt && targetWt !== '__new__' ? { targetWorktreeId: targetWt } : {}),
    ...(customName ? { newDisplayName: customName } : {})
  }
}

async function refreshPreview(): Promise<void> {
  const req = buildMoveRequest()
  if (!req) {
    set(previewPlanAtom, null)
    set(previewErrorAtom, null)
    return
  }
  set(previewLoadingAtom, true)
  set(previewErrorAtom, null)
  try {
    const res = await plugin.request('move.preview', { request: req })
    set(previewPlanAtom, res.plan)
  } catch (err) {
    set(previewPlanAtom, null)
    set(previewErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(previewLoadingAtom, false)
  }
}

async function refreshState(): Promise<void> {
  set(loadingAtom, true)
  set(errorAtom, null)
  try {
    const res = await plugin.request('state.scan')
    set(scanAtom, res.state)
    set(lastJobAtom, res.lastJob)
    syncDefaultsAfterScan(res.state)
    await refreshPreview()
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(loadingAtom, false)
  }
}

function selectWorkspace(ws: WorkspaceSummary): void {
  set(selectedWorktreeIdAtom, ws.worktreeId)
  set(selectedSessionModeAtom, '__workspace__')
  set(customNameAtom, ws.displayName)
  set(confirmMoveAtom, false)
  set(noticeMessageAtom, null)

  const scan = read(scanAtom)
  if (scan && read(targetRepoIdAtom) === ws.repoId && !ws.isMainWorktree) {
    const projects = read(visibleProjects)
    const other = projects.find((p) => p.id !== ws.repoId)
    if (other) {
      set(targetRepoIdAtom, other.id)
      set(targetWorktreeIdAtom, other.kind === 'git' ? `${other.id}::${other.path}` : '__new__')
    }
  }
  void refreshPreview()
}

function selectTargetProject(repoId: string): void {
  set(targetRepoIdAtom, repoId)
  set(confirmMoveAtom, false)
  set(noticeMessageAtom, null)
  const scan = read(scanAtom)
  const proj = scan?.projects.find((p) => p.id === repoId)
  if (proj?.kind === 'git') {
    const ws = scan?.workspaces.find((w) => w.repoId === repoId)
    set(targetWorktreeIdAtom, ws?.worktreeId ?? `${proj.id}::${proj.path}`)
  } else {
    set(targetWorktreeIdAtom, '__new__')
  }
  void refreshPreview()
}

async function executeMove(): Promise<void> {
  const req = buildMoveRequest()
  if (!req) return
  set(busyActionAtom, 'Moving chat...')
  set(errorAtom, null)
  set(noticeMessageAtom, null)
  try {
    const res = await plugin.request('move.execute', { request: req, restartOrca: true })
    set(confirmMoveAtom, false)
    set(noticeMessageAtom, res.message)
    if (res.mode === 'inline') {
      await refreshState()
    }
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function executeRestore(backupId: string): Promise<void> {
  set(busyActionAtom, 'Restoring backup...')
  set(errorAtom, null)
  set(noticeMessageAtom, null)
  try {
    const res = await plugin.request('backup.restore', { backupId, restartOrca: true })
    set(confirmRestoreIdAtom, null)
    set(noticeMessageAtom, res.message)
    if (res.mode === 'inline') {
      await refreshState()
    }
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyActionAtom, null)
  }
}

async function dismissLastJob(): Promise<void> {
  set(lastJobAtom, null)
  await plugin.request('job.dismiss')
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('state.updated', (payload) => {
      set(scanAtom, payload.state)
      set(lastJobAtom, payload.lastJob)
      syncDefaultsAfterScan(payload.state)
      void refreshPreview()
    })
  )
  void refreshState()
}

export default function Panel() {
  const loading = read(loadingAtom)
  const scan = read(scanAtom)
  const lastJob = read(lastJobAtom)
  const error = read(errorAtom)
  const busy = read(busyActionAtom)
  const notice = read(noticeMessageAtom)
  const activeTab = read(activeTabAtom)
  const showHidden = read(showHiddenProjectsAtom)
  const search = read(searchAtom)

  const workspaces = read(filteredWorkspaces)
  const projects = read(visibleProjects)
  const currentWs = read(selectedWorkspace)
  const targetRepoId = read(targetRepoIdAtom)
  const targetRepo = projects.find((p) => p.id === targetRepoId) ?? null
  const sessionMode = read(selectedSessionModeAtom)
  const targetWt = read(targetWorktreeIdAtom)
  const plan = read(previewPlanAtom)
  const previewErr = read(previewErrorAtom)
  const previewLoading = read(previewLoadingAtom)
  const confirmMove = read(confirmMoveAtom)
  const confirmRestoreId = read(confirmRestoreIdAtom)

  const targetWorkspaces = scan
    ? scan.workspaces.filter((w) => w.repoId === targetRepoId)
    : []

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Chat Mover</Heading>
          {scan ? (
            <Badge tone={scan.orcaRunning ? 'accent' : 'neutral'}>
              {scan.orcaRunning ? 'Orca Live' : 'Offline'}
            </Badge>
          ) : null}
        </Row>
        <IconButton
          icon="refresh"
          label="Refresh state"
          variant="ghost"
          size="sm"
          disabled={loading || Boolean(busy)}
          onPress={refreshState}
        />
      </Row>

      {lastJob ? (
        <Callout
          tone={lastJob.status === 'error' ? 'danger' : lastJob.status === 'completed' ? 'success' : 'accent'}
          title={
            lastJob.status === 'completed'
              ? lastJob.action === 'restore'
                ? 'Backup restored'
                : 'Chat moved successfully'
              : lastJob.status === 'error'
                ? 'Migration failed'
                : 'Migration in progress'
          }
          icon={lastJob.status === 'error' ? 'error' : 'check'}
        >
          <Stack gap="xs">
            <Text size="xs">
              {lastJob.error
                ? lastJob.error
                : lastJob.result && 'plan' in lastJob.result
                  ? `${lastJob.result.plan.summary} (backup: ${lastJob.result.backupId})`
                  : 'Operation finished.'}
            </Text>
            <Row justify="end">
              <Button size="xs" variant="ghost" onPress={dismissLastJob}>
                Dismiss
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone="accent" title="Status" icon="info">
          <Text size="xs">{notice}</Text>
        </Callout>
      ) : null}

      {error ? (
        <Callout tone="danger" title="Error" icon="error">
          <Text size="xs">{error}</Text>
        </Callout>
      ) : null}

      {loading && !scan ? (
        <Row gap="sm" align="center">
          <Spinner label="Scanning Orca databases" />
          <Text muted size="sm">
            Scanning Orca databases...
          </Text>
        </Row>
      ) : null}

      {scan ? (
        <Tabs
          label="Chat Mover Views"
          value={activeTab}
          onChange={(v) => set(activeTabAtom, v === 'backups' ? 'backups' : 'move')}
        >
          <Tab value="move" label="Move Chats" icon="next">
            <Stack gap="md">
              <Stack gap="xs">
                <Input
                  label="Search chats or projects"
                  labelHidden
                  type="search"
                  placeholder="Filter chats or projects..."
                  value={search}
                  onChange={(v) => set(searchAtom, v)}
                />
                <Switch
                  label="Show hidden projects"
                  checked={showHidden}
                  onChange={(v) => {
                    set(showHiddenProjectsAtom, v)
                    if (scan) syncDefaultsAfterScan(scan)
                    void refreshPreview()
                  }}
                />
              </Stack>

              {workspaces.length === 0 ? (
                <EmptyState
                  icon="folder"
                  title="No matching chats"
                  description="Try clearing the search filter or showing hidden projects."
                />
              ) : (
                <Card
                  title="1. Source Chat"
                  description={`${workspaces.length} workspace(s) across ${projects.length} project(s)`}
                >
                  <Box maxHeight={220} scroll="y">
                    <List label="Chats and workspaces">
                      {workspaces.map((ws) => {
                        const count = ws.sessions.length
                        const desc = `${ws.repoName} · ${count} chat${count === 1 ? '' : 's'}${
                          ws.isMainWorktree ? ' · main workspace' : ''
                        }${ws.isLive ? ' · live' : ''}`
                        return (
                          <ListItem
                            key={ws.worktreeId}
                            title={ws.displayName}
                            description={desc}
                            icon={ws.repoKind === 'git' ? 'branch' : 'agent'}
                            current={currentWs?.worktreeId === ws.worktreeId}
                            onPress={() => selectWorkspace(ws)}
                          >
                            {ws.lastActivityAt > 0 ? (
                              <RelativeTime at={ws.lastActivityAt} muted />
                            ) : null}
                          </ListItem>
                        )
                      })}
                    </List>
                  </Box>
                </Card>
              )}

              {currentWs ? (
                <Card title="2. Target Project" description={`From: ${currentWs.repoName}`}>
                  <Stack gap="sm">
                    {currentWs.sessions.length > 1 ? (
                      <Field label="What to move">
                        <Select
                          label="What to move"
                          labelHidden
                          value={sessionMode}
                          options={[
                            {
                              value: '__workspace__',
                              label: `Entire workspace (${currentWs.sessions.length} chats)`
                            },
                            ...currentWs.sessions.map((s) => ({
                              value: s.sessionId,
                              label: `${s.conversationName || s.sessionId.slice(0, 8)} (${s.provider}, ${s.itemCount} items)`
                            }))
                          ]}
                          onChange={(val) => {
                            set(selectedSessionModeAtom, val)
                            if (val !== '__workspace__') {
                              const found = currentWs.sessions.find((s) => s.sessionId === val)
                              if (found?.conversationName) set(customNameAtom, found.conversationName)
                            } else {
                              set(customNameAtom, currentWs.displayName)
                            }
                            set(confirmMoveAtom, false)
                            void refreshPreview()
                          }}
                        />
                      </Field>
                    ) : null}

                    <Field label="Destination project">
                      <Select
                        label="Destination project"
                        labelHidden
                        value={targetRepoId}
                        options={projects.map((p) => ({
                          value: p.id,
                          label: `${p.displayName} (${p.kind}${p.hidden ? ', hidden' : ''})`,
                          disabled:
                            p.id === currentWs.repoId &&
                            !currentWs.isMainWorktree &&
                            sessionMode === '__workspace__'
                        }))}
                        onChange={selectTargetProject}
                      />
                    </Field>

                    {targetRepo && (targetRepo.kind === 'git' || sessionMode !== '__workspace__') ? (
                      <Field label="Target workspace in project">
                        <Select
                          label="Target workspace"
                          labelHidden
                          value={targetWt}
                          options={[
                            ...(targetRepo.kind === 'folder'
                              ? [{ value: '__new__', label: 'Create new chat workspace' }]
                              : []),
                            ...targetWorkspaces.map((tw) => ({
                              value: tw.worktreeId,
                              label: `${tw.displayName}${tw.isMainWorktree ? ' (main)' : ''}`
                            }))
                          ]}
                          onChange={(v) => {
                            set(targetWorktreeIdAtom, v)
                            set(confirmMoveAtom, false)
                            void refreshPreview()
                          }}
                        />
                      </Field>
                    ) : null}

                    {(!targetRepo || targetRepo.kind === 'folder') && targetWt === '__new__' ? (
                      <Field label="Chat display name">
                        <Input
                          label="Chat display name"
                          labelHidden
                          placeholder="Keep current name"
                          value={read(customNameAtom)}
                          onChange={(v) => {
                            set(customNameAtom, v)
                            set(confirmMoveAtom, false)
                            void refreshPreview()
                          }}
                        />
                      </Field>
                    ) : null}
                  </Stack>
                </Card>
              ) : null}

              {previewLoading ? (
                <Row gap="xs" align="center">
                  <Spinner label="Computing migration plan" />
                  <Text muted size="xs">
                    Validating migration plan...
                  </Text>
                </Row>
              ) : null}

              {previewErr ? (
                <Callout tone="warning" title="Cannot move with current selection" icon="warning">
                  <Text size="xs">
                    {projects.length <= 1
                      ? `${previewErr} Add another project in Orca (or toggle "Show hidden projects" above) to move chats there.`
                      : previewErr}
                  </Text>
                </Callout>
              ) : null}

              {plan && !previewErr ? (
                <Card title="3. Review & Apply" description={plan.summary}>
                  <Stack gap="sm">
                    <KeyValue
                      items={[
                        { label: 'Mode', value: plan.effectiveMode === 'workspace' ? 'Folder workspace move' : 'Session tab move' },
                        { label: 'Target project', value: plan.targetRepoName },
                        { label: 'Sessions', value: String(plan.sessionIds.length) }
                      ]}
                    />

                    {plan.warnings.length > 0 ? (
                      <Callout tone="warning" title="Notes" icon="warning">
                        <Stack gap="xs">
                          {plan.warnings.map((w, idx) => (
                            <Text key={idx} size="xs">
                              • {w}
                            </Text>
                          ))}
                        </Stack>
                      </Callout>
                    ) : null}

                    <Collapsible title={`Database operations (${plan.dbOperations.length})`}>
                      <Stack gap="xs">
                        {plan.dbOperations.map((op, i) => (
                          <Text key={i} size="xs" muted>
                            {i + 1}. {op}
                          </Text>
                        ))}
                      </Stack>
                    </Collapsible>

                    <Separator />

                    {!confirmMove ? (
                      <Button
                        tone="accent"
                        icon="next"
                        disabled={Boolean(busy)}
                        onPress={() => set(confirmMoveAtom, true)}
                      >
                        {scan.orcaRunning ? 'Move Chat & Restart Orca' : 'Move Chat Now'}
                      </Button>
                    ) : (
                      <Callout
                        tone="warning"
                        title={scan.orcaRunning ? 'Confirm Orca restart & migration' : 'Confirm migration'}
                        icon="warning"
                      >
                        <Stack gap="xs">
                          <Text size="xs">
                            {scan.orcaRunning
                              ? 'Orca will quit cleanly so its in-memory state flushes, a full SQLite backup will be saved, both databases will be updated & hash-verified, and Orca will reopen automatically.'
                              : 'A full SQLite backup will be saved and both databases will be updated atomically.'}
                          </Text>
                          <Row gap="xs">
                            <Button
                              tone="danger"
                              icon="check"
                              disabled={Boolean(busy)}
                              onPress={executeMove}
                            >
                              {busy ? busy : 'Confirm Move'}
                            </Button>
                            <Button
                              variant="ghost"
                              disabled={Boolean(busy)}
                              onPress={() => set(confirmMoveAtom, false)}
                            >
                              Cancel
                            </Button>
                          </Row>
                        </Stack>
                      </Callout>
                    )}
                  </Stack>
                </Card>
              ) : null}
            </Stack>
          </Tab>

          <Tab value="backups" label={`Backups (${scan.backups.length})`} icon="database">
            <Stack gap="sm">
              {scan.backups.length === 0 ? (
                <EmptyState
                  icon="database"
                  title="No backups yet"
                  description="Every move automatically saves a pre-migration copy of profile-state.db and agent-session-domain.db."
                />
              ) : (
                scan.backups.map((b) => (
                  <Card key={b.id} title={b.summary} description={b.id}>
                    <Stack gap="xs">
                      <Row justify="between" align="center">
                        <RelativeTime at={b.createdAt} muted />
                        {confirmRestoreId === b.id ? (
                          <Row gap="xs">
                            <Button
                              size="xs"
                              tone="danger"
                              disabled={Boolean(busy)}
                              onPress={() => executeRestore(b.id)}
                            >
                              Confirm Restore
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={Boolean(busy)}
                              onPress={() => set(confirmRestoreIdAtom, null)}
                            >
                              Cancel
                            </Button>
                          </Row>
                        ) : (
                          <Button
                            size="xs"
                            variant="outline"
                            icon="upload"
                            disabled={Boolean(busy)}
                            onPress={() => set(confirmRestoreIdAtom, b.id)}
                          >
                            Restore
                          </Button>
                        )}
                      </Row>
                    </Stack>
                  </Card>
                ))
              )}
            </Stack>
          </Tab>
        </Tabs>
      ) : null}
    </Stack>
  )
}
