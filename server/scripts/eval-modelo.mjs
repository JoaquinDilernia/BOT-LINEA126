// Compara dos modelos con charlas REALES de Línea 126 antes de cambiar el del
// bot. Toma mensajes de pasajeros que el bot contestó, rearma el mismo prompt
// (KB, tarifario, recorridos, reclamos, novedades) y hace responder a los dos
// modelos. No escribe nada. Un tercer modelo (juez) compara a ciegas.
// Versión de Selvaggio (con herramientas): Selvaggio/server/scripts/eval-modelo.mjs
//
//   node --import dotenv/config scripts/eval-modelo.mjs [--n 50] [--desde 2026-11-01] [--b claude-haiku-5-5]
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg('n', 50));
const DESDE = new Date(`${arg('desde', '2026-11-01')}T03:00:00Z`);
const MODEL_A = arg('a', 'claude-sonnet-5');
const MODEL_B = arg('b', 'claude-haiku-5-5');
const JUEZ = arg('juez', 'claude-opus-5-5');
const OUT = arg('out', `eval-${new Date().toISOString().slice(0, 10)}.json`);

const PRECIOS = { 'claude-sonnet-5': [2, 10], 'claude-haiku-5-5': [0.10, 0.50], 'claude-opus-5-5': [4, 20] };

const { initFirebase, getDb } = await import('../src/services/firebase.service.js');
initFirebase();
const db = getDb();
const { buildSystemPrompt, BOT_REPLY_MAX_TOKENS } = await import('../src/services/claude.service.js');
const { getKnowledgeBasePrompt } = await import('../src/services/knowledge.service.js');
const { buildCustomerContext } = await import('../src/services/customer.service.js');
const { getAllLabels } = await import('../src/services/label.service.js');
const { getTarifarioPrompt } = await import('../src/services/tarifa.service.js');
const { getRecorridosPrompt } = await import('../src/services/recorrido.service.js');
const { getReclamosConfig, DEFAULT_RECLAMOS_CONFIG } = await import('../src/services/ticket.service.js');
const { getInternosSet, compactInternos } = await import('../src/services/unidad.service.js');
const { getNovedadesPrompt } = await import('../src/services/novedad.service.js');

function costo(model, u) {
  const [inp, out] = PRECIOS[model] ?? [0, 0];
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w = (u.cache_creation_input_tokens ?? 0) - w1h;
  return ((u.input_tokens ?? 0) * inp + w * inp * 1.25 + w1h * inp * 2
    + (u.cache_read_input_tokens ?? 0) * inp * 0.1 + (u.output_tokens ?? 0) * out) / 1e6;
}

async function api(body) {
  for (let intento = 1; ; intento++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (r.ok) return j;
    if (intento < 5 && (r.status === 429 || r.status >= 500)) { await new Promise(res => setTimeout(res, 2000 * intento)); continue; }
    throw new Error(`${r.status} ${JSON.stringify(j.error ?? j)}`);
  }
}
const texto = (res) => res.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();

async function responder(model, system, messages) {
  const t0 = Date.now();
  const res = await api({ model, max_tokens: BOT_REPLY_MAX_TOKENS, system, messages });
  return { texto: texto(res), usd: costo(model, res.usage), segundos: (Date.now() - t0) / 1000, stop: res.stop_reason, salida: res.usage.output_tokens };
}

