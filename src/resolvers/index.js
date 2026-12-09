import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { randomInt } from "node:crypto";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { conMotivo, limpiarMotivoEstado, recordatoriosDePedido } from "../domain/avisos.js";
import { aceptacionDeTerminos } from "../domain/legal.js";
import {
  MonedaModel,
  EstadoPedidoModel,
  EscuelaModel,
  CafeteriaModel,
  UsuarioModel,
  ProductoModel,
  PedidoModel,
  NegocioModel
} from "../infrastructure/mongoose-models.js";
import {
  Moneda,
  EstadoPedido,
  Inventario,
  Producto,
  ItemPedido,
  Pedido,
  calcularTiempoEstimado,
  validarHoraRecogida
} from "../domain/entities.js";
import {
  agregarACola,
  quitarDeCola,
  estadoCola,
  posicionEnCola,
  CAPACIDAD_PARALELA
} from "../infrastructure/cola.js";
import { esCategoriaExtras, idsUnicos, planificarRecogida, adelantarAgenda } from "../domain/cocina.js";
import { notificar, avisarPedidoNuevo, avisarCocina, leerNotificaciones } from "../infrastructure/notificaciones.js";
import { registrarDispositivo, quitarDispositivo } from "../infrastructure/push.js";
import {
  registrarEvento,
  eventosDePedido,
  eventosDeCafeteria,
  ventasPorHora,
  diaYHora,
  scyllaDisponible
} from "../infrastructure/scylla.js";
import { horasPicoDesdePedidos } from "../domain/reportes.js";
import { obtenerConCache, invalidarCache, clavesCache } from "../infrastructure/cache.js";
import {
  iniciarSesion,
  cerrarSesion,
  requerirSesion,
  noAutorizado,
  prohibido
} from "../infrastructure/auth.js";
import { autorizar, puede } from "../infrastructure/autorizacion.js";
import { prepararFirmaSubida } from "../infrastructure/cloudinary.js";
import { sincronizarUsuario, sincronizarSinFallar } from "../infrastructure/grafo.js";
import { resolversRbac } from "./rbac.js";
import { authService } from "../services/auth.service.js";
import { cuentaService } from "../services/cuenta.service.js";
import { ROLES } from "../domain/roles.js";
import {
  datoInvalido,
  enTransaccion,
  manejarDuplicado,
  normalizarClave,
  validarId,
  mapEscuela,
  mapCafeteria,
  mapUsuario,
  crearCuenta
} from "./comun.js";
import { resolversMultiempresa } from "./multiempresa.js";
import { resolversReportes } from "./reportes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// El reporte de mas vendidos solo cuenta pedidos con este estado del catalogo.
// (No se usa "cualquier estado final" porque un futuro CANCELADO tambien seria final.)
const ESTADO_VENTA_COMPLETADA = "ENTREGADO";

// -------------------------------------------------
// Mappers: documento de Mongo -> forma que expone GraphQL
// -------------------------------------------------
function mapMoneda(doc) {
  return {
    id: doc._id,
    codigo: doc.codigo,
    nombre: doc.nombre,
    simbolo: doc.simbolo,
    decimales: doc.decimales,
    activa: doc.activa
  };
}

function mapEstadoPedido(doc) {
  return {
    id: doc._id,
    clave: doc.clave,
    nombre: doc.nombre,
    orden: doc.orden,
    esInicial: doc.esInicial,
    esFinal: doc.esFinal,
    transiciones: doc.transiciones
  };
}

function mapDinero(dinero) {
  return { monto: dinero.monto, moneda: dinero.moneda };
}

function mapInventario(inventario) {
  const dominio = new Inventario(
    inventario.stock,
    inventario.puntoReorden,
    inventario.cantidadReposicion
  );
  return {
    stock: dominio.stock,
    puntoReorden: dominio.puntoReorden,
    cantidadReposicion: dominio.cantidadReposicion,
    requiereReposicion: dominio.requiereReposicion()
  };
}

function mapProducto(doc) {
  return {
    id: doc._id,
    nombre: doc.nombre,
    precio: mapDinero(doc.precio),
    disponible: doc.disponible,
    inventario: mapInventario(doc.inventario),
    descripcion: doc.descripcion ?? "",
    categoria: doc.categoria || "Menu",
    imagenUrl: doc.imagenUrl || null,
    destacado: doc.destacado ?? false,
    etiqueta: doc.etiqueta ?? "",
    aplicaA: doc.aplicaA ?? [],
    extras: (doc.extras ?? []).map(String),
    tiempoPreparacionMin: doc.tiempoPreparacionMin ?? 5,
    sinPreparacion: doc.sinPreparacion ?? false,
    agotado: !doc.disponible || doc.inventario.stock <= 0,
    cafeteriaId: doc.cafeteriaId
  };
}

// Solo el dueno de la cafeteria (o la plataforma) decide cuanto tarda cada platillo:
// el vendedor puede editar el menu, pero no los tiempos de cocina.
const TIEMPO_POR_DEFECTO = 5;
async function validarCambioDeTiempo(contexto, cafeteriaId, tiempoNuevo, tiempoActual) {
  if (tiempoNuevo === undefined || tiempoNuevo === null || tiempoNuevo === tiempoActual) return;
  const { usuarioId } = requerirSesion(contexto);
  if (!(await puede(usuarioId, "NEGOCIO_ADMINISTRAR", { cafeteriaId }))) {
    throw prohibido("Solo el dueno de la cafeteria puede cambiar los tiempos de preparacion.");
  }
}

// Extras que se le pueden agregar a un producto: tienen que ser productos de la
// categoria "Extras" de la MISMA cafeteria (y no el producto mismo).
async function extrasValidados(cafeteriaId, ids, productoId = null) {
  const limpios = idsUnicos(ids).filter(id => id !== String(productoId ?? ""));
  if (!limpios.length) return [];
  limpios.forEach(id => validarId(id, "extra"));
  const docs = await ProductoModel.find({ _id: { $in: limpios }, cafeteriaId }).select("categoria");
  const validos = new Set(docs.filter(d => esCategoriaExtras(d.categoria)).map(d => String(d._id)));
  if (limpios.some(id => !validos.has(id))) {
    throw datoInvalido("Solo puedes agregar extras de esta misma cafeteria (categoria Extras).");
  }
  return limpios;
}

// Categorias donde se ofrece un extra: sin espacios sobrantes, vacias ni repetidas.
function categoriasLimpias(lista) {
  const vistas = new Set();
  return (lista ?? [])
    .map(c => String(c).trim())
    .filter(c => c && !vistas.has(c.toLowerCase()) && vistas.add(c.toLowerCase()));
}

// Valida y normaliza un precio contra el catalogo de monedas.
async function precioValidado(precio) {
  const moneda = await obtenerMonedaDominio(precio.moneda);
  moneda.validarMonto(precio.monto);
  return { monto: precio.monto, moneda: moneda.codigo };
}

// Convierte los errores de validacion de Mongoose en un mensaje claro para la app.
function validacionMongoose(error) {
  if (error?.name === "ValidationError") {
    return datoInvalido(Object.values(error.errors)[0].message);
  }
  return error;
}

function mapPedido(doc) {
  return {
    id: doc._id,
    usuarioId: doc.usuarioId,
    cafeteriaId: doc.cafeteriaId,
    items: doc.items.map(item => ({
      productoId: item.productoId,
      nombreProducto: item.nombreProducto,
      precioUnitario: mapDinero(item.precioUnitario),
      cantidad: item.cantidad
    })),
    total: mapDinero(doc.total),
    estado: doc.estado,
    notas: doc.notas ?? "",
    tiempoEstimadoMin: doc.tiempoEstimadoMin ?? null,
    horaRecogida: doc.horaRecogida ? doc.horaRecogida.toISOString() : null,
    programado: Boolean(doc.horaSolicitada),
    // Pedido.codigoRecogida decide si se muestra (solo al dueno del pedido)
    codigoRecogida: doc.codigoRecogida ?? null,
    historial: (doc.historial ?? []).map(cambio => ({
      estado: cambio.estado,
      fecha: cambio.fecha.toISOString(),
      usuarioId: cambio.usuarioId ?? null,
      motivo: cambio.motivo ?? null
    })),
    creadoEn: doc.createdAt ? doc.createdAt.toISOString() : null
  };
}

