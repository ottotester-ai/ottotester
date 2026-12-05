/**
 * Folder links for runs: the one place a run folder, or a folder inside
 * it, is pointed at packages kept elsewhere. Every run folder's own
 * `node_modules` points at the server's packages, so Playwright finds
 * `@playwright/test`. Here beside the executor, which makes that link.
 *
 * On Windows a link is a folder symlink where the system allows one, and a
 * junction, which needs no admin rights, where it doesn't. pnpm links each
 * package with a relative symlink when it can, and Windows doesn't resolve
 * one of those reached through a junction, so through a junction the
 * server's packages aren't found. Where pnpm can't make symlinks it makes
 * junctions too, which resolve through a junction. Git for Windows follows
 * a junction when it deletes a folder, so the run folder's cleanup
 * (`worktreeRemove`) removes every link, at any depth, before git runs.
 * Never delete a folder holding one of these any other way that might
 * follow it.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

/** Make `link` a link to the folder `target`, replacing a link that points
 * elsewhere. Throws when `link` is a real file or folder, which is never
 * replaced, and when the folder it goes in doesn't exist: a missing run
 * folder is a fault to report, never one to paper over. */
export function linkFolder(link: string, target: string): void {
  const wanted = path.resolve(target)
  try {
    const existing = fs.readlinkSync(link)
    if (path.resolve(path.dirname(link), existing) === wanted || path.resolve(existing) === wanted) return
    fs.unlinkSync(link)
  } catch {
    // No link there yet, or not a link: made below, which throws on a real
    // file or folder.
  }
  try {
    fs.symlinkSync(wanted, link, 'dir')
  } catch (err) {
    // Windows refuses a symlink without Developer Mode or admin rights.
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    fs.symlinkSync(wanted, link, 'junction')
  }
}
