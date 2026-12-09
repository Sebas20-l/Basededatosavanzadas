import { test } from "node:test";
import assert from "node:assert/strict";
import {
  codigoCorrecto, correoDeRecuperacion, correoDeVerificacion, generarCodigo, hashCodigo, limpiarNombre, problemaConPassword
} from "../src/domain/cuenta.js";
import { construirCorreo, correoConfigurado, enviarCorreo } from "../src/infrastructure/correo.js";

test("el codigo siempre tiene 6 digitos", () => {
  assert.equal(generarCodigo(() => 4213), "004213");
  assert.equal(generarCodigo(() => 999999), "999999");
  assert.match(generarCodigo(), /^\d{6}$/);
});

test("el codigo se compara contra su hash, sin guardar el codigo", () => {
  const hash = hashCodigo("123456");
  assert.notEqual(hash, "123456");
  assert.equal(codigoCorrecto("123456", hash), true);
  assert.equal(codigoCorrecto(" 123456 ", hash), true);
  assert.equal(codigoCorrecto("123457", hash), false);
  assert.equal(codigoCorrecto("123456", undefined), false);
});

test("reglas de la contrasena", () => {
  assert.match(problemaConPassword("123"), /al menos 8/);
  assert.match(problemaConPassword("solamenteletras"), /una letra y un numero/);
  assert.match(problemaConPassword("12345678"), /una letra y un numero/);
  assert.equal(problemaConPassword("secreta1"), null);
  assert.match(problemaConPassword("x".repeat(73)), /72/);
});

test("el nombre se limpia y no puede ir vacio", () => {
  assert.equal(limpiarNombre("  Ana   María  "), "Ana María");
  assert.throws(() => limpiarNombre("   "), /obligatorio/);
  assert.throws(() => limpiarNombre("a".repeat(81)), /80/);
});

test("el correo de recuperacion no deja meter HTML en el nombre", () => {
  const { html, texto } = correoDeRecuperacion("<b>Ana</b>", "123456");
  assert.ok(html.includes("&lt;b&gt;Ana&lt;/b&gt;"));
  assert.ok(texto.includes("123456"));
});

test("el correo para confirmar la cuenta lleva el codigo y escapa el nombre", () => {
  const { asunto, html, texto } = correoDeVerificacion("<i>Luis</i>", "654321");
  assert.match(asunto, /Confirma tu correo/);
  assert.ok(texto.includes("654321") && html.includes("654321"));
  assert.ok(html.includes("&lt;i&gt;Luis&lt;/i&gt;"));
});

const env = { BREVO_API_KEY: "clave", CORREO_REMITENTE: "cafe@ejemplo.com" };

test("sin clave de Brevo el correo esta desactivado", () => {
  assert.equal(correoConfigurado({}), false);
  assert.equal(correoConfigurado(env), true);
});

test("arma la peticion para Brevo", () => {
  const cuerpo = construirCorreo({ para: "ana@ulsa.mx", nombrePara: "Ana", asunto: "A", texto: "t", html: "<p>h</p>" }, env);
  assert.deepEqual(cuerpo.sender, { name: "Cafe Online", email: "cafe@ejemplo.com" });
  assert.deepEqual(cuerpo.to, [{ email: "ana@ulsa.mx", name: "Ana" }]);
});

test("manda el correo con la clave en el encabezado y avisa si Brevo falla", async () => {
  let llamada;
  const ok = async (url, opciones) => { llamada = { url, opciones }; return { ok: true }; };
  await enviarCorreo({ para: "ana@ulsa.mx", asunto: "A", texto: "t", html: "h" }, { env, fetchFn: ok });
  assert.equal(llamada.opciones.headers["api-key"], "clave");
  const falla = async () => ({ ok: false, status: 401, json: async () => ({ message: "Key not found" }) });
  await assert.rejects(enviarCorreo({ para: "a@b.mx", asunto: "A" }, { env, fetchFn: falla }), /401: Key not found/);
});
