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
  describeError,
  isUserCancellation,
  type DeviceInfo,
  type FlashImage,
  type ResetMode,
} from './lib/esp'
import './App.css'

type Status = 'idle' | 'connecting' | 'connected' | 'flashing' | 'restarting' | 'success'

interface FirmwareFile {
  id: string
  name: string
  size: number
  data: Uint8Array
  address: string
}

interface ProgressState {
  percent: number
  written: number
  total: number
}

const BAUD_RATES = [115200, 230400, 460800, 921600]
const MAX_LOG_LINES = 500
const ADDRESS_PATTERN = /^(?:0x)?([0-9a-f]+)$/i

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
  if (lower.includes('bootloader')) return toHex(bootloaderOffset ?? 0x1000)
  if (lower.includes('boot_app0') || lower.includes('ota_data')) return '0xe000'
  if (lower.includes('partition')) return '0x8000'
  if (lower.includes('app') || lower.includes('firmware')) return '0x10000'
  return '0x0'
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
  const [eraseAll, setEraseAll] = useState(false)
  const [progress, setProgress] = useState<ProgressState | null>(null)
  const [log, setLog] = useState<string[]>([])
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

  const appendLog = useCallback((chunk: string) => {
    const combined = logBufferRef.current + chunk
    const lines = combined.split(/\r\n|\r|\n/)
    logBufferRef.current = lines.pop() ?? ''
    if (lines.length === 0) return
    const completed = lines.filter((line) => line.trim().length > 0)
    if (completed.length === 0) return
    setLog((previous) => [...previous, ...completed].slice(-MAX_LOG_LINES))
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

  const canFlash =
    supported && connected && firmware.length > 0 && addressErrors.size === 0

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
              : 'Not connected'

  const handleConnect = useCallback(async () => {
    setError(null)
    setProgress(null)
    setStatus('connecting')
    try {
      const nextDevice = await EspDevice.connect({
        baudRate,
        resetMode,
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
    } catch (caught) {
      if (isUserCancellation(caught)) {
        setStatus('idle')
        return
      }
      setError(describeError(caught))
      setStatus('idle')
    }
  }, [appendLog, baudRate, resetMode])

  const handleDisconnect = useCallback(async () => {
    const current = deviceRef.current
    deviceRef.current = null
    setDevice(null)
    setStatus('idle')
    setProgress(null)
    await current?.disconnect()
  }, [])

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
        const combinedCount = firmware.length + usable.length
        const loaded = await Promise.all(
          usable.map(async (file) => ({
            id: createId(),
            name: file.name,
            size: file.size,
            data: new Uint8Array(await file.arrayBuffer()),
            address:
              combinedCount === 1
                ? '0x0'
                : guessAddress(file.name, device?.bootloaderOffset),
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
    [device?.bootloaderOffset, firmware.length],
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
      previous.map((file) => (file.id === id ? { ...file, address } : file)),
    )
  }, [])

  const removeFile = useCallback((id: string) => {
    setFirmware((previous) => previous.filter((file) => file.id !== id))
  }, [])

  const handleFlash = useCallback(async () => {
    const current = deviceRef.current
    if (!current || firmware.length === 0) return

    const images: FlashImage[] = []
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
      images.push({ data: file.data, address })
    }

    const totalBytes = images.reduce((sum, image) => sum + image.data.length, 0)
    setError(null)
    setProgress({ percent: 0, written: 0, total: totalBytes })
    setStatus('flashing')

    try {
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
      await current.reboot()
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
  }, [eraseAll, firmware])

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
              <p>Your device is restarting with the new firmware.</p>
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
                <h2 id="connect-heading">Connect your device</h2>
                <p>Plug the ESP32 in with a USB cable that carries data.</p>
              </div>
              <span className={`pill ${connected ? 'pill-on' : ''} ${busy ? 'pill-busy' : ''}`}>
                <span className="dot" aria-hidden="true" />
                {statusLabel}
              </span>
            </header>

            <div className="card-body">
              <div className="connect-row">
                <div className="connect-copy">
                  <strong>{device ? device.description : 'No device connected'}</strong>
                  <span>
                    {device
                      ? 'Serial bootloader detected. Ready to flash.'
                      : 'Your browser will ask which serial port to use.'}
                  </span>
                </div>

                {connected ? (
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => void handleDisconnect()}
                    disabled={busy}
                  >
                    Disconnect
                  </button>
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
                    {status === 'connecting' ? 'Connecting…' : 'Choose serial port'}
                  </button>
                )}
              </div>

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
                      <option value="auto">Automatic (try each method)</option>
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
                      <strong>USB-JTAG reset</strong> above — most boards do not need a BOOT
                      button.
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
                <p>Select the .bin image you want to write to flash.</p>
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
                  .bin only · a merged image, or the individual bootloader, partition table
                  and app images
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

              <div className="firmware-footer">
                <p className="hint">
                  Merged images usually start at <code>0x0</code>. A standalone app image
                  normally starts at <code>0x10000</code>. Addresses must match your build.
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
                  {firmware.length} image{firmware.length === 1 ? '' : 's'} ·{' '}
                  {formatBytes(totalSize)} total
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
                  : !connected
                    ? 'Connect a device to enable flashing.'
                    : firmware.length === 0
                      ? 'Choose a firmware file first.'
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
