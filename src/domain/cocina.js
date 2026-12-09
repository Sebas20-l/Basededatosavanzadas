// Reglas de la cocina y del menu que no dependen de la base de datos.

// "Extras" sin importar acentos ni mayusculas
const normalizar = texto =>
  String(texto ?? "").normalize("NFD").replace(/\p{Mn}+/gu, "").trim().toLowerCase();

export function esCategoriaExtras(categoria) {
  return normalizar(categoria) === "extras";
}

// Ids de extras sin repetidos ni vacios, en el orden en que llegaron
export function idsUnicos(ids) {
  const vistos = new Set();
  return (ids ?? [])
    .map(id => String(id ?? "").trim())
    .filter(id => id && !vistos.has(id) && vistos.add(id));
}

// -------------------------------------------------
// Agenda de la cocina
// -------------------------------------------------
// Cada pedido activo aparta un hueco [inicio, fin): fin es su hora de recogida
// e inicio = fin - minutos de preparacion. La cocina trabaja `capacidad`
// pedidos a la vez. El que pidio primero ya tiene su hueco apartado, asi que
// un pedido nuevo nunca se lo quita: busca el siguiente hueco libre.

const MINUTO = 60 * 1000;

// Cuantos huecos se usan al mismo tiempo, como maximo, dentro de [inicio, fin)
export function ocupacionMaxima(ocupados, inicio, fin) {
  // La cuenta solo sube donde empieza un hueco: basta revisar `inicio` y esos puntos
  const puntos = [inicio, ...ocupados.map(o => o.inicio).filter(t => t > inicio && t < fin)];
  return Math.max(0, ...puntos.map(t => ocupados.filter(o => o.inicio <= t && t < o.fin).length));
}

export function cabeEnAgenda(ocupados, inicio, fin, capacidad = 1) {
  return ocupacionMaxima(ocupados, inicio, fin) < Math.max(1, capacidad);
}

// Primer momento, desde `desde`, en que la cocina puede empezar un pedido de
// `preparacionMin` minutos. Solo puede ser `desde` o el fin de otro hueco.
export function primerInicioLibre(ocupados, desde, preparacionMin, capacidad = 1) {
  const duracion = Math.max(0, preparacionMin) * MINUTO;
  const candidatos = [desde, ...ocupados.map(o => o.fin).filter(t => t > desde)].sort((a, b) => a - b);
  return candidatos.find(t => cabeEnAgenda(ocupados, t, t + duracion, capacidad));
}

// Ultima hora, hasta `hasta`, en que un pedido puede quedar listo sin empezar
// antes de `desde`. Solo puede ser `hasta` o el inicio de otro hueco.
// undefined si no hay ninguna.
export function ultimoFinLibre(ocupados, desde, hasta, preparacionMin, capacidad = 1) {
  const duracion = Math.max(0, preparacionMin) * MINUTO;
  const candidatos = [hasta, ...ocupados.map(o => o.inicio).filter(t => t < hasta)].sort((a, b) => b - a);
  return candidatos.find(fin => fin - duracion >= desde && cabeEnAgenda(ocupados, fin - duracion, fin, capacidad));
}

/**
 * A que hora puede recogerse un pedido nuevo.
 *   ocupados:       huecos ya apartados [{ inicio, fin }] en ms
 *   horaSolicitada: Date opcional, si el comprador programo su pedido
 * Regresa { horaRecogida, masTemprana, disponible, horaSugerida }:
 *   - sin hora solicitada: la mas pronta que no le quita su hueco a nadie.
 *   - con hora solicitada: disponible = true si a esa hora la cocina tiene lugar;
 *     si no, horaSugerida es la hora libre mas cercana a la pedida (antes o
 *     despues; si quedan igual de cerca, la de antes). horaAntes y horaDespues
 *     traen las dos opciones (horaAntes puede ser null).
 */
export function planificarRecogida({ ahora, preparacionMin, ocupados = [], capacidad = 1, horaSolicitada = null }) {
  const t0 = ahora.getTime();
  // Sin nada que cocinar (aguas, refrescos) no aparta cocina
  if (preparacionMin <= 0) {
    const hora = horaSolicitada && horaSolicitada > ahora ? horaSolicitada : ahora;
    return { horaRecogida: new Date(hora), masTemprana: new Date(t0), disponible: true, horaSugerida: null };
  }
  const duracion = preparacionMin * MINUTO;
  const masTemprana = new Date(primerInicioLibre(ocupados, t0, preparacionMin, capacidad) + duracion);
  if (!horaSolicitada) {
    return { horaRecogida: masTemprana, masTemprana, disponible: true, horaSugerida: null };
  }
  const fin = horaSolicitada.getTime();
  const inicio = fin - duracion;
  const disponible = inicio >= t0 && cabeEnAgenda(ocupados, inicio, fin, capacidad);
  if (disponible) {
    return { horaRecogida: new Date(fin), masTemprana, disponible, horaSugerida: null };
  }
  const despues = primerInicioLibre(ocupados, Math.max(t0, inicio), preparacionMin, capacidad) + duracion;
  const antes = fin > masTemprana.getTime() ? ultimoFinLibre(ocupados, t0, fin, preparacionMin, capacidad) : undefined;
  const horaAntes = antes === undefined ? null : new Date(antes);
  const horaDespues = new Date(despues);
  const horaSugerida = horaAntes && fin - antes <= despues - fin ? horaAntes : horaDespues;
  return { horaRecogida: horaSugerida, masTemprana, disponible, horaSugerida, horaAntes, horaDespues };
}

/**
 * Cuando la cocina se libera (un pedido quedo listo antes o se cancelo), los
 * pedidos "lo antes posible" se recorren a la hora mas pronta que ahora cabe.
 *   pedidos: [{ id, fin, preparacionMin, movible }] en orden de llegada (el que
 *            pidio primero, primero). movible = false para los programados (el
 *            alumno eligio su hora) y los que ya se estan preparando.
 *   minimoMin: solo se mueve si gana al menos estos minutos (evita avisos por nada)
 * Regresa [{ id, fin }] con la nueva hora de recogida de los que se adelantan.
 */
export function adelantarAgenda({ ahora, pedidos, capacidad = 1, minimoMin = 2 }) {
  const t0 = ahora.getTime();
  const huecos = pedidos
    .filter(p => p.preparacionMin > 0)
    .map(p => ({ id: p.id, inicio: p.fin - p.preparacionMin * MINUTO, fin: p.fin }));
  const cambios = [];
  for (const pedido of pedidos) {
    if (!pedido.movible || pedido.preparacionMin <= 0) continue;
    const otros = huecos.filter(h => h.id !== pedido.id);
    const inicio = primerInicioLibre(otros, t0, pedido.preparacionMin, capacidad);
    const fin = inicio + pedido.preparacionMin * MINUTO;
    if (pedido.fin - fin < minimoMin * MINUTO) continue;
    const propio = huecos.find(h => h.id === pedido.id);
    propio.inicio = inicio;
    propio.fin = fin;
    cambios.push({ id: pedido.id, fin });
  }
  return cambios;
}
