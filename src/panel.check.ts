// `orca plugin check` renders the panel once per scenario, with the worker on the same mock host.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  // No focused workspace: the panel says so instead of offering a review.
  unfocused: { results: { 'workspace.readContext': null } }
})
