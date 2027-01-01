/* The faders at the top of the page, with a loop made here in the browser. */
const PARTS = [
  ["Drums", "#ffba18", "#120d00", 78],
  ["Bass", "#9bd52f", "#0c1400", 66],
  ["Guitar", "#2fb574", "#00140a", 58],
  ["Lead", "#12b0d6", "#001318", 70],
  ["Piano", "#3e63dd", "#fff", 52],
  ["Other", "#8e4ec6", "#fff", 44],
];
const RATE = 44100;
const BEAT = Math.round((RATE * 60) / 104);
const LENGTH = BEAT * 16; // four bars

const sideways = matchMedia("(max-width: 720px), (pointer: coarse) and (max-height: 500px)"); // as in site.css
let ctx, gains, meters, sources, frame;

const faders = PARTS.map(([name, colour, text, start], i) => {
  const node = document.createElement("div");
  node.className = "fader";
  node.tabIndex = 0;
  node.setAttribute("role", "slider");
  node.setAttribute("aria-label", `${name} volume`);
  node.setAttribute("aria-valuemin", 0);
  node.setAttribute("aria-valuemax", 100);
  node.style.setProperty("--c", colour);
  node.style.setProperty("--t", text);
  const label = document.createElement("b");
  label.textContent = name;
  node.append(document.createElement("i"), label);
  const fader = { node, value: start };
  fader.set = (value) => {
    fader.value = Math.max(0, Math.min(100, value));
    node.style.setProperty("--v", fader.value);
    node.setAttribute("aria-valuenow", Math.round(fader.value));
    node.classList.toggle("low", fader.value < (sideways.matches ? 28 : 12));
    gains?.[i].gain.setTargetAtTime((fader.value / 70) ** 2, ctx.currentTime, 0.015);
  };
  node.onpointerdown = (event) => {
    node.setPointerCapture(event.pointerId);
    const across = sideways.matches;
    const from = across ? event.clientX : -event.clientY;
    const size = across ? node.clientWidth : node.clientHeight;
    const began = fader.value;
    node.onpointermove = (move) => fader.set(began + (((across ? move.clientX : -move.clientY) - from) / size) * 100);
  };
  node.onpointerup = node.onpointercancel = () => (node.onpointermove = null);
  node.onkeydown = (event) => {
    const step = { ArrowUp: 5, ArrowRight: 5, ArrowDown: -5, ArrowLeft: -5, Home: -100, End: 100 }[event.key];
    if (!step) return;
    event.preventDefault();
    fader.set(fader.value + step);
  };
  fader.set(start);
  document.getElementById("faders").append(node);
  return fader;
});

sideways.onchange = () => faders.forEach((fader) => fader.set(fader.value));

/* ---- The loop: Am, F, C, G ---- */
const pitch = (note) => 440 * 2 ** ((note - 69) / 12);
const CHORDS = [[57, 60, 64], [53, 57, 60], [55, 60, 64], [55, 59, 62]];
const ROOTS = [33, 29, 36, 31];

