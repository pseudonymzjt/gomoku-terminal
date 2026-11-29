// Terminal-style gomoku front end. The engine is C compiled to WebAssembly and
// runs in a worker (see worker.js), so long searches do not freeze the page.
//
// Commands: h8 · new [level] [ms] · level [1-10] · time [ms] ·
//           play black|white|both · undo · board · moves · history · save · help
(function () {
  const out = document.getElementById('out');
  const form = document.getElementById('form');
  const input = document.getElementById('line');
  const stateEl = document.getElementById('state');
  const metaEl = document.getElementById('meta');
  const screen = document.getElementById('screen');
  const saveButton = document.getElementById('save');

  const LEVEL = 10;
  const TIME_MS = 10000;
  const STATE = ['ongoing', 'black wins', 'white wins', 'draw', 'forbidden'];
  const STORAGE_KEY = 'gomoku.web.history.v1';
  const SETTINGS_KEY = 'gomoku.web.settings.v1';
  const MAX_GAMES = 100;
  const MIN_TIME_MS = 50;
  const MAX_TIME_MS = 60000;

  let worker = null;
  let ready = false;
  let thinking = false;
  let mode = 1;
  let level = LEVEL;
  let timeMs = TIME_MS;
  let defaultLevel = LEVEL;
  let defaultTimeMs = TIME_MS;
  let history = [];
  let histPos = -1;
  let lastSnap = null;
  let savedGames = [];
  let activeRecord = null;
  let storageWarningShown = false;
  let openingThinkRequested = false;

  function readStoredGames() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      savedGames = Array.isArray(saved.games) ? saved.games.slice(-MAX_GAMES) : [];
      // A reload ends the live engine session. Preserve its last visible game
      // as a record before the new worker starts a fresh board.
      if (saved.current && saved.current.count > 0) savedGames.push(saved.current);
      savedGames = savedGames.slice(-MAX_GAMES);
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ games: savedGames, current: null }));
    } catch (_) {
      savedGames = [];
    }
  }

  function readSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      if (Number.isInteger(saved.level) && saved.level >= 1 && saved.level <= 10) {
        defaultLevel = saved.level;
      }
      if (Number.isInteger(saved.timeMs) && saved.timeMs >= MIN_TIME_MS && saved.timeMs <= MAX_TIME_MS) {
        defaultTimeMs = saved.timeMs;
      }
    } catch (_) {
      // Keep built-in defaults when browser storage is unavailable or invalid.
    }
    level = defaultLevel;
    timeMs = defaultTimeMs;
  }

  function persistSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ level: defaultLevel, timeMs: defaultTimeMs }));
    } catch (_) {
      if (!storageWarningShown) {
        storageWarningShown = true;
        echo('browser storage is unavailable; defaults will reset when this page is closed', 'warn');
      }
    }
  }

  function persistHistory() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        games: savedGames.slice(-MAX_GAMES),
        current: activeRecord,
      }));
    } catch (_) {
      if (!storageWarningShown) {
        storageWarningShown = true;
        echo('browser storage is unavailable; records will last until this page is closed', 'warn');
      }
    }
  }

  function archiveCurrent() {
    if (!activeRecord) return;
    if (activeRecord.count) {
      const prior = savedGames.findIndex(function (game) { return game.id === activeRecord.id; });
      if (prior >= 0) savedGames.splice(prior, 1);
      savedGames.push(activeRecord);
      savedGames = savedGames.slice(-MAX_GAMES);
    }
    activeRecord = null;
    persistHistory();
  }

  function updateRecord(snap) {
    if (!activeRecord) {
      activeRecord = {
        id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        date: new Date().toISOString(),
      };
    }
    Object.assign(activeRecord, {
      level: snap.level,
      time: snap.time,
      count: snap.count,
      state: snap.state,
      side: snap.side,
      board: snap.board,
      moves: snap.moves,
    });
    persistHistory();
  }

  function allGames() {
    return savedGames.concat(activeRecord && activeRecord.count ? [activeRecord] : []);
  }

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
    updateRecord(snap);
    saveButton.textContent = '导出历史 (' + allGames().length + ')';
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

  function recordText(game, index) {
    return [
      'game ' + (index + 1) + ' · ' + game.date,
      'level ' + game.level + ', ' + game.time + ' ms/move, ' + game.count + ' moves',
      'result: ' + (STATE[game.state] || game.state),
      '', game.board, '', game.moves,
    ].join('\n');
  }

  function exportHistory(format) {
    const games = allGames();
    if (!games.length) { echo('no games to export yet', 'warn'); return; }
    const name = 'gomoku-history-' + stamp() + (format === 'txt' ? '.txt' : '.sgf');
    const content = format === 'txt'
      ? games.map(recordText).join('\n\n' + '='.repeat(48) + '\n\n') + '\n'
      : games.map(sgfText).join('\n');
    download(name, content, format === 'txt' ? 'text/plain' : 'application/x-go-sgf');
    echo('exported ' + games.length + ' game(s) to ' + name, 'ok');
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
      '  new [lvl] [ms]  new game; omitted values use your saved defaults',
      '  level [1-10]    show or change default level (saved in this browser)',
      '  time [ms]       show or change default time, ' + MIN_TIME_MS + '-' + MAX_TIME_MS + ' ms/move',
      '  play black      you play X (first move); engine answers as O',
      '  play white      engine opens as X',
      '  play both       two humans, no engine',
      '  undo            take back two moves',
      '  save [sgf|txt]  download this game; SGF by default',
      '  save all [sgf|txt]  download every saved game',
      '  history         list games saved in this browser',
      '  board, moves    print the current board and move list',
      '  clear           wipe the screen (keeps the game)',
      '  help',
      '',
      'threads: one search thread per game. The Web Worker keeps the page responsive;',
      'it does not make a single search multithreaded. GitHub Pages cannot set the',
      'COOP/COEP headers required by SharedArrayBuffer/pthreads. Multi-game parallel',
      'play can use independent workers, but this page currently runs one game at a time.',
      'history is kept in this browser (up to ' + MAX_GAMES + ' games) and can be exported.',
    ].join('\n'), 'dim');
  }

  function startGame(side) {
    archiveCurrent();
    out.textContent = '';
    thinking = side === 2;
    openingThinkRequested = false;
    if (thinking) stateEl.textContent = 'engine opening… (level ' + level + ', ' + timeMs + ' ms)';
    send({ t: 'new', level: level, ms: timeMs, side: side });
  }

  function parseInteger(value) {
    return /^\d+$/.test(value || '') ? Number(value) : NaN;
  }

  function run(raw) {
    const text = raw.trim();
    if (!text) { send({ t: 'board' }); return; }
    const [cmd, ...args] = text.split(/\s+/);
    const c = cmd.toLowerCase();

    if (c === 'help' || c === '?') return help();
    if (c === 'clear') { out.textContent = ''; return; }
    if (c === 'board' || c === 'moves') {
      send({ t: 'board' });
      return;
    }
    if (c === 'history') {
      const games = allGames();
      if (!games.length) { echo('no saved games yet; finish a move, then start another game', 'dim'); return; }
      echo('saved games: ' + games.length, 'info');
      games.forEach(function (game, index) {
        echo('  ' + (index + 1) + '. ' + game.date + ' · ' + game.count + ' moves · ' +
          (STATE[game.state] || game.state) + ' · level ' + game.level, 'dim');
      });
      return;
    }
    if (c === 'level') {
      if (!args.length) {
        echo('default level: ' + defaultLevel, 'info');
        return;
      }
      const value = parseInteger(args[0]);
      if (!Number.isInteger(value) || value < 1 || value > 10 || args.length > 1) {
        echo('usage: level [1-10]', 'warn');
        return;
      }
      defaultLevel = value;
      persistSettings();
      echo('default level set to ' + defaultLevel + '; it applies to new games', 'ok');
      return;
    }
    if (c === 'time' || c === 'timelimit') {
      if (!args.length) {
        echo('default time: ' + defaultTimeMs + ' ms/move', 'info');
        return;
      }
      const value = parseInteger(args[0]);
      if (!Number.isInteger(value) || value < MIN_TIME_MS || value > MAX_TIME_MS || args.length > 1) {
        echo('usage: time [' + MIN_TIME_MS + '-' + MAX_TIME_MS + ' ms]', 'warn');
        return;
      }
      defaultTimeMs = value;
      persistSettings();
      echo('default time set to ' + defaultTimeMs + ' ms/move; it applies to new games', 'ok');
      return;
    }
    if (c === 'new') {
      const nextLevel = args[0] == null ? defaultLevel : parseInteger(args[0]);
      const nextTime = args[1] == null ? defaultTimeMs : parseInteger(args[1]);
      if (args.length > 2 || !Number.isInteger(nextLevel) || nextLevel < 1 || nextLevel > 10 ||
          !Number.isInteger(nextTime) || nextTime < MIN_TIME_MS || nextTime > MAX_TIME_MS) {
        echo('usage: new [level 1-10] [time ' + MIN_TIME_MS + '-' + MAX_TIME_MS + ' ms]', 'warn');
        return;
      }
      level = nextLevel;
      timeMs = nextTime;
      startGame(mode);
      return;
    }
    if (c === 'play' || c === 'side') {
      const who = (args[0] || '').toLowerCase();
      const side = who === 'black' || who === 'x' ? 1
        : who === 'white' || who === 'o' ? 2
        : who === 'both' || who === 'hh' ? 0 : null;
      if (side === null) { echo('usage: play black|white|both', 'warn'); return; }
      level = defaultLevel;
      timeMs = defaultTimeMs;
      startGame(side);
      return;
    }
    if (c === 'undo') { send({ t: 'undo' }); return; }
    if (c === 'save' || c === 'export') {
      if ((args[0] || '').toLowerCase() === 'all') {
        exportHistory((args[1] || 'sgf').toLowerCase());
      } else {
        exportGame((args[0] || 'sgf').toLowerCase());
      }
      return;
    }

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

  document.querySelectorAll('[data-command]').forEach(function (button) {
    button.addEventListener('click', function () {
      input.value = button.dataset.command;
      form.requestSubmit();
      input.focus();
    });
  });
  saveButton.addEventListener('click', function () { exportHistory('sgf'); });

  readSettings();
  readStoredGames();
  saveButton.textContent = '导出历史 (' + savedGames.length + ')';

  // Worker
  try {
    worker = new Worker('worker.js?v=2');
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
    if (m.t === 'snapshot') {
      lastSnap = m;
      updateRecord(m);
      saveButton.textContent = '导出历史 (' + allGames().length + ')';
      return;
    }
    if (m.t === 'state') {
      if (m.state === 0 && m.side === 2 && m.count === 0 && !openingThinkRequested) {
        // If a worker only initialized the board, explicitly request black's
        // opening move before accepting input from the human playing white.
        openingThinkRequested = true;
        thinking = true;
        stateEl.textContent = 'engine opening… (level ' + level + ', ' + timeMs + ' ms)';
        send({ t: 'think' });
        return;
      }
      thinking = false;
      const aiMoved = lastSnap && m.count > lastSnap.count && m.lastDepth > 0;
      if (aiMoved) out.textContent = '';
      echo(m.message, m.state === 0 ? 'ok' : 'ok');
      showBoard(m);
      render(m);
      if (m.state === 0 && m.side === 2 && m.count === 0 && openingThinkRequested) {
        stateEl.textContent = 'engine did not move · type new to retry';
      }
      if (m.state !== 0) echo('game over: ' + (STATE[m.state] || m.state), 'ok');
      input.focus();
    }
  };

  echo('booting gomoku.wasm …', 'dim');
})();
