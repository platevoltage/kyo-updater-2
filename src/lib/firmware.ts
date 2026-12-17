/**
 * Firmware versions that ship with the updater.
 *
 * Each version is a directory under `src/lib/firmware/` containing a
 * `firmware.bin`; the directory name is the version label, so
 * `src/lib/firmware/1.0.2/firmware.bin` shows up as "1.0.2" in the dropdown.
 * Vite inlines the binary as an asset URL at build time; the bytes are
 * fetched and cached when that version is flashed.
 */
const modules = import.meta.glob('./firmware/*/firmware.bin', {
  eager: true,
  query: '?url',
  import: 'default',
}) as Record<string, string>

export interface FirmwareVersion {
  /** File basename, e.g. "firmware.bin" */
  name: string
  version: string
  url: string
}

export const FIRMWARE_VERSIONS: FirmwareVersion[] = Object.entries(modules)
  .map(([path, url]) => {
    // Path shape: ./firmware/<version>/firmware.bin
    const parts = path.split('/')
    const version = parts[parts.length - 2] ?? path
    const name = parts[parts.length - 1] ?? 'firmware.bin'
    return { name, version, url }
  })
  .sort(
    // Newest first: numeric comparison so 1.0.10 sorts above 1.0.9. A "b"
    // suffix keeps a beta above its base release.
    (first, second) => second.version.localeCompare(first.version, undefined, { numeric: true }),
  )

/** Beta versions end in "b" (e.g. "1.0.3b"). */
export function isBetaVersion(version: string): boolean {
  return /b$/i.test(version)
}
