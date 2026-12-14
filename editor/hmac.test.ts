import { assert, test } from 'orca/testing'
import { hmacSha256Hex, sha256Hex } from './hmac'

test('sha256 matches the standard empty and abc digests', () => {
  assert.equal(sha256Hex(new TextEncoder().encode('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(sha256Hex(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('hmac-sha256 matches the standard RFC vector and a binary key', () => {
  assert.equal(
    hmacSha256Hex(new TextEncoder().encode('key'), new TextEncoder().encode('The quick brown fox jumps over the lazy dog')),
    'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8'
  )
  assert.equal(
    hmacSha256Hex(new Uint8Array(32).fill(7), new TextEncoder().encode('review')),
    'fc7b93164ad3e77a36062bad2a53c43c6757303fea33d526bc3f0d12e9566bd6'
  )
})
