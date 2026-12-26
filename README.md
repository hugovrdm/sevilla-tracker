# Sevilla FC en datos

Página interactiva de la temporada 2026-27 del Sevilla FC en LaLiga: mapa de goles con la jugada animada y vídeo, probabilidades de Champions, Europa, media tabla y descenso (Monte Carlo), plantilla con fotos, partidos y clasificación.

Web: https://hugovrdm.github.io/sevilla-tracker/

«Mis momentos» recoge los goles de Puerta, Palop y Mbia (en `PLAYS`, dentro de la plantilla), la tanda de Turín y la carrera de Jesús Navas. Los recuerdos que se escriben ahí se guardan solo en el navegador (`localStorage`), nunca en el repositorio.

- `index.html`: la página (autocontenida).
- `src/template.html`: la plantilla. `python build.py` mete los datos y genera `index.html`.
- `scripts/update.mjs`: descarga ESPN, entrena el modelo de xG con todos los tiros de LaLiga y escribe `src/data.json` (caché en `src/cache/`).
- `.github/workflows/update.yml`: lo ejecuta tres veces al día y publica si hay cambios. También se puede lanzar a mano desde la pestaña Actions.
- `scripts/notify.mjs`: avisa en Discord (webhook) de cada partido nuevo y de su resumen en vídeo. Necesita el secreto `DISCORD_WEBHOOK_URL` en el repo; sin él no hace nada. Lo ya avisado se guarda en `src/notified.json`. Para probarlo sin enviar nada: `DRY_RUN=1 node scripts/notify.mjs`.
- `src/videos.json`: resumen de DAZN de cada partido y, si se han medido, los segundos de cada gol. Los resúmenes nuevos se buscan solos en el canal de DAZN.

Datos: ESPN, actualizados automáticamente. Vídeos: resúmenes de DAZN Fútbol en YouTube. Fotos: Wikimedia Commons (créditos en el pie de la página). Proyecto no oficial.
