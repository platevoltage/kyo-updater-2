import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react'
import {
  EspDevice,
  ESPRESSIF_VID,
  KYO_DEVICE_FILTERS,
  describeError,
  findGrantedAppPort,
  findGrantedDownloadPort,
  isPortLostError,
  isUserCancellation,
  requestBootloaderMode,
  waitForBootloaderPort,
  type DeviceInfo,
  type FlashImage,
  type ResetMode,
} from './lib/esp'
import {
  bundledBootApp0,
  bundledBootloader,
  bundledPartitions,
  fetchBundledImage,
} from './lib/bundled'
import './App.css'

type Status = 'idle' | 'connecting' | 'connected' | 'flashing' | 'restarting' | 'success'

interface FirmwareFile {
  id: string
  name: string
  size: number
  data: Uint8Array
  address: string
  /** Address was inferred from the filename and may be re-inferred on connect. */
  autoAddress: boolean
}

interface ProgressState {
  percent: number
  written: number
  total: number
}

const BAUD_RATES = [115200, 230400, 460800, 921600]
const MAX_LOG_LINES = 500
const ADDRESS_PATTERN = /^(?:0x)?([0-9a-f]+)$/i
const BUNDLED_NAMES = [bundledBootloader, bundledPartitions, bundledBootApp0]
  .filter((image) => image !== null)
  .map((image) => image.name)

function parseAddress(value: string): number | null {
  const match = value.trim().match(ADDRESS_PATTERN)
  if (!match) return null
  const parsed = Number.parseInt(match[1], 16)
  if (!Number.isFinite(parsed) || parsed > 0xffffffff) return null
  return parsed
}

