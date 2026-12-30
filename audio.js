// audio.js — small sound effects made with the browser's built-in Web Audio.
// No audio files and no network calls. Mute is saved in local storage.
(function () {
  'use strict';

  let ctx = null;
  let muted = false;
  try {
    muted = localStorage.getItem('lizardrun_muted') === '1';
  } catch (e) {
    muted = false;
  }

  function getCtx() {
    if (muted) return null;
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
      } catch (e) {
        return null;
      }
    }
    if (ctx.state === 'suspended') {
      try { ctx.resume(); } catch (e) {}
    }
    return ctx;
  }

  function tone(opts) {
    const c = getCtx();
    if (!c) return;
    try {
      const t = c.currentTime;
      const osc = c.createOscillator();
      const gain = c.createGain();
      const vol = opts.gain == null ? 0.06 : opts.gain;
      osc.type = opts.type || 'square';
      osc.frequency.setValueAtTime(opts.from, t);
      if (opts.to && opts.to !== opts.from) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.to), t + opts.dur);
      }
      gain.gain.setValueAtTime(vol, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + opts.dur);
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(t);
      osc.stop(t + opts.dur + 0.02);
    } catch (e) {}
  }

  const SOUNDS = {
    lane:   () => tone({ from: 420, to: 520, dur: 0.06, type: 'triangle', gain: 0.05 }),
    burst:  () => tone({ from: 300, to: 760, dur: 0.16, type: 'sawtooth', gain: 0.05 }),
    burrow: () => tone({ from: 240, to: 90,  dur: 0.16, type: 'sine',     gain: 0.07 }),
    jump:   () => tone({ from: 380, to: 700, dur: 0.12, type: 'sine',     gain: 0.06 }),
    hit:    () => tone({ from: 200, to: 60,  dur: 0.20, type: 'square',   gain: 0.07 }),
    bonus:  () => tone({ from: 660, to: 880, dur: 0.09, type: 'triangle', gain: 0.05 }),
    milestone: () => {
      tone({ from: 520, to: 660, dur: 0.09, type: 'triangle', gain: 0.055 });
      setTimeout(() => tone({ from: 660, to: 880, dur: 0.14, type: 'triangle', gain: 0.055 }), 90);
    },
    shield: () => {
      tone({ from: 300, to: 640, dur: 0.12, type: 'sine', gain: 0.06 });
      setTimeout(() => tone({ from: 520, to: 980, dur: 0.18, type: 'sine', gain: 0.05 }), 100);
    },
    best:   () => {
      tone({ from: 520, to: 780, dur: 0.12, type: 'triangle', gain: 0.06 });
      setTimeout(() => tone({ from: 780, to: 1040, dur: 0.18, type: 'triangle', gain: 0.06 }), 120);
    },
    frenzy: () => {
      tone({ from: 180, to: 520, dur: 0.22, type: 'sawtooth', gain: 0.06 });
      setTimeout(() => tone({ from: 260, to: 760, dur: 0.30, type: 'square', gain: 0.05 }), 200);
      setTimeout(() => tone({ from: 380, to: 980, dur: 0.40, type: 'sawtooth', gain: 0.05 }), 460);
    },
    death:  () => tone({ from: 320, to: 80,  dur: 0.35, type: 'sawtooth', gain: 0.07 }),
    click:  () => tone({ from: 600, to: 640, dur: 0.04, type: 'triangle', gain: 0.04 })
  };

  function updateButton() {
    const btn = document.getElementById('mute-btn');
    if (!btn) return;
    btn.textContent = muted ? '🔇' : '🔊';
    btn.setAttribute('aria-label', muted ? 'Unmute sound' : 'Mute sound');
    btn.setAttribute('aria-pressed', muted ? 'true' : 'false');
  }

  window.LRAudio = {
    play(name) {
      if (muted) return;
      const fn = SOUNDS[name];
      if (fn) fn();
    },
    isMuted() { return muted; },
    setMuted(value) {
      muted = !!value;
      try { localStorage.setItem('lizardrun_muted', muted ? '1' : '0'); } catch (e) {}
      updateButton();
    },
    toggle() { this.setMuted(!muted); }
  };

  document.addEventListener('DOMContentLoaded', () => {
    updateButton();
    const btn = document.getElementById('mute-btn');
    if (btn) {
      btn.addEventListener('click', (ev) => {
        ev.preventDefault();
        window.LRAudio.toggle();
      });
    }
  });
})();
