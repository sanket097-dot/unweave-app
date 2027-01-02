import { Engine, HEADROOM } from "./engine.js";

const $ = (s) => document.querySelector(s);
const RATE = 44100, SEGMENT = RATE * 4, TAIL = 128;
const PARTS = [["vocals", "Vocals", "#e5484d", "#fff"], ["drums", "Drums", "#ffba18", "#120d00"], ["bass", "Bass", "#9bd52f", "#120d00"],
  ["lead", "Lead guitar", "#2fb574", "#120d00"], ["rhythm", "Rhythm guitar", "#12b0d6", "#120d00"], ["other", "Other", "#8e4ec6", "#fff"]];
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const plain = (s) => (s < 90 ? `${Math.round(s)} seconds` : `${Math.round(s / 6) / 10} minutes`);
const PATIENCE = 75; // seconds a graphics chip may go quiet before the processor takes over
let worker, deck, lock, watch, job = 0, songs = [];

for (const [, name, c, on] of PARTS) {
  const tile = Object.assign(document.createElement("i"), { textContent: name });
  tile.style.cssText = `--c:${c};--on:${on}`;
  $(".tiles").append(tile);
  const bar = document.createElement("i");
  bar.style.cssText = `--c:${c}`;
  $(".bars").append(bar);
}

/** The PC app's engine, fed from this device's storage in place of a server. */
class Local extends Engine {
  constructor(files, frames) {
    super("local", Object.keys(files), frames, [], 0);
    this.files = files;
  }
  async fetchSegment(index) {
    const from = index * SEGMENT, size = Math.min(SEGMENT + TAIL, this.frames - from);
    return Promise.all(this.stemIds.map(async (id) => {
      const pcm = await sound(this.files[id], from, size), buffer = this.ctx.createBuffer(2, size, RATE);
      for (let ch = 0; ch < 2; ch++) {
        const to = buffer.getChannelData(ch);
        for (let i = 0; i < size; i++) to[i] = pcm[2 * i + ch] / 32768 / HEADROOM;
      }
      return buffer;
    }));
  }
}
const sound = async (file, from, size) => new Int16Array(await file.slice(from * 4, (from + size) * 4).arrayBuffer());

/* ---------- songs kept on this device ---------- */
const shelf = async () => (await navigator.storage.getDirectory()).getDirectoryHandle("songs", { create: true });
async function readSongs() {
  const found = [];
  try {
    const root = await shelf();
    for await (const [id, dir] of root.entries()) {
      try { found.push(JSON.parse(await (await (await dir.getFileHandle("info.json")).getFile()).text())); }
      catch { await root.removeEntry(id, { recursive: true }).catch(() => {}); } // never finished opening
    }
  } catch { /* storage is off, as in some private windows; choosing a song says so */ }
  return found.sort((a, b) => b.added - a.added);
}
async function forget(id) {
  try { await (await shelf()).removeEntry(id, { recursive: true }); } catch (error) { console.warn(error); }
  await home();
}
async function home() {
  show("start");
  songs = await readSongs();
  const half = songs.find((s) => !s.finished);
  $("#resume").hidden = !half;
  if (half) {
    $("#resume b").textContent = half.name;
    $("#resume span").textContent = "Stopped before it was done. It carries on from there.";
    $("#resume .go").onclick = () => run(half);
    $("#resume .drop").onclick = () => forget(half.id);
  }
  const done = songs.filter((s) => s.finished);
  $("#songs").hidden = !done.length;
  $("#songs ul").replaceChildren(...done.map((song) => {
    const row = document.createElement("li");
    row.innerHTML = '<button type="button" class="open"><b></b><span></span></button><button type="button" class="drop">Remove</button>';
    row.querySelector("b").textContent = song.name;
    row.querySelector("span").textContent = clock(song.frames / RATE);
    row.querySelector(".open").onclick = () => openSong(song);
    row.querySelector(".drop").setAttribute("aria-label", `Remove ${song.name}`);
    row.querySelector(".drop").onclick = () => forget(song.id);
    return row;
  }));
}

function show(id) {
  for (const main of document.querySelectorAll("main")) main.hidden = main.id !== id;
  scrollTo(0, 0);
}

function progress(title, detail, part, left = "") {
  $("#doing").textContent = title;
  $("#detail").textContent = detail;
  $("#percent").textContent = `${Math.round(part * 100)}%`;
  $("#left").textContent = left;
  [...$(".bars").children].forEach((bar, i) => bar.style.setProperty("--p", Math.min(1, Math.max(0, part * 1.35 - i * 0.07))));
}

