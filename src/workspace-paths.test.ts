import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { rejectWorkspaceLinks } from './workspace-paths'

test('rejectWorkspaceLinks allows missing paths and plain directories, refuses links', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'review-paths-')))
  const other = realpathSync(mkdtempSync(join(tmpdir(), 'review-paths-out-')))
  await rejectWorkspaceLinks(root, ['.orca', '.orca/x'])
  mkdirSync(join(root, 'real'))
  await rejectWorkspaceLinks(root, ['real'])
  try {
    symlinkSync(other, join(root, 'link'), 'junction')
  } catch {
    return // creating links needs a privilege some Windows accounts lack
  }
  await assert.rejects(rejectWorkspaceLinks(root, ['real', 'link']), /is a link/)
})
