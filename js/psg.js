(function (root) {
  'use strict';

  const CLOCK = 3579545; // NTSC master clock
  const PSG_CLOCK = CLOCK / 16; // 223,721.5625 Hz

  // 2dB per attenuation step (0 = max, 15 = off)
  const VOL_TABLE = new Float32Array(16);
  for (let i = 0; i < 15; i++) {
    VOL_TABLE[i] = Math.pow(10, -0.1 * i);
  }
  VOL_TABLE[15] = 0;

  class PSG {
    constructor(sampleRate) {
      this.sampleRate = sampleRate || 44100;
      this.clocksPerSample = PSG_CLOCK / this.sampleRate;
      this.reset();
    }

    setSampleRate(sr) {
      this.sampleRate = sr || 44100;
      this.clocksPerSample = PSG_CLOCK / this.sampleRate;
    }

    reset() {
      this.tones = new Int32Array(4);
      this.volumes = new Uint8Array([15, 15, 15, 15]);
      this.counters = new Float64Array(4);
      this.outputs = new Int8Array([1, 1, 1, 1]);
      this.latchedChannel = 0;
      this.latchedType = 0; // 0 = tone/noise, 1 = volume
      this.noiseReg = 0x00;
      this.lfsr = 0x8000;
    }

    write(val) {
      val &= 0xFF;
      if (val & 0x80) {
        // Latch/data byte
        this.latchedChannel = (val >> 5) & 3;
        this.latchedType = (val >> 4) & 1;
        const data = val & 0x0F;
        if (this.latchedType === 1) {
          this.volumes[this.latchedChannel] = data;
        } else if (this.latchedChannel === 3) {
          this.noiseReg = data;
          this.lfsr = 0x8000;
        } else {
          this.tones[this.latchedChannel] = (this.tones[this.latchedChannel] & 0x3F0) | data;
        }
      } else {
        // Data byte
        const data = val & 0x3F;
        if (this.latchedType === 1) {
          this.volumes[this.latchedChannel] = data & 0x0F;
        } else if (this.latchedChannel === 3) {
          this.noiseReg = data & 0x0F;
          this.lfsr = 0x8000;
        } else {
          this.tones[this.latchedChannel] = (this.tones[this.latchedChannel] & 0x0F) | (data << 4);
        }
      }
    }

    nextSample() {
      const step = this.clocksPerSample;
      let sum = 0;

      // 3 square-wave tone channels
      for (let ch = 0; ch < 3; ch++) {
        const vol = VOL_TABLE[this.volumes[ch]];
        let period = this.tones[ch];
        if (period <= 1) {
          // Period 0 or 1 outputs constant +1 (used for DAC / silence)
          this.outputs[ch] = 1;
          sum += vol;
        } else {
          this.counters[ch] -= step;
          if (this.counters[ch] <= 0) {
            // Simple sub-sample averaging to reduce aliasing
            const flips = Math.floor(-this.counters[ch] / period) + 1;
            this.counters[ch] += flips * period;
            if (flips & 1) this.outputs[ch] = -this.outputs[ch];
          }
          sum += this.outputs[ch] * vol;
        }
      }

      // Noise channel (ch 3)
      const nRate = this.noiseReg & 3;
      const whiteNoise = (this.noiseReg & 4) !== 0;
      let nPeriod;
      if (nRate === 0) nPeriod = 0x10;
      else if (nRate === 1) nPeriod = 0x20;
      else if (nRate === 2) nPeriod = 0x40;
      else nPeriod = this.tones[2] || 0x10;

      this.counters[3] -= step;
      while (this.counters[3] <= 0) {
        this.counters[3] += nPeriod;
        this.outputs[3] = -this.outputs[3];
        if (this.outputs[3] === 1) {
          // SMS LFSR: 16-bit, tapped at bits 0 and 3 (0x0009)
          const fb = whiteNoise
            ? ((this.lfsr & 1) ^ ((this.lfsr >> 3) & 1))
            : (this.lfsr & 1);
          this.lfsr = (this.lfsr >> 1) | (fb << 15);
        }
      }
      const nVol = VOL_TABLE[this.volumes[3]];
      sum += ((this.lfsr & 1) ? 1 : -1) * nVol;

      // Normalize (4 channels max -> scale to comfortable level)
      return sum * 0.22;
    }

    getChannelLevels() {
      return [
        VOL_TABLE[this.volumes[0]],
        VOL_TABLE[this.volumes[1]],
        VOL_TABLE[this.volumes[2]],
        VOL_TABLE[this.volumes[3]]
      ];
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PSG;
  } else {
    root.SMS = root.SMS || {};
    root.SMS.PSG = PSG;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
