// Sample-accurate multitrack playback.
// Audio arrives in 4 s segments holding every stem, so a song starts at once,
// stems can't drift apart, and memory stays small however long the song is.

const RATE = 44100;
const SEGMENT = RATE * 4; // mirrors SEGMENT in backend/server.py
const TAIL = 128; // extra frames the server adds after each segment
const STEPS = 20; // speed moves in 1/20 steps, see schedule()
const AHEAD = RATE * (window.onPhone ? 14 : 7); // how far ahead to schedule
const KEEP = 8; // decoded segments held in memory
const SLOW = !!window.onPhone; // maybe on mobile data: smaller audio, fetched earlier
export const HEADROOM = 1 / 0.7; // the worker leaves this much room in each stem

export class Engine {
  constructor(songId, stemIds, frames, beats, downbeat) {
    this.songId = songId;
    this.stemIds = stemIds;
    this.frames = frames;
    this.beats = beats;
    this.downbeat = downbeat;
    this.playing = false;
    this.loop = null; // {start, end} in frames
    this.cache = new Map();
    this.pieces = []; // {ctx, song, frames, nodes}
    this.cursor = 0; // song frame to play from when stopped
    this.generation = 0;
    this.onstate = () => {};
    this.onerror = () => {};
    this.onend = () => {};

    this.ctx = new AudioContext({ sampleRate: RATE, latencyHint: "playback" });
    this.master = this.ctx.createGain();
    this.master.gain.value = HEADROOM;
    const limiter = this.ctx.createDynamicsCompressor();
    Object.assign(limiter.threshold, { value: -1 });
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;
    this.out = limiter;
    this.bus = this.ctx.createGain(); // the song as tuned, without the metronome
    this.master.connect(this.bus).connect(limiter).connect(this.ctx.destination);
    this.take = null; // a live mix being recorded
    this.speedStep = STEPS;
    this.key = 0;
    this.shifter = null; // pitch engine, loaded the first time it's needed
    this.shifted = false;
    this.clickGain = this.ctx.createGain();
    this.clickGain.gain.value = HEADROOM;
    this.clickDelay = this.ctx.createDelay(1);
    this.clickGain.connect(this.clickDelay).connect(limiter);

    this.channels = {};
    for (const id of [...stemIds, "metronome"]) {
      const gain = this.ctx.createGain();
      const pan = this.ctx.createStereoPanner();
      gain.connect(pan).connect(id === "metronome" ? this.clickGain : this.master);
      const meter = this.ctx.createAnalyser();
      meter.fftSize = 1024;
      meter.smoothingTimeConstant = 0;
      pan.connect(meter);
      this.channels[id] = { gain, pan, meter };
    }
    this.click = this.makeClick(1000);
    this.accent = this.makeClick(1600);
  }

