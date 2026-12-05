/**
 * Loud-acknowledgment guard for DELETE on CI/CD entry-point entities.
 *
 * Enforces the contract from ADR 0015 § referential integrity:
 * when an entity is marked `ciProtected: true`, deletion requires BOTH
 *   - query string `?force=true`
 *   - request header `X-OttoTester-Confirm-Delete: <entity.name>`
 *
 * Defense in depth: requires both gates. A runaway script that happens
 * to send `?force=true` without the typed name still gets rejected; the
 * name must match the entity's current `name` field exactly. Frontend
 * modals collect the name via name-typed confirmation; automation
 * supplies both directly when it legitimately needs to delete a
 * protected entity.
 *
 * Shared across the TestSuite + Variant DELETE handlers and extensible
 * to future ciProtected entities — the contract is one helper, not one
 * per route.
 */
import type { Request, Response } from 'express'

export interface CiProtectedEntity {
  name: string
  ciProtected?: boolean
}

/**
 * Returns `true` when the delete may proceed (entity not protected, OR
 * both gates satisfied with matching name). Returns `false` AND writes
 * a structured 409 response when protection is violated — the caller
 * should `return` immediately after `false`.
 */
export function assertCanDeleteCiProtected(
  req: Request,
  res: Response,
  entity: CiProtectedEntity,
): boolean {
  if (!entity.ciProtected) return true
  const force = req.query.force === 'true'
  const confirmHeader = req.header('x-ottotester-confirm-delete')
  if (!force || confirmHeader !== entity.name) {
    res.status(409).json({
      error: 'ci_protected',
      ciProtected: true,
      entityName: entity.name,
      message:
        'This entity is marked as a CI/CD entry point. To delete, set ' +
        '?force=true AND X-OttoTester-Confirm-Delete: <entity-name> header. ' +
        'The header value must match the entity name exactly.',
    })
    return false
  }
  return true
}
