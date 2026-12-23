import { FFmpeg } from './lib/ffmpeg/index.js';

// Trusted Types: the page's CSP requires it. The only script URL this page
// ever loads dynamically is the FFmpeg web worker, so allow exactly that.
if (window.trustedTypes?.createPolicy) {
  const worker = new URL('./lib/ffmpeg/worker.js', import.meta.url).href;
  trustedTypes.createPolicy('default', {
    createScriptURL(url) {
      const u = new URL(url, location.href).href;
      if (u === worker) return u;
      throw new TypeError('Blocked script URL: ' + u);
    }
  });
}

const $ = s => document.querySelector(s);
const WASM_SIZE = 32232419;
const fmt = b => b < 1e6 ? Math.max(1, Math.round(b / 1e3)) + ' KB' : (b / 1e6).toFixed(1) + ' MB';

let crf = 23, ff = null, loading = null, wasmURL = null, running = false, current = null, logs = [];
const queue = [];

const engineEl = $('#engine');
function setEngine(title, detail, pct, err) {
  engineEl.className = err ? 'err' : '';
  const nodes = [];
  const b = document.createElement('b');
  b.textContent = title;
  nodes.push(b);
  if (detail) { const s = document.createElement('span'); s.textContent = detail; nodes.push(s); }
  if (pct != null) {
    const bar = document.createElement('div');
    bar.className = 'bar';
    const i = document.createElement('i');
    i.style.width = pct + '%';
    bar.append(i);
    nodes.push(bar);
  }
  engineEl.replaceChildren(...nodes);
}

async function getWasm() {
  if (wasmURL) return wasmURL;
  const r = await fetch(new URL('./lib/core/ffmpeg-core.wasm', import.meta.url));
  if (!r.ok) throw new Error('Could not download the converter (' + r.status + ')');
  const total = +r.headers.get('content-length') || WASM_SIZE;
  const parts = [];
  let got = 0, last = 0;
  if (r.body?.getReader) {
    const rd = r.body.getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(value); got += value.length;
      const now = performance.now();
      if (now - last > 120) { last = now; setEngine('Downloading converter', fmt(got) + ' of ' + fmt(Math.max(total, got)), Math.min(100, got / total * 100)); }
    }
  } else parts.push(await r.arrayBuffer());
  wasmURL = URL.createObjectURL(new Blob(parts, { type: 'application/wasm' }));
  return wasmURL;
}

async function startFFmpeg() {
  const f = new FFmpeg();
  f.on('log', ({ message }) => onLog(message));
  try {
    await f.load({ coreURL: new URL('./lib/core/ffmpeg-core.js', import.meta.url).href, wasmURL: await getWasm() });
  } catch (e) { f.terminate(); throw e; }
  return f;
}

// FFmpeg can crash on a damaged file, and then fails on every later one. Swap in
// a fresh copy after each video. If that fails (offline), keep the current one.
async function refreshEngine() {
  const old = ff;
  if (!old) return;
  const fresh = await startFFmpeg().catch(() => null);
  if (!fresh) return;
  if (ff !== old) return fresh.terminate();
  old.terminate();
  ff = fresh; loading = null;
}

function engine() {
  if (ff) return Promise.resolve(ff);
  if (!loading) loading = (async () => {
    setEngine('Downloading converter', 'starting…', 0);
    await getWasm();
    setEngine('Starting converter…');
    const f = ff = await startFFmpeg();
    setEngine('Converter ready.', 'Works offline from here.');
    return f;
  })().catch(e => {
    loading = null;
    setEngine('The converter could not start.', (e?.message || String(e)) + ' Try reloading, or use a desktop browser.', null, true);
    throw e;
  });
  return loading;
}

const secs = (h, m, s) => +h * 3600 + +m * 60 + +s;

function onLog(msg) {
  logs.push(msg);
  if (logs.length > 400) logs.shift();
  const it = current;
  if (!it || !it.dur) return;
  const m = /time=\s*(\d+):(\d+):([\d.]+)/.exec(msg);
  if (m) setProg(it, Math.min(99, secs(m[1], m[2], m[3]) / it.dur * 100));
}

function probe(text) {
  const d = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(text);
  const v = /Stream #\S+.*?: Video: (\w+)/.exec(text);
  const a = /Stream #\S+.*?: Audio: (\w+)/.exec(text);
  const res = /Video: .*?, (\d{2,5})x(\d{2,5})/.exec(text);
  return { dur: d ? secs(d[1], d[2], d[3]) : 0, v: v?.[1] || '', a: a?.[1] || '', hz: +(/: Audio: .*?, (\d+) Hz/.exec(text)?.[1] || 0), w: res?.[1], h: res?.[2] };
}

