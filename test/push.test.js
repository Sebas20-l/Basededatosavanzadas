import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import {
  leerCuentaServicio,
  firmarJwt,
  construirMensaje,
  tokenInvalido,
  enviarATokens,
  CANAL_ANDROID
} from "../src/infrastructure/push.js";
import { tituloDeEstado, avisoPedidoNuevo } from "../src/domain/avisos.js";

// Llave generada en la prueba: no hay credenciales reales en el repo
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
const cuenta = {
  project_id: "proyecto-prueba",
  client_email: "push@proyecto-prueba.iam.gserviceaccount.com",
  private_key: pem
};

test("lee la cuenta de servicio en JSON o en base64", () => {
  const json = JSON.stringify(cuenta);
  assert.equal(leerCuentaServicio(json).project_id, "proyecto-prueba");
  assert.equal(leerCuentaServicio(Buffer.from(json).toString("base64")).client_email, cuenta.client_email);
});

test("convierte los \\n literales de la llave en saltos de linea", () => {
  const conEscapes = JSON.stringify({ ...cuenta, private_key: pem.replace(/\n/g, "\\n") });
  assert.equal(leerCuentaServicio(conEscapes).private_key, pem);
});

test("sin variable o con datos incompletos no hay push", () => {
  assert.equal(leerCuentaServicio(undefined), null);
  assert.equal(leerCuentaServicio("   "), null);
  assert.equal(leerCuentaServicio("{no es json"), null);
  assert.equal(leerCuentaServicio(JSON.stringify({ project_id: "x" })), null);
});

test("el JWT va firmado con RS256 y pide el scope de FCM", () => {
  const jwt = firmarJwt(cuenta, 1_700_000_000);
  const [encabezado, datos, firma] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(encabezado, "base64url")), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(datos, "base64url"));
  assert.equal(claims.iss, cuenta.client_email);
  assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
  assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
  assert.equal(claims.exp - claims.iat, 3600);
  const valida = createVerify("RSA-SHA256").update(`${encabezado}.${datos}`).verify(publicKey, firma, "base64url");
  assert.equal(valida, true);
});

test("el mensaje usa el canal de la app, prioridad alta y datos como texto", () => {
  const { message } = construirMensaje("tok", {
    titulo: "Pedido listo",
    cuerpo: "Muestra el codigo 0420",
    datos: { pedidoId: 123, estado: "LISTO", vacio: null }
  });
  assert.equal(message.token, "tok");
  assert.deepEqual(message.notification, { title: "Pedido listo", body: "Muestra el codigo 0420" });
  assert.equal(message.android.priority, "high");
  assert.equal(message.android.notification.channel_id, CANAL_ANDROID);
  assert.deepEqual(message.data, {
    pedidoId: "123", estado: "LISTO", title: "Pedido listo", body: "Muestra el codigo 0420"
  });
});

test("solo se borran los tokens que FCM da por muertos", () => {
  assert.equal(tokenInvalido(404, null), true);
  assert.equal(tokenInvalido(400, { error: { details: [{ errorCode: "UNREGISTERED" }] } }), true);
  assert.equal(tokenInvalido(400, {
    error: { status: "INVALID_ARGUMENT", message: "The registration token is not a valid FCM registration token" }
  }), true);
  assert.equal(tokenInvalido(400, { error: { status: "INVALID_ARGUMENT", message: "Invalid JSON payload" } }), false);
  assert.equal(tokenInvalido(500, null), false);
  assert.equal(tokenInvalido(401, { error: { status: "UNAUTHENTICATED" } }), false);
});

function respuesta(status, cuerpo) {
  return { ok: status >= 200 && status < 300, status, json: async () => cuerpo };
}

test("envia a cada token y regresa los invalidos", async () => {
  const llamadas = [];
  const fetchFn = async (url, opciones) => {
    llamadas.push({ url, opciones });
    if (url.includes("oauth2")) return respuesta(200, { access_token: "acceso", expires_in: 3600 });
    const { message } = JSON.parse(opciones.body);
    return message.token === "muerto" ? respuesta(404, {}) : respuesta(200, { name: "ok" });
  };
  const invalidos = await enviarATokens(["vivo", "muerto"], { titulo: "t", cuerpo: "c" }, { cuenta, fetchFn });
  assert.deepEqual(invalidos, ["muerto"]);
  const envios = llamadas.filter(l => l.url.includes("fcm.googleapis.com"));
  assert.equal(envios.length, 2);
  assert.ok(envios[0].url.endsWith("/projects/proyecto-prueba/messages:send"));
  assert.equal(envios[0].opciones.headers.Authorization, "Bearer acceso");
});

test("si Google falla no lanza ni borra tokens", async () => {
  const fetchFn = async () => { throw new Error("sin red"); };
  const otraCuenta = { ...cuenta, project_id: "otro" };
  // El access token ya puede estar en cache de la prueba anterior: forzamos fallo en FCM tambien
  assert.deepEqual(await enviarATokens(["a"], { titulo: "t", cuerpo: "c" }, { cuenta: otraCuenta, fetchFn }), []);
});

test("sin cuenta o sin tokens no se llama a la red", async () => {
  let llamadas = 0;
  const fetchFn = async () => { llamadas++; return respuesta(200, {}); };
  assert.deepEqual(await enviarATokens(["a"], { titulo: "t", cuerpo: "c" }, { cuenta: null, fetchFn }), []);
  assert.deepEqual(await enviarATokens([], { titulo: "t", cuerpo: "c" }, { cuenta, fetchFn }), []);
  assert.equal(llamadas, 0);
});

test("titulos del push del comprador por estado", () => {
  assert.equal(tituloDeEstado("LISTO"), "¡Tu pedido está listo!");
  assert.equal(tituloDeEstado("CANCELADO"), "Pedido cancelado");
  assert.equal(tituloDeEstado("OTRO"), "Tu pedido cambió");
});

test("aviso de pedido nuevo para la cocina", () => {
  const aviso = avisoPedidoNuevo({
    _id: "p1",
    estado: "PENDIENTE",
    items: [{ cantidad: 2 }, { cantidad: 1 }],
    total: { monto: 95, moneda: "MXN" }
  });
  assert.equal(aviso.titulo, "Pedido nuevo");
  assert.equal(aviso.cuerpo, "3 piezas por $95.00 MXN.");
  assert.deepEqual(aviso.datos, { tipo: "PEDIDO_NUEVO", pedidoId: "p1", estado: "PENDIENTE" });
  assert.equal(avisoPedidoNuevo({ id: "p2", items: [{ cantidad: 1 }], total: { monto: 20, moneda: "MXN" } }).cuerpo,
    "1 pieza por $20.00 MXN.");
});
