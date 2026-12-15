import { md5 } from '@noble/hashes/legacy.js'
import {
  ESPLoader,
  Transport,
  UsbJtagSerialReset,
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
 * - `auto` chooses based on the port: native USB-Serial/JTAG ports use the
 *   USB-JTAG reset sequence, USB-UART bridges use the classic DTR/RTS pulse.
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

/**
 * Transient open failures: closing and reopening the same SerialPort races
 * with the OS releasing it, and the next open fails for a moment. These are
 * worth retrying; permanent denials are not.
 */
const OPEN_BUSY = /failed to open serial port|cannot lock port|port is already open/i

const USER_CANCELLED = /no port selected|user cancelled|user canceled/i

export const ESPRESSIF_VID = 0x303a
export const USB_JTAG_SERIAL_PID = 0x1001

/**
 * The KYO link's USB identities. The running application and the ROM download
 * mode enumerate as separate USB devices, so both are listed. The
 * application's product ID should be pinned from the "Serial port WebSerial
 * VendorID … ProductID …" log line after the first run-mode pairing.
 */
/**
 * The KYO link's USB identity. It enumerates as 0x303a:0x1001 in BOTH the
 * running application and the ROM download mode (it uses the USB-Serial/JTAG
 * peripheral for both), so one filter covers every mode. Web Serial cannot
 * distinguish the modes — the flow handles that by always entering download
 * mode explicitly before connecting.
 */
export const KYO_DEVICE_FILTERS: SerialPortFilter[] = [
  { usbVendorId: ESPRESSIF_VID, usbProductId: USB_JTAG_SERIAL_PID },
]

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * esptool-js 0.7.1 ships a USB-Serial/JTAG reset sequence that releases GPIO0
 * before the reset pulse, so the chip reboots into the application instead of
 * the ROM bootloader.
 *
 * This is `usb_jtag_bootloader_reset` from Espressif's esp-pylib — the exact
 * pulse train esptool.py and esp-idf-monitor use — translated to Web Serial:
 * idle → GPIO0 low → EN held low for 100 ms → EN released last. The USB
 * connection survives the EN-low phase (the peripheral stays up for JTAG),
 * and the chip boots into download mode when EN rises.
 */
class CorrectUsbJtagSerialReset extends UsbJtagSerialReset {
  private dtr = false
  private rts = false

  async reset(): Promise<void> {
    const transport = this.transport
    // Start from the lines' current state, like pyserial does.
    try {
      const signals = (await transport.device.getSignals()) as {
        dataTerminalReady?: boolean
        requestToSend?: boolean
      }
      this.dtr = signals.dataTerminalReady === true
      this.rts = signals.requestToSend === true
    } catch {
      this.dtr = false
      this.rts = false
    }

    // Write both lines together instead of relying on per-signal updates.
    const write = async (): Promise<void> => {
      await transport.setSignals(this.dtr, this.rts, undefined)
    }
    const setDtr = async (state: boolean): Promise<void> => {
      this.dtr = state
      await write()
    }
    const setRts = async (state: boolean): Promise<void> => {
      // esptool re-applies the current DTR value after every RTS change
      // (Windows' usbser.sys only flushes control-line writes on an RTS
      // change; the extra write is harmless elsewhere).
      this.rts = state
      await write()
      await write()
    }
    const settle = (): Promise<void> => delay(100)

    await setRts(false)
    await setDtr(false) // Idle
    await settle()
    await setDtr(true) // Set IO0 (GPIO0 low)
    await setRts(false)
    await settle()
    await setRts(true) // EN low — chip in reset
    await setDtr(false)
    await setRts(true) // EN still low
    await settle()
    await setDtr(false)
    await setRts(false) // EN high — chip boots into download mode
  }
}

/** What kind of USB port this is, based on the Web Serial device info. */
function classifyPort(port: SerialPort): { nativeUsb: boolean; usbJtag: boolean } {
  try {
    const info = port.getInfo()
    return {
      nativeUsb: info.usbVendorId === ESPRESSIF_VID,
      usbJtag: info.usbVendorId === ESPRESSIF_VID && info.usbProductId === USB_JTAG_SERIAL_PID,
    }
  } catch {
    return { nativeUsb: false, usbJtag: false }
  }
}


/**
 * Find a granted port belonging to the KYO link. The device uses the same
 * VID/PID in run mode and download mode, so any granted Espressif port is
 * the KYO link.
 */
export async function findGrantedAppPort(): Promise<SerialPort | null> {
  if (!('serial' in navigator) || typeof navigator.serial.getPorts !== 'function') {
    return null
  }
  try {
    const ports = await navigator.serial.getPorts()
    return (
      ports.find((port) => {
        try {
          const info = port.getInfo()
          return info.usbVendorId === ESPRESSIF_VID && info.usbProductId === USB_JTAG_SERIAL_PID
        } catch {
          return false
        }
      }) ?? null
    )
  } catch {
    return null
  }
}

/**
 * True when the port is genuinely attached. A grant record can outlive the
 * device (Chrome keeps them after unplug), and the only way to tell is to try
 * opening it. Harmless on the KYO link: opening at normal baud triggers
 * nothing — only the 1200 baud touch enters download mode.
 */
export async function isPortPresent(port: SerialPort): Promise<boolean> {
  try {
    await port.open({ baudRate: 115200 })
  } catch {
    return false
  }
  await port.close().catch(() => undefined)
  return true
}

/** Lowercase hex MD5, the format esptool-js uses for flash verification. */
function md5Hex(data: Uint8Array): string {
  let out = ''
  for (const byte of md5(data)) out += byte.toString(16).padStart(2, '0')
  return out
}

export interface KyoPingResult {
  /** True when the port opened — the device is attached. */
  present: boolean
  /** Last non-empty console reply (echo stripped), or null if it said nothing. */
  reply: string | null
}

/**
 * Ask the running firmware for its status: open the port, send "KYOping" and
 * collect the reply. Never resets the device — this only speaks to the
 * application console. A device in download mode opens fine but will not
 * answer, which the caller treats as "present, silent".
 *
 * Matches the working terminal recipe: DTR must be asserted (the IDF
 * USB-Serial/JTAG console withholds output otherwise) and the command is
 * "KYOping\n". Each read is raced against the deadline because Web Serial
 * reads never time out on their own.
 */
export async function pingKyo(
  port: SerialPort,
  onLog?: (message: string) => void,
  timeoutMs = 1000,
): Promise<KyoPingResult> {
  const log = (message: string): void => {
    onLog?.(message)
    console.log('[ping]', message)
  }
  let identity = ''
  try {
    const info = port.getInfo()
    identity = ` (VendorID 0x${(info.usbVendorId ?? 0).toString(16)} ProductID 0x${(info.usbProductId ?? 0).toString(16)})`
  } catch {
    // Identity unavailable; probe anyway.
  }
  log(`Probing port${identity}…`)
  try {
    await port.open({ baudRate: 115200 })
  } catch (error) {
    log(`Open failed: ${error instanceof Error ? error.message : String(error)}`)
    return { present: false, reply: null }
  }
  log('Port opened at 115200')
  let reply: string | null = null
  try {
    try {
      // The console withholds output until DTR is asserted — this is why a
      // bare terminal session sees replies and a naive Web Serial probe does
      // not.
      await port.setSignals({ dataTerminalReady: true, requestToSend: false })
      log('DTR asserted (console output enabled)')
    } catch (error) {
      log(`setSignals failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    try {
      const writer = port.writable?.getWriter()
      if (writer) {
        await writer.write(new TextEncoder().encode('KYOping\n'))
        writer.releaseLock()
        log('Sent "KYOping\\n" (8 bytes)')
      } else {
        log('Port has no writable stream')
      }
    } catch (error) {
      log(`Write failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    const reader = port.readable?.getReader()
    if (!reader) {
      log('Port has no readable stream')
    } else {
      let text = ''
      let chunks = 0
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          log('Read window elapsed')
          break
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const timedOut = new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), remaining)
        })
        let outcome: ReadableStreamReadResult<Uint8Array> | 'timeout'
        try {
          outcome = await Promise.race([reader.read(), timedOut])
        } catch (error) {
          log(`Read failed: ${error instanceof Error ? error.message : String(error)}`)
          break
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        if (outcome === 'timeout') {
          log('No data within the window')
          break
        }
        if (outcome.done) {
          log('Stream ended')
          break
        }
        if (outcome.value) {
          chunks += 1
          const decoded = new TextDecoder().decode(outcome.value)
          text += decoded
          log(`Read ${outcome.value.length} bytes: ${JSON.stringify(decoded)}`)
        }
      }
      try {
        await reader.cancel()
      } catch {
        // Stream already closed.
      }
      try {
        reader.releaseLock()
      } catch {
        // Stream already closed.
      }
      log(`Collected ${chunks} chunk(s), ${text.length} chars`)
      const lines = text
        .split(/\r\n|\r|\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.includes('KYOping'))
      reply = lines.length > 0 ? lines[lines.length - 1] : null
      log(reply ? `Reply: "${reply}"` : 'No reply line (after stripping the echo)')
    }
  } finally {
    try {
      await port.close()
      log('Port closed')
    } catch (error) {
      log(`Close failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { present: true, reply }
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
 * @param port reuse a port the caller already has; when omitted the browser
 *   shows the port picker first
 * @returns the application port that was reset
 */
export async function requestBootloaderMode(port?: SerialPort): Promise<SerialPort> {
  if (!('serial' in navigator)) {
    throw new Error('Web Serial is not available in this browser.')
  }

  const target =
    port ??
    (await navigator.serial.requestPort({ filters: KYO_DEVICE_FILTERS }))
  await target.open({ baudRate: 1200 })
  // Hold the line coding briefly so the firmware observes the 1200 baud request.
  await delay(150)
  try {
    await target.close()
  } catch {
    // The board may disconnect as soon as it reboots into the ROM bootloader,
    // which is the outcome we want. A failed close is not an error here.
  }
  return target
}

/**
 * Look for the ROM USB-Serial/JTAG download port among ports the user has
 * already granted — no interaction needed. Prefers the USB-Serial/JTAG
 * product ID, but accepts any Espressif port the browser granted so a
 * re-enumerated port with a custom PID is still found.
 */
export async function findGrantedDownloadPort(
  exclude?: SerialPort | null,
): Promise<SerialPort | null> {
  if (!('serial' in navigator) || typeof navigator.serial.getPorts !== 'function') {
    return null
  }
  try {
    const ports = await navigator.serial.getPorts()
    const candidates = ports.filter((port) => port !== exclude)
    const isEspressif = (port: SerialPort): boolean => {
      try {
        return port.getInfo().usbVendorId === ESPRESSIF_VID
      } catch {
        return false
      }
    }
    const isUsbJtag = (port: SerialPort): boolean => {
      try {
        const info = port.getInfo()
        return info.usbVendorId === ESPRESSIF_VID && info.usbProductId === USB_JTAG_SERIAL_PID
      } catch {
        return false
      }
    }
    return candidates.find(isUsbJtag) ?? candidates.find(isEspressif) ?? null
  } catch {
    return null
  }
}

/**
 * Wait for the ROM USB-Serial/JTAG port to appear among granted ports — for
 * example right after a 1200 baud touch re-enumerates the device.
 */
export async function waitForBootloaderPort(
  previous: SerialPort | null,
  timeoutMs = 2000,
): Promise<SerialPort | null> {
  const deadline = Date.now() + timeoutMs
  do {
    const match = await findGrantedDownloadPort(previous)
    if (match) return match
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

/**
 * True when the serial port went away while it was being used.
 *
 * This is expected while resetting a native-USB chip: the reset pulse reboots
 * it into download mode and the USB device re-enumerates, which invalidates the
 * open port object. Chrome reports that as a NetworkError, most often on
 * `setSignals` ("Failed to set control signals").
 */
export function isPortLostError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'NetworkError') {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return (
    /failed to set control signals|failed to read serial|failed to write serial|device lost|serial data stream stopped|cannot lock port|failed to open serial port|the port is already open/i.test(
      message,
    )
  )
}

export function describeError(error: unknown): string {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error'

  if (/failed to connect with the device/i.test(message)) {
    return (
      'The serial port opened, but the chip did not answer the bootloader handshake. ' +
      'If the device keeps appearing and disappearing in the port list, close any other app ' +
      'that is using the port and reconnect. If the port is stable, try a different ' +
      'Connection method under Advanced connection options, or use ' +
      '"Force download mode (1200 baud)" for native-USB boards.'
    )
  }
  if (/timed out waiting for packet header|failed to connect/i.test(message)) {
    return `${message} — the chip did not enter download mode. Try a different Connection method under Advanced connection options.`
  }
  if (/failed to set control signals|failed to read serial|failed to write serial/i.test(message)) {
    return (
      'The device rebooted while the app was talking to it, so the serial port went away. ' +
      'That is normal after a reset into download mode — the app looks for the re-enumerated ' +
      'port automatically. If nothing is found, connect again or use ' +
      '"Force download mode (1200 baud)".'
    )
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

  /** True once the port has been lost or explicitly disconnected. */
  get isClosed(): boolean {
    return this.closed
  }

  private constructor(transport: Transport, loader: ESPLoader, info: DeviceInfo) {
    this.transport = transport
    this.loader = loader
    this.info = info
  }

  static async connect(options: ConnectOptions): Promise<EspDevice> {
    if (!('serial' in navigator)) {
      throw new Error('Web Serial is not available in this browser.')
    }

    let port = options.port ?? (await navigator.serial.requestPort({
      filters: KYO_DEVICE_FILTERS,
    }))

    // Surface what the ROM itself says. A chip whose flash has no valid image
    // prints "invalid header" and reboots about once a second, which is what
    // makes its port blink in and out of the device list.
    let bootLoopNoted = false
    const log = (chunk: string): void => {
      options.onLog(chunk)
      if (!bootLoopNoted && /invalid header/i.test(chunk)) {
        bootLoopNoted = true
        options.onLog(
          'The chip keeps rebooting because its flash has no valid image (the ROM prints ' +
          '"invalid header"). The app keeps retrying the reset until it catches a boot ' +
          'window — keep the device plugged in.',
        )
      }
    }

    const terminal: IEspLoaderTerminal = {
      clean: () => undefined,
      writeLine: log,
      write: log,
    }

    const requestedMode = options.resetMode ?? 'auto'
    const portClass = classifyPort(port)

    // Native USB: the USB-Serial/JTAG reset sequence enters download mode and
    // is harmless when the chip is already waiting there, so it is the only
    // strategy the automatic mode needs. Syncing without a reset cannot
    // recover a boot-looping chip and only burns time on one.
    const chain: LoaderResetMode[] =
      requestedMode === 'auto'
        ? portClass.nativeUsb
          ? ['usb_reset']
          : ['default_reset']
        : [...RESET_CHAINS[requestedMode]]

    let lastError: unknown = null

    for (let index = 0; index < chain.length; index += 1) {
      const mode = chain[index]
      if (chain.length > 1) {
        options.onLog(`Connection attempt ${index + 1}/${chain.length} — ${RESET_LABELS[mode]}`)
      }

      // A boot-looping chip only shows a usable port for part of each second,
      // and every reset pulse can re-enumerate it. Retry the same mode several
      // times, reacquiring the re-enumerated port, until one attempt sticks.
      const attempts = portClass.nativeUsb && mode !== 'no_reset' ? 8 : 1
      const effectiveMode: LoaderResetMode = mode

      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const transport = new Transport(port, true)
        // esptool-js 0.7.1 records its cached DTR state only when DTR is true
        // (Transport.setSignals uses `if (dtr)`), and re-sends the cached DTR
        // after every RTS change (Transport.setRTS). A cleared DTR is
        // therefore silently re-asserted later, which leaves IO0 held low and
        // makes hard resets boot the chip into download mode instead of the
        // application (esptool-js#279). Keep the cache accurate so those
        // re-sends carry the real state.
        const dtrCache = transport as unknown as { _DTR_state: boolean }
        const originalSetSignals = transport.setSignals.bind(transport)
        transport.setSignals = (
          dtr?: boolean,
          rts?: boolean,
          breakSignal?: boolean,
        ): Promise<void> => {
          if (dtr !== undefined) dtrCache._DTR_state = dtr
          return originalSetSignals(dtr, rts, breakSignal)
        }
        // esptool-js sends its low-level traces to the console only. Hook them
        // so the ROM's own boot output (and the signature of a boot loop) is
        // visible in the app log instead of the browser console.
        transport.trace = (message: string): void => {
          if (
            /invalid header|boot:|waiting for download|serial port error|device lost/i.test(
              message,
            )
          ) {
            log(message)
          }
        }
        const loader = new ESPLoader({
          transport,
          baudrate: options.baudRate,
          terminal,
          debugLogging: true,
          // esptool-js 0.7.1's built-in USB-Serial/JTAG reset releases GPIO0
          // before the reset pulse, so the chip reboots into the application
          // and the port re-enumerates on every retry. Use the esptool.py
          // sequence instead.
          resetConstructors: {
            usbJTAGSerialReset: (resetTransport) => new CorrectUsbJtagSerialReset(resetTransport),
          },
          // A larger receive buffer prevents dropped bytes during high-baud writes.
          serialOptions: { bufferSize: 65536 },
        })

        try {
          const portInfo = transport.getInfo()
          if (portInfo) options.onLog(portInfo)

          await loader.main(effectiveMode)

          const chip = loader.chip
          const secure = loader.secureDownloadMode

          const [description, features, crystalFreq, mac, revision, flashSize] = await Promise.all([
            secure
              ? Promise.resolve(chip.CHIP_NAME)
              : orFallback(chip.getChipDescription(loader), chip.CHIP_NAME),
            secure ? Promise.resolve<string[]>([]) : orFallback(chip.getChipFeatures(loader), []),
            secure ? Promise.resolve(0) : orFallback(chip.getCrystalFreq(loader), 0),
            secure
              ? Promise.resolve('unavailable')
              : orFallback(chip.readMac(loader), 'unavailable'),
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
          // Closing and reopening the same port back to back races with the
          // OS releasing it; without this pause the next attempt fails to
          // open and the reset never gets a chance to run.
          await delay(300)

          const message = error instanceof Error ? error.message : String(error)
          const lost = isPortLostError(error)

          if (lost && attempt < attempts - 1) {
            // The port object died mid-handshake. The device re-enumerates
            // within a second; pick the fresh port object up and try again.
            options.onLog('The port went away mid-handshake — waiting for it to come back…')
            for (let wait = 0; wait < 5; wait += 1) {
              await delay(300)
              const reacquired = await findGrantedDownloadPort(port)
              if (reacquired) {
                port = reacquired
                break
              }
            }
            continue
          }

          if (OPEN_BUSY.test(message) && attempt < attempts - 1) {
            // The OS needs longer than the settle pause before the port can
            // be reopened; back off a little more each time.
            options.onLog('The port is not ready yet — retrying…')
            await delay(400 + attempt * 300)
            continue
          }

          // A permanent open failure means this port object is unusable;
          // another reset strategy cannot fix that.
          if (PORT_UNAVAILABLE.test(message)) break
          if (index < chain.length - 1) {
            options.onLog(`Connection attempt failed: ${message}`)
          }
          break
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

  /**
   * Hard-reset the chip so it boots the freshly written firmware.
   *
   * On the ESP32-S3 this is a port of esptool 5.x's own reset: clear the
   * "force download boot" RTC flag (without it the chip is stuck in download
   * mode across every reset — arduino-esp32#6762), then arm the RTC watchdog
   * so the chip resets itself. Both run over the bootloader protocol, so they
   * work even when the host's control-line writes are ignored, as they are
   * here. Other chips get the EN pulse.
   */
  async reboot(onLog?: (message: string) => void): Promise<void> {
    const log = (message: string): void => {
      onLog?.(message)
      console.log('[reset]', message)
    }
    if (this.closed) {
      log('Skipping the reset — the port is already gone.')
      return
    }

    if (this.info.chipName.startsWith('ESP32-S3')) {
      try {
        log('Clearing the force-download flag and arming the RTC watchdog…')
        try {
          // esptool.py ESP32S3ROM.hard_reset: without this, the chip stays
          // stuck in download mode across every reset.
          await this.loader.writeReg(0x6000812c, 0, 0x1) // RTC_CNTL_OPTION1
        } catch {
          // The ROM can answer oddly after this write; it still applies.
        }
        // esptool.py ESP32S3ROM.watchdog_reset: unlock, set a short timeout,
        // enable, lock — the watchdog then resets the chip on its own.
        await this.loader.writeReg(0x600080b0, 0x50d83aa1) // WDT protect unlock
        await this.loader.writeReg(0x6000809c, 2000) // WDT timeout
        await this.loader.writeReg(0x60008098, 0xd0000102) // WDT enable
        await this.loader.writeReg(0x600080b0, 0) // WDT lock
        await delay(500)
        log('Watchdog armed — the chip should reset and run the new firmware now.')
        return
      } catch (error) {
        log(
          `Watchdog reset failed: ${error instanceof Error ? error.message : String(error)}` +
          ' — falling back to the EN pulse.',
        )
      }
    }

    try {
      const transport = this.transport
      // Sequence verified in esptool-js#279 on USB-Serial/JTAG and UART-bridge
      // hardware: clear DTR through the transport first — both to release IO0
      // and to make its cached DTR state correct, because setRTS re-sends the
      // cached DTR after every RTS change — then pulse EN.
      await transport.setDTR(false) // IO0 high — boot the application
      await transport.setRTS(true) // EN low — chip in reset
      await delay(200)
      await transport.setRTS(false) // EN high — chip boots
      await delay(200) // the device re-enumerates after leaving the bus
      log('Reset sent — the device should be running the new firmware now.')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`The reset pulse failed: ${message}`)
      try {
        // Fall back to esptool's own reset helper before giving up quietly —
        // the flash itself has already succeeded at this point.
        await this.loader.after('hard_reset', true)
        log('Sent the fallback reset instead.')
      } catch {
        log('The fallback reset also failed; power-cycle the device to run the new firmware.')
      }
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