const NAMES = { h263: 'H.263', h264: 'H.264', mpeg4: 'MPEG-4', hevc: 'HEVC', amr_nb: 'AMR', amrnb: 'AMR', amr_wb: 'AMR-WB', amrwb: 'AMR-WB', qcelp: 'QCELP', evrc: 'EVRC', aac: 'AAC', mp3: 'MP3' };
const nice = c => NAMES[c] || c.toUpperCase();

const tpl = $('#item-tpl');
function addFiles(files) {
  const list = [...files];
  if (!list.length) return;
  for (const file of list) {
    const li = tpl.content.firstElementChild.cloneNode(true);
    li.querySelector('.nm').textContent = file.name;
    li.querySelector('.meta').textContent = fmt(file.size);
    const it = { file, li, state: 'wait', dur: 0 };
    li.querySelector('.x').addEventListener('click', () => cancel(it));
    li.querySelector('.save').addEventListener('click', () => save(it));
    $('#list').prepend(li);
    queue.push(it);
  }
  pump();
}

function setStatus(it, text, cls) { const s = it.li.querySelector('.st'); s.textContent = text; s.className = 'st' + (cls ? ' ' + cls : ''); }
function setProg(it, pct) { it.li.querySelector('.bar i').style.width = pct + '%'; }

async function pump() {
  if (running) return;
  running = true;
  try {
    let it;
    while ((it = queue.find(q => q.state === 'wait'))) await convert(it);
  } finally { running = false; }
}

// Phone voice codecs use 20 ms frames, and many phones pack several into each
// 3GP sample. FFmpeg decodes only the first one, which loses most of the sound.
// Rebuild the track as a plain voice file, one frame after another. Real gaps
// become "no data" frames so the sound stays in step with the picture.
// size: bytes in a frame, from its first byte. quiet: frames that hold no speech.
const FRAME = 0.02, MIN_GAP = 0.1;
const ascii = t => new TextEncoder().encode(t);
const amr = (magic, sizes) => ({
  file: 'sound.amr', empty: 0x7c, header: () => ascii(magic),
  size: b => sizes[(b >> 3) & 15], quiet: b => ((b >> 3) & 15) > 8 || (sizes[8] === 6 && ((b >> 3) & 15) === 8)
});
const qcp = (guid, sizes) => ({
  file: 'sound.qcp', empty: 0, header: n => qcpHeader(guid, sizes, n),
  size: b => sizes[b], quiet: b => b === 0 || b === 14
});
const VOICE = {
  amr_nb: amr('#!AMR\n', [13, 14, 16, 18, 20, 21, 27, 32, 6, 1, 1, 1, 1, 1, 1, 1]),
  amr_wb: amr('#!AMR-WB\n', [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 1, 1, 1, 1, 1, 1]),
  qcelp: qcp('416d7f5e15b1d011ba9100805fb4b97e', { 0: 1, 1: 4, 2: 8, 3: 17, 4: 35, 14: 1 }),
  evrc: qcp('8dd489e67690b54691ef736a5100ceb4', { 0: 1, 1: 3, 2: 6, 3: 11, 4: 23, 14: 1 })
};

function qcpHeader(guid, sizes, dataSize) {
  const h = new Uint8Array(194), v = new DataView(h.buffer);
  h.set(ascii('RIFF')); v.setUint32(4, 186 + dataSize, true);
  h.set(ascii('QLCMfmt '), 8); v.setUint32(16, 150, true); h[20] = 1;
  h.set(guid.match(/../g).map(x => parseInt(x, 16)), 22);
  v.setUint16(38, 2, true);
  v.setUint16(120, 13000, true);
  v.setUint16(124, 160, true); v.setUint16(126, 8000, true); v.setUint16(128, 16, true);
  const rates = Object.entries(sizes);
  v.setUint32(130, rates.length, true);
  rates.forEach(([rate, size], i) => { h[134 + 2 * i] = size - 1; h[135 + 2 * i] = rate; });
  h.set(ascii('vrat'), 170); v.setUint32(174, 8, true); v.setUint32(178, 1, true);
  h.set(ascii('data'), 186); v.setUint32(190, dataSize, true);
  return h;
}

