// Límite de pedidos a Discogs: 60 por minuto en una ventana móvil (los 60 segundos anteriores a cada pedido).
// Usamos 55 para dejar margen: el backend cuenta el pedido cuando sale y Discogs cuando llega.
const LIMITE = 55;
const VENTANA_MS = 60 * 1000;

// Cuánto puede esperar un pedido de la app a que se libere un turno. Más que eso y la ruta responde 503.
const ESPERA_MAXIMA_MS = 10 * 1000;

// Se alcanzó el límite: la ruta responde 503 y le dice a la app en cuántos segundos reintentar.
export class LimiteDiscogsError extends Error {
  constructor(public reintentarEnS: number) {
    super("Se alcanzó el límite de pedidos a Discogs, probá de nuevo en unos segundos");
  }
}

// Cuándo sale (o salió) cada pedido de la ventana actual, en orden. Puede haber turnos en el futuro:
// son pedidos que ya reservaron su lugar y están esperando.
const turnos: number[] = [];

// Reserva un turno para pedirle algo a Discogs y espera hasta que llegue.
// Si hay lugar en la ventana, el turno es ahora. Si no, es cuando salga de la ventana el pedido
// que ocupa el lugar número LIMITE contando desde el último.
export async function esperarTurno() {
  const ahora = Date.now();
  while (turnos.length > 0 && turnos[0] <= ahora - VENTANA_MS) turnos.shift();

  const turno = turnos.length < LIMITE ? ahora : turnos[turnos.length - LIMITE] + VENTANA_MS;
  const espera = turno - ahora;
  if (espera > ESPERA_MAXIMA_MS) throw new LimiteDiscogsError(Math.ceil(espera / 1000));

  turnos.push(turno);
  if (espera > 0) {
    console.log(`Discogs: límite alcanzado, el pedido espera ${Math.ceil(espera / 1000)} s`);
    await new Promise((resolve) => setTimeout(resolve, espera));
  }
}
