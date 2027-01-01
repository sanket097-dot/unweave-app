// The sound maths around the model: Fourier transforms, and the lead/rhythm guitar split.
// A port of the model's own pre and post steps and of Unweave's guitar.py.
export const FFT = 4096, HOP = 1024, BINS = 2048;
const COS = new Float64Array(FFT / 2), SIN = new Float64Array(FFT / 2), REV = new Uint16Array(FFT);
export const HANN = new Float64Array(FFT);
for (let i = 0; i < FFT / 2; i++) { COS[i] = Math.cos((2 * Math.PI * i) / FFT); SIN[i] = Math.sin((2 * Math.PI * i) / FFT); }
for (let i = 0; i < FFT; i++) {
  HANN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT);
  for (let b = 0; b < 12; b++) if (i & (1 << b)) REV[i] |= 1 << (11 - b);
}

/** In place. Forward when sign is 1, inverse without scaling when -1. */
export function fft(re, im, sign = 1) {
  for (let i = 0; i < FFT; i++) {
    const j = REV[i];
    if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let size = 2; size <= FFT; size <<= 1) {
    const half = size >> 1, step = FFT / size;
    for (let k = 0; k < half; k++) {
      const c = COS[k * step], s = -sign * SIN[k * step];
      for (let i = k; i < FFT; i += size) {
        const j = i + half, x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c;
        re[j] = re[i] - x; im[j] = im[i] - y; re[i] += x; im[i] += y;
      }
    }
  }
}
const re = new Float64Array(FFT), im = new Float64Array(FFT);

/** Model input: real and imaginary parts of both channels. [L re, L im, R re, R im] x bins x frames. */
export function toSpec(mix, N) {
  const T = N / HOP, out = new Float32Array(4 * BINS * T), scale = 1 / 64;
  for (let t = 0; t < T; t++) {
    for (let i = 0; i < FFT; i++) {
      let p = t * HOP - 1536 + i;
      p = p < 0 ? -p : p >= N ? 2 * N - 2 - p : p;
      re[i] = mix[p] * HANN[i]; im[i] = mix[N + p] * HANN[i];
    }
    fft(re, im);
    for (let f = 0; f < BINS; f++) { // two real signals from one transform
      const g = (FFT - f) % FFT, at = f * T + t;
      out[at] = ((re[f] + re[g]) / 2) * scale;
      out[BINS * T + at] = ((im[f] - im[g]) / 2) * scale;
      out[2 * BINS * T + at] = ((im[f] + im[g]) / 2) * scale;
      out[3 * BINS * T + at] = ((re[g] - re[f]) / 2) * scale;
    }
  }
  return out;
}

/** One stem of the model's output back to sound, added onto wave (2 x N). */
export function addSpec(spec, from, wave, at, N) {
  const T = N / HOP, size = BINS * T, scale = 64 / FFT / 1.5;
  for (let t = 0; t < T; t++) {
    re[BINS] = im[BINS] = 0;
    for (let f = 0; f < BINS; f++) {
      const k = from + f * T + t, lr = spec[k], li = f ? spec[k + size] : 0, rr = spec[k + 2 * size], ri = f ? spec[k + 3 * size] : 0;
      re[f] = lr - ri; im[f] = li + rr;
      if (f) { re[FFT - f] = lr + ri; im[FFT - f] = rr - li; }
    }
    fft(re, im, -1);
    for (let i = 0; i < FFT; i++) {
      const p = t * HOP - 1536 + i;
      if (p < 0 || p >= N) continue;
      wave[at + p] += re[i] * HANN[i] * scale;
      wave[at + N + p] += im[i] * HANN[i] * scale;
    }
  }
}

/* ---------- lead and rhythm guitar ---------- */
const reflect = (i, n) => { while (i < 0 || i >= n) i = i < 0 ? -i - 1 : 2 * n - 1 - i; return i; };
function smooth(x, sigma) {
  const r = Math.trunc(4 * sigma + 0.5), w = [];
  for (let k = -r; k <= r; k++) w.push(Math.exp(-0.5 * (k / sigma) ** 2));
  const sum = w.reduce((a, b) => a + b);
  return Float64Array.from(x, (_, i) => w.reduce((a, v, k) => a + v * x[reflect(i + k - r, x.length)], 0) / sum);
}

