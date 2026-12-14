// Filename-only credential heuristics shared by diff collection and reviewer mirrors. These paths
// are never review input: even when present in a change, their contents must not reach a reviewer.
export const SECRET_PARTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker'])
export const SECRET_NAME =
  /^(?:\.env(?:\..*)?|\.envrc|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.pgpass|id_rsa(?:\..*)?|id_dsa(?:\..*)?|id_ecdsa(?:\..*)?|id_ed25519(?:\..*)?|[^/\\]+\.(?:pem|key|p12|pfx))$/i

export const CREDENTIAL_REASON = 'credential-shaped file'

export function credentialPath(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const base = (parts.at(-1) ?? '').toLowerCase()
  return SECRET_NAME.test(base) || parts.some((part) => SECRET_PARTS.has(part.toLowerCase()))
}
