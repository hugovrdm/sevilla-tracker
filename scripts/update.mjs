// Descarga los datos públicos de ESPN y regenera src/data.json.
// Uso: node scripts/update.mjs   (Node 18 o superior, sin dependencias)
// Lo ejecuta cada noche .github/workflows/update.yml; también se puede lanzar a mano.
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const SEV = 243;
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
export function eventsFromSchedule(j) {
  return (j.events || []).map(e => {
    const c = e.competitions[0], h = c.competitors.find(x => x.homeAway == "home"), a = c.competitors.find(x => x.homeAway == "away");
    const done = !!(c.status?.type?.completed ?? e.status?.type?.completed);
    const sc = x => x.score == null ? null : typeof x.score == "object" ? +(x.score.value ?? x.score.displayValue) : +x.score;
    return { id: e.id, iso: e.date, tv: (e.timeValid ?? c.timeValid) !== false, d: madridDate(e.date), h: +h.team.id, a: +a.team.id, r: done ? [sc(h), sc(a)] : null };
  });
}

// ---------- detalle de un partido (summary) ----------
const SHOT_RES = t => /^goal|penalty---scored/.test(t) ? "G" : /on-target|saved/.test(t) ? "S" : /blocked/.test(t) ? "B" : /woodwork|post|bar/.test(t) ? "W" : /off-target|missed/.test(t) ? "O" : null;
const isShotType = t => !!t && t != "own-goal" && SHOT_RES(t) != null && /shot|goal|penalty|woodwork/.test(t);

// Texto del gol como lo guarda la página: "Assisted by ..." si hay asistencia; si no, la descripción del remate.
export function goalText(t, own) {
  if (own) return "Own goal.";
  let s = String(t || "").replace(/^Goal!.*?\d+\.\s+/, "").replace(/^.*?\([^)]*\)\s+/, "");
  const i = s.indexOf("Assisted by");
  if (i > 0) s = s.slice(i);
  return s.replace(/\.(?=[A-ZÁÉÍÓÚ])/g, ". ").trim();
}

