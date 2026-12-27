import crypto from "crypto"
import fs from "fs"
import path from "path"

let tmpCounter = 0
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"])
const RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 60]
const pauseView = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null

function pauseSync(ms: number): void {
  if (pauseView) {
    Atomics.wait(pauseView, 0, 0, ms)
  } else {
    const until = Date.now() + ms
    while (Date.now() < until) { /* fallback */ }
  }
}

/** Parses JSON from disk, rethrowing a clear, file-naming error instead of a raw SyntaxError -- a corrupt file should be diagnosable, not brick every tool that reads it with an opaque parse error. */
export function readJson<T>(filePath: string): T {
  const raw = fs.readFileSync(filePath, "utf-8")
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new Error(`Failed to parse ${filePath} as JSON -- the file may be corrupted. (${message})`)
  }
}

/**
 * Writes data to a unique temp file in the same directory, then renames it over the real path --
 * rename() is atomic on POSIX, so a reader never sees a missing or partially-written file.
 * Retries transient Windows EPERM/EACCES/EBUSY lock errors briefly before failing.
 */
export function atomicWriteFileSync(filePath: string, data: string | Uint8Array): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${++tmpCounter}-${crypto.randomBytes(3).toString("hex")}`
  try {
    fs.writeFileSync(tmpPath, data)
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath)
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (!code || !RENAME_RETRY_CODES.has(code) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
          throw err
        }
        pauseSync(RENAME_RETRY_DELAYS_MS[attempt])
      }
    }
  } catch (err) {
    fs.rmSync(tmpPath, { force: true })
    throw err
  }
}

/** One saved record: readJson, plus a check that it's an object with a non-empty string `name`, since every caller (characters, campaigns, homebrew) indexes by name and a wrong-shape file would crash it later. */
export function readNamedJson<T>(filePath: string): T {
  const value = readJson<unknown>(filePath)
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof (value as { name?: unknown }).name !== "string" ||
    !(value as { name: string }).name.trim()
  ) {
    throw new Error(`${filePath} is not an object with a string "name" -- skipped.`)
  }
  return value as T
}

/**
 * Parses every .json file in `dir` (created if missing). A file that fails to parse, or isn't an
 * object with a string `name`, is listed in `skipped` with readJson's file-naming error instead of failing the whole listing, so one bad
 * save doesn't hide every other one.
 */
export function readAllJson<T>(dir: string): { items: T[]; skipped: string[] } {
  fs.mkdirSync(dir, { recursive: true })
  const items: T[] = []
  const skipped: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue
    try {
      items.push(readNamedJson<T>(path.join(dir, entry.name)))
    } catch (err) {
      skipped.push(err instanceof Error ? err.message : String(err))
    }
  }
  return { items, skipped }
}
