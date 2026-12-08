// Autenticacion hibrida: JWT firmado + sesion activa en Redis.
//
// - login:  firma un JWT con un jti (UUID) y guarda  SET sesion:<jti> <userId> EX <segundos>
// - logout: DEL sesion:<jti>  -> el token queda revocado aunque su firma siga siendo valida
// - contexto: cada peticion con token valida la firma Y que la sesion exista en Redis
// - sesiones:<userId> (Set) guarda los jti del usuario para poder cerrar todas
//   sus sesiones al cambiar la contrasena

import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { GraphQLError } from "graphql";
import { redisClient } from "./redis.js";

const JWT_SECRET = process.env.JWT_SECRET || "secreto-solo-para-desarrollo";
// 12 horas por defecto: un turno completo del vendedor sin que se le cierre la sesion
export const SESION_TTL_SEGUNDOS = parseInt(process.env.SESION_TTL_SEGUNDOS) || 43200;

if (!process.env.JWT_SECRET) {
  console.warn("AVISO: JWT_SECRET no esta definido en .env; se usa un secreto de desarrollo.");
}

const claveSesion = jti => `sesion:${jti}`;
const claveSesionesDe = usuarioId => `sesiones:${usuarioId}`;

// 403: hay sesion, pero el usuario no tiene permiso para esa accion.
export function prohibido(mensaje = "No tienes permiso para realizar esta accion.") {
  return new GraphQLError(mensaje, {
    extensions: { code: "FORBIDDEN", http: { status: 403 } }
  });
}

export function noAutorizado(mensaje = "No autorizado.") {
  return new GraphQLError(mensaje, {
    extensions: { code: "UNAUTHENTICATED", http: { status: 401 } }
  });
}

// El token lleva el rol y la escuela del usuario para que cada peticion sepa
// a que tenant (escuela) pertenece sin consultar MongoDB.
export async function iniciarSesion(usuario) {
  const usuarioId = usuario._id;
  const jti = randomUUID();
  const datos = {
    sub: String(usuarioId),
    rol: usuario.rol,
    esc: usuario.escuelaId ? String(usuario.escuelaId) : null
  };
  const token = jwt.sign(datos, JWT_SECRET, {
    jwtid: jti,
    expiresIn: SESION_TTL_SEGUNDOS
  });

  await redisClient
    .multi()
    .set(claveSesion(jti), String(usuarioId), { EX: SESION_TTL_SEGUNDOS })
    .sAdd(claveSesionesDe(usuarioId), jti)
    .expire(claveSesionesDe(usuarioId), SESION_TTL_SEGUNDOS)
    .exec();
  console.log(`[SESION] SET ${claveSesion(jti)} ${usuarioId} EX ${SESION_TTL_SEGUNDOS}`);

  return { token, expiraEn: SESION_TTL_SEGUNDOS, jti };
}

/** Cierra todas las sesiones del usuario menos [excepto] (la que hizo el cambio). */
export async function cerrarSesionesDe(usuarioId, excepto = null) {
  const jtis = await redisClient.sMembers(claveSesionesDe(usuarioId));
  const aCerrar = jtis.filter(jti => jti !== excepto);
  if (!aCerrar.length) return 0;
  const multi = redisClient.multi().sRem(claveSesionesDe(usuarioId), aCerrar);
  aCerrar.forEach(jti => multi.del(claveSesion(jti)));
  await multi.exec();
  console.log(`[SESION] Cerradas ${aCerrar.length} sesion(es) del usuario ${usuarioId}`);
  return aCerrar.length;
}

export async function cerrarSesion(jti) {
  const borradas = await redisClient.del(claveSesion(jti));
  console.log(`[SESION] DEL ${claveSesion(jti)} (${borradas} eliminada)`);
  return borradas === 1;
}

// Se ejecuta en cada peticion GraphQL (funcion context de Apollo).
// Sin encabezado Authorization la peticion sigue como anonima (login, catalogos...).
// Con encabezado, el token DEBE ser valido y su sesion DEBE seguir en Redis;
// si no, se rechaza toda la peticion con 401.
// IP de quien hace la peticion (para la auditoria). Detras de un proxy como
// Render llega en x-forwarded-for; en local, en el socket.
function ipDe(req) {
  const reenviada = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const ip = reenviada || req.socket?.remoteAddress || "127.0.0.1";
  const limpia = ip.replace(/^::ffff:/, "");
  return limpia === "::1" ? "127.0.0.1" : limpia;
}

export async function construirContexto({ req }) {
  const ip = ipDe(req);
  const encabezado = req.headers.authorization || "";
  if (!encabezado) {
    return { auth: null, ip };
  }

  const [esquema, token] = encabezado.split(" ");
  if (esquema !== "Bearer" || !token) {
    throw noAutorizado("El encabezado debe tener la forma: Authorization: Bearer <token>.");
  }

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch (error) {
    throw noAutorizado(`Token invalido: ${error.message}.`);
  }

  if (!payload.jti) {
    throw noAutorizado("El token no tiene identificador de sesion (jti).");
  }

  const usuarioEnSesion = await redisClient.get(claveSesion(payload.jti));
  if (usuarioEnSesion === null || usuarioEnSesion !== payload.sub) {
    throw noAutorizado("La sesion fue cerrada o expiro. Inicia sesion de nuevo.");
  }

  return {
    ip,
    auth: {
      usuarioId: payload.sub,
      jti: payload.jti,
      rol: payload.rol ?? null,
      escuelaId: payload.esc ?? null
    }
  };
}

// Para resolvers que exigen sesion iniciada.
export function requerirSesion(contexto) {
  if (!contexto.auth) {
    throw noAutorizado("Debes iniciar sesion (Authorization: Bearer <token>).");
  }
  return contexto.auth;
}
