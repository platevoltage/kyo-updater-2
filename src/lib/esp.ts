import { md5 } from '@noble/hashes/legacy.js'
import {
  ESPLoader,
  Transport,
  type FlashFreqValues,
  type FlashModeValues,
  type FlashOptions,
  type FlashSizeValues,
  type IEspLoaderTerminal,
} from 'esptool-js'

export interface DeviceInfo {
  /** Chip family, e.g. "ESP32-S3" */
  chipName: string
  /** Full chip description reported by the ROM */
  description: string
  revision?: number
  features: string[]
  mac: string
  crystalFreq: number
  flashSize?: string
  /** Offset the chip expects its second-stage bootloader at */
  bootloaderOffset: number
  secureDownloadMode: boolean
}

export interface FlashImage {
  data: Uint8Array
  address: number
}

export interface FlashProgress {
  fileIndex: number
  written: number
  total: number
}

/**
 * How to get the chip into its ROM bootloader.
 *
 * - `auto` tries the DTR/RTS auto-reset first, then assumes the device is
 *   already in download mode, then tries the USB-JTAG reset sequence.
 * - `uart` only uses the classic DTR/RTS pulse (USB-UART bridges such as
 *   CH340/CP210x/FTDI).
 * - `no-reset` skips the reset lines and just syncs, for devices that already
 *   boot into the ROM bootloader.
 * - `usb-jtag` forces the reset sequence used by native USB-Serial/JTAG.
 */
export type ResetMode = 'auto' | 'uart' | 'no-reset' | 'usb-jtag'

export interface ConnectOptions {
  baudRate: number
  resetMode?: ResetMode
  /** Reuse a port the caller already obtained (skips the port picker). */
  port?: SerialPort
  onLog: (chunk: string) => void
  onLost?: () => void
}

type LoaderResetMode = 'default_reset' | 'no_reset' | 'usb_reset'

const RESET_CHAINS: Record<ResetMode, LoaderResetMode[]> = {
  auto: ['default_reset', 'no_reset', 'usb_reset'],
  uart: ['default_reset'],
  'no-reset': ['no_reset'],
  'usb-jtag': ['usb_reset'],
}

const RESET_LABELS: Record<LoaderResetMode, string> = {
  default_reset: 'DTR/RTS auto-reset',
  no_reset: 'no reset (device already in download mode)',
  usb_reset: 'USB-JTAG reset',
}

const PORT_UNAVAILABLE = /failed to open serial port|access denied|permission|not found/i

const USER_CANCELLED = /no port selected|user cancelled|user canceled/i

const ESPRESSIF_VID = 0x303a
const USB_JTAG_SERIAL_PID = 0x1001

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Lowercase hex MD5, the format esptool-js uses for flash verification. */
function md5Hex(data: Uint8Array): string {
  let out = ''
  for (const byte of md5(data)) out += byte.toString(16).padStart(2, '0')
  return out
}

/** Parse the flash size string reported by esptool-js ("8MB") into bytes. */
function flashSizeBytes(value: string | undefined): number | null {
  if (!value) return null
  const match = /^(\d+(?:\.\d+)?)\s*(KB|MB)$/i.exec(value.trim())
  if (!match) return null
  const amount = Number(match[1])
  return amount * (match[2].toUpperCase() === 'MB' ? 1024 * 1024 : 1024)
}

/**
 * Trigger the "1200 baud touch" used by Arduino/ESP-IDF native-USB firmware.
 *
 * The chip leaves the running application and re-enumerates as its ROM
 * USB-Serial/JTAG download port. Web Serial cannot follow that
 * re-enumeration, so the caller has to select the new port afterwards.
 *
 * @returns the application port that was reset
 */
export async function requestBootloaderMode(): Promise<SerialPort> {
  if (!('serial' in navigator)) {
    throw new Error('Web Serial is not available in this browser.')
  }

  const port = await navigator.serial.requestPort()
  await port.open({ baudRate: 1200 })
  // Hold the line coding briefly so the firmware observes the 1200 baud request.
  await delay(150)
  try {
    await port.close()
  } catch {
    // The board may disconnect as soon as it reboots into the ROM bootloader,
    // which is the outcome we want. A failed close is not an error here.
  }
  return port
}

