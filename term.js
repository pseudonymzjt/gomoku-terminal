// Streams the exported review logs into a terminal-looking pane.
// Static site: no server, so "live" means a replayed tail plus a periodic
// refetch of a snapshot that the publish script updates.

const out = document.getElementById('out');
const tabs = document.getElementById('tabs');
const cmdLine = document.getElementById('cmd');
const meta = document.getElementById('meta');
const followBtn = document.getElementById('follow');
const replayBtn = document.getElementById('replay');
const caret = document.getElementById('caret');
const screen = document.getElementById('screen');

const LINE_DELAY_MS = 6;      // replay pacing
const CHUNK = 6;              // lines appended per tick

let manifest = [];
let current = null;
let timer = null;
let follow = true;
let pending = [];

const CLASSIFY = [
  [/\b(FAIL|FAILED|error|Error|ERROR|mismatch|MISMATCH)\b/, 'err'],
  [/\b(H0 accepted|no improvement|rejected)\b/, 'err'],
  [/\b(H1 accepted|improvement|SPRT decision: H1)\b/, 'ok'],
  [/\b(warn|WARN|budget hit|timeout|inconclusive)\b/, 'warn'],
  [/\b(SPRT decision|pairs=|score=|elo=)\b/, 'info'],
];

function classify(text) {
  for (const [re, cls] of CLASSIFY) {
    if (re.test(text)) return cls;
  }
  return '';
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function atBottom() {
  return screen.scrollHeight - screen.scrollTop - screen.clientHeight < 24;
}

function scrollIfNeeded() {
  if (follow) screen.scrollTop = screen.scrollHeight;
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  caret.hidden = true;
}

function pump() {
  if (!pending.length) {
    stop();
    return;
  }
  const frag = document.createDocumentFragment();
  for (let i = 0; i < CHUNK && pending.length; i++) {
    const text = pending.shift();
    const cls = classify(text);
    const line = el('span', 'line' + (cls ? ' ' + cls : ''), text);
    line.appendChild(document.createTextNode('\n'));
    frag.appendChild(line);
  }
  out.appendChild(frag);
  scrollIfNeeded();
  meta.textContent = `${pending.length} lines queued`;
}

async function show(name) {
  stop();
  current = name;
  for (const b of tabs.children) {
    b.setAttribute('aria-selected', String(b.dataset.name === name));
  }
  const entry = manifest.find((m) => m.name === name) || {};
  cmdLine.textContent = entry.cmd || `$ cat ${name}`;
  out.textContent = '';
  caret.hidden = false;
  screen.scrollTop = 0;
  meta.textContent = 'loading…';
  let text = '';
  try {
    const res = await fetch(`logs/${name}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status);
    text = await res.text();
  } catch (err) {
    out.appendChild(el('span', 'line err', `cannot fetch logs/${name}: ${err.message}\n`));
    caret.hidden = true;
    return;
  }
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  pending = lines;
  const bytes = new Blob([text]).size;
  meta.textContent = `${lines.length} lines · ${(bytes / 1024).toFixed(1)} KiB`;
  timer = setInterval(pump, LINE_DELAY_MS);
  if (!follow) return;
  history.replaceState(null, '', `#${name}`);
}

async function load() {
  try {
    const res = await fetch(`logs/manifest.json?t=${Date.now()}`, { cache: 'no-store' });
    manifest = await res.json();
  } catch {
    manifest = [];
  }
  tabs.textContent = '';
  for (const entry of manifest) {
    const b = el('button', null, entry.label || entry.name);
    b.dataset.name = entry.name;
    b.title = entry.cmd || entry.name;
    b.addEventListener('click', () => show(entry.name));
    tabs.appendChild(b);
  }
  const wanted = location.hash.slice(1);
  const first = manifest.find((m) => m.name === wanted) || manifest[0];
  if (first) show(first.name);
}

followBtn.addEventListener('click', () => {
  follow = !follow;
  followBtn.classList.toggle('on', follow);
  if (follow) scrollIfNeeded();
});

replayBtn.addEventListener('click', () => current && show(current));

screen.addEventListener('scroll', () => {
  // Scrolling up pauses following, scrolling back to the bottom resumes it.
  const bottom = atBottom();
  if (!bottom && follow) {
    follow = false;
    followBtn.classList.remove('on');
  } else if (bottom && !follow) {
    follow = true;
    followBtn.classList.add('on');
  }
});

load();
