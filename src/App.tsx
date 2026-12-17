import { useCallback, useEffect, useRef, useState } from 'react'
import {
  EspDevice,
  ESPRESSIF_VID,
  KYO_DEVICE_FILTERS,
  describeError,
  findGrantedAppPort,
  findGrantedDownloadPort,
  isPortLostError,
  isPortPresent,
  isUserCancellation,
  pingKyo,
  requestBootloaderMode,
  waitForBootloaderPort,
  type DeviceInfo,
  type FlashImage,
  type KyoPingResult,
  type ResetMode,
} from './lib/esp'
import {
  bundledBootApp0,
  bundledBootloader,
  bundledPartitions,
  fetchBundledImage,
} from './lib/bundled'
import { FIRMWARE_VERSIONS, isBetaVersion } from './lib/firmware'
import logoBear from './assets/logo-bear.png'
import logoText from './assets/logo-text.png'
import './App.css'

type Status = 'idle' | 'connecting' | 'connected' | 'flashing' | 'restarting' | 'success'

interface ProgressState {
  percent: number
  written: number
  total: number
}

const MAX_LOG_LINES = 500

function toHex(value: number): string {
  return `0x${value.toString(16)}`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * The firmware answers "KYO LINK - v1.0.2" (releases) or "KYO LINK - v1.0.3b"
 * (betas) to KYOping: a fixed prefix that proves the reply came from a KYO
 * link, followed by the version number. Returns the version including the
 * beta suffix, or null when the reply is unexpected.
 */
const KYO_REPLY_PATTERN = /^KYO LINK - v(\d+(?:\.\d+)*b?)$/

function parseKyoReply(reply: string): string | null {
  const match = KYO_REPLY_PATTERN.exec(reply.trim())
  return match ? match[1] : null
}

function App() {
  const [status, setStatus] = useState<Status>('idle')
  const [device, setDevice] = useState<DeviceInfo | null>(null)
  // Firmware version to flash; defaults to the newest stable (non-beta)
  // version. Betas only appear — and can only be selected — with the beta
  // checkbox ticked.
  const [showBeta, setShowBeta] = useState(false)
  const [selectedVersion, setSelectedVersion] = useState<string | null>(
    FIRMWARE_VERSIONS.find((v) => !isBetaVersion(v.version))?.version ?? null,
  )

  // The dropdown's list: everything when betas are shown, otherwise only
  // versions not ending in "b".
  const visibleVersions = FIRMWARE_VERSIONS.filter(
    (v) => showBeta || !isBetaVersion(v.version),
  )
  const [progress, setProgress] = useState<ProgressState | null>(null)
  const [log, setLog] = useState<string[]>([])
  // Tail of the log that has not been terminated by a newline yet. esptool's
  // own output arrives newline-terminated; our own status messages do not, so
  // the pending tail is rendered too instead of waiting for the next chunk.
  const [logTail, setLogTail] = useState('')
  const [error, setError] = useState<string | null>(null)

  const deviceRef = useRef<EspDevice | null>(null)
  const logBufferRef = useRef('')
  const logScrollRef = useRef<HTMLDivElement | null>(null)

  const supported = typeof navigator !== 'undefined' && 'serial' in navigator
  const busy = status === 'connecting' || status === 'flashing' || status === 'restarting'
  const flashing = status === 'flashing' || status === 'restarting'
  const connected = device !== null

  // True when the browser has a granted port for the KYO link. This is
  // detection only — checking grants never opens the port, so it cannot reset
  // the device. Opening (and with it the 1200 baud reboot into download mode)
  // happens when the user flashes.
  const [available, setAvailable] = useState(false)
  // The firmware's own version reply to "KYOping", when it answers.
  const [pingReply, setPingReply] = useState<string | null>(null)
  // Chip state: checking while the probe runs, ok with a version, error when
  // the device answered nothing usable.
  const [versionState, setVersionState] = useState<'idle' | 'checking' | 'ok' | 'error'>('idle')


  const appendLog = useCallback((chunk: string) => {
    const combined = logBufferRef.current + chunk
    const lines = combined.split(/\r\n|\r|\n/)
    logBufferRef.current = lines.pop() ?? ''
    const completed = lines.filter((line) => line.trim().length > 0)
    if (completed.length > 0) {
      setLog((previous) => [...previous, ...completed].slice(-MAX_LOG_LINES))
    }
    setLogTail(logBufferRef.current)
  }, [setLog, setLogTail])

  const refreshAvailability = useCallback(async () => {
    if (!('serial' in navigator)) return
    // When a session is open the device is obviously present (and in download
    // mode — it will not answer KYOping, so no version query; the chip info
    // is shown instead).
    if (deviceRef.current) {
      setAvailable(true)
      setPingReply(null)
      setVersionState('idle')
      return
    }
    try {
      const granted = await findGrantedDownloadPort()
      if (!granted) {
        setAvailable(false)
        setPingReply(null)
        setVersionState('idle')
        return
      }
      // A freshly plugged-in device is also a freshly powered-on one: the
      // firmware takes a moment to boot before its console can answer
      // KYOping. Retry before concluding anything.
      setVersionState('checking')
      let ping: KyoPingResult = { present: false, reply: null }
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (attempt > 1) {
          appendLog(`[ping] Attempt ${attempt} after settling…`)
          await new Promise((resolve) => setTimeout(resolve, 800))
        }
        ping = await pingKyo(granted, attempt === 1 ? appendLog : undefined)
        if (ping.present && ping.reply) break
      }
      if (!ping.present) {
        setAvailable(false)
        setPingReply(null)
        setVersionState('idle')
        return
      }
      setAvailable(true)
      const version = ping.reply ? parseKyoReply(ping.reply) : null
      if (ping.reply && version === null) {
        appendLog(`[ping] Unexpected reply, ignoring: "${ping.reply}"`)
      }
      if (version) {
        setPingReply(version)
        setVersionState('ok')
      } else {
        setPingReply(null)
        setVersionState('error')
      }
    } catch {
      setAvailable(false)
      setPingReply(null)
      setVersionState('error')
    }
  }, [appendLog])

  /** Print a diagnostic snapshot into the activity log. */
  const logState = useCallback(async () => {
    appendLog('[info] ——— status ———')
    appendLog(
      `[info] Web Serial: ${'serial' in navigator ? 'supported' : 'NOT supported'}`,
    )
    try {
      const ports = await navigator.serial.getPorts()
      appendLog(`[info] Paired ports: ${ports.length}`)
      for (const port of ports) {
        try {
          const info = port.getInfo()
          appendLog(
            `[info]   paired: VendorID 0x${(info.usbVendorId ?? 0).toString(16)} ProductID 0x${(info.usbProductId ?? 0).toString(16)}`,
          )
        } catch {
          appendLog('[info]   paired: (unreadable port)')
        }
      }
    } catch {
      appendLog('[info] Could not list paired ports')
    }
    appendLog(`[info] KYO link: ${available ? 'available' : 'not detected'}`)
    appendLog(
      `[info] Firmware versions: ${FIRMWARE_VERSIONS.map((v) => v.version).join(', ') || 'none'}` +
        ` (selected: ${selectedVersion ?? 'none'})`,
    )
  }, [appendLog, available, selectedVersion])

  useEffect(() => {
    if (!('serial' in navigator)) return
    // Defer the first check so no state is set synchronously in the effect.
    const initial = setTimeout(() => {
      void refreshAvailability().then(() => logState())
    }, 0)
    const onChange = (event: Event): void => {
      appendLog(`[info] OS event: device ${event.type}`)
      void refreshAvailability()
    }
    navigator.serial.addEventListener('connect', onChange)
    navigator.serial.addEventListener('disconnect', onChange)
    return () => {
      clearTimeout(initial)
      navigator.serial.removeEventListener('connect', onChange)
      navigator.serial.removeEventListener('disconnect', onChange)
    }
  }, [refreshAvailability, logState, appendLog])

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

  const canFlash = supported && !busy && selectedVersion !== null && (connected || available)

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
                ? 'Ready'
                : 'Not connected'

  // Green when the device is known to be there, accent while busy, muted
  // otherwise.
  const statusPillTone =
    connected || available || status === 'success' ? 'pill-on' : ''

  const connect = useCallback(
    async (overrides?: { port?: SerialPort; resetMode?: ResetMode }): Promise<boolean> => {
      setError(null)
      setProgress(null)
      setStatus('connecting')

      const finishConnect = async (target: SerialPort, mode: ResetMode): Promise<boolean> => {
        const nextDevice = await EspDevice.connect({
          baudRate: 460800,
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
        setStatus('connected')
        return true
      }

      let port: SerialPort | null = null

      try {
        // This updater is dedicated to a single device: use the download-mode
        // port the browser has already granted without showing the picker.
        // The picker only appears the first time, when nothing is granted yet.
        if (!overrides?.port) {
          const granted = await findGrantedDownloadPort()
          // Grant records can outlive the device; probe before trusting one.
          if (granted && (await isPortPresent(granted))) {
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
        const mode = overrides?.resetMode ?? 'auto'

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
          const romPort = port ? await waitForBootloaderPort(port, 5000) : null
          if (romPort) {
            appendLog('Found the download-mode port — connecting…')
            try {
              return await finishConnect(romPort, 'no-reset')
            } catch {
              setStatus('idle')
              return false
            }
          }
          try {
            // The port object may have survived after all; try it once more.
            if (port) return await finishConnect(port, 'no-reset')
          } catch {
            // Genuinely unreachable; the caller's recovery handles it.
          }
          setStatus('idle')
          return false
        }

        setError(describeError(caught))
        setStatus('idle')
        return false
      }
    },
    [appendLog],
  )

  /**
   * One-time pairing: grant the browser access to the KYO link. This never
   * enters download mode and never opens a session — the 1200 baud reboot
   * happens only when a firmware upload needs it.
   */
  const handlePair = useCallback(async () => {
    setError(null)
    setStatus('connecting')
    try {
      const existing = await findGrantedAppPort()
      if (existing && (await isPortPresent(existing))) {
        await refreshAvailability()
        await logState()
        setStatus('idle')
        return
      }
      await navigator.serial.requestPort({ filters: KYO_DEVICE_FILTERS })
      await refreshAvailability()
      await logState()
      setStatus('idle')
    } catch (caught) {
      if (isUserCancellation(caught)) {
        setStatus('idle')
        return
      }
      setError(describeError(caught))
      setStatus('idle')
    }
  }, [refreshAvailability, logState])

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
    if (port && !(await isPortPresent(port))) {
      // The grant record outlived the device — pair again instead.
      port = null
    }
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

    // Follow the device to its download-mode port — often the same object.
    const romPort = (await waitForBootloaderPort(port, 4000)) ?? port
    appendLog('Connecting to the download-mode port…')
    const ok = await connect({ port: romPort, resetMode: 'no-reset' })
    current = deviceRef.current
    if (ok && current) return current

    // The upload did not reach download mode — cancelled, stale port handle,
    // or the ROM went silent. Never leave the device stuck in boot mode:
    // keep trying to reach it through the surviving port object and reset it
    // back to run mode over the protocol (same watchdog reset as flash-end).
    appendLog('Returning the device to run mode…')
    let rescued = false
    for (let attempt = 0; attempt < 4 && !rescued; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 700))
      try {
        const rescue = await EspDevice.connect({
          baudRate: 115200,
          resetMode: 'no-reset',
          port: romPort,
          onLog: appendLog,
        })
        await rescue.reboot(appendLog)
        await rescue.disconnect()
        rescued = true
      } catch {
        // The ROM device may still be re-enumerating; retry on the same
        // object, which usually rebinds on macOS.
      }
    }
    if (rescued) {
      appendLog('Device returned to run mode.')
    } else {
      appendLog('Could not reset the device automatically — replug the KYO link to reboot it.')
    }
    setStatus('idle')
    return null
  }, [appendLog, connect])


  const handleDisconnect = useCallback(async () => {
    const current = deviceRef.current
    deviceRef.current = null
    setDevice(null)
    setStatus('idle')
    setProgress(null)
    await current?.disconnect()
  }, [])

  const handleFlash = useCallback(async () => {
    if (!selectedVersion || busy) return

    const version = FIRMWARE_VERSIONS.find((item) => item.version === selectedVersion)
    if (!version) {
      setError('Select a firmware version first.')
      return
    }

    // Upload connects and enters download mode entirely automatically.
    const current = await ensureConnected()
    if (!current) return

    // The application image goes to the standard ESP32 app slot; the bundled
    // bootloader and partition table are added below when not covered.
    const appData = await fetchBundledImage(version)
    const planned: Array<{ name: string; data: Uint8Array; address: number }> = [
      { name: version.name, data: appData, address: 0x10000 },
    ]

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
      await current.flash(images, { eraseAll: false }, ({ fileIndex, written, total }) => {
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
  }, [appendLog, busy, ensureConnected, selectedVersion])

  const progressPercent = Math.round(progress?.percent ?? 0)

  return (
    <div className="page">
      <header className="site-header">
        <div className="brand">
          <img className="brand-logo" src={logoBear} alt="KYO link logo" />
          <span className="brand-text">
            <img className="brand-wordmark" src={logoText} alt="KYO" />
            <span>Firmware Updater</span>
          </span>
        </div>
        {/* <span className="header-badge">
          <span className="dot" aria-hidden="true" />
          USB Serial
        </span> */}
      </header>

      <main className="main">
        {/* <section className="hero">
          <p className="eyebrow">ESP32 · Web Serial</p>
          <h1>Update your device over USB</h1>
          <p className="lede">
            Flash firmware straight from your browser. No desktop tools, and none of the
            guesswork of copying files onto a mass-storage volume.
          </p>
        </section> */}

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
              <p>Every image was written and verified. Your device is running the new firmware.</p>
            </div>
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
              <div className="head-badges">
                <span className={`pill ${statusPillTone} ${busy ? 'pill-busy' : ''}`}>
                  <span className="dot" aria-hidden="true" />
                  {statusLabel}
                </span>
                {versionState !== 'idle' && (
                  <span
                    className={`chip ${
                      versionState === 'ok'
                        ? 'chip-ok'
                        : versionState === 'checking'
                          ? 'chip-checking'
                          : 'chip-error'
                    }`}
                  >
                    {versionState === 'ok'
                      ? `v${pingReply}`
                      : versionState === 'checking'
                        ? 'detecting version'
                        : 'version unknown'}
                  </span>
                )}
              </div>
            </header>

            <div className="card-body">
              {/* When the device is simply ready there is nothing to say here —
                  the status pill and version chip in the corner tell the story. */}
              {(!available || connected) && (
              <div className="connect-row">
                <div className="connect-copy">
                  <strong>
                    {device ? device.description : 'No KYO link detected'}
                  </strong>
                  <span>
                    {device
                      ? 'Bootloader connected. Ready to flash.'
                      : 'Plug the KYO link in over USB, then pair it once.'}
                  </span>
                </div>

                {connected ? (
                  <div className="connect-actions">
                    <button
                      type="button"
                      className="btn btn-quiet"
                      onClick={() => void handleDisconnect()}
                      disabled={busy}
                    >
                      Disconnect
                    </button>
                  </div>
                ) : !available ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handlePair()}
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
                    {status === 'connecting' ? 'Pairing…' : 'Pair KYO link'}
                  </button>
                ) : null}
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
            </div>
          </section>

          <section className="card" aria-labelledby="firmware-heading">
            <header className="card-head">
              <span className="step" aria-hidden="true">
                2
              </span>
              <div className="card-title">
                <h2 id="firmware-heading">Firmware version</h2>
 
              </div>
            </header>

            <div className="card-body">
              {visibleVersions.length > 0 ? (
                <>
                  <label className="field">
                    <span>Version</span>
                    <select
                      value={selectedVersion ?? ''}
                      onChange={(event) => setSelectedVersion(event.target.value)}
                      disabled={busy}
                    >
                      {visibleVersions.map((version) => (
                        <option key={version.version} value={version.version}>
                          {version.version}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={showBeta}
                      onChange={(event) => {
                        const next = event.target.checked
                        setShowBeta(next)
                        // Unchecking can hide the selected beta; fall back to
                        // the newest version that is still visible.
                        if (
                          !next &&
                          selectedVersion &&
                          isBetaVersion(selectedVersion)
                        ) {
                          setSelectedVersion(
                            visibleVersions.find((v) => !isBetaVersion(v.version))?.version ??
                              null,
                          )
                        }
                      }}
                      disabled={busy}
                    />
                    <span>
                      <strong>Show beta versions</strong>
                    </span>
                  </label>
                </>
              ) : (
                <p className="notice">
                  <strong>No firmware versions found.</strong> Add one under{' '}
                  <code>src/lib/firmware/&lt;version&gt;/firmware.bin</code> and rebuild.
                </p>
              )}


              {!bundledBootloader && (
                <p className="notice">
                  <strong>bootloader.bin is missing from src/lib.</strong> App-only updates
                  still work on a device that already has a bootloader, but a fully erased
                  chip cannot be recovered until you add it.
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
              </div>
              <span className={`pill ${flashing ? 'pill-busy' : connected ? 'pill-on' : ''}`}>
                {flashing ? 'In progress' : connected ? 'Ready' : 'Waiting'}
              </span>
            </header>

            <div className="card-body">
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
{/* 
              <p className="hint centered">
                {!supported
                  ? 'Use a desktop browser with Web Serial support.'
                  : !selectedVersion
                    ? 'Choose a firmware version first.'
                    : !connected
                      ? 'Bootloader mode happens automatically when you flash.'
                      : 'Keep the cable connected until the device restarts.'}
              </p> */}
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
{/* 
      <footer className="site-footer">
        <p>
          Works in Chrome and Edge on desktop over HTTPS or localhost. Firmware stays on
          your computer and is written directly over USB.
        </p>
      </footer> */}
    </div>
  )
}

export default App