/** left, right: Float32Array. Returns the lead, same shape. What's left is rhythm. */
export function leadGuitar(left, right, rate = 44100) {
  const n = left.length, lead = [new Float32Array(n), new Float32Array(n)];
  let loud = 0;
  for (let i = 0; i < n; i++) loud = Math.max(loud, Math.abs(left[i]), Math.abs(right[i]));
  if (n < FFT * 2 || loud < 1e-4) return lead;
  const B = BINS + 1, T = Math.ceil(n / HOP) + 1, hz = rate / FFT;
  const spec = [0, 1, 2, 3].map(() => new Float32Array(B * T)); // frame by frame
  const mag = new Float32Array(B * T);
  for (let t = 0; t < T; t++) {
    for (let i = 0; i < FFT; i++) {
      const p = t * HOP - BINS + i, inside = p >= 0 && p < n;
      re[i] = inside ? left[p] * HANN[i] / 2048 : 0; im[i] = inside ? right[p] * HANN[i] / 2048 : 0;
    }
    fft(re, im);
    for (let f = 0; f < B; f++) {
      const g = (FFT - f) % FFT, k = t * B + f;
      const a = (re[f] + re[g]) / 2, b = (im[f] - im[g]) / 2, c = (im[f] + im[g]) / 2, d = (re[g] - re[f]) / 2;
      spec[0][k] = a; spec[1][k] = b; spec[2][k] = c; spec[3][k] = d;
      mag[k] = Math.hypot(a + c, b + d) / 2 + 1e-9;
    }
  }
  // Which single pitch stands out most, frame by frame.
  const P = 148, f0 = Float64Array.from({ length: P }, (_, i) => 440 * 2 ** ((52 + i / 4 - 69) / 12));
  const sal = new Float64Array(P * T), comp = new Float64Array(B), best = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    let sum = 0;
    for (let f = 0; f < B; f++) sum += comp[f] = Math.sqrt(mag[t * B + f]);
    for (let f = 0; f < B; f++) comp[f] /= sum;
    for (let p = 0; p < P; p++) {
      let s = 0;
      for (let h = 1; h <= 12; h++) {
        const pos = (f0[p] * h) / hz;
        if (pos >= B - 2) break;
        const c = Math.round(pos);
        s += 0.84 ** (h - 1) * (Math.max(comp[c - 1], comp[c], comp[c + 1]) - 0.6 * comp[Math.round((f0[p] * (h - 0.5)) / hz)]);
      }
      sal[t * P + p] = s;
      best[t] = p ? Math.max(best[t], s) : s;
    }
  }
  const sorted = best.slice().sort(), q = 0.95 * (T - 1), lo = Math.floor(q);
  const norm = Math.max(sorted[lo] + (q - lo) * (sorted[Math.min(lo + 1, T - 1)] - sorted[lo]), 1e-9);
  // Follow it through time, preferring small moves.
  const back = new Uint8Array(P * T), cost = Float64Array.from({ length: P }, (_, d) => 0.02 * Math.min(d / 4, 6));
  let score = Float64Array.from({ length: P }, (_, p) => sal[p] / norm);
  for (let t = 1; t < T; t++) {
    const next = new Float64Array(P);
    for (let p = 0; p < P; p++) {
      let top = -Infinity, from = 0;
      for (let o = 0; o < P; o++) { const v = score[o] - cost[Math.abs(p - o)]; if (v > top) { top = v; from = o; } }
      back[t * P + p] = from; next[p] = top + sal[t * P + p] / norm;
    }
    score = next;
  }
  const path = new Uint8Array(T);
  path[T - 1] = score.indexOf(Math.max(...score));
  for (let t = T - 1; t > 0; t--) path[t - 1] = back[t * P + path[t]];
  // How much of each frame that one note explains.
  const mask = new Float32Array(B * T), solo = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    const note = f0[path[t]];
    let all = 0, hit = 0, chance = 0, count = 0;
    for (let f = 0; f < B; f++) {
      const freq = f * hz, number = Math.max(Math.round(freq / note), 1);
      const c = number > 30 ? 0 : Math.exp(-((Math.abs(freq - number * note) / Math.max(3 * hz, 0.012 * number * note)) ** 2));
      mask[t * B + f] = c;
      if (freq > 120 && freq < 5000) { const pw = mag[t * B + f] ** 2; all += pw; hit += pw * c; chance += c; count++; }
    }
    chance /= count;
    solo[t] = Math.min(1, Math.max(0, (hit / (all + 1e-12) - chance) / (1 - chance)));
  }
  const middle = Float64Array.from(solo, (_, i) => Array.from({ length: 9 }, (_, k) => solo[reflect(i + k - 4, T)]).sort((a, b) => a - b)[4]);
  const gate = smooth(middle, 4).map((s) => 1 / (1 + Math.exp(-(s - 0.4) / 0.05)));
  for (let t = 0; t < T; t++) for (let f = 0; f < B; f++) { // leads usually sit in the centre
    const k = t * B + f, a = spec[0][k], b = spec[1][k], c = spec[2][k], d = spec[3][k];
    const same = (2 * (a * c + b * d)) / (a * a + b * b + c * c + d * d + 1e-12);
    mask[k] *= gate[t] * Math.min(1, Math.max(0, same)) ** 2;
  }
  const near = [0, 1, 2, 3, 4].map((k) => Math.exp(-0.5 * k * k)), total = near[0] + 2 * (near[1] + near[2] + near[3] + near[4]);
  for (let t = 0; t < T; t++) {
    for (let f = 0; f < B; f++) {
      let m = 0;
      for (let k = -4; k <= 4; k++) m += near[Math.abs(k)] * mask[reflect(t + k, T) * B + f];
      m /= total;
      const i = t * B + f, a = spec[0][i] * m, b = spec[1][i] * m, c = spec[2][i] * m, d = spec[3][i] * m;
      re[f] = a - d; im[f] = b + c;
      if (f && f < BINS) { re[FFT - f] = a + d; im[FFT - f] = c - b; }
    }
    fft(re, im, -1);
    for (let i = 0; i < FFT; i++) {
      const p = t * HOP - BINS + i;
      if (p < 0 || p >= n) continue;
      lead[0][p] += (re[i] * HANN[i] * 2048) / FFT / 1.5;
      lead[1][p] += (im[i] * HANN[i] * 2048) / FFT / 1.5;
    }
  }
  return lead;
}
