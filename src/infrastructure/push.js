// Notificaciones push con Firebase Cloud Messaging (API HTTP v1).
//
//   dispositivos:<usuarioId>   Set en Redis con los tokens FCM de los telefonos
//                              donde el usuario tiene la sesion abierta.
//   dispositivo:<token>        A que usuario pertenece el token (si alguien
//                              cambia de cuenta en el mismo telefono, el token
//                              se mueve y la cuenta anterior deja de recibir).
//
// Credenciales: la variable FIREBASE_SERVICE_ACCOUNT con el JSON de la cuenta de
// servicio de Firebase (tal cual o en base64). Sin ella el push se omite y la app
// sigue funcionando con misNotificaciones (fail-safe, igual que RabbitMQ).
//
// No usa dependencias: el JWT se firma con node:crypto y se llama a Google con fetch.

import { createSign } from "node:crypto";
import { redisClient } from "./redis.js";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
// Canal que crea la app (MyFirebaseMessagingService.CHANNEL_ID)
export const CANAL_ANDROID = "pedidos_channel";
// Un token que no se vuelve a registrar en 60 dias se olvida solo
const TTL_DISPOSITIVO_SEGUNDOS = 60 * 24 * 60 * 60;

const claveDispositivos = usuarioId => `dispositivos:${usuarioId}`;
const claveDueno = token => `dispositivo:${token}`;

// ---------------------------------------------------------------
// Partes puras (se prueban sin red)
// ---------------------------------------------------------------

/** Lee la cuenta de servicio de la variable de entorno; null si no esta o no sirve. */
export function leerCuentaServicio(valor = process.env.FIREBASE_SERVICE_ACCOUNT) {
  if (!valor?.trim()) return null;
  let texto = valor.trim();
  if (!texto.startsWith("{")) {
    texto = Buffer.from(texto, "base64").toString("utf8");
  }
  try {
    const cuenta = JSON.parse(texto);
    if (!cuenta.project_id || !cuenta.client_email || !cuenta.private_key) return null;
    // En variables de entorno los saltos de linea suelen llegar como "\n" literal
    return { ...cuenta, private_key: cuenta.private_key.replace(/\\n/g, "\n") };
  } catch {
    return null;
  }
}

const base64url = texto => Buffer.from(texto).toString("base64url");

/** JWT firmado (RS256) que Google cambia por un access token de OAuth2. */
export function firmarJwt(cuenta, ahoraSegundos = Math.floor(Date.now() / 1000)) {
  const encabezado = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const datos = base64url(JSON.stringify({
    iss: cuenta.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: ahoraSegundos,
    exp: ahoraSegundos + 3600
  }));
  const firma = createSign("RSA-SHA256")
    .update(`${encabezado}.${datos}`)
    .sign(cuenta.private_key, "base64url");
  return `${encabezado}.${datos}.${firma}`;
}

/**
 * Mensaje de FCM para un telefono. Los datos tienen que ser strings; el canal y
 * la prioridad alta hacen que Android lo muestre aunque la app este cerrada.
 */
export function construirMensaje(token, { titulo, cuerpo, datos = {} }) {
  const data = Object.fromEntries(
    Object.entries({ ...datos, title: titulo, body: cuerpo })
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)])
  );
  return {
    message: {
      token,
      notification: { title: titulo, body: cuerpo },
      data,
      android: {
        priority: "high",
        notification: { channel_id: CANAL_ANDROID }
      }
    }
  };
}

/** true si FCM dice que el token ya no sirve (app desinstalada, token viejo...). */
export function tokenInvalido(status, cuerpo) {
  if (status === 404) return true;
  const error = cuerpo?.error ?? {};
  const codigo = (error.details ?? []).find(d => d?.errorCode)?.errorCode ?? error.status;
  if (codigo === "UNREGISTERED") return true;
  // 400 por un token mal formado; otros 400 (ej. un campo mal armado) no son culpa del token
  return status === 400 && codigo === "INVALID_ARGUMENT" && /registration token/i.test(error.message ?? "");
}

// ---------------------------------------------------------------
// Cliente de FCM
// ---------------------------------------------------------------

let accesoCache = null; // { token, expira (ms) }

async function accessToken(cuenta, fetchFn) {
  if (accesoCache && accesoCache.expira - 60_000 > Date.now()) return accesoCache.token;
  const respuesta = await fetchFn(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: firmarJwt(cuenta)
    })
  });
  if (!respuesta.ok) {
    throw new Error(`Google rechazo la cuenta de servicio (${respuesta.status}).`);
  }
  const { access_token, expires_in } = await respuesta.json();
  accesoCache = { token: access_token, expira: Date.now() + (expires_in ?? 3600) * 1000 };
  return access_token;
}

