import { createHash } from 'node:crypto'

export const PARTED_DOMAIN_DEPTHS = new Map([
  ['workspaceSessionsByHostId', 3],
  ['workspaceSession', 2],
  ['remoteLayoutSnapshots', 3],
  ['worktreeMeta', 1],
  ['worktreeMetaByIdentity', 1],
  ['worktreeIdentityAliases', 1],
  ['worktreeLineageById', 1],
  ['workspaceLineageByChildKey', 1],
  ['crossStoreLineageByChildKey', 1]
])

export function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function isPlainRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Mirrors Orca's `splitObjectToParts` (Hi in node-worker-zodfree):
 * splits a plain object up to `depth` levels into `{ path, key, payload }` leaves.
 */
export function splitObjectToParts(value, depth) {
  const parts = []
  const visit = (cur, path, remaining) => {
    if (remaining > 0 && isPlainRecord(cur) && typeof cur.toJSON !== 'function') {
      const entries = Object.entries(cur).filter(
        ([, v]) => v !== undefined && typeof v !== 'function' && typeof v !== 'symbol'
      )
      if (entries.length > 0) {
        for (const [k, v] of entries) {
          visit(v, [...path, k], remaining - 1)
        }
        return
      }
    }
    const payload = JSON.stringify(cur)
    if (payload !== undefined) {
      parts.push({ path, key: JSON.stringify(path), payload })
    }
  }
  visit(value, [], depth)
  return parts
}

/**
 * Mirrors Orca's `reconstructFromParts` (Ui/Gi in node-worker-zodfree):
 * deterministically reconstructs the exact JSON string from ordered `{ key | path, payload }` parts.
 */
export function reconstructFromParts(parts) {
  let prevPath = []
  let depth = 0
  let count = 0
  let rootScalar
  let out = ''

  for (const part of parts) {
    const path = Array.isArray(part.path) ? part.path : JSON.parse(part.key ?? part.part_key)
    let common = 0
    while (common < depth && common < path.length - 1 && prevPath[common] === path[common]) {
      common++
    }
    if (count === 0) {
      if (path.length === 0) {
        rootScalar = part.payload
        count++
        continue
      }
      out += '{'
    } else {
      if (rootScalar !== undefined) {
        out += `{${rootScalar}`
        rootScalar = undefined
      }
      out += '}'.repeat(depth - common) + ','
    }
    for (let i = common; i < path.length - 1; i++) {
      out += `${JSON.stringify(path[i])}:{`
    }
    if (path.length > 0) {
      out += `${JSON.stringify(path[path.length - 1])}:`
    }
    out += part.payload
    prevPath = path
    depth = Math.max(path.length - 1, 0)
    count++
  }

  if (count === 0) return '{}'
  if (rootScalar !== undefined) return rootScalar
  return out + '}'.repeat(depth + 1)
}

function hasPartsTables(db) {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('profile_state_document_parts', 'profile_state_document_parts_meta')`
    )
    .all()
  return rows.length === 2
}

export function getProfileRevision(db) {
  const row = db.prepare(`SELECT value FROM profile_state_meta WHERE key = 'revision'`).get()
  if (!row || typeof row.value !== 'string') return 0
  const n = Number(row.value)
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid profile_state_meta revision: ${row.value}`)
  }
  return n
}

export function readDomain(db, domain) {
  const docRow = db
    .prepare(
      `SELECT domain, payload, domain_version, revision, updated_at, content_hash
       FROM profile_state_documents WHERE domain = ?`
    )
    .get(domain)

  const partsEnabled = hasPartsTables(db) && PARTED_DOMAIN_DEPTHS.has(domain)
  if (partsEnabled && docRow) {
    const meta = db
      .prepare(
        `SELECT domain_version, revision, updated_at, content_hash, legacy_revision
         FROM profile_state_document_parts_meta WHERE domain = ?`
      )
      .get(domain)
    if (meta && meta.legacy_revision === docRow.revision) {
      const parts = db
        .prepare(
          `SELECT part_key, payload, content_hash FROM profile_state_document_parts
           WHERE domain = ? ORDER BY ordinal`
        )
        .all(domain)
      for (const p of parts) {
        if (sha256(p.payload) !== p.content_hash) {
          throw new Error(`Part hash mismatch in ${domain} (${p.part_key})`)
        }
      }
      const reconstructed = reconstructFromParts(parts)
      if (sha256(reconstructed) !== meta.content_hash) {
        throw new Error(`Aggregate parts hash mismatch in ${domain}`)
      }
      return {
        domain,
        value: JSON.parse(reconstructed),
        domainVersion: Number(meta.domain_version),
        revision: Number(meta.revision),
        updatedAt: Number(meta.updated_at),
        isParted: true
      }
    }
  }

  if (!docRow) return undefined
  return {
    domain,
    value: JSON.parse(docRow.payload),
    domainVersion: Number(docRow.domain_version),
    revision: Number(docRow.revision),
    updatedAt: Number(docRow.updated_at),
    isParted: false
  }
}