  makeClick(hz) {
    const buffer = this.ctx.createBuffer(1, RATE * 0.05, RATE);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / RATE) * Math.exp(-i / 350);
    return buffer;
  }

  get speed() {
    return this.speedStep / STEPS;
  }

  /** Speed changes playback rate, which also moves pitch. One pitch engine on
      the mix then moves it back, plus the key change. */
  async setTune(speed, key) {
    const step = Math.round(speed * STEPS);
    const shifted = step !== STEPS || key !== 0;
    if (shifted && !this.shifter) {
      if (!this.ctx.audioWorklet) throw new Error("Speed and key only work on the computer running Unweave.");
      this.loading ??= import("./stretch.js").then((m) => m.default(this.ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] }));
      this.shifter = await this.loading;
      this.shifter.connect(this.bus);
      this.shiftLatency = await this.shifter.latency();
    }
    const restart = this.playing && (step !== this.speedStep || shifted !== this.shifted);
    const at = this.position();
    if (restart) this.halt();
    this.speedStep = step;
    this.key = key;
    if (shifted) this.shifter.schedule({ active: true, semitones: key - 12 * Math.log2(this.speed), tonalityHz: 8000 });
    if (shifted !== this.shifted) {
      this.master.disconnect();
      if (shifted) this.master.connect(this.shifter);
      else {
        this.master.connect(this.bus);
        this.shifter.stop();
      }
      this.clickDelay.delayTime.value = shifted ? this.shiftLatency : 0;
      this.shifted = shifted;
    }
    if (restart) {
      this.playing = false;
      this.cursor = Math.min(at, this.frames - 1);
      this.play();
    }
  }

  /** Loudness of a stem right now, 0 to about 1. */
  level(id) {
    if (!this.playing) return 0;
    const data = (this.scratch ??= new Float32Array(1024));
    this.channels[id].meter.getFloatTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i += 2) sum += data[i] * data[i];
    return Math.sqrt(sum / 512);
  }

  setGain(id, value) {
    this.channels[id].gain.gain.setTargetAtTime(value, this.ctx.currentTime, 0.012);
  }

  setPan(id, value) {
    this.channels[id].pan.pan.setTargetAtTime(value, this.ctx.currentTime, 0.012);
  }

  segment(index) {
    let entry = this.cache.get(index);
    if (entry) {
      this.cache.delete(index); // move to newest
      this.cache.set(index, entry);
      return entry;
    }
    entry = this.fetchSegment(index);
    this.cache.set(index, entry);
    entry.catch(() => this.cache.delete(index));
    while (this.cache.size > KEEP) this.cache.delete(this.cache.keys().next().value);
    return entry;
  }

  async fetchSegment(index) {
    const response = await fetch(`/api/songs/${this.songId}/segment/${index}${SLOW ? "?flac=1" : ""}`);
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || "Audio didn't load.");
    if (SLOW) return this.unpack(await response.arrayBuffer());
    const pcm = new Int16Array(await response.arrayBuffer());
    const length = pcm.length / 2 / this.stemIds.length;
    return this.stemIds.map((_, s) => {
      const buffer = this.ctx.createBuffer(2, length, RATE);
      const left = buffer.getChannelData(0);
      const right = buffer.getChannelData(1);
      for (let i = 0, p = s * length * 2; i < length; i++) {
        left[i] = pcm[p++] / 32768;
        right[i] = pcm[p++] / 32768;
      }
      return buffer;
    });
  }

  /** Each stem is a 4-byte length, then that much FLAC. */
  unpack(data) {
    const view = new DataView(data);
    const files = [];
    for (let at = 0; at < data.byteLength; at += 4 + view.getUint32(at, true)) files.push(data.slice(at + 4, at + 4 + view.getUint32(at, true)));
    return Promise.all(files.map((file) => this.ctx.decodeAudioData(file)));
  }

  now() {
    return Math.round(this.ctx.currentTime * RATE);
  }

  /** Current position in song frames. */
  position() {
    if (!this.playing) return this.cursor;
    const late = (this.ctx.outputLatency || 0) + (this.shifted ? this.shiftLatency : 0);
    const t = this.now() - Math.round(late * RATE);
    let found = null;
    for (const piece of this.pieces) if (piece.ctx <= t) found = piece;
    if (!found) return this.pieces.length ? this.pieces[0].song : this.cursor;
    return found.song + Math.min((t - found.ctx) * this.speed, found.frames);
  }

  async play() {
    if (this.playing) return;
    if (this.cursor >= this.frames - 1) this.cursor = this.loop ? this.loop.start : 0;
    this.playing = true;
    this.onstate();
    const generation = ++this.generation;
    this.nextSong = this.cursor;
    this.nextCtx = null;
    await this.ctx.resume();
    this.pump(generation);
  }

  async pump(generation) {
    try {
      while (generation === this.generation) {
        const now = this.now();
        this.pieces = this.pieces.filter((p, i, all) => p.ctx + p.length > now - RATE || i === all.length - 1);
        if (this.nextSong >= this.frames) {
          if (now >= this.nextCtx) return this.finish();
          await wait(60);
          continue;
        }
        if (this.nextCtx !== null && this.nextCtx - now > AHEAD) {
          await wait(200);
          continue;
        }
        const index = Math.floor(this.nextSong / SEGMENT);
        // If the next audio is late, freeze the clock rather than leave a gap.
        let late = null;
        if (this.nextCtx !== null) {
          late = setTimeout(() => generation === this.generation && this.ctx.suspend(), Math.max(((this.nextCtx - now) / RATE) * 1000 - 120, 0));
        }
        const buffers = await this.segment(index).finally(() => clearTimeout(late));
        if (generation !== this.generation) return;
        if (this.ctx.state === "suspended") await this.ctx.resume();
        if (generation !== this.generation) return;
        if (this.nextCtx === null) {
          this.nextCtx = this.now() + Math.round(RATE * 0.06);
          this.openSpan(this.nextCtx);
        }

        // The loop may have been moved while this loaded.
        const loop = this.loop;
        let end = Math.min((index + 1) * SEGMENT, this.frames);
        if (loop && this.nextSong < loop.end) end = Math.min(end, loop.end);
        // Whole numbers of steps take a whole number of output frames, so pieces
        // meet exactly at any speed. The segment's tail covers the overshoot.
        const looping = loop && end === loop.end;
        let frames = Math.ceil((end - this.nextSong) / this.speedStep) * this.speedStep;
        if (this.nextSong + frames > index * SEGMENT + buffers[0].length) frames -= this.speedStep;
        if (frames > 0) this.schedule(buffers, index, this.nextSong, frames);
        this.nextSong = looping ? loop.start : frames > 0 ? Math.max(this.nextSong + frames, end) : end;
        const following = Math.floor(this.nextSong / SEGMENT);
        if (following * SEGMENT < this.frames) this.segment(following).catch(() => {});
      }
    } catch (error) {
      if (generation !== this.generation) return;
      this.pause();
      this.onerror(error);
    }
  }

  schedule(buffers, index, song, frames) {
    const nodes = [];
    const length = (frames / this.speedStep) * STEPS;
    const start = (buffer, channel, at, offset, span, rate) => {
      const node = this.ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(channel);
      node.playbackRate.value = rate;
      // Stop on an exact output frame. start()'s own duration can round one short.
      node.start(at / RATE, offset / RATE);
      node.stop((at + span) / RATE);
      nodes.push(node);
    };
    buffers.forEach((buffer, i) => start(buffer, this.channels[this.stemIds[i]].gain, this.nextCtx, song - index * SEGMENT, length, this.speed));
    this.beats.forEach((time, i) => {
      const frame = Math.round(time * RATE);
      if (frame < song || frame >= song + frames) return;
      const first = (((i - this.downbeat) % 4) + 4) % 4 === 0;
      start(first ? this.accent : this.click, this.channels.metronome.gain, this.nextCtx + Math.round((frame - song) / this.speed), 0, RATE * 0.05, 1);
    });
    this.pieces.push({ ctx: this.nextCtx, song, frames, length, nodes });
    this.nextCtx += length;
  }

  /* ---- Live mix: what you hear, minus the metronome, pauses and loading ---- */

  async record() {
    if (!this.ctx.audioWorklet) throw new Error("Recording needs a secure (https) page.");
    await (this.tapLoading ??= this.ctx.audioWorklet.addModule("tap.js"));
    const limiter = this.ctx.createDynamicsCompressor();
    for (const name of ["threshold", "knee", "ratio", "attack", "release"]) limiter[name].value = this.out[name].value;
    const level = this.ctx.createGain();
    level.gain.value = 0.9; // the limiter adds a little gain of its own
    const node = new AudioWorkletNode(this.ctx, "tap", { outputChannelCount: [2] });
    this.bus.connect(limiter).connect(level).connect(node).connect(this.ctx.destination);
    const take = (this.take = { blocks: [], spans: [], frames: 0, nodes: [limiter, level, node], limiter });
    node.port.onmessage = ({ data }) => take.blocks.push(data);
    if (this.playing) this.openSpan(this.now());
    return take;
  }

  /** The song starts sounding at this output frame. */
  openSpan(at) {
    this.take?.spans.push({ from: at + Math.round((this.shifted ? this.shiftLatency : 0) * RATE), to: null });
  }

  /** It stops now. position() resumes from what was heard, so cut there too. */
  closeSpan() {
    const span = this.take?.spans.at(-1);
    if (span && span.to === null) {
      span.to = this.now() - Math.round((this.ctx.outputLatency || 0) * RATE);
      this.take.frames += Math.max(0, span.to - span.from);
    }
  }

  recorded() {
    const { frames, spans } = this.take;
    const open = spans.at(-1);
    return (frames + (open && open.to === null ? Math.max(0, this.now() - open.from) : 0)) / RATE;
  }

  /** Ends the take. Returns a WAV, or null if nothing played. */
  async stopRecording() {
    this.closeSpan();
    const { take } = this;
    const node = take.nodes[2];
    const last = new Promise((done) => (node.port.onmessage = ({ data }) => (data.end ? done() : take.blocks.push(data))));
    node.port.postMessage("end");
    if (this.ctx.state === "suspended") await this.ctx.resume();
    await last;
    this.take = null;
    this.bus.disconnect(take.limiter);
    for (const part of take.nodes) part.disconnect();
    return joinTake(take);
  }

  halt() {
    this.closeSpan();
    this.generation++;
    for (const piece of this.pieces) {
      for (const node of piece.nodes) {
        try { node.stop(); } catch { /* already over */ }
        node.disconnect();
      }
    }
    this.pieces = [];
  }

  pause() {
    if (!this.playing) return;
    this.cursor = Math.min(this.position(), this.frames);
    this.halt();
    this.playing = false;
    this.onstate();
  }

  finish() {
    this.halt();
    this.playing = false;
    this.cursor = 0;
    this.onstate();
    this.onend();
  }

  seek(frame) {
    frame = Math.max(0, Math.min(Math.round(frame), this.frames - 1));
    const resume = this.playing;
    this.halt();
    this.playing = false;
    this.cursor = frame;
    if (resume) this.play();
    else this.onstate();
  }

  setLoop(loop) {
    this.loop = loop;
    const at = this.position();
    // Anything already queued may run past the new loop end, so requeue.
    if (this.playing) this.seek(loop && (at < loop.start || at >= loop.end) ? loop.start : at);
    else if (loop) this.seek(loop.start);
  }

  close() {
    this.halt();
    this.playing = false;
    this.cache.clear();
    this.ctx.close();
  }
}

