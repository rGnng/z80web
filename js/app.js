(function () {
  'use strict';

  const ROM_URL = './Sega_Master-System_Japan_v2.1_.sms';
  const FRAME_MS = 1000 / window.SMS.Machine.FRAME_RATE;
  const RING_SIZE = 16384;

  // DOM elements
  const loadingOverlay = document.getElementById('loadingOverlay');
  const mainStage = document.getElementById('mainStage');

  const canvas = document.getElementById('smsCanvas');
  const ctx = canvas.getContext('2d', { alpha: false });
  const imageData = ctx.createImageData(256, 192);
  let dotImageData = null;
  let dotBuf32 = null;

  const meterCanvas = document.getElementById('meterCanvas');
  const meterCtx = meterCanvas.getContext('2d');

  const crtScreen = document.getElementById('crtScreen');
  const crtFlash = document.getElementById('crtFlash');
  const soundPrompt = document.getElementById('soundPrompt');

  const resetBtn = document.getElementById('resetBtn');
  const crtBtn = document.getElementById('crtBtn');
  const dotBtn = document.getElementById('dotBtn');
  const trackerBtn = document.getElementById('trackerBtn');
  const trackerWrap = document.getElementById('trackerWrap');
  const trackerCanvas = document.getElementById('trackerCanvas');
  const trackerCtx = trackerCanvas.getContext('2d');
  const cpuBtn = document.getElementById('cpuBtn');
  const cpuWrap = document.getElementById('cpuWrap');
  const cpuCanvas = document.getElementById('cpuCanvas');
  const cpuCtx = cpuCanvas.getContext('2d');
  const pcReadout = document.getElementById('pcReadout');

  // State
  let sms = null;
  let running = false;
  let displayMode = 'crt'; // 'crt' | 'dot' | 'raw'
  let trackerEnabled = false;
  let cpuTraceEnabled = false;

  // Audio engine
  let audioCtx = null;
  let gainNode = null;
  let workletNode = null;
  let scriptNode = null;
  let useWorklet = false;
  let audioReady = false;
  let audioInitPromise = null;

  const ring = new Float32Array(RING_SIZE);
  let ringRead = 0;
  let ringWrite = 0;
  let workletQueued = 0;

  const SCOPE_SIZE = 512;
  const scopeBuf = new Float32Array(SCOPE_SIZE);
  let scopePos = 0;
  const ledLevels = new Float32Array(13);
  const peakLevels = new Float32Array(13);
  const peakHold = new Uint8Array(13);

  let meterW = 480;
  let meterH = 76;
  let meterDpr = 1;

  // Live Music Tracker state (continuous scroll, newest active row at bottom)
  const NOTE_NAMES = ['C-', 'C#', 'D-', 'D#', 'E-', 'F-', 'F#', 'G-', 'G#', 'A-', 'A#', 'B-'];
  const TRACKER_ROWS = 18;
  const trackerHistory = [];
  let trackerRowNum = 0;
  let trackerTick = 0;
  let prevFmKeys = new Uint8Array(6);
  let prevFmNotes = ['', '', '', '', '', ''];
  let prevPsgNotes = ['', '', ''];
  let pendingRhythm = 0;

  let trackerW = 480;
  let trackerH = 186;
  let trackerDpr = 1;

  // Live Z80 CPU Disassembler / Trace Monitor state
  const CPU_ROWS = 18;
  const cpuHistory = [];
  const cpuQueue = [];
  let cpuFrameCaptures = 0;
  let cpuLastPc = -1;
  let cpuScrollTick = 0;
  let cpuW = 480;
  let cpuH = 360;
  let cpuDpr = 1;
  const prevRegs = new Int32Array(10).fill(-1);
  const regFlash = new Float32Array(10);

  function resizeCpuCanvas() {
    const rect = cpuCanvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (cpuCanvas.width !== pw || cpuCanvas.height !== ph) {
      cpuCanvas.width = pw;
      cpuCanvas.height = ph;
    }
    cpuW = rect.width;
    cpuH = rect.height;
    cpuDpr = dpr;
  }

  function onCpuTrace(pc, cpu) {
    // Capture real executed instructions per frame and collapse consecutive repeats
    if (cpuFrameCaptures >= 24) return;
    // Skip idle VBlank wait spin (0x0163..0x0166) unless queue is empty
    if (pc >= 0x0163 && pc <= 0x0166 && cpuQueue.length > 0) return;

    const qTail = cpuQueue.length > 0 ? cpuQueue[cpuQueue.length - 1] : null;
    if (qTail && qTail.addr === pc) {
      qTail.count++;
      return;
    }

    cpuLastPc = pc;
    const ins = window.SMS.disassemble((a) => sms.memRead(a), pc);
    // For IN/OUT (C) resolve actual port tag from C register
    if (ins.tag === 'I/O') {
      const resolved = window.SMS.portTag(cpu.c);
      if (resolved) ins.tag = resolved;
    }
    ins.count = 1;
    cpuQueue.push(ins);
    if (cpuQueue.length > 48) cpuQueue.shift();
    cpuFrameCaptures++;
  }

  function stepCpuTraceDisplay() {
    if (!cpuTraceEnabled) return;
    cpuScrollTick++;
    if (cpuScrollTick < 3) return; // ~20 lines/sec readable terminal scroll
    cpuScrollTick = 0;

    if (cpuQueue.length > 0) {
      const next = cpuQueue.shift();
      const hTail = cpuHistory.length > 0 ? cpuHistory[cpuHistory.length - 1] : null;
      if (hTail && hTail.addr === next.addr && hTail.text === next.text) {
        hTail.count += next.count;
      } else {
        cpuHistory.push(next);
        if (cpuHistory.length > CPU_ROWS) cpuHistory.shift();
      }
    }
  }

  function h4(v) { return (v & 0xFFFF).toString(16).toUpperCase().padStart(4, '0'); }

  function renderCpuTrace() {
    if (!cpuTraceEnabled || !sms) return;
    resizeCpuCanvas();
    const w = cpuW;
    const h = cpuH;
    const c = cpuCtx;

    c.save();
    c.scale(cpuDpr, cpuDpr);
    c.clearRect(0, 0, w, h);

    const compact = w < 440;
    const headerH = compact ? 40 : 44;
    const padY = 6;
    const availH = h - headerH - padY * 2;
    const rowH = availH / CPU_ROWS;
    const fontSize = Math.max(9.5, Math.min(compact ? 10.5 : 12.5, Math.floor(rowH * 0.64)));

    // Top Z80 Register, Interrupt & Flags Header (same style as Tracker header)
    c.fillStyle = 'rgba(0, 0, 0, 0.58)';
    c.fillRect(0, 0, w, headerH);

    const cpu = sms.cpu;
    const regFont = compact ? 8.5 : 10;
    c.font = `700 ${regFont}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    c.textBaseline = 'middle';
    c.textAlign = 'left';

    const regVals = [
      cpu.getAF(), cpu.getBC(), cpu.getDE(), cpu.getHL(),
      cpu.ix, cpu.iy, cpu.sp, cpu.pc,
      cpu.i, cpu.r
    ];
    for (let i = 0; i < 10; i++) {
      if (prevRegs[i] !== -1 && prevRegs[i] !== regVals[i]) {
        regFlash[i] = 1.0;
      } else {
        regFlash[i] *= 0.84;
      }
      prevRegs[i] = regVals[i];
    }

    const h2 = (v) => (v & 0xFF).toString(16).toUpperCase().padStart(2, '0');
    const regColor = (idx, baseColor) => (regFlash[idx] > 0.25 ? '#fde68a' : baseColor);

    const r1 = [
      ['AF', h4(regVals[0]), 0],
      ['BC', h4(regVals[1]), 1],
      ['DE', h4(regVals[2]), 2],
      ['HL', h4(regVals[3]), 3],
      ['IR', h2(regVals[8]) + h2(regVals[9]), 9]
    ];
    const r2 = [
      ['IX', h4(regVals[4]), 4],
      ['IY', h4(regVals[5]), 5],
      ['SP', h4(regVals[6]), 6],
      ['PC', h4(regVals[7]), 7],
      ['IM' + cpu.im, cpu.iff1 ? 'EI' : 'DI', -1]
    ];

    const colSpan = (w * 0.78) / 5;
    const yR1 = headerH * 0.30;
    const yR2 = headerH * 0.72;
    const valOff = compact ? 15 : 19;
    for (let i = 0; i < 5; i++) {
      const rx = 8 + i * colSpan;
      c.fillStyle = '#64748b';
      c.fillText(r1[i][0], rx, yR1);
      c.fillStyle = regColor(r1[i][2], '#e2e8f0');
      c.fillText(r1[i][1], rx + valOff, yR1);

      c.fillStyle = '#64748b';
      c.fillText(r2[i][0], rx, yR2);
      if (i === 4) {
        c.fillStyle = cpu.iff1 ? '#34d399' : '#fb7185';
        c.fillText(r2[i][1], rx + (compact ? 21 : 25), yR2);
      } else {
        c.fillStyle = regColor(r2[i][2], i === 3 ? '#38e8ff' : '#cbd5e1');
        c.fillText(r2[i][1], rx + valOff, yR2);
      }
    }

    // Flags LEDs (S Z H P N C) on right side of header
    const flags = [
      ['S', cpu.f & 0x80],
      ['Z', cpu.f & 0x40],
      ['H', cpu.f & 0x10],
      ['P', cpu.f & 0x04],
      ['N', cpu.f & 0x02],
      ['C', cpu.f & 0x01]
    ];
    const fx0 = w * 0.80;
    const fStep = (w * 0.19) / 6;
    c.textAlign = 'center';
    c.fillStyle = '#64748b';
    c.fillText('FLAGS', fx0 + fStep * 2.5, yR1);
    for (let i = 0; i < 6; i++) {
      c.fillStyle = flags[i][1] ? '#38e8ff' : '#2d3748';
      c.fillText(flags[i][0], fx0 + i * fStep + fStep * 0.5, yR2);
    }

    // Disassembly rows (newest active instruction at bottom)
    c.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    const count = cpuHistory.length;
    const addrX = 12;
    const bytesX = compact ? w * 0.17 : w * 0.15;
    const mnemX = compact ? w * 0.43 : w * 0.37;
    const tagX = w - 12;

    for (let i = 0; i < count; i++) {
      const ins = cpuHistory[i];
      const yTop = headerH + padY + i * rowH;
      const cy = yTop + rowH * 0.5;
      const isCurrent = (i === count - 1);
      const dist = count - 1 - i;
      const alpha = isCurrent ? 1.0 : Math.max(0.32, 1.0 - dist * 0.036);

      if (isCurrent) {
        c.fillStyle = 'rgba(34, 211, 238, 0.2)';
        c.fillRect(0, yTop, w, rowH);
        c.fillStyle = '#22d3ee';
        c.fillRect(0, yTop, 3, rowH);
      } else if ((i & 3) === 0) {
        c.fillStyle = 'rgba(255, 255, 255, 0.045)';
        c.fillRect(0, yTop, w, rowH);
      }

      c.globalAlpha = alpha;
      c.textAlign = 'left';

      // Address
      c.fillStyle = isCurrent ? '#ffffff' : '#64748b';
      c.fillText(h4(ins.addr), addrX, cy);

      // Raw hex bytes
      c.fillStyle = isCurrent ? '#94a3b8' : '#475569';
      c.fillText(ins.bytes, bytesX, cy);

      // Mnemonic color-coded by instruction category
      if (ins.kind === 'io') c.fillStyle = '#38e8ff';
      else if (ins.kind === 'ctrl') c.fillStyle = '#fbbf24';
      else if (ins.kind === 'alu') c.fillStyle = '#34d399';
      else c.fillStyle = '#e2e8f0';
      c.fillText(ins.text, mnemX, cy);

      // Repeat count badge (×N) and hardware chip tag pill ([FM] / [VDP] / [PSG])
      let rightEdge = tagX;
      if (ins.tag) {
        c.textAlign = 'right';
        if (ins.tag === 'FM') c.fillStyle = '#f0abfc';
        else if (ins.tag === 'VDP') c.fillStyle = '#38e8ff';
        else if (ins.tag === 'PSG') c.fillStyle = '#fbbf24';
        else c.fillStyle = '#94a3b8';
        const tagStr = '[' + ins.tag + ']';
        c.fillText(tagStr, rightEdge, cy);
        rightEdge -= c.measureText(tagStr).width + 6;
      }
      if (ins.count > 1) {
        c.textAlign = 'right';
        c.fillStyle = '#fb7185';
        c.fillText('×' + ins.count, rightEdge, cy);
      }
    }

    c.globalAlpha = 1;
    c.restore();
  }

  function freqToNote(freq) {
    if (!freq || freq < 20 || freq > 14000) return '---';
    const midi = Math.round(69 + 12 * Math.log2(freq / 440));
    if (midi < 12 || midi > 119) return '---';
    const octave = Math.floor(midi / 12) - 1;
    return NOTE_NAMES[midi % 12] + octave;
  }

  function resizeTrackerCanvas() {
    const rect = trackerCanvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (trackerCanvas.width !== pw || trackerCanvas.height !== ph) {
      trackerCanvas.width = pw;
      trackerCanvas.height = ph;
    }
    trackerW = rect.width;
    trackerH = rect.height;
    trackerDpr = dpr;
  }

  function captureTrackerFrame() {
    if (!sms) return;
    // Latch any rhythm hits that occurred on this frame
    if (sms.ym.rhythmMode) {
      pendingRhythm |= sms.ym.rhythmBits;
    }
    trackerTick++;
    if (trackerTick < 6) return; // ~10 rows/sec classic tracker speed
    trackerTick = 0;

    const row = {
      num: trackerRowNum & 0xFF,
      fm: [],
      drm: '',
      psg: []
    };
    trackerRowNum++;

    // YM2413 Melody Ch 0..3
    for (let ch = 0; ch < 4; ch++) {
      const key = sms.ym.keyOn[ch];
      const vol = 15 - (sms.ym.vol[ch] & 0x0F);
      const lvl = sms.ym.channelLevels[ch];
      const fn = sms.ym.fnum[ch];
      const blk = sms.ym.block[ch];
      const freq = (fn * (1 << blk) * 49715.902777) / 524288.0;
      const note = (key && lvl > 0.01) ? freqToNote(freq) : '---';
      const isNew = key && (!prevFmKeys[ch] || note !== prevFmNotes[ch]);
      const isOff = !key && prevFmKeys[ch];
      prevFmKeys[ch] = key;
      prevFmNotes[ch] = note;
      row.fm.push({
        text: isOff ? '===' : (isNew ? note : (key && lvl > 0.01 ? ' · ' : '---')),
        vol: (key && lvl > 0.01) ? vol.toString(16).toUpperCase() : '.',
        fresh: isNew,
        active: key && lvl > 0.01
      });
    }

    // YM2413 Rhythm
    const rb = pendingRhythm;
    pendingRhythm = 0;
    const drums = [];
    if (rb & 0x10) drums.push('BD');
    if (rb & 0x08) drums.push('SD');
    if (rb & 0x04) drums.push('TM');
    if (rb & 0x02) drums.push('CY');
    if (rb & 0x01) drums.push('HH');
    row.drm = drums.length ? drums.slice(0, 2).join('') : '---';

    // SN76489 PSG Tone Ch 0..2
    for (let ch = 0; ch < 3; ch++) {
      const att = sms.psg.volumes[ch];
      const vol = 15 - att;
      const period = sms.psg.tones[ch];
      const active = att < 15 && period > 1;
      const freq = active ? (3579545 / (32 * period)) : 0;
      const note = active ? freqToNote(freq) : '---';
      const isNew = active && note !== prevPsgNotes[ch];
      prevPsgNotes[ch] = active ? note : '';
      row.psg.push({
        text: isNew ? note : (active ? ' · ' : '---'),
        vol: active ? vol.toString(16).toUpperCase() : '.',
        fresh: isNew,
        active
      });
    }

    trackerHistory.push(row);
    if (trackerHistory.length > TRACKER_ROWS) {
      trackerHistory.shift();
    }
  }

  function renderTracker() {
    if (!trackerEnabled) return;
    resizeTrackerCanvas();
    const w = trackerW;
    const h = trackerH;
    const c = trackerCtx;

    c.save();
    c.scale(trackerDpr, trackerDpr);
    c.clearRect(0, 0, w, h);

    const headerH = 24;
    const padY = 6;
    const availH = h - headerH - padY * 2;
    const rowH = availH / TRACKER_ROWS;
    const compact = w < 440;
    const fontSize = Math.max(9.5, Math.min(compact ? 10.5 : 12.5, Math.floor(rowH * 0.64)));
    c.font = `700 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    c.textBaseline = 'middle';

    const cols = [
      { label: 'RW',  x: 0.045, color: '#7dd3fc' },
      { label: 'FM1', x: 0.155, color: '#34d399' },
      { label: 'FM2', x: 0.275, color: '#34d399' },
      { label: 'FM3', x: 0.395, color: '#34d399' },
      { label: 'FM4', x: 0.515, color: '#34d399' },
      { label: 'DRM', x: 0.625, color: '#e879f9' },
      { label: 'PS1', x: 0.74,  color: '#fbbf24' },
      { label: 'PS2', x: 0.85,  color: '#fbbf24' },
      { label: 'PS3', x: 0.95,  color: '#fbbf24' }
    ];

    // Header bar
    c.fillStyle = 'rgba(0, 0, 0, 0.58)';
    c.fillRect(0, 0, w, headerH);
    c.textAlign = 'center';
    for (const col of cols) {
      c.fillStyle = col.color;
      c.fillText(col.label, w * col.x, headerH * 0.5 + 0.5);
    }

    // Draw rows top-to-bottom (active newest row at the bottom)
    const count = trackerHistory.length;
    for (let i = 0; i < count; i++) {
      const row = trackerHistory[i];
      const yTop = headerH + padY + i * rowH;
      const cy = yTop + rowH * 0.5;
      const isCurrent = (i === count - 1);
      const distFromCur = count - 1 - i;
      const alpha = isCurrent ? 1.0 : Math.max(0.32, 1.0 - distFromCur * 0.036);

      if (isCurrent) {
        c.fillStyle = 'rgba(34, 211, 238, 0.2)';
        c.fillRect(0, yTop, w, rowH);
        c.fillStyle = '#22d3ee';
        c.fillRect(0, yTop, 3, rowH);
      } else if ((row.num & 3) === 0) {
        c.fillStyle = 'rgba(255, 255, 255, 0.045)';
        c.fillRect(0, yTop, w, rowH);
      }

      c.globalAlpha = alpha;

      // Row number
      c.fillStyle = isCurrent ? '#ffffff' : ((row.num & 3) === 0 ? '#94a3b8' : '#4b5568');
      c.fillText(row.num.toString(16).toUpperCase().padStart(2, '0'), w * cols[0].x, cy);

      // FM1..FM4
      for (let k = 0; k < 4; k++) {
        const cell = row.fm[k];
        c.fillStyle = cell.fresh ? '#67e8f9' : (cell.active ? '#22c55e' : '#3b4659');
        const txt = compact ? cell.text : (cell.text + ' ' + cell.vol);
        c.fillText(txt, w * cols[1 + k].x, cy);
      }

      // Rhythm
      const hasDrm = row.drm !== '---';
      c.fillStyle = hasDrm ? '#f0abfc' : '#3b4659';
      c.fillText(row.drm, w * cols[5].x, cy);

      // PSG1..PSG3
      for (let k = 0; k < 3; k++) {
        const cell = row.psg[k];
        c.fillStyle = cell.fresh ? '#fde68a' : (cell.active ? '#f59e0b' : '#3b4659');
        const txt = compact ? cell.text : (cell.text + ' ' + cell.vol);
        c.fillText(txt, w * cols[6 + k].x, cy);
      }
    }

    c.globalAlpha = 1;
    c.restore();
  }

  function resizeMeterCanvas() {
    const rect = meterCanvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const pw = Math.round(rect.width * dpr);
    const ph = Math.round(rect.height * dpr);
    if (meterCanvas.width !== pw || meterCanvas.height !== ph) {
      meterCanvas.width = pw;
      meterCanvas.height = ph;
    }
    meterW = rect.width;
    meterH = rect.height;
    meterDpr = dpr;
  }

  let lastTime = 0;
  let timeAccum = 0;
  let pcTimer = 0;

  const WORKLET_CODE = `
    class SMSAudioProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.size = 16384;
        this.mask = this.size - 1;
        this.buf = new Float32Array(this.size);
        this.r = 0;
        this.w = 0;
        this.last = 0;
        this.port.onmessage = (e) => {
          const data = e.data;
          for (let i = 0; i < data.length; i++) {
            this.buf[this.w] = data[i];
            this.w = (this.w + 1) & this.mask;
            if (this.w === this.r) {
              this.r = (this.r + 1) & this.mask;
            }
          }
        };
      }
      process(inputs, outputs) {
        const out = outputs[0][0];
        if (!out) return true;
        for (let i = 0; i < out.length; i++) {
          if (this.r !== this.w) {
            this.last = this.buf[this.r];
            this.r = (this.r + 1) & this.mask;
          } else {
            this.last *= 0.995;
          }
          out[i] = this.last;
        }
        const avail = (this.w - this.r) & this.mask;
        this.port.postMessage(avail);
        return true;
      }
    }
    registerProcessor('sms-audio-processor', SMSAudioProcessor);
  `;

  // Synchronously unlocks AudioContext inside a user gesture (critical for iOS Safari)
  function unlockAudioFromGesture() {
    if (!sms) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx) {
      audioCtx = new AudioCtx();
    }

    // Resume synchronously before any await
    const resumePromise = (audioCtx.state === 'suspended')
      ? audioCtx.resume().catch(() => {})
      : Promise.resolve();

    // Play a 1-sample silent buffer synchronously to satisfy strict iOS Safari audio unlock
    try {
      const silentBuf = audioCtx.createBuffer(1, 1, audioCtx.sampleRate);
      const src = audioCtx.createBufferSource();
      src.buffer = silentBuf;
      src.connect(audioCtx.destination);
      src.start(0);
    } catch (_) {}

    if (!audioInitPromise) {
      audioInitPromise = setupAudioGraph().catch((err) => {
        audioInitPromise = null;
        console.error('Audio setup failed:', err);
      });
    }

    Promise.all([resumePromise, audioInitPromise]).then(() => {
      if (audioCtx && audioCtx.state === 'running' && gainNode) {
        audioReady = true;
        soundPrompt.classList.add('hidden');
      }
    });
  }

  async function setupAudioGraph() {
    if (sms && sms.sampleRate !== audioCtx.sampleRate) {
      sms.setSampleRate(audioCtx.sampleRate);
    }

    gainNode = audioCtx.createGain();
    gainNode.gain.value = 0.85;
    gainNode.connect(audioCtx.destination);

    if (audioCtx.audioWorklet && typeof Blob !== 'undefined') {
      try {
        const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        await audioCtx.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);

        workletNode = new AudioWorkletNode(audioCtx, 'sms-audio-processor', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1]
        });
        workletNode.port.onmessage = (e) => {
          workletQueued = e.data;
        };
        workletNode.connect(gainNode);
        useWorklet = true;
      } catch (_) {
        useWorklet = false;
      }
    }

    if (!useWorklet) {
      scriptNode = audioCtx.createScriptProcessor(1024, 0, 1);
      let lastSample = 0;
      scriptNode.onaudioprocess = (ev) => {
        const out = ev.outputBuffer.getChannelData(0);
        const mask = RING_SIZE - 1;
        for (let i = 0; i < out.length; i++) {
          if (ringRead !== ringWrite) {
            lastSample = ring[ringRead];
            ringRead = (ringRead + 1) & mask;
          } else {
            lastSample *= 0.995;
          }
          out[i] = lastSample;
        }
      };
      scriptNode.connect(gainNode);
    }
  }

  function getQueuedSamples() {
    if (!audioReady) return 0;
    if (useWorklet) return workletQueued;
    return (ringWrite - ringRead) & (RING_SIZE - 1);
  }

  let frameSamples = new Float32Array(2048);
  let frameSampleCount = 0;

  function onSample(s) {
    if (audioReady && frameSampleCount < frameSamples.length) {
      frameSamples[frameSampleCount++] = s;
    }
    scopeBuf[scopePos] = s;
    scopePos = (scopePos + 1) & (SCOPE_SIZE - 1);
  }

  function flushFrameSamples() {
    if (!audioReady || frameSampleCount === 0) {
      frameSampleCount = 0;
      return;
    }
    if (useWorklet && workletNode) {
      const chunk = frameSamples.slice(0, frameSampleCount);
      workletNode.port.postMessage(chunk, [chunk.buffer]);
      workletQueued += frameSampleCount;
    } else {
      const mask = RING_SIZE - 1;
      for (let i = 0; i < frameSampleCount; i++) {
        ring[ringWrite] = frameSamples[i];
        ringWrite = (ringWrite + 1) & mask;
        if (ringWrite === ringRead) {
          ringRead = (ringRead + 1) & mask;
        }
      }
    }
    frameSampleCount = 0;
  }

  function triggerCrtFlash() {
    crtFlash.classList.remove('ignite');
    void crtFlash.offsetWidth;
    crtFlash.classList.add('ignite');
  }

  function ensureHiResBuffer() {
    if (!dotImageData) {
      dotImageData = ctx.createImageData(1024, 768);
      dotBuf32 = new Uint32Array(dotImageData.data.buffer);
    }
  }

  function renderCrtScanlines() {
    ensureHiResBuffer();
    const src = sms.vdp.framebuffer;
    const dst = dotBuf32;
    const stride = 1024;

    for (let y = 0; y < 192; y++) {
      const srcRow = y * 256 * 4;
      const dstY = y * 4 * stride;
      const r0 = dstY;
      const r1 = dstY + stride;
      const r2 = dstY + stride * 2;
      const r3 = dstY + stride * 3;

      for (let x = 0; x < 256; x++) {
        const si = srcRow + x * 4;
        const r = src[si];
        const g = src[si + 1];
        const b = src[si + 2];

        // Authentic 1980s CRT electron beam profile (bright pixels bloom wider into scanline gap)
        const lum = (r + g + b) * (1 / 765);
        const coreGain = 1.12;
        const shGain = 0.78 + lum * 0.14;
        const gapGain = 0.14 + lum * 0.18;

        const cr = r > 227 ? 255 : (r * coreGain) | 0;
        const cg = g > 227 ? 255 : (g * coreGain) | 0;
        const cb = b > 227 ? 255 : (b * coreGain) | 0;
        const core = 0xFF000000 | (cb << 16) | (cg << 8) | cr;
        // Subtle Trinitron aperture grille edge on 4th subpixel
        const coreDim = 0xFF000000 | (((cb * 0.92) | 0) << 16) | (((cg * 0.92) | 0) << 8) | ((cr * 0.92) | 0);

        const sr = (r * shGain) | 0;
        const sg = (g * shGain) | 0;
        const sb = (b * shGain) | 0;
        const shoulder = 0xFF000000 | (sb << 16) | (sg << 8) | sr;
        const shoulderDim = 0xFF000000 | (((sb * 0.92) | 0) << 16) | (((sg * 0.92) | 0) << 8) | ((sr * 0.92) | 0);

        const gr = (r * gapGain) | 0;
        const gg = (g * gapGain) | 0;
        const gb = (b * gapGain) | 0;
        const gap = 0xFF000000 | (gb << 16) | (gg << 8) | gr;

        const dx = x * 4;
        dst[r0 + dx] = shoulder; dst[r0 + dx + 1] = shoulder; dst[r0 + dx + 2] = shoulder; dst[r0 + dx + 3] = shoulderDim;
        dst[r1 + dx] = core;     dst[r1 + dx + 1] = core;     dst[r1 + dx + 2] = core;     dst[r1 + dx + 3] = coreDim;
        dst[r2 + dx] = shoulder; dst[r2 + dx + 1] = shoulder; dst[r2 + dx + 2] = shoulder; dst[r2 + dx + 3] = shoulderDim;
        dst[r3 + dx] = gap;      dst[r3 + dx + 1] = gap;      dst[r3 + dx + 2] = gap;      dst[r3 + dx + 3] = gap;
      }
    }

    ctx.putImageData(dotImageData, 0, 0);
  }

  function renderDotMatrix() {
    ensureHiResBuffer();
    const src = sms.vdp.framebuffer;
    const dst = dotBuf32;
    const stride = 1024;

    for (let y = 0; y < 192; y++) {
      const srcRow = y * 256 * 4;
      const dstY = y * 4 * stride;
      const r0 = dstY;
      const r1 = dstY + stride;
      const r2 = dstY + stride * 2;
      const r3 = dstY + stride * 3;

      for (let x = 0; x < 256; x++) {
        const si = srcRow + x * 4;
        const r = src[si];
        const g = src[si + 1];
        const b = src[si + 2];

        // Authentic 4x4 physical rounded dot per native SMS pixel:
        // [ edge  core  edge  gap ]
        // [ core  core  core  gap ]
        // [ edge  core  edge  gap ]
        // [ gap   gap   gap   gap ]
        const cr = r > 227 ? 255 : (r * 1.12) | 0;
        const cg = g > 227 ? 255 : (g * 1.12) | 0;
        const cb = b > 227 ? 255 : (b * 1.12) | 0;
        // Faint unlit cell floor (6,8,12) so dark areas still show real matrix texture
        const core = 0xFF000000 | ((cb || 12) << 16) | ((cg || 9) << 8) | (cr || 8);

        const er = (r * 0.72) | 0;
        const eg = (g * 0.72) | 0;
        const eb = (b * 0.72) | 0;
        const edge = 0xFF000000 | ((eb || 7) << 16) | ((eg || 5) << 8) | (er || 5);

        const gr = (r * 0.12) | 0;
        const gg = (g * 0.12) | 0;
        const gb = (b * 0.12) | 0;
        const gap = 0xFF000000 | (gb << 16) | (gg << 8) | gr;

        const dx = x * 4;
        dst[r0 + dx]     = edge; dst[r0 + dx + 1] = core; dst[r0 + dx + 2] = edge; dst[r0 + dx + 3] = gap;
        dst[r1 + dx]     = core; dst[r1 + dx + 1] = core; dst[r1 + dx + 2] = core; dst[r1 + dx + 3] = gap;
        dst[r2 + dx]     = edge; dst[r2 + dx + 1] = core; dst[r2 + dx + 2] = edge; dst[r2 + dx + 3] = gap;
        dst[r3 + dx]     = gap;  dst[r3 + dx + 1] = gap;  dst[r3 + dx + 2] = gap;  dst[r3 + dx + 3] = gap;
      }
    }

    ctx.putImageData(dotImageData, 0, 0);
  }

  function renderVideo() {
    if (displayMode === 'dot' || displayMode === 'crt') {
      if (canvas.width !== 1024 || canvas.height !== 768) {
        canvas.width = 1024;
        canvas.height = 768;
      }
      if (displayMode === 'dot') renderDotMatrix();
      else renderCrtScanlines();
    } else {
      if (canvas.width !== 256 || canvas.height !== 192) {
        canvas.width = 256;
        canvas.height = 192;
      }
      imageData.data.set(sms.vdp.framebuffer);
      ctx.putImageData(imageData, 0, 0);
    }
  }

  const CHANNEL_LABELS = ['P1', 'P2', 'P3', 'NS', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'BD', 'SD', 'CY'];

  function renderMeter() {
    resizeMeterCanvas();
    const w = meterW;
    const h = meterH;
    const c = meterCtx;

    c.save();
    c.scale(meterDpr, meterDpr);

    // Pure black backdrop
    c.fillStyle = '#000000';
    c.fillRect(0, 0, w, h);

    // --- LEFT: Trigger-Stabilized Phosphor Oscilloscope ---
    const scopeW = Math.floor(w * 0.42);
    const scopePadY = 6;
    const scopeTop = scopePadY;
    const scopeBot = h - scopePadY;
    const scopeMid = (scopeTop + scopeBot) * 0.5;
    const scopeAmp = (scopeBot - scopeTop) * 0.46;

    // Subtle CRT graticule grid
    c.strokeStyle = 'rgba(34, 211, 238, 0.08)';
    c.lineWidth = 1;
    c.beginPath();
    const vDivs = 6;
    for (let i = 1; i < vDivs; i++) {
      const gx = Math.round((scopeW / vDivs) * i) + 0.5;
      c.moveTo(gx, scopeTop);
      c.lineTo(gx, scopeBot);
    }
    const midY = Math.round(scopeMid) + 0.5;
    c.moveTo(2, midY);
    c.lineTo(scopeW - 4, midY);
    c.stroke();

    // Find rising zero-crossing trigger for rock-steady waveform
    const mask = SCOPE_SIZE - 1;
    const viewSamples = 192;
    let trigIdx = (scopePos - viewSamples) & mask;
    for (let back = viewSamples + 96; back > viewSamples; back--) {
      const prev = scopeBuf[(scopePos - back - 1) & mask];
      const curr = scopeBuf[(scopePos - back) & mask];
      if (prev <= 0 && curr > 0) {
        trigIdx = (scopePos - back) & mask;
        break;
      }
    }

    // Build waveform path
    const traceX0 = 2;
    const traceW = scopeW - 8;
    const buildTrace = () => {
      c.beginPath();
      for (let i = 0; i < viewSamples; i++) {
        const s = scopeBuf[(trigIdx + i) & mask];
        const x = traceX0 + (i / (viewSamples - 1)) * traceW;
        const y = scopeMid - Math.max(-1, Math.min(1, s * 1.15)) * scopeAmp;
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      }
    };

    // Pass 1: Soft phosphor bloom
    c.save();
    c.strokeStyle = 'rgba(34, 211, 238, 0.35)';
    c.lineWidth = 4;
    c.lineJoin = 'round';
    c.lineCap = 'round';
    buildTrace();
    c.stroke();

    // Pass 2: Crisp glowing cyan core
    c.strokeStyle = '#38e8ff';
    c.lineWidth = 1.6;
    buildTrace();
    c.stroke();

    // Pass 3: Hot white center highlight
    c.strokeStyle = 'rgba(230, 252, 255, 0.75)';
    c.lineWidth = 0.7;
    buildTrace();
    c.stroke();
    c.restore();

    // --- RIGHT: 13-Channel Hi-Fi Peak-Hold LED Bargraph Meter ---
    if (sms) {
      const psgLvls = sms.psg.getChannelLevels();
      const ymLvls = sms.ym.getChannelLevels();
      for (let i = 0; i < 4; i++) {
        const target = Math.min(1, psgLvls[i]);
        ledLevels[i] = target > ledLevels[i] ? target : ledLevels[i] * 0.82;
      }
      for (let i = 0; i < 9; i++) {
        const target = Math.min(1, ymLvls[i]);
        ledLevels[4 + i] = target > ledLevels[4 + i] ? target : ledLevels[4 + i] * 0.82;
      }
      // Update falling peak-hold caps
      for (let i = 0; i < 13; i++) {
        if (ledLevels[i] >= peakLevels[i]) {
          peakLevels[i] = ledLevels[i];
          peakHold[i] = 16; // hold ~260ms
        } else if (peakHold[i] > 0) {
          peakHold[i]--;
        } else {
          peakLevels[i] *= 0.91;
          if (peakLevels[i] < 0.02) peakLevels[i] = 0;
        }
      }
    }

    const barAreaX = scopeW + 10;
    const barAreaW = w - barAreaX - 2;
    const groupGap = 5; // visual gap between PSG, FM, and Rhythm groups
    const totalGaps = groupGap * 2;
    const slotW = (barAreaW - totalGaps) / 13;
    const barW = Math.max(6, Math.floor(slotW - 4));
    const labelH = 14;
    const topPad = 4;
    const meterAreaH = h - labelH - topPad;
    const segs = 10;
    const segGap = 1.5;
    const segH = (meterAreaH - (segs - 1) * segGap) / segs;

    c.font = '600 9px ui-monospace, SFMono-Regular, Menlo, monospace';
    c.textAlign = 'center';
    c.textBaseline = 'alphabetic';

    for (let i = 0; i < 13; i++) {
      let extraX = 0;
      if (i >= 4) extraX += groupGap;
      if (i >= 10) extraX += groupGap;

      const bx = Math.round(barAreaX + i * slotW + extraX + (slotW - barW) * 0.5);
      const lvl = ledLevels[i];
      const lit = Math.round(lvl * segs);
      const peakSeg = peakLevels[i] > 0.04 ? Math.min(segs - 1, Math.floor(peakLevels[i] * segs)) : -1;

      for (let s = 0; s < segs; s++) {
        const sy = topPad + meterAreaH - (s + 1) * segH - s * segGap;
        const isPeak = (s === peakSeg && peakSeg >= lit);

        if (isPeak) {
          c.fillStyle = i < 4 ? '#ffd166' : (i < 10 ? '#a5f3fc' : '#f5d0fe');
        } else if (s < lit) {
          if (i < 4) {
            // PSG: warm amber -> crimson top
            c.fillStyle = s >= 8 ? '#ff2a55' : (s >= 5 ? '#fb923c' : '#f59e0b');
          } else if (i < 10) {
            // FM Melody: emerald -> bright cyan top
            c.fillStyle = s >= 8 ? '#38e8ff' : (s >= 5 ? '#10b981' : '#22c55e');
          } else {
            // FM Rhythm: violet -> hot pink top
            c.fillStyle = s >= 8 ? '#ff2a6d' : (s >= 5 ? '#c084fc' : '#9333ea');
          }
        } else {
          c.fillStyle = 'rgba(255, 255, 255, 0.055)';
        }
        c.fillRect(bx, sy, barW, segH);
      }

      // Crisp channel label
      const isActive = lit > 0;
      if (i < 4) c.fillStyle = isActive ? '#fbbf24' : '#63523d';
      else if (i < 10) c.fillStyle = isActive ? '#34d399' : '#3c5e53';
      else c.fillStyle = isActive ? '#e879f9' : '#5e4670';
      c.fillText(CHANNEL_LABELS[i], bx + barW * 0.5, h - 2);
    }

    c.restore();
  }

  function mainLoop(now) {
    if (!running) return;
    requestAnimationFrame(mainLoop);

    if (!lastTime) lastTime = now;
    let dt = now - lastTime;
    lastTime = now;
    if (dt > 60) dt = 60;

    timeAccum += dt;
    let steps = 0;

    while (timeAccum >= FRAME_MS && steps < 3) {
      timeAccum -= FRAME_MS;
      if (audioReady && getQueuedSamples() > 5500) {
        break;
      }
      frameSampleCount = 0;
      cpuFrameCaptures = 0;
      sms.stepFrame(onSample);
      flushFrameSamples();
      captureTrackerFrame();
      steps++;
    }

    if (audioReady && steps === 0 && getQueuedSamples() < 1200) {
      frameSampleCount = 0;
      cpuFrameCaptures = 0;
      sms.stepFrame(onSample);
      flushFrameSamples();
      captureTrackerFrame();
    }

    stepCpuTraceDisplay();
    renderVideo();
    renderMeter();
    renderTracker();
    renderCpuTrace();

    pcTimer += dt;
    if (pcTimer >= 200) {
      pcReadout.textContent = '0x' + sms.cpu.pc.toString(16).toUpperCase().padStart(4, '0');
      pcTimer = 0;
    }
  }

  function waitForWindowLoad() {
    if (document.readyState === 'complete') return Promise.resolve();
    return new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
  }

  async function autoStart() {
    try {
      const [res] = await Promise.all([
        fetch(ROM_URL),
        waitForWindowLoad()
      ]);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const romBytes = new Uint8Array(await res.arrayBuffer());

      sms = new window.SMS.Machine(romBytes, 48000);
      sms.setAudioMode('both'); // Always FM + PSG

      // Render first frame before revealing UI
      sms.stepFrame(onSample);
      renderVideo();
      renderMeter();

      // Reveal stage and hide loading overlay
      mainStage.classList.remove('is-loading');
      loadingOverlay.classList.add('hidden');
      triggerCrtFlash();

      running = true;
      lastTime = 0;
      timeAccum = 0;
      requestAnimationFrame(mainLoop);
    } catch (err) {
      mainStage.classList.remove('is-loading');
      loadingOverlay.classList.add('hidden');
      soundPrompt.textContent = 'ROM NOT FOUND';
      console.error('Failed to auto-load ROM:', err);
    }
  }

  function setDisplayMode(mode) {
    displayMode = (displayMode === mode) ? 'raw' : mode;
    crtScreen.classList.toggle('crt-on', displayMode === 'crt');
    crtScreen.classList.toggle('dot-on', displayMode === 'dot');
    crtBtn.classList.toggle('active', displayMode === 'crt');
    dotBtn.classList.toggle('active', displayMode === 'dot');
    if (sms) renderVideo();
  }

  function setHudOverlay(which) {
    trackerEnabled = (which === 'tracker' && !trackerEnabled);
    cpuTraceEnabled = (which === 'cpu' && !cpuTraceEnabled);

    trackerWrap.classList.toggle('hidden', !trackerEnabled);
    trackerBtn.classList.toggle('active', trackerEnabled);

    cpuWrap.classList.toggle('hidden', !cpuTraceEnabled);
    cpuBtn.classList.toggle('active', cpuTraceEnabled);

    if (sms) {
      sms.traceHook = cpuTraceEnabled ? onCpuTrace : null;
    }
    if (trackerEnabled) renderTracker();
    if (cpuTraceEnabled) renderCpuTrace();
  }

  function hardReset() {
    if (!sms) return;
    unlockAudioFromGesture();
    sms.reset();
    sms.setAudioMode('both');
    trackerHistory.length = 0;
    trackerRowNum = 0;
    cpuHistory.length = 0;
    cpuQueue.length = 0;
    cpuLastPc = -1;
    triggerCrtFlash();
  }

  // Event listeners
  soundPrompt.addEventListener('click', (e) => {
    e.stopPropagation();
    unlockAudioFromGesture();
  });
  crtScreen.addEventListener('click', unlockAudioFromGesture);
  resetBtn.addEventListener('click', hardReset);
  crtBtn.addEventListener('click', () => setDisplayMode('crt'));
  dotBtn.addEventListener('click', () => setDisplayMode('dot'));
  trackerBtn.addEventListener('click', () => setHudOverlay('tracker'));
  cpuBtn.addEventListener('click', () => setHudOverlay('cpu'));

  document.addEventListener('visibilitychange', () => {
    if (!audioCtx || !running) return;
    if (document.hidden) {
      audioCtx.suspend();
    } else if (audioReady) {
      audioCtx.resume();
      lastTime = 0;
    }
  });

  window.addEventListener('keydown', (e) => {
    const k = e.key.toLowerCase();
    if (k === 'r') hardReset();
    else if (k === 'c') setDisplayMode('crt');
    else if (k === 'd') setDisplayMode('dot');
    else if (k === 't') setHudOverlay('tracker');
    else if (k === 'z') setHudOverlay('cpu');
    else if (k === ' ') {
      e.preventDefault();
      unlockAudioFromGesture();
    }
  });

  autoStart();
})();
