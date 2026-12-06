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

  const meterCanvas = document.getElementById('meterCanvas');
  const meterCtx = meterCanvas.getContext('2d');

  const crtScreen = document.getElementById('crtScreen');
  const crtFlash = document.getElementById('crtFlash');
  const soundPrompt = document.getElementById('soundPrompt');

  const resetBtn = document.getElementById('resetBtn');
  const crtBtn = document.getElementById('crtBtn');
  const dotBtn = document.getElementById('dotBtn');
  const pcReadout = document.getElementById('pcReadout');

  // State
  let sms = null;
  let running = false;
  let displayMode = 'crt'; // 'crt' | 'dot' | 'raw'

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

  const scopeBuf = new Float32Array(256);
  let scopePos = 0;
  const ledLevels = new Float32Array(13);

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
    scopePos = (scopePos + 1) & 255;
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

  function renderVideo() {
    imageData.data.set(sms.vdp.framebuffer);
    ctx.putImageData(imageData, 0, 0);
  }

  const CHANNEL_LABELS = ['P1', 'P2', 'P3', 'NS', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'BD', 'SD', 'CY'];

  function renderMeter() {
    const w = meterCanvas.width;
    const h = meterCanvas.height;
    meterCtx.fillStyle = '#000000';
    meterCtx.fillRect(0, 0, w, h);

    meterCtx.strokeStyle = 'rgba(255,255,255,0.06)';
    meterCtx.lineWidth = 1;
    meterCtx.beginPath();
    meterCtx.moveTo(0, h * 0.5);
    meterCtx.lineTo(w, h * 0.5);
    meterCtx.stroke();

    const scopeW = Math.floor(w * 0.42);
    meterCtx.strokeStyle = '#22d3ee';
    meterCtx.lineWidth = 1.6;
    meterCtx.beginPath();
    for (let i = 0; i < 128; i++) {
      const idx = (scopePos + i * 2) & 255;
      const x = (i / 127) * (scopeW - 6) + 3;
      const y = h * 0.5 - scopeBuf[idx] * (h * 0.44);
      if (i === 0) meterCtx.moveTo(x, y);
      else meterCtx.lineTo(x, y);
    }
    meterCtx.stroke();

    if (sms) {
      const psgLvls = sms.psg.getChannelLevels();
      const ymLvls = sms.ym.getChannelLevels();
      for (let i = 0; i < 4; i++) {
        ledLevels[i] = psgLvls[i] > ledLevels[i] ? psgLvls[i] : ledLevels[i] * 0.84;
      }
      for (let i = 0; i < 9; i++) {
        ledLevels[4 + i] = ymLvls[i] > ledLevels[4 + i] ? ymLvls[i] : ledLevels[4 + i] * 0.84;
      }
    }

    const barAreaX = scopeW + 10;
    const barAreaW = w - barAreaX - 4;
    const slotW = barAreaW / 13;
    const barW = Math.max(8, slotW - 5);
    const maxBarH = h - 16;

    meterCtx.font = '600 8px ui-monospace, SFMono-Regular, Menlo, monospace';
    meterCtx.textAlign = 'center';

    for (let i = 0; i < 13; i++) {
      const bx = barAreaX + i * slotW + (slotW - barW) * 0.5;
      const lvl = Math.min(1, ledLevels[i]);
      const segs = 7;
      const lit = Math.round(lvl * segs);
      const segH = (maxBarH - (segs - 1) * 1.5) / segs;

      for (let s = 0; s < segs; s++) {
        const sy = maxBarH - (s + 1) * segH - s * 1.5 + 2;
        if (s < lit) {
          if (i < 4) {
            meterCtx.fillStyle = s >= 5 ? '#ff3b5c' : '#f59e0b';
          } else if (i < 10) {
            meterCtx.fillStyle = s >= 5 ? '#22d3ee' : '#22c55e';
          } else {
            meterCtx.fillStyle = s >= 5 ? '#f43f5e' : '#a855f7';
          }
        } else {
          meterCtx.fillStyle = 'rgba(255,255,255,0.06)';
        }
        meterCtx.fillRect(bx, sy, barW, segH);
      }

      meterCtx.fillStyle = i < 4 ? '#9e7c56' : (i < 10 ? '#5f9c88' : '#8f72ab');
      meterCtx.fillText(CHANNEL_LABELS[i], bx + barW * 0.5, h - 2);
    }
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
      sms.stepFrame(onSample);
      flushFrameSamples();
      steps++;
    }

    if (audioReady && steps === 0 && getQueuedSamples() < 1200) {
      frameSampleCount = 0;
      sms.stepFrame(onSample);
      flushFrameSamples();
    }

    renderVideo();
    renderMeter();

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
  }

  function hardReset() {
    if (!sms) return;
    unlockAudioFromGesture();
    sms.reset();
    sms.setAudioMode('both');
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
    else if (k === ' ') {
      e.preventDefault();
      unlockAudioFromGesture();
    }
  });

  autoStart();
})();
