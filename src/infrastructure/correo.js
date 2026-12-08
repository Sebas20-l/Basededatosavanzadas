// Correos transaccionales con Brevo (API HTTP v3), sin dependencias: se llama
// con fetch, igual que el push de Firebase.
//
//   BREVO_API_KEY      clave de la API de Brevo (SMTP y API -> Claves API)
//   CORREO_REMITENTE   correo verificado en Brevo como remitente
//   NOMBRE_REMITENTE   (opcional) nombre que ve quien recibe; por defecto Cafe Online
//
// Sin BREVO_API_KEY o CORREO_REMITENTE no se manda nada y quien lo pide recibe
// un error claro (la recuperacion de contrasena no puede funcionar sin correo).

const URL_BREVO = "https://api.brevo.com/v3/smtp/email";

export function correoConfigurado(env = process.env) {
  return Boolean(env.BREVO_API_KEY?.trim() && env.CORREO_REMITENTE?.trim());
}

/** Cuerpo de la peticion a Brevo (se prueba sin red). */
export function construirCorreo({ para, nombrePara, asunto, texto, html }, env = process.env) {
  return {
    sender: { name: env.NOMBRE_REMITENTE?.trim() || "Cafe Online", email: env.CORREO_REMITENTE.trim() },
    to: [{ email: para, ...(nombrePara ? { name: nombrePara } : {}) }],
    subject: asunto,
    textContent: texto,
    htmlContent: html
  };
}

/** Manda un correo. Lanza si Brevo no lo acepta (quien llama decide que hacer). */
export async function enviarCorreo(datos, { env = process.env, fetchFn = fetch } = {}) {
  if (!correoConfigurado(env)) {
    throw new Error("El envio de correos no esta configurado (faltan BREVO_API_KEY o CORREO_REMITENTE).");
  }
  const respuesta = await fetchFn(URL_BREVO, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": env.BREVO_API_KEY.trim()
    },
    body: JSON.stringify(construirCorreo(datos, env))
  });
  if (!respuesta.ok) {
    const cuerpo = await respuesta.json().catch(() => null);
    throw new Error(`Brevo respondio ${respuesta.status}: ${cuerpo?.message ?? "sin detalle"}`);
  }
  console.log(`[CORREO] Enviado "${datos.asunto}"`);
}

/** Al arrancar: deja en la consola si el correo quedo activo. */
export function avisarEstadoCorreo() {
  if (correoConfigurado()) {
    console.log(`Correo activo (Brevo, remitente ${process.env.CORREO_REMITENTE.trim()})`);
  } else {
    console.warn("AVISO: Correo desactivado: faltan BREVO_API_KEY o CORREO_REMITENTE. No funcionara 'Olvide mi contrasena'.");
  }
}