export function extractMatch(s) {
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
export function shotFeatures(x, y, head, set, fast) {
  const dx = Math.max(0.5, (100 - x) * 1.05), dy = (y - 50) * 0.68;
  const dist = Math.hypot(dx, dy);
  let ang = Math.atan2(7.32 * dx, dx * dx + dy * dy - 3.66 * 3.66);
  if (ang < 0) ang += Math.PI;
  return [1, dist, ang, Math.log(dist), head, set, fast];
}
export function fitXG(samples) {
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
export const predictXG = (coef, f) => 1 / (1 + Math.exp(-f.reduce((a, v, j) => a + v * coef[j], 0)));

// ---------- resúmenes de DAZN Fútbol en YouTube (se pueden incrustar) ----------
const DAZN_FEED = "https://www.youtube.com/feeds/videos.xml?channel_id=UCz9FiMLz6SOgR_4VEFvjeIA";
const norm = x => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
export function findSummary(feedXml, match, names) {
  const items = [...feedXml.matchAll(/<yt:videoId>([^<]+)<\/yt:videoId>[\s\S]*?<title>([^<]+)<\/title>[\s\S]*?<published>([^<]+)/g)].map(m => ({ id: m[1], t: norm(m[2]), p: m[3] }));
  const score = `(${match.r[0]}-${match.r[1]})`, opp = match.h == SEV ? match.a : match.h;
  return items.find(v => v.t.includes("sevilla") && v.t.includes("resumen") && v.t.includes("laliga ea sports") && v.t.includes(score) &&
    (names[opp] || []).some(n => v.t.includes(norm(n))) && Date.parse(v.p) >= Date.parse(match.iso) && Date.parse(v.p) - Date.parse(match.iso) < 6 * 864e5)?.id || null;
}

// ---------- programa principal ----------
async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const src = path.join(root, "src"), cacheDir = path.join(root, "src", "cache");
  await mkdir(cacheDir, { recursive: true });
  const readJ = async (f, d) => { try { return JSON.parse(await readFile(f, "utf8")) } catch { return d } };
  const cache = await readJ(path.join(cacheDir, "matches.json"), {});
  const lines = await readJ(path.join(src, "lines.json"), {});
  const videos = await readJ(path.join(src, "videos.json"), {});

  // 1) equipos y todos los partidos
  const st = await getJSON(STAND);
  const entries = st.children?.[0]?.standings?.entries || st.standings?.entries || [];
  const teams = entries.map(e => +e.team.id), names = {};
  for (const e of entries) names[+e.team.id] = [e.team.displayName, e.team.shortDisplayName, e.team.name, e.team.location].filter(Boolean);
  if (teams.length < 20) throw new Error("La clasificación de ESPN no trae 20 equipos");
  const ev = new Map();
  for (const t of teams) {
    for (const q of ["", "?fixture=true"]) {
      const j = await getJSON(`${SITE}/teams/${t}/schedule${q}`);
      for (const e of eventsFromSchedule(j)) if (!ev.has(e.id) || e.r) ev.set(e.id, e);
    }
  }
  const FX = [...ev.values()].sort((a, b) => a.iso.localeCompare(b.iso) || a.h - b.h);
  if (FX.length < 370) throw new Error(`Solo ${FX.length} partidos en el calendario`);

  // escudos: se descargan una sola vez; si falta alguno, la página dibuja uno con las siglas
  const crestDir = path.join(root, "crests");
  await mkdir(crestDir, { recursive: true });
  for (const t of teams) {
    const file = path.join(crestDir, `${t}.png`);
    if (await access(file).then(() => true, () => false)) continue;
    try {
      const r = await fetch(`https://a.espncdn.com/combiner/i?img=/i/teamlogos/soccer/500/${t}.png&w=160&h=160`);
      if (!r.ok || !/^image\/png/.test(r.headers.get("content-type") || "")) throw new Error(`HTTP ${r.status}`);
      await writeFile(file, Buffer.from(await r.arrayBuffer()));
    } catch (e) { console.log(`Escudo ${t} no descargado: ${e.message}`) }
  }

  // 2) detalle de cada partido jugado (se guarda en caché; solo se descargan los nuevos)
  let fetched = 0;
  for (const f of FX.filter(f => f.r)) {
    const c = cache[f.id];
    if (c && c.score?.join("-") == f.r.join("-") && c.v == 2) continue;
    const s = await getJSON(`${WEB}/summary?event=${f.id}`);
    const m = extractMatch(s); m.v = 2;
    if (m.home != SEV && m.away != SEV) { delete m.goals; delete m.prev; delete m.roster; delete m.box; }
    cache[f.id] = m; fetched++;
  }

  // 3) modelo de xG con todos los tiros de la liga
  const samples = [];
  for (const id in cache) for (const s of cache[id].shots || []) if (!s.pen && s.x != null) samples.push([shotFeatures(s.x, s.y, s.head, s.set, s.fast), s.res == "G" ? 1 : 0]);
  const xg = fitXG(samples);
  const xgOf = s => s.pen ? PEN_XG : predictXG(xg.coef, shotFeatures(s.x, s.y, s.head, s.set, s.fast));

  // 4) datos del Sevilla en el formato de la página
  const sevF = FX.filter(f => f.r && (f.h == SEV || f.a == SEV));
  const M = [], PREV = {}, SHOTS = [], agg = {};
  sevF.forEach((f, mi) => {
    const c = cache[f.id], opp = f.h == SEV ? f.a : f.h;
    const goals = [...c.goals].map((g, i) => ({ g, i })).sort((a, b) => (a.g.w - b.g.w) || (a.i - b.i));
    M.push([f.d, f.h, f.a, f.r.join("-"), (c.box[SEV] || [50, 0, 0]).map(r1), (c.box[opp] || [50, 0, 0]).map(r1),
      goals.map(({ g }) => [g.team == SEV ? 1 : 0, g.min, g.sc, g.as, g.ty, g.x, g.y, g.gy, g.txt])]);
    goals.forEach(({ i }, gi) => { if (c.prev[i]?.length) PREV[mi + "-" + gi] = c.prev[i] });
    for (const s of c.shots) SHOTS.push([mi, s.team == SEV ? 1 : 0, s.min, s.pl, s.x, s.y, s.res, s.head, s.pen, s.set, r3(xgOf(s))]);
    for (const r of c.roster) {
      const a = agg[r[0]] ||= { n: r[0], pos: {}, v: new Array(12).fill(0), xg: 0 };
      a.pos[r[1]] = (a.pos[r[1]] || 0) + 1;
      a.v[0]++; a.v[1] += r[2]; for (let k = 3; k < 13; k++) a.v[k - 1] += r[k];
    }
  });
  const LN = p => /^G/.test(p) ? "POR" : /^(D|CD|LB|RB|LWB|RWB|SW)/.test(p) ? "DEF" : /^(M|CM|DM|AM|LM|RM)/.test(p) ? "MED" : "DEL";
  const xgBy = {};
  for (const s of SHOTS) if (s[1]) xgBy[s[3]] = (xgBy[s[3]] || 0) + s[10];
  const P = Object.values(agg).map(a => {
    const top = Object.entries(a.pos).sort((x, y) => y[1] - x[1])[0][0];
    return [a.n, lines[a.n] || LN(top), ...a.v, r1(xgBy[a.n] || 0)];
  });

  // 5) vídeo resumen de los partidos nuevos del Sevilla
  const missing = sevF.filter(f => !videos[f.d]);
  if (missing.length) {
    try {
      const r = await fetch(DAZN_FEED); const xml = r.ok ? await r.text() : "";
      for (const f of missing) { const id = findSummary(xml, f, names); if (id) { videos[f.d] = [id, null]; console.log(`Vídeo de ${f.d}: ${id}`) } }
    } catch (e) { console.log("No se pudo leer el canal de DAZN:", e.message) }
  }
  await writeFile(path.join(src, "videos.json"), JSON.stringify(videos, null, 1));

  const RES = FX.map(f => `${f.d},${f.h},${f.a},${f.r ? f.r.join("-") : ""}`).join(";") + ";";
  // hora de saque de los próximos partidos del Sevilla: {fecha: [ISO, hora confirmada (1/0)]}
  const KO = Object.fromEntries(FX.filter(f => !f.r && (f.h == SEV || f.a == SEV)).map(f => [f.d, [f.iso, f.tv ? 1 : 0]]));
  const out = { updated: new Date().toISOString(), RES, KO, M, P, PREV, SHOTS, xg };
  const old = await readJ(path.join(src, "data.json"), null);
  if (old && JSON.stringify({ ...old, updated: 0 }) == JSON.stringify({ ...out, updated: 0 })) out.updated = old.updated;
  await writeFile(path.join(src, "data.json"), JSON.stringify(out));
  await writeFile(path.join(cacheDir, "matches.json"), JSON.stringify(cache));
  console.log(`Partidos: ${FX.length} (${FX.filter(f => f.r).length} jugados), nuevos descargados: ${fetched}. Sevilla: ${M.length} partidos, ${SHOTS.length} tiros. xG entrenado con ${xg.n} tiros (${xg.goals} goles, xG ${xg.xg}, log loss ${xg.logloss}).`);
}

if (typeof process != "undefined" && process.argv?.[1] && fileURLToPath(import.meta.url) == path.resolve(process.argv[1])) {
  main().catch(e => { console.error(e); process.exit(1) });
}