export function writeDomain(db, domain, value, nextRevision, now) {
  const existingDoc = db
    .prepare(`SELECT domain_version FROM profile_state_documents WHERE domain = ?`)
    .get(domain)
  const domainVersion = existingDoc ? Number(existingDoc.domain_version) : 1

  const depth = PARTED_DOMAIN_DEPTHS.get(domain)
  const partsEnabled = depth !== undefined && hasPartsTables(db)

  if (partsEnabled) {
    const parts = splitObjectToParts(value, depth)
    const fullPayload = reconstructFromParts(parts)
    const fullHash = sha256(fullPayload)

    // Keep profile_state_documents.revision === profile_state_document_parts_meta.legacy_revision
    db.prepare(
      `INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         payload = excluded.payload,
         domain_version = excluded.domain_version,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         content_hash = excluded.content_hash`
    ).run(domain, fullPayload, domainVersion, nextRevision, now, fullHash)

    db.prepare(`DELETE FROM profile_state_document_parts WHERE domain = ?`).run(domain)
    const insertPart = db.prepare(
      `INSERT INTO profile_state_document_parts (domain, part_key, ordinal, payload, content_hash)
       VALUES (?, ?, ?, ?, ?)`
    )
    parts.forEach((part, ordinal) => {
      insertPart.run(domain, part.key, ordinal, part.payload, sha256(part.payload))
    })

    db.prepare(
      `INSERT INTO profile_state_document_parts_meta
         (domain, domain_version, revision, updated_at, content_hash, legacy_revision)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(domain) DO UPDATE SET
         domain_version = excluded.domain_version,
         revision = excluded.revision,
         updated_at = excluded.updated_at,
         content_hash = excluded.content_hash,
         legacy_revision = excluded.legacy_revision`
    ).run(domain, domainVersion, nextRevision, now, fullHash, nextRevision)
    return
  }

  const payload = JSON.stringify(value)
  const hash = sha256(payload)
  db.prepare(
    `INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET
       payload = excluded.payload,
       domain_version = excluded.domain_version,
       revision = excluded.revision,
       updated_at = excluded.updated_at,
       content_hash = excluded.content_hash`
  ).run(domain, payload, domainVersion, nextRevision, now, hash)
}

export function setProfileRevision(db, nextRevision) {
  db.prepare(
    `INSERT INTO profile_state_meta (key, value) VALUES ('revision', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(String(nextRevision))
}

/**
 * Verifies every invariant Orca enforces on profile-state.db at startup.
 */
export function verifyProfileStateDb(db) {
  const profileRev = getProfileRevision(db)
  const partsEnabled = hasPartsTables(db)

  const docRows = db
    .prepare(
      `SELECT domain, payload, domain_version, revision, updated_at, content_hash
       FROM profile_state_documents`
    )
    .all()

  const docRevByDomain = new Map()
  for (const row of docRows) {
    const rev = Number(row.revision)
    if (rev > profileRev) {
      throw new Error(`Document ${row.domain} revision ${rev} exceeds profile revision ${profileRev}`)
    }
    docRevByDomain.set(row.domain, rev)
    if (typeof row.payload === 'string') {
      if (sha256(row.payload) !== row.content_hash) {
        throw new Error(`Document ${row.domain} content_hash mismatch`)
      }
      JSON.parse(row.payload)
    }
  }

  if (!partsEnabled) return

  const metaRows = db
    .prepare(
      `SELECT domain, domain_version, revision, updated_at, content_hash, legacy_revision
       FROM profile_state_document_parts_meta`
    )
    .all()

  for (const meta of metaRows) {
    const rev = Number(meta.revision)
    if (rev > profileRev) {
      throw new Error(`Part meta ${meta.domain} revision ${rev} exceeds profile revision ${profileRev}`)
    }
    const legacyRev = docRevByDomain.get(meta.domain)
    if (meta.legacy_revision !== legacyRev) {
      throw new Error(
        `Part meta ${meta.domain} legacy_revision (${meta.legacy_revision}) !== document revision (${legacyRev})`
      )
    }
    const parts = db
      .prepare(
        `SELECT part_key, ordinal, payload, content_hash FROM profile_state_document_parts
         WHERE domain = ? ORDER BY ordinal`
      )
      .all(meta.domain)
    let prevOrdinal = -1
    for (let i = 0; i < parts.length; i++) {
      const ord = Number(parts[i].ordinal)
      if (!Number.isSafeInteger(ord) || ord <= prevOrdinal) {
        throw new Error(
          `Part ordinal order invalid in ${meta.domain}: ${parts[i].ordinal} after ${prevOrdinal}`
        )
      }
      prevOrdinal = ord
      if (sha256(parts[i].payload) !== parts[i].content_hash) {
        throw new Error(`Part hash mismatch in ${meta.domain} (${parts[i].part_key})`)
      }
    }
    const full = reconstructFromParts(parts)
    if (sha256(full) !== meta.content_hash) {
      throw new Error(`Reconstructed aggregate hash mismatch in ${meta.domain}`)
    }
    JSON.parse(full)
  }
}
