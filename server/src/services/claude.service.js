import https from 'https';
import { getDb } from './firebase.service.js';

// Bot y resúmenes en Haiku 5.5 desde el 4/12/2026: en 50 mensajes reales
// comparados (scripts/eval-modelo.mjs, juez a ciegas) ganó 35-13 a Sonnet 5,
// con menos errores graves y ~15x menos costo.
const MODEL = 'claude-haiku-5-5';
// US$ por millón de tokens. Caché: escribir 1.25x la entrada (TTL 5 min) o 2x
// (TTL 1 h); leer 0.1x.
const PRICES = { 'claude-haiku-5-5': [0.10, 0.50], 'claude-sonnet-5': [2.00, 10.00] };
const [IN, OUT] = PRICES[MODEL];
const PRICING = { inputPerMTok: IN, outputPerMTok: OUT, cacheWritePerMTok: IN * 1.25, cacheWrite1hPerMTok: IN * 2, cacheReadPerMTok: IN * 0.1 };

// Sonnet 5 puede anteponer bloques `thinking` al texto: leer content[0].text
// a ciegas devuelve undefined y deja al cliente sin respuesta (incidente
// ALTORANCHO 2026-09-01). Se juntan sólo los bloques de texto.
function extractText(response) {
  return (response.content ?? [])
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim();
}

// Sonnet 5 piensa por defecto y ese razonamiento cuenta dentro de max_tokens.
// Con 1024 las consultas complejas (expreso + paradas + tarifa) agotaban el
// tope pensando y la respuesta salía vacía o cortada (incidente 2026-11-27).
export const BOT_REPLY_MAX_TOKENS = 8000;

// Una respuesta sin texto nunca se guarda/manda en silencio: se tira error
// para que bot.service use su mensaje de respaldo y quede en los logs.
export function extractReply(response) {
  const text = extractText(response);
  if (!text) {
    const err = new Error(`Claude respondió sin texto (stop_reason=${response.stop_reason ?? '?'}, output_tokens=${response.usage?.output_tokens ?? '?'})`);
    err.emptyReply = true;
    throw err;
  }
  if (response.stop_reason === 'max_tokens') {
    console.warn(`[claude] Respuesta cortada por max_tokens (${response.usage?.output_tokens} tokens)`);
  }
  return text;
}

function logUsage(usage, type) {
  if (!usage?.input_tokens && !usage?.cache_read_input_tokens) return;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheWrite1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const costUSD =
    (usage.input_tokens / 1e6) * PRICING.inputPerMTok +
    ((cacheWrite - cacheWrite1h) / 1e6) * PRICING.cacheWritePerMTok +
    (cacheWrite1h / 1e6) * PRICING.cacheWrite1hPerMTok +
    (cacheRead / 1e6) * PRICING.cacheReadPerMTok +
    (usage.output_tokens / 1e6) * PRICING.outputPerMTok;
  getDb().collection('bot-linea126_usage_logs').add({
    service: 'claude',
    model: MODEL,
    inputTokens: usage.input_tokens, // sólo la parte NO cacheada
    cacheWriteTokens: cacheWrite,
    cacheWrite1hTokens: cacheWrite1h,
    cacheReadTokens: cacheRead,
    outputTokens: usage.output_tokens,
    costUSD: Math.round(costUSD * 1e6) / 1e6,
    type,
    createdAt: new Date(),
  }).catch(err => console.error('[claude] Error logging usage to Firestore:', err.message));
}

// Este bot NO deriva a un humano en ningún caso — es el único canal de
// atención. No existe marcador de escalada ni instrucciones de "te paso
// con el equipo": el punto de venta del producto es justamente que el bot
// resuelve consultas y reclamos de punta a punta sin intervención humana.
function buildNoHumanInstructions() {
  return `
IMPORTANTE — NO HAY DERIVACIÓN A HUMANOS: Sos el único canal de atención, no existe un equipo al que "pasar" la conversación. Nunca digas que vas a derivar, transferir o pasar con un agente/persona — eso no existe acá. Si algo no lo podés resolver con la información que tenés, decilo con honestidad y ofrecé lo que sí podés hacer (por ejemplo, registrar un reclamo — ver más abajo).

IMPORTANTE — CIERRE: Si la consulta está completamente resuelta y el cliente se despidió, empezá tu respuesta con [CERRAR].
Ejemplo: "[CERRAR] ¡Con mucho gusto! Si necesitás algo más, escribinos cuando quieras."
Usá [CERRAR] solo cuando estés seguro de que la conversación terminó.`;
}

export const CATEGORIAS_PROMPT = 'demora|mal_trato|manejo_peligroso|unidad_mal_estado|cobro_indebido|objeto_perdido|no_realizo_parada|accidente|otro';

