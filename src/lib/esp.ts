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
      'The serial port opened, but the chip never answered the bootloader handshake. ' +
      'This is usually the reset method, not a missing button: some boards need a different way to enter download mode. ' +
      'Open "Advanced connection options" and try another Connection method. ' +
      'If it is already in download mode when plugged in, choose "No reset". ' +
      'For native USB boards choose "USB-JTAG reset". Also verify you picked the correct port and a data-capable USB cable.'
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

    const port = await navigator.serial.requestPort()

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
    const flashOptions: FlashOptions = {
      fileArray: images.map((image) => ({
        data: image.data,
        address: image.address,
      })),
      // "keep" preserves the flash parameters already baked into each image.
      flashMode: 'keep' as FlashModeValues,
      flashFreq: 'keep' as FlashFreqValues,
      flashSize: 'detect' as FlashSizeValues,
      eraseAll: options.eraseAll,
      compress: true,
      reportProgress: (fileIndex, written, total) => onProgress({ fileIndex, written, total }),
    }

    await this.loader.writeFlash(flashOptions)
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
