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
- Verifies each written image with an MD5 check and reports per-file progress.
- Optional full-chip erase, with a warning about losing NVS/settings.
- Live esptool activity log for troubleshooting.
- Keeps the baud rate configurable (115,200 – 921,600).

## Requirements

- Chrome or Edge on a desktop computer. Firefox and Safari do not support Web
  Serial.
- The page must run in a secure context: `https://` or `http://localhost`.
- A USB data cable. Some charge-only cables cannot flash.

## Firmware layout

The address column is per file and is **not** guessed after you edit it.

| Image | Typical address |
| --- | --- |
| Merged image (`esptool merge-bin`) | `0x0` |
| Bootloader | `0x1000` (ESP32, ESP32-S2), `0x0` (S3/C3/C6/H2), varies by chip |
| Partition table | `0x8000` |
| `boot_app0.bin` / OTA data | `0xe000` |
| Application | `0x10000` |

When you add a single file its address defaults to `0x0`. When you add several
files at once, addresses are suggested from the filenames (bootloader,
partition, app, …). Always confirm them against the partition table that was
used to build the firmware.

Addresses must be 4 KB aligned, and overlapping images are rejected before
anything is written.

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

1. Use a USB cable that carries data, plugged directly into the computer rather
   than through a hub.
2. Close anything else using the port (Arduino IDE serial monitor, PlatformIO,
   `esptool`, a terminal).
3. Make sure you selected the chip's port, not a Bluetooth or other serial
   device. The activity log prints the selected port's USB vendor/product IDs.
4. Under **Advanced connection options → Connection method**, try the other
   modes. The default tries the DTR/RTS auto-reset, then “No reset”, then
   USB-JTAG. In particular:
   - **No reset** — use when the device is already in download mode when
     plugged in, or when its DTR/RTS lines are not wired.
   - **USB-JTAG reset** — use for chips that expose a native USB port instead of
     a USB-UART bridge (ESP32-S3/C3/C6/S2 and similar).
5. Native-USB boards may re-enumerate when they enter the ROM bootloader, so the
   port you selected can disappear. Reconnect and pick the new port.
6. Try 115,200 baud if flashing fails after a successful connection.

If `esptool` works from the command line with the same device but the browser
does not, the difference is almost always the reset method. Compare the port
name and reset flags (`--before`) you use with `esptool` against the Connection
method in the app. The activity log contains the esptool debug output, including
each sync attempt and the detected boot mode.

## How it works

`src/lib/esp.ts` wraps `esptool-js`:

1. `navigator.serial.requestPort()` prompts for a port.
2. `ESPLoader.main()` resets the chip, detects it, and uploads the flasher stub.
3. `writeFlash()` writes each image, verifies it, and reports progress.
4. `after('hard_reset')` reboots the device into the new firmware.

The UI in `src/App.tsx` handles file selection, address validation, connection
state, progress and logging.
