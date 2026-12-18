import { assert, test } from 'orca/testing'
import { SECRET_GLOBS, credentialPath } from './sensitive'

test('credential paths cover git config, terraform, kube and cloud files at any depth', () => {
  for (const p of [
    '.env',
    'a/.env.local',
    '.git/config',
    'sub\\.git\\config',
    '.git-credentials',
    'infra/prod.tfvars',
    'terraform.tfstate.backup',
    '.dockercfg',
    '.docker/config.json',
    'kubeconfig',
    'creds/Credentials.json',
    'creds/credentials.yml',
    'deploy/credentials.toml',
    'auth.json',
    '.pi/agent/auth.json',
    'gcp/service-account-prod.json',
    'certs/server.key',
    'certs/server.pem',
    '.htpasswd',
    'certs/app.jks',
    'store/app.keystore',
    'certs/AuthKey.p8',
    '.vault-token',
    'deploy/secrets.yml',
    'secrets.yaml',
    'config/secrets.json'
  ])
    assert.equal(credentialPath(p), true, p)
})

test('every secret glob is matched by credentialPath, so the globs and the name regex cannot drift', () => {
  for (const glob of SECRET_GLOBS) assert.equal(credentialPath(glob.replace(/\*/g, 'x')), true, glob)
})

test('templates and public certificates stay reviewable', () => {
  for (const p of ['.env.example', 'app/.env.sample', 'prod.tfvars.template', 'certs/ca.crt', 'src/a.ts', 'service-account.md', 'src/credentials.ts', 'auth/credentials.go', 'auth.yaml', 'oauth.json', 'src/my-auth.json'])
    assert.equal(credentialPath(p), false, p)
})
