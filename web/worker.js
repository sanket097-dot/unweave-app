// Splits a song into six parts on this device. Every finished piece goes straight to the
// browser's own storage, so memory stays level and a closed page can carry on later.
import { toSpec, addSpec, leadGuitar, HOP } from "./dsp.js";

const RATE = 44100;
const MODEL = ["drums", "bass", "other", "vocals", "guitar", "piano"]; // the model's own order
const KEEP = ["drums", "bass", "vocals", "guitar"]; // Other is whatever is left, piano included
// The model comes from its author's page, pinned to one version and checked.
const WEIGHTS = { url: "https://huggingface.co/adefossez/HTDemucs-6s/resolve/3c5ee475be622df764938de97e4281a7b07ffa58/5c90dfd2.safetensors",
  size: 54885744, sha: "d2a1745f0744721f6b8ca5bf469b67c651ea5ed1b52998cab033b2158609d411" };
const RUNTIME = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.30.0/dist/";
const ENGINES = {
  gpu: { code: "./ort-gpu.js", provider: "webgpu", url: RUNTIME + "ort-wasm-simd-threaded.asyncify.wasm", size: 26781914, sha: "39f9f0894d478800487ed9f7dbe92618498db320cf55c8e3d89adff8dce658da" },
  cpu: { code: "./ort-cpu.js", provider: "wasm", url: RUNTIME + "ort-wasm-simd-threaded.wasm", size: 14239897, sha: "3398c10d07d229bd91b364548e130e0e51a8e5704b88c7c083ebbeb78842dee2" },
};
const THREADS = self.crossOriginIsolated ? Math.max(1, Math.min(4, navigator.hardwareConcurrency >> 1)) : 1;
/** Gives memory back now. Phones close a page that waits for the browser to tidy up. */
const free = (...arrays) => { for (const a of arrays) if (a?.buffer?.transfer && a.buffer.byteLength) a.buffer.transfer(0); };
const here = (name) => new URL(name, import.meta.url);

/* ---------- downloads, kept for next time ---------- */
async function get({ url, size, sha }) {
  const shelf = await caches.open("unweave-model-1").catch(() => null);
  const kept = await shelf?.match(url);
  if (kept) return new Uint8Array(await kept.arrayBuffer());
  let reply;
  try { reply = await fetch(url); } catch { throw new Error("The download stopped. Check your connection and try again."); }
  if (!reply.ok) throw new Error(`The download failed (${reply.status}). Try again in a few minutes.`);
  const all = new Uint8Array(size), reader = reply.body.getReader();
  let at = 0;
  for (let r; !(r = await reader.read()).done; at += r.value.length) {
    if (at + r.value.length > size) throw new Error("The download was not the expected file. Try again later.");
    all.set(r.value, at);
    postMessage({ stage: "load", part: (at + r.value.length) / size, mb: size / 1e6 });
  }
  const sum = [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (sum !== sha) throw new Error("The download arrived damaged. Try again.");
  await shelf?.put(url, new Response(all)).catch(() => {});
  return all;
}

const wide = (() => { // 16-bit numbers to 32-bit ones
  const out = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const e = (h >> 10) & 31, m = h & 1023;
    out[h] = (h & 32768 ? -1 : 1) * (e ? 2 ** (e - 15) * (1 + m / 1024) : 2 ** -14 * (m / 1024));
  }
  return out;
})();

/** Lays the author's file out the way our version of the model reads it. */
async function weights() {
  const file = await get(WEIGHTS);
  const [recipe, extra] = await Promise.all([fetch(here("recipe.json")).then((r) => r.json()), fetch(here("waves.bin")).then((r) => r.arrayBuffer())]);
  const half = new Uint16Array(file.buffer.slice(recipe.start)), own = new Uint16Array(extra), out = new Float32Array(recipe.total);
  let at = 0;
  for (const [from, count, rows, cols, times = 1] of recipe.pieces) {
    if (from < 0) for (let i = 0; i < count; i++) out[at + i] = wide[own[-1 - from + i]];
    else if (rows) for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out[at + c * rows + r] = wide[half[from + r * cols + c]] * times;
    else for (let i = 0; i < count; i++) out[at + i] = wide[half[from + i]];
    at += count;
  }
  free(half, file);
  return new Uint8Array(out.buffer);
}

