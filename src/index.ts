// dotenv carga las variables de backend/.env (PORT, DISCOGS_TOKEN y DATABASE_URL).
import "dotenv/config";

import { Prisma } from "@prisma/client";
import cors from "cors";
import express from "express";

import { edicionesPorCodigo } from "./busquedas";
import { HASH_DE_RELLENO, hashear, verificar } from "./contrasenas";
import { ConfigError, DiscogsError, searchByBarcode } from "./discogs";
import { edicionConCache, edicionesPorIds } from "./ediciones";
import { limiteDiscos, limiteLogin, limiteRegistro } from "./limites";
import { LimiteDiscogsError } from "./limitador";
import { prisma } from "./prisma";
import { programarPurga } from "./purga";
import { nuevaSesion, requiereSesion } from "./sesiones";
import {
  PERFIL_PUBLICO,
  USUARIO_PUBLICO,
  releaseIdValido,
  validarHallazgo,
  validarLogin,
  validarRegistro,
  validarResena,
} from "./usuarios";

const app = express();
const port = Number(process.env.PORT ?? 3000);

// Express manda "X-Powered-By: Express" en cada respuesta. No le sirve a la app y le dice a cualquiera qué servidor es.
app.disable("x-powered-by");

// Se registran antes que las rutas: cors() deja que la app llame desde otro origen
// y express.json() convierte el body JSON en req.body.
app.use(cors());
app.use(express.json());

// Límite de pedidos por IP a las rutas de discos (src/limites.ts). Va antes del contador: un pedido bloqueado no se anota.
app.use(["/api/discogs", "/api/ediciones"], limiteDiscos);

// Cuenta y anota cada pedido de la app a las rutas de discos (/api/discogs y /api/ediciones). Junto con el contador "Discogs #N" de discogs.ts
// muestra cuántos pedidos de la app terminan en un pedido a Discogs y cuántos los resuelve la base.
let pedidosDeLaApp = 0;
app.use(["/api/discogs", "/api/ediciones"], (req, _res, next) => {
  pedidosDeLaApp++;
  console.log(`App #${pedidosDeLaApp} ${req.method} ${req.originalUrl}`);
  next();
});

// Prueba mínima: si responde, Express está vivo. Es lo primero que se prueba cuando algo no anda.
app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

// Respuesta de las rutas de discos cuando se alcanzó el límite de pedidos a Discogs (src/limitador.ts).
function limiteAlcanzado(res: express.Response, e: LimiteDiscogsError) {
  return res.set("Retry-After", String(e.reintentarEnS)).status(503).json({ error: e.message });
}

// Falta el token de Discogs o Discogs lo rechaza. El detalle va al log del servidor: al cliente no le sirve
// y le diría cómo está armado el backend.
function errorDeConfiguracion(res: express.Response, e: ConfigError) {
  console.error(e.message);
  return res.status(500).json({ error: "Error del servidor" });
}

// GET /api/discogs/barcode/:code
// Busca en Discogs las ediciones con ese código. Sin resultados no es un error: devuelve [].
app.get("/api/discogs/barcode/:code", async (req, res) => {
  // Se aceptan espacios y guiones porque así viene impreso en la funda ("6 96998 02071 9").
  const code = req.params.code.replace(/[\s-]/g, "");
  // Entre 8 (EAN-8) y 13 dígitos (EAN-13), los tipos que lee el escáner de la app.
  if (!/^\d{8,13}$/.test(code)) {
    return res.status(400).json({ error: "El código tiene que tener entre 8 y 13 dígitos" });
  }
  try {
    res.json(await searchByBarcode(code));
  } catch (e) {
    // Falta el token o Discogs lo rechaza: es un problema nuestro.
    if (e instanceof ConfigError) return errorDeConfiguracion(res, e);
    // Se alcanzó el límite de Discogs: 503 es "no disponible por ahora" y Retry-After dice en cuántos segundos reintentar.
    if (e instanceof LimiteDiscogsError) return limiteAlcanzado(res, e);
    // Discogs falló o no respondió (aunque haya respondido 500): 502 dice que el problema está en el servicio de afuera.
    if (e instanceof DiscogsError) return res.status(502).json({ error: e.message });
    res.status(502).json({ error: "No se pudo consultar Discogs" });
  }
});

