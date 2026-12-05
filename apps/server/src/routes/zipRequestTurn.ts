/**
 * The HTTP side of the zip request limit (`application/testCopy/
 * zipRequestLimit.ts`): the four zip routes, in `testCases.ts` and
 * `applications.ts`, take a turn before their upload is read and hold it
 * until their handler ends. One helper so the two files can't drift; the
 * limit itself knows nothing of HTTP.
 */
import type { NextFunction, Request, Response } from 'express'
import { takeZipTurn, ZipBusyError, ZIP_BUSY_MESSAGE } from '@server/application/testCopy/zipRequestLimit.js'

type Upload = (req: Request, res: Response, next: NextFunction) => void

/**
 * Wait for a turn, then read the upload with `upload` and run `handler`,
 * giving the turn back once the handler has ended, or once `upload` has
 * answered on its own (a file too large, say). A client that leaves while
 * waiting is dropped from the line, and nothing runs for it. A request
 * with no turn in time gets 429 and `answerBusy`'s reply, in the route's
 * own error shape.
 */
export function withZipTurn(
  upload: Upload,
  handler: (req: Request, res: Response) => Promise<unknown>,
  answerBusy: (res: Response, message: string) => void,
) {
  return async (req: Request, res: Response): Promise<void> => {
    // Before the turn, the response can only close because the client left.
    const gone = new AbortController()
    const onClose = () => gone.abort()
    res.once('close', onClose)
    let giveBack: () => void
    try {
      giveBack = await takeZipTurn(gone.signal)
    } catch (err) {
      if (err instanceof ZipBusyError && !res.headersSent) answerBusy(res.status(429), ZIP_BUSY_MESSAGE)
      return
    } finally {
      res.off('close', onClose)
    }
    try {
      const uploaded = await new Promise<boolean>((resolve) => {
        res.once('close', () => resolve(false))
        upload(req, res, () => resolve(true))
      })
      if (uploaded) await handler(req, res)
    } finally {
      giveBack()
    }
  }
}
