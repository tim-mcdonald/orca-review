// Shared canonical form and storage key for the review file's integrity tag.

export const integrityStorageKey = (workspaceId: string): string => `review-file-key:${workspaceId}`

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** JSON with object keys in one order, so the integrity tag does not depend on how a file was written.
 *  Only the top-level `integrity` key is the tag itself; nested keys of that name are review data. */
export function canonicalJson(value: unknown, top = true): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v, false)).join(',')}]`
  if (isObj(value))
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined && !(top && key === 'integrity'))
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], false)}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}
