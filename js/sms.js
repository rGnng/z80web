(function (root) {
  'use strict';

  const Z80 = (typeof require !== 'undefined') ? require('./z80') : root.SMS.Z80;
  const VDP = (typeof require !== 'undefined') ? require('./vdp') : root.SMS.VDP;
  const PSG = (typeof require !== 'undefined') ? require('./psg') : root.SMS.PSG;
  const YM2413 = (typeof require !== 'undefined') ? require('./ym2413') : root.SMS.YM2413;

  const CPU_CLOCK = 3579545;
  const SCANLINES = 262;
  const CYCLES_PER_LINE = 228;
  const CYCLES_PER_FRAME = SCANLINES * CYCLES_PER_LINE; // 59,736
  const FRAME_RATE = CPU_CLOCK / CYCLES_PER_FRAME;      // 59.922743 Hz

  class SMSMachine {
    constructor(romBytes, sampleRate) {
      this.ram = new Uint8Array(0x2000);      // 8KB Work RAM
      this.cartRam = new Uint8Array(0x8000);  // 32KB optional Cartridge SRAM
      this.sampleRate = sampleRate || 44100;

      this.vdp = new VDP();
      this.psg = new PSG(this.sampleRate);
      this.ym = new YM2413(this.sampleRate);

      // Audio mode: 'both' (FM+PSG), 'fm', 'psg'
      this.audioMode = 'both';
      this.fmPresent = true;

      // Controller state (active low: 1 = released, 0 = pressed)
      this.portDC = 0xFF;
      this.portDD = 0xFF;

      this.port3E = 0x00;
      this.port3F = 0xFF;
      this.portF2 = 0x00;

      // Sega Mapper state
      this.rom = new Uint8Array(0);
      this.isBiosRom = false;
      this.numPages = 1;
      this.banks = new Uint8Array([0, 1, 2]);
      this.ramControl = 0;

      this.cyclesPerSample = CPU_CLOCK / this.sampleRate;
      this.audioCycleAccum = 0;
      this.dcPrevIn = 0;
      this.dcPrevOut = 0;
      this.frameCount = 0;
      this.traceHook = null;

      const bus = {
        read: (addr) => this.memRead(addr),
        write: (addr, val) => this.memWrite(addr, val),
        in: (port) => this.ioRead(port),
        out: (port, val) => this.ioWrite(port, val)
      };
      this.cpu = new Z80(bus);

      if (romBytes) {
        this.loadRom(romBytes);
      }
    }

    loadRom(romBytes) {
      let data = new Uint8Array(romBytes);
      // Strip optional 512-byte copier header if present
      if (data.length > 512 && (data.length % 16384) === 512) {
        data = data.subarray(512);
      }
      this.rom = data;
      // 8KB ROMs behave as internal BIOS (honoring port 0x3E bit 3 enable)
      this.isBiosRom = (data.length <= 0x2000);
      this.numPages = Math.max(1, Math.ceil(data.length / 0x4000));
      this.reset();
    }

    setSampleRate(sr) {
      this.sampleRate = sr || 44100;
      this.cyclesPerSample = CPU_CLOCK / this.sampleRate;
      this.psg.setSampleRate(this.sampleRate);
      this.ym.setSampleRate(this.sampleRate);
    }

    setAudioMode(mode) {
      this.audioMode = mode;
    }

    reset() {
      this.ram.fill(0);
      this.port3E = 0x00;
      this.port3F = 0xFF;
      this.portF2 = 0x00;
      this.portDC = 0xFF;
      this.portDD = 0xFF;
      this.banks[0] = 0;
      this.banks[1] = 1 % this.numPages;
      this.banks[2] = 2 % this.numPages;
      this.ramControl = 0;
      this.audioCycleAccum = 0;
      this.dcPrevIn = 0;
      this.dcPrevOut = 0;
      this.frameCount = 0;
      this.cpu.reset();
      this.vdp.reset();
      this.psg.reset();
      this.ym.reset();
    }

    // Button bit masks for portDC: 0=Up, 1=Down, 2=Left, 3=Right, 4=Btn1, 5=Btn2
    setButton(bit, pressed) {
      if (pressed) this.portDC &= ~(1 << bit);
      else this.portDC |= (1 << bit);
    }

    setResetButton(pressed) {
      if (pressed) this.portDD &= ~0x10;
      else this.portDD |= 0x10;
    }

    triggerPause() {
      this.cpu.triggerNMI();
    }

    memRead(addr) {
      addr &= 0xFFFF;
      if (addr >= 0xC000) {
        return this.ram[addr & 0x1FFF];
      }

      if (this.isBiosRom) {
        // BIOS ROM is enabled when port 0x3E bit 3 == 0; otherwise empty cart slot (0xFF)
        if ((this.port3E & 0x08) === 0 && addr < this.rom.length) {
          return this.rom[addr];
        }
        return 0xFF;
      }

      // Standard Sega Mapper for cartridge / homebrew ROMs
      if (addr < 0x0400) {
        return addr < this.rom.length ? this.rom[addr] : 0xFF;
      } else if (addr < 0x4000) {
        const off = (this.banks[0] << 14) | (addr & 0x3FFF);
        return off < this.rom.length ? this.rom[off] : 0xFF;
      } else if (addr < 0x8000) {
        const off = (this.banks[1] << 14) | (addr & 0x3FFF);
        return off < this.rom.length ? this.rom[off] : 0xFF;
      } else {
        if (this.ramControl & 0x08) {
          const ramBank = (this.ramControl & 0x04) ? 0x4000 : 0x0000;
          return this.cartRam[ramBank | (addr & 0x3FFF)];
        }
        const off = (this.banks[2] << 14) | (addr & 0x3FFF);
        return off < this.rom.length ? this.rom[off] : 0xFF;
      }
    }

    memWrite(addr, val) {
      addr &= 0xFFFF;
      val &= 0xFF;

      if (addr >= 0x8000 && addr < 0xC000 && !this.isBiosRom && (this.ramControl & 0x08)) {
        const ramBank = (this.ramControl & 0x04) ? 0x4000 : 0x0000;
        this.cartRam[ramBank | (addr & 0x3FFF)] = val;
        return;
      }

      if (addr >= 0xC000) {
        this.ram[addr & 0x1FFF] = val;
        // Sega Mapper control registers mirrored at 0xFFFC..0xFFFF
        if (!this.isBiosRom && addr >= 0xFFFC) {
          if (addr === 0xFFFC) this.ramControl = val;
          else if (addr === 0xFFFD) this.banks[0] = val % this.numPages;
          else if (addr === 0xFFFE) this.banks[1] = val % this.numPages;
          else if (addr === 0xFFFF) this.banks[2] = val % this.numPages;
        }
      }
    }

    ioRead(port) {
      port &= 0xFF;
      if (port === 0xF2 && this.fmPresent) {
        return this.portF2 & 0x03;
      }
      if (port < 0x40) {
        return 0xFF;
      } else if (port < 0x80) {
        return (port & 1) === 0 ? this.vdp.getVCounter() : this.vdp.getHCounter();
      } else if (port < 0xC0) {
        if ((port & 1) === 0) {
          return this.vdp.readData();
        } else {
          const st = this.vdp.readStatus();
          this.cpu.irqLine = this.vdp.isIrqAsserted();
          return st;
        }
      } else {
        return (port & 1) === 0 ? this.portDC : this.portDD;
      }
    }

    ioWrite(port, val) {
      port &= 0xFF;
      val &= 0xFF;

      if (port === 0xF0 && this.fmPresent) {
        this.ym.writeAddress(val);
        return;
      }
      if (port === 0xF1 && this.fmPresent) {
        this.ym.writeData(val);
        return;
      }
      if (port === 0xF2 && this.fmPresent) {
        this.portF2 = val & 0x03;
        return;
      }

      if (port < 0x40) {
        if ((port & 1) === 0) {
          this.port3E = val;
        } else {
          this.port3F = val;
        }
      } else if (port < 0x80) {
        this.psg.write(val);
      } else if (port < 0xC0) {
        if ((port & 1) === 0) {
          this.vdp.writeData(val);
        } else {
          this.vdp.writeControl(val);
          this.cpu.irqLine = this.vdp.isIrqAsserted();
        }
      }
    }

    mixSample() {
      const psgOut = this.psg.nextSample();
      const ymOut = this.ym.nextSample();

      // Hardware 0xF2 routing: 0=PSG, 1=FM, 2=Mute, 3=FM+PSG
      const hwPsg = (this.portF2 === 0 || this.portF2 === 3);
      const hwFm = this.fmPresent && (this.portF2 === 1 || this.portF2 === 3);

      let out = 0;
      if (this.audioMode === 'both') {
        if (hwPsg) out += psgOut * 0.48;
        if (hwFm) out += ymOut * 1.25;
      } else if (this.audioMode === 'fm') {
        if (hwFm) out += ymOut * 1.25;
      } else if (this.audioMode === 'psg') {
        out += psgOut * 1.1;
      }

      // Analog AC-coupling DC blocker (removes half-sine & PSG DC offset)
      const dcOut = out - this.dcPrevIn + 0.995 * this.dcPrevOut;
      this.dcPrevIn = out;
      this.dcPrevOut = dcOut;
      out = dcOut;

      // Soft clip for warm analog headroom
      if (out > 0.95) out = 0.95 + Math.tanh((out - 0.95) * 2) * 0.05;
      else if (out < -0.95) out = -0.95 + Math.tanh((out + 0.95) * 2) * 0.05;
      return out;
    }

    stepFrame(onAudioSample) {
      for (let line = 0; line < SCANLINES; line++) {
        let cycles = 0;
        while (cycles < CYCLES_PER_LINE) {
          if (this.traceHook && !this.cpu.halted) {
            this.traceHook(this.cpu.pc, this.cpu);
          }
          const c = this.cpu.step();
          cycles += c;
          this.vdp.hCounter = ((cycles * 256) / CYCLES_PER_LINE) & 0xFF;

          if (onAudioSample) {
            this.audioCycleAccum += c;
            while (this.audioCycleAccum >= this.cyclesPerSample) {
              this.audioCycleAccum -= this.cyclesPerSample;
              onAudioSample(this.mixSample());
            }
          }
        }
        this.vdp.stepScanline(line);
        this.cpu.irqLine = this.vdp.isIrqAsserted();
      }
      this.frameCount++;
    }
  }

  SMSMachine.FRAME_RATE = FRAME_RATE;
  SMSMachine.WIDTH = VDP.WIDTH;
  SMSMachine.HEIGHT = VDP.HEIGHT;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = SMSMachine;
  } else {
    root.SMS = root.SMS || {};
    root.SMS.Machine = SMSMachine;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
