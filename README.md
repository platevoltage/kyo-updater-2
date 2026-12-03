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
- Handles native-USB ESP32-S3/C3/C6 boards with the same 1200 baud reset that
  PlatformIO uses, then prompts for the re-enumerated download port.
- Live esptool activity log for troubleshooting.
- Keeps the baud rate configurable (115,200 – 921,600).

## Requirements

- Chrome or Edge on a desktop computer. Firefox and Safari do not support Web
  Serial.
- The page must run in a secure context: `https://` or `http://localhost`.
- A USB data cable. Some charge-only cables cannot flash.

## Native-USB boards (ESP32-S3/C3/C6, and similar)

If the board exposes its own USB port (it shows up as `/dev/cu.usbmodem…` on
macOS and may briefly disappear when it resets), the running firmware has to be
told to reboot into the ROM bootloader. The standard trick is the **1200 baud
touch**, which is what PlatformIO does automatically:

1. Click **Force download mode (1200 baud)** and select the port the device is
   currently on.
2. The app opens that port at 1200 baud and closes it. The board resets and
   re-enumerates as its ROM download port, often `/dev/cu.usbmodem1101`.
3. Click **Select download-mode port** and pick the new port.

The browser cannot follow the re-enumeration by itself, which is why this is a
two-step flow. It also cannot reproduce PlatformIO's automatic port switching.

Boards with a USB-UART bridge (CH340, CP210x, FTDI) usually do not need this —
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
answered the ROM bootloader handshake. It does **not** mean the app needs a BOOT
button — that is only one way to force download mode, and many products do not
have one. Check, in order:

1. If the board uses native USB (the port looks like `usbmodem…`, or PlatformIO
   reported “Forcing reset using 1200bps open/close”), click **Force download
   mode (1200 baud)** first, then **Select download-mode port**. See the section
   above.
2. Use a USB cable that carries data, plugged directly into the computer rather
   than through a hub.
3. Close anything else using the port (Arduino IDE serial monitor, PlatformIO,
   `esptool`, a terminal).
4. Make sure you selected the chip's port, not a Bluetooth or other serial
   device. The activity log prints the selected port's USB vendor/product IDs.
5. Under **Advanced connection options → Connection method**, try the other
   modes. The default tries the DTR/RTS auto-reset, then “No reset”, then
   USB-JTAG. In particular:
   - **No reset** — use when the device is already in download mode when
     plugged in, or when its DTR/RTS lines are not wired.
   - **USB-JTAG reset** — use for chips that expose a native USB port instead of
     a USB-UART bridge (ESP32-S3/C3/C6/S2 and similar).
6. Try 115,200 baud if flashing fails after a successful connection.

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

1. `navigator.serial.requestPort()` prompts for a port.
2. `ESPLoader.main()` resets the chip, detects it, and uploads the flasher stub.
3. `writeFlash()` writes each image, verifies it, and reports progress.
4. `after('hard_reset')` reboots the device into the new firmware.

`src/lib/bundled.ts` imports any `bootloader.bin`, `partitions.bin` and
`boot_app0.bin` in `src/lib` as URLs. At flash time, `src/App.tsx` fetches the
ones the selection does not already cover, assigns their addresses, and checks
for overlaps before writing.

The UI in `src/App.tsx` handles file selection, address validation, connection
state, progress and logging.
