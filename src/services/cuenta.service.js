// Casos de uso de la cuenta del usuario con sesion (o que olvido su contrasena):
// recuperar la contrasena con un codigo por correo, cambiarla y cambiar el nombre.
//
//   recuperacion:<correo>          Hash { hash, intentos } del codigo; vence en 15 min
//   recuperacion:envios:<correo>   Cuantos codigos se pidieron en la ultima hora (max 3)
//
// Al cambiar o restablecer la contrasena se cierran las demas sesiones del usuario.

import bcrypt from "bcryptjs";
import { GraphQLError } from "graphql";
import { UsuarioModel } from "../infrastructure/mongoose-models.js";
import { redisClient } from "../infrastructure/redis.js";
import { cerrarSesionesDe, noAutorizado } from "../infrastructure/auth.js";
import { emitirEventoSeguridad } from "../infrastructure/rabbitmq.js";
import { correoConfigurado, enviarCorreo } from "../infrastructure/correo.js";
import { datoInvalido } from "../resolvers/comun.js";
import {
  CODIGO_INTENTOS, CODIGO_MINUTOS, codigoCorrecto, correoDeRecuperacion,
  generarCodigo, hashCodigo, limpiarNombre, problemaConPassword
} from "../domain/cuenta.js";

const ENVIOS_POR_HORA = 3;
const claveCodigo = correo => `recuperacion:${correo}`;
const claveEnvios = correo => `recuperacion:envios:${correo}`;
const normalizarCorreo = correo => String(correo ?? "").trim().toLowerCase();
const ipDe = contexto => contexto?.ip || "127.0.0.1";

function validarPassword(password) {
  const problema = problemaConPassword(password);
  if (problema) throw datoInvalido(problema);
}

function demasiadosIntentos(mensaje) {
  return new GraphQLError(mensaje, { extensions: { code: "TOO_MANY_REQUESTS", http: { status: 429 } } });
}

async function guardarPassword(usuario, password, contexto, tipoEvento, motivo) {
  usuario.passwordHash = await bcrypt.hash(password, 10);
  await usuario.save();
  emitirEventoSeguridad({
    tipo_evento: tipoEvento,
    usuario_id: usuario._id.toString(),
    email: usuario.correo,
    ip_origen: ipDe(contexto),
    exito: true,
    motivo,
    metadata: {}
  });
}

export const cuentaService = {
  // Siempre responde true (exista o no el correo) para no revelar quien tiene cuenta
  async solicitarRecuperacion(correo, contexto) {
    if (!correoConfigurado()) {
      throw new GraphQLError("La recuperacion de contrasena no esta disponible por ahora. Pide ayuda al administrador.", {
        extensions: { code: "SERVICE_UNAVAILABLE" }
      });
    }
    const email = normalizarCorreo(correo);
    if (!email) throw datoInvalido("Escribe tu correo.");

    const envios = await redisClient.incr(claveEnvios(email));
    if (envios === 1) await redisClient.expire(claveEnvios(email), 3600);
    if (envios > ENVIOS_POR_HORA) {
      throw demasiadosIntentos("Ya pediste varios codigos. Espera una hora o revisa tu correo (tambien en spam).");
    }

    const usuario = await UsuarioModel.findOne({ correo: email }).select("nombre correo");
    if (!usuario) return true;

    const codigo = generarCodigo();
    await redisClient
      .multi()
      .hSet(claveCodigo(email), { hash: hashCodigo(codigo), intentos: "0" })
      .expire(claveCodigo(email), CODIGO_MINUTOS * 60)
      .exec();
    try {
      await enviarCorreo({ para: email, nombrePara: usuario.nombre, ...correoDeRecuperacion(usuario.nombre, codigo) });
    } catch (error) {
      console.error(`[CORREO] No se pudo enviar el codigo: ${error.message}`);
      throw new GraphQLError("No se pudo enviar el correo. Intenta de nuevo en unos minutos.", {
        extensions: { code: "SERVICE_UNAVAILABLE" }
      });
    }
    emitirEventoSeguridad({
      tipo_evento: "PASSWORD_RESET_REQUESTED",
      usuario_id: usuario._id.toString(),
      email,
      ip_origen: ipDe(contexto),
      exito: true,
      motivo: "Codigo enviado por correo",
      metadata: {}
    });
    return true;
  },

  async restablecerPassword(correo, codigo, nuevaPassword, contexto) {
    const email = normalizarCorreo(correo);
    validarPassword(nuevaPassword);
    const guardado = await redisClient.hGetAll(claveCodigo(email));
    const invalido = datoInvalido("El codigo no es correcto o ya vencio. Pide uno nuevo.");
    if (!guardado?.hash) throw invalido;

    if (!codigoCorrecto(codigo, guardado.hash)) {
      const intentos = await redisClient.hIncrBy(claveCodigo(email), "intentos", 1);
      if (intentos >= CODIGO_INTENTOS) {
        await redisClient.del(claveCodigo(email));
        throw demasiadosIntentos("Demasiados intentos con ese codigo. Pide uno nuevo.");
      }
      throw invalido;
    }

    const usuario = await UsuarioModel.findOne({ correo: email });
    await redisClient.del(claveCodigo(email));
    if (!usuario) throw invalido;
    await guardarPassword(usuario, nuevaPassword, contexto, "PASSWORD_RESET", "Cambio con codigo por correo");
    await cerrarSesionesDe(usuario._id);
    return true;
  },

  // Con sesion: pide la contrasena actual. La sesion actual sigue abierta; las demas se cierran.
  async cambiarPassword(usuarioId, jtiActual, actual, nueva, contexto) {
    validarPassword(nueva);
    const usuario = await UsuarioModel.findById(usuarioId).select("+passwordHash");
    if (!usuario) throw noAutorizado("El usuario de la sesion ya no existe.");
    if (!(await bcrypt.compare(String(actual ?? ""), usuario.passwordHash))) {
      throw datoInvalido("La contrasena actual no es correcta.");
    }
    await guardarPassword(usuario, nueva, contexto, "PASSWORD_CHANGED", "Cambio desde el perfil");
    await cerrarSesionesDe(usuario._id, jtiActual);
    return true;
  },

  async actualizarNombre(usuarioId, nombre) {
    let limpio;
    try {
      limpio = limpiarNombre(nombre);
    } catch (error) {
      throw datoInvalido(error.message);
    }
    const usuario = await UsuarioModel.findById(usuarioId);
    if (!usuario) throw noAutorizado("El usuario de la sesion ya no existe.");
    usuario.nombre = limpio;
    await usuario.save();
    return usuario;
  }
};
