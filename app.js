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

function engine() {
  if (ff) return Promise.resolve(ff);
  if (!loading) loading = (async () => {
    setEngine('Downloading converter', 'starting…', 0);
    const w = await getWasm();
    setEngine('Starting converter…');
    const f = new FFmpeg();
    f.on('log', ({ message }) => onLog(message));
    await f.load({ coreURL: new URL('./lib/core/ffmpeg-core.js', import.meta.url).href, wasmURL: w });
    ff = f;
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
  return { dur: d ? secs(d[1], d[2], d[3]) : 0, v: v?.[1] || '', a: a?.[1] || '', w: res?.[1], h: res?.[2] };
}

const NAMES = { h263: 'H.263', h264: 'H.264', mpeg4: 'MPEG-4', hevc: 'HEVC', amr_nb: 'AMR', amrnb: 'AMR', amr_wb: 'AMR-WB', amrwb: 'AMR-WB', aac: 'AAC', mp3: 'MP3' };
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

// Many phones pack several 20 ms AMR frames into each 3GP sample, but FFmpeg
// decodes only the first one, which loses most of the sound. Rebuild the track
// as a plain .amr file, one frame after another. Real gaps in the recording
// become "no data" frames so the sound stays in step with the picture.
const AMR = {
  amr_nb: { magic: '#!AMR\n', sizes: [13, 14, 16, 18, 20, 21, 27, 32, 6, 1, 1, 1, 1, 1, 1, 1] },
  amr_wb: { magic: '#!AMR-WB\n', sizes: [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 1, 1, 1, 1, 1, 1] }
};
const FRAME = 0.02, MIN_GAP = 0.1, NO_DATA = 0x7c;

async function unpackAmr(f, inName, codec, dur) {
  const { magic, sizes } = AMR[codec];
  const code = await f.exec(['-hide_banner', '-i', inName,
    '-map', '0:a:0', '-c', 'copy', '-f', 'amr', '-y', 'packed.amr',
    '-map', '0:a:0', '-c', 'copy', '-f', 'framecrc', '-y', 'packets.txt']);
  if (code !== 0) throw new Error(lastError() || 'Could not read the sound in this file.');
  const raw = await f.readFile('packed.amr');
  const table = await f.readFile('packets.txt', 'utf8');
  const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(table);
  const unit = tb ? tb[1] / tb[2] : 1 / 8000;
  const maxFrames = Math.ceil((dur || 0) / FRAME) + 50;
  const out = [new TextEncoder().encode(magic)];
  let pos = magic.length, frames = 0;
  for (const line of table.split('\n')) {
    if (!line || line[0] === '#') continue;
    const [, , pts, , size] = line.split(',').map(Number);
    const end = Math.min(pos + size, raw.length);
    const gap = pts * unit - frames * FRAME;
    if (gap >= MIN_GAP) {
      const n = Math.min(Math.round(gap / FRAME), Math.max(0, maxFrames - frames));
      out.push(new Uint8Array(n).fill(NO_DATA));
      frames += n;
    }
    const start = pos;
    while (pos < end) {
      const len = sizes[(raw[pos] >> 3) & 15];
      if (pos + len > end) break;
      pos += len; frames++;
    }
    out.push(raw.subarray(start, pos));
    pos = end;
  }
  await f.writeFile('sound.amr', new Uint8Array(await new Blob(out).arrayBuffer()));
  return 'sound.amr';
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
    const amr = AMR[info.a] ? await unpackAmr(f, inName, info.a, info.dur) : null;
    const args = ['-hide_banner', '-i', inName, ...(amr ? ['-i', amr] : []), '-map', '0:v:0?', '-map', amr ? '1:a:0' : '0:a:0?'];
    if (info.v) args.push(...(vcopy ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-vsync', 'vfr', '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2']));
    // Always re-encode audio: old phones leave gaps in the track, and players
    // close them up, so sound runs ahead of the picture and ends early.
    // aresample fills the gaps with silence to keep the original timing.
    if (info.a) args.push('-af', 'aresample=async=1:first_pts=0', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100');
    args.push('-movflags', '+faststart', '-y', 'out.mp4');
    const src = [info.v && nice(info.v), info.a && nice(info.a)].filter(Boolean).join(' + ');
    const dst = [info.v && (vcopy ? nice(info.v) : 'H.264'), info.a && 'AAC'].filter(Boolean).join(' + ');
    const how = vcopy ? 'keeping the original picture' : 'converting';
    it.li.querySelector('.meta').textContent = fmt(it.file.size) + (info.w ? ' · ' + info.w + '×' + info.h : '') + ' · ' + src + ' → ' + dst;
    setStatus(it, 'Converting… (' + how + ')');
    setProg(it, 1);
    logs = [];
    const code = await f.exec(args);
    if (code !== 0) throw new Error(lastError() || 'FFmpeg could not convert this file.');
    const data = await f.readFile('out.mp4');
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
    it.li.querySelector('.meta').textContent = e?.message || String(e);
    it.li.querySelector('.x').textContent = 'Remove';
  } finally {
    current = null;
    if (ff) { for (const n of [inName, 'packed.amr', 'packets.txt', 'sound.amr', 'out.mp4']) await ff.deleteFile(n).catch(() => {}); }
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