async function fail(text) {
  stop();
  await home();
  $("#error").textContent = text;
}

function stop() {
  job++;
  delete localStorage.running;
  clearInterval(watch);
  worker?.terminate();
  worker = null;
  lock?.release?.().catch(() => {});
  lock = null;
}

function start() {
  worker ??= new Worker(new URL("worker.js", import.meta.url), { type: "module" });
  worker.onerror = (event) => fail(`The splitter stopped: ${event.message || "this browser may be too old. Update it and try again"}.`);
  return worker;
}

async function begin(file) {
  const mine = ++job;
  $("#error").textContent = "";
  const whole = $("#len-all").checked, size = $("#q-full").checked ? "full" : "light", name = file.name.replace(/\.[^.]+$/, "");
  show("work");
  progress("Opening the song", name, 0);
  try { await shelf(); } catch { return fail("This browser window can't store songs. Private windows often block that, so open this page in a normal one."); }
  let song;
  try {
    song = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(await file.arrayBuffer());
  } catch {
    if (mine === job) fail("This device can't open that file. Try an MP3, M4A or WAV.");
    return;
  }
  if (mine !== job) return;
  const frames = whole ? song.length : Math.min(song.length, RATE * 30);
  if (frames < RATE) return fail("That file is too short to split.");
  if (frames > RATE * 900) return fail("Songs can be up to 15 minutes here. Choose First 30 seconds to try this one.");
  const room = await navigator.storage.estimate?.().catch(() => null);
  if (room?.quota && room.quota - room.usage < frames * 32 + 120e6) return fail("There's not enough free space. Remove a song here or free up some storage, then try again.");
  navigator.storage.persist?.().catch(() => {});
  const id = Date.now().toString(36), one = song.getChannelData(0), two = song.getChannelData(Math.min(1, song.numberOfChannels - 1));
  for (let at = 0; at < frames; at += RATE * 10) { // in pieces, so it's never in memory twice
    const end = Math.min(frames, at + RATE * 10), left = one.slice(at, end), right = two.slice(at, end);
    start().postMessage({ type: "store", id, name, size, at, left, right, last: end === frames }, [left.buffer, right.buffer]);
  }
  song = null;
  // The opened song takes a lot of memory and only a fresh page is sure to give it back.
  worker.onmessage = ({ data }) => {
    if (mine !== job) return;
    if (data.stage === "error") return fail(data.reason);
    sessionStorage.next = id;
    location.reload();
  };
}

/** Counts only seconds the page is really running: a locked phone is not a stuck chip. */
function patience(giveUp) {
  let seconds = 0, last = Date.now();
  return setInterval(() => {
    const now = Date.now();
    if (now - last > 3000) seconds = 0; // just woke up, so give it a fresh start
    else if (!document.hidden) seconds++;
    last = now;
    if (seconds >= PATIENCE) giveUp();
  }, 1000);
}

async function run({ id, name }, processor) {
  const mine = ++job;
  show("work");
  progress("Getting ready", name, 0);
  try { lock = await navigator.wakeLock?.request("screen"); } catch { /* the person keeps the screen on */ }
  if (mine !== job) return;
  const giveUp = () => { stop(); run({ id, name }, `no answer in ${PATIENCE} seconds`); };
  let what = "Getting ready";
  start().onmessage = ({ data }) => {
    if (mine !== job) return;
    clearInterval(watch);
    if ((data.stage === "ready" || data.stage === "split") && data.engine === "gpu") watch = patience(giveUp);
    if (data.stage === "load") progress("Downloading the splitter", "Only the first time.", data.part, `${Math.round(data.part * data.mb)} of ${Math.round(data.mb)} MB`);
    if (data.stage === "ready" && what === "Getting ready") progress(what, "This can take a minute on a slower phone.", 0);
    if (data.stage === "compare") $("#detail").textContent = "Trying the processor too, to use whichever is faster.";
    if (data.stage === "split") progress((what = "Splitting"), `${name}. ${data.engine === "gpu" ? "Graphics chip" : "Processor"}, ${data.rate.toFixed(1)}× song speed${data.note ? ` (${data.note})` : ""}`, data.part * 0.97, data.left > 1 ? `About ${plain(data.left)} left` : "");
    if (data.stage === "guitar") progress("Splitting the guitars", name, 0.97 + data.part * 0.03);
    if (data.stage === "error") fail(data.reason);
    if (data.stage === "done") { stop(); openSong(data.info); }
  };
  // Still set from last time means the page died mid-song, rather than being stopped.
  const crashed = localStorage.running === id;
  localStorage.running = id;
  worker.postMessage({ type: "split", id, processor, crashed });
}