// -------------------------------------------------
// Pickup
// -------------------------------------------------
const ZONA_HORARIA = process.env.ZONA_HORARIA || "America/Chihuahua";
// Estados en los que la cocina ya no trabaja en el pedido (sale de la cola)
const ESTADOS_FUERA_DE_COLA = ["LISTO", "ENTREGADO", "CANCELADO", "NO_RECOGIDO"];

const horaLegible = fecha =>
  fecha.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", timeZone: ZONA_HORARIA });

// Estados que siguen ocupando la cocina (su hueco en la agenda esta apartado)
const ESTADOS_EN_COCINA = ["PENDIENTE", "ACEPTADO", "EN_PREPARACION"];

// Huecos que la cocina ya tiene apartados: { inicio, fin } en ms por pedido activo.
// Los pedidos de antes de la agenda no traen preparacionMin: se toman 5 min.
async function agendaCocina(cafeteriaId, excluirPedidoId = null) {
  const filtro = { cafeteriaId, estado: { $in: ESTADOS_EN_COCINA }, horaRecogida: { $ne: null } };
  if (excluirPedidoId) filtro._id = { $ne: excluirPedidoId };
  const docs = await PedidoModel.find(filtro).select("horaRecogida preparacionMin");
  return docs
    .map(doc => ({ fin: doc.horaRecogida.getTime(), minutos: doc.preparacionMin ?? 5 }))
    .filter(hueco => hueco.minutos > 0)
    .map(hueco => ({ inicio: hueco.fin - hueco.minutos * 60 * 1000, fin: hueco.fin }));
}

// La cocina se libero (un pedido quedo listo antes o se cancelo): los pedidos
// "lo antes posible" se recorren a la hora mas pronta que ahora cabe, en orden de
// llegada. Los programados no se mueven: el alumno eligio esa hora. Al alumno
// con pedido ya aceptado se le avisa que estara antes.
async function adelantarPedidos(cafeteriaId) {
  const docs = await PedidoModel.find({
    cafeteriaId,
    estado: { $in: ESTADOS_EN_COCINA },
    horaRecogida: { $ne: null }
  }).sort({ createdAt: 1 });
  const ahora = new Date();
  const cambios = adelantarAgenda({
    ahora,
    capacidad: CAPACIDAD_PARALELA,
    pedidos: docs.map(doc => ({
      id: String(doc._id),
      fin: doc.horaRecogida.getTime(),
      preparacionMin: doc.preparacionMin ?? 5,
      movible: !doc.horaSolicitada && doc.estado !== "EN_PREPARACION"
    }))
  });
  for (const { id, fin } of cambios) {
    const doc = docs.find(d => String(d._id) === id);
    const preparacionMin = doc.preparacionMin ?? 5;
    doc.horaRecogida = new Date(fin);
    doc.tiempoEstimadoMin = Math.max(0, Math.round((fin - ahora) / 60000));
    await doc.save();
    await agregarACola(cafeteriaId, doc._id, preparacionMin, fin - preparacionMin * 60 * 1000);
    if (doc.estado === "ACEPTADO") {
      await notificar(doc.usuarioId, {
        pedidoId: doc._id,
        estado: doc.estado,
        titulo: "Tu pedido estará antes",
        mensaje: `¡Buenas noticias! La cocina se libero: recoge tu pedido a las ${horaLegible(doc.horaRecogida)}.`
      });
    }
  }
}

// Revisa los pedidos activos y manda a la cocina los recordatorios que toquen:
// pedidos que nadie ha aceptado y pedidos programados que ya casi hay que empezar.
// index.js la llama cada minuto. Cada recordatorio se manda una sola vez.
export async function revisarRecordatorios(ahora = new Date()) {
  const docs = await PedidoModel.find({
    estado: { $in: ["PENDIENTE", "ACEPTADO"] },
    createdAt: { $gte: new Date(ahora.getTime() - 24 * 60 * 60 * 1000) }
  }).select("cafeteriaId estado createdAt horaRecogida horaSolicitada preparacionMin recordatorios");
  const personal = new Map();
  let enviados = 0;
  for (const doc of docs) {
    for (const aviso of recordatoriosDePedido(doc, ahora, horaLegible)) {
      // Se marca antes de mandarlo, solo si nadie mas lo marco: nunca sale dos veces
      const marcado = await PedidoModel.updateOne(
        { _id: doc._id, recordatorios: { $ne: aviso.clave } },
        { $push: { recordatorios: aviso.clave } }
      );
      if (!marcado.modifiedCount) continue;
      const clave = String(doc.cafeteriaId);
      if (!personal.has(clave)) {
        const cafeteria = await CafeteriaModel.findById(doc.cafeteriaId).select("negocioId");
        personal.set(clave, cafeteria ? await personalDeCafeteria(cafeteria) : []);
      }
      avisarCocina(personal.get(clave), aviso);
      enviados++;
    }
  }
  return enviados;
}

function mensajeDeEstado(pedido) {
  switch (pedido.estado) {
    case "ACEPTADO":
      return pedido.horaRecogida
        ? `La cafeteria acepto tu pedido. Recogelo a las ${horaLegible(pedido.horaRecogida)}.`
        : "La cafeteria acepto tu pedido.";
    case "EN_PREPARACION":
      return "Tu pedido se esta preparando.";
    case "LISTO":
      return pedido.codigoRecogida
        ? `¡Tu pedido esta listo! Muestra el codigo ${pedido.codigoRecogida} al recogerlo.`
        : "¡Tu pedido esta listo para recoger!";
    case "ENTREGADO":
      return "Pedido entregado. ¡Buen provecho!";
    case "CANCELADO":
      return "Tu pedido fue cancelado y no se te cobrara.";
    case "NO_RECOGIDO":
      return "La cafeteria cerro tu pedido porque no pasaste a recogerlo.";
    default:
      return `Tu pedido cambio a ${pedido.estado}.`;
  }
}

// Quienes atienden la cafeteria: sus vendedores y el dueño del negocio
async function personalDeCafeteria(cafeteria) {
  const [vendedores, negocio] = await Promise.all([
    UsuarioModel.find({ rol: ROLES.VENDEDOR, cafeteriaId: cafeteria._id }).select("_id"),
    cafeteria.negocioId ? NegocioModel.findById(cafeteria.negocioId).select("duenoId") : null
  ]);
  const ids = vendedores.map(v => String(v._id));
  if (negocio?.duenoId) ids.push(String(negocio.duenoId));
  return ids;
}

// Regresa al inventario lo que el pedido habia descontado
async function devolverStock(pedido, session) {
  for (const item of pedido.items) {
    await ProductoModel.updateOne(
      { _id: item.productoId },
      { $inc: { "inventario.stock": item.cantidad } },
      { session }
    );
  }
}

