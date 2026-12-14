// Workspace files are attacker-controlled input to the review. The worker must never follow a link
// there when it writes its own state or instructions.
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'

/** Throws when any workspace path part is a symbolic link; missing paths are fine. */
export async function rejectWorkspaceLinks(root: string, parts: readonly string[]): Promise<void> {
  for (const part of parts) {
    const stat = await lstat(join(root, part)).catch(() => null)
    if (stat?.isSymbolicLink()) throw new Error(`${part} in this workspace is a link: remove it first`)
  }
}
