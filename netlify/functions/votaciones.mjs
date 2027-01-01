// API de la página de votación de armazones (/votar/).
// Guarda votaciones, fotos y votos en Netlify Blobs.
import { getStore, getDeployStore } from "@netlify/blobs";

const MAX_OPCIONES = 4;
const MIN_OPCIONES = 2;
const MAX_FOTOS = 2;
const MAX_BYTES_FOTO = 1_500_000;
const DURACION_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[a-z0-9]{10}$/;
const VOTANTE_RE = /^[a-z0-9]{16,40}$/;
const MAX_CREADAS_POR_DIA = 40;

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
  const codigoReal = Netlify.env.get("VOTACION_CODIGO") || (CONTEXTOS_DE_PRUEBA.has(contexto) ? CODIGO_DE_PRUEBA : "");
  if (!codigoReal) return error("La creación de votaciones todavía no está habilitada.", 503);
  if (!iguales(String(datos.codigo || ""), codigoReal)) {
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

async function ver(req, store, meta, url) {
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
    cierra: meta.cierra,
    ahora,
    miVoto,
    esCreador,
  };
  // Los resultados se ven al votar, al cerrar o si sos quien creó la votación.
  if (meta.publicada && (cerrada || esCreador || miVoto !== null)) {
    respuesta.votos = await contarVotos(store, meta.id, meta.opciones.length);
  }
  return json(respuesta);
}

async function votar(req, store, meta) {
  if (!meta.publicada) return error("La votación todavía no empezó.", 409);
  if (Date.now() >= meta.cierra) return error("La votación ya cerró.", 409);
  let datos;
  try { datos = await req.json(); } catch { return error("Datos inválidos."); }
  const { votante } = datos;
  const opcion = Number(datos.opcion);
  if (!VOTANTE_RE.test(String(votante || ""))) return error("Votante inválido.");
  if (!(Number.isInteger(opcion) && opcion >= 0 && opcion < meta.opciones.length)) return error("Opción inválida.");
  for (let op = 0; op < meta.opciones.length; op++) {
    if (op !== opcion) await store.delete(`v/${meta.id}/voto/${op}/${votante}`);
  }
  await store.set(`v/${meta.id}/voto/${opcion}/${votante}`, "1", { metadata: { t: Date.now() } });
  const votos = await contarVotos(store, meta.id, meta.opciones.length);
  return json({ ok: true, miVoto: opcion, votos });
}

export async function borrarVotacion(store, id) {
  const { blobs } = await store.list({ prefix: `v/${id}/` });
  // La ficha va última, así una votación a medio borrar sigue apareciendo en la limpieza.
  const claves = blobs.map((b) => b.key).sort((a, b) => (a.endsWith("/meta") ? 1 : b.endsWith("/meta") ? -1 : 0));
  for (const key of claves) await store.delete(key);
}

export default async (req, context) => {
  const url = new URL(req.url);
  const partes = url.pathname.replace(/\/+$/, "").split("/").slice(3); // tras /api/votaciones
  const store = tienda(context?.deploy?.context);
  try {
    if (partes.length === 0) {
      return req.method === "POST" ? crear(req, store, context?.deploy?.context) : error("Método no permitido.", 405);
    }
    const meta = await leerMeta(store, partes[0]);
    if (!meta) return error("No encontramos esta votación. Puede que ya se haya borrado.", 404);

    if (partes.length === 1) {
      if (req.method === "GET") return ver(req, store, meta, url);
      if (req.method === "DELETE") {
        if (!(await tokenValido(meta, req))) return error("No autorizado.", 401);
        await borrarVotacion(store, meta.id);
        return json({ ok: true });
      }
    }
    if (partes.length === 2 && req.method === "POST") {
      if (partes[1] === "voto") return votar(req, store, meta);
      if (partes[1] === "publicar") return publicar(req, store, meta);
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
  path: ["/api/votaciones", "/api/votaciones/*"],
};