// Valida y aplica un cambio de estado; si es CANCELADO devuelve el stock en
// la misma transaccion. Despues saca el pedido de la cola y avisa al comprador.
// motivo (opcional): por que se cancela o no se recogio; se guarda y va en el aviso.
// NO_RECOGIDO no regresa stock: la comida ya se preparo.
async function cambiarEstado(pedido, claveNueva, usuarioId, motivo = null) {
  const estadoActual = await obtenerEstadoDominio(pedido.estado);
  const estadoNuevo = await obtenerEstadoDominio(claveNueva);
  estadoActual.validarTransicion(estadoNuevo.clave);

  pedido.estado = estadoNuevo.clave;
  pedido.historial.push({ estado: estadoNuevo.clave, fecha: new Date(), usuarioId, ...(motivo ? { motivo } : {}) });

  // Al aceptarlo se confirma su hueco en la agenda: si la cafeteria tardo en
  // aceptarlo y su hueco ya paso, toma el siguiente libre sin quitarle el
  // suyo a nadie. Un pedido programado conserva la hora que pidio el comprador.
  let inicioEnCocina = null;
  if (estadoNuevo.clave === "ACEPTADO" && pedido.preparacionMin !== 0) {
    const ahora = new Date();
    const preparacionMin = pedido.preparacionMin ?? 5;
    const plan = planificarRecogida({
      ahora,
      preparacionMin,
      ocupados: await agendaCocina(pedido.cafeteriaId, pedido._id),
      capacidad: CAPACIDAD_PARALELA,
      horaSolicitada: pedido.horaSolicitada
    });
    pedido.horaRecogida = plan.horaRecogida;
    pedido.tiempoEstimadoMin = Math.max(0, Math.round((plan.horaRecogida - ahora) / 60000));
    inicioEnCocina = plan.horaRecogida.getTime() - preparacionMin * 60 * 1000;
  }

  let guardado;
  if (estadoNuevo.clave === "CANCELADO") {
    guardado = await enTransaccion(async session => {
      await devolverStock(pedido, session);
      return pedido.save({ session });
    });
    await invalidarProductos(pedido.cafeteriaId, pedido.items.map(i => String(i.productoId)));
  } else {
    guardado = await pedido.save();
  }

  const liberoCocina = ESTADOS_FUERA_DE_COLA.includes(guardado.estado);
  if (liberoCocina) {
    await quitarDeCola(guardado.cafeteriaId, guardado._id);
  } else if (inicioEnCocina !== null) {
    await agregarACola(guardado.cafeteriaId, guardado._id, guardado.preparacionMin ?? 5, inicioEnCocina);
  }
  // Bitacora en ScyllaDB; al entregar se suma la venta a la hora actual
  await registrarEvento({
    pedido: guardado,
    estado: guardado.estado,
    usuarioId,
    metricas: guardado.estado === "ENTREGADO"
      ? { entregados: 1, ingresosCentavos: Math.round(guardado.total.monto * 100) }
      : null
  });
  await notificar(guardado.usuarioId, {
    pedidoId: guardado._id,
    estado: guardado.estado,
    mensaje: conMotivo(mensajeDeEstado(guardado), motivo)
  });
  // Su hueco quedo libre: los que esperan "lo antes posible" se pueden adelantar.
  // Si falla, el cambio de estado ya quedo hecho.
  if (liberoCocina) {
    adelantarPedidos(guardado.cafeteriaId).catch(error =>
      console.warn(`[COCINA] No se pudieron adelantar pedidos: ${error.message}`));
  }
  // El reporte de mas vendidos cuenta pedidos ENTREGADO: puede cambiar
  await invalidarCache(clavesCache.productosMasVendidos(guardado.cafeteriaId));
  return guardado;
}

// Los tokens de FCM son largos (~150+ caracteres) y sin espacios
function validarTokenFcm(token) {
  const limpio = String(token ?? "").trim();
  if (limpio.length < 20 || limpio.length > 4096 || /\s/.test(limpio)) {
    throw datoInvalido("El token del dispositivo no es valido.");
  }
  return limpio;
}

// "AAAA-MM-DD"; si no se manda, hoy en la zona horaria de la escuela
function validarDia(dia) {
  if (!dia) return diaYHora().dia;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || Number.isNaN(new Date(dia).getTime())) {
    throw datoInvalido("El dia debe tener formato AAAA-MM-DD.");
  }
  return dia;
}

// Productos (con su tiempo de preparacion) de una lista de items de ESTA cafeteria
async function tiemposDeItems(cafeteriaId, items) {
  const ids = items.map(item => item.productoId);
  ids.forEach(id => validarId(id, "producto"));
  const productos = await ProductoModel.find({ _id: { $in: ids }, cafeteriaId })
    .select("tiempoPreparacionMin sinPreparacion");
  const porId = new Map(productos.map(p => [String(p._id), p]));
  return items.map(item => {
    const producto = porId.get(String(item.productoId));
    if (!producto) {
      throw datoInvalido(`El producto ${item.productoId} no es de esta cafeteria.`);
    }
    return {
      tiempoPreparacionMin: producto.tiempoPreparacionMin ?? 5,
      sinPreparacion: producto.sinPreparacion ?? false,
      cantidad: item.cantidad
    };
  });
}

// -------------------------------------------------
// Helpers
// -------------------------------------------------
// Lee una moneda del catalogo y la convierte en objeto de dominio.
async function obtenerMonedaDominio(codigo) {
  const doc = await MonedaModel.findOne({ codigo: normalizarClave(codigo) });
  if (!doc) {
    throw new Error(`La moneda "${codigo}" no existe en el catalogo de monedas.`);
  }
  if (!doc.activa) {
    throw new Error(`La moneda "${doc.codigo}" esta inactiva.`);
  }
  return new Moneda(doc.codigo, doc.simbolo, doc.decimales);
}

// Lee un estado del catalogo y lo convierte en objeto de dominio.
async function obtenerEstadoDominio(clave) {
  const doc = await EstadoPedidoModel.findOne({ clave: normalizarClave(clave) });
  if (!doc) {
    throw new Error(`El estado "${clave}" no existe en el catalogo de estados de pedido.`);
  }
  return new EstadoPedido(doc.clave, doc.nombre, doc.transiciones, doc.esFinal);
}

// Borra del cache todo lo que depende del inventario de una cafeteria.
async function invalidarProductos(cafeteriaId, productoIds = []) {
  await invalidarCache(
    clavesCache.productosPorCafeteria(cafeteriaId),
    clavesCache.productosPorReponer(cafeteriaId),
    ...productoIds.map(id => clavesCache.producto(id))
  );
}

// Un pedido lo puede ver quien lo hizo o quien gestiona su cafeteria.
async function validarAccesoPedido(contexto, pedido) {
  const { usuarioId } = requerirSesion(contexto);
  if (String(pedido.usuarioId) === String(usuarioId)) return;
  if (await puede(usuarioId, "PEDIDO_LEER_CAFETERIA", { cafeteriaId: pedido.cafeteriaId })) return;
  throw prohibido("No puedes ver este pedido.");
}

// Pipeline de agregacion: productos mas vendidos DENTRO de una cafeteria
// especifica. El $match filtra desde el inicio para no mezclar datos
// de distintas escuelas/cafeterias entre si (multi-tenant).
async function calcularProductosMasVendidos(cafeteriaId) {
  const resultado = await PedidoModel.aggregate([
    // Etapa 1: solo pedidos completados de ESTA cafeteria
    {
      $match: {
        cafeteriaId: new mongoose.Types.ObjectId(cafeteriaId),
        estado: ESTADO_VENTA_COMPLETADA
      }
    },
    // Etapa 2: aplanar el arreglo de items incrustado
    { $unwind: "$items" },
    // Etapa 3: agrupar por producto y moneda (nunca se suman monedas distintas)
    {
      $group: {
        _id: {
          nombreProducto: "$items.nombreProducto",
          moneda: "$items.precioUnitario.moneda"
        },
        unidadesVendidas: { $sum: "$items.cantidad" },
        ingresosTotales: {
          $sum: { $multiply: ["$items.cantidad", "$items.precioUnitario.monto"] }
        }
      }
    },
    // Etapa 4: ordenar del mas vendido al menos vendido
    { $sort: { unidadesVendidas: -1 } }
  ]);

  // Se redondean los ingresos segun los decimales de cada moneda.
  const catalogo = await MonedaModel.find({});
  const monedas = new Map(
    catalogo.map(m => [m.codigo, new Moneda(m.codigo, m.simbolo, m.decimales)])
  );

  return resultado.map(item => {
    const moneda = monedas.get(item._id.moneda);
    return {
      nombreProducto: item._id.nombreProducto,
      unidadesVendidas: item.unidadesVendidas,
      ingresosTotales: {
        monto: moneda ? moneda.redondear(item.ingresosTotales) : item.ingresosTotales,
        moneda: item._id.moneda
      }
    };
  });
}