/**
 * Look for the ROM USB-Serial/JTAG port among ports the user has already
 * granted. Returns null on a first run, where the browser must show the
 * port picker again instead.
 */
export async function waitForBootloaderPort(
  previous: SerialPort | null,
  timeoutMs = 2000,
): Promise<SerialPort | null> {
  if (!('serial' in navigator) || typeof navigator.serial.getPorts !== 'function') {
    return null
  }

  const deadline = Date.now() + timeoutMs
  do {
    try {
      const ports = await navigator.serial.getPorts()
      const match = ports.find((port) => {
        if (port === previous) return false
        const { usbVendorId, usbProductId } = port.getInfo()
        return usbVendorId === ESPRESSIF_VID && usbProductId === USB_JTAG_SERIAL_PID
      })
      if (match) return match
    } catch {
      return null
    }
    await delay(200)
  } while (Date.now() < deadline)

  return null
}

async function orFallback<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise
  } catch {
    return fallback
  }
}

export function isUserCancellation(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'NotFoundError') {
    return true
  }
  return error instanceof Error && USER_CANCELLED.test(error.message)
}

export function describeError(error: unknown): string {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error'

  if (/failed to connect with the device/i.test(message)) {
    return (
      'The serial port opened, but the chip did not answer the bootloader handshake. ' +
      'This is a reset-method problem, not a missing BOOT button. ' +
      'If the board uses native USB (ESP32-S3/C3/C6), click "Force download mode (1200 baud)", then select the new port that appears. ' +
      'Otherwise try another Connection method under "Advanced connection options".'
    )
  }
  if (/timed out waiting for packet header|failed to connect/i.test(message)) {
    return `${message} — the chip did not enter download mode. Try a different Connection method under Advanced connection options.`
  }
  if (/failed to open serial port|access denied|permission/i.test(message)) {
    return `${message} — close any other app (serial monitor, Arduino IDE, esptool) that is using the port.`
  }
  return message
}

/**
 * Thin wrapper around esptool-js that keeps the transport and loader together
 * and exposes the chip details we want to show in the UI.
 */
export class EspDevice {
  private transport: Transport
  private loader: ESPLoader
  private closed = false

  readonly info: DeviceInfo

  private constructor(transport: Transport, loader: ESPLoader, info: DeviceInfo) {
    this.transport = transport
    this.loader = loader
    this.info = info
  }

  static async connect(options: ConnectOptions): Promise<EspDevice> {
    if (!('serial' in navigator)) {
      throw new Error('Web Serial is not available in this browser.')
    }

    const port = options.port ?? (await navigator.serial.requestPort())

    const terminal: IEspLoaderTerminal = {
      clean: () => undefined,
      writeLine: (data) => options.onLog(data),
      write: (data) => options.onLog(data),
    }

    const chain = RESET_CHAINS[options.resetMode ?? 'auto']
    let lastError: unknown = null

    for (let index = 0; index < chain.length; index += 1) {
      const mode = chain[index]
      if (chain.length > 1) {
        options.onLog(`Connection attempt ${index + 1}/${chain.length} — ${RESET_LABELS[mode]}`)
      }

      const transport = new Transport(port, true)
      const loader = new ESPLoader({
        transport,
        baudrate: options.baudRate,
        terminal,
        debugLogging: true,
        // A larger receive buffer prevents dropped bytes during high-baud writes.
        serialOptions: { bufferSize: 65536 },
      })

      try {
        const portInfo = transport.getInfo()
        if (portInfo) options.onLog(portInfo)

        await loader.main(mode)

        const chip = loader.chip
        const secure = loader.secureDownloadMode

        const [description, features, crystalFreq, mac, revision, flashSize] = await Promise.all([
          secure
            ? Promise.resolve(chip.CHIP_NAME)
            : orFallback(chip.getChipDescription(loader), chip.CHIP_NAME),
          secure ? Promise.resolve<string[]>([]) : orFallback(chip.getChipFeatures(loader), []),
          secure ? Promise.resolve(0) : orFallback(chip.getCrystalFreq(loader), 0),
          secure ? Promise.resolve('unavailable') : orFallback(chip.readMac(loader), 'unavailable'),
          !secure && chip.getChipRevision
            ? orFallback(chip.getChipRevision(loader), undefined)
            : Promise.resolve(undefined),
          secure ? Promise.resolve(undefined) : orFallback(loader.detectFlashSize(), undefined),
        ])

        const info: DeviceInfo = {
          chipName: chip.CHIP_NAME,
          description,
          revision,
          features,
          mac,
          crystalFreq,
          flashSize,
          bootloaderOffset: chip.BOOTLOADER_FLASH_OFFSET,
          secureDownloadMode: secure,
        }

        const device = new EspDevice(transport, loader, info)

        transport.setDeviceLostCallback(() => {
          if (device.closed) return
          device.closed = true
          options.onLost?.()
        })

        return device
      } catch (error) {
        lastError = error
        try {
          await transport.disconnect()
        } catch {
          // The port may never have opened; nothing else to release.
        }

        const message = error instanceof Error ? error.message : String(error)
        // A failed open means the SerialPort itself is unusable; another
        // reset strategy cannot fix that.
        if (PORT_UNAVAILABLE.test(message)) break
        if (index < chain.length - 1) {
          options.onLog(`Connection attempt failed: ${message}`)
        }
      }
    }

    throw lastError ?? new Error('Failed to connect with the device')
  }