function toHex(value: number): string {
  return `0x${value.toString(16)}`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function guessAddress(name: string, bootloaderOffset?: number): string {
  const lower = name.toLowerCase()
  if (lower.includes('merged')) return '0x0'
  if (lower.includes('bootloader')) return toHex(bootloaderOffset ?? 0x1000)
  if (lower.includes('boot_app0') || lower.includes('ota_data')) return '0xe000'
  if (lower.includes('partition')) return '0x8000'
  if (lower.includes('app') || lower.includes('firmware')) return '0x10000'
  return '0x0'
}

/**
 * True when a file looks like an application-only image but is addressed at
 * 0x0. Writing it there covers the bootloader, partition table and NVS.
 */
function isAppImageAtZero(file: FirmwareFile): boolean {
  if (parseAddress(file.address) !== 0) return false
  const lower = file.name.toLowerCase()
  if (lower.includes('merged')) return false
  return lower.includes('firmware') || (lower.includes('app') && !lower.includes('boot_app0'))
}

function createId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function App() {
  const [status, setStatus] = useState<Status>('idle')
  const [device, setDevice] = useState<DeviceInfo | null>(null)
  const [firmware, setFirmware] = useState<FirmwareFile[]>([])
  const [baudRate, setBaudRate] = useState(460800)
  const [resetMode, setResetMode] = useState<ResetMode>('auto')
  const [bootloaderReady, setBootloaderReady] = useState(false)
  const [eraseAll, setEraseAll] = useState(false)
  const [progress, setProgress] = useState<ProgressState | null>(null)
  const [log, setLog] = useState<string[]>([])
  // Tail of the log that has not been terminated by a newline yet. esptool's
  // own output arrives newline-terminated; our own status messages do not, so
  // the pending tail is rendered too instead of waiting for the next chunk.
  const [logTail, setLogTail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)

  const deviceRef = useRef<EspDevice | null>(null)
  const logBufferRef = useRef('')
  const logScrollRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const supported = typeof navigator !== 'undefined' && 'serial' in navigator
  const busy = status === 'connecting' || status === 'flashing' || status === 'restarting'
  const flashing = status === 'flashing' || status === 'restarting'
  const connected = device !== null

  // True when the browser has a granted port for the KYO link. This is
  // detection only — checking grants never opens the port, so it cannot reset
  // the device. Opening (and with it the 1200 baud reboot into download mode)
  // happens when the user flashes.
  const [available, setAvailable] = useState(false)

  const refreshAvailability = useCallback(async () => {
    if (!('serial' in navigator)) return
    try {
      const granted = await findGrantedDownloadPort()
      setAvailable(granted !== null)
    } catch {
      setAvailable(false)
    }
  }, [])

  useEffect(() => {
    if (!('serial' in navigator)) return
    // Defer the first check so no state is set synchronously in the effect.
    const initial = setTimeout(() => {
      void refreshAvailability()
    }, 0)
    const onChange = (): void => {
      void refreshAvailability()
    }
    navigator.serial.addEventListener('connect', onChange)
    navigator.serial.addEventListener('disconnect', onChange)
    return () => {
      clearTimeout(initial)
      navigator.serial.removeEventListener('connect', onChange)
      navigator.serial.removeEventListener('disconnect', onChange)
    }
  }, [refreshAvailability])

  const appendLog = useCallback((chunk: string) => {
    const combined = logBufferRef.current + chunk
    const lines = combined.split(/\r\n|\r|\n/)
    logBufferRef.current = lines.pop() ?? ''
    const completed = lines.filter((line) => line.trim().length > 0)
    if (completed.length > 0) {
      setLog((previous) => [...previous, ...completed].slice(-MAX_LOG_LINES))
    }
    setLogTail(logBufferRef.current)
  }, [])

  useEffect(() => {
    const node = logScrollRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [log])

  useEffect(() => {
    if (!flashing) return
    const warnBeforeClose = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnBeforeClose)
    return () => window.removeEventListener('beforeunload', warnBeforeClose)
  }, [flashing])

  useEffect(() => {
    return () => {
      void deviceRef.current?.disconnect()
    }
  }, [])

  const addressErrors = useMemo(() => {
    const errors = new Map<string, string>()
    const ranges: Array<{ id: string; name: string; start: number; end: number }> = []

    for (const file of firmware) {
      const parsed = parseAddress(file.address)
      if (parsed === null) {
        errors.set(file.id, 'Enter a hex address below 0xFFFFFFFF, e.g. 0x0 or 0x10000.')
      } else if (parsed % 0x1000 !== 0) {
        errors.set(file.id, 'The address must be 4 KB aligned (for example 0x0 or 0x10000).')
      } else {
        ranges.push({
          id: file.id,
          name: file.name,
          start: parsed,
          end: parsed + file.size,
        })
      }
    }

    for (let i = 0; i < ranges.length; i += 1) {
      for (let j = i + 1; j < ranges.length; j += 1) {
        const first = ranges[i]
        const second = ranges[j]
        if (first.start < second.end && second.start < first.end) {
          if (!errors.has(first.id)) {
            errors.set(first.id, `Overlaps ${second.name} in flash.`)
          }
          if (!errors.has(second.id)) {
            errors.set(second.id, `Overlaps ${first.name} in flash.`)
          }
        }
      }
    }

    return errors
  }, [firmware])

  const totalSize = useMemo(
    () => firmware.reduce((sum, file) => sum + file.size, 0),
    [firmware],
  )

  const appImagesAtZero = useMemo(() => firmware.filter(isAppImageAtZero), [firmware])

  const completeImageSet = useMemo(() => {
    const bootloaderOffset = device?.bootloaderOffset ?? 0
    if (appImagesAtZero.length > 0) return false

    const merged = firmware.some(
      (file) => /merged/i.test(file.name) && parseAddress(file.address) === 0,
    )
    if (merged) return true

    const addresses = new Set(firmware.map((file) => parseAddress(file.address)))
    const hasBootloader = bundledBootloader !== null || addresses.has(bootloaderOffset)
    const hasPartitions = bundledPartitions !== null || addresses.has(0x8000)
    const hasApp = addresses.has(0x10000)
    return hasBootloader && hasPartitions && hasApp
  }, [appImagesAtZero, device, firmware])

  const eraseIncomplete = eraseAll && !completeImageSet

  const canFlash =
    supported &&
    !busy &&
    firmware.length > 0 &&
    addressErrors.size === 0 &&
    !eraseIncomplete

  const statusLabel =
    status === 'connecting'
      ? 'Connecting'
      : status === 'flashing'
        ? 'Flashing'
        : status === 'restarting'
          ? 'Restarting'
          : status === 'success'
            ? 'Complete'
            : device
              ? 'Connected'
              : available
                ? 'Available'
                : 'Not connected'

  const connect = useCallback(
    async (overrides?: { port?: SerialPort; resetMode?: ResetMode }): Promise<boolean> => {
      setError(null)
      setProgress(null)
      setStatus('connecting')

      const finishConnect = async (target: SerialPort, mode: ResetMode): Promise<boolean> => {
        const nextDevice = await EspDevice.connect({
          baudRate,
          resetMode: mode,
          port: target,
          onLog: appendLog,
          onLost: () => {
            deviceRef.current = null
            setDevice(null)
            setStatus('idle')
            setError('The device disconnected. Reconnect it to continue.')
          },
        })
        deviceRef.current = nextDevice
        setDevice(nextDevice.info)
        // Files can be chosen before the chip is known. Re-infer the
        // bootloader address now that the chip family (and its bootloader
        // offset) is available; never override an address the user edited.
        setFirmware((previous) =>
          previous.map((file) =>
            file.autoAddress
              ? {
                  ...file,
                  address: guessAddress(file.name, nextDevice.info.bootloaderOffset),
                }
              : file,
          ),
        )
        setStatus('connected')
        setBootloaderReady(false)
        return true
      }

      let port: SerialPort | null = null

      try {
        // This updater is dedicated to a single device: use the download-mode
        // port the browser has already granted without showing the picker.
        // The picker only appears the first time, when nothing is granted yet.
        if (!overrides?.port) {
          const granted = await findGrantedDownloadPort()
          if (granted) {
            port = granted
            appendLog('Using the download-mode port the browser already granted…')
          }
        }
        if (!port) {
          // Only Espressif devices in the picker — the updater is dedicated to
          // one board, so nothing else should be selectable.
          port = await navigator.serial.requestPort({
            filters: KYO_DEVICE_FILTERS,
          })
        }
        const mode = overrides?.resetMode ?? resetMode

        let portInfo: SerialPortInfo | null = null
        try {
          portInfo = port.getInfo()
        } catch {
          portInfo = null
        }
        const nativeUsb = portInfo?.usbVendorId === ESPRESSIF_VID

        if (mode === 'auto' && nativeUsb) {
          // The KYO link uses its USB-Serial/JTAG peripheral in run mode and
          // download mode alike and ignores control-line resets, so always
          // enter download mode with the 1200 baud touch (a line-coding
          // change the peripheral handles itself).
          appendLog('Native USB port — rebooting the device into download mode…')
          const previous = await requestBootloaderMode(port)
          setBootloaderReady(true)
          const romPort = await waitForBootloaderPort(previous, 4000)
          if (romPort) {
            appendLog('Found the download-mode port — connecting…')
            return await finishConnect(romPort, 'no-reset')
          }
          try {
            // The ROM may have come back on the same port without
            // re-enumerating.
            return await finishConnect(previous, 'no-reset')
          } catch {
            // The download-mode port is a different USB device. The browser
            // needs permission for it once; the notice below covers that.
            setStatus('idle')
            return false
          }
        }

        return await finishConnect(port, mode)
      } catch (caught) {
        if (isUserCancellation(caught)) {
          setStatus('idle')
          return false
        }

        // Resetting a native-USB chip reboots it into download mode and the
        // USB device re-enumerates, killing the port object mid-use (Chrome
        // reports that as a NetworkError on setSignals/open/read). Follow the
        // re-enumeration instead of showing an error.
        if (isPortLostError(caught)) {
          appendLog('The device rebooted while connecting — looking for the download-mode port…')
          setBootloaderReady(true)
          const romPort = port ? await waitForBootloaderPort(port, 5000) : null
          if (romPort) {
            appendLog('Found the download-mode port — connecting…')
            try {
              return await finishConnect(romPort, 'auto')
            } catch {
              setStatus('idle')
              return false
            }
          }
          try {
            // The port object may have survived after all; try it once more.
            if (port) return await finishConnect(port, 'auto')
          } catch {
            // The download-mode port needs permission once; the notice below
            // explains how to finish.
          }
          setStatus('idle')
          return false
        }

        setError(describeError(caught))
        setStatus('idle')
        return false
      }
    },
    [appendLog, baudRate, resetMode],
  )

  const handleConnect = useCallback(() => connect(), [connect])

  const handleBootloaderReset = useCallback(async () => {
    setError(null)
    setStatus('connecting')
    try {
      appendLog('Sending the 1200 baud bootloader request…')
      // Touch the application port when it is already granted; the picker only
      // appears if the application identity has never been granted.
      const appPort = await findGrantedAppPort()
      const previous = await requestBootloaderMode(appPort ?? undefined)
      setBootloaderReady(true)
      appendLog('Device reset. Looking for the download-mode port…')

      const port = await waitForBootloaderPort(previous, 4000)
      if (port) {
        appendLog('Found the download-mode port, connecting…')
        await connect({ port, resetMode: 'no-reset' })
        return
      }

      appendLog('The device did not re-enumerate — trying the same port…')
      await connect({ port: previous, resetMode: 'no-reset' })
    } catch (caught) {
      if (isUserCancellation(caught)) {
        setStatus('idle')
        return
      }
      // The reset went out, but the new download-mode port may still need
      // permission; the notice below explains how to finish. A dead port on
      // the old device is expected in that case, so keep the message quiet.
      if (
        !/failed to open serial port|not found|cannot lock port/i.test(
          caught instanceof Error ? caught.message : String(caught),
        )
      ) {
        setError(describeError(caught))
      }
      setStatus('idle')
    }
  }, [appendLog, connect])

  const handleConnectBootloaderPort = useCallback(async () => {
    try {
      const port = await navigator.serial.requestPort({
        filters: KYO_DEVICE_FILTERS,
      })
      await connect({ port, resetMode: 'no-reset' })
    } catch (caught) {
      if (isUserCancellation(caught)) {
        setStatus('idle')
        return
      }
      setError(describeError(caught))
      setStatus('idle')
    }
  }, [connect])

  /**
   * Connect to the KYO link for an upload or reset, entirely automatically.
   *
   * The device presents the same VID/PID in run mode and download mode and
   * ignores control-line resets, so the flow always enters download mode via
   * the 1200 baud touch (handled by the USB-Serial/JTAG peripheral) and then
   * connects to the port it comes back on. The one-time pairing happens
   * FIRST, while the click's user gesture is fresh — requestPort is rejected
   * outside a user gesture.
   */
  const ensureConnected = useCallback(async (): Promise<EspDevice | null> => {
    let current = deviceRef.current
    if (current?.isClosed) {
      current = null
    }
    if (current) return current

    let port = await findGrantedAppPort()
    if (!port) {
      try {
        port = await navigator.serial.requestPort({ filters: KYO_DEVICE_FILTERS })
      } catch (caught) {
        if (isUserCancellation(caught)) {
          setStatus('idle')
          return null
        }
        setError(describeError(caught))
        setStatus('idle')
        return null
      }
    }

    appendLog('Rebooting the KYO link into download mode…')
    try {
      await requestBootloaderMode(port)
    } catch (caught) {
      if (isUserCancellation(caught)) {
        setStatus('idle')
        return null
      }
      // The port can vanish mid-touch as the device re-enumerates; try once
      // more on the same object, which usually survives on macOS.
      await new Promise((resolve) => setTimeout(resolve, 700))
      try {
        await requestBootloaderMode(port)
      } catch (caughtAgain) {
        setError(describeError(caughtAgain))
        setStatus('idle')
        return null
      }
    }
    setBootloaderReady(true)

    // Follow the device to its download-mode port — often the same object.
    const romPort = (await waitForBootloaderPort(port, 4000)) ?? port
    appendLog('Connecting to the download-mode port…')
    const ok = await connect({ port: romPort, resetMode: 'no-reset' })
    current = deviceRef.current
    if (ok && current) return current

    // The download-mode identity may need its one-time pairing; connect()
    // shows the pairing notice in that case.
    setStatus('idle')
    return null
  }, [appendLog, connect])

  const handleDisconnect = useCallback(async () => {
    const current = deviceRef.current
    deviceRef.current = null
    setDevice(null)
    setStatus('idle')
    setProgress(null)
    setBootloaderReady(false)
    await current?.disconnect()
  }, [])

  /** Hard-reset the device over the protocol, connecting first if needed. */
  const handleResetDevice = useCallback(async () => {
    const current = await ensureConnected()
    if (!current) return
    appendLog('Resetting the device…')
    try {
      await current.reboot(appendLog)
    } catch (error) {
      console.error('[reset] unexpected failure', error)
    }
  }, [ensureConnected, appendLog])

  const ingestFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const all = Array.from(fileList)
      const bins = all.filter((file) => file.name.toLowerCase().endsWith('.bin'))
      const usable = bins.filter((file) => file.size > 0)

      if (usable.length === 0) {
        setError('Choose a non-empty .bin firmware file.')
        return
      }

      try {
        const loaded = await Promise.all(
          usable.map(async (file) => ({
            id: createId(),
            name: file.name,
            size: file.size,
            data: new Uint8Array(await file.arrayBuffer()),
            // Infer from the filename for both single and multi-file drops, so
            // dropping firmware.bin alone does not silently target 0x0 and
            // overwrite the bootloader.
            address: guessAddress(file.name, device?.bootloaderOffset),
            autoAddress: true,
          })),
        )
        setFirmware((previous) => [...previous, ...loaded])
        setError(
          usable.length !== all.length
            ? 'Some files were skipped — only non-empty .bin images are supported.'
            : null,
        )
      } catch (caught) {
        setError(describeError(caught))
      }
    },
    [device?.bootloaderOffset],
  )

  const handleFilesChosen = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      if (event.target.files) void ingestFiles(event.target.files)
      event.target.value = ''
    },
    [ingestFiles],
  )

  const handleDrop = useCallback(
    (event: DragEvent<HTMLLabelElement>) => {
      event.preventDefault()
      setDragging(false)
      if (busy) return
      if (event.dataTransfer.files.length > 0) void ingestFiles(event.dataTransfer.files)
    },
    [busy, ingestFiles],
  )

  const updateAddress = useCallback((id: string, address: string) => {
    setFirmware((previous) =>
      previous.map((file) =>
        file.id === id ? { ...file, address, autoAddress: false } : file,
      ),
    )
  }, [])

  const removeFile = useCallback((id: string) => {
    setFirmware((previous) => previous.filter((file) => file.id !== id))
  }, [])

  const handleFlash = useCallback(async () => {
    if (firmware.length === 0 || busy) return

    // Upload connects and enters download mode entirely automatically.
    const current = await ensureConnected()
    if (!current) return

    const planned: Array<{ name: string; data: Uint8Array; address: number }> = []
    for (const file of firmware) {
      const address = parseAddress(file.address)
      if (address === null) {
        setError(`Enter a valid hex address for ${file.name}.`)
        return
      }
      if (address % 0x1000 !== 0) {
        setError(`The flash address for ${file.name} must be 4 KB aligned.`)
        return
      }
      planned.push({ name: file.name, data: file.data, address })
    }

    if (appImagesAtZero.length > 0) {
      const names = appImagesAtZero.map((file) => file.name).join(', ')
      const confirmed = window.confirm(
        `${names} is set to flash at 0x0, where the bootloader and partition table live. ` +
          'Flashing it there overwrites those regions and can leave the device unbootable. ' +
          'For an app-only update use 0x10000 instead. Flash anyway?',
      )
      if (!confirmed) return
    }

    setError(null)
    setStatus('flashing')
    setProgress({
      percent: 0,
      written: 0,
      total: planned.reduce((sum, image) => sum + image.data.length, 0),
    })

    try {
      const covers = (address: number) =>
        planned.some(
          (image) => address >= image.address && address < image.address + image.data.length,
        )

      if (!covers(current.info.bootloaderOffset) && bundledBootloader) {
        appendLog(
          `Including bundled ${bundledBootloader.name} at ${toHex(current.info.bootloaderOffset)}.`,
        )
        planned.unshift({
          name: bundledBootloader.name,
          data: await fetchBundledImage(bundledBootloader),
          address: current.info.bootloaderOffset,
        })
      }

      if (!covers(0x8000) && bundledPartitions) {
        appendLog(`Including bundled ${bundledPartitions.name} at 0x8000.`)
        planned.unshift({
          name: bundledPartitions.name,
          data: await fetchBundledImage(bundledPartitions),
          address: 0x8000,
        })
      }

      if (!covers(0xe000) && bundledBootApp0) {
        appendLog(`Including bundled ${bundledBootApp0.name} at 0xe000.`)
        planned.unshift({
          name: bundledBootApp0.name,
          data: await fetchBundledImage(bundledBootApp0),
          address: 0xe000,
        })
      }

      // Bundled images are inserted here, not in the UI list, so they must be
      // checked for collisions with whatever the user selected.
      const sorted = [...planned].sort((first, second) => first.address - second.address)
      for (let index = 1; index < sorted.length; index += 1) {
        const previous = sorted[index - 1]
        const next = sorted[index]
        if (next.address < previous.address + previous.data.length) {
          throw new Error(
            `${next.name} at ${toHex(next.address)} overlaps ${previous.name} in flash.`,
          )
        }
      }

      const totalBytes = planned.reduce((sum, image) => sum + image.data.length, 0)
      setProgress({ percent: 0, written: 0, total: totalBytes })

      const includesBootloader = covers(current.info.bootloaderOffset)
      if (!includesBootloader) {
        appendLog('Checking whether the flash already has a bootloader…')
        const present = await current.bootloaderPresent()
        if (present === false) {
          throw new Error(
            'There is no bootloader at the start of the flash, so an app-only image ' +
              'cannot start. Put bootloader.bin in src/lib, or select bootloader.bin, ' +
              'partitions.bin and firmware.bin together.',
          )
        }
        if (present === true) {
          appendLog('Bootloader found — app-only update looks safe.')
        } else {
          appendLog('Could not read the bootloader region; continuing anyway.')
        }
      }

      const images: FlashImage[] = planned.map(({ data, address }) => ({ data, address }))
      await current.flash(images, { eraseAll }, ({ fileIndex, written, total }) => {
        const completed = images
          .slice(0, fileIndex)
          .reduce((sum, image) => sum + image.data.length, 0)
        const currentSize = images[fileIndex]?.data.length ?? 0
        const fraction = total > 0 ? Math.min(written / total, 1) : 0
        const done = completed + fraction * currentSize
        setProgress({
          percent: totalBytes > 0 ? (done / totalBytes) * 100 : 0,
          written: Math.round(done),
          total: totalBytes,
        })
      })

      setStatus('restarting')
      setProgress({ percent: 100, written: totalBytes, total: totalBytes })
      // Reset over the bootloader protocol: clear the force-download RTC flag,
      // then arm the RTC watchdog — no control lines needed.
      await current.reboot(appendLog)
      await current.disconnect()
      deviceRef.current = null
      setDevice(null)
      // A destructive option should not stay armed for the next update.
      setEraseAll(false)
      setStatus('success')
    } catch (caught) {
      setError(describeError(caught))
      if (deviceRef.current) {
        setStatus('connected')
      } else {
        setStatus('idle')
        setDevice(null)
      }
    }
  }, [appImagesAtZero, appendLog, busy, ensureConnected, eraseAll, firmware])

  const resetAfterSuccess = useCallback(() => {
    setStatus('idle')
    setProgress(null)
    setError(null)
  }, [])

  const progressPercent = Math.round(progress?.percent ?? 0)

  return (
    <div className="page">
      <header className="site-header">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            K
          </span>
          <span className="brand-text">
            <strong>KYO</strong>
            <span>Firmware Updater</span>
          </span>
        </div>
        <span className="header-badge">
          <span className="dot" aria-hidden="true" />
          USB Serial
        </span>
      </header>

      <main className="main">
        <section className="hero">
          <p className="eyebrow">ESP32 · Web Serial</p>
          <h1>Update your device over USB</h1>
          <p className="lede">
            Flash firmware straight from your browser. No desktop tools, and none of the
            guesswork of copying files onto a mass-storage volume.
          </p>
        </section>

        {!supported && (
          <div className="banner banner-warn" role="alert">
            <div>
              <strong>This browser cannot talk to serial devices.</strong>
              <p>
                Open this page in Chrome or Edge on a desktop computer, over HTTPS or
                localhost.
              </p>
            </div>
          </div>
        )}

        {error && (
          <div className="banner banner-error" role="alert">
            <div>
              <strong>Something needs attention</strong>
              <p>{error}</p>
            </div>
            <button type="button" className="banner-close" onClick={() => setError(null)}>
              Dismiss
            </button>
          </div>
        )}

        {status === 'success' && (
          <div className="banner banner-success" role="status">
            <span className="success-check" aria-hidden="true">
              ✓
            </span>
            <div>
              <strong>Update complete</strong>
              <p>Every image was written and verified. Your device is restarting.</p>
            </div>
            <button type="button" className="btn btn-quiet" onClick={resetAfterSuccess}>
              Flash another device
            </button>
          </div>
        )}

        <div className="steps">
          <section className="card" aria-labelledby="connect-heading">
            <header className="card-head">
              <span className="step" aria-hidden="true">
                1
              </span>
              <div className="card-title">
                <h2 id="connect-heading">KYO link</h2>
                <p>Plug it in with a USB cable that carries data.</p>
              </div>
              <span className={`pill ${connected ? 'pill-on' : ''} ${busy ? 'pill-busy' : ''}`}>
                <span className="dot" aria-hidden="true" />
                {statusLabel}
              </span>
            </header>

            <div className="card-body">
              <div className="connect-row">
                <div className="connect-copy">
                  <strong>
                    {device
                      ? device.description
                      : available
                        ? 'KYO link available'
                        : 'No KYO link detected'}
                  </strong>
                  <span>
                    {device
                      ? 'Bootloader connected. Ready to flash.'
                      : available
                        ? 'Press Flash firmware — download mode happens automatically.'
                        : 'Plug the KYO link in over USB, then pair it once.'}
                  </span>
                </div>

                {connected ? (
                  <div className="connect-actions">
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => void handleResetDevice()}
                      disabled={busy}
                    >
                      Reset device
                    </button>
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => void handleDisconnect()}
                      disabled={busy}
                    >
                      Disconnect
                    </button>
                  </div>
                ) : available ? (
                  <span className="pill pill-on">
                    <span className="dot" aria-hidden="true" />
                    Ready
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleConnect()}
                    disabled={!supported || busy}
                  >
                    {status === 'connecting' ? (
                      <span className="spinner" aria-hidden="true" />
                    ) : (
                      <svg
                        className="button-icon"
                        viewBox="0 0 24 24"
                        width="17"
                        height="17"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M9 3v5m6-5v5M7 8h10v3a5 5 0 0 1-5 5 5 5 0 0 1-5-5V8Zm5 8v5"
                          stroke="currentColor"
                          strokeWidth="1.7"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                    {status === 'connecting' ? 'Connecting…' : 'Pair KYO link'}
                  </button>
                )}
              </div>

              {!connected && supported && (
                <div className="connect-extra">
                  <div className="connect-actions">
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => void handleBootloaderReset()}
                      disabled={busy}
                    >
                      Force download mode (1200 baud)
                    </button>
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => void handleResetDevice()}
                      disabled={busy}
                    >
                      Reset device
                    </button>
                  </div>
                  <p className="hint">
                    <strong>Force download mode</strong> resets the device into its ROM
                    bootloader over USB, then connects to the port it comes back on.
                    <strong> Reset device</strong> runs the post-flash hard reset, cycling
                    through strategies as we debug it.
                  </p>
                </div>
              )}

              {bootloaderReady && !connected && (
                <div className="notice connect-notice">
                  <p>
                    The device was reset at 1200 baud. Select the new download-mode port
                    (often <code>usbmodem1101</code>) to finish connecting.
                  </p>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleConnectBootloaderPort()}
                    disabled={busy}
                  >
                    Select download-mode port
                  </button>
                </div>
              )}

              {device && (
                <dl className="device-grid">
                  <div>
                    <dt>Chip</dt>
                    <dd>{device.chipName}</dd>
                  </div>
                  <div>
                    <dt>MAC address</dt>
                    <dd>{device.mac}</dd>
                  </div>
                  <div>
                    <dt>Flash size</dt>
                    <dd>{device.flashSize ?? 'Unknown'}</dd>
                  </div>
                  <div>
                    <dt>Crystal</dt>
                    <dd>{device.crystalFreq > 0 ? `${device.crystalFreq} MHz` : 'Unknown'}</dd>
                  </div>
                  {device.revision !== undefined && (
                    <div>
                      <dt>Revision</dt>
                      <dd>v{device.revision}</dd>
                    </div>
                  )}
                  {device.features.length > 0 && (
                    <div className="device-features">
                      <dt>Features</dt>
                      <dd>{device.features.join(' · ')}</dd>
                    </div>
                  )}
                </dl>
              )}

              {device?.secureDownloadMode && (
                <p className="notice">
                  Secure Download Mode is enabled. Only flashing is available, and some chip
                  details cannot be read.
                </p>
              )}

              <details className="advanced">
                <summary>Advanced connection options</summary>
                <div className="advanced-body">
                  <label className="field">
                    <span>Baud rate</span>
                    <select
                      value={baudRate}
                      onChange={(event) => setBaudRate(Number(event.target.value))}
                      disabled={connected || busy}
                    >
                      {BAUD_RATES.map((rate) => (
                        <option key={rate} value={rate}>
                          {rate.toLocaleString()} baud
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Connection method</span>
                    <select
                      value={resetMode}
                      onChange={(event) => setResetMode(event.target.value as ResetMode)}
                      disabled={connected || busy}
                    >
                      <option value="auto">Automatic (detect download mode, then reset)</option>
                      <option value="uart">USB-UART auto-reset (DTR/RTS)</option>
                      <option value="usb-jtag">USB-JTAG reset (native USB)</option>
                      <option value="no-reset">No reset (already in download mode)</option>
                    </select>
                  </label>
                  <p className="hint">
                    Higher rates are faster. If connecting or flashing fails, try 115,200.
                  </p>
                </div>
              </details>

              {!device && (
                <p className="hint">
                  {resetMode === 'no-reset' ? (
                    <>
                      Make sure the device is already in download mode before choosing the
                      serial port. Nothing will be toggled on DTR/RTS.
                    </>
                  ) : resetMode === 'usb-jtag' ? (
                    <>
                      Use this for chips that expose their own native USB port
                      (USB-Serial/JTAG). If the port disappears after connecting, pick the
                      new port and try again.
                    </>
                  ) : (
                    <>
                      The browser cannot tell whether your board has an auto-reset circuit. If
                      the handshake fails, try <strong>No reset</strong> or{' '}
                      <strong>USB-JTAG reset</strong> above — most boards do not need anything
                      else. Native-USB application ports are rebooted into download mode
                      automatically at 1200 baud.
                    </>
                  )}
                </p>
              )}
            </div>
          </section>

          <section className="card" aria-labelledby="firmware-heading">
            <header className="card-head">
              <span className="step" aria-hidden="true">
                2
              </span>
              <div className="card-title">
                <h2 id="firmware-heading">Choose firmware</h2>
                <p>Select the application image (firmware.bin).</p>
              </div>
              <span className={`pill ${firmware.length > 0 ? 'pill-on' : ''}`}>
                {firmware.length} file{firmware.length === 1 ? '' : 's'}
              </span>
            </header>

            <div className="card-body">
              <label
                className={`dropzone ${dragging ? 'is-dragging' : ''} ${busy ? 'is-disabled' : ''}`}
                tabIndex={busy ? -1 : 0}
                onKeyDown={(event) => {
                  if (busy) return
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    fileInputRef.current?.click()
                  }
                }}
                onDragEnter={(event) => {
                  event.preventDefault()
                  if (!busy) setDragging(true)
                }}
                onDragOver={(event) => event.preventDefault()}
                onDragLeave={(event) => {
                  event.preventDefault()
                  setDragging(false)
                }}
                onDrop={handleDrop}
              >
                <input
                  ref={fileInputRef}
                  className="visually-hidden"
                  type="file"
                  accept=".bin,application/octet-stream"
                  multiple
                  tabIndex={-1}
                  onChange={handleFilesChosen}
                  disabled={busy}
                />
                <span className="drop-icon" aria-hidden="true">
                  <svg viewBox="0 0 24 24" width="26" height="26" fill="none">
                    <path
                      d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M5 16v2a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </span>
                <span className="drop-title">
                  Drop firmware here or <span className="link">browse</span>
                </span>
                <span className="drop-sub">
                  .bin only · usually just firmware.bin; merged images also work
                </span>
              </label>

              {firmware.length > 0 && (
                <ul className="file-list">
                  {firmware.map((file) => {
                    const addressError = addressErrors.get(file.id)
                    const invalid = addressError !== undefined
                    return (
                      <li className="file-row" key={file.id}>
                        <div className="file-main">
                          <span className="file-badge" aria-hidden="true">
                            BIN
                          </span>
                          <div className="file-meta">
                            <strong title={file.name}>{file.name}</strong>
                            <span>{formatBytes(file.size)}</span>
                          </div>
                        </div>

                        <label className={`address-field ${invalid ? 'is-invalid' : ''}`}>
                          <span>Address</span>
                          <input
                            value={file.address}
                            onChange={(event) => updateAddress(file.id, event.target.value)}
                            disabled={busy}
                            spellCheck={false}
                            autoComplete="off"
                            aria-label={`Flash address for ${file.name}`}
                            aria-invalid={invalid}
                          />
                        </label>

                        <button
                          type="button"
                          className="icon-button"
                          onClick={() => removeFile(file.id)}
                          disabled={busy}
                          aria-label={`Remove ${file.name}`}
                        >
                          ×
                        </button>

                        {addressError && (
                          <p className="file-error is-error">{addressError}</p>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}

              {BUNDLED_NAMES.length > 0 && (
                <p className="hint bundled-hint">
                  Bundled board images are added automatically when your selection does not
                  already contain them: <strong>{BUNDLED_NAMES.join(', ')}</strong>. You only
                  need to choose the application image.
                </p>
              )}

              {!bundledBootloader && (
                <p className="notice">
                  <strong>bootloader.bin is missing from src/lib.</strong> App-only updates
                  still work on a device that already has a bootloader, but a fully erased
                  chip cannot be recovered until you add it.
                </p>
              )}

              {appImagesAtZero.length > 0 && (
                <p className="notice">
                  <strong>Check the address.</strong>{' '}
                  {appImagesAtZero.map((file) => file.name).join(', ')}{' '}
                  {appImagesAtZero.length === 1 ? 'looks' : 'look'} like an application{' '}
                  {appImagesAtZero.length === 1 ? 'image' : 'images'} but is set to{' '}
                  <code>0x0</code>. That overwrites the bootloader and partition table. Use{' '}
                  <code>0x10000</code> for an app-only update. If this really is a merged
                  image, set it back to <code>0x0</code> and confirm the warning when flashing.
                </p>
              )}

              <div className="firmware-footer">
                <p className="hint">
                  Merged images start at <code>0x0</code>; a standalone app image starts at{' '}
                  <code>0x10000</code>. Bundled board images are added automatically.
                </p>
                <button
                  type="button"
                  className="btn btn-quiet"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busy}
                >
                  Add another file
                </button>
              </div>

              {firmware.length > 0 && (
                <p className="total-line">
                  {firmware.length} selected image{firmware.length === 1 ? '' : 's'} ·{' '}
                  {formatBytes(totalSize)}
                </p>
              )}
            </div>
          </section>

          <section className="card" aria-labelledby="flash-heading">
            <header className="card-head">
              <span className="step" aria-hidden="true">
                3
              </span>
              <div className="card-title">
                <h2 id="flash-heading">Flash it</h2>
                <p>The firmware is verified after it is written.</p>
              </div>
              <span className={`pill ${flashing ? 'pill-busy' : connected ? 'pill-on' : ''}`}>
                {flashing ? 'In progress' : connected ? 'Ready' : 'Waiting'}
              </span>
            </header>

            <div className="card-body">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={eraseAll}
                  onChange={(event) => setEraseAll(event.target.checked)}
                  disabled={busy}
                />
                <span>
                  <strong>Erase entire flash first</strong>
                  <small>Removes saved settings, Wi-Fi credentials and NVS data.</small>
                </span>
              </label>

              {eraseIncomplete && (
                <p className="notice">
                  <strong>A full erase also removes the bootloader and partition table.</strong>{' '}
                  The selection needs a bootloader, a partition table and an application
                  image, or a merged image at <code>0x0</code>. Images bundled in{' '}
                  <code>src/lib</code> are included automatically; otherwise select all four
                  files.
                </p>
              )}

              {progress && (status === 'flashing' || status === 'restarting') && (
                <div className="progress-block">
                  <div
                    className="progress-track"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progressPercent}
                    aria-label="Flash progress"
                  >
                    <div className="progress-fill" style={{ width: `${progressPercent}%` }} />
                  </div>
                  <div className="progress-meta">
                    <span>
                      {status === 'restarting'
                        ? 'Restarting device…'
                        : `Writing ${formatBytes(progress.written)} of ${formatBytes(progress.total)}`}
                    </span>
                    <span>{progressPercent}%</span>
                  </div>
                </div>
              )}

              <button
                type="button"
                className="btn btn-primary btn-large"
                onClick={() => void handleFlash()}
                disabled={!canFlash || flashing}
              >
                {flashing ? (
                  <span className="spinner" aria-hidden="true" />
                ) : (
                  <span className="bolt-icon" aria-hidden="true">
                    ⚡
                  </span>
                )}
                {status === 'flashing'
                  ? 'Flashing…'
                  : status === 'restarting'
                    ? 'Restarting…'
                    : 'Flash firmware'}
              </button>

              <p className="hint centered">
                {!supported
                  ? 'Use a desktop browser with Web Serial support.'
                  : firmware.length === 0
                    ? 'Choose a firmware file first.'
                    : eraseIncomplete
                      ? 'Add the bootloader and partition table, or turn off the full erase.'
                      : !connected
                        ? 'Press to connect the device and start flashing.'
                        : 'Keep the cable connected until the device restarts.'}
              </p>
            </div>
          </section>
        </div>

        {log.length > 0 && (
          <section className="log-card" aria-label="Activity log">
            <header className="log-head">
              <h2>Activity log</h2>
              <button
                type="button"
                className="btn-link"
                onClick={() => {
                  logBufferRef.current = ''
                  setLog([])
                  setLogTail('')
                }}
              >
                Clear
              </button>
            </header>
            <div className="log" ref={logScrollRef} role="log" aria-live="polite">
              {log.map((line, index) => (
                <div
                  key={index}
                  className={
                    /error|fail|invalid|timed out|timeout/i.test(line) ? 'log-line log-error' : 'log-line'
                  }
                >
                  {line}
                </div>
              ))}
              {logTail.trim().length > 0 && <div className="log-line">{logTail}</div>}
            </div>
          </section>
        )}
      </main>

      <footer className="site-footer">
        <p>
          Works in Chrome and Edge on desktop over HTTPS or localhost. Firmware stays on
          your computer and is written directly over USB.
        </p>
      </footer>
    </div>
  )
}

export default App