function render(part) {
  const out = new Float32Array(LENGTH);
  // Notes that ring past the end wrap round, so the loop has no seam.
  const add = (at, seconds, sound) => {
    const n = Math.round(seconds * RATE);
    for (let i = 0; i < n; i++) out[(at + i) % LENGTH] += sound(i / RATE) * Math.min(1, (n - i) / 400);
  };
  const pluck = (at, note, seconds, level) => { // a plucked string
    const size = Math.round(RATE / pitch(note));
    const string = Float32Array.from({ length: size }, () => Math.random() * 2 - 1);
    let p = 0;
    add(at, seconds, () => {
      const now = string[p];
      string[p] = 0.4982 * (now + string[(p + 1) % size]);
      p = (p + 1) % size;
      return now * level;
    });
  };
  const wave = Math.PI * 2;
  for (let bar = 0; bar < 4; bar++) {
    const start = bar * 4 * BEAT;
    const at = (beat) => start + Math.round(beat * BEAT);
    if (part === "Drums") {
      for (const b of [0, 1.5, 2]) add(at(b), 0.3, (t) => Math.sin(wave * (48 * t + 6.5 * (1 - Math.exp(-t * 28)))) * Math.exp(-t * 11) * 0.8);
      for (const b of [1, 3]) add(at(b), 0.22, (t) => ((Math.random() * 2 - 1) * 0.34 + Math.sin(wave * 185 * t) * 0.3) * Math.exp(-t * 19));
      let last = 0;
      for (let b = 0; b < 4; b += 0.5) add(at(b), 0.07, (t) => { const n = Math.random() * 2 - 1, high = n - last; last = n; return high * Math.exp(-t * 65) * (b % 1 ? 0.16 : 0.1); });
    } else if (part === "Bass") {
      for (const [b, up, long] of [[0, 0, 1.3], [1.5, 0, 0.5], [2, 12, 0.5], [2.5, 0, 1], [3.5, 7, 0.5]]) {
        const f = pitch(ROOTS[bar] + up);
        add(at(b), (long * BEAT) / RATE, (t) => Math.tanh(1.7 * (Math.sin(wave * f * t) + 0.35 * Math.sin(wave * f * 2 * t) * Math.exp(-t * 6))) * 0.24 * Math.min(1, t * 200));
      }
    } else if (part === "Guitar") {
      for (const [b, level] of [[0, 0.2], [0.75, 0.11], [1.5, 0.17], [2.5, 0.19], [3.25, 0.12]]) CHORDS[bar].forEach((note, k) => pluck(at(b) + k * 420, note, 0.9, level));
    } else if (part === "Lead") {
      const line = [[[0, 76, 1], [1, 72, 0.5], [1.5, 74, 0.5], [2, 76, 1.6]], [[0, 77, 1], [1, 76, 0.5], [1.5, 72, 0.5], [2, 69, 1.6]], [[0.5, 67, 0.5], [1, 72, 0.5], [1.5, 76, 0.5], [2, 79, 1.6]], [[0, 74, 1], [1, 71, 0.5], [1.5, 74, 0.5], [2, 71, 1.6]]][bar];
      for (const [b, note, long] of line) {
        const f = pitch(note);
        add(at(b), (long * BEAT) / RATE, (t) => { const a = wave * (f * t + 0.05 * Math.sin(wave * 5.5 * t) * Math.min(1, t * 3)); return (Math.sin(a) + 0.4 * Math.sin(2 * a) + 0.18 * Math.sin(3 * a)) * 0.15 * Math.min(1, t * 60) * Math.exp(-t * 1.1); });
      }
    } else if (part === "Piano") {
      for (const b of [0, 2]) for (const note of CHORDS[bar]) {
        const f = pitch(note + 12);
        add(at(b), 1.3, (t) => (Math.sin(wave * f * t) + 0.5 * Math.sin(wave * f * 2.001 * t) * Math.exp(-t * 5) + 0.2 * Math.sin(wave * f * 3.003 * t) * Math.exp(-t * 9)) * Math.exp(-t * 2.6) * 0.1 * Math.min(1, t * 300));
      }
    } else {
      for (const note of CHORDS[bar]) for (const off of [-0.07, 0.07]) {
        const f = pitch(note + 12 + off), long = (4 * BEAT) / RATE;
        add(start, long, (t) => (Math.sin(wave * f * t) + 0.3 * Math.sin(wave * f * 2 * t)) * 0.065 * Math.min(1, t * 2.5, (long - t) * 2.5));
      }
    }
  }
  return out;
}

// Made one at a time while the page is idle, so pressing Play is instant.
const loops = [];
function prepare() {
  if (loops.length === PARTS.length) return;
  loops.push(render(PARTS[loops.length][0]));
  setTimeout(prepare, 60);
}
addEventListener("load", () => setTimeout(prepare, 400));

const button = document.getElementById("play");
let buffers;

function start() {
  ctx ??= new AudioContext();
  ctx.resume();
  if (!buffers) {
    buffers = PARTS.map(([name], i) => {
      const buffer = ctx.createBuffer(1, LENGTH, RATE);
      buffer.copyToChannel((loops[i] ??= render(name)), 0);
      return buffer;
    });
    const limiter = ctx.createDynamicsCompressor();
    limiter.connect(ctx.destination);
    gains = PARTS.map((_, i) => {
      const gain = ctx.createGain();
      gain.gain.value = (faders[i].value / 70) ** 2;
      gain.connect(limiter);
      return gain;
    });
    meters = gains.map((gain) => {
      const meter = ctx.createAnalyser();
      meter.fftSize = 1024;
      gain.connect(meter);
      return meter;
    });
  }
  const when = ctx.currentTime + 0.05;
  sources = buffers.map((buffer, i) => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(gains[i]);
    source.start(when);
    return source;
  });
  draw();
}

const samples = new Float32Array(1024);
const shown = PARTS.map(() => 0);
function draw() {
  meters.forEach((meter, i) => {
    meter.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const s of samples) sum += s * s;
    shown[i] = Math.max(Math.min(1, Math.sqrt(sum / 1024) * 4.5), shown[i] * 0.9);
    faders[i].node.style.setProperty("--m", shown[i].toFixed(3));
  });
  frame = requestAnimationFrame(draw);
}

button.onclick = () => {
  const on = button.getAttribute("aria-pressed") !== "true";
  button.setAttribute("aria-pressed", on);
  button.textContent = on ? "Stop" : "Play the loop";
  if (on) return start();
  sources.forEach((source) => source.stop());
  cancelAnimationFrame(frame);
  faders.forEach(({ node }) => node.style.setProperty("--m", 0));
};
