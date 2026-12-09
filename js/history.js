/* Server storage and the trainee logbook.
   HR.Api talks to server/server.js. HR.History is the dialog that lays one trainee's workouts side by side. */
(function (HR) {
  const $ = s => document.querySelector(s);

  /* ---------- api ---------- */
  const token = () => { try { return localStorage.getItem('hr.token') || ''; } catch (e) { return ''; } };

  async function call(method, url, body) {
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (token()) headers.Authorization = 'Bearer ' + token();
    const r = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    return r.json();
  }

  /* ---------- the logbook without a server ----------
     A copy of the site with no server behind it (the published page) keeps the logbook in this browser instead,
     and answers the same questions from the workouts saved here. It stays on this computer and this browser. */
  const LOGBOOK = 'hr.logbook', MAX_LOCAL = 500;
  const Local = {
    read() {
      try { const j = JSON.parse(localStorage.getItem(LOGBOOK)); return j && j.sessions && typeof j.sessions === 'object' ? j : { sessions: {} }; }
      catch (e) { return { sessions: {} }; }
    },
    write(db) {
      const ids = Object.keys(db.sessions).sort((a, b) => db.sessions[a].startedAt - db.sessions[b].startedAt);
      while (ids.length > MAX_LOCAL) delete db.sessions[ids.shift()];
      for (;;) {
        try { localStorage.setItem(LOGBOOK, JSON.stringify(db)); return; }
        catch (e) { if (ids.length <= 1) throw e; delete db.sessions[ids.shift()]; }   // no room left: the oldest goes first
      }
    },
    save(p) {
      if (!p || !p.id || !Array.isArray(p.results) || !p.results.length) throw new Error('no results');
      const db = Local.read();
      db.sessions[p.id] = {
        id: p.id, startedAt: p.startedAt, durationS: p.durationS, room: p.room || '',
        results: p.results.map(r => ({ id: r.id, name: r.name, watch: String(r.watch || '').slice(0, 40), age: r.age, weight: r.weight, sex: r.sex, maxHr: r.maxHr, avgHr: r.avgHr, peakHr: r.peakHr, kcal: r.kcal, points: r.points, zoneSecs: r.zoneSecs }))
      };
      Local.write(db);
      return { ok: true, id: p.id };
    },
    remove(id) { const db = Local.read(); delete db.sessions[id]; Local.write(db); return { ok: true }; },
    athletes() {
      const by = new Map();
      for (const s of Object.values(Local.read().sessions)) for (const r of s.results) {
        let a = by.get(r.id);
        if (!a) by.set(r.id, a = { id: r.id, name: r.name, age: r.age, weight: r.weight, sex: r.sex, sessions: 0, lastAt: 0 });
        a.sessions++;
        if (s.startedAt >= a.lastAt) Object.assign(a, { lastAt: s.startedAt, name: r.name, age: r.age, weight: r.weight, sex: r.sex });
      }
      return [...by.values()].sort((a, b) => b.lastAt - a.lastAt || String(a.name).localeCompare(String(b.name), 'he'));
    },
    history(id) {
      const rows = [];
      for (const s of Object.values(Local.read().sessions)) {
        const r = s.results.find(x => x.id === id);
        if (r) rows.push({ sessionId: s.id, startedAt: s.startedAt, durationS: s.durationS, room: s.room, watch: r.watch || '', maxHr: r.maxHr, avgHr: r.avgHr, peakHr: r.peakHr, kcal: r.kcal, points: r.points, zoneSecs: r.zoneSecs, who: r });
      }
      rows.sort((a, b) => b.startedAt - a.startedAt);
      if (!rows.length) return { athlete: null, sessions: [] };
      const w = rows[0].who;
      return { athlete: { id, name: w.name, age: w.age, weight: w.weight, sex: w.sex }, sessions: rows.slice(0, 300).map(({ who, ...s }) => s) };
    },
    removeAthlete(id) {
      const db = Local.read();
      for (const k of Object.keys(db.sessions)) {
        db.sessions[k].results = db.sessions[k].results.filter(r => r.id !== id);
        if (!db.sessions[k].results.length) delete db.sessions[k];
      }
      Local.write(db);
      return { ok: true };
    }
  };

  // Relative URLs, so the board works from a sub-folder (a copy of the site under /fitness/) and never
  // talks to another application's /api at the root of the domain.
  const local = () => HR.Api.available === false;       // no studio server behind this page: the logbook is in the browser
  const later = fn => new Promise(resolve => resolve(fn()));   // answers in the same shape as the server's
  HR.Api = {
    available: null,       // null until checked; false on a static copy of the site, which has no server behind it
    saveSession: payload => (local() ? later(() => Local.save(payload)) : call('POST', 'api/sessions', payload)),
    removeSession: id => (local() ? later(() => Local.remove(id)) : call('DELETE', 'api/sessions/' + encodeURIComponent(id))),
    athletes: () => (local() ? later(() => Local.athletes()) : call('GET', 'api/athletes')),
    history: id => (local() ? later(() => Local.history(id)) : call('GET', 'api/athletes/' + encodeURIComponent(id) + '/history')),
    removeAthlete: id => (local() ? later(() => Local.removeAthlete(id)) : call('DELETE', 'api/athletes/' + encodeURIComponent(id)))
  };

  /* Is there a studio server behind this page? Without one (a static copy of the site) the logbook is kept in
     this browser instead, instead of failing every minute. */
  // A copy published inside another site sets window.HR_NO_API before this file: nothing to ask there.
  (async () => {
    if (window.HR_NO_API) HR.Api.available = false;
    else {
      try { const j = await call('GET', 'api/health'); HR.Api.available = !!(j && j.ok === true); }
      catch (e) { HR.Api.available = e && e.status === 401; }     // 401 = a server that wants a token: it exists
    }
    document.body.dataset.api = HR.Api.available ? 'on' : 'off';
  })();

  /* ---------- logbook ---------- */
  const fmtTime = s => { s = Math.round(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const fmtDate = ms => new Date(ms).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric', year: '2-digit' });
  const fmtClock = ms => new Date(ms).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
  const hardSecs = s => s.zoneSecs[3] + s.zoneSecs[4] + s.zoneSecs[5];

  const METRICS = {
    points: { label: 'נקודות מאמץ', get: s => Math.floor(s.points), fmt: v => String(Math.round(v)) },
    avgHr:  { label: 'דופק ממוצע', get: s => s.avgHr, fmt: v => String(Math.round(v)) },
    kcal:   { label: 'קלוריות', get: s => Math.round(s.kcal), fmt: v => String(Math.round(v)) },
    hard:   { label: 'הזמן באזורים 3–5', get: hardSecs, fmt: fmtTime }
  };

  let current = null;   // { athlete, sessions } newest first
  let metric = 'points';
  let roomFilter = '*';  // '*' = every room, otherwise the room name ('' = workouts without a room)

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function setMsg(text) {
    const m = $('#hiMsg');
    m.textContent = text || '';
    m.hidden = !text;
  }

  async function open(athleteId) {
    const dlg = $('#history');
    setMsg('טוען…');
    $('#hiBody').hidden = true;
    if (!dlg.open) dlg.showModal();
    $('#hiLocal').hidden = HR.Api.available !== false;
    let list;
    try {
      list = await HR.Api.athletes();
    } catch (e) {
      setMsg(e.status === 401 ? 'השרת דורש מפתח גישה, והוא לא הוגדר בדפדפן הזה.' : 'אין חיבור לשרת, ולכן אי אפשר להציג את היומן. מפעילים את השרת עם start_server.bat.');
      return;
    }
    const known = list.filter(a => a.sessions > 0);
    const sel = $('#hiWho');
    sel.innerHTML = '';
    for (const a of known) { const o = el('option', '', a.name); o.value = a.id; sel.appendChild(o); }
    if (!known.length) { setMsg('עדיין לא נשמר אף אימון. האימון הראשון נשמר מעצמו, בזמן האימון ובסיומו.'); return; }
    const want = athleteId && known.some(a => a.id === athleteId) ? athleteId : known[0].id;
    sel.value = want;
    setMsg(athleteId && want !== athleteId ? 'למתאמן הזה אין עדיין אימונים שמורים.' : '');
    await show(want);
  }

  async function show(id) {
    try { current = await HR.Api.history(id); }
    catch (e) { setMsg('לא הצלחתי לטעון את היומן.'); return; }
    roomFilter = '*';
    $('#hiBody').hidden = false;
    render();
  }

  /** One plain sentence instead of a wall of numbers. */
  function leadText(m, vals) {
    const n = vals.length;
    if (n === 1) return 'אימון אחד שמור. בפעם הבאה אפשר יהיה להשוות אליו.';
    const last = vals[n - 1], prev = vals[n - 2];
    const avg = vals.reduce((a, b) => a + b, 0) / n;
    let change;
    if (prev === 0 || m.fmt(last) === m.fmt(prev)) change = m.fmt(last) === m.fmt(prev) ? 'בדיוק כמו באימון שלפניו' : 'באימון שלפניו לא נמדד כלום';
    else {
      const pc = Math.round(Math.abs(last - prev) / prev * 100);
      change = pc === 0 ? 'כמעט בדיוק כמו באימון שלפניו' : (last > prev ? pc + '% יותר' : pc + '% פחות') + ' מהאימון שלפניו';
    }
    return `${m.label} באימון האחרון: ${m.fmt(last)}, ${change}. ממוצע ב-${n} אימונים: ${m.fmt(avg)}. הכי גבוה עד היום: ${m.fmt(Math.max(...vals))}.`;
  }

  function render() {
    const { athlete } = current;
    if (!athlete || !current.sessions.length) { $('#hiBody').hidden = true; return; }

    // Compare like with like: a spinning class and a pilates class are not measured against each other.
    const roomsSeen = [...new Set(current.sessions.map(s => s.room || ''))];
    const rsel = $('#hiRoom');
    rsel.hidden = roomsSeen.length < 2;
    rsel.innerHTML = '';
    const opt = (v, t) => { const o = el('option', '', t); o.value = v; rsel.appendChild(o); };
    opt('*', 'כל החדרים');
    for (const r of roomsSeen) opt(r, r || 'ללא חדר');
    if (roomFilter !== '*' && !roomsSeen.includes(roomFilter)) roomFilter = '*';
    rsel.value = roomFilter;
    const sessions = roomFilter === '*' ? current.sessions : current.sessions.filter(s => (s.room || '') === roomFilter);
    const m = METRICS[metric];
    const chrono = [...sessions].reverse();            // oldest first
    const vals = chrono.map(m.get);

    $('#hiSub').textContent = `גיל ${athlete.age}, ${sessions.length === 1 ? 'אימון אחד' : sessions.length + ' אימונים'}`;
    $('#hiLead').textContent = leadText(m, vals);
    for (const b of document.querySelectorAll('#hiTabs button')) b.setAttribute('aria-pressed', String(b.dataset.m === metric));
    drawTrend(chrono, vals, m);

    const tbody = $('#hiTable tbody');
    tbody.innerHTML = '';
    sessions.forEach((s, i) => {
      const older = sessions[i + 1];
      const tr = el('tr');
      const date = el('td'); date.append(el('span', 'num', fmtDate(s.startedAt)), el('span', 'hi-clock num', fmtClock(s.startedAt)));

      const zones = el('td'); zones.append(zoneBar(s));

      const vs = el('td', 'num');
      const a = Math.floor(s.points), b = older ? Math.floor(older.points) : 0;
      if (older && b > 0) {
        const pc = Math.round((a - b) / b * 100);
        vs.textContent = pc === 0 ? '=' : (pc > 0 ? '+' : '−') + Math.abs(pc) + '%';
      } else vs.textContent = '·';

      tr.append(date,
        el('td', '', s.room || '·'),
        el('td', 'hi-watch', s.watch || '·'),
        el('td', 'num', fmtTime(s.durationS)),
        el('td', 'num hi-key', String(a)),
        el('td', 'num', String(s.avgHr)),
        el('td', 'num', String(s.peakHr)),
        el('td', 'num', String(Math.round(s.kcal))),
        zones, vs);
      tbody.appendChild(tr);
    });
  }

  /** Time in each zone, as the width of one thin bar. */
  function zoneBar(s) {
    const total = s.zoneSecs.slice(1).reduce((a, b) => a + b, 0);
    const bar = el('span', 'hi-zones');
    bar.title = HR.ZONES.slice(1).map(z => `${z.tag} ${fmtTime(s.zoneSecs[z.id])}`).join('  ·  ');
    if (total <= 0) return bar;
    for (const z of HR.ZONES.slice(1)) {
      if (s.zoneSecs[z.id] <= 0) continue;
      const seg = el('i');
      seg.style.flexGrow = s.zoneSecs[z.id];
      seg.style.background = z.color;
      bar.appendChild(seg);
    }
    return bar;
  }

  /** One metric across workouts: a bare line with the values written next to the points.
      Time runs right to left, like the live chart. */
  function drawTrend(chrono, vals, m) {
    const W = 680, H = 190, left = 76, right = 76, top = 26, bottom = 28;
    const lo = Math.min(...vals), hi = Math.max(...vals);
    const flat = hi === lo;
    const n = vals.length;
    const x = i => (n === 1 ? W / 2 : W - right - (i / (n - 1)) * (W - left - right));
    const y = v => (flat ? (top + H - bottom) / 2 : H - bottom - ((v - lo) / (hi - lo)) * (H - top - bottom));
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', m.label + ' לאורך האימונים');
    const add = (tag, attrs, text) => {
      const e = document.createElementNS(NS, tag);
      for (const k in attrs) e.setAttribute(k, attrs[k]);
      if (text != null) e.textContent = text;
      svg.appendChild(e); return e;
    };
    // two ruled lines: the lowest and the highest value
    const rules = flat ? [lo] : [lo, hi];
    for (const v of rules) {
      add('line', { x1: left - 14, x2: W - right + 14, y1: y(v), y2: y(v), stroke: 'rgb(150 160 230 / .2)', 'stroke-dasharray': '2 5' });
      add('text', { x: left - 24, y: y(v) + 4, 'text-anchor': 'end', fill: 'var(--ink-dim)', 'font-size': 13 }, m.fmt(v));
    }
    if (n > 1) add('polyline', { points: vals.map((v, i) => x(i).toFixed(1) + ',' + y(v).toFixed(1)).join(' '), fill: 'none', stroke: 'var(--ink)', 'stroke-width': 2, 'stroke-linejoin': 'round' });
    vals.forEach((v, i) => {
      const latest = i === n - 1;
      add('circle', { cx: x(i), cy: y(v), r: latest ? 5.5 : 3.5, fill: latest ? 'var(--ink)' : 'var(--panel)', stroke: 'var(--ink)', 'stroke-width': 2 });
      if (n <= 8 || latest) add('text', { x: x(i), y: y(v) - 12, 'text-anchor': 'middle', fill: 'var(--ink)', 'font-size': latest ? 16 : 13, 'font-weight': latest ? 800 : 600 }, m.fmt(v));
    });
    add('text', { x: x(0), y: H - 6, 'text-anchor': 'middle', fill: 'var(--ink-dim)', 'font-size': 12 }, fmtDate(chrono[0].startedAt));
    if (n > 1) add('text', { x: x(n - 1), y: H - 6, 'text-anchor': 'middle', fill: 'var(--ink-dim)', 'font-size': 12 }, fmtDate(chrono[n - 1].startedAt));
    const host = $('#hiChart');
    host.innerHTML = '';
    host.appendChild(svg);
  }

  /* ---------- wiring ---------- */
  $('#hiWho').addEventListener('change', e => show(e.target.value));
  $('#hiRoom').addEventListener('change', e => { roomFilter = e.target.value; if (current) render(); });
  $('#hiTabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-m]');
    if (!b) return;
    metric = b.dataset.m;
    if (current) render();
  });
  $('#hiDelete').addEventListener('click', async () => {
    if (!current || !current.athlete) return;
    const a = current.athlete;
    if (!confirm('למחוק את כל ההיסטוריה של ' + a.name + '? אי אפשר לשחזר.')) return;
    try { await HR.Api.removeAthlete(a.id); } catch (e) { setMsg('המחיקה נכשלה.'); return; }
    open();
  });
  const dlg = $('#history');
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
  $('#btnHistory').addEventListener('click', () => open());

  HR.History = { open };
})(window.HR);
