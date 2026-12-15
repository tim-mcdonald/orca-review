import { assert, test } from 'orca/testing'
import { canonicalJson } from './integrity'

test('canonicalJson drops only the top-level integrity key and sorts keys', () => {
  assert.equal(canonicalJson({ b: 1, integrity: 'x', a: { integrity: 'keep', z: undefined } }), '{"a":{"integrity":"keep"},"b":1}')
  assert.equal(canonicalJson([{ integrity: 1 }]), '[{"integrity":1}]')
})
