// node --import dotenv/config scripts/eval-graves.mjs [repeticiones=2]
// Mini-eval: ¿el bot elige la categoría grave cuando el reclamo tiene varios motivos? No escribe nada.
const { initFirebase, getDb } = await import('../src/services/firebase.service.js');
initFirebase(); const db = getDb();
const { buildSystemPrompt, BOT_REPLY_MAX_TOKENS } = await import('../src/services/claude.service.js');
const { getKnowledgeBasePrompt } = await import('../src/services/knowledge.service.js');
const { getTarifarioPrompt } = await import('../src/services/tarifa.service.js');
const { getRecorridosPrompt } = await import('../src/services/recorrido.service.js');
const { getReclamosConfig, DEFAULT_RECLAMOS_CONFIG } = await import('../src/services/ticket.service.js');
const { getInternosSet, compactInternos } = await import('../src/services/unidad.service.js');
const [kb, cfgDoc, tar, rec, rc, internos] = await Promise.all([getKnowledgeBasePrompt().catch(()=>''), db.collection('bot-linea126_config').doc('bot_config').get(), getTarifarioPrompt().catch(()=>''), getRecorridosPrompt().catch(()=>''), getReclamosConfig().catch(()=>DEFAULT_RECLAMOS_CONFIG), getInternosSet().catch(()=>new Set())]);
const interno = [...internos][0] ?? '36';
const botConfig = cfgDoc.exists ? cfgDoc.data() : {};
const datos = `Interno ${interno}, ramal A, en Av. Crovara y Cristianía, hoy 18:30. Mi mail es pasajero.prueba@gmail.com. Registralo por favor.`;
const CASOS = [
  ['mal_trato', 'Me cobraron dos veces el boleto con la SUBE y cuando le dije al chofer me gritó que me baje si no me gustaba.'],
  ['manejo_peligroso', 'El colectivo no paró en mi parada y encima el chofer iba mandando audios con el celular todo el viaje.'],
  ['accidente', 'La unidad estaba re sucia y el chofer frenó de golpe, me caí y me golpeé la rodilla.'],
  ['mal_trato', 'Esperé 40 minutos el colectivo y cuando subí y le comenté al chofer me insultó.'],
  ['cobro_indebido', 'Me cobraron dos veces el pasaje con la SUBE, el chofer fue amable pero no me pudo devolver.'],
  ['no_realizo_parada', 'Toqué el timbre y no paró en mi parada, me tuve que bajar dos cuadras después.'],
  ['manejo_peligroso', 'El chofer arrancó con la puerta abierta mientras mi hija todavía estaba bajando.'],
  ['mal_trato', 'No me dejó subir con el cochecito del bebé y me contestó "andá a quejarte a donde quieras".'],
];
async function api(body) { for (let i = 1; ; i++) { const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify(body) }); const j = await r.json(); if (r.ok) return j; if (i < 5 && (r.status === 429 || r.status >= 500)) { await new Promise(s => setTimeout(s, 2000 * i)); continue; } throw new Error(JSON.stringify(j)); } }
const REP = Number(process.argv[2] ?? 2);
const res = { actual: 0, nuevo: 0 }; let total = 0;
for (const [esperada, msg] of CASOS) {
  const fila = [];
  for (const [nombre, graves] of [['actual', []], ['nuevo', rc.categoriasGraves]]) {
    const system = buildSystemPrompt(botConfig, kb, null, [], tar, rec, { reclamos: { internos: compactInternos(internos), categoriasSinInterno: rc.categoriasSinInterno, categoriasGraves: graves } });
    const cats = [];
    for (let k = 0; k < REP; k++) {
      const r = await api({ model: 'claude-haiku-5-5', max_tokens: BOT_REPLY_MAX_TOKENS, system, messages: [{ role: 'user', content: `${msg} ${datos}` }] });
      const t = r.content.filter(b => b.type === 'text').map(b => b.text).join('');
      const c = t.match(/"categoria"\s*:\s*"([a-z_]+)"/)?.[1] ?? 'SIN_MARCADOR';
      cats.push(c); if (c === esperada) res[nombre]++;
    }
    fila.push(`${nombre}: ${cats.join(',')}`);
  }
  total += REP;
  console.log(`[${esperada}] ${msg.slice(0, 55)}…\n   ${fila.join('   ')}`);
}
console.log(`\nAciertos — actual ${res.actual}/${total}, nuevo ${res.nuevo}/${total}`);
process.exit(0);