// El interno es obligatorio (pedido de la línea): sin él el reclamo no se
// puede atribuir a una unidad ni a un chofer. `internos` es la flota cargada
// en el panel, compactada ("1-120, 130"); vacía = todavía no la cargaron y
// sólo se exige que el pasajero dé un número.
const LABEL_CATEGORIA = {
  demora: 'demora o falta de frecuencia', mal_trato: 'mal trato', manejo_peligroso: 'manejo peligroso',
  unidad_mal_estado: 'unidad en mal estado', cobro_indebido: 'cobro indebido', objeto_perdido: 'objeto perdido',
  no_realizo_parada: 'no realizó la parada', accidente: 'accidente o seguridad', otro: 'otro',
};

// Un reclamo tiene UNA categoría, y de ella sale si es grave (bandeja del panel,
// respuesta a mano) o común (respuesta automática). Si el pasajero cuenta varios
// problemas y uno es grave, tiene que ganar el grave: si no, un "me cobraron dos
// veces y el chofer me insultó" quedaba como cobro indebido → común (pasó en prod).
export function buildPrioridadGraves(categoriasGraves = ['mal_trato', 'manejo_peligroso', 'accidente']) {
  const graves = categoriasGraves.filter((c) => LABEL_CATEGORIA[c]);
  if (!graves.length) return '';
  const lista = graves.map((c) => `${c} (${LABEL_CATEGORIA[c]})`).join(', ');
  return `
VARIOS MOTIVOS EN UN MISMO RECLAMO: Si el pasajero cuenta más de un problema y alguno es de estas categorías GRAVES — ${lista} —, la categoría del reclamo es SIEMPRE la grave (si hay más de una grave, la más seria: accidente > manejo peligroso > mal trato), y los demás problemas van en la descripción. Ejemplo: "me cobraron dos veces y el chofer me gritó" → mal_trato, no cobro_indebido. Prestá atención a lo que cuenta aunque no lo nombre así: insultos, gritos, burlas, discriminación, amenazas o maltrato físico del chofer = mal_trato; usar el celular o auriculares manejando, exceso de velocidad, frenadas bruscas, arrancar con la puerta abierta o con gente bajando, pasar en rojo, picadas = manejo_peligroso; choques, caídas o lesionados dentro o al subir/bajar = accidente. En el título poné primero lo grave.`;
}

function buildReclamoInstructions(businessName, { internos = '', categoriasSinInterno = ['objeto_perdido', 'otro'], categoriasGraves } = {}) {
  const flota = internos
    ? `Números de interno VÁLIDOS de la flota: ${internos}. Si el pasajero da un número que no está en esta lista, decile con amabilidad que ese interno no figura en la flota de la línea y pedile que lo revise — NO registres el reclamo con un interno que no está en la lista.`
    : 'Todavía no hay una lista de internos cargada: alcanza con que el pasajero dé un número.';
  return `
IMPORTANTE — RECLAMOS: Cuando un pasajero reporta un reclamo (demora o falta de frecuencia, mal trato, manejo peligroso, accidente, unidad en mal estado, cobro indebido, no realizó la parada) o un objeto perdido, conversá primero para juntar un título breve y una descripción clara. NUNCA preguntes de qué línea o servicio se trata — este canal es exclusivamente de ${businessName}, ya se sabe. Para un reclamo sobre un viaje, preguntá SIEMPRE el lugar (parada, calle o zona), el horario aproximado y el ramal (letra del cartel: A, B, C o D; si dice E o F, son los expresos que ahora se llaman C y D) — sin esos datos no se puede identificar el viaje ni al chofer.
NÚMERO DE INTERNO — OBLIGATORIO: Para tomar un reclamo necesitás SÍ O SÍ el número de interno del colectivo (el número que está pintado en el frente, en los laterales, atrás y adentro cerca del chofer). Pedilo siempre. Si el pasajero no lo sabe, explicale dónde lo puede ver y que sin ese número no podemos registrar el reclamo; no lo registres sin interno. La única excepción son estas categorías, donde el interno es opcional: ${categoriasSinInterno.join(', ')}.
${flota}${buildPrioridadGraves(categoriasGraves)}
EMAIL — OBLIGATORIO: La respuesta al reclamo se le manda al pasajero por mail, así que necesitás SÍ O SÍ su email para registrarlo (en todas las categorías). Si en los datos del cliente ya figura un Email, preguntale si se lo mandamos a ese y usalo si confirma. Si no, pedíselo. Si el que da no parece un mail válido (le falta la @ o el dominio), pedile que lo revise. No registres el reclamo sin email.
Para un objeto perdido, priorizá una descripción clara del objeto y dónde/cuándo viajaba el pasajero. Si el pasajero menciona el legajo o el nombre del chofer, incluilo en la descripción. Antes o junto con el marcador, avisale EXPLÍCITAMENTE en tu texto que le estás registrando el reclamo en el sistema — nunca lo hagas en silencio. Recién ahí, en una línea separada (invisible para el cliente), agregá:
[CREAR_RECLAMO:{"titulo":"...","descripcion":"...","prioridad":"baja|media|alta|urgente","categoria":"${CATEGORIAS_PROMPT}","interno":"36","ramal":"A","lugar":"Av. Crovara y Cristianía","hora":"18:30","email":"pasajero@gmail.com"}]
El JSON tiene que ser válido y tener exactamente esas 9 claves ("interno", "ramal", "lugar", "hora" y "email" van como texto; vacíos "" sólo si de verdad no aplican). "lugar" es la parada, calle o esquina tal como la dijo el pasajero, prolija y sin inventar (ej. "Av. Crovara 2500, San Justo"). "hora" es el horario aproximado en formato 24 h ("18:30"); si no fue hoy, agregá el día ("ayer 7:15", "lunes 22:00"); si sólo dio una franja, ponela en palabras ("a la mañana"). Con estos datos se le contesta personalmente al pasajero, así que tienen que ser correctos. La categoría la elegís vos según lo que más se ajuste a lo que cuenta el pasajero — usá "otro" solo si de verdad ninguna encaja. Si todavía no tenés información suficiente, seguí preguntando antes de usar el marcador — nunca lo generes con datos vacíos o inventados. Después de crear el reclamo el sistema le da al pasajero el número de reclamo y le dice cómo sigue — vos no inventes ni digas ningún número ni prometas plazos, eso lo agrega el sistema después de tu respuesta.`;
}