// GET /api/discogs/releases/:id
// Una edición de Discogs con la forma que usa la app (incluye la tapa en coverUrl).
// Si se consultó hace menos de 6 horas sale de la base y no gasta un pedido de Discogs.
app.get("/api/discogs/releases/:id", async (req, res) => {
  // Mismo criterio que parseId de la práctica (número válido o 400), con la validación de releaseIdValido.
  const id = releaseIdValido(req.params.id);
  if (!id) return res.status(400).json({ error: "El id no es valido" });
  try {
    res.json(await edicionConCache(Number(id)));
  } catch (e) {
    if (e instanceof ConfigError) return errorDeConfiguracion(res, e);
    if (e instanceof LimiteDiscogsError) return limiteAlcanzado(res, e);
    if (e instanceof DiscogsError && e.status === 404) return res.status(404).json({ error: "No existe en Discogs" });
    res.status(502).json({ error: "No se pudo consultar Discogs" });
  }
});

// Máximo de ediciones por pedido con ?ids=. Discogs permite 60 pedidos por minuto: con la réplica vacía,
// un solo pedido de la app no debería poder gastarlos todos.
const MAX_IDS = 50;

// GET /api/ediciones?codigo=…   o   GET /api/ediciones?ids=1517028,15527003,…
// Ediciones completas (tapa, país, tracklist) en una sola respuesta, en lugar de un pedido por edición.
// Con codigo: las ediciones en vinilo con ese código de barras (el escaneo). Sin resultados devuelve [].
// Con ids: esas ediciones, en ese orden (el catálogo de la app). Se omiten los ids inválidos y los que no existen en Discogs.
// La búsqueda y cada edición salen de la réplica si se consultaron hace menos de 6 horas.
app.get("/api/ediciones", async (req, res) => {
  const { codigo: codigoCrudo, ids: idsCrudos } = req.query;
  if ((codigoCrudo === undefined) === (idsCrudos === undefined)) {
    return res.status(400).json({ error: "Hay que pasar codigo o ids, uno de los dos" });
  }
  let pedir: () => Promise<unknown>;
  if (codigoCrudo !== undefined) {
    // Mismo criterio que /api/discogs/barcode/:code: se aceptan espacios y guiones, y entre 8 y 13 dígitos.
    const codigo = typeof codigoCrudo === "string" ? codigoCrudo.replace(/[\s-]/g, "") : "";
    if (!/^\d{8,13}$/.test(codigo)) {
      return res.status(400).json({ error: "El código tiene que tener entre 8 y 13 dígitos" });
    }
    pedir = () => edicionesPorCodigo(codigo);
  } else {
    // "1517028,15527003". El tope se cuenta sobre la lista que llega, válidos o no.
    const textos = typeof idsCrudos === "string" ? idsCrudos.split(",") : [];
    if (textos.length > MAX_IDS) return res.status(400).json({ error: `Se pueden pedir hasta ${MAX_IDS} ediciones por vez` });
    // Un id inválido (por ejemplo una reseña vieja guardada como 1e+21) se saltea y no rompe el catálogo entero.
    const ids = textos.filter((id) => releaseIdValido(id)).map(Number);
    if (ids.length === 0) {
      return res.status(400).json({ error: "ids tiene que ser una lista de números separados por comas" });
    }
    pedir = () => edicionesPorIds(ids);
  }
  try {
    res.json(await pedir());
  } catch (e) {
    if (e instanceof ConfigError) return errorDeConfiguracion(res, e);
    if (e instanceof LimiteDiscogsError) return limiteAlcanzado(res, e);
    res.status(502).json({ error: "No se pudo consultar Discogs" });
  }
});