// Packet times, lengths (s) and sizes of the first video and audio stream.
async function readPackets(f, inName, info) {
  const maps = [info.v && '0:v:0', info.a && '0:a:0'].filter(Boolean);
  await f.exec(['-hide_banner', '-i', inName, ...maps.flatMap(m => ['-map', m]), '-c', 'copy', '-f', 'framecrc', '-y', 'packets.txt']);
  const streams = maps.map(() => []), unit = [];
  for (const line of (await f.readFile('packets.txt', 'utf8')).split('\n')) {
    const tb = /^#tb (\d+): (\d+)\/(\d+)/.exec(line);
    if (tb) unit[tb[1]] = tb[2] / tb[3];
    if (!line || line[0] === '#') continue;
    const [i, , pts, dur, size] = line.split(',').map(Number);
    streams[i].push({ at: pts * unit[i], dur: dur * unit[i], size });
  }
  return { video: info.v ? streams[0] : [], audio: info.a ? streams.at(-1) : [] };
}

async function unpackVoice(f, inName, voice, packets, dur) {
  if (await f.exec(['-hide_banner', '-i', inName, '-map', '0:a:0', '-c', 'copy', '-f', 'data', '-y', 'packed.bin']) !== 0) throw new Error(lastError());
  const raw = await f.readFile('packed.bin');
  const maxFrames = Math.ceil((dur || 0) / FRAME) + 50;
  const out = [];
  let pos = 0, frames = 0, quiet = 0, missing = 0;
  for (const p of packets) {
    const end = Math.min(pos + p.size, raw.length);
    const gap = p.at - frames * FRAME;
    if (gap >= MIN_GAP) {
      const n = Math.min(Math.round(gap / FRAME), Math.max(0, maxFrames - frames));
      out.push(new Uint8Array(n).fill(voice.empty));
      frames += n; missing += n;
    }
    const start = pos;
    while (pos < end) {
      const len = voice.size(raw[pos]);
      if (!len || pos + len > end) break;
      if (voice.quiet(raw[pos])) { quiet++; if (len === 1) raw[pos] = voice.empty; }
      pos += len; frames++;
    }
    out.push(raw.subarray(start, pos));
    pos = end;
  }
  const size = out.reduce((n, x) => n + x.length, 0);
  await f.writeFile(voice.file, new Uint8Array(await new Blob([voice.header(size), ...out]).arrayBuffer()));
  return { file: voice.file, seconds: (frames - quiet - missing) * FRAME, missing: missing * FRAME };
}

