/**
 * Board images that ship with the updater.
 *
 * Drop `bootloader.bin`, `partitions.bin` and (optionally) `boot_app0.bin` or
 * `ota_data.bin` into this directory. Vite bundles them as URLs and the app
 * writes them automatically, so the user only has to choose the application
 * image.
 *
 * `firmware.bin` is deliberately not matched: the application image comes from
 * the file picker and must be replaceable without rebuilding the site.
 */

export interface BundledImage {
  name: string
  url: string
}

const assets = {
  ...import.meta.glob('./*bootloader*.bin', {
    eager: true,
    query: '?url',
    import: 'default',
  }),
  ...import.meta.glob('./*partitions*.bin', {
    eager: true,
    query: '?url',
    import: 'default',
  }),
  ...import.meta.glob('./*boot_app0*.bin', {
    eager: true,
    query: '?url',
    import: 'default',
  }),
  ...import.meta.glob('./*ota_data*.bin', {
    eager: true,
    query: '?url',
    import: 'default',
  }),
} as Record<string, string>

function pick(pattern: RegExp): BundledImage | null {
  const matches = Object.entries(assets)
    .filter(([path]) => pattern.test(path.split('/').pop() ?? ''))
    .sort(([first], [second]) => first.localeCompare(second))

  if (matches.length === 0) return null
  const [path, url] = matches[0]
  return { name: path.split('/').pop() ?? path, url }
}

export const bundledBootloader = pick(/^bootloader/i)
export const bundledPartitions = pick(/^partitions/i)
export const bundledBootApp0 = pick(/^(boot_app0|ota_data)/i)

const cache = new Map<string, Uint8Array>()

/** Fetch a bundled image, caching it for repeat flashes. */
export async function fetchBundledImage(image: BundledImage): Promise<Uint8Array> {
  const cached = cache.get(image.url)
  if (cached) return cached

  const response = await fetch(image.url)
  if (!response.ok) {
    throw new Error(`Could not load bundled ${image.name} (HTTP ${response.status}).`)
  }

  const data = new Uint8Array(await response.arrayBuffer())
  cache.set(image.url, data)
  return data
}