/** Keep the parts where the song was sounding, butt them together, make a WAV. */
function joinTake({ blocks, spans }) {
  const parts = [];
  let total = 0;
  for (const { from, to } of spans) {
    const first = parts.length;
    const begin = total;
    for (const { at, pcm } of blocks) {
      const a = Math.max(from - at, 0);
      const b = Math.min(to - at, pcm.length / 2);
      if (b <= a) continue;
      parts.push(pcm.slice(a * 2, b * 2));
      total += b - a;
    }
    // A 3 ms fade at each join, so jumps don't click.
    const edge = Math.min(132, Math.floor((total - begin) / 2));
    const fade = (list, step) => {
      let k = 0;
      for (const part of list) {
        for (let i = step > 0 ? 0 : part.length / 2 - 1; i >= 0 && i < part.length / 2; i += step) {
          if (k >= edge) return;
          const gain = k++ / edge;
          part[i * 2] *= gain;
          part[i * 2 + 1] *= gain;
        }
      }
    };
    fade(parts.slice(first), 1);
    fade(parts.slice(first).reverse(), -1);
  }
  if (!total) return null;
  const head = new DataView(new ArrayBuffer(44));
  const text = (at, s) => [...s].forEach((c, i) => head.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); head.setUint32(4, 36 + total * 4, true); text(8, "WAVEfmt ");
  head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 2, true);
  head.setUint32(24, RATE, true); head.setUint32(28, RATE * 4, true); head.setUint16(32, 4, true); head.setUint16(34, 16, true);
  text(36, "data"); head.setUint32(40, total * 4, true);
  return new Blob([head, ...parts], { type: "audio/wav" });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
