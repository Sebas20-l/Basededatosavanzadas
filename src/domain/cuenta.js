// Reglas de la cuenta que no dependen de la base de datos.

import { createHash, randomInt, timingSafeEqual } from "node:crypto";

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 72; // bcrypt ignora lo que pase de 72 bytes
export const NOMBRE_MAX = 80;
export const CODIGO_MINUTOS = 15;
export const CODIGO_INTENTOS = 5;

/** Mensaje de error si la contrasena no sirve; null si esta bien. */
export function problemaConPassword(password) {
  const texto = String(password ?? "");
  if (texto.length < PASSWORD_MIN) return `La contrasena debe tener al menos ${PASSWORD_MIN} caracteres.`;
  if (Buffer.byteLength(texto, "utf8") > PASSWORD_MAX) return `La contrasena no puede pasar de ${PASSWORD_MAX} caracteres.`;
  if (!/\p{L}/u.test(texto) || !/\p{N}/u.test(texto)) return "La contrasena debe tener al menos una letra y un numero.";
  return null;
}

/** Nombre limpio (sin espacios de mas) o lanza si no sirve. */
export function limpiarNombre(nombre) {
  const limpio = String(nombre ?? "").trim().replace(/\s+/g, " ");
  if (!limpio) throw new Error("El nombre es obligatorio.");
  if (limpio.length > NOMBRE_MAX) throw new Error(`El nombre no puede pasar de ${NOMBRE_MAX} caracteres.`);
  return limpio;
}

/** Codigo de 6 digitos para recuperar la contrasena ("004213" tambien vale). */
export function generarCodigo(aleatorio = randomInt) {
  return String(aleatorio(0, 1_000_000)).padStart(6, "0");
}

/** En Redis se guarda el hash del codigo, nunca el codigo. */
export function hashCodigo(codigo) {
  return createHash("sha256").update(String(codigo ?? "").trim()).digest("hex");
}

/** Compara en tiempo constante el codigo escrito con el hash guardado. */
export function codigoCorrecto(codigo, hashGuardado) {
  if (!hashGuardado) return false;
  const a = Buffer.from(hashCodigo(codigo), "hex");
  const b = Buffer.from(String(hashGuardado), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

const escaparHtml = texto => String(texto).replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Correo con el codigo para confirmar el correo al crear la cuenta. */
export function correoDeVerificacion(nombre, codigo) {
  const saludo = nombre ? `Hola ${nombre},` : "Hola,";
  const saludoHtml = nombre ? `Hola ${escaparHtml(nombre)},` : "Hola,";
  const texto =
    `${saludo}\n\nTu codigo para crear tu cuenta de Cafe Online es: ${codigo}\n\n` +
    `Vence en ${CODIGO_MINUTOS} minutos. Si no fuiste tu, ignora este correo.`;
  const html =
    `<p>${saludoHtml}</p><p>Tu código para crear tu cuenta de <b>Cafe Online</b> es:</p>` +
    `<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${codigo}</p>` +
    `<p>Vence en ${CODIGO_MINUTOS} minutos. Si no fuiste tú, ignora este correo.</p>`;
  return { asunto: "Confirma tu correo para Cafe Online", texto, html };
}

/** Texto y HTML del correo con el codigo. */
export function correoDeRecuperacion(nombre, codigo) {
  const saludo = nombre ? `Hola ${nombre},` : "Hola,";
  const saludoHtml = nombre ? `Hola ${escaparHtml(nombre)},` : "Hola,";
  const texto =
    `${saludo}\n\nTu codigo para cambiar la contrasena de Cafe Online es: ${codigo}\n\n` +
    `Vence en ${CODIGO_MINUTOS} minutos. Si no lo pediste, ignora este correo: tu contrasena no cambia.`;
  const html =
    `<p>${saludoHtml}</p><p>Tu código para cambiar la contraseña de <b>Cafe Online</b> es:</p>` +
    `<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${codigo}</p>` +
    `<p>Vence en ${CODIGO_MINUTOS} minutos. Si no lo pediste, ignora este correo: tu contraseña no cambia.</p>`;
  return { asunto: "Tu código para cambiar la contraseña", texto, html };
}
