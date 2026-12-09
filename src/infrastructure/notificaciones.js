// Avisos al comprador cuando cambia el estado de su pedido.
//
//   notificaciones:<usuarioId>   Lista en Redis con los ultimos 50 avisos (7 dias).
//                                La app los lee con la query misNotificaciones.
//   PUBLISH pedidos:usuario:<id> Canal Pub/Sub para quien quiera escuchar en
//                                tiempo real (ej. un servicio de push o websockets).
//   Push FCM                     Ademas llega al telefono (ver push.js).

import { redisClient } from "./redis.js";
import { enviarPush } from "./push.js";
import { tituloDeEstado, avisoPedidoNuevo } from "../domain/avisos.js";

const MAXIMO = 50;
const TTL_SEGUNDOS = 7 * 24 * 60 * 60;

const claveLista = usuarioId => `notificaciones:${usuarioId}`;
export const canalUsuario = usuarioId => `pedidos:usuario:${usuarioId}`;

// titulo (opcional): si no viene, se usa el del estado ("Pedido aceptado"...)
export async function notificar(usuarioId, { pedidoId, estado, mensaje, titulo = null }) {
  const aviso = JSON.stringify({
    pedidoId: String(pedidoId),
    estado,
    mensaje,
    fecha: new Date().toISOString()
  });
  await redisClient
    .multi()
    .lPush(claveLista(usuarioId), aviso)
    .lTrim(claveLista(usuarioId), 0, MAXIMO - 1)
    .expire(claveLista(usuarioId), TTL_SEGUNDOS)
    .publish(canalUsuario(usuarioId), aviso)
    .exec();
  console.log(`[AVISO] ${canalUsuario(usuarioId)}: ${mensaje}`);
  // Sin await: el push no frena la respuesta al vendedor (enviarPush nunca lanza)
  enviarPush([usuarioId], {
    titulo: titulo ?? tituloDeEstado(estado),
    cuerpo: mensaje,
    datos: { tipo: "PEDIDO_ESTADO", pedidoId: String(pedidoId), estado }
  });
}

// Al vendedor y al dueño cuando entra un pedido. Solo push: misNotificaciones
// es la lista del comprador.
// formatoHora: como se escribe la hora de un pedido programado ("6:00 p. m.")
export function avisarPedidoNuevo(destinatarios, pedido, formatoHora) {
  if (!destinatarios.length) return;
  enviarPush(destinatarios, avisoPedidoNuevo(pedido, formatoHora));
}

// Recordatorio a la cocina (pedido sin aceptar o programado por empezar). Solo push.
export function avisarCocina(destinatarios, { titulo, cuerpo, datos }) {
  if (!destinatarios.length) return;
  enviarPush(destinatarios, { titulo, cuerpo, datos });
}

export async function leerNotificaciones(usuarioId, limite = 20) {
  const avisos = await redisClient.lRange(claveLista(usuarioId), 0, Math.max(0, limite - 1));
  return avisos.map(texto => JSON.parse(texto));
}
