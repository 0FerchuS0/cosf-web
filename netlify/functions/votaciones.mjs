// API de la página de votación de armazones (/votar/).
// Guarda votaciones, fotos y votos en Netlify Blobs.
import { getStore, getDeployStore } from "@netlify/blobs";
import configDescuento from "../../config/descuento.json" with { type: "json" };

const MAX_OPCIONES = 4;
const MIN_OPCIONES = 2;
const MAX_FOTOS = 2;
const MAX_BYTES_FOTO = 1_500_000;
const DURACION_MS = 24 * 60 * 60 * 1000;
const DIA_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[a-z0-9]{10}$/;
const VOTANTE_RE = /^[a-z0-9]{16,40}$/;
const MAX_CREADAS_POR_DIA = 40;
const CUPON_RE = /^[A-Z0-9]{8}$/;
const CLAVE_CANJE_DE_PRUEBA = "prueba-canje";

// Descuento por votar y premio de quien arma la votación: se editan en config/descuento.json.
function beneficio() {
  const num = (v, def) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : def);
  const porcentaje = num(configDescuento.porcentaje, null);
  const extra = num(configDescuento.extraInstagramPorcentaje, null);
  return {
    porcentaje,
    extraInstagram: extra,
    total: (porcentaje || 0) + (extra || 0) || null,
    dias: num(configDescuento.vigenciaDias, 15),
    comprasParaPremio: num(configDescuento.comprasParaPremio, null),
    premioCreador: String(configDescuento.premioCreador || "").trim() || null,
    premioDias: num(configDescuento.premioVigenciaDias, 30),
    aplicaA: String(configDescuento.aplicaA || "").trim() || null,
    condiciones: (configDescuento.condiciones || []).map(String),
  };
}

const MAX_CUPONES_POR_VOTACION = 300;

// Vence al final del día (hora de Paraguay, UTC-3) después de los días indicados.
function finDeDia(ahora, dias) {
  const OFFSET = 3 * 60 * 60 * 1000;
  const local = ahora + dias * DIA_MS - OFFSET;
  return Math.floor(local / DIA_MS) * DIA_MS + DIA_MS - 1 + OFFSET;
}

function codigoCupon() {
  const letras = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => letras[b % letras.length]).join("");
}

// Un cupón por celular y por votación; votar de nuevo devuelve el mismo.
async function cuponDe(store, id, votante, crearSiFalta) {
  const clave = `v/${id}/cupon/${votante}`;
  const existente = await store.get(clave);
  if (existente) return store.get(`cupon/${existente}`, { type: "json" });
  if (!crearSiFalta) return null;
  const { blobs } = await store.list({ prefix: `v/${id}/cupon/` });
  if (blobs.length >= MAX_CUPONES_POR_VOTACION) return null;
  const b = beneficio();
  const ahora = Date.now();
  // Primero el código (solo si es nuevo), después la reserva para este celular.
  let cupon;
  for (;;) {
    cupon = {
      tipo: "voto", codigo: codigoCupon(), votacion: id, creado: ahora, vence: finDeDia(ahora, b.dias),
      porcentaje: b.porcentaje, extraInstagram: b.extraInstagram, usado: null, instagram: false,
    };
    if ((await store.setJSON(`cupon/${cupon.codigo}`, cupon, { onlyIfNew: true })).modified) break;
  }
  const reserva = await store.set(clave, cupon.codigo, { onlyIfNew: true });
  if (!reserva.modified) {
    // Otro pedido del mismo celular llegó antes: se usa el suyo y se descarta este.
    await store.delete(`cupon/${cupon.codigo}`);
    return cuponDe(store, id, votante, false);
  }
  return cupon;
}

// Compras hechas con códigos de esta votación (cuenta para el premio de quien la armó).
async function comprasDe(store, id) {
  const { blobs } = await store.list({ prefix: `canjes/${id}/` });
  return blobs.length;
}

// Premio de quien armó la votación. Se guarda fuera de v/{id}/ para que siga valiendo
// aunque se borren las fotos. Se crea una sola vez, en el canje que completa las compras.
async function premioDe(store, id) {
  const codigo = await store.get(`premio/${id}`);
  return codigo ? store.get(`cupon/${codigo}`, { type: "json" }) : null;
}