async function convert(it) {
  current = it; it.state = 'run';
  it.li.querySelector('.x').textContent = 'Stop';
  setStatus(it, 'Preparing…');
  const t0 = performance.now();
  const ext = ((/\.[a-z0-9]{1,5}$/i.exec(it.file.name) || ['.3gp'])[0]).toLowerCase();
  const inName = 'in' + ext;
  try {
    const f = await engine();
    if (it.state !== 'run') return;
    setStatus(it, 'Reading…');
    await f.writeFile(inName, new Uint8Array(await it.file.arrayBuffer()));
    logs = [];
    await f.exec(['-hide_banner', '-i', inName]);
    const info = probe(logs.join('\n'));
    if (!info.v && !info.a) throw new Error("This file doesn't look like a video FFmpeg can read.");
    it.dur = info.dur;
    const vcopy = !info.v || info.v === 'h264';
    const packets = await readPackets(f, inName, info);
    const notes = [];
    let voice = null, sound = !!info.a;
    if (VOICE[info.a]) {
      try { voice = await unpackVoice(f, inName, VOICE[info.a], packets.audio, info.dur); }
      catch { if (!info.v) throw new Error('The sound in this file could not be read.'); sound = false; }
    }
    // Always re-encode audio. aresample fills gaps with silence, otherwise
    // players close them up and the sound runs ahead of the picture. astats
    // reports how much sound was really decoded, to catch losses below.
    const command = withSound => {
      const args = ['-hide_banner', '-i', inName, ...(withSound && voice ? ['-i', voice.file] : [])];
      if (info.v) args.push('-map', '0:v:0', ...(vcopy ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-vsync', 'vfr', '-enc_time_base', '-1', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2']));
      if (withSound) args.push('-map', voice ? '1:a:0' : '0:a:0', '-af', 'astats=measure_perchannel=none,aresample=async=1:first_pts=0', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100');
      return [...args, '-movflags', '+faststart', '-y', 'out.mp4'];
    };
    const src = [info.v && nice(info.v), info.a && nice(info.a)].filter(Boolean).join(' + ');
    const dst = [info.v && (vcopy ? nice(info.v) : 'H.264'), sound && 'AAC'].filter(Boolean).join(' + ');
    const how = vcopy ? 'keeping the original picture' : 'converting';
    it.li.querySelector('.meta').textContent = fmt(it.file.size) + (info.w ? ' · ' + info.w + '×' + info.h : '') + ' · ' + src + ' → ' + dst;
    setStatus(it, 'Converting… (' + how + ')');
    setProg(it, 1);
    logs = [];
    let code = await f.exec(command(sound));
    if (code !== 0 && sound && info.v && it.state === 'run') { sound = false; logs = []; code = await f.exec(command(false)); }
    if (code !== 0) throw new Error(lastError() || 'FFmpeg could not convert this file.');
    const data = await f.readFile('out.mp4');
    if (info.a && !sound) notes.push('The sound in this file could not be read, so this MP4 is silent.');
    if (sound) {
      const n = /Number of samples: (\d+)/.exec(logs.join('\n')), hz = info.hz;
      const expected = voice ? voice.seconds : packets.audio.reduce((t, p) => t + p.dur, 0);
      if (voice?.missing || (hz && (n ? n[1] / hz : 0) < expected * 0.95 - 0.1)) notes.push('Part of the sound is missing or damaged in the original. Those moments are silent.');
    }
    if (info.v) {
      const shown = +([...logs.join('\n').matchAll(/frame=\s*(\d+)/g)].at(-1)?.[1] || 0);
      if (shown < packets.video.length * 0.95 - 2) notes.push('Some pictures are damaged in the original and were skipped.');
    }
    it.li.querySelector('.note').textContent = notes.join(' ');
    it.blob = new Blob([data], { type: 'video/mp4' });
    it.url = URL.createObjectURL(it.blob);
    it.state = 'done';
    setProg(it, 100);
    it.li.querySelector('.bar').hidden = true;
    const took = (performance.now() - t0) / 1000;
    setStatus(it, 'Done in ' + (took < 10 ? took.toFixed(1) : Math.round(took)) + ' s · ' + fmt(it.blob.size), 'ok');
    const out = it.li.querySelector('.out');
    out.querySelector('video').src = it.url;
    out.hidden = false;
    it.li.querySelector('.x').textContent = 'Remove';
  } catch (e) {
    if (it.state === 'cancel') return;
    it.state = 'fail';
    setStatus(it, 'Failed', 'bad');
    const msg = e?.message || String(e);
    it.li.querySelector('.meta').textContent = /RuntimeError|Aborted|FS error/i.test(msg) ? 'This file is damaged, or it is not a video.' : msg;
    it.li.querySelector('.x').textContent = 'Remove';
  } finally {
    current = null;
    await refreshEngine();
  }
}

function lastError() {
  const bad = logs.filter(l => /error|invalid|not supported|could not|unknown/i.test(l));
  return bad.slice(-2).join(' ').slice(0, 300);
}

function cancel(it) {
  if (it.state === 'run') {
    it.state = 'cancel';
    if (ff) { try { ff.terminate(); } catch {} ff = null; loading = null; }
    setEngine('Stopped.', 'The converter restarts for the next video.');
  }
  it.state = 'cancel';
  if (it.url) URL.revokeObjectURL(it.url);
  it.li.remove();
  const i = queue.indexOf(it);
  if (i > -1) queue.splice(i, 1);
}

function save(it) {
  const a = document.createElement('a');
  a.href = it.url;
  a.download = it.file.name.replace(/\.[^.]+$/, '') + '.mp4';
  document.body.append(a); a.click(); a.remove();
}

const input = $('#file');
$('#choose').addEventListener('click', () => input.click());
input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });

const drop = $('#drop');
for (const t of ['dragenter', 'dragover']) drop.addEventListener(t, e => { e.preventDefault(); drop.classList.add('over'); });
for (const t of ['dragleave', 'drop']) drop.addEventListener(t, () => drop.classList.remove('over'));
drop.addEventListener('drop', e => { e.preventDefault(); addFiles(e.dataTransfer?.files || []); });
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); if (!drop.contains(e.target)) addFiles(e.dataTransfer?.files || []); });

for (const b of document.querySelectorAll('.q button')) b.addEventListener('click', () => {
  crf = +b.dataset.crf;
  for (const o of document.querySelectorAll('.q button')) o.setAttribute('aria-pressed', o === b ? 'true' : 'false');
});
