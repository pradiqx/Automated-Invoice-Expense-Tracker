/**
 * Optional muted-by-default Web Audio harmonic micro-chimes & subtle mobile haptics.
 */

const SOUND_KEY = "iet_sound";
let audioCtx = null;

function readInitialSoundState() {
  try {
    return localStorage.getItem(SOUND_KEY) === "true";
  } catch {
    return false;
  }
}

let soundEnabled = readInitialSoundState();

export function isSoundEnabled() {
  return soundEnabled;
}

export function setSoundEnabled(next) {
  soundEnabled = Boolean(next);
  try {
    localStorage.setItem(SOUND_KEY, String(soundEnabled));
  } catch {
    // Ignore storage write errors
  }
  return soundEnabled;
}

export function toggleSound() {
  const next = setSoundEnabled(!soundEnabled);
  if (next) {
    playChime("pop");
  }
  return next;
}

/**
 * Trigger a subtle vibration pulse on supported mobile devices.
 * @param {number} [ms=10]
 */
export function hapticPulse(ms = 10) {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      if (!reduced) {
        navigator.vibrate(ms);
      }
    }
  } catch {
    // Ignore unsupported vibration APIs
  }
}

/**
 * Play a soft, non-intrusive sine harmonic micro-chime when sound cues are enabled.
 * @param {"scan"|"save"|"pop"|"undo"|"warn"} [kind="pop"]
 */
export function playChime(kind = "pop") {
  if (!soundEnabled || typeof window === "undefined") {
    return;
  }
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) {
    return;
  }

  try {
    audioCtx = audioCtx || new AudioCtor();
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(() => {});
    }
    const now = audioCtx.currentTime;
    const sequences = {
      save: [523.25, 659.25, 783.99],
      scan: [440.0, 587.33],
      pop: [587.33],
      undo: [392.0, 329.63],
      warn: [349.23, 311.13],
    };
    const freqs = sequences[kind] || sequences.pop;

    freqs.forEach((freq, idx) => {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      const start = now + idx * 0.055;
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.042, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.24);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(start);
      osc.stop(start + 0.26);
    });
  } catch {
    // Audio playback should never interrupt user workflow
  }
}
