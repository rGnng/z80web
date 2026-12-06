# z80web

A zero-dependency, clean-room 8-bit hardware emulator in vanilla JavaScript running in real time on mobile and desktop browsers.

## Hardware Emulated
- **CPU**: Zilog Z80A @ 3.58 MHz (`js/z80.js`)
- **Video**: Mode 4 VDP, 256×192, 64-color palette, sprites & scanline interrupts (`js/vdp.js`)
- **Audio**: SN76489 PSG + Yamaha YM2413 (OPLL) FM Sound Unit with rhythm mode (`js/psg.js`, `js/ym2413.js`)
- **Display**: CRT scanlines, Dot Matrix pixel grid, and raw nearest-neighbor modes, plus real-time oscilloscope and 13-channel audio spectrum visualizer.

## Usage
No ROM or BIOS binaries are included in this repository. Place your own `.sms` ROM in the project root as `Sega_Master-System_Japan_v2.1_.sms` and serve via HTTP:

```bash
python3 -m http.server 8080
```

Open `http://localhost:8080` in your browser (or `http://<LAN-IP>:8080` on mobile).