  async flash(
    images: FlashImage[],
    options: { eraseAll: boolean },
    onProgress: (progress: FlashProgress) => void,
  ): Promise<void> {
    // "keep" leaves the flash parameters in the image headers untouched.
    // Re-detecting and rewriting them is unsafe here: esptool-js 0.7.1
    // rewrites the bootloader header without recomputing its appended SHA-256,
    // which makes the ROM bootloader reject an otherwise correct image.
    const flashBytes = flashSizeBytes(this.info.flashSize)
    if (flashBytes !== null) {
      for (const image of images) {
        if (image.address + image.data.length > flashBytes) {
          throw new Error(
            `${image.data.length} bytes at 0x${image.address.toString(16)} do not fit in ` +
              `the detected ${this.info.flashSize} flash.`,
          )
        }
      }
    }

    const flashOptions: FlashOptions = {
      fileArray: images.map((image) => ({
        data: image.data,
        address: image.address,
      })),
      flashMode: 'keep' as FlashModeValues,
      flashFreq: 'keep' as FlashFreqValues,
      flashSize: 'keep' as FlashSizeValues,
      eraseAll: options.eraseAll,
      compress: true,
      calculateMD5Hash: md5Hex,
      reportProgress: (fileIndex, written, total) => onProgress({ fileIndex, written, total }),
    }

    await this.loader.writeFlash(flashOptions)
  }

  /**
   * Check whether a second-stage bootloader is already present.
   *
   * Useful before an app-only flash: on a fully erased chip the app is written
   * successfully but can never start. Returns null when the check itself is not
   * possible (for example in secure download mode).
   */
  async bootloaderPresent(): Promise<boolean | null> {
    try {
      const header = await this.loader.readFlash(this.info.bootloaderOffset, 8)
      if (header.length === 0) return false
      if (header[0] === 0xe9) return true
      // Unencrypted ESP images start with 0xE9. Flash encryption hides that,
      // so only treat an obviously blank region as missing.
      const blank = header.every((byte) => byte === 0xff || byte === 0x00)
      return blank ? false : null
    } catch {
      return null
    }
  }

  /** Hard-reset the chip so it boots the freshly written firmware. */
  async reboot(): Promise<void> {
    if (this.closed) return
    try {
      await this.loader.after('hard_reset')
    } catch {
      // The reset pulse is best-effort; a manual power cycle also works.
    }
  }

  async disconnect(): Promise<void> {
    if (this.closed) return
    this.closed = true
    try {
      this.transport.setDeviceLostCallback(null)
      await this.transport.disconnect()
    } catch {
      // Already gone.
    }
  }
}
