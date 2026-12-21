import type { DatabaseSync } from 'node:sqlite'

export const PARTED_DOMAIN_DEPTHS: Map<string, number>
export function sha256(text: string): string
export function splitObjectToParts(
  value: unknown,
  depth: number
): Array<{ path: string[]; key: string; payload: string }>
export function reconstructFromParts(
  parts: ReadonlyArray<{ key?: string; part_key?: string; path?: string[]; payload: string }>
): string
export function getProfileRevision(db: DatabaseSync): number
export function readDomain(
  db: DatabaseSync,
  domain: string
):
  | {
      domain: string
      value: unknown
      domainVersion: number
      revision: number
      updatedAt: number
      isParted: boolean
    }
  | undefined
export function writeDomain(
  db: DatabaseSync,
  domain: string,
  value: unknown,
  nextRevision: number,
  now: number
): void
export function setProfileRevision(db: DatabaseSync, nextRevision: number): void
export function verifyProfileStateDb(db: DatabaseSync): void
