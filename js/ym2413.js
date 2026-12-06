(function (root) {
  'use strict';

  const CLOCK = 3579545;
  const INTERNAL_RATE = CLOCK / 72; // 49715.902777... Hz
  const TWO_PI = Math.PI * 2;

  // Authentic YM2413 (OPLL) 15 ROM Instrument Patches (indices 1..15)
  // Format per patch: [r0, r1, r2, r3, r4, r5, r6, r7]
  // r0: M(AM,PM,EG,KR,ML), r1: C(AM,PM,EG,KR,ML)
  // r2: M(KL,TL),          r3: C(KL,0,DC,DM,FB)
  // r4: M(AR,DR),          r5: C(AR,DR)
  // r6: M(SL,RR),          r7: C(SL,RR)
  const ROM_PATCHES = [
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], // 0: User (overridden by regs 0..7)
    [0x71, 0x61, 0x1E, 0x17, 0xD0, 0x78, 0x00, 0x17], // 1: Violin
    [0x13, 0x41, 0x1A, 0x0D, 0xD8, 0xF7, 0x23, 0x13], // 2: Guitar
    [0x13, 0x01, 0x99, 0x00, 0xF2, 0xC4, 0x21, 0x23], // 3: Piano
    [0x11, 0x61, 0x0E, 0x07, 0x8D, 0x64, 0x70, 0x27], // 4: Flute
    [0x32, 0x21, 0x1E, 0x06, 0xE1, 0x76, 0x01, 0x28], // 5: Clarinet
    [0x31, 0x22, 0x16, 0x05, 0xE0, 0x71, 0x00, 0x18], // 6: Oboe
    [0x21, 0x61, 0x1D, 0x07, 0x82, 0x81, 0x11, 0x07], // 7: Trumpet
    [0x33, 0x21, 0x2D, 0x13, 0xB0, 0x70, 0x00, 0x07], // 8: Organ
    [0x61, 0x61, 0x1B, 0x06, 0x64, 0x65, 0x10, 0x17], // 9: Horn
    [0x41, 0x61, 0x0B, 0x18, 0x85, 0xF0, 0x81, 0x07], // 10: Synthesizer
    [0x33, 0x01, 0x83, 0x11, 0xEA, 0xEF, 0x10, 0x04], // 11: Harpsichord
    [0x17, 0xC1, 0x24, 0x07, 0xF8, 0xF8, 0x22, 0x12], // 12: Vibraphone
    [0x61, 0x50, 0x0C, 0x05, 0xD2, 0xF5, 0x40, 0x42], // 13: Synth Bass
    [0x01, 0x01, 0x55, 0x03, 0xC9, 0x95, 0x03, 0x02], // 14: Acoustic Bass
    [0x41, 0x41, 0x89, 0x03, 0xF1, 0xE4, 0xC0, 0x13], // 15: Electric Guitar
  ];

  // Rhythm patches (BD, HH/SD, TOM/CYM)
  const RHYTHM_PATCHES = {
    bd:     [0x01, 0x01, 0x18, 0x0F, 0xDF, 0xF8, 0x6A, 0x6D],
    hh_sd:  [0x01, 0x01, 0x00, 0x00, 0xC8, 0xD8, 0xA7, 0x68],
    tom_cy: [0x05, 0x01, 0x00, 0x00, 0xF8, 0xAA, 0x59, 0x55]
  };

  // Multiplier table (doubled to avoid 0.5)
  const MULT_TABLE = [1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 20, 24, 24, 30, 30];

  // Key Scale Level (KSL) attenuation in dB for fnum[8..5] (16 entries)
  const KSL_BASE = [
    0.0, 18.0, 24.0, 27.75, 30.0, 32.25, 33.75, 35.25,
    36.0, 37.5, 38.25, 39.0, 39.75, 40.5, 41.25, 42.0
  ];

  // Sine wave tables (1024 entries): 0 = full sine, 1 = half-rectified sine
  const SINE_SIZE = 1024;
  const SINE_MASK = SINE_SIZE - 1;
  const SINE_FULL = new Float32Array(SINE_SIZE);
  const SINE_HALF = new Float32Array(SINE_SIZE);
  for (let i = 0; i < SINE_SIZE; i++) {
    const s = Math.sin((i / SINE_SIZE) * TWO_PI);
    SINE_FULL[i] = s;
    SINE_HALF[i] = s > 0 ? s : 0;
  }

  // dB to linear gain lookup (0 dB .. 96 dB in 0.125 dB steps -> 768 entries)
  const DB_STEPS = 768;
  const DB_TO_LIN = new Float32Array(DB_STEPS + 1);
  for (let i = 0; i < DB_STEPS; i++) {
    DB_TO_LIN[i] = Math.pow(10, -(i * 0.125) / 20);
  }
  DB_TO_LIN[DB_STEPS] = 0;

  function dbToLin(db) {
    if (db <= 0) return 1.0;
    if (db >= 96) return 0.0;
    return DB_TO_LIN[(db * 8) | 0];
  }

  // Envelope states
  const EG_OFF     = 0;
  const EG_ATTACK  = 1;
  const EG_DECAY   = 2;
  const EG_SUSTAIN = 3;
  const EG_RELEASE = 4;

  // Exact YM2413 (OPLL) EG timing (48 dB full EG range, 128 steps @ 0.375 dB):
  // At rate 4 (shift=1): 128 * 4096 / 49715.9 = 10.545s for 48 dB -> base = 21090 ms
  const EG_MAX_DB = 48.0;
  const ATTACK_STEP = new Float32Array(64);
  const DECAY_STEP = new Float32Array(64);
  for (let r = 0; r < 64; r++) {
    if (r < 4) {
      ATTACK_STEP[r] = 0;
      DECAY_STEP[r] = 0;
    } else if (r >= 60) {
      ATTACK_STEP[r] = EG_MAX_DB; // instant attack
      DECAY_STEP[r] = EG_MAX_DB / (0.0026 * INTERNAL_RATE);
    } else {
      const shift = Math.floor(r / 4);
      const frac = 1.0 + (r & 3) * 0.25;
      const decayMs = 21090.0 / (frac * (1 << shift));
      DECAY_STEP[r] = EG_MAX_DB / ((decayMs * 0.001) * INTERNAL_RATE);
      const attackMs = decayMs * 0.11;
      ATTACK_STEP[r] = EG_MAX_DB / ((attackMs * 0.001) * INTERNAL_RATE);
    }
  }

  class Operator {
    constructor() {
      this.reset();
    }

    reset() {
      this.phase = 0; // 0..1024 (float)
      this.egState = EG_OFF;
      this.egLevel = EG_MAX_DB; // attenuation in dB (0 = max, 48 = silence)
      this.out0 = 0;
      this.out1 = 0;

      // Patch parameters
      this.am = false;
      this.pm = false;
      this.egType = false; // true = sustained, false = percussive
      this.kr = false;
      this.ml = 1;
      this.kl = 0;
      this.tl = 0;
      this.wf = 0;
      this.ar = 0;
      this.dr = 0;
      this.sl = 0;
      this.rr = 0;
    }

    keyOn() {
      if (this.ar === 0) {
        this.egState = EG_OFF;
        this.egLevel = EG_MAX_DB;
        return;
      }
      this.phase = 0;
      this.egState = EG_ATTACK;
      if (this.ar >= 15) {
        this.egLevel = 0;
        this.egState = EG_DECAY;
      } else {
        this.egLevel = EG_MAX_DB;
      }
    }

    keyOff() {
      if (this.egState !== EG_OFF) {
        this.egState = EG_RELEASE;
      }
    }

    stepEG(keyScale, sustainFlag) {
      if (this.egState === EG_OFF) return 96.0;

      const ksr = this.kr ? keyScale : (keyScale >> 2);

      if (this.egState === EG_ATTACK) {
        if (this.ar === 0) {
          this.egState = EG_OFF;
          this.egLevel = EG_MAX_DB;
        } else {
          const effRate = Math.min(63, this.ar * 4 + ksr);
          // Exponential-feel OPLL attack curve
          const step = ATTACK_STEP[effRate] * (0.28 + (this.egLevel / EG_MAX_DB) * 1.45);
          this.egLevel -= step;
          if (this.egLevel <= 0) {
            this.egLevel = 0;
            this.egState = EG_DECAY;
          }
        }
      } else if (this.egState === EG_DECAY) {
        const slDb = this.sl === 15 ? EG_MAX_DB : this.sl * 3.0;
        if (this.dr > 0) {
          const effRate = Math.min(63, this.dr * 4 + ksr);
          this.egLevel += DECAY_STEP[effRate];
        }
        if (this.egLevel >= slDb) {
          this.egLevel = slDb;
          this.egState = EG_SUSTAIN;
        }
      } else if (this.egState === EG_SUSTAIN) {
        if (!this.egType && this.rr > 0) {
          const effRate = Math.min(63, this.rr * 4 + ksr);
          this.egLevel += DECAY_STEP[effRate];
          if (this.egLevel >= EG_MAX_DB) {
            this.egLevel = EG_MAX_DB;
            this.egState = EG_OFF;
          }
        }
      } else if (this.egState === EG_RELEASE) {
        let rate;
        if (sustainFlag) {
          rate = 5;
        } else if (this.egType) {
          rate = this.rr;
        } else {
          rate = Math.max(this.rr, 7);
        }
        if (rate > 0) {
          const effRate = Math.min(63, rate * 4 + ksr);
          this.egLevel += DECAY_STEP[effRate];
        }
        if (this.egLevel >= EG_MAX_DB) {
          this.egLevel = EG_MAX_DB;
          this.egState = EG_OFF;
        }
      }

      return this.egLevel >= EG_MAX_DB ? 96.0 : this.egLevel;
    }
  }

  class YM2413 {
    constructor(sampleRate) {
      this.sampleRate = sampleRate || 44100;
      this.stepRatio = INTERNAL_RATE / this.sampleRate;
      this.regs = new Uint8Array(64);
      this.mods = [];
      this.cars = [];
      for (let i = 0; i < 9; i++) {
        this.mods.push(new Operator());
        this.cars.push(new Operator());
      }
      this.channelLevels = new Float32Array(9);
      this.reset();
    }

    setSampleRate(sr) {
      this.sampleRate = sr || 44100;
      this.stepRatio = INTERNAL_RATE / this.sampleRate;
    }

    reset() {
      this.regs.fill(0);
      this.addrLatch = 0;
      this.rhythmMode = false;
      this.rhythmBits = 0;
      this.amPhase = 0;
      this.pmPhase = 0;
      this.noise = 0x0001;
      this.sampleAccum = 0;
      this.lastSample = 0;
      this.channelLevels.fill(0);

      for (let i = 0; i < 9; i++) {
        this.mods[i].reset();
        this.cars[i].reset();
      }
      this.keyOn = new Uint8Array(9);
      this.sustain = new Uint8Array(9);
      this.fnum = new Uint16Array(9);
      this.block = new Uint8Array(9);
      this.inst = new Uint8Array(9);
      this.vol = new Uint8Array(9);
      this.fb = new Uint8Array(9);
    }

    writeAddress(val) {
      this.addrLatch = val & 0x3F;
    }

    applyPatch(ch, patch) {
      const m = this.mods[ch];
      const c = this.cars[ch];
      const r0 = patch[0], r1 = patch[1], r2 = patch[2], r3 = patch[3];
      const r4 = patch[4], r5 = patch[5], r6 = patch[6], r7 = patch[7];

      m.am = (r0 & 0x80) !== 0;
      m.pm = (r0 & 0x40) !== 0;
      m.egType = (r0 & 0x20) !== 0;
      m.kr = (r0 & 0x10) !== 0;
      m.ml = r0 & 0x0F;

      c.am = (r1 & 0x80) !== 0;
      c.pm = (r1 & 0x40) !== 0;
      c.egType = (r1 & 0x20) !== 0;
      c.kr = (r1 & 0x10) !== 0;
      c.ml = r1 & 0x0F;

      m.kl = (r2 >> 6) & 3;
      m.tl = r2 & 0x3F;

      c.kl = (r3 >> 6) & 3;
      c.wf = (r3 >> 4) & 1;
      m.wf = (r3 >> 3) & 1;
      this.fb[ch] = r3 & 7;

      m.ar = (r4 >> 4) & 0x0F;
      m.dr = r4 & 0x0F;
      c.ar = (r5 >> 4) & 0x0F;
      c.dr = r5 & 0x0F;

      m.sl = (r6 >> 4) & 0x0F;
      m.rr = r6 & 0x0F;
      c.sl = (r7 >> 4) & 0x0F;
      c.rr = r7 & 0x0F;
    }

    updateChannelPatch(ch) {
      if (this.rhythmMode && ch >= 6) {
        if (ch === 6) this.applyPatch(6, RHYTHM_PATCHES.bd);
        else if (ch === 7) this.applyPatch(7, RHYTHM_PATCHES.hh_sd);
        else if (ch === 8) this.applyPatch(8, RHYTHM_PATCHES.tom_cy);
        return;
      }
      const pIdx = this.inst[ch];
      if (pIdx === 0) {
        this.applyPatch(ch, this.regs);
      } else {
        this.applyPatch(ch, ROM_PATCHES[pIdx]);
      }
    }

    writeData(val) {
      val &= 0xFF;
      const r = this.addrLatch;
      this.regs[r] = val;

      if (r <= 0x07) {
        // User instrument patch changed -> update any channel using patch 0
        for (let ch = 0; ch < 9; ch++) {
          if (this.inst[ch] === 0 && !(this.rhythmMode && ch >= 6)) {
            this.updateChannelPatch(ch);
          }
        }
      } else if (r === 0x0E) {
        const newRhythm = (val & 0x20) !== 0;
        if (newRhythm !== this.rhythmMode) {
          this.rhythmMode = newRhythm;
          for (let ch = 6; ch < 9; ch++) {
            this.updateChannelPatch(ch);
          }
        }
        if (this.rhythmMode) {
          const prev = this.rhythmBits;
          // BD (bit 4) -> ch 6 mod & car
          if ((val & 0x10) && !(prev & 0x10)) { this.mods[6].keyOn(); this.cars[6].keyOn(); }
          else if (!(val & 0x10) && (prev & 0x10)) { this.mods[6].keyOff(); this.cars[6].keyOff(); }
          // SD (bit 3) -> ch 7 car
          if ((val & 0x08) && !(prev & 0x08)) this.cars[7].keyOn();
          else if (!(val & 0x08) && (prev & 0x08)) this.cars[7].keyOff();
          // TOM (bit 2) -> ch 8 mod
          if ((val & 0x04) && !(prev & 0x04)) this.mods[8].keyOn();
          else if (!(val & 0x04) && (prev & 0x04)) this.mods[8].keyOff();
          // CYM (bit 1) -> ch 8 car
          if ((val & 0x02) && !(prev & 0x02)) this.cars[8].keyOn();
          else if (!(val & 0x02) && (prev & 0x02)) this.cars[8].keyOff();
          // HH (bit 0) -> ch 7 mod
          if ((val & 0x01) && !(prev & 0x01)) this.mods[7].keyOn();
          else if (!(val & 0x01) && (prev & 0x01)) this.mods[7].keyOff();
          this.rhythmBits = val & 0x1F;
        } else {
          if (this.rhythmBits !== 0) {
            this.mods[6].keyOff(); this.cars[6].keyOff();
            this.mods[7].keyOff(); this.cars[7].keyOff();
            this.mods[8].keyOff(); this.cars[8].keyOff();
          }
          this.rhythmBits = 0;
        }
      } else if (r >= 0x10 && r <= 0x18) {
        const ch = r - 0x10;
        this.fnum[ch] = (this.fnum[ch] & 0x100) | val;
      } else if (r >= 0x20 && r <= 0x28) {
        const ch = r - 0x20;
        this.fnum[ch] = (this.fnum[ch] & 0x0FF) | ((val & 0x01) << 8);
        this.block[ch] = (val >> 1) & 0x07;
        const newKey = (val & 0x10) !== 0 ? 1 : 0;
        this.sustain[ch] = (val & 0x20) !== 0 ? 1 : 0;
        if (!(this.rhythmMode && ch >= 6)) {
          if (newKey && !this.keyOn[ch]) {
            this.mods[ch].keyOn();
            this.cars[ch].keyOn();
          } else if (!newKey && this.keyOn[ch]) {
            this.mods[ch].keyOff();
            this.cars[ch].keyOff();
          }
        }
        this.keyOn[ch] = newKey;
      } else if (r >= 0x30 && r <= 0x38) {
        const ch = r - 0x30;
        this.inst[ch] = (val >> 4) & 0x0F;
        this.vol[ch] = val & 0x0F;
        this.updateChannelPatch(ch);
      }
    }

    calcKSL(kl, block, fnum) {
      if (kl === 0) return 0;
      const base = KSL_BASE[(fnum >> 5) & 0x0F] - 6.0 * (7 - block);
      if (base <= 0) return 0;
      if (kl === 1) return base * 0.25;  // 1.5 dB/oct
      if (kl === 2) return base * 0.5;   // 3.0 dB/oct
      return base;
    }

    stepInternal() {
      // Advance LFOs
      this.amPhase = (this.amPhase + 3.7 / INTERNAL_RATE) % 1.0;
      this.pmPhase = (this.pmPhase + 6.4 / INTERNAL_RATE) % 1.0;
      const amDb = (1.0 - Math.cos(this.amPhase * TWO_PI)) * 0.5 * 4.8; // 0..4.8 dB
      const pmMult = 1.0 + Math.sin(this.pmPhase * TWO_PI) * 0.007;     // +/- ~12 cents

      // Advance 23-bit rhythm noise LFSR
      const nBit = ((this.noise) ^ (this.noise >> 14) ^ (this.noise >> 15) ^ (this.noise >> 22)) & 1;
      this.noise = ((this.noise >> 1) | (nBit << 22)) & 0x7FFFFF;
      const noiseOut = (this.noise & 1) ? 1 : -1;

      let mix = 0;
      const melodyCount = this.rhythmMode ? 6 : 9;

      // Melody channels
      for (let ch = 0; ch < melodyCount; ch++) {
        const m = this.mods[ch];
        const c = this.cars[ch];
        const fn = this.fnum[ch];
        const blk = this.block[ch];
        const ks = (blk << 1) | ((fn >> 8) & 1);
        const sus = this.sustain[ch] !== 0;

        const mEg = m.stepEG(ks, sus);
        const cEg = c.stepEG(ks, sus);

        if (c.egState === EG_OFF) {
          this.channelLevels[ch] = 0;
          continue;
        }

        // Official Yamaha YM2413 (OPLL) frequency formula:
        // freq = (fn * 2^(blk - 1) * (MULT/2) / 2^18) * 49715.9 = (fn * 2^blk * MULT / 2^20) * 49715.9
        // phaseStep (in 1024-entry table) = (freq / 49715.9) * 1024 = fn * 2^blk * MULT / 1024
        const baseStep = (fn * (1 << blk)) / 1024.0;
        const mStep = baseStep * MULT_TABLE[m.ml] * (m.pm ? pmMult : 1.0);
        const cStep = baseStep * MULT_TABLE[c.ml] * (c.pm ? pmMult : 1.0);

        m.phase = (m.phase + mStep) % SINE_SIZE;
        c.phase = (c.phase + cStep) % SINE_SIZE;

        // Modulator feedback
        const fb = this.fb[ch];
        const fbMod = fb ? ((m.out0 + m.out1) * (1 << (fb - 1)) * (SINE_SIZE / 128.0)) : 0;
        const mIdx = (Math.floor(m.phase + fbMod) & SINE_MASK);
        const mWave = m.wf ? SINE_HALF[mIdx] : SINE_FULL[mIdx];
        const mAtt = mEg + m.tl * 0.75 + this.calcKSL(m.kl, blk, fn) + (m.am ? amDb : 0);
        const mOut = mWave * dbToLin(mAtt);
        m.out1 = m.out0;
        m.out0 = mOut;

        // Carrier (OPLL peak modulation depth = +-4*PI = +-2.0 * SINE_SIZE)
        const cMod = mOut * (SINE_SIZE * 2.0);
        const cIdx = (Math.floor(c.phase + cMod) & SINE_MASK);
        const cWave = c.wf ? SINE_HALF[cIdx] : SINE_FULL[cIdx];
        const cAtt = cEg + this.vol[ch] * 3.0 + this.calcKSL(c.kl, blk, fn) + (c.am ? amDb : 0);
        const cGain = dbToLin(cAtt);
        const cOut = cWave * cGain;

        mix += cOut;
        this.channelLevels[ch] = cGain;
      }

      // Rhythm channels (ch 6..8 when rhythmMode is active)
      if (this.rhythmMode) {
        // 1. Bass Drum (ch 6)
        {
          const m = this.mods[6], c = this.cars[6];
          const fn = this.fnum[6], blk = this.block[6];
          const ks = (blk << 1) | ((fn >> 8) & 1);
          const mEg = m.stepEG(ks, false);
          const cEg = c.stepEG(ks, false);
          if (c.egState !== EG_OFF) {
            const baseStep = (fn * (1 << blk)) / 1024.0;
            m.phase = (m.phase + baseStep * MULT_TABLE[m.ml]) % SINE_SIZE;
            c.phase = (c.phase + baseStep * MULT_TABLE[c.ml]) % SINE_SIZE;
            const mOut = SINE_FULL[Math.floor(m.phase) & SINE_MASK] * dbToLin(mEg + m.tl * 0.75);
            const cIdx = Math.floor(c.phase + mOut * (SINE_SIZE * 0.35)) & SINE_MASK;
            const cGain = dbToLin(cEg + this.vol[6] * 3.0);
            mix += SINE_FULL[cIdx] * cGain * 1.4;
            this.channelLevels[6] = cGain;
          } else {
            this.channelLevels[6] = 0;
          }
        }

        // 2. High-Hat (ch 7 mod) & Snare Drum (ch 7 car)
        {
          const hh = this.mods[7], sd = this.cars[7];
          const fn = this.fnum[7], blk = this.block[7];
          const ks = (blk << 1) | ((fn >> 8) & 1);
          const hhEg = hh.stepEG(ks, false);
          const sdEg = sd.stepEG(ks, false);
          const baseStep = (fn * (1 << blk)) / 1024.0;
          hh.phase = (hh.phase + baseStep * MULT_TABLE[hh.ml]) % SINE_SIZE;
          sd.phase = (sd.phase + baseStep * MULT_TABLE[sd.ml]) % SINE_SIZE;

          let lvl7 = 0;
          if (hh.egState !== EG_OFF) {
            const hhVol = (this.regs[0x37] >> 4) & 0x0F;
            const hhGain = dbToLin(hhEg + hhVol * 3.0);
            const hhWave = ((hh.phase & 128) ? 1 : -1) * noiseOut;
            mix += hhWave * hhGain * 0.7;
            lvl7 = Math.max(lvl7, hhGain);
          }
          if (sd.egState !== EG_OFF) {
            const sdVol = this.regs[0x37] & 0x0F;
            const sdGain = dbToLin(sdEg + sdVol * 3.0);
            const sdWave = SINE_FULL[Math.floor(sd.phase * 2) & SINE_MASK] * 0.35 + noiseOut * 0.65;
            mix += sdWave * sdGain * 1.1;
            lvl7 = Math.max(lvl7, sdGain);
          }
          this.channelLevels[7] = lvl7;
        }

        // 3. Tom-Tom (ch 8 mod) & Top Cymbal (ch 8 car)
        {
          const tom = this.mods[8], cym = this.cars[8];
          const fn = this.fnum[8], blk = this.block[8];
          const ks = (blk << 1) | ((fn >> 8) & 1);
          const tomEg = tom.stepEG(ks, false);
          const cymEg = cym.stepEG(ks, false);
          const baseStep = (fn * (1 << blk)) / 1024.0;
          tom.phase = (tom.phase + baseStep * MULT_TABLE[tom.ml]) % SINE_SIZE;
          cym.phase = (cym.phase + baseStep * MULT_TABLE[cym.ml]) % SINE_SIZE;

          let lvl8 = 0;
          if (tom.egState !== EG_OFF) {
            const tomVol = (this.regs[0x38] >> 4) & 0x0F;
            const tomGain = dbToLin(tomEg + tomVol * 3.0);
            mix += SINE_FULL[Math.floor(tom.phase) & SINE_MASK] * tomGain * 1.2;
            lvl8 = Math.max(lvl8, tomGain);
          }
          if (cym.egState !== EG_OFF) {
            const cymVol = this.regs[0x38] & 0x0F;
            const cymGain = dbToLin(cymEg + cymVol * 3.0);
            // Metallic cymbal shimmer using phase XOR + noise
            const p7 = Math.floor(this.mods[7].phase);
            const p8 = Math.floor(cym.phase);
            const bit = (((p7 >> 2) ^ (p7 >> 7) ^ (p8 >> 3) ^ (p8 >> 5)) & 1) ? 1 : -1;
            mix += (bit * 0.6 + noiseOut * 0.4) * cymGain * 0.85;
            lvl8 = Math.max(lvl8, cymGain);
          }
          this.channelLevels[8] = lvl8;
        }
      }

      // Normalize across channels
      return mix * 0.19;
    }

    nextSample() {
      this.sampleAccum += this.stepRatio;
      let steps = Math.floor(this.sampleAccum);
      this.sampleAccum -= steps;
      if (steps <= 0) return this.lastSample;
      let acc = 0;
      for (let i = 0; i < steps; i++) {
        acc += this.stepInternal();
      }
      this.lastSample = acc / steps;
      return this.lastSample;
    }

    getChannelLevels() {
      return this.channelLevels;
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = YM2413;
  } else {
    root.SMS = root.SMS || {};
    root.SMS.YM2413 = YM2413;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
