// Avisa en Discord de los partidos nuevos del Sevilla y de sus resúmenes en vídeo.
// Uso: DISCORD_WEBHOOK_URL=... node scripts/notify.mjs   (Node 18 o superior, sin dependencias)
// Lo ejecuta .github/workflows/update.yml después de descargar los datos.
//
// - Sin DISCORD_WEBHOOK_URL no hace nada (así el workflow funciona igual sin configurar Discord).
// - Lo ya avisado se guarda en src/notified.json. La primera vez solo crea ese archivo,
//   sin enviar nada, para no publicar de golpe todos los partidos de la temporada.
// - DRY_RUN=1 imprime los mensajes en vez de enviarlos.
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const SEV = 243;
const SITE = "https://hugovrdm.github.io/sevilla-tracker/";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = f => path.join(root, "src", f);
const HOOK = process.env.DISCORD_WEBHOOK_URL;
const DRY = process.env.DRY_RUN == "1";

const readJSON = async (f, def) => { try { return JSON.parse(await readFile(src(f), "utf8")); } catch { return def; } };

// Nombres de los equipos: se leen de la plantilla para no tenerlos duplicados.
async function teamNames() {
  const html = await readFile(src("template.html"), "utf8");
  const m = html.match(/const T=(\{[^;]*\});/);
  return m ? new Function(`return ${m[1]}`)() : {};
}

// Clasificación a partir de RES ("fecha,local,visitante,g-g;..."). Orden: puntos, diferencia, goles a favor.
// LaLiga desempata por el enfrentamiento directo, así que con empates a puntos es aproximada.
export function standings(RES) {
  const t = {};
  const row = id => (t[id] ??= { id, pj: 0, pts: 0, gf: 0, gc: 0 });
  for (const e of String(RES).split(";")) {
    const [, h, a, r] = e.split(",");
    if (!r || !/^\d+-\d+$/.test(r)) continue;
    const [gh, ga] = r.split("-").map(Number), H = row(+h), A = row(+a);
    H.pj++; A.pj++; H.gf += gh; H.gc += ga; A.gf += ga; A.gc += gh;
    if (gh > ga) H.pts += 3; else if (gh < ga) A.pts += 3; else { H.pts++; A.pts++; }
  }
  return Object.values(t).sort((x, y) => y.pts - x.pts || (y.gf - y.gc) - (x.gf - x.gc) || y.gf - x.gf);
}

const es = x => String(x).replace(".", ",");

const goalLine = g => {
  const tag = g[4] == "pen" ? " (p.)" : g[4] == "og" ? " (p.p.)" : "";
  return `${g[1]} ${g[2]}${tag}${g[3] ? ` · asist. ${g[3]}` : ""}`;
};

export function matchEmbed(m, mi, data, T) {
  const [d, h, a, score, boxSev, boxOpp, goals] = m;
  const name = id => T[id]?.[0] ?? `Equipo ${id}`;
  const [gh, ga] = score.split("-").map(Number);
  const sevHome = h == SEV, gs = sevHome ? gh : ga, go = sevHome ? ga : gh;
  const res = gs > go ? "Victoria" : gs < go ? "Derrota" : "Empate";
  const color = gs > go ? 0x1e9e4a : gs < go ? 0xd6001c : 0x8a8f98;

  const xg = [0, 0];
  for (const s of data.SHOTS || []) if (s[0] == mi) xg[s[1]] += s[10] || 0;

  const sevGoals = goals.filter(g => g[0] == 1).map(goalLine);
  const oppGoals = goals.filter(g => g[0] == 0).map(goalLine);
  const opp = sevHome ? a : h;
  const fields = [];
  if (sevGoals.length) fields.push({ name: "Goles del Sevilla", value: sevGoals.join("\n") });
  if (oppGoals.length) fields.push({ name: `Goles del ${name(opp)}`, value: oppGoals.join("\n") });
  fields.push(
    { name: "xG", value: `Sevilla ${es(xg[1].toFixed(2))} - ${es(xg[0].toFixed(2))} ${name(opp)}`, inline: true },
    { name: "Posesión", value: `${es(boxSev[0])} % - ${es(boxOpp[0])} %`, inline: true },
    { name: "Tiros (a puerta)", value: `${boxSev[1]} (${boxSev[2]}) - ${boxOpp[1]} (${boxOpp[2]})`, inline: true },
  );
  const tab = standings(data.RES), pos = tab.findIndex(r => r.id == SEV);
  if (pos >= 0) fields.push({ name: "Clasificación", value: `${pos + 1}.º con ${tab[pos].pts} puntos (${tab[pos].pj} jugados)` });

  return {
    title: `${name(h)} ${score} ${name(a)}`,
    description: `${res} del Sevilla · ${d.split("-").reverse().join("/")}`,
    url: SITE, color, fields,
    footer: { text: "Datos: ESPN · Sevilla FC en datos (no oficial)" },
  };
}

async function send(body) {
  if (DRY) { console.log(JSON.stringify(body, null, 2)); return; }
  for (let i = 0; i < 4; i++) {
    const r = await fetch(HOOK + (HOOK.includes("?") ? "&" : "?") + "wait=true", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    if (r.ok) return;
    if (r.status == 429) { const j = await r.json().catch(() => ({})); await new Promise(s => setTimeout(s, 1000 * (j.retry_after || 2))); continue; }
    throw new Error(`Discord respondió ${r.status}: ${await r.text()}`);
  }
  throw new Error("Discord: demasiados reintentos");
}

async function main() {
  if (!HOOK && !DRY) { console.log("Sin DISCORD_WEBHOOK_URL: no se avisa a Discord."); return; }
  const data = await readJSON("data.json", {});
  const videos = await readJSON("videos.json", {});
  const T = await teamNames();
  const M = data.M || [];
  const vidDates = Object.keys(videos).filter(d => videos[d]?.[0]);

  let st = await readJSON("notified.json", null);
  if (!st) {
    st = { matches: M.map(m => m[0]), videos: vidDates };
    if (!DRY) await writeFile(src("notified.json"), JSON.stringify(st, null, 1) + "\n");
    console.log(`Primera ejecución: ${st.matches.length} partidos y ${st.videos.length} vídeos marcados como ya avisados.`);
    return;
  }

  let sent = 0;
  const T2 = id => T[id]?.[0] ?? `Equipo ${id}`;
  for (const [mi, m] of M.entries()) {
    if (st.matches.includes(m[0])) continue;
    await send({ username: "Sevilla FC en datos", embeds: [matchEmbed(m, mi, data, T)] });
    st.matches.push(m[0]); sent++;
  }
  for (const d of vidDates) {
    if (st.videos.includes(d)) continue;
    const m = M.find(x => x[0] == d);
    const title = m ? `${T2(m[1])} ${m[3]} ${T2(m[2])}` : d;
    await send({ username: "Sevilla FC en datos", content: `Resumen en vídeo: ${title}\nhttps://youtu.be/${videos[d][0]}` });
    st.videos.push(d); sent++;
  }
  if (!DRY) await writeFile(src("notified.json"), JSON.stringify(st, null, 1) + "\n");
  console.log(sent ? `Enviados ${sent} avisos a Discord.` : "Nada nuevo que avisar.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) == path.resolve(process.argv[1])) {
  main().catch(e => { console.error(e); process.exit(1); });
}
