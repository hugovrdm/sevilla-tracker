// Descarga los datos públicos de ESPN y regenera src/data.json.
// Uso: node scripts/update.mjs   (Node 18 o superior, sin dependencias)
// Lo ejecuta cada noche .github/workflows/update.yml; también se puede lanzar a mano.

const SEV = 243;
const LEAGUE = "esp.1";
const SITE = `https://site.api.espn.com/apis/site/v2/sports/soccer/${LEAGUE}`;
const WEB = `https://site.web.api.espn.com/apis/site/v2/sports/soccer/${LEAGUE}`;
const STAND = `https://site.api.espn.com/apis/v2/sports/soccer/${LEAGUE}/standings`;
const PEN_XG = 0.76;

// ---------- utilidades ----------
const madridDate = iso => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
const minuteOf = d => String(d || "").replace(/'\+/, "+").trim();
const wall = p => (p && p.wallclock ? Date.parse(p.wallclock) : NaN);
const r1 = x => Math.round(x * 10) / 10;
const r3 = x => Math.round(x * 1000) / 1000;

async function getJSON(url, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { "user-agent": "sevilla-tracker (github pages)" } });
      if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
      return await r.json();
    } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise(res => setTimeout(res, 1500 * (i + 1)));
    }
  }
}

// ---------- calendario y resultados ----------
function eventsFromSchedule(j) {
  return (j.events || []).map(e => {
    const c = e.competitions[0], h = c.competitors.find(x => x.homeAway == "home"), a = c.competitors.find(x => x.homeAway == "away");
    const done = !!(c.status?.type?.completed ?? e.status?.type?.completed);
    const sc = x => x.score == null ? null : typeof x.score == "object" ? +(x.score.value ?? x.score.displayValue) : +x.score;
    return { id: e.id, iso: e.date, d: madridDate(e.date), h: +h.team.id, a: +a.team.id, r: done ? [sc(h), sc(a)] : null };
  });
}

// ---------- detalle de un partido (summary) ----------
const SHOT_RES = t => /^goal|penalty---scored/.test(t) ? "G" : /on-target|saved/.test(t) ? "S" : /blocked/.test(t) ? "B" : /woodwork|post|bar/.test(t) ? "W" : /off-target|missed/.test(t) ? "O" : null;
const isShotType = t => !!t && t != "own-goal" && SHOT_RES(t) != null && /shot|goal|penalty|woodwork/.test(t);

// Texto del gol como lo guarda la página: "Assisted by ..." si hay asistencia; si no, la descripción del remate.
function goalText(t, own) {
  if (own) return "Own goal.";
  let s = String(t || "").replace(/^Goal!.*?\d+\.\s+/, "").replace(/^.*?\([^)]*\)\s+/, "");
  const i = s.indexOf("Assisted by");
  if (i > 0) s = s.slice(i);
  return s.trim();
}

