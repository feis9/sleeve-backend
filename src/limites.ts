// Límites de pedidos que recibe el backend, contados por IP. Si se pasan, la ruta responde 429 con Retry-After.
// Distinto de src/limitador.ts, que limita los pedidos que el backend le hace a Discogs.

import { rateLimit } from "express-rate-limit";

// Misma forma de error que el resto de la API ({ error }). standardHeaders agrega el header RateLimit
// (cuántos quedan y cuándo se reinicia) y, al bloquear, Retry-After.
function limite(windowMs: number, limit: number, error: string, skipSuccessfulRequests = false) {
  return rateLimit({
    windowMs,
    limit,
    skipSuccessfulRequests,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error },
  });
}

// Login: 10 intentos fallidos cada 15 minutos. Los exitosos no cuentan, así un usuario que entra bien no se bloquea.
export const limiteLogin = limite(15 * 60 * 1000, 10, "Demasiados intentos de login, probá de nuevo más tarde", true);

// Registro: 10 cuentas por hora.
export const limiteRegistro = limite(60 * 60 * 1000, 10, "Demasiados registros, probá de nuevo más tarde");

// Rutas de discos (/api/ediciones y /api/discogs): 60 pedidos por minuto, con un contador compartido.
export const limiteDiscos = limite(60 * 1000, 60, "Demasiados pedidos de discos, probá de nuevo en un minuto");
