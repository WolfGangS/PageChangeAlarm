// SPDX-License-Identifier: GPL-3.0-or-later
// Looping alarm sound generated with WebAudio (no audio files needed).
// Used by the offscreen document (Chrome) and directly by the background page (Firefox).
(() => {
  let ctx = null;
  let timer = null;

  function pattern() {
    if (!ctx) return;
    const t0 = ctx.currentTime + 0.02;
    const notes = [880, 660, 880, 660];
    notes.forEach((freq, i) => {
      const at = t0 + i * 0.18;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "square";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.2, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(at);
      osc.stop(at + 0.17);
    });
  }

  function start() {
    if (timer) return;
    ctx = new AudioContext();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    pattern();
    timer = setInterval(pattern, 1500);
  }

  function stop() {
    clearInterval(timer);
    timer = null;
    if (ctx) {
      ctx.close().catch(() => {});
      ctx = null;
    }
  }

  self.PCASound = {
    start,
    stop,
    get playing() {
      return !!timer;
    },
  };
})();