export const resolvers = {
  Escuela: resolversMultiempresa.Escuela,
  Negocio: resolversMultiempresa.Negocio,
  Usuario: resolversMultiempresa.Usuario,

  Pedido: {
    // El codigo solo lo ve quien hizo el pedido; el vendedor se lo pide al recoger
    codigoRecogida: (pedido, _, contexto) =>
      contexto.auth && String(contexto.auth.usuarioId) === String(pedido.usuarioId)
        ? pedido.codigoRecogida
        : null,
    posicionEnCola: pedido => posicionEnCola(pedido.cafeteriaId, pedido.id),
    // Nombre del comprador para que la cafeteria lo llame al entregar. Quien puede
    // leer el pedido (el comprador o su cafeteria) ya paso la autorizacion de la
    // consulta. Se guarda por peticion: la cola trae varios pedidos del mismo alumno.
    cliente: async (pedido, _, contexto) => {
      const id = String(pedido.usuarioId);
      contexto.clientesPedido ??= new Map();
      if (!contexto.clientesPedido.has(id)) {
        contexto.clientesPedido.set(
          id,
          UsuarioModel.findById(id).select("nombre").lean().then(doc => (doc ? { id, nombre: doc.nombre } : null))
        );
      }
      return contexto.clientesPedido.get(id);
    }
  },

  // Cada producto puede mostrar su cafeteria (util en dondeHay)
  Producto: {
    cafeteria: async producto => {
      const doc = await CafeteriaModel.findById(producto.cafeteriaId);
      return doc ? mapCafeteria(doc) : null;
    }
  },

  // Un Cafeteria expone su escuela completa, no solo el id.
  Cafeteria: {
    ...resolversMultiempresa.Cafeteria,
    escuela: async cafeteria => {
      const doc = await EscuelaModel.findById(cafeteria.escuelaId);
      if (!doc) {
        throw new Error("La cafeteria apunta a una escuela que no existe.");
      }
      return mapEscuela(doc);
    }
  },

  ResumenCafeteria: resolversReportes.ResumenCafeteria,

  Query: {
    ...resolversMultiempresa.Query,
    ...resolversReportes.Query,
    ...resolversRbac.Query,

    // ---- Sesion ----
    terminos: () =>
      readFileSync(path.join(__dirname, "../contenido/terminos.md"), "utf8"),
    me: async (_, __, contexto) => {
      const { usuarioId } = requerirSesion(contexto);
      const doc = await UsuarioModel.findById(usuarioId);
      if (!doc) {
        throw noAutorizado("El usuario de la sesion ya no existe.");
      }
      return mapUsuario(doc);
    },

    // ---- Catalogos (cache-aside) ----
    monedas: () =>
      obtenerConCache(clavesCache.monedas(), async () => {
        const docs = await MonedaModel.find({}).sort({ codigo: 1 });
        return docs.map(mapMoneda);
      }),

    estadosPedido: () =>
      obtenerConCache(clavesCache.estadosPedido(), async () => {
        const docs = await EstadoPedidoModel.find({}).sort({ orden: 1 });
        return docs.map(mapEstadoPedido);
      }),

    // ADMIN_PLATAFORMA: todas las escuelas, tambien las suspendidas, para reactivarlas
    escuelasPlataforma: async (_, __, contexto) => {
      await autorizar(contexto, "PLATAFORMA_ADMINISTRAR");
      const docs = await EscuelaModel.find({}).sort({ activa: -1, nombre: 1 });
      return docs.map(mapEscuela);
    },

    // Catalogo publico: solo escuelas activas (ver tambien catalogoEscuelas)
    escuelas: async (_, { conCafeterias }) => {
      const filtro = { activa: true };
      if (conCafeterias) {
        filtro._id = { $in: await CafeteriaModel.distinct("escuelaId", { activa: true }) };
      }
      const docs = await EscuelaModel.find(filtro).sort({ nombre: 1 });
      return docs.map(mapEscuela);
    },

    escuela: async (_, { id }) => {
      const doc = await EscuelaModel.findById(id);
      return doc ? mapEscuela(doc) : null;
    },

    escuelaPorClave: async (_, { clave }) => {
      const doc = await EscuelaModel.findOne({ clave: normalizarClave(clave) });
      return doc ? mapEscuela(doc) : null;
    },

    cafeterias: async () => {
      const docs = await CafeteriaModel.find({ activa: true }).sort({ nombre: 1 });
      return docs.map(mapCafeteria);
    },

    cafeteria: async (_, { id }) => {
      const doc = await CafeteriaModel.findById(id);
      return doc ? mapCafeteria(doc) : null;
    },

    cafeteriasPorEscuela: async (_, { escuelaId }) => {
      validarId(escuelaId, "escuela");
      const docs = await CafeteriaModel.find({ escuelaId, activa: true }).sort({ nombre: 1 });
      return docs.map(mapCafeteria);
    },

    // ---- Productos e inventario (cache-aside) ----
    // Menu agrupado por categoria, como lo muestra la app. Usa el mismo cache
    // que productosPorCafeteria.
    menuPorCategoria: async (_, { cafeteriaId }) => {
      validarId(cafeteriaId, "cafeteria");
      const productos = await obtenerConCache(clavesCache.productosPorCafeteria(cafeteriaId), async () => {
        const docs = await ProductoModel.find({ cafeteriaId });
        return docs.map(mapProducto);
      });
      const categorias = new Map();
      for (const producto of productos) {
        if (!categorias.has(producto.categoria)) categorias.set(producto.categoria, []);
        categorias.get(producto.categoria).push(producto);
      }
      return [...categorias.entries()]
        .map(([categoria, lista]) => ({
          categoria,
          productos: lista.sort((a, b) => Number(b.destacado) - Number(a.destacado) || a.nombre.localeCompare(b.nombre))
        }))
        .sort((a, b) => a.categoria.localeCompare(b.categoria));
    },

    // Si un platillo se acabo, en que otras cafeterias del MISMO negocio y la
    // MISMA escuela todavia hay (ej. "no hay molletes aqui, pero si en la Cafeteria A")
    dondeHay: async (_, { productoId }) => {
      validarId(productoId, "producto");
      const producto = await ProductoModel.findById(productoId);
      if (!producto) return [];
      const cafeteria = await CafeteriaModel.findById(producto.cafeteriaId);
      if (!cafeteria) return [];

      const hermanas = await CafeteriaModel.find({
        _id: { $ne: cafeteria._id },
        negocioId: cafeteria.negocioId,
        escuelaId: cafeteria.escuelaId,
        activa: true
      }).select("_id");
      const nombre = new RegExp(`^${producto.nombre.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
      const docs = await ProductoModel.find({
        cafeteriaId: { $in: hermanas.map(c => c._id) },
        nombre,
        disponible: true,
        "inventario.stock": { $gt: 0 }
      });
      return docs.map(mapProducto);
    },

    productosPorCafeteria: (_, { cafeteriaId }) =>
      obtenerConCache(clavesCache.productosPorCafeteria(cafeteriaId), async () => {
        const docs = await ProductoModel.find({ cafeteriaId });
        return docs.map(mapProducto);
      }),

    producto: (_, { id }) =>
      obtenerConCache(clavesCache.producto(id), async () => {
        const doc = await ProductoModel.findById(id);
        return doc ? mapProducto(doc) : null;
      }),

    // Productos que ya llegaron a su punto de reorden (stock <= puntoReorden).
    productosPorReponer: async (_, { cafeteriaId }, contexto) => {
      await autorizar(contexto, "INVENTARIO_REPONER", { cafeteriaId });
      return obtenerConCache(clavesCache.productosPorReponer(cafeteriaId), async () => {
        const docs = await ProductoModel.find({
          cafeteriaId,
          $expr: { $lte: ["$inventario.stock", "$inventario.puntoReorden"] }
        });
        return docs.map(mapProducto);
      });
    },

    // ---- Pedidos ----
    pedido: async (_, { id }, contexto) => {
      validarId(id, "pedido");
      const doc = await PedidoModel.findById(id);
      if (!doc) return null;
      await validarAccesoPedido(contexto, doc);
      return mapPedido(doc);
    },

    // Los pedidos del usuario que inicio sesion
    misPedidos: async (_, __, contexto) => {
      const { usuarioId } = await autorizar(contexto, "PEDIDO_LEER_PROPIOS");
      const docs = await PedidoModel.find({ usuarioId }).sort({ createdAt: -1 });
      return docs.map(mapPedido);
    },

    // Se mantiene por compatibilidad con la app: solo devuelve los pedidos propios
    pedidosPorUsuario: async (_, { usuarioId }, contexto) => {
      const auth = await autorizar(contexto, "PEDIDO_LEER_PROPIOS");
      if (String(auth.usuarioId) !== String(usuarioId)) {
        throw prohibido("Solo puedes ver tus propios pedidos.");
      }
      const docs = await PedidoModel.find({ usuarioId }).sort({ createdAt: -1 });
      return docs.map(mapPedido);
    },

    // Pantalla del vendedor: pedidos activos ordenados por hora de recogida
    colaCafeteria: async (_, { cafeteriaId }, contexto) => {
      validarId(cafeteriaId, "cafeteria");
      await autorizar(contexto, "PEDIDO_LEER_CAFETERIA", { cafeteriaId });
      const docs = await PedidoModel.find({
        cafeteriaId,
        estado: { $in: ["PENDIENTE", "ACEPTADO", "EN_PREPARACION", "LISTO"] }
      }).sort({ horaRecogida: 1, createdAt: 1 });
      return docs.map(mapPedido);
    },

    // Antes de pedir: "si pides ahora, recoges a las 10:25"
    // Con horaRecogida dice si a esa hora hay lugar en la cocina y, si no, la
    // siguiente hora libre (los pedidos que se hicieron antes tienen prioridad)
    estimarRecogida: async (_, { cafeteriaId, items, horaRecogida }) => {
      validarId(cafeteriaId, "cafeteria");
      if (!items.length) {
        throw datoInvalido("Agrega al menos un producto para estimar el tiempo.");
      }
      const solicitada = horaRecogida ? new Date(horaRecogida) : null;
      if (solicitada && Number.isNaN(solicitada.getTime())) {
        throw datoInvalido("La hora de recogida no es una fecha valida (usa formato ISO 8601).");
      }
      const tiempos = await tiemposDeItems(cafeteriaId, items);
      const { preparacionMin } = calcularTiempoEstimado(tiempos, 0, CAPACIDAD_PARALELA);
      const [cola, ocupados] = await Promise.all([estadoCola(cafeteriaId), agendaCocina(cafeteriaId)]);
      const ahora = new Date();
      const plan = planificarRecogida({
        ahora,
        preparacionMin,
        ocupados,
        capacidad: CAPACIDAD_PARALELA,
        // Antes de lo que tarda la cocina no se puede: se responde con la mas pronta
        horaSolicitada: solicitada
      });
      const disponible = plan.disponible && (!solicitada || solicitada >= plan.masTemprana);
      const hora = solicitada && !disponible ? (plan.horaSugerida ?? plan.masTemprana) : plan.horaRecogida;
      return {
        tiempoEstimadoMin: Math.max(0, Math.round((hora - ahora) / 60000)),
        horaRecogida: hora.toISOString(),
        pedidosEnCola: cola.pedidos,
        masTemprana: plan.masTemprana.toISOString(),
        disponible
      };
    },

    // ---- Reportes desde ScyllaDB ----
    // Bitacora completa de un pedido (quien y cuando cambio cada estado)
    eventosPedido: async (_, { pedidoId }, contexto) => {
      validarId(pedidoId, "pedido");
      const pedido = await PedidoModel.findById(pedidoId);
      if (!pedido) throw datoInvalido("El pedido no existe.");
      await validarAccesoPedido(contexto, pedido);
      return eventosDePedido(pedidoId);
    },

    // Todo lo que paso en una cafeteria en un dia (por defecto hoy)
    actividadCafeteria: async (_, { cafeteriaId, dia, limite }, contexto) => {
      validarId(cafeteriaId, "cafeteria");
      await autorizar(contexto, "PEDIDO_LEER_CAFETERIA", { cafeteriaId });
      return eventosDeCafeteria(cafeteriaId, validarDia(dia), Math.min(Math.max(limite ?? 100, 1), 500));
    },

    // Pedidos, piezas y ventas por hora de un dia: muestra las horas pico
    horasPico: async (_, { cafeteriaId, dia }, contexto) => {
      validarId(cafeteriaId, "cafeteria");
      await autorizar(contexto, "REPORTE_VENTAS_LEER", { cafeteriaId });
      const diaValido = validarDia(dia);
      if (scyllaDisponible()) return ventasPorHora(cafeteriaId, diaValido);
      // Sin ScyllaDB se calcula con los pedidos de MongoDB. Se buscan un dia antes
      // y uno despues (por la zona horaria) y la funcion deja solo los de ese dia.
      const inicio = new Date(`${diaValido}T00:00:00.000Z`);
      inicio.setUTCDate(inicio.getUTCDate() - 1);
      const fin = new Date(inicio);
      fin.setUTCDate(fin.getUTCDate() + 3);
      const pedidos = await PedidoModel.find(
        {
          cafeteriaId,
          $or: [
            { createdAt: { $gte: inicio, $lt: fin } },
            { historial: { $elemMatch: { estado: "ENTREGADO", fecha: { $gte: inicio, $lt: fin } } } }
          ]
        },
        { createdAt: 1, items: 1, total: 1, historial: 1 }
      ).lean();
      return horasPicoDesdePedidos(pedidos, diaValido, diaYHora);
    },

    misNotificaciones: async (_, { limite }, contexto) => {
      const { usuarioId } = requerirSesion(contexto);
      return leerNotificaciones(usuarioId, Math.min(Math.max(limite ?? 20, 1), 50));
    },

    pedidosPorCafeteria: async (_, { cafeteriaId }, contexto) => {
      await autorizar(contexto, "PEDIDO_LEER_CAFETERIA", { cafeteriaId });
      const docs = await PedidoModel.find({ cafeteriaId }).sort({ createdAt: -1 });
      return docs.map(mapPedido);
    },

    // Reporte analitico (pipeline de agregacion), tambien con cache-aside
    productosMasVendidos: async (_, { cafeteriaId }, contexto) => {
      await autorizar(contexto, "REPORTE_VENTAS_LEER", { cafeteriaId });
      return obtenerConCache(clavesCache.productosMasVendidos(cafeteriaId), () =>
        calcularProductosMasVendidos(cafeteriaId)
      );
    }
  },

  Mutation: {
    ...resolversMultiempresa.Mutation,

    // ---- Sesion ----
    // La logica y los eventos de seguridad viven en src/services/auth.service.js
    login: async (_, { correo, password }, contexto) => {
      const { token, expiraEn, doc } = await authService.login(correo, password, contexto);
      return { token, expiraEn, usuario: mapUsuario(doc) };
    },

    // Registro publico de compradores (rol CLIENTE). El comprador elige su
    // escuela del catalogo o escribe su nombre (si no existe, se crea y queda
    // en el catalogo); por compatibilidad con la app tambien se acepta una
    // cafeteria, y se toma la escuela de esa cafeteria.
    registro: async (_, {
      nombre, correo, password, escuelaId, cafeteriaId, nombreEscuela, codigoVerificacion, aceptaTerminos
    }, contexto) => {
      // Como en cualquier app: sin aceptar los terminos no hay cuenta
      let terminos;
      try {
        terminos = aceptacionDeTerminos(aceptaTerminos);
      } catch (error) {
        throw datoInvalido(error.message);
      }
      // El alumno solo elige escuelas que ya tienen cafeterias: si se creara una
      // escuela nueva, entraria a una app sin nada que pedir. Las escuelas nuevas
      // llegan cuando un dueno registra su cafeteria (registrarMiCafeteria).
      if (!escuelaId && !cafeteriaId && nombreEscuela?.trim()) {
        throw datoInvalido(
          "Elige tu escuela de la lista. Si no aparece, todavia no tiene cafeterias en Cafe Online."
        );
      }
      // Confirmar que el correo es suyo antes de crear la cuenta
      await cuentaService.verificarCodigoRegistro(correo, codigoVerificacion);
      let escuelaElegida = escuelaId;
      if (!escuelaElegida && cafeteriaId) {
        validarId(cafeteriaId, "cafeteria");
        const cafeteria = await CafeteriaModel.findById(cafeteriaId);
        if (!cafeteria || !cafeteria.activa) {
          throw datoInvalido("La cafeteria indicada no existe o esta inactiva.");
        }
        escuelaElegida = cafeteria.escuelaId;
      }
      if (!escuelaElegida) {
        throw datoInvalido("Debes elegir tu escuela.");
      }
      validarId(escuelaElegida, "escuela");
      const escuela = await EscuelaModel.findById(escuelaElegida);
      if (!escuela || !escuela.activa) {
        throw datoInvalido("La escuela indicada no existe o esta suspendida.");
      }
      if (!(await CafeteriaModel.exists({ escuelaId: escuela._id, activa: true }))) {
        throw datoInvalido("Tu escuela todavia no tiene cafeterias en Cafe Online.");
      }

      const doc = await crearCuenta(
        { nombre, correo, password },
        { rol: ROLES.CLIENTE, escuelaId: escuela._id, ...terminos }
      );
      await cuentaService.consumirCodigoRegistro(doc.correo);
      authService.auditarRegistro(doc, contexto);
      await sincronizarSinFallar(`el comprador ${doc.correo}`, () => sincronizarUsuario(doc));
      const { token, expiraEn } = await iniciarSesion(doc);
      return { token, expiraEn, usuario: mapUsuario(doc) };
    },

    logout: async (_, __, contexto) => {
      const { jti } = requerirSesion(contexto);
      return cerrarSesion(jti);
    },

    // ---- Cuenta: la logica vive en src/services/cuenta.service.js ----
    solicitarCodigoRegistro: (_, { correo, nombre }) =>
      cuentaService.solicitarCodigoRegistro(correo, nombre),

    solicitarRecuperacionPassword: (_, { correo }, contexto) =>
      cuentaService.solicitarRecuperacion(correo, contexto),

    restablecerPassword: (_, { correo, codigo, nuevaPassword }, contexto) =>
      cuentaService.restablecerPassword(correo, codigo, nuevaPassword, contexto),

    cambiarPassword: async (_, { actual, nueva }, contexto) => {
      const { usuarioId, jti } = requerirSesion(contexto);
      return cuentaService.cambiarPassword(usuarioId, jti, actual, nueva, contexto);
    },

    actualizarMiNombre: async (_, { nombre }, contexto) => {
      const { usuarioId } = requerirSesion(contexto);
      return mapUsuario(await cuentaService.actualizarNombre(usuarioId, nombre));
    },

    // ---- Notificaciones push ----
    // La app manda su token de FCM al iniciar sesion y cada vez que Firebase lo cambia
    registrarDispositivo: async (_, { token }, contexto) => {
      const { usuarioId } = requerirSesion(contexto);
      await registrarDispositivo(usuarioId, validarTokenFcm(token));
      return true;
    },

    // Antes de cerrar sesion, para que ese telefono deje de recibir avisos de la cuenta
    quitarDispositivo: async (_, { token }, contexto) => {
      const { usuarioId } = requerirSesion(contexto);
      await quitarDispositivo(usuarioId, validarTokenFcm(token));
      return true;
    },

    // ---- Catalogos ----
    registrarMoneda: async (_, { codigo, nombre, simbolo, decimales }, contexto) => {
      await autorizar(contexto, "PLATAFORMA_ADMINISTRAR");
      try {
        const doc = await new MonedaModel({ codigo, nombre, simbolo, decimales }).save();
        await invalidarCache(clavesCache.monedas());
        return mapMoneda(doc);
      } catch (error) {
        return manejarDuplicado(error, `Ya existe la moneda "${normalizarClave(codigo)}".`);
      }
    },

    // ---- Productos e inventario ----
    registrarProducto: async (_, {
      nombre, precio, disponible, inventario, cafeteriaId,
      descripcion, categoria, imagenUrl, destacado, etiqueta, aplicaA, extras, tiempoPreparacionMin,
      sinPreparacion
    }, contexto) => {
      validarId(cafeteriaId, "cafeteria");
      // Solo quien vende en esa cafeteria (o su jefe) puede agregar al menu
      await autorizar(contexto, "PRODUCTO_GESTIONAR", { cafeteriaId });
      const cafeteria = await CafeteriaModel.findById(cafeteriaId);
      if (!cafeteria) {
        throw new Error("La cafeteria indicada no existe.");
      }

      // El tiempo de cocina lo pone el dueno; si el vendedor da de alta, queda el de por defecto
      await validarCambioDeTiempo(contexto, cafeteriaId, tiempoPreparacionMin, TIEMPO_POR_DEFECTO);
      await validarCambioDeTiempo(contexto, cafeteriaId, sinPreparacion, false);

      // El precio debe estar en una moneda del catalogo y respetar sus decimales
      const precioFinal = await precioValidado(precio);

      // Validaciones de dominio antes de persistir
      const productoDominio = new Producto(
        null,
        nombre,
        precioFinal,
        disponible ?? true,
        new Inventario(inventario.stock, inventario.puntoReorden, inventario.cantidadReposicion),
        tiempoPreparacionMin ?? 5
      );
      productoDominio.validarNombre();
      productoDominio.validarPrecioPositivo();
      productoDominio.validarInventario();
      productoDominio.validarTiempoPreparacion();

      const doc = await new ProductoModel({
        nombre,
        precio: productoDominio.precio,
        disponible: productoDominio.disponible,
        inventario: {
          stock: inventario.stock,
          puntoReorden: inventario.puntoReorden,
          cantidadReposicion: inventario.cantidadReposicion
        },
        descripcion,
        categoria,
        imagenUrl,
        destacado,
        etiqueta,
        aplicaA: categoriasLimpias(aplicaA),
        extras: await extrasValidados(cafeteriaId, extras),
        tiempoPreparacionMin: productoDominio.tiempoPreparacionMin,
        sinPreparacion: sinPreparacion ?? false,
        cafeteriaId
      }).save().catch(error => { throw validacionMongoose(error); });

      await invalidarProductos(cafeteriaId);
      return mapProducto(doc);
    },

    // El vendedor edita un platillo de su menu. Solo cambia los campos enviados.
    actualizarProducto: async (_, { productoId, cambios }, contexto) => {
      validarId(productoId, "producto");
      const producto = await ProductoModel.findById(productoId);
      if (!producto) {
        throw datoInvalido("El producto no existe.");
      }
      await autorizar(contexto, "PRODUCTO_GESTIONAR", { cafeteriaId: producto.cafeteriaId });
      await validarCambioDeTiempo(
        contexto, producto.cafeteriaId, cambios.tiempoPreparacionMin, producto.tiempoPreparacionMin ?? TIEMPO_POR_DEFECTO
      );
      await validarCambioDeTiempo(
        contexto, producto.cafeteriaId, cambios.sinPreparacion, producto.sinPreparacion ?? false
      );

      const campos = ["nombre", "descripcion", "categoria", "imagenUrl", "destacado",
        "etiqueta", "disponible", "tiempoPreparacionMin", "sinPreparacion"];
      for (const campo of campos) {
        if (cambios[campo] !== undefined && cambios[campo] !== null) {
          producto[campo] = cambios[campo];
        }
      }
      if (cambios.aplicaA !== undefined && cambios.aplicaA !== null) {
        producto.aplicaA = categoriasLimpias(cambios.aplicaA);
      }
      if (cambios.extras !== undefined && cambios.extras !== null) {
        producto.extras = await extrasValidados(producto.cafeteriaId, cambios.extras, producto._id);
      }
      if (cambios.precio) {
        producto.precio = await precioValidado(cambios.precio);
      }

      // Las mismas reglas de dominio que al registrar
      const dominio = new Producto(
        producto._id,
        producto.nombre,
        producto.precio,
        producto.disponible,
        new Inventario(
          producto.inventario.stock,
          producto.inventario.puntoReorden,
          producto.inventario.cantidadReposicion
        ),
        producto.tiempoPreparacionMin
      );
      dominio.validarNombre();
      dominio.validarPrecioPositivo();
      dominio.validarTiempoPreparacion();

      const guardado = await producto.save().catch(error => { throw validacionMongoose(error); });
      await invalidarProductos(guardado.cafeteriaId, [productoId]);
      return mapProducto(guardado);
    },

    // Atajo para "se acabo" / "ya hay": pausa o reactiva un platillo sin borrarlo
    cambiarDisponibilidadProducto: async (_, { productoId, disponible }, contexto) => {
      validarId(productoId, "producto");
      const producto = await ProductoModel.findById(productoId);
      if (!producto) {
        throw datoInvalido("El producto no existe.");
      }
      await autorizar(contexto, "PRODUCTO_GESTIONAR", { cafeteriaId: producto.cafeteriaId });
      producto.disponible = disponible;
      const guardado = await producto.save();
      await invalidarProductos(guardado.cafeteriaId, [productoId]);
      return mapProducto(guardado);
    },

    // Restock: suma unidades al stock. Sin cantidad, usa la cantidad de
    // reposicion configurada en el producto.
    reponerInventario: async (_, { productoId, cantidad }, contexto) => {
      validarId(productoId, "producto");
      const producto = await ProductoModel.findById(productoId);
      if (!producto) {
        throw new Error("El producto no existe.");
      }
      await autorizar(contexto, "INVENTARIO_REPONER", { cafeteriaId: producto.cafeteriaId });

      const unidades = cantidad ?? producto.inventario.cantidadReposicion;
      if (unidades <= 0) {
        throw new Error("La cantidad a reponer debe ser mayor a 0.");
      }

      // $inc es atomico: dos reposiciones al mismo tiempo no se pisan.
      const actualizado = await ProductoModel.findByIdAndUpdate(
        productoId,
        { $inc: { "inventario.stock": unidades } },
        { new: true }
      );
      await invalidarProductos(actualizado.cafeteriaId, [productoId]);
      return mapProducto(actualizado);
    },

    // ---- Pedidos ----
    // El pedido siempre es del usuario de la sesion. Regla multi-tenant: solo
    // se puede pedir en cafeterias de la escuela a la que pertenece el usuario.
    crearPedido: async (_, { usuarioId: usuarioIdEnviado, cafeteriaId, items, horaRecogida, notas }, contexto) => {
      validarId(cafeteriaId, "cafeteria");
      const { usuarioId } = await autorizar(contexto, "PEDIDO_CREAR", { cafeteriaId });
      if (usuarioIdEnviado && String(usuarioIdEnviado) !== String(usuarioId)) {
        throw prohibido("No puedes hacer pedidos a nombre de otro usuario.");
      }
      const cafeteria = await CafeteriaModel.findById(cafeteriaId);
      if (!cafeteria?.activa) {
        throw datoInvalido("La cafeteria no existe o esta cerrada.");
      }

      // Todo pedido nuevo nace en el estado marcado como inicial en el catalogo
      const estadoInicial = await EstadoPedidoModel.findOne({ esInicial: true });
      if (!estadoInicial) {
        throw new Error("No hay un estado inicial en el catalogo de estados. Ejecuta `npm run seed`.");
      }

      // Si el mismo producto viene dos veces, se suman las cantidades
      const cantidades = new Map();
      for (const { productoId, cantidad } of items) {
        if (cantidad <= 0) {
          throw new Error("La cantidad de cada producto debe ser mayor a 0.");
        }
        const clave = String(productoId);
        cantidades.set(clave, (cantidades.get(clave) ?? 0) + cantidad);
      }

      // Huecos que la cocina ya tiene apartados por los pedidos que llegaron antes
      const ocupados = await agendaCocina(cafeteriaId);

      // Crear el pedido y descontar el stock es UNA sola operacion: si algo
      // falla (sin stock, monedas mezcladas...), la transaccion se revierte y
      // el inventario queda como estaba. Requiere replica set (Atlas lo es).
      const session = await mongoose.startSession();
      let pedidoGuardado;
      let estimacion;

      try {
        await session.withTransaction(async () => {
          const itemsPedido = [];
          const tiemposItems = [];

          for (const [productoId, cantidad] of cantidades) {
            const producto = await ProductoModel.findById(productoId).session(session);
            if (!producto) {
              throw new Error(`El producto ${productoId} no existe.`);
            }
            // Regla multi-tenant: no se pueden mezclar productos de otra cafeteria
            if (String(producto.cafeteriaId) !== String(cafeteriaId)) {
              throw new Error(`El producto "${producto.nombre}" no pertenece a esta cafeteria.`);
            }
            if (!producto.disponible) {
              throw new Error(`El producto "${producto.nombre}" no está disponible.`);
            }

            // Descuento atomico: solo se descuenta si alcanza el stock.
            const actualizado = await ProductoModel.findOneAndUpdate(
              { _id: producto._id, "inventario.stock": { $gte: cantidad } },
              { $inc: { "inventario.stock": -cantidad } },
              { new: true, session }
            );
            if (!actualizado) {
              throw new Error(
                `No hay stock suficiente de "${producto.nombre}" ` +
                `(disponible: ${producto.inventario.stock}, pedido: ${cantidad}).`
              );
            }

            const item = new ItemPedido(
              producto._id,
              producto.nombre,
              { monto: producto.precio.monto, moneda: producto.precio.moneda },
              cantidad
            );
            item.validarCantidad();
            itemsPedido.push(item);
            tiemposItems.push({
              tiempoPreparacionMin: producto.tiempoPreparacionMin ?? 5,
              sinPreparacion: producto.sinPreparacion ?? false,
              cantidad
            });
          }

          // Reglas de dominio: el pedido no puede ir vacio, se cobra en una sola
          // moneda y el total se calcula aqui, nunca viene del cliente.
          const pedidoDominio = new Pedido(null, usuarioId, itemsPedido, estadoInicial.clave);
          pedidoDominio.validarTieneItems();
          const moneda = await obtenerMonedaDominio(pedidoDominio.validarUnaSolaMoneda());
          const total = pedidoDominio.calcularTotal(moneda);

          // Pickup: cuanto tarda y a que hora se recoge. Quien pidio primero
          // conserva su hueco; este pedido toma el siguiente libre.
          estimacion = calcularTiempoEstimado(tiemposItems, 0, CAPACIDAD_PARALELA);
          const ahora = new Date();
          const solicitada = horaRecogida ? new Date(horaRecogida) : null;
          const plan = planificarRecogida({
            ahora,
            preparacionMin: estimacion.preparacionMin,
            ocupados,
            capacidad: CAPACIDAD_PARALELA,
            horaSolicitada: solicitada && !Number.isNaN(solicitada.getTime()) ? solicitada : null
          });
          let recogida = plan.horaRecogida;
          if (solicitada) {
            try {
              validarHoraRecogida(solicitada, plan.masTemprana, ahora);
            } catch (error) {
              if (Number.isNaN(solicitada.getTime()) || solicitada >= plan.masTemprana) {
                throw datoInvalido(error.message);
              }
              throw datoInvalido(
                `Lo mas pronto que puede estar tu pedido es a las ${horaLegible(plan.masTemprana)}; elige esa hora o una posterior.`
              );
            }
            if (!plan.disponible) {
              const opciones = plan.horaAntes
                ? `Puedes recogerlo a las ${horaLegible(plan.horaAntes)} o a las ${horaLegible(plan.horaDespues)}.`
                : `La siguiente hora libre es a las ${horaLegible(plan.horaDespues)}.`;
              throw datoInvalido(
                `A las ${horaLegible(solicitada)} la cocina ya tiene apartados pedidos que se hicieron antes. ${opciones}`
              );
            }
            recogida = solicitada;
          }

          const [doc] = await PedidoModel.create(
            [
              {
                usuarioId,
                cafeteriaId,
                items: itemsPedido.map(i => ({
                  productoId: i.productoId,
                  nombreProducto: i.nombreProducto,
                  precioUnitario: { monto: i.precioUnitario.monto, moneda: i.precioUnitario.moneda },
                  cantidad: i.cantidad
                })),
                total,
                estado: estadoInicial.clave,
                escuelaId: cafeteria.escuelaId,
                negocioId: cafeteria.negocioId,
                historial: [{ estado: estadoInicial.clave, fecha: ahora, usuarioId }],
                tiempoEstimadoMin: Math.round((recogida - ahora) / 60000),
                horaRecogida: recogida,
                horaSolicitada: solicitada ? recogida : undefined,
                preparacionMin: estimacion.preparacionMin,
                codigoRecogida: String(randomInt(0, 10000)).padStart(4, "0"),
                notas: notas ?? ""
              }
            ],
            { session }
          );
          pedidoGuardado = doc;
        });
      } catch (error) {
        if (/replica set|Transaction numbers/i.test(error.message)) {
          throw new Error(
            "Este MongoDB no soporta transacciones (requiere replica set, como MongoDB Atlas)."
          );
        }
        throw error;
      } finally {
        await session.endSession();
      }

      // El pedido desconto stock: lo cacheado de esos productos ya no es valido
      await invalidarProductos(cafeteriaId, [...cantidades.keys()]);
      // Entra a la cola de cocina con los minutos que le toma prepararse; si no
      // hay nada que cocinar (solo aguas, refrescos...) no hace fila
      if (estimacion.preparacionMin > 0) {
        const inicio = pedidoGuardado.horaRecogida.getTime() - estimacion.preparacionMin * 60 * 1000;
        await agregarACola(cafeteriaId, pedidoGuardado._id, estimacion.preparacionMin, inicio);
      }
      // Bitacora y demanda por hora en ScyllaDB
      await registrarEvento({
        pedido: pedidoGuardado,
        estado: pedidoGuardado.estado,
        usuarioId,
        fecha: pedidoGuardado.createdAt,
        metricas: { pedidos: 1, piezas: [...cantidades.values()].reduce((a, b) => a + b, 0) }
      });
      // Push a la cocina; si falla la consulta, el pedido ya quedo hecho
      personalDeCafeteria(cafeteria)
        .then(ids => avisarPedidoNuevo(ids, pedidoGuardado, horaLegible))
        .catch(error => console.warn(`[PUSH] Sin aviso de pedido nuevo: ${error.message}`));
      return mapPedido(pedidoGuardado);
    },

    // El comprador cancela su pedido mientras la cafeteria aun no lo acepta
    cancelarPedido: async (_, { pedidoId }, contexto) => {
      validarId(pedidoId, "pedido");
      const pedido = await PedidoModel.findById(pedidoId);
      if (!pedido) {
        throw datoInvalido("El pedido no existe.");
      }
      const { usuarioId } = await autorizar(contexto, "PEDIDO_CANCELAR_PROPIO", {
        cafeteriaId: pedido.cafeteriaId
      });
      if (String(pedido.usuarioId) !== String(usuarioId)) {
        throw prohibido("Solo puedes cancelar tus propios pedidos.");
      }
      if (pedido.estado !== "PENDIENTE") {
        throw datoInvalido("Ya no puedes cancelarlo: la cafeteria ya acepto tu pedido.");
      }
      return mapPedido(await cambiarEstado(pedido, "CANCELADO", usuarioId));
    },

    // El vendedor avanza el pedido. Las transiciones validas salen del catalogo
    // de estados. Para ENTREGADO hay que dar el codigo que muestra el comprador.
    actualizarEstadoPedido: async (_, { pedidoId, nuevoEstado, codigoRecogida, motivo }, contexto) => {
      validarId(pedidoId, "pedido");
      let motivoLimpio;
      try {
        motivoLimpio = limpiarMotivoEstado(motivo);
      } catch (error) {
        throw datoInvalido(error.message);
      }
      const doc = await PedidoModel.findById(pedidoId);
      if (!doc) {
        throw new Error("El pedido no existe.");
      }
      const { usuarioId } = await autorizar(contexto, "PEDIDO_CAMBIAR_ESTADO", {
        cafeteriaId: doc.cafeteriaId
      });

      const clave = normalizarClave(nuevoEstado);
      if (clave === "ENTREGADO" && doc.codigoRecogida && codigoRecogida !== doc.codigoRecogida) {
        throw datoInvalido("El codigo de recogida no coincide. Pideselo al comprador.");
      }
      return mapPedido(await cambiarEstado(doc, clave, usuarioId, motivoLimpio));
    },

    // Genera parametros y firma de Cloudinary para autorizar subidas directas desde clientes.
    // - PERFIL: no requiere cafeteriaId; sube a perfiles/<usuarioId>.
    // - PRODUCTO: requiere cafeteriaId y permiso PRODUCTO_GESTIONAR en esa cafeteria.
    solicitarFirmaSubida: async (_, { tipo, cafeteriaId }, contexto) => {
      const auth = requerirSesion(contexto);

      if (tipo === "PRODUCTO") {
        if (!cafeteriaId) {
          throw datoInvalido("Debes indicar la cafeteria para subir la imagen de un producto.");
        }
        validarId(cafeteriaId, "cafeteria");
        await autorizar(contexto, "PRODUCTO_GESTIONAR", { cafeteriaId });
        const cafeteria = await CafeteriaModel.findById(cafeteriaId);
        if (!cafeteria) {
          throw datoInvalido("La cafeteria indicada no existe.");
        }
      }

      // Valida credenciales primero y luego consume la cuota atomica en Redis.
      return prepararFirmaSubida({
        tipo,
        cafeteriaId,
        usuarioId: auth.usuarioId
      });
    },

    // Guarda la URL de Cloudinary de la foto de perfil en el usuario de la sesion.
    // El cliente la sube directo a Cloudinary y aqui solo se persiste la direccion.
    actualizarFotoPerfil: async (_, { fotoUrl }, contexto) => {
      const { usuarioId } = requerirSesion(contexto);
      const url = String(fotoUrl ?? "").trim();
      if (!/^https:\/\//.test(url)) {
        throw datoInvalido("La foto de perfil debe ser una URL https.");
      }

      const doc = await UsuarioModel.findById(usuarioId);
      if (!doc) {
        throw noAutorizado("El usuario de la sesion ya no existe.");
      }
      doc.fotoPerfilUrl = url;
      await doc.save();
      return mapUsuario(doc);
    }
  }
};