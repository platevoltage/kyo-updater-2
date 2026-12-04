# KYO Firmware Updater

A browser-based ESP32 firmware flasher built with React, Vite and
[`esptool-js`](https://github.com/espressif/esptool-js). It talks to the chip's
serial bootloader over the Web Serial API, so firmware is written directly over
USB without relying on the device's mass-storage update mode.

## Features

- Connects to ESP32, ESP32-S2/S3/C2/C3/C5/C6/C61/H2/H4/P4 and ESP8266 over USB
  serial.
- Detects the chip, MAC address, crystal frequency and flash size.
- Flashes a single merged `.bin` or several partition images at custom offsets.
- Bundles the bootloader and partition table, so a normal update only needs the
  application image.
- Verifies each written image with an MD5 check and reports per-file progress.
- Optional full-chip erase, with a warning about losing NVS/settings.
- Handles native-USB ESP32-S3/C3/C6 boards with esptool.py's USB-Serial/JTAG
  reset on connect and a register-based watchdog reset after flashing, which
  needs no reset circuitry on the board.
- Live esptool activity log for troubleshooting.
- Keeps the baud rate configurable (115,200 – 921,600).

## Requirements

- Chrome or Edge on a desktop computer. Firefox and Safari do not support Web
  Serial.
- The page must run in a secure context: `https://` or `http://localhost`.
- A USB data cable. Some charge-only cables cannot flash.

## Native-USB boards (ESP32-S3/C3/C6, and similar)

If the board exposes its own USB port (it shows up as `/dev/cu.usbmodem…` on
macOS), the running firmware has to be told to reboot into the ROM bootloader.
The app does this automatically, the same way PlatformIO does:

- **Connect** opens the port at 1200 baud and closes it. The firmware reboots
  into its ROM download port, often `/dev/cu.usbmodem1101`, and the app
  connects to it.
- If the device is already in download mode (a blank chip, or one that stays in
  the bootloader), the app syncs without resetting anything.

No buttons are involved: the reset is driven entirely over USB, like esptool.

One browser limitation: Chrome only lets a page open ports you have explicitly
granted. The first connect shows the port picker — filtered to Espressif
devices — and you select this device once. After that the app finds the
download-mode port (`usbmodem1101`) by itself: clicking **Connect device**,
**Flash firmware** or **Reset device** connects with no picker and no reset
button, like PlatformIO does.

If the automatic connect cannot get in (for example after a failed flash left
the device half-flashed), use **Force download mode (1200 baud)** — the same
reset, sent manually — then pick the port the device comes back on. That button
exists for recovery only; normal updates never need it.

Boards with a USB-UART bridge (CH340, CP210x, FTDI) do not need any of this —
their DTR/RTS auto-reset works directly, and **Choose serial port** is enough.

## Firmware layout

The address column is per file and is **not** guessed after you edit it.

| Image | Typical address |
| --- | --- |
| Merged image (`esptool merge-bin`) | `0x0` |
| Bootloader | `0x1000` (ESP32, ESP32-S2), `0x0` (S3/C3/C6/H2), varies by chip |
| Partition table | `0x8000` |
| `boot_app0.bin` / OTA data | `0xe000` |
| Application | `0x10000` |

When you add files, addresses are suggested from their filenames: `bootloader`,
`partitions`, `boot_app0`/`ota_data`, and `firmware`/`app` map to the addresses
above. A single file whose name does not match any of those defaults to `0x0`,
which assumes it is a merged image.

> **Warning:** a standalone app image such as `firmware.bin` must **not** go at
> `0x0`. That is where the bootloader and partition table live, and writing a
> multi-megabyte app there erases them. The app warns and asks for confirmation
> if an app-looking image is addressed at `0x0`.

Addresses must be 4 KB aligned, and overlapping images are rejected before
anything is written.

## Bundled board images

The bootloader and partition table rarely change, so put them next to the app
code in `src/lib`:

```text
src/lib/bootloader.bin    # written at the chip's bootloader offset
src/lib/partitions.bin    # written at 0x8000
src/lib/boot_app0.bin     # optional, written at 0xe000
```

Then select only `firmware.bin` in the UI. The app detects those files at build
time, fetches them when flashing, and adds them at the correct addresses. It
skips any bundled image that your selection already covers, so the old
“select all four files” flow still works.

`firmware.bin` in `src/lib` is deliberately ignored — the application image must
come from the file picker so it can be replaced without rebuilding the site.

If `bootloader.bin` is missing, the app says so. App-only updates still work on a
device that already has a bootloader, but a fully erased chip cannot be
recovered until the file is added.

## Flashing a blank or fully erased chip

A full-chip erase removes the bootloader, partition table, NVS and OTA data —
not just the application. Writing only `firmware.bin` afterwards succeeds and is
verified, but the chip has nothing to boot from.

A blank chip boots straight into the ROM download mode and waits there, so it is
connectable as soon as you pick its port — the app syncs without resetting it.

With `bootloader.bin` and `partitions.bin` in `src/lib`, selecting `firmware.bin`
is enough even from blank: the app writes all three automatically. Without the
bundle, flash one of these:

- **All four images:** `bootloader.bin` at the chip's bootloader offset (`0x0` on
  ESP32-S3/C3/C6), `partitions.bin` at `0x8000`, `boot_app0.bin` at `0xe000`,
  `firmware.bin` at `0x10000`.