function extractMatch(s) {
  const comp = s.header.competitions[0];
  const H = comp.competitors.find(x => x.homeAway == "home"), A = comp.competitors.find(x => x.homeAway == "away");
  const home = +H.team.id, away = +A.team.id;
  const byName = {};
  for (const c of comp.competitors) { byName[c.team.displayName] = +c.team.id; byName[c.team.name] = +c.team.id; byName[c.team.shortDisplayName] = +c.team.id; }
  const teamOf = p => p?.team?.id ? +p.team.id : byName[p?.team?.displayName] ?? null;
  const box = {};
  for (const t of s.boxscore?.teams || []) {
    const st = Object.fromEntries((t.statistics || []).map(x => [x.name, +x.displayValue]));
    box[+t.team.id] = [st.possessionPct ?? 50, st.totalShots ?? 0, st.shotsOnTarget ?? 0];
  }
  const cm = (s.commentary || []).filter(c => c.play).map(c => ({ ...c.play, _t: c.text || c.play.text || "" }));

  // tiros (también sirven para entrenar el xG)
  const shots = [];
  for (const p of cm) {
    const ty = p.type?.type || "";
    if (!isShotType(ty) || p.fieldPositionX == null) continue;
    const tx = p.text || "";
    shots.push({
      team: teamOf(p), min: minuteOf(p.clock?.displayValue), w: wall(p),
      pl: p.participants?.[0]?.athlete?.displayName || "", x: p.fieldPositionX, y: p.fieldPositionY,
      res: SHOT_RES(ty), head: /header/i.test(tx) || /header/.test(ty) ? 1 : 0, pen: /penalty/.test(ty) || /penalty/i.test(tx) ? 1 : 0,
      set: /following a corner|set piece|free kick/i.test(tx) ? 1 : 0, fast: /fast break/i.test(tx) ? 1 : 0
    });
  }

  // goles (keyEvents traen la posición y el punto de entrada)
  const goals = [];
  const ke = (s.keyEvents || []).filter(k => k.scoringPlay);
  for (const k of ke) {
    const ty = k.type?.type || "", own = /own-goal/.test(ty), team = teamOf(k);
    const parts = (k.participants || []).map(p => p.athlete?.displayName);
    const txt = goalText(k.text, own);
    const kind = own ? "og" : /penalty/.test(ty) || /converts the penalty/.test(k.text || "") ? "pen" : /header/.test(ty) || /^header/i.test(txt) || /\bheader\b/i.test(k.text || "") ? "head" : /volley/.test(ty) ? "vol" : "";
    goals.push({ team, min: minuteOf(k.clock?.displayValue), w: wall(k), sc: (parts[0] || "") + (own ? " (p.p.)" : ""), as: own ? null : parts[1] || null, ty: kind, x: k.fieldPositionX, y: k.fieldPositionY, gy: k.goalPositionY, txt });
  }

  // eventos reales previos a cada gol: córner o falta recibida en los 50 s anteriores y tiros previos (rechaces) en los 6 s anteriores
  const prev = goals.map(g => {
    if (!isFinite(g.w) || g.ty == "og" || g.ty == "pen") return [];
    const out = [];
    for (const p of cm) {
      const pw = wall(p), ago = Math.round((g.w - pw) / 1000);
      if (!isFinite(pw) || ago <= 0 || ago > 50) continue;
      const ty = p.type?.type || "", tm = teamOf(p);
      if (ty == "corner-awarded" && tm == g.team) out.push(["corner", ago, p.fieldPositionX ?? 99, p.fieldPositionY ?? 0]);
      else if (ty == "foul" && tm != null && tm != g.team && p.fieldPositionX != null) out.push(["foul", ago, p.fieldPositionX, p.fieldPositionY]);
      else if (isShotType(ty) && tm == g.team && ago <= 6 && p.fieldPositionX != null) out.push([ty.replace(/^shot-/, ""), ago, p.fieldPositionX, p.fieldPositionY, p.fieldPosition2X ?? 100, p.fieldPosition2Y ?? 50, p.participants?.[0]?.athlete?.displayName || ""]);
    }
    // nos quedamos con lo que da sentido a la jugada: la última acción a balón parado y los tiros posteriores
    out.sort((a, b) => b[1] - a[1]);
    let li = -1;
    out.forEach((e, i) => { if (e[0] == "corner" || e[0] == "foul") li = i });
    return out.filter((e, i) => (e[0] == "corner" || e[0] == "foul") ? i == li : true);
  });

  // estadísticas de jugadores (solo hace falta el Sevilla)
  const roster = [];
  for (const r of s.rosters || []) {
    if (+r.team.id != SEV) continue;
    for (const p of r.roster || []) {
      const st = Object.fromEntries((p.stats || []).map(x => [x.name, +x.value || 0]));
      if (!st.appearances) continue;
      roster.push([p.athlete.displayName, p.position?.abbreviation || "", p.starter ? 1 : 0, st.totalGoals || 0, st.goalAssists || 0, st.totalShots || 0, st.shotsOnTarget || 0, st.yellowCards || 0, st.redCards || 0, st.saves || 0, st.goalsConceded || 0, st.foulsCommitted || 0, st.foulsSuffered || 0]);
    }
  }
  const sc = [+H.score, +A.score];
  return { id: comp.id || s.header.id, date: madridDate(comp.date), home, away, score: sc, box, goals, prev, shots, roster };
}

// ---------- modelo de xG propio (regresión logística sobre todos los tiros de LaLiga) ----------
function shotFeatures(x, y, head, set, fast) {
  const dx = Math.max(0.5, (100 - x) * 1.05), dy = (y - 50) * 0.68;
  const dist = Math.hypot(dx, dy);
  let ang = Math.atan2(7.32 * dx, dx * dx + dy * dy - 3.66 * 3.66);
  if (ang < 0) ang += Math.PI;
  return [1, dist, ang, Math.log(dist), head, set, fast];
}
function fitXG(samples) {
  // samples: [features, goal(0/1)]
  const k = samples[0][0].length, mu = new Array(k).fill(0), sd = new Array(k).fill(1);
  for (let j = 1; j < k; j++) {
    const v = samples.map(s => s[0][j]); mu[j] = v.reduce((a, b) => a + b, 0) / v.length;
    sd[j] = Math.sqrt(v.reduce((a, b) => a + (b - mu[j]) ** 2, 0) / v.length) || 1;
  }
  const X = samples.map(s => s[0].map((v, j) => j ? (v - mu[j]) / sd[j] : 1)), Y = samples.map(s => s[1]);
  let w = new Array(k).fill(0), lr = 0.5;
  const lam = 1e-3, n = X.length;
  for (let it = 0; it < 4000; it++) {
    const g = new Array(k).fill(0);
    for (let i = 0; i < n; i++) { const z = X[i].reduce((a, v, j) => a + v * w[j], 0), p = 1 / (1 + Math.exp(-z)), e = p - Y[i]; for (let j = 0; j < k; j++) g[j] += e * X[i][j]; }
    for (let j = 0; j < k; j++) w[j] -= lr * (g[j] / n + (j ? lam * w[j] : 0));
  }
  // deshacer la estandarización para que la página pueda usar los coeficientes directamente
  const coef = new Array(k).fill(0);
  for (let j = 1; j < k; j++) coef[j] = w[j] / sd[j];
  coef[0] = w[0] - w.slice(1).reduce((a, v, j) => a + v * mu[j + 1] / sd[j + 1], 0);
  let ll = 0, xg = 0, gl = 0;
  for (const [f, y] of samples) { const p = predictXG(coef, f); ll += -(y * Math.log(p) + (1 - y) * Math.log(1 - p)); xg += p; gl += y; }
  return { coef: coef.map(v => +v.toFixed(5)), n: samples.length, goals: gl, xg: r1(xg), logloss: +(ll / samples.length).toFixed(4), pen: PEN_XG };
}
const predictXG = (coef, f) => 1 / (1 + Math.exp(-f.reduce((a, v, j) => a + v * coef[j], 0)));

// ---------- programa principal ----------