async function crearPremioSiCorresponde(store, id) {
  const b = beneficio();
  if (!b.comprasParaPremio || !b.premioCreador) return;
  if ((await comprasDe(store, id)) < b.comprasParaPremio) return;
  if (await store.getMetadata(`premio/${id}`)) return;
  const ahora = Date.now();
  let codigo;
  do {
    codigo = codigoCupon();
  } while (!(await store.setJSON(`cupon/${codigo}`, {
    tipo: "premio", codigo, votacion: id, creado: ahora, vence: finDeDia(ahora, b.premioDias),
    premio: b.premioCreador, usado: null, instagram: false,
  }, { onlyIfNew: true })).modified);
  const reserva = await store.set(`premio/${id}`, codigo, { onlyIfNew: true });
  if (!reserva.modified) await store.delete(`cupon/${codigo}`);
}

const cuponPublico = (c) => (c ? { codigo: c.codigo, vence: c.vence, usado: Boolean(c.usado) } : null);

const CONTEXTOS_DE_PRUEBA = new Set(["deploy-preview", "branch-deploy", "dev"]);

export function tienda(contexto) {
  // Las vistas previas y la prueba local usan una tienda propia; cualquier otro caso, la de producción.
  if (CONTEXTOS_DE_PRUEBA.has(contexto)) {
    try {
      return getDeployStore({ name: "votaciones", consistency: "strong" });
    } catch {
      return getStore("votaciones-pruebas", { consistency: "strong" });
    }
  }
  return getStore("votaciones", { consistency: "strong" });
}