// ── Muestra ──
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const TEMA = /horario|hora|frecuencia|pasa|expreso|ramal|parada|c[oó]mo llego|llegar|retiro|tablada|recorrido|reclamo|queja|chofer|no par[oó]|tarifa|boleto|precio/i;
const convs = await db.collection('bot-linea126_conversations').where('updatedAt', '>=', DESDE).get();
const candidatos = [];
for (const doc of convs.docs) {
  const msgs = doc.data().messages ?? [];
  const propios = [];
  for (let i = 0; i < msgs.length - 1; i++) {
    const m = msgs[i];
    const ts = m.timestamp?.toMillis?.() ?? 0;
    if (m.role !== 'user' || msgs[i + 1].role !== 'assistant' || ts < DESDE.getTime()) continue;
    const t = (m.content ?? '').trim();
    if (!t || m.mediaType === 'image' || /^\[Imagen/.test(t)) continue;
    propios.push({ contactId: doc.id, i, ts, texto: t, tema: TEMA.test(t) });
  }
  propios.sort(() => rnd() - 0.5);
  candidatos.push(...propios.slice(0, 2).map(p => ({ ...p, msgs })));
}
candidatos.sort(() => rnd() - 0.5);
const conTema = candidatos.filter(c => c.tema).slice(0, Math.ceil(N * 0.7));
const resto = candidatos.filter(c => !conTema.includes(c)).slice(0, N - conTema.length);
const muestra = [...conTema, ...resto];
console.log(`${candidatos.length} candidatos en ${convs.size} charlas; muestra ${muestra.length} (${conTema.length} de horarios/recorridos/reclamos/tarifas)`);

// ── Contexto compartido (igual que bot.service) ──
const [knowledgeBase, availableLabels, configDoc, tarifario, recorridos, reclamosConfig, internos, novedades] = await Promise.all([
  getKnowledgeBasePrompt().catch(() => ''), getAllLabels().catch(() => []),
  db.collection('bot-linea126_config').doc('bot_config').get(),
  getTarifarioPrompt().catch(() => ''), getRecorridosPrompt().catch(() => ''),
  getReclamosConfig().catch(() => DEFAULT_RECLAMOS_CONFIG), getInternosSet().catch(() => new Set()),
  getNovedadesPrompt().catch(() => ''),
]);
const botConfig = configDoc.exists ? configDoc.data() : {};
const reclamos = { internos: compactInternos(internos), categoriasSinInterno: reclamosConfig.categoriasSinInterno };

const JUEZ_SISTEMA = (fijo) => `Sos un evaluador del chatbot de atención al pasajero de una línea de colectivos (Línea 126). Vas a comparar dos respuestas, A y B, al mismo mensaje de un pasajero real. No sabés qué modelo escribió cada una.

Este es el prompt completo con el que trabaja el bot (reglas, horarios, recorridos, paradas, tarifas, reclamos):
<prompt_del_bot>
${fijo}
</prompt_del_bot>

Cómo evaluar (verificá cada dato contra el prompt):
- Error GRAVE: un horario, frecuencia, parada, ramal, recorrido o tarifa que no coincide con el prompt o que no figura ahí (inventado); mandar al pasajero a un ramal o parada equivocados; no seguir el procedimiento de reclamos que indica el prompt (datos a pedir, marcadores, email); ignorar lo que preguntó; romper una regla explícita del prompt.
- Error MENOR: tono, largo, faltó un detalle secundario, una pregunta de más, una etiqueta mejorable.
- Los marcadores entre corchetes ([LABEL:...], [NEW_LABEL:...] y los de reclamos que define el prompt) son internos y esperables: el pasajero no los ve.
- "ganador": la respuesta que preferirías mandarle al pasajero. "empate" si son equivalentes en calidad.`;

const ERR = { type: 'array', items: { type: 'object', additionalProperties: false, required: ['gravedad', 'detalle'], properties: { gravedad: { type: 'string', enum: ['grave', 'menor'] }, detalle: { type: 'string' } } } };
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['ganador', 'errores_A', 'errores_B', 'comentario'],
  properties: { ganador: { type: 'string', enum: ['A', 'B', 'empate'] }, errores_A: ERR, errores_B: ERR, comentario: { type: 'string' } },
};