/* ---------- the model, on the graphics chip or the processor ---------- */
const runtimes = {};
let model;
async function prepare(name, size) {
  if (model?.name === name && model.size === size) return;
  await model?.session.release().catch(() => {});
  model = null;
  const engine = ENGINES[name];
  if (!runtimes[name]) {
    const wasm = await get(engine);
    const ort = await import(engine.code);
    ort.env.wasm.wasmBinary = wasm;
    ort.env.wasm.numThreads = name === "cpu" ? THREADS : 1;
    runtimes[name] = ort;
  }
  const data = await weights();
  postMessage({ stage: "ready", engine: name });
  const session = await runtimes[name].InferenceSession.create(new Uint8Array(await (await fetch(here(`${size}.onnx`))).arrayBuffer()), {
    executionProviders: [engine.provider], externalData: [{ path: "weights", data }], enableCpuMemArena: false, enableMemPattern: false,
  });
  free(data);
  runtimes[name].env.wasm.wasmBinary = undefined;
  model = { name, size, session, ort: runtimes[name] };
}

async function hasGraphics() {
  try { return !!(await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" })); } catch { return false; }
}

/* ---------- files ---------- */
async function folder(id, create = false) {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("songs", { create: true });
  return root.getDirectoryHandle(id, { create });
}
async function open(dir, name) {
  const file = await dir.getFileHandle(name, { create: true });
  for (let tries = 0; ; tries++) { // a worker that was just stopped can hold on to it for a moment
    try { return await file.createSyncAccessHandle(); } catch (error) {
      if (error?.name !== "NoModificationAllowedError") throw error;
      if (tries === 20) throw new Error("This song is already being split in another tab. Close that one first.");
      await new Promise((done) => setTimeout(done, 200));
    }
  }
}
const readInfo = (handle) => { const b = new Uint8Array(handle.getSize()); handle.read(b, { at: 0 }); return JSON.parse(new TextDecoder().decode(b)); };
function writeInfo(handle, info) {
  const b = new TextEncoder().encode(JSON.stringify(info));
  handle.truncate(b.length); handle.write(b, { at: 0 }); handle.flush();
}
/** Stereo 16-bit sound, sample by sample, left then right. */
function readSound(handle, from, count) {
  const pcm = new Int16Array(count * 2);
  handle.read(pcm, { at: from * 4 });
  return pcm;
}
const writeSound = (handle, pcm, from) => {
  if (handle.write(pcm, { at: from * 4 }) !== pcm.byteLength) throw new DOMException("full", "QuotaExceededError");
};
const to16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v)));

/* ---------- a new song comes in, ten seconds at a time ---------- */
let incoming;
async function store(data) {
  if (data.at === 0) {
    const dir = await folder(data.id, true);
    incoming = { dir, song: await open(dir, "song.pcm"), sum: 0, power: 0, n: 0 };
  }
  const { left, right } = data, pcm = new Int16Array(left.length * 2);
  for (let i = 0; i < left.length; i++) {
    const m = (left[i] + right[i]) / 2;
    incoming.sum += m; incoming.power += m * m;
    pcm[2 * i] = to16(left[i] * 32768); pcm[2 * i + 1] = to16(right[i] * 32768);
  }
  incoming.n += left.length;
  writeSound(incoming.song, pcm, data.at);
  if (!data.last) return;
  incoming.song.flush(); incoming.song.close();
  const mean = incoming.sum / incoming.n, level = Math.sqrt(Math.max(0, incoming.power / incoming.n - mean * mean)) || 1;
  const info = await open(incoming.dir, "info.json");
  writeInfo(info, { id: data.id, name: data.name, frames: incoming.n, size: data.size, mean, level, chunk: 0, tries: 0, took: 0, added: Date.now() });
  info.close();
  incoming = null;
}

