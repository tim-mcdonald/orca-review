// Filename-only credential heuristics shared by diff collection and reviewer mirrors. These paths
// are never review input: even when present in a change, their contents must not reach a reviewer.
export const SECRET_PARTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.git'])

// Name globs ('*' = any characters) for per-agent deny lists. SECRET_NAME is derived from this list.
// Templates (.env.example) hold placeholders, so they stay reviewable. Public certificates
// (*.crt, *.cer) are not matched; *.pem and *.key stay excluded because they are often private keys.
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
  '.htpasswd',
  '.vault-token',
  'kubeconfig',
  'id_rsa*',
  'id_dsa*',
  'id_ecdsa*',
  'id_ed25519*',
  '*.pem',
  '*.key',
  '*.p8',
  '*.p12',
  '*.pfx',
  '*.jks',
  '*.keystore',
  '*.tfvars',
  '*.tfvars.json',
  'terraform.tfstate*',
  'credentials',
  'credentials.json',
  'credentials.yml',
  'credentials.yaml',
  'credentials.toml',
  'secrets.json',
  'secrets.yml',
  'secrets.yaml',
  'auth.json',
  'service-account*.json'
]

const globToRegexSource = (glob: string): string =>
  glob
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/\\\\]*')

// Anchored, case-insensitive. Its .source is embedded verbatim in the generated Pi extension, so it
// must stay a plain regex with no lookbehind and no unescaped slash (names never contain one).
export const SECRET_NAME = new RegExp(
  `^(?!.*\\.(?:example|sample|template)$)(?:${SECRET_GLOBS.map(globToRegexSource).join('|')})$`,
  'i'
)

export const CREDENTIAL_REASON = 'credential-shaped file'

export function credentialPath(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  const base = (parts.at(-1) ?? '').toLowerCase()
  return SECRET_NAME.test(base) || parts.some((part) => SECRET_PARTS.has(part.toLowerCase()))
}