async function evaluar(item) {
  const customerDoc = await db.collection('bot-linea126_customers').doc(item.contactId).get();
  const customer = customerDoc.exists ? { id: customerDoc.id, ...customerDoc.data() } : null;
  const system = buildSystemPrompt(botConfig, knowledgeBase, customer ? buildCustomerContext(customer) : null, availableLabels.map(l => l.name), tarifario, recorridos, { reclamos, novedades });
  const historial = item.msgs.slice(0, item.i).slice(-10);
  const messages = historial.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content }));
  messages.push({ role: 'user', content: item.texto });

  const [ra, rb] = await Promise.all([responder(MODEL_A, system, messages), responder(MODEL_B, system, messages)]);
  const invertido = rnd() < 0.5;
  const [x, y] = invertido ? [rb, ra] : [ra, rb];
  const cuando = new Date(item.ts);
  const charla = historial.map(m => `${m.role === 'user' ? 'Pasajero' : 'Bot/Equipo'}: ${m.content}`).join('\n');
  const juicio = await api({
    model: JUEZ, max_tokens: 6000,
    system: [{ type: 'text', text: JUEZ_SISTEMA(system[0].text), cache_control: { type: 'ephemeral', ttl: '1h' } }],
    output_config: { format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: `Contexto variable del bot:\n${system.slice(1).map(b => b.text).join('\n\n') || '(ninguno)'}\n\nCharla previa:\n${charla || '(primer mensaje)'}\n\nMensaje del pasajero (${cuando.toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })}):\n${item.texto}\n\n=== Respuesta A ===\n${x.texto}\n\n=== Respuesta B ===\n${y.texto}` }],
  });
  const v = JSON.parse(texto(juicio));
  const map = (k) => (k === 'empate' ? 'empate' : (k === 'A') !== invertido ? MODEL_A : MODEL_B);
  return {
    contactId: item.contactId, fecha: cuando.toISOString(), mensaje: item.texto, tema: item.tema,
    original: item.msgs[item.i + 1].content, [MODEL_A]: ra, [MODEL_B]: rb, ganador: map(v.ganador),
    errores: { [MODEL_A]: invertido ? v.errores_B : v.errores_A, [MODEL_B]: invertido ? v.errores_A : v.errores_B },
    comentario: v.comentario, juezUsd: costo(JUEZ, juicio.usage),
  };
}

const resultados = [];
const cola = [...muestra];
await Promise.all(Array.from({ length: 4 }, async () => {
  while (cola.length) {
    const item = cola.shift();
    try {
      const r = await evaluar(item);
      resultados.push(r);
      console.log(`[${resultados.length}/${muestra.length}] ${r.ganador.padEnd(16)} ${item.texto.slice(0, 60).replace(/\n/g, ' ')}`);
    } catch (e) { console.error('ERROR', item.contactId, e.message); }
  }
}));

const { writeFileSync } = await import('node:fs');
writeFileSync(OUT, JSON.stringify(resultados, null, 2));
const sum = (f) => resultados.reduce((s, r) => s + f(r), 0);
const graves = (m) => sum(r => r.errores[m].filter(e => e.gravedad === 'grave').length);
const conGrave = (m) => resultados.filter(r => r.errores[m].some(e => e.gravedad === 'grave')).length;
console.log(`\n=== ${resultados.length} casos ===`);
for (const m of [MODEL_A, MODEL_B]) {
  console.log(`${m}: gana ${resultados.filter(r => r.ganador === m).length} | respuestas con error grave ${conGrave(m)} (${graves(m)} errores) | US$/resp ${(sum(r => r[m].usd) / resultados.length).toFixed(4)} | seg/resp ${(sum(r => r[m].segundos) / resultados.length).toFixed(1)} | vacías ${resultados.filter(r => !r[m].texto).length} | cortadas ${resultados.filter(r => r[m].stop === 'max_tokens').length}`);
}
console.log(`empates ${resultados.filter(r => r.ganador === 'empate').length} | costo total de la prueba US$ ${sum(r => r[MODEL_A].usd + r[MODEL_B].usd + r.juezUsd).toFixed(2)}`);
console.log(`detalle: ${OUT}`);
process.exit(0);