/* ---------- the split ---------- */
async function split(id, processor) {
  const dir = await folder(id), files = {};
  for (const name of ["info.json", "song.pcm", "vocals", "drums", "bass", "other", "guitar", "lead", "rhythm"]) files[name] = await open(dir, name);
  const info = readInfo(files["info.json"]);
  // Two starts without getting anywhere: the graphics chip isn't up to it.
  info.tries++;
  if (info.tries > 2 && !info.processor) { info.processor = true; info.size = "light"; info.chunk = 0; info.note = "graphics chip kept stopping"; }
  if (processor) { info.processor = true; info.note ??= processor; }
  writeInfo(files["info.json"], info);

  const graphics = await hasGraphics(), choose = graphics && !info.processor && !info.engine && THREADS > 1;
  let engine = info.engine ?? (graphics && !info.processor ? "gpu" : "cpu");
  if (info.processor) engine = "cpu";
  const use = async (name) => { await prepare(name, info.size); engine = name; };
  try { await use(engine); } catch (error) {
    if (engine === "cpu") throw error;
    info.note = String(error?.message || error).slice(0, 160);
    await use("cpu");
  }

  const { frames, mean, level } = info;
  const N = HOP * (info.size === "full" ? 336 : 168), T = N / HOP, step = (N * 3) / 4;
  const count = Math.max(1, Math.ceil((frames - N) / step) + 1);
  const sums = KEEP.map(() => new Float32Array(2 * N)), weight = new Float32Array(N);
  const times = { gpu: [], cpu: [] };
  let clock = performance.now();
  // Starting again: run the last finished piece once more, as the next one fades in over it.
  for (let c = Math.max(0, info.chunk - 1); c < count && info.chunk < count; c++) {
    const from = c * step, have = Math.min(N, frames - from), song = readSound(files["song.pcm"], from, have), mix = new Float32Array(2 * N);
    for (let i = 0; i < have; i++) { mix[i] = (song[2 * i] / 32768 - mean) / level; mix[N + i] = (song[2 * i + 1] / 32768 - mean) / level; }
    const spectrum = toSpec(mix, N);
    const think = async () => {
      const { ort, session } = model, began = performance.now();
      const result = await session.run({ mix: new ort.Tensor("float32", mix, [1, 2, N]), mag: new ort.Tensor("float32", spectrum, [1, 4, 2048, T]) });
      const wave = result.wave.data, spec = result.spec.data;
      if (!Number.isFinite(wave[N >> 1]) || !Number.isFinite(spec[N >> 1])) throw new Error("The graphics chip gave a broken result.");
      times[engine].push(performance.now() - began);
      return { wave, spec, drop: () => { Object.values(result).forEach((t) => t.dispose?.()); free(wave, spec); } };
    };
    let out;
    try { out = await think(); } catch (error) {
      if (engine === "cpu") throw error;
      info.note = String(error?.message || error).slice(0, 160); info.processor = true;
      await use("cpu");
      out = await think();
    }
    KEEP.forEach((name, k) => {
      const s = MODEL.indexOf(name), sound = out.wave.slice(s * 2 * N, (s + 1) * 2 * N);
      addSpec(out.spec, s * 4 * 2048 * T, sound, 0, N);
      for (let i = 0; i < N; i++) { const w = Math.min(i + 1, N - i); sums[k][i] += sound[i] * w; sums[k][N + i] += sound[N + i] * w; }
      free(sound);
    });
    out.drop(); out = null;
    free(mix, spectrum);
    for (let i = 0; i < N; i++) weight[i] += Math.min(i + 1, N - i);
    const done = Math.min(c === count - 1 ? N : step, frames - from);
    if (c >= info.chunk) {
      const rest = song.slice(0, done * 2);
      KEEP.forEach((name, k) => {
        const pcm = new Int16Array(done * 2), a = sums[k];
        for (let i = 0; i < done; i++) for (let ch = 0; ch < 2; ch++) {
          const v = to16(((a[ch * N + i] / weight[i]) * level + mean) * 32768);
          pcm[2 * i + ch] = v; rest[2 * i + ch] = to16(rest[2 * i + ch] - v);
        }
        writeSound(files[name], pcm, from);
        free(pcm);
      });
      writeSound(files.other, rest, from);
      free(rest, song);
      const now = performance.now();
      info.took += (now - clock) / 1000; clock = now;
      info.chunk = c + 1; info.tries = 0;
      for (const name of [...KEEP, "other"]) files[name].flush();
      writeInfo(files["info.json"], info);
    }
    for (const a of sums) { a.copyWithin(0, step, N); a.fill(0, N - step, N); a.copyWithin(N, N + step, 2 * N); a.fill(0, 2 * N - step); }
    weight.copyWithin(0, step); weight.fill(0, N - step);
    const speed = times[engine].at(-1) / 1000;
    postMessage({ stage: "split", part: (c + 1) / count, left: (count - c - 1) * speed, engine });

    // A weak graphics chip can lose to the processor. Time both once, keep the faster.
    if (choose && !info.engine && engine === "gpu" && times.gpu.length === 2) {
      if (times.gpu[1] < 2500 || count - c < 8) info.engine = "gpu";
      else { postMessage({ stage: "compare" }); await use("cpu"); }
    } else if (choose && !info.engine && engine === "cpu" && times.cpu.length === 2 && times.gpu.length === 2) {
      info.engine = times.cpu[1] < times.gpu[1] ? "cpu" : "gpu";
      if (info.engine === "gpu") await use("gpu");
    }
  }
  info.ran = engine;

  // Lead and rhythm guitar, 30 seconds at a time with a second to blend.
  const block = RATE * 30, blend = RATE;
  let tail;
  for (let from = 0; from < frames; from += block) {
    const a = Math.max(0, from - blend), b = Math.min(frames, from + block), n = b - a, guitar = readSound(files.guitar, a, n);
    const left = new Float32Array(n), right = new Float32Array(n);
    for (let i = 0; i < n; i++) { left[i] = guitar[2 * i] / 32768; right[i] = guitar[2 * i + 1] / 32768; }
    const got = leadGuitar(left, right), lead = new Int16Array(2 * n);
    for (let i = 0; i < n; i++) for (let ch = 0; ch < 2; ch++) {
      const w = tail && i < blend ? i / blend : 1, v = got[ch][i] * 32768;
      lead[2 * i + ch] = to16(w < 1 ? tail[2 * i + ch] * (1 - w) + v * w : v);
      guitar[2 * i + ch] = to16(guitar[2 * i + ch] - lead[2 * i + ch]);
    }
    writeSound(files.lead, lead, a); writeSound(files.rhythm, guitar, a);
    tail = lead.slice(-2 * blend);
    free(lead, guitar, left, right, ...got);
    postMessage({ stage: "guitar", part: b / frames });
  }
  info.took += (performance.now() - clock) / 1000;
  info.finished = true; info.threads = engine === "cpu" ? THREADS : 0;
  writeInfo(files["info.json"], info);
  for (const f of Object.values(files)) { f.flush(); f.close(); }
  for (const name of ["song.pcm", "guitar"]) await dir.removeEntry(name).catch(() => {});
  postMessage({ stage: "done", info });
}

let queue = Promise.resolve();
onmessage = ({ data }) => {
  queue = queue.then(() => (data.type === "store" ? store(data) : split(data.id, data.processor))).catch((error) => {
    const full = error?.name === "QuotaExceededError";
    postMessage({ stage: "error", reason: full ? "There's not enough free space. Remove a song here or free up some storage, then try again." : String(error?.message || error) });
  });
};
