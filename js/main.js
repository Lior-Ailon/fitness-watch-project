(function (HR) {
  const params = new URLSearchParams(location.search);
  const STORE = 'hr.board.v2', OLD_STORE = 'hr.board.v1';

  const store = {
    load() {
      try { return JSON.parse(localStorage.getItem(STORE)) || JSON.parse(localStorage.getItem(OLD_STORE)) || {}; }
      catch (e) { return {}; }
    },
    save(obj) { try { localStorage.setItem(STORE, JSON.stringify(obj)); } catch (e) { /* storage unavailable */ } }
  };

  const saved = store.load();
  // Demo roster: saved profile edits (name / age / weight / present) merged onto the defaults.
  let roster = HR.ROSTER.map(p => ({ ...p, ...((saved.roster || []).find(s => s.id === p.id) || {}) }));
  const nParam = parseInt(params.get('n'), 10);
  if (nParam) roster.forEach((p, i) => { p.present = i < nParam; });

  // Real board: the people of this studio and the watch each one wore last time.
  let people = Array.isArray(saved.people) ? saved.people.map(p => ({ ...p })) : [];

  let speed = parseInt(params.get('speed'), 10) || saved.speed || 1;
  let layout = saved.layout || 'ref';
  // 'personal' = every trainee has a watch of their own, remembered for the next workout.
  // 'studio'   = the studio owns numbered bracelets, and who wears which one is chosen for each workout.
  let equip = saved.equip === 'studio' ? 'studio' : 'personal';
  /** Studio bracelets by Bluetooth device id: { id, label, deviceName }. The label sticks to the id. */
  // Rooms of the studio. Every workout belongs to one room; several rooms can be training at the same time.
  const DEFAULT_ROOMS = [['aerobic', 'אירובי'], ['pilates', 'פילאטיס'], ['spinning', 'ספינינג'], ['crossfit', 'קרוספיט']];
  let rooms = Array.isArray(saved.rooms) && saved.rooms.length
    ? saved.rooms.filter(r => r && r.id && r.name).map(r => ({ id: String(r.id), name: String(r.name) }))
    : DEFAULT_ROOMS.map(([id, name]) => ({ id, name }));
  if (!rooms.length) rooms = DEFAULT_ROOMS.map(([id, name]) => ({ id, name }));
  let roomId = rooms.some(r => r.id === saved.roomId) ? saved.roomId : null;
  let showAll = !!saved.showAll;                          // the screen shows all the rooms together
  const nameOfRoom = id => (rooms.find(r => r.id === id) || {}).name || '';
  const roomName = () => nameOfRoom(roomId);
  let bracelets = Array.isArray(saved.bracelets) ? saved.bracelets.filter(b => b && b.id).map(b => ({ ...b })) : [];
  /** What each device is, by its id: 'watch' (a trainee's own, goes back to her by itself) or 'bracelet'
      (the studio's, the wearer is chosen again each time). A device that was never told defaults to the
      setting "type of bracelets". */
  let kinds = saved.kinds && typeof saved.kinds === 'object' ? { ...saved.kinds } : {};
  /** A name the studio gave to a watch (by its Bluetooth id), shown in place of the name it broadcasts, e.g. "H1_91333". */
  let watchNames = saved.watchNames && typeof saved.watchNames === 'object' ? { ...saved.watchNames } : {};
  const shownName = (id, raw) => watchNames[id] || raw;
  /** Locked watches, by device id: the settings of the trainee who wears one (name, room, age, weight, sex, the
      watch's own name) cannot be changed until it is unlocked. For a private watch that must stay as it is. */
  let locks = saved.locks && typeof saved.locks === 'object' ? { ...saved.locks } : {};
  const isLocked = id => !!(id && locks[id]);
  /** Permanent watches, by device id: they join the running workout by themselves as soon as they are in reach, even
      with automatic connection switched off, and need neither a connection nor a "who is this" step each time. */
  let permanents = saved.permanents && typeof saved.permanents === 'object' ? { ...saved.permanents } : {};
  const isPermanent = id => !!(id && permanents[id]);
  const hasPermanent = () => Object.keys(permanents).length > 0;
  // 'live' = real watches only. 'demo' = the simulated class, kept as a showcase.
  const devDemo = params.get('n') || params.get('speed') || params.get('summary');
  let mode = params.get('mode') || (devDemo ? 'demo' : saved.mode) || 'live';
  if (mode !== 'demo') mode = 'live';

  const demoSession = new HR.Session();
  let session = demoSession;                              // the workout that is on the screen
  const ui = new HR.UI(session);
  const demo = new HR.DemoSource(demoSession, () => ui.update());
  demo.speed = speed;

  const $ = s => document.querySelector(s);
  const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);

  /** Connected watches by device id: { id, src, userId, name, state: 'on' | 'lost' }. */
  const watches = new Map();
  const watchOf = userId => { for (const w of watches.values()) if (w.userId === userId) return w; return null; };
  ui.watchState = id => (mode === 'demo' ? 'demo' : (watchOf(id) || { state: 'none' }).state);

  // Automatic connection of watches (on unless switched off), and the local bridge on a board that is not served from this computer.
  let auto = saved.auto !== false;
  let bridgeOpt = !!saved.bridgeOpt || params.get('bridge') === '1';
  const useBridge = () => isLocal || bridgeOpt;
  function persist() { store.save({ roster, people, speed, layout, mode, equip, bracelets, kinds, watchNames, locks, permanents, rooms, roomId, showAll, auto, bridgeOpt }); }

  /* ---------- one workout per room ----------
     Several rooms can be training at once on one computer. Every room has a workout of its own: its clock,
     its trainees, its saved copy. A trainee is in one running workout at a time, and her watch feeds it. */
  const boards = new Map();       // room id ('' before any room was chosen) -> { room, session, key, start, unsaved, running }
  // left: trainees whose watch was disconnected on purpose. Off the screen, but what was measured is still theirs.
  const makeBoard = room => ({ room, session: new HR.Session(), left: new Map(), key: null, start: 0, unsaved: false, running: false });
  const boardAt = room => { let b = boards.get(room); if (!b) boards.set(room, b = makeBoard(room)); return b; };
  /** The workout of the selected room: this is where someone new goes. */
  const here = () => boardAt(roomId || '');
  const going = () => [...boards.values()].filter(b => !b.session.ended && b.session.users.length);
  const isSeated = userId => [...boards.values()].some(b => b.session.byId(userId));
  /** The running workout this trainee is in, if any. */
  function seatOf(userId) {
    const p = people.find(x => x.id === userId);
    const last = p && boards.get(p.room);
    if (last && !last.session.ended && last.session.byId(userId)) return last;
    return [...boards.values()].find(b => !b.session.ended && b.session.byId(userId)) || null;
  }

  /** All the running rooms together, for a screen that shows the whole studio. */
  const everyone = Object.create(HR.Session.prototype, {
    users: {
      get() {
        const seen = new Map();
        for (const b of going()) for (const u of b.session.users) if (!seen.has(u.id) || seatOf(u.id) === b) seen.set(u.id, u);
        return [...seen.values()];
      }
    },
    elapsed: { get: () => Math.max(0, ...going().map(b => b.session.elapsed)) },
    ended: { value: false }
  });

  /** Where someone who just showed up goes: back to her last room when a workout is going on there now,
      otherwise to the selected room. null when there is no open workout to join. */
  function arrivalRoom(p) {
    const last = p && p.room ? boards.get(p.room) : null;
    if (last && !last.session.ended && (last.session.users.length || last.left.has(p.id))) return p.room;
    if (!here().session.ended) return roomId || '';
    const other = going()[0];
    return other ? other.room : null;
  }
  const openForArrivals = () => !here().session.ended || going().length > 0;

  function freshBoard(room) {
    const old = boards.get(room), b = makeBoard(room);
    if (old) saveBoard(old);                               // one more try, should the last save have failed
    boards.set(room, b);
    if (old && session === old.session) showRoom();
    return b;
  }

  function enroll(p, room) {
    let b = boardAt(room);
    if (b.session.ended) b = freshBoard(room);             // that class is over: this starts the next one
    seat(b, p);
    p.room = room;
    return b;
  }

  /** Into the room's workout: with the numbers from before, for someone who was taken off it. */
  function seat(b, p) {
    const kept = b.left.get(p.id);
    if (!kept) { b.session.addUser(p); return; }
    b.left.delete(p.id);
    if (!b.session.byId(p.id)) b.session.users.push(kept);
    b.session.updateProfile(p.id, p);
  }

  /** A watch disconnected on purpose takes its trainee off the screen. What was measured stays with the workout
      (it goes to the logbook), and connecting them again puts it back. */
  function takeOff(userId) {
    if (!userId || watchOf(userId)) return false;
    let gone = false;
    for (const b of boards.values()) {                     // a finished class still shows them: that room too
      const u = b.session.byId(userId);
      if (!u) continue;
      b.session.removeUser(userId);
      gone = true;
      if (u.n) { u.lastSeen = 0; u.live = false; b.left.set(userId, u); b.unsaved = !!b.key; }
    }
    return gone;
  }

  /** Off whichever room shows this trainee, and nothing of theirs is brought back by itself: until a new workout,
      or until they are connected again. */
  function leaveRoom(userId) {
    const p = people.find(x => x.id === userId);
    for (const [id, l] of Object.entries(links)) if (l.u === userId) { autoState.ignore.set(id, l.room); delete links[id]; }
    if (p && p.deviceId && !watches.has(p.deviceId)) autoState.ignore.set(p.deviceId, here().room);
    for (const b of boards.values()) if (b.heldLinks) b.heldLinks = b.heldLinks.filter(([, l]) => l.u !== userId);
    return takeOff(userId);
  }

  /** Move a trainee, with what was measured, to another room's workout. The caller redraws with showRoom(). */
  function moveTrainee(id, room) {
    const p = people.find(x => x.id === id), from = seatOf(id);
    if (!p || (from && from.room === room)) return false;
    let to = boardAt(room);
    if (to.session.ended) to = freshBoard(room);
    const u = from ? from.session.byId(id) : null;
    if (from) from.session.removeUser(id);
    to.session.removeUser(id);
    if (u) to.session.users.push(u); else seat(to, p);
    p.room = room;
    if (u && u.n) {
      if (!to.key) { to.key = newKey(); to.start = from.start || Date.now(); to.session.elapsed = from.session.elapsed; }
      to.running = true; to.unsaved = true;
    }
    if (from) leftBehind(from);
    return true;
  }
  /** A room someone was moved out of: its saved copy must not keep her. */
  function leftBehind(b) {
    if (b.session.users.some(u => u.n > 0) || b.left.size) b.unsaved = !!b.key;
    else if (b.key) {
      const key = b.key;
      b.key = null; b.unsaved = false; b.running = false;
      saveChain = saveChain.then(() => HR.Api.removeSession(key)).catch(() => HR.log('עותק שמור של אימון ריק לא נמחק'));
    }
    if (!b.session.users.length && !b.left.size) boards.delete(b.room);
  }

  /** Put the selected room (or all of them) on the screen. */
  function showRoom() {
    if (mode !== 'live') return;
    session = showAll ? everyone : here().session;
    ui.session = session;
    document.body.dataset.all = showAll ? '1' : '';
    if (session.ended) { ui.showSummary(); noteSaved(here()); }
    else { setSaveNote(''); ui.showLive(); ui.build(); ui.update(); }
    renderRoomChip();
  }

  /** " · חדר X" after a name, when it is not obvious which room someone went to. */
  const roomNote = userId => {
    const b = seatOf(userId);
    return b && b.room && (showAll || b.room !== roomId || going().length > 1) ? ' · חדר ' + nameOfRoom(b.room) : '';
  };

  /* ---------- rooms: choosing and switching ---------- */
  ui.roomName = () => (mode === 'live' ? roomName() : '');
  const howMany = n => (n === 1 ? 'מתאמן אחד' : n + ' מתאמנים');
  function roomStatus(id) {
    const b = boards.get(id);
    if (!b || !b.session.users.length) return '';
    return b.session.ended ? 'האימון הסתיים' : howMany(b.session.users.length);
  }

  let tabSig = '';
  /** One room: its name in the header. As soon as another room is training too: a tab for each. */
  function renderRoomChip() {
    const chip = $('#roomChip'), tabs = $('#roomTabs');
    const list = rooms.filter(r => roomStatus(r.id) || (!showAll && r.id === roomId));
    const multi = showAll || list.some(r => r.id !== roomId);
    chip.hidden = multi; tabs.hidden = !multi;
    chip.dataset.empty = roomName() ? '' : '1';
    $('#roomChipText').textContent = roomName() || 'בחירת חדר';
    chip.querySelector('small').hidden = !roomName();
    const items = !multi ? [] : list.map(r => ({ id: r.id, name: r.name, sub: roomStatus(r.id), on: !showAll && r.id === roomId }));
    if (multi && (showAll || going().length > 1)) items.push({ id: '*', name: 'כל החדרים', sub: howMany(everyone.users.length), on: showAll });
    if (multi) items.push({ id: '+', name: '+ חדר', sub: '', on: false });
    const sig = JSON.stringify(items);
    if (sig === tabSig) return;                            // redrawn only on a change, so a click is never lost
    tabSig = sig;
    tabs.innerHTML = '';
    for (const it of items) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'room-tab'; b.dataset.room = it.id;
      b.setAttribute('aria-pressed', String(it.on));
      const name = document.createElement('b'); name.textContent = it.name; b.appendChild(name);
      if (it.sub) { const s = document.createElement('small'); s.textContent = it.sub; b.appendChild(s); }
      b.addEventListener('click', () => (it.id === '*' ? pickAll() : it.id === '+' ? openRooms() : pickRoom(it.id)));
      tabs.appendChild(b);
    }
  }
  /** Switch the screen to a room. Trainees who were connected before any room was chosen go there too. */
  function pickRoom(id) {
    const loose = boards.get('');
    roomId = id; showAll = false;
    if (loose) {
      if (!loose.session.ended) for (const u of [...loose.session.users]) moveTrainee(u.id, id);
      boards.delete('');
    }
    persist(); showRoom();
    $('#rooms').close('ok');
  }
  function pickAll() {
    showAll = true;
    persist(); showRoom();
    $('#rooms').close('ok');
  }
  function openRooms() {
    if (mode !== 'live') return;
    const box = $('#rmList');
    box.innerHTML = '';
    const add = (name, sub, pressed, run) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'rm-btn';
      b.textContent = name;
      if (sub) { const s = document.createElement('small'); s.textContent = sub; b.appendChild(s); }
      b.setAttribute('aria-pressed', String(pressed));
      b.addEventListener('click', run);
      box.appendChild(b);
    };
    for (const r of rooms) add(r.name, roomStatus(r.id), !showAll && r.id === roomId, () => pickRoom(r.id));
    if (showAll || going().length > 1) add('כל החדרים', howMany(everyone.users.length), showAll, pickAll);
    if (!$('#rooms').open) $('#rooms').showModal();
  }
  $('#roomChip').addEventListener('click', openRooms);
  $('#btnSumRooms').addEventListener('click', openRooms);
  $('#rooms').addEventListener('click', e => { if (e.target === $('#rooms')) $('#rooms').close(); });

  function fillRooms() {
    const box = $('#roomsEditor');
    box.innerHTML = '';
    for (const r of rooms) {
      const row = document.createElement('div');
      row.className = 'rm-edit'; row.dataset.id = r.id;
      row.innerHTML = '<input type="text" maxlength="24" dir="auto" autocomplete="off" aria-label="שם החדר"><button type="button" class="mini-btn danger" aria-label="הסרת החדר" title="הסרת החדר">✕</button>';
      row.querySelector('input').value = r.name;
      row.querySelector('button').addEventListener('click', () => {
        captureRooms();
        if (rooms.length <= 1) { flash('חייב להישאר לפחות חדר אחד', 'error', 4000); return; }
        const b = boards.get(r.id);
        if (b && !b.session.ended && b.session.users.length) { flash('בחדר הזה מתקיים אימון. מסיימים אותו לפני שמסירים את החדר', 'error', 6000); return; }
        rooms = rooms.filter(x => x.id !== r.id);
        boards.delete(r.id);
        if (roomId === r.id) { roomId = null; showRoom(); }
        persist(); fillRooms(); renderRoomChip();
      });
      box.appendChild(row);
    }
  }
  /** Take the names as typed in the settings table. */
  function captureRooms() {
    rooms = rooms.map(r => {
      const inp = document.querySelector('#roomsEditor .rm-edit[data-id="' + r.id + '"] input');
      return { id: r.id, name: (inp && inp.value.trim()) || r.name };
    });
    persist(); renderRoomChip();
  }
  $('#roomsEditor').addEventListener('input', captureRooms);   // names are kept as they are typed
  $('#btnAddRoom').addEventListener('click', () => {
    captureRooms();
    rooms.push({ id: 'r' + Date.now().toString(36), name: 'חדר חדש' });
    persist(); fillRooms();
    const inputs = document.querySelectorAll('#roomsEditor input');
    const last = inputs[inputs.length - 1];
    if (last) { last.focus(); last.select(); }
  });
  function applyLayout() { document.body.dataset.layout = layout; }

  /* ---------- studio bracelets: a fixed number for each device ---------- */
  const studio = () => equip === 'studio';
  const braceletOf = id => bracelets.find(b => b.id === id) || null;
  const labelOf = id => (braceletOf(id) || {}).label || '';
  /** A bare number is written as "שעון 7"; a name the staff typed is shown as it is. */
  const showLabel = l => (/^\d+$/.test(l) ? 'שעון ' + l : l);
  function ensureBracelet(id, deviceName) {
    let b = braceletOf(id);
    if (!b) {
      const top = bracelets.reduce((m, x) => Math.max(m, parseInt((String(x.label).match(/(\d+)\s*$/) || [])[1], 10) || 0), 0);
      b = { id, label: String(top + 1).padStart(2, '0'), deviceName };   // two digits (01, 02 ...): easy to write on the device and to say
      bracelets.push(b);
      persist();
    } else if (b.deviceName !== deviceName) { b.deviceName = deviceName; persist(); }
    return b;
  }
  const ownerOfDevice = id => people.find(p => p.deviceId === id) || null;
  const personLocked = p => !!(p && isLocked(p.deviceId));
  /** A watch belongs to a trainee and stays hers; a bracelet belongs to the studio. */
  const kindOf = id => kinds[id] || (braceletOf(id) ? 'bracelet' : ownerOfDevice(id) ? 'watch' : (studio() ? 'bracelet' : 'watch'));
  // On a tile: the bracelet number, or the name of the watch, to tell devices apart.
  // Devices that came through the bridge always carry their number.
  ui.tagOf = userId => {
    if (mode !== 'live') return '';
    const w = watchOf(userId), seat = showAll ? seatOf(userId) : null;
    const number = w && (kindOf(w.id) === 'bracelet' || w.id.startsWith('bridge:')) ? labelOf(w.id) : '';
    const device = !w ? '' : (isLocked(w.id) ? '🔒 ' : '') + (isPermanent(w.id) ? '⭐ ' : '') + (watchNames[w.id] || (number ? showLabel(number) : w.name));   // a name the studio gave comes first
    return [seat && nameOfRoom(seat.room), device].filter(Boolean).join(' · ');
  };

  function applyEquip() {
    document.body.dataset.equip = equip;
    $('#equipIn').value = equip;
    $('#equipHint').textContent = studio()
      ? 'הצמידים שייכים לסטודיו ומקבלים מספר קבוע. בתחילת כל אימון בוחרים מי עונד איזה צמיד, וההיסטוריה נשמרת למתאמן ולא לצמיד.'
      : 'כל מתאמן מחובר לשעון שלו. שעון שחובר פעם אחת משויך שוב לאותו מתאמן בחיבור הבא. בחיבור שעון בוחרים אם זה שעון אישי או צמיד של הסטודיו, וההבחנה נשמרת לכל מכשיר.';
    $('#thWatch').textContent = studio() ? 'צמיד' : 'שעון';
    $('#emptyStep3').textContent = studio() ? 'בוחרים מי עונד את הצמיד' : 'משייכים את השעון למתאמן';
    restChip();
  }

  /* ---------- status chip ---------- */
  const chip = $('#watchChip'), chipText = $('#chipText'), chipAct = $('#chipAct');
  let chipTimer = null, chipRun = null;
  function restChip() {
    const n = watches.size;
    chip.hidden = mode !== 'live' || n === 0;
    chip.dataset.state = '';
    const unit = studio() ? ['צמיד אחד מחובר', ' צמידים מחוברים'] : ['שעון אחד מחובר', ' שעונים מחוברים'];
    chipText.textContent = n === 1 ? unit[0] : n + unit[1];
    chipAct.hidden = true; chipRun = null;
    renderReconnect();
    syncAwake();
  }

  /* ---------- keep the screen on while watches are connected ----------
     When the screen goes dark the computer or phone goes to sleep and the Bluetooth links drop with it.
     A screen wake lock keeps it awake for as long as there is something on the board. */
  let wakeLock = null;
  async function syncAwake() {
    const want = (mode === 'live' && watches.size > 0) || mode === 'demo';
    try {
      if (want && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
        chip.title = 'המסך נשאר דלוק כל עוד יש שעונים מחוברים';
      } else if (!want && wakeLock) {
        const l = wakeLock; wakeLock = null; await l.release(); chip.title = '';
      }
    } catch (e) { wakeLock = null; /* the browser may refuse (low battery, hidden page): the board works without it */ }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncAwake(); });
  /** A short message next to the buttons. ms = 0 keeps it until the next message. */
  function flash(text, state, ms = 6000, action) {
    clearTimeout(chipTimer);
    chip.hidden = false;
    chip.dataset.state = state || '';
    chipText.textContent = text;
    chipAct.hidden = !action;
    chipRun = action ? action.run : null;
    if (action) chipAct.textContent = action.label;
    if (ms) chipTimer = setTimeout(restChip, ms);
  }
  chipAct.addEventListener('click', () => { const run = chipRun; restChip(); if (run) run(); });

  /* ---------- workouts ---------- */

  /* ---------- saving workouts to the server ----------
     A workout is saved under one key, so saving again only updates it: once a minute while it runs,
     when it ends, and before it is replaced or the board is switched to the demo. If the server cannot be
     reached the workout stays marked unsaved and the next save tries again. */
  let saveChain = Promise.resolve(), warnedSave = false;
  const newKey = () => 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  /** One value per 5 seconds (average), enough to redraw the workout later. */
  function thin(h, step = 5) {
    const out = [];
    for (let i = 0; i < h.length; i += step) {
      const part = h.slice(i, i + step);
      out.push(Math.round(part.reduce((a, b) => a + b, 0) / part.length));
    }
    return out;
  }

  function buildPayload(b) {
    const s = b.session;
    const results = [...s.users, ...[...b.left.values()].filter(u => !s.byId(u.id))].filter(u => u.n > 0).map(u => ({
      id: u.id, name: u.name, age: u.ageAtStart, weight: u.weight, sex: u.sex, maxHr: u.maxHr,
      watch: u.watch || '', avgHr: s.avgOf(u), peakHr: u.peak, kcal: u.kcal, points: u.points,
      zoneSecs: u.zoneSecs.map(v => Math.round(v * 10) / 10), series: thin(u.history)
    }));
    return results.length ? { id: b.key, startedAt: b.start, durationS: Math.round(s.elapsed), room: nameOfRoom(b.room), results } : null;
  }

  /** Save one room's workout. Resolves to 'saved', 'failed' or 'none' (nothing to save). */
  function saveBoard(b) {
    if (!b.key || !b.unsaved) return Promise.resolve('none');
    const payload = buildPayload(b);
    if (!payload) return Promise.resolve('none');
    b.unsaved = false;                                 // a heartbeat that arrives meanwhile marks it again
    saveChain = saveChain.then(async () => {
      try { await HR.Api.saveSession(payload); warnedSave = false; return 'saved'; }
      catch (e) { b.unsaved = true; return 'failed'; }
    });
    return saveChain;
  }
  const saveAll = () => Promise.all([...boards.values()].map(saveBoard));

  function setSaveNote(text, state) {
    const n = $('#sumSave');
    n.textContent = text || '';
    n.dataset.state = state || '';
  }
  /** What the summary of a finished workout says about its saved copy. */
  function noteSaved(b) {
    if (!b.key) setSaveNote('');
    else if (b.unsaved) setSaveNote('האימון עוד לא נשמר. ננסה שוב מעצמנו', 'error');
    else setSaveNote(HR.Api.available === false ? 'האימון נשמר ביומן בדפדפן הזה' : 'האימון נשמר בהיסטוריה', 'ok');
  }

  setInterval(async () => {
    if ((await saveAll()).includes('failed') && !warnedSave) {
      warnedSave = true;
      flash('האימון לא נשמר. ננסה שוב בעוד דקה', 'error', 10000);
    }
  }, 60000);

  /* ---------- a crash or a reload does not lose the running workouts ----------
     The numbers are copied to the computer every few seconds. A page opened again within 20 minutes
     continues the same workouts, and gets back by itself every watch it can reach without the browser's list. */
  const SNAP = 'hr.snapshot';
  function takeSnapshot() {
    const copy = list => list.filter(u => u.n > 0).map(u => ({ ...u, zone: u.zone.id, history: u.history.slice(-900), live: false, lastSeen: 0 }));
    const open = [...boards.values()].filter(b => !b.session.ended && b.key).map(b => ({
      room: b.room, key: b.key, start: b.start, elapsed: b.session.elapsed,
      users: copy(b.session.users), left: copy([...b.left.values()])
    })).filter(s => s.users.length || s.left.length);
    try {
      if (open.length) localStorage.setItem(SNAP, JSON.stringify({ at: Date.now(), boards: open }));
      else localStorage.removeItem(SNAP);              // finished and reset workouts are not reopened
    } catch (e) { /* no room: the server copy is still there */ }
    syncLinks();
  }
  function readSnapshot() {
    try {
      const s = JSON.parse(localStorage.getItem(SNAP));
      if (!s || !(Date.now() - s.at < 20 * 60000)) return [];
      const list = Array.isArray(s.boards) ? s.boards : [{ ...s, room: roomId || '' }];   // written when there was one workout
      return list.filter(x => x && Array.isArray(x.users) && (x.users.length || (x.left && x.left.length)));
    } catch (e) { return []; }
  }
  function restoreSnapshot(list) {
    for (const s of list) {
      // A workout without a room (or whose room was removed meanwhile) comes back in the selected one.
      const room = rooms.some(r => r.id === s.room) ? s.room : (roomId || '');
      const b = boardAt(room);
      if (!b.key) { b.key = s.key; b.start = s.start; b.session.elapsed = s.elapsed; }
      b.unsaved = true;
      const back = u => ({ ...u, zone: HR.ZONES[u.zone] || HR.ZONES[0] });
      for (const u of s.users) if (!b.session.byId(u.id)) b.session.users.push(back(u));
      for (const u of s.left || []) b.left.set(u.id, back(u));
    }
  }
  setInterval(takeSnapshot, 5000);
  window.addEventListener('pagehide', takeSnapshot);
  // Closing or reloading the page lets go of every watch it holds. A watch that stays held stops broadcasting, and
  // then no list shows it, even though the computer says it is connected. (The bridge keeps its own watches.)
  window.addEventListener('pagehide', () => {
    for (const w of [...watches.values()]) if (!w.id.startsWith('bridge:')) { try { w.src.disconnect(); } catch (e) { /* already gone */ } }
  });
  // A reload in the middle of a class cuts every watch the browser holds, so it is asked about first.
  window.addEventListener('beforeunload', e => {
    if (mode !== 'live') return;
    if (![...watches.values()].some(w => !w.id.startsWith('bridge:') && !w.waiting && w.userId && seatOf(w.userId))) return;
    e.preventDefault();
    e.returnValue = '';
  });

  /* Real board: a room's clock starts with the first heartbeat that arrives in it. The clocks follow the real
     time between ticks, so they stay right even when the browser slows a background tab down. */
  let lastTick = performance.now();
  setInterval(() => {
    const now = performance.now(), d = (now - lastTick) / 1000;
    lastTick = now;
    for (const b of boards.values()) if (b.running && !b.session.ended) b.session.elapsed += d;
    if (mode === 'live') { ui.update(); renderRoomChip(); }
  }, 1000);

  /** Throw the room's workout away and start from zero: same trainees, same watches, nothing saved.
      A copy that was already saved along the way is removed from the server too. */
  async function resetSession() {
    if (mode === 'demo') { if (confirm('לאפס את האימון ולהתחיל מאפס?')) startDemo(); return; }
    if (showAll) return;
    const b = here(), inRoom = roomName() ? ' בחדר ' + roomName() : '';
    const warn = b.key
      ? 'לאפס את האימון' + inRoom + '? הנתונים של האימון הנוכחי יימחקו ולא יישמרו ביומן.'
      : 'לאפס את האימון' + inRoom + ' ולהתחיל מאפס?';
    if (!confirm(warn)) return;
    const key = b.key;
    b.key = null; b.unsaved = false;                   // nothing is left to save
    await saveChain;                                   // a save already on its way finishes first
    if (key) {
      try { await HR.Api.removeSession(key); }
      catch (e) { flash('האימון אופס, אבל העותק שנשמר ביומן לא נמחק', 'error', 10000); }
    }
    b.session.setUsers(people.filter(p => b.session.byId(p.id) && watchOf(p.id)));
    b.key = null; b.unsaved = false; b.running = false;
    b.left.clear();
    takeSnapshot();
    showRoom();
    flash('האימון אופס', '', 4000);
  }
  $('#btnReset').addEventListener('click', resetSession);

  /** A clean start for the selected room: its workout is kept in the logbook, its watches are disconnected and
      it is empty until watches are connected again. Other rooms go on. The trainee list itself stays. */
  async function newWorkout(ask) {
    if (mode === 'demo') { fillSettings(); $('#settings').showModal(); return; }
    if (showAll) return;
    const b = here(), inRoom = roomName() ? ' בחדר ' + roomName() : '';
    if (ask && !b.session.ended && b.key && !confirm('להתחיל אימון חדש' + inRoom + '? האימון הנוכחי יישמר ביומן.')) return;
    const saved = await saveBoard(b);                  // keep the workout that is about to be replaced
    if (saved === 'failed' && !confirm('האימון הנוכחי לא נשמר ביומן. להמשיך בכל זאת? הנתונים שלו יאבדו.')) return;
    const others = going().some(x => x !== b);
    for (const w of [...watches.values()]) {
      const seat = w.userId ? seatOf(w.userId) : null;
      if (!others || !w.userId || (b.session.byId(w.userId) && (!seat || seat === b))) { if (w.userId && canPark(w)) park(w); else dropWatch(w.id); }
    }
    // a new workout: whoever was disconnected by hand here may join again
    for (const [id, room] of [...autoState.ignore]) if (!others || room === b.room) autoState.ignore.delete(id);
    autoState.retryAt.clear(); autoState.asked.clear();
    forgetLinks(b.room);
    freshBoard(b.room);
    takeSnapshot();
    refillPeople(); restChip();
    flash('אימון חדש' + inRoom + '. מחברים שעונים כדי להתחיל', '', 5000);
    openRooms();                                       // the room is chosen before every workout
    pendingCheckin = true;                             // and then the waiting watches are put on their trainees
  }
  let pendingCheckin = false;
  $('#rooms').addEventListener('close', () => {
    const go = pendingCheckin; pendingCheckin = false;
    if (go && !auto) openCheckin(null, true);          // only when the bridge is running; with automatic connection they join by themselves
  });
  $('#btnNewLive').addEventListener('click', () => newWorkout(true));

  /** Demo: ages are read now, and max HR / zones are fixed from them. */
  function startDemo() {
    demo.stop();
    demo.skip.clear();
    session = demoSession; ui.session = demoSession;
    document.body.dataset.all = '';
    const present = roster.filter(p => p.present);
    demoSession.setUsers(present.length >= 1 ? present : roster.slice(0, 1));
    demo.init();
    demo.prime(1500);         // open mid-class so the screen is alive immediately
    ui.build();
    ui.showLive();
    demo.start();
  }

  function endWorkout() {
    if (mode === 'demo') { demo.stop(); demoSession.ended = true; ui.showSummary(); setSaveNote(''); return; }
    if (showAll) return;
    const b = here();
    syncLinks();
    b.heldLinks = Object.entries(links).filter(([, l]) => l.room === b.room);   // for "back to the workout"
    b.session.ended = true;
    forgetLinks(b.room);                               // the class is over: its watches are not brought back
    takeSnapshot();                                    // a finished workout is not reopened
    ui.showSummary();
    setSaveNote(b.unsaved ? 'שומר בהיסטוריה…' : '', '');
    saveBoard(b).then(() => { if (session === b.session && b.session.ended) noteSaved(b); });
    // Let go of this workout's watches now. A watch that has been released needs some seconds to broadcast again;
    // by the time the next workout starts it can be found at once, instead of "not found" for the first half minute.
    for (const w of [...watches.values()]) {
      if (!w.userId || !b.session.byId(w.userId) || seatOf(w.userId)) continue;
      if (canPark(w)) park(w); else { ignoreWatch(w); dropWatch(w.id); }
    }
    refillPeople();
    renderRoomChip();
  }

  function setMode(m) {
    if (mode === 'live') saveAll();                    // leaving the real board: keep what was measured
    mode = m === 'demo' ? 'demo' : 'live';
    document.body.dataset.mode = mode;
    $('#modeChip').hidden = mode !== 'demo';
    $('#btnDemo').textContent = mode === 'demo' ? 'חזרה ללוח האמיתי' : 'הדגמה';
    persist();
    if (mode === 'demo') startDemo();
    else { demo.stop(); showRoom(); }                  // the rooms are where they were left
    clearTimeout(chipTimer); restChip();
  }

  /** Bring the running workouts in line with the people list without losing anyone's numbers. */
  function syncLive() {
    if (mode !== 'live') return;
    // On the board: trainees with a connected watch, and anyone who already has numbers in that workout.
    for (const p of people) {
      for (const b of boards.values()) if (b.session.byId(p.id)) b.session.updateProfile(p.id, p);
      if (watchOf(p.id) && !watchOf(p.id).waiting && !isSeated(p.id)) { const room = arrivalRoom(p); if (room !== null) enroll(p, room); }
    }
    for (const b of boards.values()) {
      for (const u of [...b.session.users]) {
        if (!people.some(p => p.id === u.id) || (!watchOf(u.id) && !u.n)) b.session.removeUser(u.id);
      }
    }
    ui.build();
    ui.update();
    renderRoomChip();
  }

  /* ---------- watches ---------- */
  function onBpm(devId, bpm, dt) {
    const w = watches.get(devId);
    if (!w || mode !== 'live') return;
    w.state = 'on';
    if (!w.userId) return;                              // a studio bracelet nobody wears yet
    if (w.waiting) {                                    // kept connected between workouts
      // A permanent watch joins by itself with its first reading. Any other waits in the list of watches, to be added with a click.
      if (!isPermanent(w.id) || !(bpm > 0) || !openForArrivals() || $('#rooms').open || !joinParked(w)) return;
    }
    const b = seatOf(w.userId);
    if (!b) return;                                     // her workout has ended
    b.running = true;
    if (!b.key) { b.key = newKey(); b.start = Date.now(); }
    b.unsaved = true;
    const u = b.session.byId(w.userId);
    if (u && u.lastSeen) {                              // the link was down for a few seconds up to two minutes
      const gap = (performance.now() - u.lastSeen) / 1000 - dt;
      if (gap > 4 && gap <= 120) b.session.fill(u.id, gap);
    }
    b.session.push(w.userId, bpm, dt);
    const used = b.session.byId(w.userId);
    if (used) used.watch = watchNames[w.id] || (kindOf(w.id) === 'bracelet' ? showLabel(labelOf(w.id)) : w.name);   // which watch measured her
    ui.requestUpdate();
  }

  /** A trainee's own watch is never let go of when a workout ends: only its place in the workout is. Letting go
      would mean pairing it again from the browser's list (the browser may say it can keep devices and still not keep
      this one), and a watch that has been released needs a while to broadcast again. It stays connected and waits:
      it joins the next workout by itself with its first heart rate. A studio bracelet is picked anew each time. */
  const canPark = w => kindOf(w.id) === 'watch';
  function park(w) { w.waiting = true; if (w.src) w.src.idle = true; }
  function joinParked(w) {
    const p = people.find(x => x.id === w.userId);
    if (!p) return false;
    const room = arrivalRoom(p);
    if (room === null) return false;
    w.waiting = false; if (w.src) { w.src.idle = false; w.src.last = performance.now(); }
    if (!seatOf(p.id)) enroll(p, room);
    persist(); ui.build(); ui.update(); refillPeople(); renderRoomChip(); restChip();
    return true;
  }

  function dropWatch(devId) {
    const w = watches.get(devId);
    if (!w) return;
    watches.delete(devId);
    delete links[devId];                               // let go of on purpose: not to be brought back
    try { w.src.disconnect(); } catch (e) { /* already gone */ }
  }

  const newPerson = (over = {}) => ({ id: 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36), name: 'מתאמן ' + (people.length + 1), age: 30, weight: 70, sex: 'f', ...over });

  $('#asFlagCopy').addEventListener('click', async e => {
    try { await navigator.clipboard.writeText(FLAG_URL); e.target.textContent = 'הועתק'; }
    catch (x) { e.target.textContent = 'לא הצלחתי להעתיק'; }
  });

  /** The browser's id of the watch this trainee used last time, if it came through the browser (not the bridge). */
  const rememberedId = p => (p && p.deviceId && !String(p.deviceId).startsWith('bridge:') ? p.deviceId : null);
  /** The name the watch advertises (e.g. "H1_91333"): even where the browser keeps no devices, a list filtered
      by this name holds only that watch. Phones that hide their name have none. */
  const rememberedName = p => {
    if (!rememberedId(p)) return null;
    // Older saved trainees have no raw name: take it from the saved label (minus the tag added for two same-named devices).
    const raw = p.deviceRaw !== undefined ? p.deviceRaw : String(p.deviceName || '').replace(/ · [a-z0-9]{4}$/i, '');
    return raw && !/^מכשיר [a-z0-9]{4}$/i.test(raw) ? raw : null;
  };
  /** The number the studio gave a device ("שעון 4", or a name typed for it); '' when it has none. */
  const numberOf = id => watchNames[id] || (labelOf(id) ? showLabel(labelOf(id)) : '');
  /** "שעון 4 (H1_92319)": the browser's list shows only the name the device broadcasts, so both are given. */
  const withNumber = (id, raw) => { const n = numberOf(id); return n && n !== raw ? n + ' (' + raw + ')' : raw; };
  /** "שעון 4 = H1_92319, ...": the browser's list cannot show the studio's numbers (it shows only the names the
      devices broadcast), so this key is shown while it is open. Devices already on the board are left out. */
  function numberKey() {
    const raws = new Map();
    for (const b of bracelets) if (!String(b.id).startsWith('bridge:') && b.deviceName) raws.set(b.id, String(b.deviceName).replace(/ · [a-z0-9]{4}$/i, ''));
    for (const p of people) { const id = rememberedId(p), raw = rememberedName(p); if (id && raw) raws.set(id, raw); }
    return [...raws].filter(([id]) => !watches.has(id))
      .map(([id, raw]) => ({ n: numberOf(id), raw })).filter(x => x.n && x.n !== x.raw)
      .sort((a, b) => a.n.localeCompare(b.n, 'he', { numeric: true }))
      .map(x => x.n + ' = ' + x.raw).join(', ');
  }
  const FLAG_URL = 'chrome://flags/#enable-web-bluetooth-new-permissions-backend';
  /** "H1_91333 (של נועה), ..." for the watches that are on the board already, to skip them in the browser's list. */
  const connectedList = () => [...watches.values()].filter(w => w.userId).map(w => {
    const p = people.find(x => x.id === w.userId);
    return w.name + (p ? ' (' + p.name + ')' : '');
  }).join(', ');
  /** Names that single out one connected device (they carry a serial number, like "H1_91333"). Those are left
      out of the browser's list. A shared name, like a phone app's, is not: that would hide every other phone too. */
  const uniqueNames = () => [...watches.values()].map(w => (w.src.device && w.src.device.name) || '').filter(n => /\d{3,}/.test(n));
  /** Ids of the devices the browser keeps (none where it keeps none): only those connect with no list at all. */
  let knownIds = new Set();
  async function refreshKnown() {
    if (!HR.BleSource.canReconnect) { knownIds = new Set(); return; }
    try { knownIds = new Set((await navigator.bluetooth.getDevices()).map(d => d.id)); }
    catch (e) { knownIds = new Set(); }
  }

  /** Ask who wears the watch that was just connected. Resolves to a person, or null on cancel. */
  function askAssign(deviceName, suggestedId, before) {
    return new Promise(resolve => {
      const dlg = $('#assign'), who = $('#asWho');
      // Everyone is listed: a trainee who already has a device on the board can switch (her own watch to a studio
      // bracelet, or back). The new device replaces the old one. The ones without a device come first.
      const free = [...people.filter(p => !watchOf(p.id) || p.id === suggestedId), ...people.filter(p => watchOf(p.id) && p.id !== suggestedId)];
      // before = the question comes first ("who is this for?"), then the browser's list of watches opens.
      $('#asTitleA').hidden = !!before; $('#asTitleB').hidden = !before;
      $('#asHint').hidden = !before;
      $('#asOk').textContent = before ? 'המשך לבחירת השעון' : 'שמירה';
      $('#asName').textContent = deviceName || '';
      who.innerHTML = '';
      for (const p of free) {
        const o = document.createElement('option'), w = watchOf(p.id);
        o.value = p.id; o.textContent = p.name + (w && p.id !== suggestedId ? ' (מחובר ל' + shownName(w.id, w.name) + ', יוחלף)' : '');
        who.appendChild(o);
      }
      const o = document.createElement('option'); o.value = '__new'; o.textContent = 'מתאמן חדש (רושמים שם)'; who.appendChild(o);
      // The trainee who wore this watch last time is offered first, but the name can always be changed.
      who.value = free.some(p => p.id === suggestedId) ? suggestedId : '__new';
      $('#asWhoWrap').hidden = free.length === 0;
      $('#asPName').value = '';
      $('#asPName').placeholder = 'מתאמן ' + (people.length + 1);
      $('#asQuick').hidden = true; $('#asOk').className = 'primary'; $('#asFlag').hidden = true;
      askAssign.quick = false; askAssign.kind = undefined;
      // Her own watch or a studio bracelet: it decides whether the device is remembered with her. A trainee who has a
      // watch from before starts on "watch"; otherwise the setting "type of bracelets" decides. Changing it by hand sticks.
      const kindBox = $('#asKind'), kindIs = () => kindBox.querySelector('input:checked').value;
      kindBox.hidden = !before;
      let kindTouched = false;
      kindBox.onchange = () => { kindTouched = true; showNew(); };
      const showNew = () => {
        $('#asNew').hidden = who.value !== '__new';
        if (!before) return;
        const p = people.find(x => x.id === who.value);
        if (!kindTouched) kindBox.querySelector('input[value="' + (rememberedId(p) ? 'watch' : (studio() ? 'bracelet' : 'watch')) + '"]').checked = true;
        const bracelet = kindIs() === 'bracelet';
        // A trainee whose watch was connected before can get it back with one press, without the browser's list.
        const quick = $('#asQuick');
        // Quick = the browser remembers the watch (no list at all), or else the list is filtered to its name (one entry).
        const onBoard = !!(p && rememberedId(p) && watches.has(rememberedId(p)));                // her watch is connected already
        const direct = !bracelet && !onBoard && !!(p && rememberedId(p) && knownIds.has(rememberedId(p)));   // the browser really has it
        const byName = !bracelet && !onBoard && !direct && !!rememberedName(p);
        quick.hidden = !(direct || byName);
        if (!quick.hidden) quick.textContent = (direct ? 'חיבור מהיר: ' : 'חיבור מהיר (בחירה אחת): ') + (p.deviceName || 'השעון הקודם');
        $('#asOk').className = quick.hidden ? 'primary' : 'ghost';
        // Why there is no one-press connection, so it does not look like a bug: Chrome has to be told to keep devices.
        $('#asFlag').hidden = !(!bracelet && p && rememberedId(p) && !HR.BleSource.canReconnect);
        const on = connectedList();
        $('#asHint').textContent = (p ? (bracelet ? 'מחברים צמיד של הסטודיו עבור ' : 'מחברים שעון של ') + p.name + '.' : 'מחברים שעון למתאמן חדש.') +
          (bracelet ? ' הצמיד לא נשמר למתאמן: באימון הבא בוחרים מחדש מי עונד אותו.' : '') +
          (!bracelet && p && p.deviceName ? ' בפעם הקודמת הוא היה מחובר לשעון "' + p.deviceName + '".' : '') +
          ' בחלון הבא של הדפדפן בוחרים את השעון שלו מהרשימה. אם יש שם כמה מכשירים, מקרבים את השעון למחשב: ליד המכשיר שלו יופיע סמל עוצמת האות מלא.' +
          (on ? ' כבר מחוברים, לא לבחור: ' + on + '.' : '') +
          (numberKey() ? ' ברשימה של הדפדפן מופיע השם שהשעון משדר, לא המספר שלו: ' + numberKey() + '.' : '');
      };
      who.onchange = showNew; showNew();
      dlg.returnValue = '';
      dlg.addEventListener('close', () => {
        if (dlg.returnValue !== 'ok' && dlg.returnValue !== 'quick') return resolve(null);
        askAssign.quick = dlg.returnValue === 'quick';
        askAssign.kind = kindBox.hidden ? undefined : kindIs();
        if (who.value !== '__new') return resolve(people.find(p => p.id === who.value) || null);
        const num = (el, lo, hi, d) => { const v = parseInt(el.value, 10); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
        const p = newPerson({
          name: $('#asPName').value.trim() || $('#asPName').placeholder,
          age: num($('#asAge'), 10, 95, 30), weight: num($('#asWeight'), 30, 200, 70),
          sex: $('#asSex').value === 'm' ? 'm' : 'f'
        });
        people.push(p);
        resolve(p);
      }, { once: true });
      dlg.showModal();
      setTimeout(() => $('#asPName').focus(), 50);
    });
  }

  /** Attach a connected source (Bluetooth watch or the local bridge). Resolves to false when the
      connection was cancelled. A studio bracelet may stay unassigned until "who wears what" is answered. */
  async function attach(devId, src, name, forId, quiet, kindOpt, roomOpt) {
    const old = watches.get(devId);
    const kind = kindOpt || kindOf(devId);
    let person = forId ? people.find(p => p.id === forId) : null;
    // A trainee's own watch goes back to her by itself, with no question: it is personal and does not change.
    if (!person && kind === 'watch') {
      const owner = ownerOfDevice(devId);
      if (owner && !watchOf(owner.id)) person = owner;
      else if (old) person = people.find(p => p.id === old.userId) || null;
    }
    // A watch nobody owns yet: ask whose it is. From then on it is hers.
    if (!person && kind === 'watch') {
      const last = old ? people.find(p => p.id === old.userId) : null;
      person = await askAssign(name, last && last.id);
      if (!person) return false;
    }
    // A bracelet belongs to the studio: the wearer is chosen each time, never taken from the last workout.
    if (!person && kind === 'bracelet' && old) person = people.find(p => p.id === old.userId) || null;

    kinds[devId] = kind;
    const reg = kind === 'bracelet' || devId.startsWith('bridge:') ? ensureBracelet(devId, name) : null;
    const tag = reg ? showLabel(reg.label) : '';
    if (person) {
      const prev = watchOf(person.id);
      if (prev && prev.id !== devId) { ignoreWatch(prev); dropWatch(prev.id); }   // one watch per person; the old one does not rejoin by itself
      if (kind === 'watch') {                               // a personal watch is remembered with its trainee
        person.deviceId = devId; person.deviceName = name;
        person.deviceRaw = (src.device && src.device.name) || '';
      } else {                                              // a bracelet is not: only who wore it last, for the "again" button
        if (person.deviceId === devId) { delete person.deviceId; delete person.deviceName; delete person.deviceRaw; }
        if (reg && !person.guestOf) reg.lastUserId = person.id;
      }
    }
    watches.set(devId, { id: devId, src, userId: person ? person.id : null, name, state: 'on' });
    autoState.ignore.delete(devId);
    if (person && !seatOf(person.id)) {
      const room = roomOpt != null ? roomOpt : (roomId || '');
      if (!boardAt(room).session.ended) enroll(person, room);   // a finished summary is not wiped by a connection
    }
    persist();
    ui.build(); ui.update();
    refillPeople(); renderRoomChip();
    if (quiet) return true;                                // several at once: one summary at the end
    if (!person && kind === 'bracelet') { flash(tag + ' מחובר. בוחרים מי עונד אותו או רושמים שם', '', 8000); openBracelets(); }
    else if (person) flash((tag || shownName(devId, name)) + ' מחובר, משויך אל ' + person.name + roomNote(person.id));
    return true;
  }

  /** Connect a watch. In personal mode the trainee is chosen first and shown on the board with a
      "choosing a watch" mark, so it is clear whose watch is being picked from the browser's list. */
  async function connectWatchCore(opt) {
    // With the local bridge running, all the waiting watches are on one screen. opt.web = the browser's own list.
    if (useBridge() && !opt.web && await bridgeList()) { openCheckin(opt.forId); return; }
    if (!opt.forId && !opt.deviceFirst && !studio()) {
      await refreshKnown();
      const free = people.filter(p => !watchOf(p.id));
      const p = await askAssign('', free[0] && free[0].id, true);
      if (!p) return;
      opt = { ...opt, forId: p.id, quick: askAssign.quick, kind: askAssign.kind };   // quick = false: the trainee chose the browser's list
    }
    // A trainee's watch from last time (opt.quick === false skips this): taken straight from the browser's memory,
    // with no list; or, where Chrome keeps no devices, the list is filtered to that watch's name, so it holds one entry.
    // Only for her own watch: a studio bracelet is picked again each time.
    if (opt.forId && !opt.known && !opt.nameFilter && opt.quick !== false && !opt.web && opt.kind !== 'bracelet' && !studio()) {
      const p = people.find(x => x.id === opt.forId);
      const id = rememberedId(p);
      const known = id && HR.BleSource.canReconnect ? await HR.BleSource.knownDevice(id) : null;
      if (known) opt = { ...opt, known };
      else if (rememberedName(p)) opt = { ...opt, nameFilter: rememberedName(p) };
      else if (opt.quick) flash('השעון הקודם לא נשמר. בוחרים אותו מהרשימה', 'error', 5000);
    }

    ui.pendingId = opt.forId || null;
    if (opt.forId) {
      const p = people.find(x => x.id === opt.forId);
      if (p && !seatOf(p.id) && !here().session.ended) { enroll(p, roomId || ''); ui.build(); }
      ui.update();
    }
    try { await connectWatchInner(opt); }
    finally { ui.pendingId = null; syncLive(); ui.update(); }
  }

  /** One connection attempt at a time. A second click while the browser's own list is still open would not open
      another list (and used to leave the page needing a restart), so it is answered with a message instead. */
  let connecting = false;
  async function connectWatch(opt = {}) {
    if (mode !== 'live') return;
    if (connecting) { flash('מתבצע חיבור. מסיימים קודם את הבחירה בחלון של הדפדפן', 'wait', 5000); return; }
    connecting = true;
    try { await connectWatchCore(opt); }
    finally { connecting = false; }
  }

  /** Shows the connected device's live heart rate and asks whether it is the right one. Resolves to 'ok', 'again' or 'cancel'. */
  function confirmWatch(person, deviceName, getBpm) {
    return new Promise(resolve => {
      const dlg = $('#confirmHr');
      $('#chWho').textContent = person ? person.name : '';
      $('#chDev').textContent = deviceName;
      const draw = () => { const b = getBpm(); $('#chBpm').textContent = b || '--'; $('#chBpm').dataset.live = b ? '1' : ''; };
      draw();
      const timer = setInterval(draw, 500);
      dlg.returnValue = '';
      dlg.addEventListener('close', () => {
        clearInterval(timer);
        resolve(dlg.returnValue === 'ok' ? 'ok' : dlg.returnValue === 'again' ? 'again' : 'cancel');
      }, { once: true });
      dlg.showModal();
    });
  }

  /** What happens to a watch on the board after it was connected: the link drops, comes back, or is gone. */
  function linkState(devId, src, state, info) {
    const w = devId ? watches.get(devId) : null;
    if (!w || w.src !== src) return;
    HR.log(w.name + ': ' + (state === 'reconnecting' ? 'התנתק, מנסה לחבר מחדש' : state === 'disconnected' ? 'נותק' : info && info.again ? 'חזר להתחבר' : state));
    if (state === 'reconnecting') {
      w.state = 'lost'; flash(info.name + ' התנתק, מנסה לחבר מחדש', 'wait', 8000); ui.requestUpdate();
      // Some devices can no longer be reached by the old link at all (an iPhone changes its Bluetooth address, a watch
      // that was away long). Picking it again from the browser's list always works, but the list opens only from a
      // click, so after a while it is offered as a button. The board keeps trying by itself meanwhile.
      clearTimeout(w.offerTimer);
      w.offerTimer = setTimeout(() => {
        const now = watches.get(devId);
        if (!now || now !== w || w.state !== 'lost') return;
        const p = people.find(x => x.id === w.userId);
        const raw = (src.device && src.device.name) || '';
        flash(shownName(devId, w.name) + (p ? ' של ' + p.name : '') + ' עדיין לא חזר. אם הוא בחדר ודולק, לוחצים כדי לחבר אותו מחדש', 'error', 0,
          { label: 'חיבור מחדש', run: () => connectWatch({ forId: w.userId || undefined, deviceFirst: true, quick: false, replace: devId,
              kind: kindOf(devId), nameFilter: /\d{3,}/.test(raw) ? raw : undefined }) });
      }, 45000);
    }
    else if (state === 'connected' && info && info.again) { clearTimeout(w.offerTimer); w.state = 'on'; flash(info.name + ' חזר להיות מחובר'); ui.requestUpdate(); }
    else if (state === 'disconnected') {
      clearTimeout(w.offerTimer);
      watches.delete(devId);
      if (!info || !info.manual) flash(((info && info.name) || 'השעון') + ' התנתק. לוחצים על "חיבור שעון" כדי לחבר שוב', 'error', 12000);
      syncLive(); refillPeople();
    }
  }

  async function connectWatchInner(opt) {
    if (!HR.BleSource.supported) { showHelp(); return; }

    let devId = null, lastBpm = 0, lastAt = 0, stuck = null;
    const src = new HR.BleSource(
      (bpm, dt) => { lastBpm = bpm; lastAt = performance.now(); if (devId) onBpm(devId, bpm, dt); },
      (state, info) => {
        if (state === 'choosing') {
          const p = people.find(x => x.id === opt.forId);
          const on = connectedList();
          const key = opt.nameFilter ? '' : numberKey();
          flash((p ? 'בוחרים את השעון של ' + p.name + ' מהרשימה של הדפדפן' : 'בוחרים את השעון מהרשימה של הדפדפן') +
            (opt.nameFilter ? '. ברשימה יופיע רק ' + opt.nameFilter : '') +
            (key ? '. ברשימה מופיע השם שהשעון משדר: ' + key : '') + (on ? '. כבר מחוברים: ' + on : ''), 'wait', 0);
          // If the browser's window never shows (it can hide behind another window), there is a way out after a while.
          stuck = setTimeout(() => flash('החלון של הדפדפן לא נפתח?', 'wait', 0,
            { label: 'ניסיון חוזר', run: () => { connecting = false; connectWatch({ ...opt, quick: false, known: null, nameFilter: null }); } }), 45000);
        }
        else if (state === 'connecting') flash('מתחבר אל ' + info.name, 'wait', 0);
        else linkState(devId, src, state, info);
      }
    );
    // A device that is on the board must not be connected a second time, except the lost one being picked again.
    const isTaken = id => watches.has(id) && id !== opt.replace;
    try {
      if (opt.known) await src.connectTo(opt.known, opt.waitMs || 8000, isTaken);
      else await src.connect({ all: !!opt.all, nameFilter: opt.nameFilter || null, exclude: uniqueNames().filter(n => n !== opt.nameFilter), isTaken });
    } catch (e) {
      clearTimeout(stuck);
      HR.log('חיבור לא הצליח: ' + ((e && (e.name + ' ' + e.message)) || e));
      if (e && e.message === 'already-connected') {
        const w = watches.get(e.deviceId), p = w && people.find(x => x.id === w.userId);
        if (!opt.batch) flash('"' + e.deviceName + '" כבר מחובר' + (p ? ' אל ' + p.name : '') + '. בוחרים מכשיר אחר', 'error', 15000,
          { label: 'בחירה מהרשימה', run: () => connectWatch({ ...opt, known: null, nameFilter: null, quick: false }) });
        return;
      }
      if (opt.nameFilter && e && e.name === 'NotFoundError') {
        flash('"' + opt.nameFilter + '" לא נמצא. שעון שמחובר למכשיר אחר, או ל-Bluetooth של Windows, לא משדר ולכן לא מופיע: מנתקים אותו שם, מדליקים ומקרבים. אפשר גם לבחור מכל המכשירים', 'error', 20000,
          { label: 'כל המכשירים', run: () => connectWatch({ ...opt, nameFilter: null, quick: false, all: true }) });
        return;
      }
      if (opt.known && !opt.batch) {
        // The list can only be opened by a click, so it is offered as a button.
        flash(e && e.name === 'NotInRange'
          ? (opt.known.name || 'השעון') + ' לא נמצא בטווח. מדליקים אותו ומקרבים, או בוחרים מהרשימה'
          : 'החיבור המהיר נכשל. בוחרים את השעון מהרשימה', 'error', 15000,
          { label: 'בחירה מהרשימה', run: () => connectWatch({ ...opt, known: null, quick: false }) });
        return;
      }
      if (opt.known) return;
      if (e && e.name === 'NotFoundError') {
        flash(opt.all ? 'לא נבחר מכשיר' : 'לא נבחר שעון. השעון לא הופיע ברשימה?', 'error', 15000,
          opt.all ? null : { label: 'הצגת כל המכשירים', run: () => connectWatch({ ...opt, all: true }) });
      } else if (e && e.message === 'no-hr-service') {
        flash((e.deviceName || 'המכשיר') + ' לא משדר דופק. מפעילים בשעון "שידור דופק" ומנסים שוב', 'error', 15000);
      } else if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError' || e.name === 'InvalidStateError')) {
        flash('הדפדפן לא פתח את רשימת המכשירים. לוחצים שוב על "חיבור שעון". אם זה חוזר: מכבים ומדליקים Bluetooth במחשב, או סוגרים לשוניות אחרות שמחוברות ל-Bluetooth', 'error', 20000);
      } else if (e && e.name === 'NetworkError') {
        flash('לא הצלחתי להתחבר אל המכשיר. מקרבים אותו ומוודאים שהוא לא מחובר למכשיר אחר, ואז מנסים שוב', 'error', 15000);
      } else {
        flash('החיבור נכשל: ' + (e && e.message ? e.message : e), 'error', 15000);
      }
      return;
    }
    clearTimeout(stuck);
    const id = src.id;
    let name = src.name;
    // Two devices with the same name (two iPhones): add the short tag so each can be told apart.
    if ([...watches.values()].some(w => w.id !== id && w.name === name)) name += ' · ' + HR.BleSource.shortId(id);

    // The browser's list cannot say whose device is whose (a phone shows up as an address). So, before the
    // device goes onto the trainee's tile, its heart rate is shown: it must match the number on her own watch or phone.
    if (opt.forId && !studio() && !opt.known && !opt.nameFilter) {
      const who = people.find(x => x.id === opt.forId);
      const verdict = await confirmWatch(who, withNumber(id, name), () => (performance.now() - lastAt < 4000 ? lastBpm : 0));
      if (verdict !== 'ok') {
        src.disconnect();
        if (verdict === 'again') return connectWatchInner(opt);   // back to the browser's list, for the same trainee
        flash('החיבור בוטל', '', 4000);
        return;
      }
    }

    const old = watches.get(id);
    if (old && old.src !== src) { old.src.manual = true; old.src._cleanup(); }   // same watch picked twice
    devId = id;
    const ok = await attach(id, src, name, opt.forId, opt.batch, opt.kind);
    if (!ok) { devId = null; if (!old) src.disconnect(); else watches.delete(id); restChip(); flash('החיבור בוטל', '', 4000); }
  }

  /* ---------- watches from before: who arrived today? ---------- */
  /** Devices used before that are not on the board now: a trainee's own watches and the studio's numbered bracelets.
      Not everyone comes to every workout, so they are offered to choose from and never connected all at once. */
  function reconnectTargets() {
    if (mode !== 'live' || !HR.BleSource.supported) return [];
    const own = people.filter(p => rememberedId(p) && kindOf(rememberedId(p)) !== 'bracelet' && !watchOf(p.id) && !watches.has(rememberedId(p)))
      .map(p => ({ deviceId: rememberedId(p), label: p.name, device: shownName(rememberedId(p), p.deviceName || 'שעון'), filter: rememberedName(p), person: p }));
    const studios = bracelets.filter(b => !String(b.id).startsWith('bridge:') && kindOf(b.id) === 'bracelet' && !watches.has(b.id))
      .map(b => ({ deviceId: b.id, label: showLabel(b.label), device: shownName(b.id, b.deviceName || 'צמיד'), filter: /\d{3,}/.test(b.deviceName || '') ? b.deviceName : null, person: null }));
    const parked = [...watches.values()].filter(w => w.waiting && people.some(p => p.id === w.userId))
      .map(w => { const p = people.find(x => x.id === w.userId); return { deviceId: w.id, label: p.name, device: shownName(w.id, w.name), person: p, parked: true }; });
    return [...parked, ...own, ...studios];
  }

  function renderReconnect() {
    const n = reconnectTargets().length;
    for (const b of [$('#btnReconnect'), $('#btnReconnect2')]) {
      b.hidden = n === 0;
      b.textContent = 'שעונים קודמים (' + n + ')';
    }
  }

  // status by device id: 'busy' | 'missed'. probe: what is in the area, by device id: { state, bpm, at, src, pending }
  const pv = { checked: new Set(), status: new Map(), leaving: false, probe: new Map(), run: 0, timer: null };

  async function openPrevious() {
    if (mode !== 'live') return;
    await refreshKnown();
    releaseProbes();
    pv.checked.clear(); pv.status.clear(); pv.leaving = false;
    $('#pvFind').value = '';
    renderPrevious();
    if (!$('#prev').open) $('#prev').showModal();
    clearInterval(pv.timer);
    pv.timer = setInterval(refreshProbeText, 1000);
    probeNearby();
  }

  /* A device that is in the area turns green. While the dialog is open the board tries the devices the browser
     keeps, one at a time; a green row shows the live heart rate and connecting it is immediate. The ones that
     were not chosen are let go when the dialog closes. */
  async function probeNearby() {
    const run = ++pv.run;
    for (const t of reconnectTargets()) {
      if (run !== pv.run || !$('#prev').open) return;
      if (t.parked || connecting || !knownIds.has(t.deviceId) || pv.probe.has(t.deviceId)) continue;
      const rec = { state: 'checking', bpm: 0, at: 0, src: null, pending: null };
      pv.probe.set(t.deviceId, rec);
      renderPrevious();
      rec.pending = (async () => {
        const known = await HR.BleSource.knownDevice(t.deviceId);
        if (!known) { rec.state = 'away'; return; }
        const src = new HR.BleSource(
          bpm => { rec.bpm = bpm; rec.at = performance.now(); },
          state => { if (state === 'reconnecting') { rec.state = 'away'; rec.src = null; src.disconnect(); renderPrevious(); } });
        try { await src.connectTo(known, 6000, id => watches.has(id)); rec.state = 'near'; rec.src = src; }
        catch (e) { rec.state = 'away'; }
      })();
      await rec.pending;
      if (pv.probe.get(t.deviceId) !== rec) { if (rec.src) rec.src.disconnect(); return; }   // the dialog was closed meanwhile
      renderPrevious();
    }
  }

  function releaseProbes() {
    pv.run++;
    for (const [id, rec] of pv.probe) if (rec.src && !watches.has(id)) rec.src.disconnect();
    pv.probe.clear();
  }

  function deviceText(t) {
    const state = pv.status.get(t.deviceId), rec = pv.probe.get(t.deviceId);
    if (t.parked) return t.device + ' · מחובר ומוכן';
    if (state === 'busy') return t.device + ' · מתחבר…';
    if (rec && rec.state === 'near') return t.device + ' · בסביבה' + (rec.bpm && performance.now() - rec.at < 5000 ? ' · דופק ' + rec.bpm : '');
    if (rec && rec.state === 'checking') return t.device + ' · בודק אם בסביבה…';
    if (state === 'missed' || (rec && rec.state === 'away')) return t.device + ' · לא נמצא כרגע';
    return t.device;
  }

  function refreshProbeText() {
    const all = reconnectTargets();
    for (const row of document.querySelectorAll('#pvList .pv-row')) {
      const t = all.find(x => x.deviceId === row.dataset.id);
      if (t) row.querySelector('small').textContent = deviceText(t);
    }
  }

  /** Take a watch that was already connected while checking the area straight onto the board. */
  async function adopt(t, rec) {
    const src = rec.src, id = t.deviceId;
    rec.src = null;
    src.onBpm = (bpm, dt) => onBpm(id, bpm, dt);
    src.onState = (state, info) => linkState(id, src, state, info);
    let name = src.name;
    if ([...watches.values()].some(w => w.id !== id && w.name === name)) name += ' · ' + HR.BleSource.shortId(id);
    const ok = await attach(id, src, name, t.person ? t.person.id : undefined, true, t.person ? 'watch' : 'bracelet');
    if (!ok) src.disconnect();
  }

  function syncGo() {
    const n = pv.checked.size, go = $('#pvGo');
    go.disabled = !n || connecting;
    go.textContent = n ? 'חיבור המסומנים (' + n + ')' : 'חיבור המסומנים';
  }

  function renderPrevious() {
    const list = $('#pvList');
    list.innerHTML = '';
    const q = $('#pvFind').value.trim(), all = reconnectTargets();
    const shown = all.filter(t => !q || t.label.includes(q) || t.device.includes(q));
    $('#pvEmpty').hidden = shown.length > 0;
    for (const t of shown) {
      const state = pv.status.get(t.deviceId);
      const direct = t.parked || (knownIds.has(t.deviceId) && state !== 'missed');      // can it be connected with no browser list?
      const row = document.createElement('div');
      const rec = pv.probe.get(t.deviceId);
      row.className = 'pv-row'; row.dataset.state = state || ''; row.dataset.id = t.deviceId;
      row.dataset.near = t.parked || (rec && rec.state === 'near') ? '1' : '';
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox'; box.checked = pv.checked.has(t.deviceId); box.disabled = !direct || state === 'busy';
      box.addEventListener('change', () => { if (box.checked) pv.checked.add(t.deviceId); else pv.checked.delete(t.deviceId); syncGo(); });
      const text = document.createElement('span'), name = document.createElement('b'), dev = document.createElement('small');
      name.textContent = t.label;
      dev.textContent = deviceText(t);
      text.append(name, dev); label.append(box, text);
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'mini-btn'; btn.disabled = state === 'busy' || connecting;
      btn.textContent = t.parked ? 'הצטרפות' : direct ? 'חיבור' : 'בחירה מהרשימה';
      btn.addEventListener('click', () => (direct ? connectKnown([t]) : pickFromList(t)));
      const ren = document.createElement('button');
      ren.type = 'button'; ren.className = 'mini-btn'; ren.textContent = 'שינוי שם'; ren.title = 'שם משלכם לשעון, במקום השם שהוא משדר';
      ren.addEventListener('click', () => {
        const v = prompt('איך לקרוא לשעון הזה? (ריק: חוזרים לשם שהשעון משדר)', watchNames[t.deviceId] || '');
        if (v !== null) setWatchName(t.deviceId, v);
      });
      const acts = document.createElement('div'); acts.className = 'pv-acts'; acts.append(btn, ren);
      row.append(label, acts);
      list.appendChild(row);
    }
    $('#pvNote').hidden = !all.some(t => !t.parked && !knownIds.has(t.deviceId));
    syncGo();
  }

  /** The browser's list, filtered to that watch when its name singles it out. A list opens only from a click. */
  function pickFromList(t) {
    pv.leaving = true;
    $('#prev').close();
    connectWatch({ forId: t.person ? t.person.id : undefined, deviceFirst: true, quick: false, nameFilter: t.filter || undefined, kind: t.person ? 'watch' : 'bracelet' });
  }

  /** Connect the chosen ones through the devices the browser keeps, one after another. */
  async function connectKnown(targets) {
    if (!targets.length) return;
    if (connecting) { flash('מתבצע חיבור. מסיימים קודם את הבחירה בחלון של הדפדפן', 'wait', 5000); return; }
    connecting = true;
    pv.run++;                                              // stop looking around while connecting
    let ok = 0;
    try {
      for (const t of targets) {
        if (t.parked) {                                    // already connected: it only joins the workout
          const w = watches.get(t.deviceId);
          if (w && w.waiting && joinParked(w)) ok++;
          pv.checked.delete(t.deviceId);
          continue;
        }
        pv.status.set(t.deviceId, 'busy'); renderPrevious();
        const rec = pv.probe.get(t.deviceId);
        if (rec && rec.pending) await rec.pending;
        if (rec && rec.src && rec.src.connected) await adopt(t, rec);
        else {
          const known = await HR.BleSource.knownDevice(t.deviceId);
          if (known) await connectWatchInner({ known, forId: t.person ? t.person.id : undefined, kind: t.person ? 'watch' : 'bracelet', batch: true, waitMs: 8000 });
        }
        pv.probe.delete(t.deviceId);
        pv.checked.delete(t.deviceId);
        if (watches.has(t.deviceId)) { ok++; pv.status.delete(t.deviceId); } else pv.status.set(t.deviceId, 'missed');
      }
    } finally { connecting = false; }
    syncLive(); refillPeople(); ui.update();
    const missed = targets.length - ok;
    flash(ok + ' מתוך ' + targets.length + ' חוברו' + (missed ? '. ליד מי שלא ענה לוחצים "בחירה מהרשימה"' : ''), missed ? 'error' : '', 12000);
    if (!missed) $('#prev').close(); else { renderPrevious(); probeNearby(); }
  }

  $('#btnReconnect').addEventListener('click', openPrevious);
  $('#btnReconnect2').addEventListener('click', openPrevious);
  $('#pvGo').addEventListener('click', () => connectKnown(reconnectTargets().filter(t => pv.checked.has(t.deviceId))));
  $('#pvFind').addEventListener('input', renderPrevious);
  $('#pvFind').addEventListener('keydown', e => { if (e.key === 'Enter') e.preventDefault(); });
  $('#prev').addEventListener('click', e => { if (e.target === $('#prev')) $('#prev').close(); });
  $('#prev').addEventListener('close', () => {
    clearInterval(pv.timer); releaseProbes();
    // Bracelets come back without a wearer: ask who wears which (unless the browser's list is about to open).
    if (!auto && !pv.leaving && [...watches.values()].some(w => kindOf(w.id) === 'bracelet' && !w.userId)) openBracelets();
    pv.leaving = false;
  });

  /* ---------- automatic connection ----------
     As soon as a watch that the computer can reach is switched on, it goes onto the board by itself, under
     the name it had last time. A new one appears as "שעון N" until someone writes the name (press its tile).
     Through the local bridge this covers every watch that broadcasts. In the browser alone it covers the
     devices Chrome keeps: chosen once from its list, with the flag that lets it keep them. */
  // ignore: watches disconnected by hand, by device id -> the room they were in then
  const autoState = { busy: false, ignore: new Map(), retryAt: new Map(), fails: new Map(), asked: new Map(), source: '' };
  const ignoreWatch = w => autoState.ignore.set(w.id, ((w.userId && seatOf(w.userId)) || here()).room);

  /* ---------- the watches of the running classes ----------
     Which watch is whose, kept on the computer while the class runs. Whatever cuts a watch (a reload, a crash,
     the bridge stopping), it goes back to the same trainee by itself, with "automatic" on or off. It is forgotten
     when the class ends or the watch is disconnected on purpose. */
  const LINKS = 'hr.class';
  let links = {};                 // device id -> { u: trainee, room, name, kind }
  try {
    const c = JSON.parse(localStorage.getItem(LINKS));
    if (c && Date.now() - c.at < 20 * 60000) {
      links = c.links || {};
      for (const [id, room] of c.off || []) autoState.ignore.set(id, room);
    }
  } catch (e) { /* nothing kept */ }

  function syncLinks() {
    for (const w of watches.values()) {
      const at = w.userId && !w.waiting ? seatOf(w.userId) : null;
      if (at) links[w.id] = { u: w.userId, room: at.room, name: w.name, kind: kindOf(w.id) };
      else delete links[w.id];
    }
    for (const [id, l] of Object.entries(links)) {
      if (!watches.has(id) && (!people.some(p => p.id === l.u) || watchOf(l.u))) delete links[id];
    }
    try { localStorage.setItem(LINKS, JSON.stringify({ at: Date.now(), links, off: [...autoState.ignore] })); }
    catch (e) { /* no room: the watches are chosen again after a reload */ }
  }
  function forgetLinks(room) {
    for (const [id, l] of Object.entries(links)) if (l.room === room) delete links[id];
  }
  /** Class watches that are not on the board. */
  const missingLinks = () => Object.entries(links)
    .filter(([id, l]) => !watches.has(id) && !autoState.ignore.has(id) && people.some(p => p.id === l.u) && !watchOf(l.u));
  const linkRoom = l => (rooms.some(r => r.id === l.room) ? l.room : (roomId || ''));

  /** In the browser: the class watches it still knows go back on the board at once, marked as trying, and are
      tried until they answer, exactly like a watch that dropped. */
  async function recoverBrowser() {
    const wanted = missingLinks().filter(([id]) => !id.startsWith('bridge:'));
    if (!wanted.length || !HR.BleSource.canReconnect) return;
    let list;
    try { list = await navigator.bluetooth.getDevices(); } catch (e) { return; }
    let added = false;
    for (const [id, l] of wanted) {
      const dev = list.find(d => d.id === id), p = people.find(x => x.id === l.u);
      if (!dev || !p || watches.has(id) || watchOf(p.id)) continue;
      const src = new HR.BleSource((bpm, dt) => onBpm(id, bpm, dt), (state, info) => linkState(id, src, state, info));
      watches.set(id, { id, src, userId: p.id, name: l.name, state: 'lost' });
      if (!seatOf(p.id)) enroll(p, linkRoom(l));
      src.adopt(dev);
      added = true;
    }
    if (added) { persist(); ui.build(); ui.update(); refillPeople(); renderRoomChip(); }
  }

  /** After a reload: say so when watches of the class cannot come back without the browser's list. */
  function warnUnreachable() {
    const n = missingLinks().filter(([id]) => !id.startsWith('bridge:')).length;
    if (mode !== 'live' || !n) return;
    flash(n === 1 ? 'שעון אחד לא חזר לבד אחרי הרענון' : n + ' שעונים לא חזרו לבד אחרי הרענון', 'error', 0,
      { label: 'איך מתקנים', run: showHelp });
  }

  const autoName = (id, kind) => {
    const label = labelOf(id);
    return /^\d+$/.test(label) ? (kind === 'bracelet' ? 'צמיד ' : 'שעון ') + label : label;
  };

  /** Who a device that just connected goes to: the owner of a personal watch, or else a stand-in named by the
      device's number (a new watch keeps it as its owner; a bracelet is named again at every workout). */
  function autoOwner(id, deviceName, kind) {
    if (kind === 'watch') { const o = ownerOfDevice(id); if (o && !watchOf(o.id)) return o; }
    ensureBracelet(id, deviceName);
    let p = people.find(x => x.guestOf === id && !watchOf(x.id));
    if (!p) { p = newPerson({ name: autoName(id, kind), guestOf: id }); people.push(p); }
    return p;
  }

  async function autoAttach(id, src, rawName) {
    const link = links[id];                                // a watch of a running class goes back to who had it
    const kind = (link && link.kind) || kindOf(id);        // before the device gets its number
    let name = rawName;
    if ([...watches.values()].some(w => w.id !== id && w.name === name)) name += ' · ' + HR.BleSource.shortId(id);
    const had = link && people.find(x => x.id === link.u && !watchOf(x.id));
    const p = had || autoOwner(id, name, kind);
    const at = seatOf(p.id), room = at ? at.room : had ? linkRoom(link) : arrivalRoom(p);
    if (room === null) { src.disconnect(); return false; }
    const ok = await attach(id, src, name, p.id, true, kind, room);
    if (ok) { HR.log(name + ': חובר אוטומטית אל ' + p.name); flash(p.name + ' מחובר' + roomNote(p.id), '', 5000); }
    return ok;
  }

  /** Through the bridge: connect every watch it sees (three at a time) and put the connected ones on the board. */
  async function autoBridge(list) {
    let pending = 0;
    // automatic connection off: only the permanent watches, and the watches of a running class
    const skip = id => !auto && !isPermanent(id) && !links[id];
    list = [...list].sort((a, b) => (links[bridgeId(b)] ? 1 : 0) - (links[bridgeId(a)] ? 1 : 0));
    for (const d of list) {
      const id = bridgeId(d);
      if (skip(id)) continue;
      if (watches.has(id) || autoState.ignore.has(id)) { autoState.asked.delete(id); continue; }
      if (d.connected) {
        autoState.asked.delete(id);
        const src = { disconnect() { if (!d.legacy) bridgeCommand('disconnect', d.id); } };
        await autoAttach(id, src, d.name || 'שעון דרך הגשר');
        startBridgePolling();
      } else if (autoState.asked.has(id)) {
        if (Date.now() - autoState.asked.get(id) < 25000) pending++;
        else { bridgeCommand('disconnect', d.id); autoState.asked.delete(id); autoState.retryAt.set(id, Date.now() + (links[id] ? 5000 : 30000)); }
      }
    }
    for (const d of list) {
      if (pending >= 3) break;
      const id = bridgeId(d);
      if (skip(id)) continue;
      if (d.legacy || d.connected || watches.has(id) || autoState.ignore.has(id) || autoState.asked.has(id) || (autoState.retryAt.get(id) || 0) > Date.now()) continue;
      if (await bridgeCommand('connect', d.id)) { autoState.asked.set(id, Date.now()); pending++; }
    }
  }

  /** In the browser: try one of the devices Chrome keeps at each turn; one that does not answer is left for a while. */
  async function autoBrowser() {
    if (!HR.BleSource.canReconnect) return;
    let list;
    try { list = await navigator.bluetooth.getDevices(); } catch (e) { return; }
    const now = Date.now();
    // Every attempt on a device that is not there holds the computer's radio for a few seconds, and the watches that
    // are working share it: with watches on the board the attempts are spaced out.
    if (watches.size && now - (autoState.lastTry || 0) < 15000) return;
    // A watch on the board has just dropped: leave the radio to it, and look for others once things are steady.
    if (watches.size && HR.BleSource.lastDrop && performance.now() - HR.BleSource.lastDrop < 60000) return;
    const dev = list.filter(d => (auto || isPermanent(d.id)) && !watches.has(d.id) && !autoState.ignore.has(d.id) && (autoState.retryAt.get(d.id) || 0) <= now)
      .sort((a, b) => (autoState.fails.get(a.id) || 0) - (autoState.fails.get(b.id) || 0))[0];
    if (!dev) return;
    autoState.lastTry = now;
    const src = new HR.BleSource(() => {}, state => { if (state === 'reconnecting') src.disconnect(); });
    src.background = true;                                 // last in line, after the watches of the board
    try { await src.connectTo(dev, 6000, x => watches.has(x)); }
    catch (e) {
      const n = (autoState.fails.get(dev.id) || 0) + 1;
      autoState.fails.set(dev.id, n);
      autoState.retryAt.set(dev.id, Date.now() + Math.min(watches.size ? 180000 : 45000, 7000 * n));
      return;
    }
    if (watches.has(dev.id)) { src.manual = true; src._cleanup(); return; }   // on the board already: its link is not touched
    if ((!auto && !isPermanent(dev.id)) || mode !== 'live' || !openForArrivals()) { src.disconnect(); return; }
    autoState.fails.delete(dev.id);
    src.onBpm = (bpm, dt) => onBpm(dev.id, bpm, dt);
    src.onState = (state, info) => linkState(dev.id, src, state, info);
    await autoAttach(dev.id, src, src.name);
  }

  function renderAuto() {
    const b = $('#btnAuto'), can = autoState.source !== '' || HR.BleSource.canReconnect;
    b.textContent = !auto ? 'אוטומטי: כבוי' : can ? 'אוטומטי: פעיל' : 'אוטומטי: לא זמין';
    b.setAttribute('aria-pressed', String(auto && can));
  }

  async function autoTick() {
    const due = missingLinks().length > 0;                 // class watches are brought back with "automatic" off too
    if ((!due && ((!auto && !hasPermanent()) || !openForArrivals())) || mode !== 'live' || connecting || autoState.busy) return;
    // someone is choosing by hand (the check-in list only stops the general automatic connection, not the permanent watches)
    if (document.querySelector('#assign[open], #confirmHr[open], #prev[open], #bracelets[open], #rooms[open]' + (auto ? ', #checkin[open]' : ''))) return;
    autoState.busy = true;
    try {
      const list = useBridge() ? await bridgeList() : null;
      autoState.source = list ? 'bridge' : HR.BleSource.canReconnect ? 'browser' : '';
      renderAuto();
      // Bracelets released by a new workout stay on the board under their number until someone writes who wears them.
      let renamed = false;
      if (auto) for (const w of watches.values()) if (!w.userId) { w.userId = autoOwner(w.id, w.name, kindOf(w.id)).id; renamed = true; }
      if (renamed) { persist(); syncLive(); refillPeople(); }
      await recoverBrowser();
      if (list) await autoBridge(list); else if (auto || hasPermanent()) await autoBrowser();
    } catch (e) { HR.log('חיבור אוטומטי: ' + ((e && e.message) || e)); }
    finally { autoState.busy = false; }
  }
  setInterval(autoTick, 3000);

  $('#btnAuto').addEventListener('click', () => {
    if (auto && autoState.source === '' && !HR.BleSource.canReconnect) {
      showHelp();
      flash('חיבור אוטומטי דורש את הגשר המקומי, או ש-Chrome ישמור מכשירים (הסבר בעזרה)', 'error', 10000);
      return;
    }
    auto = !auto;
    if (auto) { autoState.ignore.clear(); autoState.retryAt.clear(); }
    persist(); renderAuto(); autoTick();
  });

  /** The lock button of the tile's window, and the fields it closes. Only a trainee's own watch can be locked. */
  function applyDetailLock(id) {
    const w = watchOf(id), can = !!w && kindOf(w.id) === 'watch', on = can && isLocked(w.id);
    $('#dLock').hidden = !can;
    $('#dPerm').hidden = !can;
    $('#dPerm').textContent = can && isPermanent(w.id) ? '⭐ משתמש קבוע (ביטול)' : '☆ משתמש קבוע';
    $('#dLock').textContent = on ? '🔒 ביטול נעילה' : '🔓 נעילת הגדרות';
    $('#dLockNote').hidden = !on;
    for (const el of document.querySelectorAll('#detail .d-edit :is(input, select, button)')) el.disabled = on;
  }
  $('#dLock').addEventListener('click', () => {
    const id = ui.openId, w = id && watchOf(id);
    if (!w) return;
    if (locks[w.id]) delete locks[w.id]; else locks[w.id] = true;
    persist(); applyDetailLock(id); refillPeople(); ui.update();
  });

  $('#dPerm').addEventListener('click', () => {
    const id = ui.openId, w = id && watchOf(id);
    if (!w) return;
    if (permanents[w.id]) { delete permanents[w.id]; flash('השעון כבר לא קבוע', '', 4000); }
    else { permanents[w.id] = true; flash('השעון קבוע: בכל אימון הוא יצטרף לבד ברגע שהוא בטווח', '', 6000); }
    persist(); applyDetailLock(id); ui.update();
  });

  /** Give a watch a name of the studio's own (empty = back to the name it broadcasts). */
  function setWatchName(id, name) {
    name = String(name || '').trim().slice(0, 24);
    if (name) watchNames[id] = name; else delete watchNames[id];
    persist(); refillPeople(); ui.update();
    if ($('#prev').open) renderPrevious();
  }

  /* ---------- the tile's window: who is it, and in which room ---------- */
  ui.onDetail = id => {
    const p = people.find(x => x.id === id);
    if (!p) return;
    $('#dNameIn').value = p.guestOf ? '' : p.name;
    $('#dNameIn').placeholder = p.name;
    $('#dAge').value = p.age; $('#dWeight').value = p.weight; $('#dSex').value = p.sex === 'm' ? 'm' : 'f';
    const wt = watchOf(id);
    $('#dWatchWrap').hidden = !wt;
    $('#dWatchName').value = wt ? shownName(wt.id, wt.name) : '';
    $('#dWatchName').placeholder = wt ? wt.name : '';
    applyDetailLock(id);
    const names = $('#dPeople'); names.innerHTML = '';
    for (const x of people) if (x.id !== id && !x.guestOf && !watchOf(x.id)) { const o = document.createElement('option'); o.value = x.name; names.appendChild(o); }
    const sel = $('#dRoom'); sel.innerHTML = '';
    const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; sel.appendChild(o); };
    const seat = seatOf(id), at = seat ? seat.room : (roomId || '');
    if (!at) add('', 'בוחרים חדר');
    for (const r of rooms) add(r.id, r.name);
    sel.value = at;
  };

  /** A new name for the trainee on this tile; the name of an existing trainee moves the watch (and what was
      measured) to her. The watch keeps its identification either way. */
  function renameTrainee(fromId, name) {
    const from = people.find(p => p.id === fromId);
    if (!from || (!from.guestOf && from.name === name)) return;
    if (personLocked(from)) { flash('השעון נעול. מבטלים את הנעילה כדי לשנות', 'error', 5000); return false; }
    const w = watchOf(fromId);
    const target = people.find(p => p.id !== fromId && !p.guestOf && p.name.trim() === name);
    if (!target) {
      from.name = name; delete from.guestOf;
      for (const b of boards.values()) b.session.updateProfile(from.id, from);
      if (w && kindOf(w.id) === 'bracelet' && braceletOf(w.id)) braceletOf(w.id).lastUserId = from.id;
    } else {
      if (watchOf(target.id)) { flash(target.name + ' כבר מחובר לשעון אחר', 'error', 6000); return false; }
      if (personLocked(target)) { flash(target.name + ' משויך לשעון נעול', 'error', 6000); return false; }
      if (w) {
        w.userId = target.id;
        if (kindOf(w.id) === 'watch') {
          target.deviceId = w.id; target.deviceName = w.name; target.deviceRaw = (w.src.device && w.src.device.name) || '';
          if (from.deviceId === w.id) { delete from.deviceId; delete from.deviceName; delete from.deviceRaw; }
        } else if (braceletOf(w.id)) braceletOf(w.id).lastUserId = target.id;
      }
      const b = seatOf(fromId), u = b && b.session.byId(fromId);
      if (u) {
        if (seatOf(target.id)) b.session.removeUser(fromId);
        else { u.id = target.id; b.session.updateProfile(target.id, target); target.room = b.room; }
        if (b.key) b.unsaved = true;
      }
      if (from.guestOf) people = people.filter(p => p !== from);
    }
    persist(); syncLive(); refillPeople(); ui.update();
    flash('השם עודכן: ' + name, '', 4000);
  }

  $('#dSave').addEventListener('click', () => {
    const id = ui.openId, name = $('#dNameIn').value.trim(), room = $('#dRoom').value;
    $('#detail').close();
    if (!id) return;
    if (personLocked(people.find(x => x.id === id)) || isLocked((watchOf(id) || {}).id)) return;   // locked: nothing changes
    const wt = watchOf(id);                             // the name of the watch, before the trainee may change
    if (wt) {
      const v = $('#dWatchName').value.trim();
      if (v !== shownName(wt.id, wt.name)) setWatchName(wt.id, v === wt.name ? '' : v);
    }
    // Age, weight and sex decide the zones and the calories.
    const own = people.find(x => x.id === id);
    if (own) {
      const num = (el, lo, hi, d) => { const v = parseInt(el.value, 10); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
      const prof = { age: num($('#dAge'), 10, 95, own.age), weight: num($('#dWeight'), 30, 200, own.weight), sex: $('#dSex').value === 'm' ? 'm' : 'f' };
      if (prof.age !== own.age || prof.weight !== own.weight || prof.sex !== own.sex) {
        Object.assign(own, prof);
        for (const b of boards.values()) b.session.updateProfile(own.id, own);
        persist(); refillPeople(); ui.update();
        flash('הפרטים של ' + own.name + ' עודכנו', '', 4000);
      }
    }
    const seat = seatOf(id), moving = !!(room && seat && seat.room !== room);
    // Before any room was chosen, choosing one here is choosing it for the whole screen.
    if (moving && !roomId) pickRoom(room);
    else if (moving) moveTrainee(id, room);
    const p = people.find(x => x.id === id);
    const renamed = !name || renameTrainee(id, name) !== false;
    if (moving) {
      persist(); showRoom(); refillPeople();
      if (renamed) flash((name || (p && p.name) || '') + ' עכשיו בחדר ' + nameOfRoom(room), '', 5000);
    }
  });
  $('#dNameIn').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#dSave').click(); } });
  $('#bridgeIn').addEventListener('change', e => { bridgeOpt = e.target.checked; persist(); autoTick(); });

  /* Local bridge (tools/hr_bridge.py): reads every watch through Windows, for watches the browser
     cannot see. Only tried when the board itself runs on this computer. Each watch it finds is a
     device 'bridge:<address>', so any number of them can be on the board together. */
  const BRIDGE = 'http://127.0.0.1:5174';
  const bridgeId = d => 'bridge:' + d.id;
  async function bridgeGet(path) {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 1200);
    try { const r = await fetch(BRIDGE + path, { cache: 'no-store', signal: c.signal }); return r.ok ? await r.json() : null; }
    catch (e) { return null; }
    finally { clearTimeout(t); }
  }
  /** The bridge's watches, or null when it is not running. An old single-watch bridge answers with one watch. */
  async function bridgeList() {
    const j = await bridgeGet('/devices');
    if (!j) return null;
    if (Array.isArray(j.devices)) return j.devices;
    return [{ id: 'main', name: j.name || 'שעון דרך הגשר', connected: !!j.connected, state: j.connected ? 'connected' : 'idle', bpm: j.bpm, age: j.age, rssi: null, legacy: true }];
  }
  /** Commands to the bridge: connect to a waiting watch, or let go of one. */
  async function bridgeCommand(cmd, id) {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 4000);
    try { const r = await fetch(BRIDGE + '/' + cmd + '?id=' + encodeURIComponent(id), { method: 'POST', signal: c.signal }); return r.ok; }
    catch (e) { return false; }
    finally { clearTimeout(t); }
  }
  const wait = ms => new Promise(r => setTimeout(r, ms));

  /** Connect one waiting watch and put it on a trainee. Resolves to true once it is on the board. */
  async function assignDevice(dev, person) {
    const id = bridgeId(dev);
    if (ci.busy.has(id)) return false;
    ci.busy.add(id); ciRender();
    try {
      if (!dev.legacy) {
        if (!(await bridgeCommand('connect', dev.id))) { flash('הגשר לא ענה. בודקים שהוא פועל', 'error', 8000); return false; }
        let on = false;
        for (let i = 0; i < 30 && !on; i++) {
          await wait(500);
          const l = await bridgeList();
          const d = l && l.find(x => x.id === dev.id);
          on = !!(d && d.connected);
        }
        if (!on) {
          bridgeCommand('disconnect', dev.id);
          flash('לא הצלחתי להתחבר אל ' + (dev.name || 'השעון') + '. מקרבים אותו ומנסים שוב', 'error', 10000);
          return false;
        }
      }
      let name = dev.name || 'שעון דרך הגשר';
      if ([...watches.values()].some(w => w.id !== id && w.name === name)) name += ' · ' + HR.BleSource.shortId(dev.id);
      const src = { disconnect() { if (!dev.legacy) bridgeCommand('disconnect', dev.id); } };   // frees the watch: it waits and advertises again
      const ok = await attach(id, src, name, person.id);
      if (!ok) return false;
      startBridgePolling();
      return true;
    } finally { ci.busy.delete(id); ciRender(); }
  }

  /* ---------- check-in: every waiting watch on one screen, each one onto its trainee ----------
     The bridge lists all the watches that are broadcasting, with their signal strength. A watch
     held next to the computer has a much stronger signal than the rest, so it is recognised and put
     on the trainee that is selected. The same list works by hand: select a trainee, press "assign". */
  const ci = { active: null, list: null, timer: null, near: null, nearSince: 0, busy: new Set(), rows: new Map(), msg: '', polling: false, pSig: '' };
  const NEAR_DBM = -58, NEAR_GAP = 10, NEAR_MS = 1200;
  const sigLevel = r => (r == null ? -1 : r >= -50 ? 4 : r >= -60 ? 3 : r >= -70 ? 2 : r >= -80 ? 1 : 0);
  const devNum = d => brNum(braceletOf(bridgeId(d)) || { label: '' });
  const activePerson = () => people.find(p => p.id === ci.active) || null;

  /** The next trainee after this one who has no watch yet. */
  function ciAdvance(fromId) {
    const n = people.length, start = people.findIndex(p => p.id === fromId);
    for (let k = 1; k <= n; k++) { const p = people[(start + k) % n]; if (!watchOf(p.id)) return p.id; }
    return null;
  }

  function beep() {
    try {
      const a = new (window.AudioContext || window.webkitAudioContext)();
      const o = a.createOscillator(), g = a.createGain();
      o.frequency.value = 880; g.gain.value = 0.08; o.connect(g); g.connect(a.destination); o.start();
      setTimeout(() => { o.stop(); a.close(); }, 130);
    } catch (e) { /* no sound: the screen shows it */ }
  }

  async function assignActive(dev) {
    const p = activePerson();
    if (!p) return;
    const ok = await assignDevice(dev, p);
    if (!ok) return;
    ci.msg = p.name + ' ← ' + (labelOf(bridgeId(dev)) || dev.name);
    ci.active = ciAdvance(p.id);
    beep(); ciRender();
  }

  function ciRender() {
    const dlg = $('#checkin');
    if (!dlg.open) return;
    // trainees: rebuilt only when something changed, so a click is never lost to a redraw
    const sig = ci.active + '#' + people.map(p => p.id + ':' + p.name + ':' + (watchOf(p.id) ? (labelOf(watchOf(p.id).id) || watchOf(p.id).name) : '')).join('|');
    if (sig !== ci.pSig) {
      ci.pSig = sig;
      const ul = $('#ciPeople'); ul.innerHTML = '';
      $('#ciPeopleEmpty').hidden = people.length > 0;
      for (const p of people) {
        const w = watchOf(p.id);
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'ci-person'; b.setAttribute('aria-pressed', String(p.id === ci.active));
        const nm = document.createElement('span'); nm.textContent = p.name;
        const st = document.createElement('small'); st.textContent = w ? '✓ ' + (labelOf(w.id) || w.name) : 'ממתין לשעון'; st.dataset.on = w ? '1' : '';
        b.append(nm, st);
        b.addEventListener('click', () => { ci.active = p.id; ciRender(); });
        li.appendChild(b); ul.appendChild(li);
      }
    }
    $('#ciCount').textContent = people.filter(p => watchOf(p.id)).length + ' מתוך ' + people.length;
    $('#ciMsg').textContent = ci.msg;
    $('#ciOffline').hidden = !!ci.list;

    const box = $('#ciDevs');
    const list = (ci.list || []).slice().sort((a, b) => devNum(a) - devNum(b) || String(a.name).localeCompare(String(b.name)) || a.id.localeCompare(b.id));
    $('#ciDevsEmpty').hidden = !ci.list || list.length > 0;
    const keep = new Set();
    list.forEach((d, i) => {
      keep.add(d.id);
      let r = ci.rows.get(d.id);
      if (!r) { r = makeCiRow(d.id); ci.rows.set(d.id, r); }
      if (box.children[i] !== r.el) box.insertBefore(r.el, box.children[i] || null);
      updateCiRow(r, d);
    });
    for (const [id, r] of ci.rows) if (!keep.has(id)) { r.el.remove(); ci.rows.delete(id); }
  }

  function makeCiRow(id) {
    const el = document.createElement('div');
    el.className = 'ci-dev';
    el.innerHTML = `
      <input class="ci-label" type="text" maxlength="8" inputmode="numeric" aria-label="מספר השעון" autocomplete="off">
      <div class="ci-dinfo"><b class="ci-dname"></b><small class="ci-dsub"></small></div>
      <span class="ci-sig" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
      <span class="ci-bpm num">--</span>
      <div class="ci-act"></div>`;
    const r = { el, id, dev: null, actSig: null, label: el.querySelector('.ci-label'), dname: el.querySelector('.ci-dname'), dsub: el.querySelector('.ci-dsub'), sig: el.querySelector('.ci-sig'), bpm: el.querySelector('.ci-bpm'), act: el.querySelector('.ci-act') };
    // The number stays with this watch from now on: match it to the sticker on the watch.
    r.label.addEventListener('change', () => {
      const b = braceletOf(bridgeId({ id })) || ensureBracelet(bridgeId({ id }), r.dev ? r.dev.name : '');
      const typed = r.label.value.trim();
      b.label = /^\d$/.test(typed) ? '0' + typed : typed || b.label;      // 7 -> 07
      persist(); ci.pSig = ''; ciRender(); ui.update();
    });
    return r;
  }

  function updateCiRow(r, d) {
    r.dev = d;
    const id = bridgeId(d), w = watches.get(id), owner = w && people.find(p => p.id === w.userId);
    const busy = ci.busy.has(id);
    if (document.activeElement !== r.label) r.label.value = labelOf(id) || '';
    r.dname.textContent = d.name || 'שעון';
    r.dsub.textContent = 'מזהה ' + HR.BleSource.shortId(d.id) + (d.rssi != null ? ' · ' + d.rssi + ' dBm' : '');
    r.sig.dataset.lvl = String(sigLevel(d.rssi));
    const live = d.connected && d.bpm > 0 && d.age != null && d.age < 5;
    r.bpm.textContent = live ? d.bpm : '--'; r.bpm.dataset.live = live ? '1' : '';
    r.el.dataset.state = w ? 'assigned' : busy ? 'busy' : 'idle';
    r.el.dataset.near = ci.near === d.id ? '1' : '';
    const p = activePerson();
    const sig = [w ? w.userId : '', busy ? 1 : 0, p ? p.id + p.name : '', owner ? owner.name : ''].join('|');
    if (r.actSig === sig) return;
    r.actSig = sig;
    r.act.innerHTML = '';
    if (owner) {
      const o = document.createElement('span'); o.className = 'ci-owner'; o.textContent = owner.name;
      const x = document.createElement('button'); x.type = 'button'; x.className = 'mini-btn'; x.textContent = 'ביטול';
      x.addEventListener('click', () => { ignoreWatch(w); dropWatch(id); leaveRoom(w.userId); syncLive(); showRoom(); takeSnapshot(); refillPeople(); ci.pSig = ''; ciRender(); });
      r.act.append(o, x);
    } else if (busy) {
      const s = document.createElement('span'); s.className = 'ci-busy'; s.textContent = 'מתחבר…'; r.act.appendChild(s);
    } else {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ci-assign'; b.disabled = !p;
      b.textContent = p ? 'שייך ל' + p.name : 'בוחרים מתאמן';
      b.addEventListener('click', () => assignActive(r.dev));
      r.act.appendChild(b);
    }
  }

  /** The waiting watch that is clearly closest to the computer, if any. */
  function ciDetectTap() {
    const cand = ci.list.filter(d => d.state === 'idle' && d.rssi != null && !watches.has(bridgeId(d)) && !ci.busy.has(d.id)).sort((a, b) => b.rssi - a.rssi);
    const best = cand[0], next = cand[1];
    const near = best && best.rssi >= NEAR_DBM && (!next || best.rssi - next.rssi >= NEAR_GAP) ? best : null;
    if (!near) { ci.near = null; return; }
    if (ci.near !== near.id) {
      ci.near = near.id; ci.nearSince = Date.now();
      const r = ci.rows.get(near.id);
      if (r) r.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    if ($('#ciTap').checked && activePerson() && Date.now() - ci.nearSince >= NEAR_MS) {
      ci.near = null;
      assignActive(near);
    }
  }

  async function ciTick() {
    if (ci.polling) return;
    ci.polling = true;
    try {
      ci.list = await bridgeList();
      if (ci.list) { for (const d of ci.list) ensureBracelet(bridgeId(d), d.name || ''); ciDetectTap(); }
      ciRender();
    } finally { ci.polling = false; }
  }

  /** Open the check-in screen. auto = only when the bridge is running (a new workout starting). */
  async function openCheckin(forId, auto) {
    if (mode !== 'live') return;
    const list = await bridgeList();
    if (!list && auto) return;
    const dlg = $('#checkin');
    ci.list = list; ci.msg = ''; ci.near = null; ci.pSig = ''; ci.rows.clear(); $('#ciDevs').innerHTML = '';
    ci.active = forId && people.some(p => p.id === forId) ? forId : ciAdvance(null);
    if (!dlg.open) dlg.showModal();
    ciRender();
    clearInterval(ci.timer);
    ci.timer = setInterval(ciTick, 1000);
    ciTick();
  }

  $('#checkin').addEventListener('close', () => { clearInterval(ci.timer); ci.timer = null; syncLive(); ui.update(); });
  $('#ciDone').addEventListener('click', () => $('#checkin').close());
  $('#ciWeb').addEventListener('click', () => { const f = ci.active; $('#checkin').close(); connectWatch({ forId: f || undefined, web: true }); });
  $('#ciAddForm').addEventListener('submit', e => {
    e.preventDefault();
    const inp = $('#ciAddName'), name = inp.value.trim();
    if (!name) return;
    const p = newPerson({ name });
    people.push(p); persist(); refillPeople();
    ci.active = p.id; inp.value = ''; ci.pSig = ''; ciRender();
  });

  let bridgeTimer = null, bridgeMisses = 0;
  function startBridgePolling() {
    if (bridgeTimer) return;
    bridgeTimer = setInterval(async () => {
      const mine = [...watches.values()].filter(w => w.id.startsWith('bridge:'));
      if (!mine.length) { clearInterval(bridgeTimer); bridgeTimer = null; return; }
      const list = await bridgeList();
      if (!list) {
        if (++bridgeMisses < 3) return;                   // one slow answer is not a stopped bridge
        bridgeMisses = 0;
        for (const w of mine) watches.delete(w.id);
        flash('הגשר המקומי נעצר. מפעילים שוב את start_bridge.bat', 'error', 12000);
        syncLive(); refillPeople(); ui.update();
        return;
      }
      bridgeMisses = 0;
      for (const w of mine) {
        const d = list.find(x => bridgeId(x) === w.id);
        if (d && d.connected && d.bpm > 0 && d.age != null && d.age < 5) {
          if (w.state === 'lost') HR.log(shownName(w.id, w.name) + ': חזר אחרי ' + Math.round((Date.now() - (w.lostAt || Date.now())) / 1000) + ' שניות');
          onBpm(w.id, d.bpm, 1);
        } else if (w.state !== 'lost' && watches.get(w.id)) {
          w.state = 'lost'; w.lostAt = Date.now(); w.drops = (w.drops || 0) + 1;
          HR.log(shownName(w.id, w.name) + ': התנתק מהגשר (פעם ' + w.drops + ')' + (d && d.rssi != null ? ', קליטה ' + d.rssi + ' dBm' : ''));
          ui.update();
        }
      }
    }, 1000);
  }

  function fillLog() {
    const list = HR.readLog();
    $('#logText').textContent = list.length ? list.slice(-30).reverse().join('\n') : 'אין תקלות רשומות.';
  }
  $('#logCopy').addEventListener('click', async e => {
    try { await navigator.clipboard.writeText(navigator.userAgent + '\n' + HR.readLog().join('\n')); e.target.textContent = 'הועתק'; }
    catch (x) { e.target.textContent = 'לא הצלחתי להעתיק'; }
  });

  function showHelp() {
    fillLog();
    $('#helpUnsupported').hidden = HR.BleSource.supported || useBridge();
    $('#help').showModal();
  }

  /* ---------- settings: people & watches ---------- */
  function refillPeople() {
    renderReconnect();
    syncAwake();
    const shown = people.map(p => (p.deviceId ? { ...p, deviceName: shownName(p.deviceId, p.deviceName) } : p));
    ui.fillPeople(shown, id => {
      const w = watchOf(id);
      return w && { name: kindOf(w.id) === 'bracelet' ? labelOf(w.id) + ' · ' + shownName(w.id, w.name) : shownName(w.id, w.name), state: w.state };
    }, studio());
    for (const tr of document.querySelectorAll('#peopleTable tbody tr')) {
      if (!personLocked(people.find(x => x.id === tr.dataset.id))) continue;
      tr.classList.add('locked');
      tr.title = 'השעון נעול. מבטלים את הנעילה בחלון של הכרטיס';
      for (const el of tr.querySelectorAll('input, select, .w-del')) el.disabled = true;
    }
  }

  /* ---------- studio bracelets: who wears which one ---------- */
  const brDraft = new Map();      // what was typed in the dialog, kept while it is redrawn
  const brNum = b => parseInt((String(b.label).match(/(\d+)\s*$/) || [])[1], 10) || 1e9;

  function captureBracelets() {
    for (const r of document.querySelectorAll('#brList .br-row')) {
      brDraft.set(r.dataset.id, {
        label: r.querySelector('.br-label').value, who: r.querySelector('.br-who').value,
        nName: r.querySelector('.br-nname').value, nAge: r.querySelector('.br-nage').value,
        nWeight: r.querySelector('.br-nweight').value, nSex: r.querySelector('.br-nsex').value
      });
    }
  }

  function renderBracelets() {
    const list = $('#brList');
    list.innerHTML = '';
    // Only the studio's bracelets are listed here: a trainee's own watch is already hers.
    const live = [...watches.values()].filter(w => kindOf(w.id) === 'bracelet').sort((a, b) => brNum(braceletOf(a.id) || {}) - brNum(braceletOf(b.id) || {}));
    $('#brEmpty').hidden = live.length > 0;
    $('#brOk').hidden = live.length === 0;
    const away = bracelets.filter(b => !watches.has(b.id));
    $('#brAway').hidden = away.length === 0;
    // Each number is a button: the browser's list then holds only that device (it is filtered to the name the device
    // broadcasts, e.g. "H1_92319"), because the list itself can never show the number written on the bracelet.
    const awayBox = $('#brAway');
    awayBox.innerHTML = '';
    if (away.length) {
      awayBox.append('רשומים ולא מחוברים כרגע (לוחצים על מספר כדי לחבר אותו): ');
      for (const b of away) {
        const raw = String(b.deviceName || '').replace(/ · [a-z0-9]{4}$/i, '');
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'mini-btn';
        btn.textContent = b.label;
        btn.title = raw ? 'בחלון של הדפדפן יופיע בשם ' + raw : 'פותח את הרשימה של הדפדפן';
        btn.addEventListener('click', () => connectWatch({ deviceFirst: true, quick: false, kind: 'bracelet',
          nameFilter: /\d{3,}/.test(raw) && !String(b.id).startsWith('bridge:') ? raw : undefined }));
        awayBox.append(btn, ' ');
      }
    }

    for (const w of live) {
      const b = braceletOf(w.id) || { label: w.name };
      const d = brDraft.get(w.id) || {};
      const row = document.createElement('div');
      row.className = 'br-row';
      row.dataset.id = w.id;
      row.dataset.state = w.state;
      row.innerHTML = `
        <div class="br-id">
          <input type="text" class="br-label" maxlength="16" aria-label="שם הצמיד" autocomplete="off">
          <small class="br-dev"></small>
        </div>
        <div class="br-pick">
          <select class="br-who" aria-label="מי עונד את הצמיד"></select>
          <button type="button" class="mini-btn br-prev" hidden></button>
        </div>
        <div class="br-new" hidden>
          <input type="text" class="br-nname" maxlength="24" dir="auto" autocomplete="off" aria-label="שם המתאמן החדש" placeholder="שם המתאמן">
          <input type="number" class="br-nage" min="10" max="95" inputmode="numeric" aria-label="גיל" value="30">
          <input type="number" class="br-nweight" min="30" max="200" inputmode="numeric" aria-label="משקל" value="70">
          <select class="br-nsex" aria-label="מין"><option value="f">נקבה</option><option value="m">זכר</option></select>
        </div>`;
      row.querySelector('.br-label').value = d.label != null ? d.label : b.label;
      const short = HR.BleSource.shortId(w.id);
      row.querySelector('.br-dev').textContent = w.id.startsWith('bridge:') || w.name.includes(short) ? w.name : w.name + ' · ' + short;
      row.querySelector('.br-dev').title = 'מזהה Bluetooth של הצמיד: ' + w.id;

      const who = row.querySelector('.br-who');
      const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; who.appendChild(o); };
      add('', 'בוחרים מתאמן…');
      for (const p of people) add(p.id, p.name);
      add('__new', '＋ מתאמן חדש');
      who.value = d.who != null ? d.who : (w.userId || '');
      if (who.value !== (d.who != null ? d.who : (w.userId || ''))) who.value = '';
      const nw = row.querySelector('.br-new');
      // The bracelet is not given to its last wearer by itself. One press puts her back when it is the same person.
      const prevBtn = row.querySelector('.br-prev');
      const prevP = b.lastUserId ? people.find(p => p.id === b.lastUserId) : null;
      if (prevP) prevBtn.textContent = 'שוב: ' + prevP.name;
      prevBtn.addEventListener('click', () => { who.value = prevP.id; sync(); });
      const sync = () => {
        nw.hidden = who.value !== '__new'; row.dataset.set = who.value ? '1' : '';
        prevBtn.hidden = !prevP || who.value === prevP.id;
      };
      who.addEventListener('change', () => { sync(); if (!nw.hidden) row.querySelector('.br-nname').focus(); });
      row.querySelector('.br-nname').value = d.nName || '';
      if (d.nAge) row.querySelector('.br-nage').value = d.nAge;
      if (d.nWeight) row.querySelector('.br-nweight').value = d.nWeight;
      if (d.nSex) row.querySelector('.br-nsex').value = d.nSex;
      sync();
      list.appendChild(row);
    }
  }

  function openBracelets() {
    if (mode !== 'live') return;
    const dlg = $('#bracelets');
    if (dlg.open) captureBracelets(); else brDraft.clear();
    renderBracelets();
    $('#brErr').hidden = true;
    if (!dlg.open) dlg.showModal();
  }

  /** Returns an error text, or '' once everything was applied. */
  function applyBracelets() {
    const rows = [...document.querySelectorAll('#brList .br-row')];
    const num = (el, lo, hi, d) => { const v = parseInt(el.value, 10); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
    const used = new Set();
    for (const r of rows) {
      const v = r.querySelector('.br-who').value;
      if (!v || v === '__new') continue;
      if (used.has(v)) return 'מתאמן אחד לא יכול לעבוד עם שני צמידים. בוחרים מתאמן אחר באחד מהם.';
      used.add(v);
    }
    for (const r of rows) {
      const id = r.dataset.id, w = watches.get(id);
      if (!w) continue;
      const b = braceletOf(id);
      const label = r.querySelector('.br-label').value.trim();
      if (b && label) b.label = label;
      const v = r.querySelector('.br-who').value;
      let person = null;
      if (v === '__new') {
        person = newPerson({
          name: r.querySelector('.br-nname').value.trim() || ('מתאמן ' + (people.length + 1)),
          age: num(r.querySelector('.br-nage'), 10, 95, 30), weight: num(r.querySelector('.br-nweight'), 30, 200, 70),
          sex: r.querySelector('.br-nsex').value === 'm' ? 'm' : 'f'
        });
        people.push(person);
      } else if (v) person = people.find(p => p.id === v) || null;
      const was = w.userId ? seatOf(w.userId) : null;
      // A trainee who moves from her own watch to a studio bracelet: her watch is let go of (one device per trainee),
      // so the board shows the bracelet. Her watch stays remembered with her for another day.
      if (person) for (const o of [...watches.values()]) {
        if (o.id !== id && o.userId === person.id && kindOf(o.id) !== 'bracelet') {
          ignoreWatch(o); dropWatch(o.id);
          flash(shownName(o.id, o.name) + ' של ' + person.name + ' נותק. מעכשיו מוצג אצלה ' + showLabel(labelOf(id) || w.name), '', 6000);
        }
      }
      w.userId = person ? person.id : null;
      if (person && was && !seatOf(person.id)) enroll(person, was.room);
      if (b && person) b.lastUserId = person.id;            // for the "again" button next time
    }
    persist();
    syncLive();
    refillPeople();
    restChip();
    return '';
  }

  $('#brOk').addEventListener('click', () => {
    const err = applyBracelets();
    const e = $('#brErr');
    e.textContent = err; e.hidden = !err;
    if (!err) { $('#bracelets').close('ok'); flash('השיוך נשמר', '', 4000); }
  });
  $('#brConnect').addEventListener('click', () => { captureBracelets(); connectWatch(); });
  // "Assign watches": the check-in screen when the bridge is running, otherwise the bracelets list (studio).
  $('#btnBracelets').addEventListener('click', async () => {
    const list = useBridge() ? await bridgeList() : null;
    if (list) openCheckin(); else openBracelets();
  });
  $('#bracelets').addEventListener('click', e => { if (e.target === $('#bracelets')) $('#bracelets').close(); });
  $('#equipIn').addEventListener('change', e => {
    if (settings.open) applyPeopleEdits();
    equip = e.target.value === 'studio' ? 'studio' : 'personal';
    persist(); applyEquip(); refillPeople(); syncLive(); ui.update();
  });
  function applyPeopleEdits() {
    if (mode !== 'live') return;
    people = ui.readPeople(people);
    persist();
    syncLive();
  }
  ui.onPeople = async (act, id) => {
    if ($('#settings').open) applyPeopleEdits();          // keep what was typed before the table is rebuilt
    if (act === 'watch') await connectWatch({ forId: id });
    else if (act === 'unwatch' || act === 'leave') {       // leave: a card with no watch to disconnect
      const w = watchOf(id), p = people.find(x => x.id === id);
      if (w) { ignoreWatch(w); dropWatch(w.id); }
      const off = leaveRoom(id);
      syncLive(); showRoom(); takeSnapshot();             // showRoom: a summary on screen is drawn again
      const kept = '. הנתונים נשמרו, וחיבור מחדש מחזיר אותם';
      if (w) flash(w.name + ' נותק' + (off ? ' והוסר מהמסך' + kept : ''), '', 6000);
      else if (off) flash('הכרטיס של ' + (p ? p.name : 'המתאמן') + ' הוסר מהמסך' + kept, '', 6000);
    }
    else if (act === 'remove') {
      const p = people.find(x => x.id === id);
      if (personLocked(p)) { flash('השעון של ' + p.name + ' נעול. מבטלים את הנעילה כדי להסיר', 'error', 5000); return; }
      if (!p || !confirm('להסיר את ' + p.name + ' מהלוח?')) return;
      const w = watchOf(id); if (w) { ignoreWatch(w); dropWatch(w.id); }
      people = people.filter(x => x.id !== id);
      persist(); syncLive();
    }
    refillPeople(); ui.update();
  };
  $('#btnAddPerson').addEventListener('click', () => {
    applyPeopleEdits();
    people.push(newPerson());
    persist(); syncLive(); refillPeople();
    const rows = document.querySelectorAll('#peopleTable tbody tr');
    const last = rows[rows.length - 1];
    if (last) { const inp = last.querySelector('.r-name-in'); inp.focus(); inp.select(); }
  });

  /* ---------- controls ---------- */
  $('#speedIn').value = String(speed);
  $('#layoutIn').value = layout;
  $('#speedIn').addEventListener('change', e => { speed = parseInt(e.target.value, 10); demo.setSpeed(speed); persist(); });
  $('#layoutIn').addEventListener('change', e => { layout = e.target.value; applyLayout(); persist(); setTimeout(() => ui.update(), 0); });

  const settings = $('#settings');
  function fillSettings() { ui.fillRoster(roster); refillPeople(); fillRooms(); }
  $('#btnSettings').addEventListener('click', fillSettings);
  settings.addEventListener('close', () => {
    const rv = settings.returnValue;
    settings.returnValue = '';
    if (rv !== 'start' && rv !== 'save') return;
    if (mode === 'demo') { roster = ui.readRoster(roster); persist(); startDemo(); }
    else { applyPeopleEdits(); captureRooms(); }
  });
  document.addEventListener('keydown', e => {
    if ((e.key === 's' || e.key === 'S' || e.key === 'ד') && !e.target.closest('input,select')) fillSettings();
  });

  $('#btnEnd').addEventListener('click', () => {
    if (confirm('לסיים את האימון ולהציג סיכום?')) endWorkout();
  });
  $('#btnBack').addEventListener('click', () => {
    session.ended = false; setSaveNote('');
    if (mode === 'demo') { ui.showLive(); demo.start(); } else {
      // the watches were let go when the workout ended: let this room's watches join again
      for (const w of watches.values()) if (w.waiting && w.userId && here().session.byId(w.userId)) { w.waiting = false; if (w.src) w.src.idle = false; }
      for (const [id, room] of [...autoState.ignore]) {
        const owner = ownerOfDevice(id);
        if (room === here().room && !(owner && here().left.has(owner.id))) autoState.ignore.delete(id);
      }
      autoState.retryAt.clear();
      Object.assign(links, Object.fromEntries(here().heldLinks || []));   // and go back to who had them
      showRoom(); takeSnapshot();
    }
  });
  $('#btnNew').addEventListener('click', () => newWorkout(false));   // the workout was ended and saved already

  $('#btnWatch').addEventListener('click', () => connectWatch());
  $('#btnWatch2').addEventListener('click', () => connectWatch());
  const toggleDemo = () => setMode(mode === 'demo' ? 'live' : 'demo');
  $('#btnDemo').addEventListener('click', toggleDemo);
  $('#btnDemo2').addEventListener('click', toggleDemo);
  $('#btnHelp').addEventListener('click', showHelp);
  $('#btnHelp2').addEventListener('click', showHelp);

  // Signed-in build only: the login page sets HR_AUTH before it loads the board.
  if (window.HR_AUTH && typeof window.HR_AUTH.logout === 'function') {
    $('#btnLogout').hidden = false;
    $('#btnLogout').addEventListener('click', () => { if (confirm('לצאת מהחשבון במחשב הזה?')) window.HR_AUTH.logout(); });
  }

  window.addEventListener('resize', () => ui.update());
  applyLayout();
  applyEquip();
  fillSettings();
  renderRoomChip();
  renderAuto();
  $('#bridgeWrap').hidden = isLocal;
  $('#bridgeIn').checked = bridgeOpt;
  const snapshot = readSnapshot();
  restoreSnapshot(snapshot);
  setMode(mode);
  const classWatches = Object.keys(links).length;
  if (mode === 'live' && snapshot.length) flash('האימון שהיה פתוח שוחזר. ' + (classWatches ? 'מחבר את השעונים מחדש…' : 'מחברים שוב את השעונים דרך "שעונים קודמים"'), 'wait', 15000);
  if (classWatches) setTimeout(async () => { await autoTick(); setTimeout(warnUnreachable, 1500); }, 300);
  if (mode === 'live' && !roomName() && !showAll) openRooms();    // first run: ask which room before anything starts

  if (params.get('summary') === '1') endWorkout();   // handy for design checks
})(window.HR);