/**
 * Manda el aviso a cada token. Devuelve los tokens que FCM marco como invalidos
 * para que se borren. Nunca lanza: si FCM falla, el pedido no se ve afectado.
 */
export async function enviarATokens(tokens, aviso, { cuenta = leerCuentaServicio(), fetchFn = fetch } = {}) {
  if (!cuenta || !tokens.length) return [];
  const invalidos = [];
  try {
    const acceso = await accessToken(cuenta, fetchFn);
    const url = `https://fcm.googleapis.com/v1/projects/${cuenta.project_id}/messages:send`;
    await Promise.all(tokens.map(async token => {
      const respuesta = await fetchFn(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${acceso}`, "Content-Type": "application/json" },
        body: JSON.stringify(construirMensaje(token, aviso))
      });
      if (respuesta.ok) {
        console.log(`[PUSH] Enviado "${aviso.titulo}" a un telefono`);
        return;
      }
      const cuerpo = await respuesta.json().catch(() => null);
      if (tokenInvalido(respuesta.status, cuerpo)) {
        invalidos.push(token);
      } else {
        console.warn(`[PUSH] FCM respondio ${respuesta.status}: ${cuerpo?.error?.message ?? ""}`);
      }
    }));
  } catch (error) {
    console.warn(`[PUSH] No se pudo enviar: ${error.message}`);
  }
  return invalidos;
}

export function pushConfigurado() {
  return leerCuentaServicio() !== null;
}

/** Al arrancar: deja en la consola si el push quedo activo o por que no. */
export function avisarEstadoPush() {
  const valor = process.env.FIREBASE_SERVICE_ACCOUNT;
  const cuenta = leerCuentaServicio(valor);
  if (cuenta) {
    console.log(`Push activo (Firebase, proyecto ${cuenta.project_id})`);
  } else if (!valor?.trim()) {
    console.warn("AVISO: Push desactivado: falta FIREBASE_SERVICE_ACCOUNT. Los avisos solo se ven dentro de la app.");
  } else {
    console.warn("AVISO: Push desactivado: FIREBASE_SERVICE_ACCOUNT no es un JSON valido de cuenta de servicio (o le faltan project_id, client_email o private_key).");
  }
}

// ---------------------------------------------------------------
// Tokens por usuario (Redis)
// ---------------------------------------------------------------

export async function registrarDispositivo(usuarioId, token) {
  const anterior = await redisClient.get(claveDueno(token));
  const multi = redisClient.multi();
  if (anterior && anterior !== String(usuarioId)) {
    multi.sRem(claveDispositivos(anterior), token);
  }
  multi
    .sAdd(claveDispositivos(usuarioId), token)
    .expire(claveDispositivos(usuarioId), TTL_DISPOSITIVO_SEGUNDOS)
    .set(claveDueno(token), String(usuarioId), { EX: TTL_DISPOSITIVO_SEGUNDOS });
  await multi.exec();
}

export async function quitarDispositivo(usuarioId, token) {
  const dueno = await redisClient.get(claveDueno(token));
  const multi = redisClient.multi().sRem(claveDispositivos(usuarioId), token);
  if (dueno === String(usuarioId)) multi.del(claveDueno(token));
  await multi.exec();
}

/** Push a todos los telefonos de esos usuarios. Fire-and-forget: no lanza. */
export async function enviarPush(usuarioIds, aviso) {
  if (!pushConfigurado()) return;
  try {
    const ids = [...new Set(usuarioIds.map(String))];
    const porUsuario = await Promise.all(
      ids.map(async id => ({ id, tokens: await redisClient.sMembers(claveDispositivos(id)) }))
    );
    const todos = porUsuario.flatMap(u => u.tokens);
    if (!todos.length) {
      console.log(`[PUSH] Sin telefonos registrados para ${ids.length} usuario(s): no se envia "${aviso.titulo}"`);
      return;
    }
    const invalidos = new Set(await enviarATokens(todos, aviso));
    if (!invalidos.size) return;
    const multi = redisClient.multi();
    for (const { id, tokens } of porUsuario) {
      for (const token of tokens.filter(t => invalidos.has(t))) {
        multi.sRem(claveDispositivos(id), token).del(claveDueno(token));
      }
    }
    await multi.exec();
  } catch (error) {
    console.warn(`[PUSH] Error al preparar el envio: ${error.message}`);
  }
}