async function openSong(info) {
  const files = {};
  try {
    const dir = await (await shelf()).getDirectoryHandle(info.id);
    for (const [id] of PARTS) files[id] = await (await dir.getFileHandle(id)).getFile();
  } catch { return fail("That song's files are gone. Split it again."); }
  const { frames, took } = info, length = frames / RATE;
  $("#name").textContent = info.name;
  $("#result").textContent = `${clock(length)} long, split in ${plain(took)}`;
  deck = { engine: new Local(files, frames), mix: Object.fromEntries(PARTS.map(([id]) => [id, { vol: 1, mute: false, solo: false }])), frames, files, name: info.name };
  deck.report = `Unweave web: ${Math.round(length)}s split in ${Math.round(took)}s, ${info.size}, ${info.ran === "gpu" ? "graphics chip" : `processor, ${info.threads} thread${info.threads > 1 ? "s" : ""}`}, memory ${navigator.deviceMemory ?? "?"} GB, cores ${navigator.hardwareConcurrency}${info.note ? `, note: ${info.note}` : ""}. ${navigator.userAgent}`;
  deck.engine.onstate = drawPlay;
  deck.engine.onerror = (error) => ($("#result").textContent = error.message);
  $("#faders").replaceChildren(...PARTS.map(fader));
  apply();
  drawPlay();
  show("deck");
  requestAnimationFrame(tick);
}

function fader([id, name, c, on]) {
  const row = Object.assign(document.createElement("div"), { className: "fader" });
  row.dataset.id = id;
  row.style.cssText = `--c:${c};--on:${on}`;
  row.innerHTML = `<div class="block" role="slider" tabindex="0" aria-valuemin="0" aria-valuemax="150" aria-label="${name} volume"><b>${name}</b><div class="fill"><div class="glow"></div><b>${name}</b></div></div><button type="button" class="mute">Mute</button><button type="button" class="solo">Solo</button>`;
  const block = row.firstChild, state = deck.mix[id];
  const set = (v) => { state.vol = Math.abs(v - 1) < 0.03 ? 1 : Math.max(0, Math.min(1.5, v)); apply(); };
  block.onpointerdown = (down) => {
    const from = state.vol;
    block.setPointerCapture(down.pointerId);
    block.onpointermove = (move) => set(from + ((move.clientX - down.clientX) / block.clientWidth) * 1.5);
    block.onpointerup = block.onpointercancel = () => (block.onpointermove = null);
  };
  block.ondblclick = () => set(1);
  block.onkeydown = (event) => {
    const by = { ArrowRight: 0.05, ArrowUp: 0.05, ArrowLeft: -0.05, ArrowDown: -0.05 }[event.key];
    if (by) { event.preventDefault(); set(state.vol + by); }
  };
  for (const key of ["mute", "solo"]) row.querySelector(`.${key}`).onclick = () => { state[key] = !state[key]; apply(); };
  return row;
}

function apply() {
  const solo = Object.values(deck.mix).some((s) => s.solo);
  for (const row of $("#faders").children) {
    const s = deck.mix[row.dataset.id], on = solo ? s.solo : !s.mute;
    deck.engine.setGain(row.dataset.id, on ? s.vol : 0);
    row.classList.toggle("off", !on);
    row.style.setProperty("--v", s.vol / 1.5);
    row.firstChild.setAttribute("aria-valuenow", Math.round(s.vol * 100));
    row.querySelector(".mute").setAttribute("aria-pressed", s.mute);
    row.querySelector(".solo").setAttribute("aria-pressed", s.solo);
  }
}

function drawPlay() {
  $("#play path").setAttribute("d", deck.engine.playing ? "M6.5 4.5H10v15H6.5zM14 4.5h3.5v15H14z" : "M7.5 4.5v15l12-7.5z");
  $("#play").setAttribute("aria-label", deck.engine.playing ? "Pause" : "Play");
}

let dragging = false;
function tick() {
  if (!deck) return;
  const at = deck.engine.position();
  if (!dragging) $("#seek").value = (at / deck.frames) * 1000;
  $("#seek").style.setProperty("--at", `${$("#seek").value / 10}%`);
  $("#time").textContent = `${clock(at / RATE)} / ${clock(deck.frames / RATE)}`;
  for (const row of $("#faders").children) row.style.setProperty("--l", Math.min(1, deck.engine.level(row.dataset.id) * 4).toFixed(2));
  requestAnimationFrame(tick);
}

