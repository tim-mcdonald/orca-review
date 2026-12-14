// Shared canonical form and storage key for the review file's integrity tag.

export const integrityStorageKey = (workspaceId: string): string => `review-file-key:${workspaceId}`

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** JSON with object keys in one order, so the integrity tag does not depend on how a file was written. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isObj(value))
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined && key !== 'integrity')
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}
