// Filename-only credential heuristics shared by diff collection and reviewer mirrors. These paths
// are never review input: even when present in a change, their contents must not reach a reviewer.
export const SECRET_PARTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.git'])

// Name globs ('*' = any characters) for per-agent deny lists; keep in step with SECRET_NAME below.
export const SECRET_GLOBS = [
  '.env',
  '.env.*',
  '.envrc',
  '.netrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.dockercfg',
  'kubeconfig',
  'id_rsa*',
  'id_dsa*',
  'id_ecdsa*',
  'id_ed25519*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.tfvars',
  '*.tfvars.json',
  'terraform.tfstate*',
  'credentials',
  'credentials.json',
  'credentials.yml',
  'credentials.yaml',
  'credentials.toml',
  'auth.json',
  'service-account*.json'
]

// Templates (.env.example) hold placeholders, so they stay reviewable. Public certificates
// (*.crt, *.cer) are not matched; *.pem and *.key stay excluded because they are often private keys.
export const SECRET_NAME =
  /^(?!.*\.(?:example|sample|template)$)(?:\.env(?:\..*)?|\.envrc|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.pgpass|\.dockercfg|kubeconfig|id_rsa(?:\..*)?|id_dsa(?:\..*)?|id_ecdsa(?:\..*)?|id_ed25519(?:\..*)?|[^/\\]+\.(?:pem|key|p12|pfx|tfvars|tfvars\.json)|terraform\.tfstate.*|credentials(?:\.(?:json|ya?ml|toml))?|auth\.json|service-account[^/\\]*\.json)$/i

export const CREDENTIAL_REASON = 'credential-shaped file'

export function credentialPath(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const base = (parts.at(-1) ?? '').toLowerCase()
  return SECRET_NAME.test(base) || parts.some((part) => SECRET_PARTS.has(part.toLowerCase()))
}