- **A merged image** built with `esptool merge-bin` at `0x0`.

The app enforces this in two places:

- **Erase entire flash first** is disabled unless the selection plus the bundle
  contains a complete set (bootloader, partition table and app, or a merged
  image).
- Before an app-only flash it reads the start of the flash and refuses if no
  bootloader is present, so a device erased by another tool is caught too.

## Verification

Every image is MD5-checked against the flash after it is written. A mismatch
aborts the flash instead of reporting success. The MD5 covers exactly the bytes
that were written, including any padding.

Flash mode, frequency and size are taken from each image's own header rather
than rewritten. This matters because `esptool-js` 0.7.1 can rewrite the
bootloader header without recomputing its appended SHA-256, which leaves an
otherwise valid bootloader unbootable.

## Development

```bash
npm install
npm run dev
```

Then open the printed localhost URL in Chrome or Edge.

```bash
npm run build    # type-check and production build
npm run lint
npm run preview  # serve the production build
```

## Troubleshooting

**“Failed to connect with the device”** means the port opened, but the chip never
answered the ROM bootloader handshake. Check, in order:

**“Failed to set control signals”** (a NetworkError on `setSignals`) means the
device rebooted mid-conversation, which is what a reset into download mode looks
like over native USB. The app follows the re-enumeration automatically and
connects to the download-mode port; if the browser has not been granted that
port yet it asks you to select it once.

1. If the board uses native USB (the port looks like `usbmodem…`, or PlatformIO
   reported “Forcing reset using 1200bps open/close”), click **Force download
   mode (1200 baud)**, then pick the port the device comes back on. See the
   section above.
2. If the port is stable but the chip is not in download mode, set
   **Advanced connection options → Connection method → No reset** only when you
   know it is already waiting; otherwise try **USB-JTAG reset**.
3. Use a USB cable that carries data, plugged directly into the computer rather
   than through a hub.
4. Close anything else using the port (Arduino IDE serial monitor, PlatformIO,
   `esptool`, a terminal).
5. Make sure you selected the chip's port, not a Bluetooth or other serial
   device. The activity log prints the selected port's USB vendor/product IDs.
6. Under **Advanced connection options → Connection method**, try the other
   modes. The automatic mode picks the reset from the port type: native USB
   ports get the USB-Serial/JTAG sequence (with a retry without reset first),
   and USB-UART bridges get the classic DTR/RTS pulse.
7. Try 115,200 baud if flashing fails after a successful connection.

If `esptool` works from the command line with the same device but the browser
does not, the difference is almost always how the chip is put into download
mode. Compare the port name and reset flags (`--before`) you use with `esptool`
against the Connection method, and check whether PlatformIO/esptool used the
1200 baud touch. The activity log contains the esptool debug output, including
each sync attempt and the detected boot mode.

### Recovering from a bad flash

If an app image was written at `0x0`, the bootloader and partition table were
overwritten and the device will not boot. The ESP32-S3 ROM bootloader is in mask
ROM, so it is still reachable. Reflash the complete set of images:

```bash
pio run -t upload -e KYO-Transmitter
```

PlatformIO writes the bootloader, partition table, `boot_app0` and app at the
correct offsets. Alternatively, use this app with `bootloader.bin` and
`partitions.bin` in `src/lib` and select `firmware.bin` — or select all four
`.bin` files manually with addresses `0x0`, `0x8000`, `0xe000` and `0x10000`.

## How it works

`src/lib/esp.ts` wraps `esptool-js`:

1. The connect flow uses ports the browser has already granted when possible
   (the ROM download port, `usbmodem…`), falling back to the port picker once.
2. For native USB, `ESPLoader.main()` runs with the USB-Serial/JTAG reset
   sequence (esptool.py's, not esptool-js 0.7.1's broken one) and retries until
   a reset lands; USB-UART bridges get the classic DTR/RTS pulse.
3. `writeFlash()` writes each image, verifies it with MD5, and reports
   progress.
4. The post-flash reset runs over the bootloader protocol — it clears the
   `RTC_CNTL_OPTION1` "force download boot" flag and arms the RTC watchdog
   (esptool 5.x's reset for boards whose reset circuitry is missing or
   unwired). No DTR/RTS writes are involved, so it works on any PCB.

`src/lib/bundled.ts` imports any `bootloader.bin`, `partitions.bin` and
`boot_app0.bin` in `src/lib` as URLs. At flash time, `src/App.tsx` fetches the
ones the selection does not already cover, assigns their addresses, and checks
for overlaps before writing.

The UI in `src/App.tsx` handles file selection, address validation, connection
state, progress and logging.