// POST /api/login  { identifier, password }  →  { usuario, token }
// identifier es el usuario o el email, como en la app. La contraseña se compara contra su hash (src/contrasenas.ts).
// Si coincide, se crea una sesión y la app recibe el token que va a mandar en cada pedido.
app.post("/api/login", limiteLogin, async (req, res) => {
  const datos = validarLogin(req.body);
  if ("error" in datos) return res.status(400).json({ error: datos.error });
  try {
    const where = datos.identifier.includes("@") ? { email: datos.identifier } : { username: datos.identifier };
    const usuario = await prisma.usuario.findUnique({ where, select: { ...USUARIO_PUBLICO, passwordHash: true } });
    // Si el usuario no existe se verifica igual, contra un hash de relleno: así la respuesta tarda lo mismo
    // y midiendo el tiempo no se sabe qué cuentas existen.
    const coincide = await verificar(datos.password, usuario?.passwordHash ?? (await HASH_DE_RELLENO));
    // Mismo mensaje si no existe o si la contraseña no coincide: no se revela qué cuentas existen.
    if (!usuario || !coincide) {
      return res.status(401).json({ error: "Usuario o contraseña incorrectos" });
    }
    const { passwordHash: _hash, ...publico } = usuario;
    const { token, fila } = nuevaSesion();
    await prisma.sesion.create({ data: { ...fila, usuarioId: publico.id } });
    res.json({ usuario: publico, token });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// POST /api/registro  { username, email, name, password }  →  { usuario, token }
// Al registrarse se queda logueado, así que también se crea la sesión.
app.post("/api/registro", limiteRegistro, async (req, res) => {
  const datos = validarRegistro(req.body);
  if ("error" in datos) return res.status(400).json({ error: datos.error });
  try {
    // Se guarda el hash, nunca la contraseña que llegó en el body.
    const { password, ...resto } = datos;
    const { token, fila } = nuevaSesion();
    // La sesión se crea anidada en el usuario: Prisma hace las dos inserciones en una transacción,
    // así no puede quedar un usuario sin sesión ni una sesión sin usuario.
    const usuario = await prisma.usuario.create({
      data: { ...resto, passwordHash: await hashear(password), sesiones: { create: fila } },
      select: USUARIO_PUBLICO,
    });
    res.status(201).json({ usuario, token });
  } catch (e) {
    // P2002: violación de @unique. El usuario o el email ya están en uso.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      return res.status(409).json({ error: "Ese usuario o email ya está registrado" });
    }
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// GET /api/yo  (con token)
// El usuario dueño del token. La app lo usa para saber si la sesión que tiene guardada sigue sirviendo.
app.get("/api/yo", requiereSesion, async (_req, res) => {
  try {
    const usuario = await prisma.usuario.findUnique({ where: { id: res.locals.usuarioId }, select: USUARIO_PUBLICO });
    // No debería pasar: si se borra el usuario, sus sesiones se borran en cascada.
    if (!usuario) return res.status(404).json({ error: "El usuario no existe" });
    res.json(usuario);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// DELETE /api/sesion  (con token)
// Cerrar sesión: borra la sesión de este token. Las de otros teléfonos del mismo usuario siguen andando.
// Después de esto el token ya no sirve, aunque alguien lo haya copiado: es lo que un JWT no permite sin más.
app.delete("/api/sesion", requiereSesion, async (_req, res) => {
  try {
    await prisma.sesion.delete({ where: { tokenHash: res.locals.tokenHash } });
    res.status(204).end();
  } catch (e) {
    // P2025: otro pedido con el mismo token la borró entre el middleware y acá. El resultado es el mismo.
    if (errorPrisma(e, "P2025")) return res.status(204).end();
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// Una reseña con su autor (perfil público: sin email ni contraseña), para que la app la muestre
// aunque el autor no esté en su mock.
const RESENA_CON_AUTOR = {
  id: true,
  usuarioId: true,
  releaseId: true,
  rating: true,
  body: true,
  createdAt: true,
  updatedAt: true,
  usuario: { select: PERFIL_PUBLICO },
} as const;

// GET /api/resenas?releaseId=…&usuarioId=…
// Todas las reseñas, de la más reciente a la más vieja. Los dos filtros son opcionales.
app.get("/api/resenas", async (req, res) => {
  const { releaseId, usuarioId } = req.query;
  try {
    const resenas = await prisma.resena.findMany({
      where: {
        ...(typeof releaseId === "string" && { releaseId }),
        ...(typeof usuarioId === "string" && { usuarioId }),
      },
      orderBy: { updatedAt: "desc" },
      select: RESENA_CON_AUTOR,
    });
    res.json(resenas);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// PUT /api/yo/resenas/:releaseId  { rating, body }  (con token)
// Crea la reseña del usuario logueado para esa edición o reemplaza la que había (PUT: el resultado es el mismo
// aunque se mande dos veces). El usuario sale del token (requiereSesion), no de la URL: así nadie puede
// escribir una reseña a nombre de otro cambiando un id.
app.put("/api/yo/resenas/:releaseId", requiereSesion, async (req, res) => {
  const { usuarioId } = res.locals;
  // Mismo criterio que /api/discogs/releases/:id: un número de release válido.
  const releaseId = releaseIdValido(req.params.releaseId);
  if (!releaseId) return res.status(400).json({ error: "El id del disco no es valido" });
  const datos = validarResena(req.body);
  if ("error" in datos) return res.status(400).json({ error: datos.error });
  try {
    const resena = await prisma.resena.upsert({
      where: { usuarioId_releaseId: { usuarioId, releaseId } },
      create: { usuarioId, releaseId, ...datos },
      update: datos,
      select: RESENA_CON_AUTOR,
    });
    res.json(resena);
  } catch (e) {
    // Ya no hace falta traducir P2003 (usuario inexistente): si el token es válido, el usuario existe,
    // porque al borrar un usuario se borran sus sesiones en cascada.
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// Un disco de la colección con la forma que usa la app: el hallazgo (tipo Find) o null.
type ItemColeccion = {
  releaseId: string;
  agregadoEn: Date;
  latitude: number | null;
  longitude: number | null;
  place: string | null;
  foundAt: Date | null;
};
// Con exacto en false (lecturas públicas) las coordenadas van redondeadas: se ve la zona, no la casa.
function itemParaApp(item: ItemColeccion, exacto: boolean) {
  const conHallazgo = item.latitude !== null && item.longitude !== null && item.foundAt !== null;
  const coordenada = (grados: number) => (exacto ? grados : redondear(grados));
  return {
    releaseId: item.releaseId,
    agregadoEn: item.agregadoEn,
    find: conHallazgo
      ? {
          latitude: coordenada(item.latitude!),
          longitude: coordenada(item.longitude!),
          place: item.place,
          date: item.foundAt!.toISOString(),
        }
      : null,
  };
}

// 2 decimales: unos 1,1 km. Alcanza para el barrio.
function redondear(grados: number) {
  return Math.round(grados * 100) / 100;
}

function errorPrisma(e: unknown, codigo: string) {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === codigo;
}

// GET /api/usuarios/:id
// Perfil público de un usuario, para ver el de otro coleccionista.
app.get("/api/usuarios/:id", async (req, res) => {
  try {
    const usuario = await prisma.usuario.findUnique({ where: { id: req.params.id }, select: PERFIL_PUBLICO });
    if (!usuario) return res.status(404).json({ error: "El usuario no existe" });
    res.json(usuario);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// GET /api/usuarios/:id/coleccion
// Los discos de un usuario, del último que agregó al primero, con dónde los encontró (coordenadas redondeadas).
app.get("/api/usuarios/:id/coleccion", async (req, res) => {
  try {
    const usuario = await prisma.usuario.findUnique({
      where: { id: req.params.id },
      select: { coleccion: { orderBy: { agregadoEn: "desc" } } },
    });
    if (!usuario) return res.status(404).json({ error: "El usuario no existe" });
    res.json(usuario.coleccion.map((item) => itemParaApp(item, false)));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// GET /api/yo/coleccion  (con token)
// Tu colección, igual que la pública pero con las coordenadas exactas.
app.get("/api/yo/coleccion", requiereSesion, async (_req, res) => {
  try {
    const coleccion = await prisma.coleccionItem.findMany({
      where: { usuarioId: res.locals.usuarioId },
      orderBy: { agregadoEn: "desc" },
    });
    res.json(coleccion.map((item) => itemParaApp(item, true)));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// PUT /api/yo/coleccion/:releaseId  (con token)
// Agrega el disco a la colección del usuario logueado. Si ya estaba, lo deja como está (PUT: mismo resultado si se repite).
app.put("/api/yo/coleccion/:releaseId", requiereSesion, async (req, res) => {
  const releaseId = releaseIdValido(req.params.releaseId);
  if (!releaseId) return res.status(400).json({ error: "El id del disco no es valido" });
  const { usuarioId } = res.locals;
  try {
    const item = await prisma.coleccionItem.upsert({
      where: { usuarioId_releaseId: { usuarioId, releaseId } },
      create: { usuarioId, releaseId },
      update: {},
    });
    res.json(itemParaApp(item, true));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// PUT /api/yo/coleccion/:releaseId/hallazgo  { latitude, longitude, place, date }  (con token)
// Dónde y cuándo encontró el disco. Llega después de agregarlo, cuando responde el GPS.
app.put("/api/yo/coleccion/:releaseId/hallazgo", requiereSesion, async (req, res) => {
  const releaseId = releaseIdValido(req.params.releaseId);
  if (!releaseId) return res.status(400).json({ error: "El id del disco no es valido" });
  const datos = validarHallazgo(req.body);
  if ("error" in datos) return res.status(400).json({ error: datos.error });
  try {
    const item = await prisma.coleccionItem.update({
      where: { usuarioId_releaseId: { usuarioId: res.locals.usuarioId, releaseId } },
      data: datos,
    });
    res.json(itemParaApp(item, true));
  } catch (e) {
    // P2025: no hay registro que actualizar. El disco no está en la colección.
    if (errorPrisma(e, "P2025")) return res.status(404).json({ error: "Ese disco no está en la colección" });
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// DELETE /api/yo/coleccion/:releaseId  (con token)
// Saca el disco de la colección del usuario logueado, y con él dónde se encontró.
app.delete("/api/yo/coleccion/:releaseId", requiereSesion, async (req, res) => {
  const releaseId = releaseIdValido(req.params.releaseId);
  if (!releaseId) return res.status(400).json({ error: "El id del disco no es valido" });
  try {
    await prisma.coleccionItem.delete({ where: { usuarioId_releaseId: { usuarioId: res.locals.usuarioId, releaseId } } });
    res.status(204).end();
  } catch (e) {
    if (errorPrisma(e, "P2025")) return res.status(404).json({ error: "Ese disco no está en la colección" });
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// GET /api/ranking
// Todos los usuarios con la cantidad de discos de su colección, de más a menos.
app.get("/api/ranking", async (_req, res) => {
  try {
    const usuarios = await prisma.usuario.findMany({
      select: { ...PERFIL_PUBLICO, _count: { select: { coleccion: true } } },
      orderBy: { username: "asc" },
    });
    const ranking = usuarios
      .map(({ _count, ...usuario }) => ({ usuario, discos: _count.coleccion }))
      .sort((a, b) => b.discos - a.discos);
    res.json(ranking);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Error del servidor" });
  }
});

// Manejador de errores: va después de todas las rutas y Express lo reconoce porque recibe 4 argumentos.
// Sin él, un JSON mal formado o un body muy grande responden con una página HTML que incluye el stack.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  const tipo = (err as { type?: string }).type;
  // express.json() marca así sus errores: JSON que no se puede leer, o más de 100 kb.
  if (tipo === "entity.parse.failed") return res.status(400).json({ error: "El cuerpo del pedido no es un JSON válido" });
  if (tipo === "entity.too.large") return res.status(413).json({ error: "El cuerpo del pedido es demasiado grande" });
  console.error(err);
  res.status(500).json({ error: "Error del servidor" });
});

// Sin host, Node escucha en todas las interfaces de la PC: el teléfono entra por la IP local.
app.listen(port, () => {
  console.log(`API escuchando en el puerto ${port}`);
  programarPurga();
});
