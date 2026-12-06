(function (root) {
  'use strict';

  const WIDTH = 256;
  const HEIGHT = 192;
  const SCANLINES = 262; // NTSC

  class VDP {
    constructor() {
      this.vram = new Uint8Array(0x4000); // 16KB VRAM
      this.cram = new Uint8Array(32);     // 32-byte CRAM
      this.paletteR = new Uint8Array(32);
      this.paletteG = new Uint8Array(32);
      this.paletteB = new Uint8Array(32);
      this.regs = new Uint8Array(16);
      this.framebuffer = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
      this.bgPriority = new Uint8Array(WIDTH);
      this.spriteMask = new Uint8Array(WIDTH);
      this.reset();
    }

    reset() {
      this.vram.fill(0);
      this.cram.fill(0);
      this.paletteR.fill(0);
      this.paletteG.fill(0);
      this.paletteB.fill(0);
      this.regs.fill(0);
      // Power-on defaults
      this.regs[0] = 0x04;
      this.regs[1] = 0x00;
      this.regs[2] = 0xFF;
      this.regs[5] = 0xFF;
      this.regs[6] = 0xFF;
      this.regs[10] = 0xFF;

      this.framebuffer.fill(0);
      for (let i = 3; i < this.framebuffer.length; i += 4) {
        this.framebuffer[i] = 255;
      }

      this.controlLatch = false;
      this.controlByte = 0;
      this.address = 0;
      this.code = 0;
      this.readBuffer = 0;

      this.status = 0;
      this.lineIrqPending = false;
      this.lineCounter = 0xFF;
      this.vScrollLatch = 0;
      this.line = 0;
      this.hCounter = 0;
    }

    isIrqAsserted() {
      const frameIrq = ((this.status & 0x80) !== 0) && ((this.regs[1] & 0x20) !== 0);
      const lineIrq = this.lineIrqPending && ((this.regs[0] & 0x10) !== 0);
      return frameIrq || lineIrq;
    }

    getVCounter() {
      // NTSC V-counter mapping: 0x00..0xDA, then 0xD5..0xFF
      if (this.line <= 0xDA) return this.line;
      return (this.line - 6) & 0xFF;
    }

    getHCounter() {
      return this.hCounter & 0xFF;
    }

    readStatus() {
      const s = this.status;
      this.status &= ~0xE0; // Clear VInt, Overflow, Collision
      this.lineIrqPending = false;
      this.controlLatch = false;
      return s;
    }

    writeControl(val) {
      val &= 0xFF;
      if (!this.controlLatch) {
        this.controlByte = val;
        this.address = (this.address & 0x3F00) | val;
        this.controlLatch = true;
      } else {
        this.controlLatch = false;
        this.code = (val >> 6) & 0x03;
        this.address = ((val & 0x3F) << 8) | this.controlByte;

        if (this.code === 0) {
          // VRAM read pre-fetch
          this.readBuffer = this.vram[this.address & 0x3FFF];
          this.address = (this.address + 1) & 0x3FFF;
        } else if (this.code === 2) {
          // Register write
          const reg = val & 0x0F;
          this.regs[reg] = this.controlByte;
        }
      }
    }

    readData() {
      this.controlLatch = false;
      const val = this.readBuffer;
      this.readBuffer = this.vram[this.address & 0x3FFF];
      this.address = (this.address + 1) & 0x3FFF;
      return val;
    }

    writeData(val) {
      val &= 0xFF;
      this.controlLatch = false;
      this.readBuffer = val;
      if (this.code === 3) {
        const idx = this.address & 0x1F;
        this.cram[idx] = val;
        this.paletteR[idx] = (val & 0x03) * 85;
        this.paletteG[idx] = ((val >> 2) & 0x03) * 85;
        this.paletteB[idx] = ((val >> 4) & 0x03) * 85;
      } else {
        this.vram[this.address & 0x3FFF] = val;
      }
      this.address = (this.address + 1) & 0x3FFF;
    }

    getBackdropColorIndex() {
      return 16 + (this.regs[7] & 0x0F);
    }

    renderScanline(y) {
      const fb = this.framebuffer;
      const rowOffset = y * WIDTH * 4;
      const bgIdx = this.getBackdropColorIndex();
      const bgR = this.paletteR[bgIdx];
      const bgG = this.paletteG[bgIdx];
      const bgB = this.paletteB[bgIdx];

      // Display disabled? Fill with backdrop color
      if ((this.regs[1] & 0x40) === 0) {
        for (let x = 0; x < WIDTH; x++) {
          const p = rowOffset + x * 4;
          fb[p] = bgR;
          fb[p + 1] = bgG;
          fb[p + 2] = bgB;
          fb[p + 3] = 255;
        }
        return;
      }

      const vram = this.vram;
      const palR = this.paletteR;
      const palG = this.paletteG;
      const palB = this.paletteB;
      const bgPriority = this.bgPriority;

      const nameBase = (this.regs[2] & 0x0E) << 10;
      const hScrollLock = (this.regs[0] & 0x40) !== 0 && y < 16;
      const vScrollLock = (this.regs[0] & 0x80) !== 0;
      const hScroll = hScrollLock ? 0 : this.regs[8];
      const vScroll = this.vScrollLatch;

      // 1. Render background tiles (Mode 4)
      for (let x = 0; x < WIDTH; x++) {
        const col = x >> 3;
        const effVScroll = (vScrollLock && col >= 24) ? 0 : vScroll;
        let mapY = y + effVScroll;
        if (mapY >= 224) mapY -= 224;

        const mapX = (x - hScroll) & 0xFF;
        const tileCol = mapX >> 3;
        const tileRow = mapY >> 3;
        const entryAddr = (nameBase + ((tileRow << 5) + tileCol) * 2) & 0x3FFF;
        const lo = vram[entryAddr];
        const hi = vram[entryAddr + 1];

        const tileNum = lo | ((hi & 0x01) << 8);
        const hFlip = (hi & 0x02) !== 0;
        const vFlip = (hi & 0x04) !== 0;
        const palOff = (hi & 0x08) ? 16 : 0;
        const prio = (hi & 0x10) !== 0;

        const fineX = hFlip ? (mapX & 7) : (7 - (mapX & 7));
        const fineY = vFlip ? (7 - (mapY & 7)) : (mapY & 7);

        const patAddr = (tileNum << 5) + (fineY << 2);
        const color =
          ((vram[patAddr] >> fineX) & 1) |
          (((vram[patAddr + 1] >> fineX) & 1) << 1) |
          (((vram[patAddr + 2] >> fineX) & 1) << 2) |
          (((vram[patAddr + 3] >> fineX) & 1) << 3);

        const cIdx = palOff + color;
        const p = rowOffset + x * 4;
        fb[p] = palR[cIdx];
        fb[p + 1] = palG[cIdx];
        fb[p + 2] = palB[cIdx];
        fb[p + 3] = 255;

        // Priority over sprites only if prio bit is set AND pixel color != 0
        bgPriority[x] = (prio && color !== 0) ? 1 : 0;
      }

      // 2. Render sprites
      const satBase = (this.regs[5] & 0x7E) << 7;
      const sprPatBase = (this.regs[6] & 0x04) << 11;
      const tallSprites = (this.regs[1] & 0x02) !== 0;
      const zoomed = (this.regs[1] & 0x01) !== 0;
      const shiftLeft = (this.regs[0] & 0x08) !== 0;
      const baseH = tallSprites ? 16 : 8;
      const sprH = zoomed ? baseH * 2 : baseH;
      const sprW = zoomed ? 16 : 8;

      this.spriteMask.fill(0);
      let spritesOnLine = 0;

      for (let i = 0; i < 64; i++) {
        let sy = vram[satBase + i];
        if (sy === 0xD0) break; // End of sprite list
        if (sy > 0xD0) sy -= 256;
        sy += 1;

        if (y < sy || y >= sy + sprH) continue;

        if (spritesOnLine >= 8) {
          this.status |= 0x40; // Sprite overflow
          break;
        }
        spritesOnLine++;

        let sx = vram[satBase + 0x80 + i * 2];
        if (shiftLeft) sx -= 8;
        let pat = vram[satBase + 0x80 + i * 2 + 1];
        if (tallSprites) pat &= 0xFE;

        let lineInSpr = y - sy;
        if (zoomed) lineInSpr >>= 1;
        const patAddr = sprPatBase + (pat << 5) + (lineInSpr << 2);
        const b0 = vram[patAddr];
        const b1 = vram[patAddr + 1];
        const b2 = vram[patAddr + 2];
        const b3 = vram[patAddr + 3];

        for (let px = 0; px < sprW; px++) {
          const screenX = sx + px;
          if (screenX < 0 || screenX >= WIDTH) continue;

          const bit = 7 - (zoomed ? (px >> 1) : px);
          const color =
            ((b0 >> bit) & 1) |
            (((b1 >> bit) & 1) << 1) |
            (((b2 >> bit) & 1) << 2) |
            (((b3 >> bit) & 1) << 3);

          if (color === 0) continue;

          if (this.spriteMask[screenX]) {
            this.status |= 0x20; // Sprite collision
            continue; // Earlier sprite wins
          }
          this.spriteMask[screenX] = 1;

          if (!bgPriority[screenX]) {
            const cIdx = 16 + color;
            const p = rowOffset + screenX * 4;
            fb[p] = palR[cIdx];
            fb[p + 1] = palG[cIdx];
            fb[p + 2] = palB[cIdx];
            fb[p + 3] = 255;
          }
        }
      }

      // 3. Mask leftmost 8 pixels if R0 bit 5 is set
      if ((this.regs[0] & 0x20) !== 0) {
        for (let x = 0; x < 8; x++) {
          const p = rowOffset + x * 4;
          fb[p] = bgR;
          fb[p + 1] = bgG;
          fb[p + 2] = bgB;
          fb[p + 3] = 255;
        }
      }
    }

    stepScanline(line) {
      this.line = line;

      if (line === 0) {
        this.vScrollLatch = this.regs[9];
      }

      if (line < HEIGHT) {
        this.renderScanline(line);
      }

      // Line interrupt counter
      if (line <= HEIGHT) {
        this.lineCounter--;
        if (this.lineCounter < 0) {
          this.lineCounter = this.regs[10];
          this.lineIrqPending = true;
        }
      } else {
        this.lineCounter = this.regs[10];
      }

      // Frame interrupt at line 192
      if (line === HEIGHT) {
        this.status |= 0x80;
      }
    }
  }

  VDP.WIDTH = WIDTH;
  VDP.HEIGHT = HEIGHT;
  VDP.SCANLINES = SCANLINES;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = VDP;
  } else {
    root.SMS = root.SMS || {};
    root.SMS.VDP = VDP;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