$("#file").onchange = (event) => { const file = event.target.files[0]; event.target.value = ""; if (file) begin(file); };
$("#cancel").onclick = () => { stop(); home(); };
$("#play").onclick = () => (deck.engine.playing ? deck.engine.pause() : deck.engine.play());
$("#seek").oninput = () => (dragging = true);
$("#seek").onchange = () => { dragging = false; deck.engine.seek(($("#seek").value / 1000) * deck.frames); };
$("#again").onclick = () => { deck.engine.close(); deck = null; home(); };

/* ---------- saving ---------- */
function wav(parts, frames) {
  const head = new DataView(new ArrayBuffer(44)), size = frames * 4;
  const text = (at, s) => [...s].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); head.setUint32(4, 36 + size, true); text(8, "WAVEfmt ");
  head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 2, true);
  head.setUint32(24, RATE, true); head.setUint32(28, RATE * 4, true); head.setUint16(32, 4, true); head.setUint16(34, 16, true);
  text(36, "data"); head.setUint32(40, size, true);
  return new Blob([head, ...parts], { type: "audio/wav" });
}
function download(blob, label) {
  const link = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${deck.name} - ${label}.wav`.replace(/[\\/:*?"<>|]/g, "_") });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  $("#saver-note").textContent = `Saving ${label}. It goes to your downloads.`;
}
async function saveMix() {
  const { frames, files, mix } = deck, solo = Object.values(mix).some((s) => s.solo);
  const on = PARTS.map(([id]) => [files[id], (solo ? mix[id].solo : !mix[id].mute) ? mix[id].vol : 0]).filter(([, gain]) => gain);
  const blocks = [], size = RATE * 10;
  let peak = 1;
  const render = async (at) => {
    const n = Math.min(size, frames - at), sum = new Float32Array(n * 2);
    for (const [file, gain] of on) { const pcm = await sound(file, at, n); for (let i = 0; i < sum.length; i++) sum[i] += pcm[i] * gain; }
    return sum;
  };
  for (const write of [false, true]) for (let at = 0; at < frames; at += size) { // first the loudest point, so nothing clips
    const sum = await render(at);
    if (!write) { for (const v of sum) peak = Math.max(peak, Math.abs(v) / 32767); continue; }
    blocks.push(new Blob([Int16Array.from(sum, (v) => Math.round(v / peak))]));
    $("#saver-note").textContent = `Making your mix, ${Math.round(((at + size) / (frames + size)) * 100)}%`;
  }
  download(wav(blocks, frames), "mix");
}
for (const [id, name, c, on] of [["mix", "This mix"], ...PARTS]) {
  const button = Object.assign(document.createElement("button"), { type: "button", textContent: name, className: id === "mix" ? "mix" : "" });
  if (c) button.style.cssText = `--c:${c};--on:${on}`;
  button.onclick = async () => {
    button.disabled = true;
    try { if (id === "mix") await saveMix(); else download(wav([deck.files[id]], deck.frames), name); }
    catch { $("#saver-note").textContent = "That didn't save. Free up some storage and try again."; }
    button.disabled = false;
  };
  $(".list").append(button);
}
$("#save").onclick = () => { $("#saver-note").textContent = ""; $("#saver").showModal(); };
$("#saver-close").onclick = () => $("#saver").close();
$("#report").onclick = async () => {
  try { await navigator.clipboard.writeText(deck.report); $("#saver-note").textContent = "Copied."; } catch { $("#saver-note").textContent = deck.report; }
};

/* ---------- start ---------- */
if (sessionStorage.next) progress("Getting ready", "", 0);
// The helper adds what browsers want before a page may use several cores. It needs one reload.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).then(() => {
    // iPhones and Macs use the graphics chip, so they need neither the cores nor the reload.
    const apple = navigator.gpu && /iPhone|iPad|Macintosh/.test(navigator.userAgent);
    if (!apple && !crossOriginIsolated && !sessionStorage.again && !job) { sessionStorage.again = 1; location.reload(); }
  }).catch(() => {});
}
home().then(() => {
  // The phone closed the page mid-song and opened it again: carry on without being asked.
  const half = songs.find((song) => song.id === localStorage.running && !song.finished);
  const next = songs.find((song) => song.id === sessionStorage.next);
  delete sessionStorage.next;
  if (next ?? (half && (half.tries ?? 0) < 4)) run(next ?? half);
  document.documentElement.classList.remove("busy");
});
