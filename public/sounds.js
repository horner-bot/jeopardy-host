// Shared oscillator sounds + AudioContext unlock + mute toggle for the phone, TV and moderator pages.
(function () {
  let actx = null, unlocked = false;
  let muted = localStorage.getItem("jeopardy_muted") === "1";
  const listeners = [];
  const log = [];

  function unlock() {
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch (e) {}
    try {
      if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) actx = new AC(); }
      if (actx && actx.state !== "running") actx.resume().then(mark, () => {});
      mark();
    } catch (e) {}
  }
  function mark() {
    if (actx && actx.state === "running" && !unlocked) { unlocked = true; listeners.forEach(f => { try { f(); } catch (e) {} }); }
  }
  ["pointerdown", "touchend", "keydown", "click"].forEach(ev => document.addEventListener(ev, unlock, true));

  function tone(freq, at, dur, type, vol, to) {
    const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime + at;
    o.type = type || "sine"; o.frequency.setValueAtTime(freq, t);
    if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol || 0.25, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(actx.destination); o.start(t); o.stop(t + dur + 0.02);
  }

  const SOUNDS = {
    // phone
    open() { tone(1568, 0, .18, "triangle", .3); tone(2093, .08, .35, "sine", .25); },
    up() { tone(660, 0, .14, "square", .18); tone(880, .13, .14, "square", .18); tone(1320, .26, .3, "square", .2); },
    wrong() { tone(160, 0, .45, "sawtooth", .3, 90); tone(110, .1, .4, "square", .15); },
    correct() { [523, 659, 784, 1047].forEach((f, i) => tone(f, i * .09, .28, "triangle", .25)); },
    // TV
    tv_open() { [784, 988, 1175, 1568].forEach((f, i) => tone(f, i * .07, .3, "triangle", .25)); },
    tv_buzz() { tone(440, 0, .55, "sawtooth", .28); tone(444, 0, .55, "square", .12); },
    tv_tick() { tone(1800, 0, .06, "sine", .12); },
    tv_correct() { [523, 659, 784, 1047, 1319].forEach((f, i) => tone(f, i * .1, .35, "triangle", .28)); tone(1568, .5, .6, "sine", .22); },
    tv_wrong() { tone(150, 0, .7, "sawtooth", .32, 80); tone(75, 0, .7, "square", .18); },
    tv_round() { [392, 523, 659, 784, 1047, 1319, 1568].forEach((f, i) => tone(f, i * .08, .3, "triangle", .25)); [523, 659, 784].forEach(f => tone(f, .6, .9, "sine", .15)); },
    // moderator
    mod_first() { tone(1000, 0, .12, "square", .22); tone(1500, .12, .18, "square", .22); },
    mod_later() { tone(1200, 0, .06, "sine", .12); },
    mod_correct() { tone(880, 0, .1, "triangle", .22); tone(1319, .09, .18, "triangle", .22); },
    mod_wrong() { tone(300, 0, .22, "sawtooth", .22, 200); },
  };

  function play(kind) {
    log.push({ kind, t: Date.now(), played: !muted && !!actx && actx.state === "running" });
    if (muted || !actx) return;
    unlock();
    try { SOUNDS[kind](); } catch (e) {}
  }

  // Detect game events by comparing the previous and the new state. Returns event names.
  function detect(prev, st) {
    const ev = [];
    if (!prev || !st) return ev;
    const clue = st.current_clue && st.current_clue.id, pclue = prev.current_clue && prev.current_clue.id;
    if (st.round !== prev.round) ev.push("round");
    if (clue && st.buzzer.open && (clue !== pclue || !prev.buzzer.open)) ev.push("open");
    const sameClue = clue && clue === pclue;
    const n = (st.buzz_queue || []).length, pn = sameClue ? (prev.buzz_queue || []).length : 0;
    if (clue && n > pn) { if (pn === 0) ev.push("first_buzz"); for (let i = Math.max(pn, 1); i < n; i++) ev.push("later_buzz"); }
    const wrongs = s => (s.buzz_queue || []).filter(b => b.status === "wrong").length;
    if (sameClue && wrongs(st) > wrongs(prev)) ev.push("wrong");
    const oc = st.last_outcome, po = prev.last_outcome;
    if (oc && oc.result === "correct" && !(po && po.clue_id === oc.clue_id && po.ts === oc.ts)) ev.push("correct");
    if (sameClue && (st.buzz_queue || []).some(b => b.status === "correct") && !(prev.buzz_queue || []).some(b => b.status === "correct")) {
      if (!ev.includes("correct")) ev.push("correct");
    }
    return ev;
  }

  window.JSounds = {
    unlock, play, detect, log,
    state: () => (actx ? actx.state : "none"),
    isUnlocked: () => unlocked,
    onUnlock(f) { listeners.push(f); if (unlocked) f(); },
    isMuted: () => muted,
    setMuted(m) { muted = !!m; localStorage.setItem("jeopardy_muted", muted ? "1" : "0"); },
    // Wires a mute button element.
    muteButton(btn) {
      const draw = () => { btn.textContent = muted ? "🔕" : "🔔"; btn.setAttribute("aria-pressed", String(muted)); };
      btn.addEventListener("click", () => { this.setMuted(!muted); draw(); if (!muted) play("tv_tick"); });
      draw();
    },
  };
  window.__sounds = window.JSounds;
})();
