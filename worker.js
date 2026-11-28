// Runs the wasm engine off the UI thread so a 10 s search does not freeze the
// page.  Protocol: the page posts {t:'new'|'move'|'think'|'undo', ...} and the
// worker answers with a snapshot of the game after the action.


let api = null;
let ready = false;
const queue = [];

function build(m) {
  return {
    newGame: m.cwrap('gw_new', null, ['number', 'number', 'number']),
    place: m.cwrap('gw_place', 'number', ['number', 'number']),
    think: m.cwrap('gw_think', 'number', []),
    undo: m.cwrap('gw_undo', 'number', []),
    count: m.cwrap('gw_count', 'number', []),
    state: m.cwrap('gw_state', 'number', []),
    side: m.cwrap('gw_side', 'number', []),
    level: m.cwrap('gw_level', 'number', []),
    time: m.cwrap('gw_time', 'number', []),
    lastEval: m.cwrap('gw_last_eval', 'number', []),
    lastDepth: m.cwrap('gw_last_depth', 'number', []),
    lastMs: m.cwrap('gw_last_ms', 'number', []),
    message: m.cwrap('gw_message', 'string', []),
    boardText: m.cwrap('gw_board_text', 'number', ['number', 'number']),
    movesText: m.cwrap('gw_moves_text', 'number', ['number', 'number']),
  };
}

function snapshot() {
  const buf = api.malloc(2048);
  api.boardText(buf, 1024);
  const board = api.utf8(buf).replace(/\r/g, '');
  api.movesText(buf, 2048);
  const moves = api.utf8(buf).replace(/\r/g, '');
  api.free(buf);
  return {
    t: 'state',
    board,
    moves,
    state: api.state(),
    count: api.count(),
    side: api.side(),
    level: api.level(),
    time: api.time(),
    lastEval: api.lastEval(),
    lastDepth: api.lastDepth(),
    lastMs: api.lastMs(),
    message: api.message(),
  };
}

function aiToMove() {
  const mode = api.side();
  if (api.state() !== 0) return false;
  if (mode === 0) return false;
  return (api.count() % 2 === 0 ? 1 : 2) !== mode;
}

function handle(msg) {
  switch (msg.t) {
    case 'new':
      api.newGame(msg.level || 10, msg.ms || 10000, msg.side == null ? 1 : msg.side);
      if (aiToMove()) {
        // If the human chose white, the engine is black and must open the game.
        self.postMessage(Object.assign(snapshot(), { t: 'snapshot' }));
        api.think();
      }
      break;
    case 'move': {
      const rc = api.place(msg.row, msg.col);
      if (rc !== 0) break;
      if (aiToMove()) {
        // Persist the human move immediately; a long search should not make
        // the exported history lag behind the board while the engine thinks.
        self.postMessage(Object.assign(snapshot(), { t: 'snapshot' }));
        api.think();
      }
      break;
    }
    case 'think':
      if (aiToMove()) api.think();
      break;
    case 'undo':
      api.undo();
      break;
  }
  self.postMessage(snapshot());
}

function flush() {
  while (ready && queue.length) handle(queue.shift());
}

async function boot() {
  importScripts('engine.js');
  const m = await createGomoku({});
  m.cwrap('gw_set_threads', null, ['number'])(1);
  return { m: m, threads: 1 };
}

boot().then((out) => {
  api = build(out.m);
  api.utf8 = out.m.UTF8ToString;
  api.malloc = out.m._malloc;
  api.free = out.m._free;
  ready = true;
  self.postMessage({ t: 'ready', threads: out.threads });
  flush();
}).catch((err) => {
  self.postMessage({ t: 'error', message: String(err) });
});

self.onmessage = (e) => {
  if (ready) handle(e.data);
  else queue.push(e.data);
};