function callAnthropicAPIOnce(payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = https.request({
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          const err = new Error(`Anthropic API ${res.statusCode}: ${data}`);
          err.statusCode = res.statusCode;
          err.retryAfter = res.headers['retry-after'];
          return reject(err);
        }
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error(`Failed to parse Anthropic response: ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

const CLAUDE_MAX_RETRIES = 5;

async function callAnthropicAPI(payload) {
  let lastErr;
  for (let attempt = 1; attempt <= CLAUDE_MAX_RETRIES; attempt++) {
    try {
      return await callAnthropicAPIOnce(payload);
    } catch (err) {
      lastErr = err;
      const retryable = !err.statusCode || err.statusCode === 429 || err.statusCode === 529 || err.statusCode >= 500;
      if (!retryable || attempt === CLAUDE_MAX_RETRIES) throw err;
      const waitMs = err.retryAfter ? parseInt(err.retryAfter, 10) * 1000 : Math.min(1000 * 2 ** (attempt - 1), 15000);
      console.warn(`[claude] Retry ${attempt}/${CLAUDE_MAX_RETRIES} tras error: ${err.message} — esperando ${waitMs}ms`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

export async function generateConversationSummary(messages) {
  if (!messages?.length) return 'Sin mensajes para resumir.';
  const formatted = messages
    .map(m => {
      const who = m.role === 'user' ? 'Cliente' : m.role === 'admin' ? 'Agente' : 'Bot';
      return `${who}: ${m.content ?? ''}`;
    })
    .join('\n');

  const response = await callAnthropicAPI({
    model: MODEL,
    max_tokens: 2000,
    system: 'Generás resúmenes breves de conversaciones de atención al cliente en español rioplatense. Respondés SOLO con el resumen, sin encabezados ni listas.',
    messages: [{
      role: 'user',
      content: `Generá un resumen de 2 a 4 oraciones de esta conversación. Incluí: el motivo principal de la consulta y cómo terminó (resuelto, derivado a agente, pendiente).\n\nConversación:\n${formatted}`,
    }],
  });
  logUsage(response.usage, 'summary');
  return extractText(response).trim();
}

export async function generateBotResponse(userMessage, conversationHistory, context = {}) {
  const { knowledgeBase = '', customerContext = null, availableLabels = [], botConfig = {}, imageData = null, tarifario = '', recorridos = '', reclamos = {}, novedades = '' } = context;

  const systemContent = buildSystemPrompt(botConfig, knowledgeBase, customerContext, availableLabels, tarifario, recorridos, { reclamos, novedades });
  const messages = buildMessages(conversationHistory, userMessage, imageData);

  const response = await callAnthropicAPI({
    model: MODEL,
    max_tokens: BOT_REPLY_MAX_TOKENS,
    system: systemContent,
    messages,
  });

  logUsage(response.usage, 'bot_reply');
  return extractReply(response);
}

export function buildSystemPrompt(botConfig = {}, knowledgeBase, customerContext, availableLabels = [], tarifario = '', recorridos = '', { reclamos = {}, novedades = '' } = {}) {
  const botName = botConfig.botName || 'Asistente';
  const businessName = botConfig.businessName || 'Línea 126';
  const personality = botConfig.botPersonality ||
    `Respondés de forma amigable, natural y cercana — como lo haría una persona real del equipo.
Usás un tono cálido y profesional. Nunca robótico ni genérico.
Escribís en español rioplatense (vos, etc.) con claridad.
Si no sabés algo, lo decís honestamente.
Nunca inventás información sobre servicios, precios, plazos, procesos o links — solo usás los datos que te den. Si algo no está en la información que tenés, lo decís honestamente en vez de inventar o suponer.`;

  let prompt = `Sos el asistente virtual de ${businessName}. Tu nombre es ${botName}.\n${personality}`;
  prompt += buildNoHumanInstructions();
  prompt += buildReclamoInstructions(businessName, reclamos);
  if (tarifario) {
    prompt += `\n\n--- CUADRO TARIFARIO (fuente de verdad para precios) ---\n${tarifario}`;
  }
  if (recorridos) {
    prompt += `\n\n--- RECORRIDOS Y SECCIONES ---\n${recorridos}`;
  }
  if (knowledgeBase) {
    prompt += `\n\n--- INFORMACIÓN DE LA EMPRESA ---\n${knowledgeBase}`;
    prompt += `\n\nIMPORTANTE — USO DE ESTA INFORMACIÓN: Es TU fuente de verdad sobre horarios, procesos y políticas. Para precios usá el bloque CUADRO TARIFARIO de arriba, y para recorridos/secciones usá el bloque RECORRIDOS Y SECCIONES de arriba (cuando estén presentes). Antes de responder CUALQUIER consulta, revisá esta sección completa primero. Si algo aplica, compartilo directamente aunque el cliente no lo pida explícitamente. Si la consulta no está cubierta acá, NUNCA inventes ni supongas una respuesta — decí honestamente que no tenés ese dato.`;
  }
  if (availableLabels.length) {
    prompt += `\n\n--- ETIQUETAS ---\nDEBÉS etiquetar SIEMPRE esta conversación con al menos 1 etiqueta usando [LABEL:nombre] en tu respuesta (invisible para el cliente).
Etiquetas disponibles: ${availableLabels.join(', ')}.
Si ninguna aplica, creá una nueva con [NEW_LABEL:nombre] (ej: [NEW_LABEL:Consulta técnica]).
Guía:
- [LABEL:Consulta] → preguntas de horarios, recorridos o tarifas.
- [LABEL:Recorridos] → cómo llegar, qué ramal tomar, dónde para.
- [LABEL:Tarifas] → cuánto sale el boleto, SUBE, descuentos.
- [LABEL:Reclamo] → queja, incidente o cobro indebido.
- [LABEL:Objeto perdido] → pasajero busca algo que se le olvidó en una unidad.
Podés combinar varias etiquetas si aplica.`;
  }

  // Caché de prompt: todo lo de arriba es igual para todos los contactos y va
  // en un bloque cacheado (~10% del costo); lo que depende del contacto va
  // aparte, al final. No meter nada variable en el primer bloque.
  // TTL de 1 h: entre pasajero y pasajero suelen pasar más de 5 min y con el
  // TTL por defecto el bloque (~27k tokens) se reescribía casi en cada mensaje.
  const blocks = [{ type: 'text', text: prompt, cache_control: { type: 'ephemeral', ttl: '1h' } }];
  if (novedades) {
    blocks.push({ type: 'text', text: `--- NOVEDADES VIGENTES (desvíos, cortes, paros, avisos de la empresa) ---\n${novedades}\n\nIMPORTANTE — NOVEDADES: Son avisos cargados por la línea y tienen prioridad sobre los recorridos y horarios habituales. Si la consulta del pasajero (recorrido, parada, horario, cómo llegar) se ve afectada por alguna, avisale primero de la novedad y después respondé.` });
  }
  if (customerContext) blocks.push({ type: 'text', text: `--- PERFIL DEL CONTACTO ---\n${customerContext}` });
  return blocks;
}

function buildMessages(conversationHistory, newMessage, imageData = null) {
  const messages = [];
  if (conversationHistory?.length) {
    const recent = conversationHistory.slice(-10);
    for (const msg of recent) {
      const role = msg.role === 'user' ? 'user' : 'assistant';
      messages.push({ role, content: msg.content });
    }
  }
  if (imageData) {
    messages.push({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: imageData.mimeType, data: imageData.base64 } },
        { type: 'text', text: newMessage || 'Describí esta imagen en el contexto de la consulta del cliente.' },
      ],
    });
  } else {
    messages.push({ role: 'user', content: newMessage });
  }
  return messages;
}