function json(datos, status = 200) {
  return new Response(JSON.stringify(datos), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

const error = (mensaje, status = 400) => json({ error: mensaje }, status);

function aleatorio(largo) {
  const letras = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(largo));
  return Array.from(bytes, (b) => letras[b % letras.length]).join("");
}

async function hash(texto) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function iguales(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function leerMeta(store, id) {
  if (!ID_RE.test(id)) return null;
  return store.get(`v/${id}/meta`, { type: "json" });
}

async function tokenValido(meta, req) {
  const token = req.headers.get("x-token") || "";
  return token.length > 0 && iguales(await hash(token), meta.tokenHash);
}

async function contarVotos(store, id, opciones) {
  const conteo = new Array(opciones).fill(0);
  const { blobs } = await store.list({ prefix: `v/${id}/voto/` });
  for (const { key } of blobs) {
    const op = Number(key.split("/")[3]);
    if (Number.isInteger(op) && op >= 0 && op < opciones) conteo[op]++;
  }
  return conteo;
}

// Código fijo solo para las vistas previas y la prueba local, que usan una tienda aparte.
const CODIGO_DE_PRUEBA = "prueba-cosf";

async function crear(req, store, contexto) {
  let datos;
  try { datos = await req.json(); } catch { return error("Datos inválidos."); }
  // En las vistas previas también vale el código de prueba, aunque la variable esté cargada para todos los contextos.
  const validos = [Netlify.env.get("VOTACION_CODIGO"), CONTEXTOS_DE_PRUEBA.has(contexto) ? CODIGO_DE_PRUEBA : ""].filter(Boolean);
  if (!validos.length) return error("La creación de votaciones todavía no está habilitada.", 503);
  if (!validos.some((v) => iguales(String(datos.codigo || ""), v))) {
    return error("Este link no sirve para crear votaciones. Escaneá el QR del mostrador.", 403);
  }
  const opciones = Array.isArray(datos.opciones) ? datos.opciones : [];
  if (opciones.length < MIN_OPCIONES || opciones.length > MAX_OPCIONES) {
    return error(`Cargá entre ${MIN_OPCIONES} y ${MAX_OPCIONES} armazones.`);
  }
  if (!opciones.every((n) => Number.isInteger(n) && n >= 1 && n <= MAX_FOTOS)) {
    return error(`Cada armazón lleva 1 o ${MAX_FOTOS} fotos.`);
  }
  // Tope diario de votaciones nuevas, por si el código del QR circula fuera del local.
  const dia = new Date().toISOString().slice(0, 10);
  const creadasHoy = Number(await store.get(`limite/${dia}`)) || 0;
  if (creadasHoy >= MAX_CREADAS_POR_DIA) return error("Por hoy ya no se pueden crear más votaciones. Probá mañana.", 429);
  await store.set(`limite/${dia}`, String(creadasHoy + 1));
  const nombre = String(datos.nombre || "").replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 30);
  const id = aleatorio(10);
  const token = aleatorio(32);
  const meta = {
    id,
    nombre,
    opciones: opciones.map((fotos) => ({ fotos })),
    creada: Date.now(),
    publicada: null,
    cierra: null,
    tokenHash: await hash(token),
  };
  await store.setJSON(`v/${id}/meta`, meta);
  return json({ id, token }, 201);
}

async function subirFoto(req, store, meta, op, n) {
  if (!(await tokenValido(meta, req))) return error("No autorizado.", 401);
  if (meta.publicada) return error("La votación ya está publicada.", 409);
  if (!(op >= 0 && op < meta.opciones.length && n >= 0 && n < meta.opciones[op].fotos)) {
    return error("Foto fuera de rango.");
  }
  const buf = await req.arrayBuffer();
  const b = new Uint8Array(buf);
  if (b.length < 100 || b.length > MAX_BYTES_FOTO) return error("La foto es muy pesada.", 413);
  if (!(b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)) return error("La foto tiene que ser JPG.");
  await store.set(`v/${meta.id}/foto/${op}-${n}`, buf);
  return json({ ok: true });
}

async function verFoto(store, meta, op, n) {
  const datos = await store.get(`v/${meta.id}/foto/${op}-${n}`, { type: "arrayBuffer" });
  if (!datos) return error("Foto no encontrada.", 404);
  return new Response(datos, {
    headers: {
      "content-type": "image/jpeg",
      "cache-control": "private, max-age=86400",
      "x-robots-tag": "noindex",
    },
  });
}

async function publicar(req, store, meta) {
  if (!(await tokenValido(meta, req))) return error("No autorizado.", 401);
  if (meta.publicada) return json({ ok: true, cierra: meta.cierra });
  const { blobs } = await store.list({ prefix: `v/${meta.id}/foto/` });
  const tiene = new Set(blobs.map((b) => b.key.split("/").pop()));
  for (let op = 0; op < meta.opciones.length; op++) {
    if (!tiene.has(`${op}-0`)) return error(`Falta la foto del armazón ${op + 1}.`);
  }
  meta.publicada = Date.now();
  meta.cierra = meta.publicada + DURACION_MS;
  await store.setJSON(`v/${meta.id}/meta`, meta);
  return json({ ok: true, cierra: meta.cierra });
}

// Cerrar antes de las 24 h: lo puede hacer quien armó la votación (su token) o el local (su clave).
async function cerrar(req, store, meta, contexto) {
  if (req.headers.get("x-clave") !== null) {
    const fallo = revisarClave(req, contexto);
    if (fallo) return fallo;
  } else if (!(await tokenValido(meta, req))) {
    return error("No autorizado.", 401);
  }
  const leido = await store.getWithMetadata(`v/${meta.id}/meta`, { type: "json" });
  const actual = leido && leido.data;
  if (!actual || !actual.publicada) return error("La votación todavía no está abierta.", 409);
  const ahora = Date.now();
  if (ahora >= actual.cierra) return json({ ok: true, cierra: actual.cierra });
  actual.cierra = ahora;
  actual.cerradaPor = req.headers.get("x-clave") !== null ? "local" : "creador";
  const escrito = await store.setJSON(`v/${meta.id}/meta`, actual, { onlyIfMatch: leido.etag });
  if (!escrito.modified) return error("No se pudo cerrar. Probá de nuevo.", 409);
  return json({ ok: true, cierra: ahora });
}

async function ver(req, store, meta, url, contexto) {
  const ahora = Date.now();
  const cerrada = Boolean(meta.cierra && ahora >= meta.cierra);
  const esCreador = await tokenValido(meta, req);
  const votante = url.searchParams.get("votante") || "";
  let miVoto = null;
  if (VOTANTE_RE.test(votante)) {
    for (let op = 0; op < meta.opciones.length; op++) {
      if (await store.getMetadata(`v/${meta.id}/voto/${op}/${votante}`)) { miVoto = op; break; }
    }
  }
  const respuesta = {
    id: meta.id,
    nombre: meta.nombre,
    opciones: meta.opciones,
    estado: !meta.publicada ? "borrador" : cerrada ? "cerrada" : "abierta",
    fotosBorradas: Boolean(meta.fotosBorradas),
    cierra: meta.cierra,
    ahora,
    miVoto,
    esCreador,
  };
  respuesta.beneficio = beneficio();
  respuesta.simulacion = esCreador && simulacionPermitida(contexto);
  if (esCreador && meta.publicada) {
    await crearPremioSiCorresponde(store, meta.id); // por si un canje se cortó antes de crearlo
    respuesta.compras = await comprasDe(store, meta.id);
    respuesta.premio = cuponPublico(await premioDe(store, meta.id));
  }
  if (miVoto !== null && !esCreador) respuesta.miCupon = cuponPublico(await cuponDe(store, meta.id, votante, false));
  // Los resultados se ven al votar, al cerrar o si sos quien creó la votación.
  if (meta.publicada && (cerrada || esCreador || miVoto !== null)) {
    respuesta.votos = await contarVotos(store, meta.id, meta.opciones.length);
  }
  return json(respuesta);
}

async function yaVoto(store, id, votante, opciones) {
  for (let op = 0; op < opciones; op++) {
    if (await store.getMetadata(`v/${id}/voto/${op}/${votante}`)) return true;
  }
  return false;
}

async function votar(req, store, meta) {
  if (!meta.publicada) return error("La votación todavía no empezó.", 409);
  if (Date.now() >= meta.cierra) return error("La votación ya cerró.", 409);
  if (await tokenValido(meta, req)) return error("Quien armó la votación no vota: mirá los resultados.", 403);
  let datos;
  try { datos = await req.json(); } catch { return error("Datos inválidos."); }
  const { votante } = datos;
  const opcion = Number(datos.opcion);
  if (!VOTANTE_RE.test(String(votante || ""))) return error("Votante inválido.");
  if (!(Number.isInteger(opcion) && opcion >= 0 && opcion < meta.opciones.length)) return error("Opción inválida.");
  // Un voto por celular: no se cambia. La marca por votante se escribe primero y solo si es nueva,
  // así dos pedidos a la vez del mismo celular no cuentan dos votos.
  if (await yaVoto(store, meta.id, votante, meta.opciones.length)) return error("Ya votaste en esta votación.", 409);
  const marca = await store.set(`v/${meta.id}/votante/${votante}`, String(opcion), { onlyIfNew: true });
  if (!marca.modified) return error("Ya votaste en esta votación.", 409);
  await store.set(`v/${meta.id}/voto/${opcion}/${votante}`, "1", { metadata: { t: Date.now() } });
  const votos = await contarVotos(store, meta.id, meta.opciones.length);
  const cupon = await cuponDe(store, meta.id, votante, true);
  return json({ ok: true, miVoto: opcion, votos, miCupon: cuponPublico(cupon) });
}

// Simulación de votos: solo en la versión de prueba (vista previa o prueba local), nunca en producción.
function simulacionPermitida(contexto) {
  return CONTEXTOS_DE_PRUEBA.has(contexto) || Netlify.env.get("PERMITIR_SIMULACION") === "1";
}

async function simular(req, store, meta, contexto) {
  if (!simulacionPermitida(contexto)) return error("Ruta no encontrada.", 404);
  if (!(await tokenValido(meta, req))) return error("No autorizado.", 401);
  if (req.method === "DELETE") {
    const { blobs } = await store.list({ prefix: `v/${meta.id}/voto/` });
    let borrados = 0;
    for (const { key } of blobs) {
      if (!key.split("/").pop().startsWith("sim")) continue;
      const info = await store.getMetadata(key);
      if (info?.metadata?.sim) { await store.delete(key); borrados++; }
    }
    return json({ ok: true, borrados, votos: await contarVotos(store, meta.id, meta.opciones.length) });
  }
  if (req.method !== "POST") return error("Método no permitido.", 405);
  if (!meta.publicada) return error("La votación todavía no empezó.", 409);
  if (Date.now() >= meta.cierra) return error("La votación ya cerró.", 409);
  // Un voto simulado por pedido, a un armazón al azar (parejo, para que el ranking cambie de lugar).
  const op = crypto.getRandomValues(new Uint32Array(1))[0] % meta.opciones.length;
  await store.set(`v/${meta.id}/voto/${op}/sim${aleatorio(17)}`, "1", { metadata: { t: Date.now(), sim: true } });
  return json({ ok: true, votos: await contarVotos(store, meta.id, meta.opciones.length) });
}

// Clave compartida del local (personal de COSF). Devuelve una respuesta de error o null si está bien.
function revisarClave(req, contexto) {
  const validas = [Netlify.env.get("CANJE_CLAVE"), CONTEXTOS_DE_PRUEBA.has(contexto) ? CLAVE_CANJE_DE_PRUEBA : ""].filter(Boolean);
  if (!validas.length) return error("La página del local todavía no está habilitada.", 503);
  if (!validas.some((v) => iguales(req.headers.get("x-clave") || "", v))) return error("Clave del local incorrecta.", 401);
  return null;
}

// Panel del local: todas las votaciones publicadas, con su ranking. Sin datos de quienes votan.
async function panel(req, store, contexto) {
  const fallo = revisarClave(req, contexto);
  if (fallo) return fallo;
  if (req.method !== "GET") return error("Método no permitido.", 405);
  const b = beneficio();
  // Solo los ids (carpetas v/{id}/), sin recorrer fotos ni votos.
  const ids = [];
  for await (const pagina of store.list({ prefix: "v/", directories: true, paginate: true })) {
    for (const dir of pagina.directories || []) {
      const id = dir.replace(/^v\//, "").replace(/\/$/, "");
      if (ID_RE.test(id)) ids.push(id);
    }
  }
  const ahora = Date.now();
  // Metas en tandas paralelas; se descartan borradores y se recorta a las 60 más relevantes.
  const enTandas = async (items, fn, tam = 8) => {
    const out = [];
    for (let i = 0; i < items.length; i += tam) out.push(...(await Promise.all(items.slice(i, i + tam).map(fn))));
    return out;
  };
  const metas = (await enTandas(ids, (id) => store.get(`v/${id}/meta`, { type: "json" }).catch(() => null)))
    .filter((m) => m && m.publicada && Array.isArray(m.opciones));
  metas.sort((x, y) => {
    const ax = ahora < x.cierra, ay = ahora < y.cierra;
    return ax !== ay ? (ax ? -1 : 1) : ax ? x.cierra - y.cierra : y.cierra - x.cierra;
  });
  const lista = await enTandas(metas.slice(0, 60), async (meta) => {
    try {
      const [votos, compras, premioCodigo] = await Promise.all([
        contarVotos(store, meta.id, meta.opciones.length), comprasDe(store, meta.id), store.get(`premio/${meta.id}`),
      ]);
      const premio = premioCodigo ? await store.get(`cupon/${premioCodigo}`, { type: "json" }) : null;
      return {
        id: meta.id, nombre: meta.nombre || "", publicada: meta.publicada, cierra: meta.cierra,
        estado: ahora >= meta.cierra ? "cerrada" : "abierta", fotosBorradas: Boolean(meta.fotosBorradas),
        votos, compras, premio: premio ? (premio.usado ? "entregado" : "ganado") : null,
      };
    } catch {
      return null;
    }
  });
  return json({ ahora, comprasParaPremio: b.comprasParaPremio, premioCreador: b.premioCreador, votaciones: lista.filter(Boolean) });
}

async function canje(req, store, partes, contexto) {
  const fallo = revisarClave(req, contexto);
  if (fallo) return fallo;
  const codigo = String(partes[0] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!CUPON_RE.test(codigo)) return error("El código tiene 8 letras o números.");
  const leido = await store.getWithMetadata(`cupon/${codigo}`, { type: "json" });
  if (!leido || !leido.data) return error("Ese código no existe.", 404);
  const cupon = leido.data;
  const b = beneficio();
  if (req.method === "POST" && partes[1] === "usar") {
    if (cupon.usado) return error("Ese código ya se usó.", 409);
    if (Date.now() > cupon.vence) return error("Ese código ya venció.", 409);
    let datos = {};
    try { datos = await req.json(); } catch {}
    cupon.usado = Date.now();
    cupon.instagram = cupon.tipo !== "premio" && Boolean(datos.instagram);
    // Solo se marca si nadie lo marcó mientras tanto (otro equipo a la vez).
    const escrito = await store.setJSON(`cupon/${codigo}`, cupon, { onlyIfMatch: leido.etag });
    if (!escrito.modified) return error("Ese código ya se usó.", 409);
    if (cupon.tipo !== "premio") {
      await store.set(`canjes/${cupon.votacion}/${codigo}`, String(cupon.usado));
      await crearPremioSiCorresponde(store, cupon.votacion);
    }
  } else if (req.method !== "GET") {
    return error("Método no permitido.", 405);
  }
  const compras = await comprasDe(store, cupon.votacion);
  return json({
    codigo,
    tipo: cupon.tipo || "voto",
    premio: cupon.tipo === "premio" ? cupon.premio || b.premioCreador : null,
    aplicaA: b.aplicaA,
    compras,
    comprasParaPremio: b.comprasParaPremio,
    estado: cupon.usado ? "usado" : Date.now() > cupon.vence ? "vencido" : "valido",
    vence: cupon.vence,
    usado: cupon.usado,
    instagram: cupon.instagram,
    porcentaje: cupon.porcentaje ?? b.porcentaje,
    extraInstagram: cupon.extraInstagram ?? b.extraInstagram,
    total: ((cupon.porcentaje ?? b.porcentaje) || 0) + ((cupon.extraInstagram ?? b.extraInstagram) || 0) || null,
  });
}

export async function borrarVotacion(store, id) {
  const { blobs } = await store.list({ prefix: `v/${id}/` });
  // La ficha va última, así una votación a medio borrar sigue apareciendo en la limpieza.
  const claves = blobs.map((b) => b.key).sort((a, b) => (a.endsWith("/meta") ? 1 : b.endsWith("/meta") ? -1 : 0));
  for (const key of claves) await store.delete(key);
}

export default async (req, context) => {
  const url = new URL(req.url);
  const segmentos = url.pathname.replace(/\/+$/, "").split("/"); // ["", "api", "votaciones" | "cupones", ...]
  const partes = segmentos.slice(3);
  const store = tienda(context?.deploy?.context);
  try {
    if (segmentos[2] === "cupones") return canje(req, store, partes, context?.deploy?.context);
    if (segmentos[2] === "panel") return panel(req, store, context?.deploy?.context);
    if (partes.length === 0) {
      return req.method === "POST" ? crear(req, store, context?.deploy?.context) : error("Método no permitido.", 405);
    }
    const meta = await leerMeta(store, partes[0]);
    if (!meta) return error("No encontramos esta votación. Puede que ya se haya borrado.", 404);

    if (partes.length === 1) {
      if (req.method === "GET") return ver(req, store, meta, url, context?.deploy?.context);
      if (req.method === "DELETE") {
        if (!(await tokenValido(meta, req))) return error("No autorizado.", 401);
        await borrarVotacion(store, meta.id);
        return json({ ok: true });
      }
    }
    if (partes.length === 2 && req.method === "POST") {
      if (partes[1] === "voto") return votar(req, store, meta);
      if (partes[1] === "publicar") return publicar(req, store, meta);
      if (partes[1] === "cerrar") return cerrar(req, store, meta, context?.deploy?.context);
    }
    if (partes.length === 2 && partes[1] === "simular") {
      return simular(req, store, meta, context?.deploy?.context);
    }
    if (partes.length === 4 && partes[1] === "fotos") {
      const op = Number(partes[2]);
      const n = Number(partes[3]);
      if (!Number.isInteger(op) || !Number.isInteger(n)) return error("Foto inválida.");
      if (req.method === "PUT") return subirFoto(req, store, meta, op, n);
      if (req.method === "GET") {
        if (!(op >= 0 && op < meta.opciones.length && n >= 0 && n < meta.opciones[op].fotos)) return error("Foto no encontrada.", 404);
        return verFoto(store, meta, op, n);
      }
    }
    return error("Ruta no encontrada.", 404);
  } catch (e) {
    console.error("votaciones:", e);
    return error("Algo falló de nuestro lado. Probá de nuevo en un momento.", 500);
  }
};

export const config = {
  path: ["/api/votaciones", "/api/votaciones/*", "/api/cupones/*", "/api/panel"],
};
