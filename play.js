// Terminal-style gomoku front end. The engine is C compiled to WebAssembly and
// runs in a worker (see worker.js), so long searches do not freeze the page.
//
// Commands: h8 · new [level] [ms] · play black|white|both · undo · board ·
//           moves · help · clear
(function () {
  const out = document.getElementById('out');
  const form = document.getElementById('form');
  const input = document.getElementById('line');
  const stateEl = document.getElementById('state');
  const metaEl = document.getElementById('meta');
  const screen = document.getElementById('screen');

  const LEVEL = 10;
  const TIME_MS = 10000;
  const STATE = ['ongoing', 'black wins', 'white wins', 'draw', 'forbidden'];

  let worker = null;
  let ready = false;
  let thinking = false;
  let mode = 1;
  let level = LEVEL;
  let timeMs = TIME_MS;
  let history = [];
  let histPos = -1;
  let lastSnap = null;

  function echo(text, cls) {
    const s = document.createElement('span');
    s.className = 'line ' + (cls || '');
    s.textContent = text.replace(/\r/g, '') + '\n';
    out.appendChild(s);
    if (follow()) screen.scrollTop = screen.scrollHeight;
  }

  function follow() {
    return screen.scrollHeight - screen.scrollTop - screen.clientHeight < 40;
  }

  function send(msg) {
    if (!worker) { echo('engine still loading…', 'warn'); return; }
    worker.postMessage(msg);
  }

  function render(snap) {
    if (!snap) return;
    thinking = false;
    lastSnap = snap;
    stateEl.textContent = snap.state === 0
      ? 'playing · ' + (snap.count % 2 === 0 ? 'X' : 'O') + ' to move'
      : 'game over · ' + (STATE[snap.state] || snap.state);
    metaEl.textContent = snap.count + ' moves' +
      (snap.lastDepth ? ' · last ' + (snap.lastEval > 0 ? '+' : '') + snap.lastEval +
        ' d' + snap.lastDepth + ' · ' + snap.lastMs + ' ms' : '');
    mode = snap.side;
    level = snap.level;
    timeMs = snap.time;
  }

  function showBoard(snap) {
    echo(snap.board, 'info');
    echo(snap.moves, 'dim');
  }

  function sgfText(snap) {
    const tokens = snap.moves.replace(/^moves:\s*/, '').trim().split(/\s+/).filter(Boolean);
    const body = tokens.map(function (t) {
      const color = t[0].toUpperCase();
      const col = t[1].toUpperCase().charCodeAt(0) - 65;
      const row = 15 - parseInt(t.slice(2), 10);
      return ';' + (color === 'X' ? 'B' : 'W') + '[' +
        String.fromCharCode(97 + col) + String.fromCharCode(97 + row) + ']';
    }).join('');
    const res = snap.state === 1 ? 'B+' : snap.state === 2 ? 'W+' : snap.state === 3 ? '0' : '?';
    const comment = snap.board.replace(/\]/g, ')');
    return '(;GM[1]FF[4]CA[UTF-8]AP[gomoku-wasm]SZ[15]RU[Renju]PB[You]PW[engine L' +
      snap.level + ' ' + snap.time + 'ms]RE[' + res + ']C[' + comment + ']' + body + ')';
  }

  function textRecord(snap) {
    return [
      'gomoku record',
      'level ' + snap.level + ', ' + snap.time + ' ms/move, ' + snap.count + ' moves',
      'result: ' + (STATE[snap.state] || snap.state),
      '',
      snap.board,
      '',
      snap.moves,
    ].join('\n') + '\n';
  }

  function download(name, text, mime) {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }

  function stamp() {
    const d = new Date();
    const p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function exportGame(format) {
    if (!lastSnap || !lastSnap.count) { echo('nothing to export yet', 'warn'); return; }
    if (format === 'txt') {
      const name = 'gomoku-' + stamp() + '.txt';
      download(name, textRecord(lastSnap), 'text/plain');
      echo('exported ' + name, 'ok');
    } else {
      const name = 'gomoku-' + stamp() + '.sgf';
      download(name, sgfText(lastSnap), 'application/x-go-sgf');
      echo('exported ' + name + ' (SGF, Renju, includes the board as a comment)', 'ok');
    }
  }

  function parseMove(text) {
    let m = /^([a-oA-O])\s*([0-9]{1,2})$/.exec(text);
    if (m) return { col: m[1].toUpperCase().charCodeAt(0) - 65, row: 15 - parseInt(m[2], 10) };
    m = /^([0-9]{1,2})\s*([a-oA-O])$/.exec(text);
    if (m) return { col: m[2].toUpperCase().charCodeAt(0) - 65, row: 15 - parseInt(m[1], 10) };
    return null;
  }

  function help() {
    echo([
      'commands',
      '  h8              play column h, row 8 (columns a-o, rows 1-15 from the bottom)',
      '  new [lvl] [ms]  new game; default level ' + LEVEL + ', ' + TIME_MS + ' ms/move',
      '  play black      you play X (first move); engine answers as O',
      '  play white      engine opens as X',
      '  play both       two humans, no engine',
      '  undo            take back two moves',
      '  save [sgf|txt]  download the game record (SGF by default)',
      '  board, moves    redraw the board or the move list',
      '  clear           wipe the screen (keeps the game)',
      '  help',
      '',
      'this build runs single-threaded: GitHub Pages cannot send the COOP/COEP',
      'headers that SharedArrayBuffer (and therefore pthreads) needs.',
    ].join('\n'), 'dim');
  }

  function startGame(side) {
    out.textContent = '';
    send({ t: 'new', level: level, ms: timeMs, side: side });
  }

  function run(raw) {
    const text = raw.trim();
    if (!text) { send({ t: 'board' }); return; }
    const [cmd, ...args] = text.split(/\s+/);
    const c = cmd.toLowerCase();

    if (c === 'help' || c === '?') return help();
    if (c === 'clear') { out.textContent = ''; return; }
    if (c === 'board' || c === 'moves') {
      echo('(the board is printed after every move)', 'dim');
      return;
    }
    if (c === 'new') {
      level = parseInt(args[0], 10) || LEVEL;
      timeMs = parseInt(args[1], 10) || TIME_MS;
      startGame(mode);
      return;
    }
    if (c === 'play' || c === 'side') {
      const who = (args[0] || '').toLowerCase();
      const side = who === 'black' || who === 'x' ? 1
        : who === 'white' || who === 'o' ? 2
        : who === 'both' || who === 'hh' ? 0 : null;
      if (side === null) { echo('usage: play black|white|both', 'warn'); return; }
      startGame(side);
      return;
    }
    if (c === 'undo') { send({ t: 'undo' }); return; }
    if (c === 'save' || c === 'export') { exportGame((args[0] || 'sgf').toLowerCase()); return; }

    const mv = parseMove(text);
    if (!mv) { echo('unknown command: ' + text + '  (try help)', 'warn'); return; }
    if (mv.row < 0 || mv.row > 14 || mv.col < 0 || mv.col > 14) {
      echo('off the board: columns a-o, rows 1-15', 'warn');
      return;
    }
    if (thinking) { echo('the engine is still thinking', 'warn'); return; }
    thinking = true;
    echo('> ' + text, 'dim');
    send({ t: 'move', row: mv.row, col: mv.col });
    stateEl.textContent = 'engine thinking… (level ' + level + ', ' + timeMs + ' ms)';
  }

  input.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      histPos = Math.max(0, (histPos < 0 ? history.length : histPos) - 1);
      input.value = history[histPos] || '';
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (history.length) {
        histPos = Math.min(history.length, histPos + 1);
        input.value = history[histPos] || '';
      }
    }
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    const text = input.value;
    input.value = '';
    histPos = -1;
    if (text.trim()) { history.push(text.trim()); if (history.length > 100) history.shift(); }
    try { run(text); } catch (err) { echo('error: ' + err.message, 'err'); }
  });

  // Worker
  try {
    worker = new Worker('worker.js');
  } catch (err) {
    echo('cannot start the engine worker: ' + err.message, 'err');
    return;
  }
  worker.onmessage = function (e) {
    const m = e.data;
    if (m.t === 'ready') {
      ready = true;
      out.textContent = '';
      echo('gomoku.wasm ready — you are X (black), level ' + level + ', ' + timeMs + ' ms/move', 'ok');
      echo('type h8 to play, or help for the command list', 'dim');
      send({ t: 'new', level: level, ms: timeMs, side: 1 });
      return;
    }
    if (m.t === 'warn') { echo(m.message, 'warn'); return; }
    if (m.t === 'error') { echo('engine failed to load: ' + m.message, 'err'); return; }
    if (m.t === 'state') {
      thinking = false;
      echo(m.message, m.state === 0 ? 'ok' : 'ok');
      showBoard(m);
      render(m);
      if (m.state !== 0) echo('game over: ' + (STATE[m.state] || m.state), 'ok');
      input.focus();
    }
  };

  echo('booting gomoku.wasm …', 'dim');
})();
