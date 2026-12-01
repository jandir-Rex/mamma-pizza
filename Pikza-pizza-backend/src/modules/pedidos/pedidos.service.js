// src/modules/pedidos/pedidos.service.js
const crypto = require("crypto");
const prisma = require("../../config/prisma");
const { emitPedidoNuevo, emitPedidoActualizado } = require("../../sockets");
const notificacionesService = require("../notificaciones/notificaciones.service");

const PERMISOS_POR_CANAL = {
  SALON: "pedidos:canal:SALON",
  PARA_LLEVAR: "pedidos:canal:PARA_LLEVAR",
  DELIVERY: "pedidos:canal:DELIVERY",
};

// ------------------- CONSTANTES DE REPARTO -------------------
const MAX_INTENTOS_CODIGO = 3;
const ESTADOS_FINALES = ["ENTREGADO", "CANCELADO"];
const ESTADOS_ASIGNABLES = ["CONFIRMADO", "EN_PREPARACION"];
// Poner AUTO_ASIGNAR_REPARTIDOR=false en .env para desactivar la auto-asignación
const AUTO_ASIGNAR = process.env.AUTO_ASIGNAR_REPARTIDOR !== "false";

function obtenerCanalOperativo(pedido) {
  if (pedido.canal === "DELIVERY") return "DELIVERY";
  return pedido.mesaId ? "SALON" : "PARA_LLEVAR";
}

function validarAccesoCanal(solicitante, pedido, permisoBase) {
  if (!["MOZO", "PERSONALIZADO"].includes(solicitante?.rol)) return;
  const permisos = solicitante.permisos || [];
  if (!permisos.includes(permisoBase) || !permisos.includes(PERMISOS_POR_CANAL[obtenerCanalOperativo(pedido)])) {
    const error = new Error("No tienes permiso para gestionar pedidos de este canal");
    error.status = 403;
    throw error;
  }
}

function errorHttp(mensaje, status) {
  const error = new Error(mensaje);
  error.status = status;
  return error;
}

function generarCodigo() {
  return `PZ-${Date.now().toString(36).toUpperCase()}`;
}

// Código de 4 dígitos para confirmar la entrega (criptográficamente aleatorio)
function generarCodigoEntrega() {
  return crypto.randomInt(0, 10000).toString().padStart(4, "0");
}

// El repartidor NUNCA debe ver el código: solo el cliente (y administración)
function ocultarCodigoSiRepartidor(pedido, solicitante) {
  if (!pedido || solicitante?.rol !== "REPARTIDOR") return pedido;
  const { codigoConfirmacion, ...resto } = pedido;
  return resto;
}

// ADMIN siempre; PERSONALIZADO solo con el permiso reparto:gestion
function validarGestionReparto(solicitante) {
  if (solicitante?.rol === "ADMIN") return;
  if (solicitante?.rol === "PERSONALIZADO" && (solicitante.permisos || []).includes("reparto:gestion")) return;
  const error = new Error("No tienes permiso para gestionar el reparto");
  error.status = 403;
  throw error;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const rad = (g) => (g * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Fire-and-forget: la auto-asignación nunca debe romper ni demorar la respuesta principal
function dispararAutoAsignacion(tarea) {
  if (!AUTO_ASIGNAR) return;
  setImmediate(() => {
    tarea().catch((err) => console.error("[auto-asignación]", err.message));
  });
}

const TRANSICIONES_VALIDAS = {
  PENDIENTE_PAGO: ["CONFIRMADO", "CANCELADO"],
  CONFIRMADO: ["EN_PREPARACION", "CANCELADO"],
  EN_PREPARACION: ["EN_CAMINO", "ENTREGADO", "CANCELADO"],
  EN_CAMINO: ["ENTREGADO", "CANCELADO"],
  ENTREGADO: [],
  CANCELADO: [],
};

const INCLUDE_ITEMS_PEDIDO = {
  productoVariante: {
    include: { producto: { select: { nombre: true } } },
  },
  agregados: {
    include: { agregado: { select: { nombre: true } } },
  },
};

// Include estándar para devolver/emitir un pedido completo (sin la imagen del comprobante)
const INCLUDE_PEDIDO_COMPLETO = {
  items: { include: INCLUDE_ITEMS_PEDIDO },
  pago: true,
  cliente: { select: { nombre: true, telefono: true } },
  direccion: true,
  mesa: { select: { numero: true } },
};

async function crearPedido(clienteId, rolSolicitante, datos, solicitante) {
  const { canal, direccionId, mesaId, metodoPago, items, clienteNombre, pagaCon } = datos;

  if (["MOZO", "PERSONALIZADO"].includes(rolSolicitante)) {
    const canalOperativo = canal === "DELIVERY" ? "DELIVERY" : mesaId ? "SALON" : "PARA_LLEVAR";
    validarAccesoCanal(solicitante, { canal, mesaId }, "pedidos:crear");
    if (canalOperativo === "DELIVERY") {
      const error = new Error("El personal de salón no puede registrar pedidos de delivery");
      error.status = 403;
      throw error;
    }
  }

  if (canal === "DELIVERY") {
    const direccion = await prisma.direccion.findUnique({ where: { id: direccionId } });
    if (!direccion) {
      const error = new Error("La dirección indicada no existe");
      error.status = 400;
      throw error;
    }
    if (direccion.usuarioId !== clienteId) {
      const error = new Error("Esa dirección no pertenece a tu cuenta");
      error.status = 403;
      throw error;
    }
  }

  if (canal === "SALON" && mesaId) {
    const mesa = await prisma.mesa.findUnique({ where: { id: mesaId } });
    if (!mesa) {
      const error = new Error("La mesa indicada no existe");
      error.status = 400;
      throw error;
    }

    // Solo bloquea si hay un pedido activo de HOY
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    const pedidoActivo = await prisma.pedido.findFirst({
      where: {
        mesaId,
        estado: { notIn: ["ENTREGADO", "CANCELADO"] },
        createdAt: { gte: hoy }, // REGLA: Solo pedidos de hoy
      },
    });

    if (pedidoActivo) {
      const error = new Error(
        `La Mesa #${mesa.numero} ya tiene una comanda activa hoy (${pedidoActivo.codigo}). Agrega productos a esa comanda en lugar de abrir una nueva.`
      );
      error.status = 409;
      throw error;
    }
  }

  const pedido = await prisma.$transaction(async (tx) => {
    let subtotal = 0;
    const itemsParaCrear = [];

    for (const item of items) {
      const filas = await tx.$queryRaw`
        SELECT pv.id, pv.precio, pv.tamano, pv.disponible AS variante_disponible, p.disponible AS producto_disponible
        FROM producto_variantes pv
        JOIN productos p ON p.id = pv."productoId"
        WHERE pv.id = ${item.productoVarianteId}
        FOR UPDATE
      `;
      const variante = filas[0];

      if (!variante) {
        const error = new Error(`La variante ${item.productoVarianteId} no existe`);
        error.status = 404;
        throw error;
      }

      if (!variante.variante_disponible || !variante.producto_disponible) {
        const error = new Error(
          `El producto/tamaño ID ${item.productoVarianteId} ("${variante.tamano}") está desactivado en la carta.`
        );
        error.status = 409;
        throw error;
      }

      let precioUnitario = Number(variante.precio);
      const agregadosParaCrear = [];

      if (item.agregados && item.agregados.length > 0) {
        for (const ag of item.agregados) {
          const agregado = await tx.agregado.findUnique({
            where: { id: ag.agregadoId },
            include: { precios: { where: { tamano: variante.tamano } } },
          });

          if (!agregado || !agregado.disponible) {
            const error = new Error("Uno de los agregados elegidos ya no está disponible");
            error.status = 409;
            throw error;
          }

          const precioAgregado = agregado.precios[0];
          if (!precioAgregado) {
            const error = new Error(`El agregado "${agregado.nombre}" no tiene precio para el tamaño "${variante.tamano}"`);
            error.status = 400;
            throw error;
          }

          const precioAg = Number(precioAgregado.precio);
          precioUnitario += precioAg;
          agregadosParaCrear.push({ agregadoId: agregado.id, precioUnitario: precioAg });
        }
      }

      subtotal += precioUnitario * item.cantidad;

      itemsParaCrear.push({
        productoVarianteId: item.productoVarianteId,
        cantidad: item.cantidad,
        precioUnitario,
        notas: item.notas,
        agregados: agregadosParaCrear.length > 0 ? { create: agregadosParaCrear } : undefined,
      });
    }

    // Tope de cantidad total: defensa contra pedidos absurdos aunque cada ítem esté dentro del límite
    const cantidadTotal = itemsParaCrear.reduce((sum, it) => sum + it.cantidad, 0);
    if (cantidadTotal > 100) {
      const error = new Error(
        `Pedido demasiado grande (${cantidadTotal} unidades). Máximo 100 unidades por pedido. Contáctanos para pedidos especiales.`
      );
      error.status = 400;
      throw error;
    }

    // Efectivo: el monto con el que paga debe cubrir el total (si no, no hay vuelto posible)
    if (metodoPago === "EFECTIVO" && pagaCon != null && pagaCon < subtotal) {
      const error = new Error("El monto con el que pagas debe cubrir el total del pedido");
      error.status = 400;
      throw error;
    }

    const esPersonal = ["ADMIN", "MOZO", "PERSONALIZADO"].includes(rolSolicitante);
    const usuarioAtencion = esPersonal
      ? await tx.usuario.findUnique({
          where: { id: clienteId },
          select: { nombre: true, rol: true },
        })
      : null;
    if (esPersonal && !usuarioAtencion) {
      const error = new Error("El usuario que registra el pedido ya no existe");
      error.status = 401;
      throw error;
    }
    return tx.pedido.create({
      data: {
        codigo: generarCodigo(),
        clienteId,
        atendidoPorId: esPersonal ? clienteId : null,
        clienteNombre: clienteNombre ? clienteNombre.trim() : null,
        canal,
        estado: "PENDIENTE_PAGO",
        direccionId: canal === "DELIVERY" ? direccionId : null,
        mesaId: canal === "SALON" ? mesaId : null,
        subtotal,
        total: subtotal,
        items: { create: itemsParaCrear },
        pago: {
          create: {
            metodo: metodoPago,
            monto: subtotal,
            estado: "pendiente",
            pagaCon: metodoPago === "EFECTIVO" ? (pagaCon ?? null) : null,
          },
        },
        ...(esPersonal && {
          historialAtencion: {
            create: {
              usuarioId: clienteId,
              usuarioNombre: usuarioAtencion.nombre,
              usuarioRol: usuarioAtencion.rol,
              accion: "REGISTRO",
            },
          },
        }),
      },
      include: {
        items: { include: INCLUDE_ITEMS_PEDIDO },
        pago: true,
        atendidoPor: { select: { id: true, nombre: true, rol: true } },
        historialAtencion: { orderBy: { createdAt: "asc" } },
      },
    });
  });

  emitPedidoNuevo(pedido);
  return pedido;
}

async function confirmarPago(pedidoId, metodo, solicitante) {
  const pedido = await prisma.$transaction(async (tx) => {
    const actual = await tx.pedido.findUnique({
      where: { id: pedidoId },
      include: { pago: true },
    });

    if (!actual) {
      const error = new Error("Pedido no encontrado");
      error.status = 404;
      throw error;
    }
    validarAccesoCanal(solicitante, actual, "pedidos:cobrar");
    if (actual.estado !== "PENDIENTE_PAGO") {
      const error = new Error("Este pedido ya fue procesado");
      error.status = 409;
      throw error;
    }

    // Yape elegido por el cliente desde su app: no se aprueba sin captura en revisión
    const yapeDeCliente =
      actual.pago?.metodo === "YAPE" && metodo === "YAPE" && !actual.atendidoPorId;
    if (yapeDeCliente && actual.pago.comprobanteEstado !== "EN_REVISION") {
      const error = new Error("El cliente aún no sube la captura del Yape");
      error.status = 409;
      throw error;
    }

    await tx.pago.update({
      where: { pedidoId },
      data: {
        estado: "pagado",
        metodo,
        ...(yapeDeCliente && { comprobanteEstado: "APROBADO", comprobanteMotivo: null }),
      },
    });

    return tx.pedido.update({
      where: { id: pedidoId },
      data: { estado: "CONFIRMADO" },
      include: {
        items: { include: INCLUDE_ITEMS_PEDIDO },
        pago: true,
        mesa: { select: { numero: true } },
        atendidoPor: { select: { id: true, nombre: true, rol: true } },
        historialAtencion: { orderBy: { createdAt: "asc" } },
      },
    });
  });

  emitPedidoActualizado(pedido);
  void notificacionesService.notificarClienteEstado(pedido);

  // Pedido de delivery confirmado => se le busca repartidor de inmediato
  if (pedido.canal === "DELIVERY") {
    dispararAutoAsignacion(() => autoAsignarPedido(pedido.id));
  }

  return pedido;
}

async function actualizarEstado(pedidoId, nuevoEstado, solicitante) {
  const resultado = await prisma.$transaction(async (tx) => {
    const pedido = await tx.pedido.findUnique({
      where: { id: pedidoId },
      include: { pago: true },
    });
    if (!pedido) {
      const error = new Error("Pedido no encontrado");
      error.status = 404;
      throw error;
    }

    if (solicitante && solicitante.rol === "REPARTIDOR") {
      const repartidor = await tx.repartidor.findUnique({ where: { usuarioId: solicitante.id } });
      if (!repartidor || pedido.repartidorId !== repartidor.id) {
        const error = new Error("No tienes asignado este pedido");
        error.status = 403;
        throw error;
      }

      // El repartidor SOLO puede iniciar la entrega. Para ENTREGADO debe usar el código.
      if (nuevoEstado === "ENTREGADO") {
        const error = new Error("Para marcar la entrega debes ingresar el código de confirmación del cliente");
        error.status = 403;
        throw error;
      }
      const transicionRepartidorValida =
        pedido.canal === "DELIVERY" &&
        pedido.estado === "EN_PREPARACION" &&
        nuevoEstado === "EN_CAMINO";
      if (!transicionRepartidorValida) {
        const error = new Error("El repartidor solo puede iniciar una entrega que ya esté preparada");
        error.status = 409;
        throw error;
      }
    }

    if (["MOZO", "PERSONALIZADO"].includes(solicitante?.rol)) {
      validarAccesoCanal(solicitante, pedido, "pedidos:cobrar");
      if (pedido.canal === "DELIVERY") {
        const error = new Error("El personal de salón no puede finalizar pedidos de delivery");
        error.status = 403;
        throw error;
      }
      if (nuevoEstado !== "ENTREGADO") {
        const error = new Error("El mozo solo puede finalizar pedidos ya cobrados");
        error.status = 403;
        throw error;
      }
      if (pedido.pago?.estado !== "pagado") {
        const error = new Error("Solo se puede finalizar un pedido después de registrar su pago");
        error.status = 409;
        throw error;
      }
    }

    if (
      pedido.canal === "DELIVERY" &&
      nuevoEstado === "ENTREGADO" &&
      pedido.estado !== "EN_CAMINO"
    ) {
      const error = new Error("Un pedido de delivery solo se puede marcar entregado cuando está en camino");
      error.status = 409;
      throw error;
    }

    const permitidos = TRANSICIONES_VALIDAS[pedido.estado] || [];
    const cierrePagadoDesdeConfirmado =
      nuevoEstado === "ENTREGADO" &&
      pedido.estado === "CONFIRMADO" &&
      pedido.pago?.estado === "pagado" &&
      pedido.canal !== "DELIVERY" &&
      ["ADMIN", "MOZO", "PERSONALIZADO"].includes(solicitante?.rol);
    if (!permitidos.includes(nuevoEstado) && !cierrePagadoDesdeConfirmado) {
      const error = new Error(`No se puede pasar de "${pedido.estado}" a "${nuevoEstado}"`);
      error.status = 409;
      throw error;
    }

    if (nuevoEstado === "EN_CAMINO" && pedido.canal !== "DELIVERY") {
      const error = new Error('El estado "EN_CAMINO" solo aplica a pedidos de delivery');
      error.status = 400;
      throw error;
    }

    // 🔒 Ninguna pizza sale a la calle sin repartidor
    if (nuevoEstado === "EN_CAMINO" && !pedido.repartidorId) {
      const error = new Error("Este pedido no tiene repartidor asignado; asigna uno antes de despacharlo");
      error.status = 409;
      throw error;
    }

    const actualizado = await tx.pedido.update({
      where: { id: pedidoId },
      data: {
        estado: nuevoEstado,
        // El código nace SOLO al pasar a EN_CAMINO (y se reinicia el contador de intentos)
        ...(nuevoEstado === "EN_CAMINO" && {
          codigoConfirmacion: generarCodigoEntrega(),
          intentosCodigoFallidos: 0,
          confirmadoEn: null,
        }),
      },
    });

    if (
      nuevoEstado === "ENTREGADO" &&
      ["ADMIN", "MOZO", "PERSONALIZADO"].includes(solicitante?.rol)
    ) {
      const actor = await tx.usuario.findUnique({
        where: { id: solicitante.id },
        select: { nombre: true, rol: true },
      });
      if (!actor) {
        const error = new Error("El usuario que finaliza el pedido ya no existe");
        error.status = 401;
        throw error;
      }
      await tx.pedidoAtencion.create({
        data: {
          pedidoId,
          usuarioId: solicitante.id,
          usuarioNombre: actor.nombre,
          usuarioRol: actor.rol,
          accion: "FINALIZACION",
        },
      });
    }

    return actualizado;
  });

  // Se emite el pedido completo (el cliente recibe su código por la sala del pedido)
  emitPedidoActualizado(resultado);
  void notificacionesService.notificarClienteEstado(resultado);

  // Un repartidor se liberó (entregado/cancelado): ¿hay pedidos esperando?
  if (ESTADOS_FINALES.includes(nuevoEstado)) {
    dispararAutoAsignacion(autoAsignarPendientes);
  }

  // Pero la RESPUESTA HTTP al repartidor va sin el código
  return ocultarCodigoSiRepartidor(resultado, solicitante);
}

// ------------------- COMPROBANTE DE YAPE -------------------

// Se valida el tipo real por los primeros bytes, no por lo que declare el cliente
function detectarMimeImagen(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return null;
}

async function subirComprobante(pedidoId, { archivo, yapeNombre }, solicitante) {
  if (!archivo) throw errorHttp("Adjunta la captura de tu Yape", 400);
  const mime = detectarMimeImagen(archivo.buffer);
  if (!mime) throw errorHttp("El archivo debe ser una imagen JPG, PNG o WEBP", 400);

  const pedido = await prisma.$transaction(async (tx) => {
    const actual = await tx.pedido.findUnique({ where: { id: pedidoId }, include: { pago: true } });
    if (!actual) throw errorHttp("Pedido no encontrado", 404);
    if (actual.clienteId !== solicitante.id) throw errorHttp("Este pedido no es tuyo", 403);
    if (actual.estado !== "PENDIENTE_PAGO") throw errorHttp("Este pedido ya no espera pago", 409);
    if (actual.pago?.metodo !== "YAPE") throw errorHttp("Este pedido no es de pago con Yape", 409);
    if (actual.pago.comprobanteEstado === "EN_REVISION") {
      throw errorHttp("Tu comprobante ya está en revisión", 409);
    }

    await tx.pagoComprobante.upsert({
      where: { pagoId: actual.pago.id },
      create: { pagoId: actual.pago.id, mime, datos: archivo.buffer },
      update: { mime, datos: archivo.buffer, createdAt: new Date() },
    });
    await tx.pago.update({
      where: { id: actual.pago.id },
      data: {
        comprobanteEstado: "EN_REVISION",
        comprobanteMotivo: null,
        comprobanteSubidoEn: new Date(),
        yapeNombre,
      },
    });
    return tx.pedido.findUnique({ where: { id: pedidoId }, include: INCLUDE_PEDIDO_COMPLETO });
  });

  emitPedidoActualizado(pedido);
  return pedido;
}

async function obtenerComprobante(pedidoId, solicitante) {
  const pedido = await prisma.pedido.findUnique({
    where: { id: pedidoId },
    include: { pago: { include: { comprobante: true } } },
  });
  if (!pedido) throw errorHttp("Pedido no encontrado", 404);

  if (solicitante.rol === "CLIENTE") {
    if (pedido.clienteId !== solicitante.id) throw errorHttp("Este pedido no es tuyo", 403);
  } else if (["ADMIN", "MOZO", "PERSONALIZADO"].includes(solicitante.rol)) {
    validarAccesoCanal(solicitante, pedido, "pedidos:cobrar");
  } else {
    throw errorHttp("No tienes permiso para ver este comprobante", 403);
  }

  const comprobante = pedido.pago?.comprobante;
  if (!comprobante) throw errorHttp("Este pedido no tiene comprobante", 404);
  return { mime: comprobante.mime, datos: comprobante.datos };
}

async function rechazarComprobante(pedidoId, motivo, solicitante) {
  const pedido = await prisma.$transaction(async (tx) => {
    const actual = await tx.pedido.findUnique({ where: { id: pedidoId }, include: { pago: true } });
    if (!actual) throw errorHttp("Pedido no encontrado", 404);
    validarAccesoCanal(solicitante, actual, "pedidos:cobrar");
    if (actual.estado !== "PENDIENTE_PAGO" || actual.pago?.comprobanteEstado !== "EN_REVISION") {
      throw errorHttp("No hay un comprobante en revisión para rechazar", 409);
    }
    await tx.pago.update({
      where: { id: actual.pago.id },
      data: { comprobanteEstado: "RECHAZADO", comprobanteMotivo: motivo },
    });
    return tx.pedido.findUnique({ where: { id: pedidoId }, include: INCLUDE_PEDIDO_COMPLETO });
  });

  emitPedidoActualizado(pedido);
  return pedido;
}

// ------------------- REPARTO: SUGERENCIA / ASIGNACIÓN / LIBERACIÓN -------------------

/**
 * Top N repartidores para un pedido de delivery.
 * Candidatos: disponible = true y con capacidad libre.
 * Score (menor = mejor) = 0.5 * carga relativa + 0.5 * distancia normalizada (Haversine).
 *  - carga relativa = pedidos activos / capacidadPedidos
 *  - distancia normalizada = distancia / distancia máxima entre los candidatos
 *  - Repartidor sin ubicación => distancia normalizada = 1 (peor caso), distanciaKm = null
 */
async function sugerirRepartidores(pedidoId, { excluir = [], limite = 3 } = {}) {
  const pedido = await prisma.pedido.findUnique({
    where: { id: pedidoId },
    include: { direccion: true },
  });
  if (!pedido) {
    const error = new Error("Pedido no encontrado");
    error.status = 404;
    throw error;
  }
  if (pedido.canal !== "DELIVERY") {
    const error = new Error("Solo los pedidos de delivery necesitan repartidor");
    error.status = 400;
    throw error;
  }
  if (!pedido.direccion) {
    const error = new Error("El pedido no tiene una dirección válida para calcular distancias");
    error.status = 400;
    throw error;
  }

  const repartidores = await prisma.repartidor.findMany({
    where: {
      disponible: true,
      ...(excluir.length > 0 && { id: { notIn: excluir } }),
    },
    include: { usuario: { select: { nombre: true } } },
  });

  if (repartidores.length === 0) {
    return { pedidoId, candidatos: [], motivo: "No hay repartidores disponibles" };
  }

  const cargas = await prisma.pedido.groupBy({
    by: ["repartidorId"],
    where: {
      repartidorId: { in: repartidores.map((r) => r.id) },
      estado: { notIn: ESTADOS_FINALES },
    },
    _count: { _all: true },
  });
  const activosPorRepartidor = new Map(cargas.map((c) => [c.repartidorId, c._count._all]));

  const conCapacidad = repartidores
    .map((r) => {
      const activos = activosPorRepartidor.get(r.id) || 0;
      const distanciaKm =
        r.latActual != null && r.lngActual != null
          ? haversineKm(r.latActual, r.lngActual, pedido.direccion.lat, pedido.direccion.lng)
          : null;
      return { r, activos, distanciaKm };
    })
    .filter(({ r, activos }) => activos < r.capacidadPedidos);

  if (conCapacidad.length === 0) {
    return { pedidoId, candidatos: [], motivo: "Todos los repartidores están en su capacidad máxima" };
  }

  const distancias = conCapacidad.map((c) => c.distanciaKm).filter((d) => d != null);
  const maxDist = distancias.length ? Math.max(...distancias) : 0;

  const candidatos = conCapacidad
    .map(({ r, activos, distanciaKm }) => {
      const cargaRelativa = activos / Math.max(r.capacidadPedidos, 1);
      const distanciaNorm = distanciaKm == null ? 1 : maxDist > 0 ? distanciaKm / maxDist : 0;
      const score = 0.5 * cargaRelativa + 0.5 * distanciaNorm;
      return {
        repartidorId: r.id,
        nombre: r.usuario.nombre,
        vehiculo: r.vehiculo,
        pedidosActivos: activos,
        capacidadPedidos: r.capacidadPedidos,
        distanciaKm: distanciaKm == null ? null : Number(distanciaKm.toFixed(2)),
        score: Number(score.toFixed(3)),
      };
    })
    .sort(
      (a, b) =>
        a.score - b.score ||
        (a.distanciaKm ?? Infinity) - (b.distanciaKm ?? Infinity) ||
        a.repartidorId - b.repartidorId,
    )
    .slice(0, limite);

  return { pedidoId, candidatos };
}

async function asignarRepartidor(pedidoId, repartidorId) {
  const resultado = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM pedidos WHERE id = ${pedidoId} FOR UPDATE
    `;
    const pedido = await tx.pedido.findUnique({ where: { id: pedidoId } });
    if (!pedido) {
      const error = new Error("Pedido no encontrado");
      error.status = 404;
      throw error;
    }
    if (pedido.canal !== "DELIVERY") {
      const error = new Error("Solo los pedidos de delivery necesitan repartidor");
      error.status = 400;
      throw error;
    }
    if (!["CONFIRMADO", "EN_PREPARACION"].includes(pedido.estado)) {
      const error = new Error("Solo se puede asignar repartidor a un pedido confirmado o en preparación");
      error.status = 409;
      throw error;
    }
    if (pedido.repartidorId) {
      const error = new Error("Este pedido ya tiene un repartidor asignado");
      error.status = 409;
      throw error;
    }

    await tx.$queryRaw`
      SELECT id FROM repartidores WHERE id = ${repartidorId} FOR UPDATE
    `;
    const repartidor = await tx.repartidor.findUnique({ where: { id: repartidorId } });
    if (!repartidor) {
      const error = new Error("Repartidor no encontrado");
      error.status = 404;
      throw error;
    }
    if (!repartidor.disponible) {
      const error = new Error("Ese repartidor ya no está disponible");
      error.status = 409;
      throw error;
    }

    const pedidosActivos = await tx.pedido.count({
      where: {
        repartidorId,
        estado: { notIn: ["ENTREGADO", "CANCELADO"] },
      },
    });
    if (pedidosActivos >= repartidor.capacidadPedidos) {
      const error = new Error("Ese repartidor ya alcanzó su capacidad de pedidos");
      error.status = 409;
      throw error;
    }

    return tx.pedido.update({
      where: { id: pedidoId },
      data: { repartidorId },
      include: { items: { include: INCLUDE_ITEMS_PEDIDO }, pago: true },
    });
  });

  emitPedidoActualizado(resultado);
  void notificacionesService.notificarRepartidorAsignado(resultado.id, resultado.repartidorId);
  return resultado;
}

/**
 * Intenta asignar automáticamente el mejor candidato a UN pedido.
 * Prueba el top 3 en orden; si uno falla por carrera (409), pasa al siguiente.
 * Devuelve el pedido asignado, o null si no hay nadie (queda en la lista "sin repartidor").
 */
async function autoAsignarPedido(pedidoId, excluir = []) {
  const pedido = await prisma.pedido.findUnique({
    where: { id: pedidoId },
    select: { id: true, canal: true, estado: true, repartidorId: true },
  });
  if (
    !pedido ||
    pedido.canal !== "DELIVERY" ||
    pedido.repartidorId ||
    !ESTADOS_ASIGNABLES.includes(pedido.estado)
  ) {
    return null;
  }

  const { candidatos } = await sugerirRepartidores(pedidoId, { excluir, limite: 3 });
  for (const candidato of candidatos) {
    try {
      return await asignarRepartidor(pedidoId, candidato.repartidorId);
    } catch (err) {
      if (err.status === 409) continue; // otro proceso se adelantó o se llenó su cupo
      throw err;
    }
  }
  return null;
}

/**
 * Recorre los pedidos de delivery que siguen sin repartidor (los más antiguos primero)
 * y trata de asignarlos. Llamar cada vez que se libera cupo:
 * entrega/cancelación, liberación, repartidor que se vuelve a poner disponible, etc.
 */
async function autoAsignarPendientes() {
  const pendientes = await prisma.pedido.findMany({
    where: {
      canal: "DELIVERY",
      repartidorId: null,
      estado: { in: ESTADOS_ASIGNABLES },
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
    take: 20,
  });

  for (const { id } of pendientes) {
    try {
      await autoAsignarPedido(id);
    } catch (err) {
      console.error(`[auto-asignación] pedido ${id}:`, err.message);
    }
  }
}

// Pedidos de delivery "al aire": para el tablero de admin
async function listarSinRepartidor() {
  return prisma.pedido.findMany({
    where: {
      canal: "DELIVERY",
      repartidorId: null,
      estado: { in: ESTADOS_ASIGNABLES },
    },
    include: {
      items: { include: INCLUDE_ITEMS_PEDIDO },
      pago: true,
      direccion: true,
      cliente: { select: { nombre: true, telefono: true } },
    },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Suelta el pedido: vuelve al pool. Lo puede hacer el repartidor asignado
 * o un admin/personalizado con reparto:gestion. Bloqueado si ya está EN_CAMINO.
 */
async function liberarRepartidor(pedidoId, solicitante) {
  const { pedido, repartidorLiberadoId } = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM pedidos WHERE id = ${pedidoId} FOR UPDATE
    `;
    const actual = await tx.pedido.findUnique({ where: { id: pedidoId } });
    if (!actual) {
      const error = new Error("Pedido no encontrado");
      error.status = 404;
      throw error;
    }
    if (!actual.repartidorId) {
      const error = new Error("Este pedido no tiene repartidor asignado");
      error.status = 409;
      throw error;
    }

    if (solicitante.rol === "REPARTIDOR") {
      const perfil = await tx.repartidor.findUnique({ where: { usuarioId: solicitante.id } });
      if (!perfil || perfil.id !== actual.repartidorId) {
        const error = new Error("No tienes asignado este pedido");
        error.status = 403;
        throw error;
      }
    } else {
      validarGestionReparto(solicitante);
    }

    if (actual.estado === "EN_CAMINO") {
      const error = new Error(
        "El pedido ya está en camino y no se puede soltar. Coordina con administración para resolverlo."
      );
      error.status = 409;
      throw error;
    }
    if (!ESTADOS_ASIGNABLES.includes(actual.estado)) {
      const error = new Error("Solo se puede soltar un pedido confirmado o en preparación");
      error.status = 409;
      throw error;
    }

    const liberado = await tx.pedido.update({
      where: { id: pedidoId },
      data: { repartidorId: null },
      include: { items: { include: INCLUDE_ITEMS_PEDIDO }, pago: true },
    });
    return { pedido: liberado, repartidorLiberadoId: actual.repartidorId };
  });

  emitPedidoActualizado(pedido);

  // Vuelve al pool: se reasigna excluyendo a quien lo soltó
  dispararAutoAsignacion(() => autoAsignarPedido(pedidoId, [repartidorLiberadoId]));

  return pedido;
}

// ------------------- CÓDIGO DE CONFIRMACIÓN DE ENTREGA -------------------

/**
 * El repartidor ingresa el código que le da el cliente.
 * Importante: el contador de intentos se guarda DENTRO de la transacción pero el error
 * se lanza DESPUÉS de hacer commit; si se lanzara adentro, el rollback borraría el intento.
 */
async function entregarPedidoConCodigo(pedidoId, codigo, solicitante) {
  const resultado = await prisma.$transaction(async (tx) => {
    // Bloqueo de fila: dos intentos simultáneos no pueden saltarse el contador
    await tx.$queryRaw`
      SELECT id FROM pedidos WHERE id = ${pedidoId} FOR UPDATE
    `;
    const pedido = await tx.pedido.findUnique({ where: { id: pedidoId } });
    if (!pedido) {
      const error = new Error("Pedido no encontrado");
      error.status = 404;
      throw error;
    }

    const perfil = await tx.repartidor.findUnique({ where: { usuarioId: solicitante.id } });
    if (!perfil || pedido.repartidorId !== perfil.id) {
      const error = new Error("No tienes asignado este pedido");
      error.status = 403;
      throw error;
    }
    if (pedido.canal !== "DELIVERY") {
      const error = new Error("Solo los pedidos de delivery se confirman con código");
      error.status = 400;
      throw error;
    }
    if (pedido.estado !== "EN_CAMINO") {
      const error = new Error("El pedido debe estar en camino para confirmar la entrega");
      error.status = 409;
      throw error;
    }
    if (!pedido.codigoConfirmacion) {
      const error = new Error("Este pedido no tiene código de confirmación; contacta a administración");
      error.status = 409;
      throw error;
    }
    if (pedido.intentosCodigoFallidos >= MAX_INTENTOS_CODIGO) {
      return { bloqueado: true };
    }

    if (codigo !== pedido.codigoConfirmacion) {
      const { intentosCodigoFallidos } = await tx.pedido.update({
        where: { id: pedidoId },
        data: { intentosCodigoFallidos: { increment: 1 } },
        select: { intentosCodigoFallidos: true },
      });
      return { incorrecto: true, intentos: intentosCodigoFallidos };
    }

    const entregado = await tx.pedido.update({
      where: { id: pedidoId },
      data: { estado: "ENTREGADO", confirmadoEn: new Date() },
    });
    return { entregado };
  });

  if (resultado.bloqueado) {
    const error = new Error(
      "Código bloqueado por demasiados intentos fallidos. Pide a administración que lo reinicie."
    );
    error.status = 423;
    throw error;
  }
  if (resultado.incorrecto) {
    const restantes = MAX_INTENTOS_CODIGO - resultado.intentos;
    const error = new Error(
      restantes > 0
        ? `Código incorrecto. Te quedan ${restantes} intento${restantes === 1 ? "" : "s"}.`
        : "Código incorrecto. Se bloqueó la entrega; pide a administración que lo reinicie."
    );
    error.status = restantes > 0 ? 400 : 423;
    throw error;
  }

  emitPedidoActualizado(resultado.entregado);
  void notificacionesService.notificarClienteEstado(resultado.entregado);
  dispararAutoAsignacion(autoAsignarPendientes); // el repartidor ya tiene cupo libre

  return ocultarCodigoSiRepartidor(resultado.entregado, solicitante);
}

/**
 * Para cuando el repartidor se traba en los intentos. Lo usa un admin
 * (o personalizado con reparto:gestion). Con regenerar=true además se cambia el código.
 */
async function resetearCodigoEntrega(pedidoId, { regenerar = false } = {}, solicitante) {
  validarGestionReparto(solicitante);

  const pedido = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id FROM pedidos WHERE id = ${pedidoId} FOR UPDATE
    `;
    const actual = await tx.pedido.findUnique({ where: { id: pedidoId } });
    if (!actual) {
      const error = new Error("Pedido no encontrado");
      error.status = 404;
      throw error;
    }
    if (actual.canal !== "DELIVERY" || actual.estado !== "EN_CAMINO") {
      const error = new Error("Solo se puede reiniciar el código de un pedido de delivery que está en camino");
      error.status = 409;
      throw error;
    }

    return tx.pedido.update({
      where: { id: pedidoId },
      data: {
        intentosCodigoFallidos: 0,
        ...(regenerar && { codigoConfirmacion: generarCodigoEntrega() }),
      },
    });
  });

  emitPedidoActualizado(pedido);
  return pedido;
}

// ------------------- CONSULTAS -------------------

async function misEntregas(usuarioId) {
  const repartidor = await prisma.repartidor.findUnique({ where: { usuarioId } });
  if (!repartidor) {
    const error = new Error("No tienes un perfil de repartidor asociado");
    error.status = 404;
    throw error;
  }

  return prisma.pedido.findMany({
    where: { repartidorId: repartidor.id, estado: { not: "CANCELADO" } },
    include: {
      items: { include: INCLUDE_ITEMS_PEDIDO },
      pago: true,
      direccion: true,
      cliente: { select: { nombre: true, telefono: true } },
    },
    omit: { codigoConfirmacion: true }, // 🔒 el repartidor nunca ve el código
    orderBy: { createdAt: "desc" },
    take: 20,
  });
}

async function listarPedidosCliente(clienteId) {
  return prisma.pedido.findMany({
    where: { 
      clienteId,
      estado: { notIn: ["CANCELADO", "ENTREGADO"] } // Solo activos
    },
    include: { items: { include: INCLUDE_ITEMS_PEDIDO }, pago: true },
    orderBy: { createdAt: "desc" },
  });
}

async function listarTodos({ desde, hasta } = {}, solicitante) {
  const inicio = desde ? new Date(desde) : new Date();
  if (!desde) inicio.setUTCHours(0, 0, 0, 0);
  const fin = hasta ? new Date(hasta) : new Date(inicio.getTime() + 24 * 60 * 60 * 1000);

  const where = { createdAt: { gte: inicio, lt: fin } };
  if (["MOZO", "PERSONALIZADO"].includes(solicitante?.rol)) {
    const permisos = solicitante.permisos || [];
    const canalesPermitidos = Object.entries(PERMISOS_POR_CANAL)
      .filter(([, permiso]) => permisos.includes(permiso))
      .map(([canal]) => canal);
    const filtrosCanales = canalesPermitidos.map((canal) => {
      if (canal === "SALON") return { canal: "SALON", mesaId: { not: null } };
      if (canal === "PARA_LLEVAR") return { canal: "SALON", mesaId: null };
      return { canal: "DELIVERY" };
    });
    if (filtrosCanales.length) where.OR = filtrosCanales;
    else where.id = -1;
  }

  return prisma.pedido.findMany({
    where,
    include: {
      items: { include: INCLUDE_ITEMS_PEDIDO },
      pago: true,
      cliente: { select: { nombre: true, telefono: true } },
      mesa: { select: { numero: true } },
      atendidoPor: { select: { id: true, nombre: true, rol: true } },
      repartidor: { include: { usuario: { select: { nombre: true } } } },
      historialAtencion: { orderBy: { createdAt: "asc" } },
    },
    orderBy: { createdAt: "desc" },
  });
}

async function listarHistorial({ desde, hasta } = {}, solicitante) {
  const inicio = desde ? new Date(desde) : new Date();
  if (!desde) inicio.setUTCHours(0, 0, 0, 0);
  const fin = hasta ? new Date(hasta) : new Date(inicio.getTime() + 24 * 60 * 60 * 1000);
  const where = { createdAt: { gte: inicio, lt: fin } };

  if (solicitante?.rol === "REPARTIDOR") {
    const repartidor = await prisma.repartidor.findUnique({
      where: { usuarioId: solicitante.id },
      select: { id: true },
    });
    if (!repartidor) {
      const error = new Error("No tienes un perfil de repartidor asociado");
      error.status = 404;
      throw error;
    }
    where.repartidorId = repartidor.id;
  } else if (["MOZO", "PERSONALIZADO"].includes(solicitante?.rol)) {
    const permisos = solicitante.permisos || [];
    const canalesPermitidos = Object.entries(PERMISOS_POR_CANAL)
      .filter(([, permiso]) => permisos.includes(permiso))
      .map(([canal]) => canal);
    const filtrosCanales = canalesPermitidos.map((canal) => {
      if (canal === "SALON") return { canal: "SALON", mesaId: { not: null } };
      if (canal === "PARA_LLEVAR") return { canal: "SALON", mesaId: null };
      return { canal: "DELIVERY" };
    });

    where.AND = [
      {
        OR: [
          {
            historialAtencion: {
              some: {
                usuarioId: solicitante.id,
                accion: { in: ["REGISTRO", "CONTINUACION"] },
              },
            },
          },
          {
            atendidoPorId: solicitante.id,
            historialAtencion: {
              none: { accion: { in: ["REGISTRO", "CONTINUACION"] } },
            },
          },
        ],
      },
      filtrosCanales.length ? { OR: filtrosCanales } : { id: -1 },
    ];
  }

  return prisma.pedido.findMany({
    where,
    include: {
      items: { include: INCLUDE_ITEMS_PEDIDO },
      pago: true,
      cliente: { select: { nombre: true, telefono: true } },
      mesa: { select: { numero: true } },
      atendidoPor: { select: { id: true, nombre: true, rol: true } },
      repartidor: { include: { usuario: { select: { nombre: true } } } },
      historialAtencion: { orderBy: { createdAt: "asc" } },
    },
    // 🔒 el repartidor nunca ve el código
    ...(solicitante?.rol === "REPARTIDOR" && { omit: { codigoConfirmacion: true } }),
    orderBy: { createdAt: "desc" },
  });
}

async function auditarPedidos(filtros, solicitante) {
  const {
    desde,
    hasta,
    pagina,
    limite,
    busqueda,
    estado,
    canal,
    pago,
    iniciadoPor,
  } = filtros;
  const inicio = new Date(desde);
  const fin = new Date(hasta);
  const where = {
    createdAt: { gte: inicio, lt: fin },
    AND: [],
  };

  if (["MOZO", "PERSONALIZADO"].includes(solicitante?.rol)) {
    const permisos = solicitante.permisos || [];
    const canalesPermitidos = Object.entries(PERMISOS_POR_CANAL)
      .filter(([, permiso]) => permisos.includes(permiso))
      .map(([canalPermitido]) => canalPermitido);
    const filtrosCanales = canalesPermitidos.map((canalPermitido) => {
      if (canalPermitido === "SALON") return { canal: "SALON", mesaId: { not: null } };
      if (canalPermitido === "PARA_LLEVAR") return { canal: "SALON", mesaId: null };
      return { canal: "DELIVERY" };
    });
    where.AND.push(filtrosCanales.length ? { OR: filtrosCanales } : { id: -1 });
  }

  if (estado) where.estado = estado;
  if (canal === "SALON") where.AND.push({ canal: "SALON", mesaId: { not: null } });
  if (canal === "PARA_LLEVAR") where.AND.push({ canal: "SALON", mesaId: null });
  if (canal === "DELIVERY") where.canal = "DELIVERY";
  if (pago) {
    where.pago = { is: { estado: pago === "PAGADO" ? "pagado" : "pendiente" } };
  }
  if (iniciadoPor === "CLIENTE") {
    where.AND.push({
      historialAtencion: { none: { accion: "REGISTRO" } },
      atendidoPorId: null,
    });
  } else if (typeof iniciadoPor === "number") {
    where.AND.push({
      OR: [
        { historialAtencion: { some: { accion: "REGISTRO", usuarioId: iniciadoPor } } },
        {
          historialAtencion: { none: { accion: "REGISTRO" } },
          atendidoPorId: iniciadoPor,
        },
      ],
    });
  }
  if (busqueda) {
    where.AND.push({
      OR: [
        { codigo: { contains: busqueda, mode: "insensitive" } },
        { clienteNombre: { contains: busqueda, mode: "insensitive" } },
        { cliente: { nombre: { contains: busqueda, mode: "insensitive" } } },
      ],
    });
  }

  const [total, pedidos, iniciadores] = await prisma.$transaction([
    prisma.pedido.count({ where }),
    prisma.pedido.findMany({
      where,
      include: {
        items: { include: INCLUDE_ITEMS_PEDIDO },
        pago: true,
        cliente: { select: { nombre: true, telefono: true } },
        mesa: { select: { numero: true } },
        atendidoPor: { select: { id: true, nombre: true, rol: true } },
        repartidor: { include: { usuario: { select: { nombre: true } } } },
        historialAtencion: { orderBy: { createdAt: "asc" } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (pagina - 1) * limite,
      take: limite,
    }),
    prisma.usuario.findMany({
      where: solicitante?.rol === "ADMIN"
        ? { rol: { in: ["ADMIN", "MOZO", "PERSONALIZADO"] } }
        : { id: solicitante.id },
      select: { id: true, nombre: true, rol: true },
      orderBy: { nombre: "asc" },
    }),
  ]);

  return {
    pedidos,
    total,
    pagina,
    limite,
    totalPaginas: Math.ceil(total / limite),
    iniciadores,
  };
}

async function obtenerResumenPedidos({ desde, hasta } = {}) {
  const rango = {
    createdAt: {
      gte: desde ? new Date(desde) : new Date(0),
      lt: hasta ? new Date(hasta) : new Date(),
    },
  };
  const where = { ...rango, estado: { not: "CANCELADO" } };
  const wherePagados = {
    ...where,
    pago: { is: { estado: "pagado" } },
  };

  const [cantidad, facturacion, canales] = await prisma.$transaction([
    prisma.pedido.count({ where }),
    prisma.pedido.aggregate({ where: wherePagados, _sum: { total: true } }),
    prisma.pedido.groupBy({
      by: ["canal", "mesaId"],
      where,
      _count: { _all: true },
    }),
  ]);

  const resumenCanales = canales.reduce(
    (resumen, grupo) => {
      if (grupo.canal === "DELIVERY") resumen.delivery += grupo._count._all;
      else if (grupo.mesaId === null) resumen.paraLlevar += grupo._count._all;
      else resumen.salon += grupo._count._all;
      return resumen;
    },
    { salon: 0, paraLlevar: 0, delivery: 0 },
  );
  const totalFacturado = Number(facturacion._sum.total || 0);

  return {
    pedidosValidos: cantidad,
    totalFacturado,
    ticketPromedio: cantidad ? totalFacturado / cantidad : 0,
    canales: resumenCanales,
  };
}

async function obtenerRendimiento({ desde, hasta } = {}, solicitante) {
  const where = {
    createdAt: {
      gte: desde ? new Date(desde) : new Date(0),
      lt: hasta ? new Date(hasta) : new Date(),
    },
    usuarioRol: { in: ["ADMIN", "MOZO", "PERSONALIZADO"] },
  };
  if (solicitante.rol !== "ADMIN") {
    where.usuarioId = solicitante.id;
  }

  const eventos = await prisma.pedidoAtencion.findMany({
    where,
    select: {
      id: true,
      pedidoId: true,
      usuarioId: true,
      usuarioNombre: true,
      usuarioRol: true,
      accion: true,
      createdAt: true,
      pedido: {
        select: {
          codigo: true,
          canal: true,
          mesa: { select: { numero: true } },
          total: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const equipo = new Map();
  const actividad = [];
  const picos = new Map();
  const diaInicio = desde ? new Date(desde) : new Date(0);
  const diaFin = hasta ? new Date(hasta) : new Date();
  const usarHoras = diaFin.getTime() - diaInicio.getTime() <= 24 * 60 * 60 * 1000;

  for (const evento of eventos) {
    if (!evento.usuarioId && solicitante.rol !== "ADMIN") continue;
    const clavePersona = evento.usuarioId ?? `historial:${evento.usuarioRol}:${evento.usuarioNombre}`;
    let resumen = equipo.get(clavePersona);
    if (!resumen) {
      resumen = {
        id: evento.usuarioId ?? clavePersona,
        nombre: evento.usuarioNombre,
        rol: evento.usuarioRol,
        registrados: 0,
        continuados: 0,
        finalizados: 0,
        pedidosRegistro: new Set(),
        pedidosContinuados: new Set(),
        pedidosFinalizados: new Set(),
      };
      equipo.set(clavePersona, resumen);
    }

    if (evento.accion === "REGISTRO") resumen.pedidosRegistro.add(evento.pedidoId);
    if (evento.accion === "CONTINUACION") resumen.pedidosContinuados.add(evento.pedidoId);
    if (evento.accion === "FINALIZACION") resumen.pedidosFinalizados.add(evento.pedidoId);

    const partesHoraLima = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Lima",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(evento.createdAt));
    const partes = Object.fromEntries(partesHoraLima.map(({ type, value }) => [type, value]));
    const periodo = usarHoras
      ? `${partes.hour}:00`
      : `${partes.year}-${partes.month}-${partes.day}`;
    const pico = picos.get(periodo) || {
      periodo,
      actividad: 0,
      registrados: 0,
      continuados: 0,
      finalizados: 0,
    };
    pico.actividad += 1;
    if (evento.accion === "REGISTRO") pico.registrados += 1;
    if (evento.accion === "CONTINUACION") pico.continuados += 1;
    if (evento.accion === "FINALIZACION") pico.finalizados += 1;
    picos.set(periodo, pico);

    if (evento.usuarioId === solicitante.id) {
      actividad.push({
        id: evento.id,
        pedidoId: evento.pedidoId,
        codigo: evento.pedido.codigo,
        accion: evento.accion,
        fecha: evento.createdAt,
        canal: evento.pedido.canal,
        mesaNumero: evento.pedido.mesa?.numero ?? null,
        total: Number(evento.pedido.total),
      });
    }
  }

  const equipoResultado = [...equipo.values()].map((persona) => ({
    id: persona.id,
    nombre: persona.nombre,
    rol: persona.rol,
    registrados: persona.pedidosRegistro.size,
    continuados: persona.pedidosContinuados.size,
    finalizados: persona.pedidosFinalizados.size,
  }));
  const miRendimiento = equipoResultado.find((persona) => persona.id === solicitante.id) || {
    id: solicitante.id,
    nombre: "",
    rol: solicitante.rol,
    registrados: 0,
    continuados: 0,
    finalizados: 0,
  };

  return {
    propio: solicitante.rol !== "ADMIN",
    resumen: miRendimiento,
    equipo: solicitante.rol === "ADMIN"
      ? equipoResultado.sort((a, b) =>
          b.registrados + b.continuados + b.finalizados -
          (a.registrados + a.continuados + a.finalizados),
        )
      : [],
    picos: [...picos.values()].sort((a, b) => a.periodo.localeCompare(b.periodo)),
    actividad,
  };
}

async function cancelarPedido(pedidoId, solicitante) {
  const pedido = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM pedidos WHERE id = ${pedidoId} FOR UPDATE`;
    const actual = await tx.pedido.findUnique({ where: { id: pedidoId } });

    if (!actual) throw errorHttp("Pedido no encontrado", 404);
    if (actual.clienteId !== solicitante.id) throw errorHttp("Este pedido no es tuyo", 403);

    if (!["PENDIENTE_PAGO", "CONFIRMADO"].includes(actual.estado)) {
      throw errorHttp("El pedido ya está en preparación o en camino, no se puede cancelar.", 409);
    }

    return tx.pedido.update({
      where: { id: pedidoId },
      data: { estado: "CANCELADO" },
      include: INCLUDE_PEDIDO_COMPLETO,
    });
  });

  emitPedidoActualizado(pedido);
  void notificacionesService.notificarClienteEstado(pedido);

  return pedido;
}

async function cancelarPedido(pedidoId, solicitante) {
  const pedido = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM pedidos WHERE id = ${pedidoId} FOR UPDATE`;
    const actual = await tx.pedido.findUnique({ where: { id: pedidoId } });

    if (!actual) throw errorHttp("Pedido no encontrado", 404);
    if (actual.clienteId !== solicitante.id) throw errorHttp("Este pedido no es tuyo", 403);

    if (!["PENDIENTE_PAGO", "CONFIRMADO"].includes(actual.estado)) {
      throw errorHttp("El pedido ya está en preparación o en camino, no se puede cancelar.", 409);
    }

    return tx.pedido.update({
      where: { id: pedidoId },
      data: { estado: "CANCELADO" },
      include: INCLUDE_PEDIDO_COMPLETO,
    });
  });

  emitPedidoActualizado(pedido);
  void notificacionesService.notificarClienteEstado(pedido);

  return pedido;
}

async function obtenerPorId(id, solicitante) {
  let where = { id };

  if (solicitante.rol === "CLIENTE") {
    where.clienteId = solicitante.id;
  } else if (solicitante.rol === "REPARTIDOR") {
    const repartidor = await prisma.repartidor.findUnique({
      where: { usuarioId: solicitante.id },
      select: { id: true },
    });

    if (!repartidor) {
      const error = new Error("No tienes un perfil de repartidor asociado");
      error.status = 404;
      throw error;
    }

    where.repartidorId = repartidor.id;
  } else if (!["ADMIN", "MOZO", "PERSONALIZADO"].includes(solicitante.rol)) {
    const error = new Error("No tienes permiso para consultar este pedido");
    error.status = 403;
    throw error;
  }

  const pedido = await prisma.pedido.findUnique({
    where,
    include: {
      items: { include: INCLUDE_ITEMS_PEDIDO },
      pago: true,
      direccion: true,
      atendidoPor: { select: { id: true, nombre: true, rol: true } },
      historialAtencion: { orderBy: { createdAt: "asc" } },
    },
    // 🔒 el repartidor nunca ve el código
    ...(solicitante.rol === "REPARTIDOR" && { omit: { codigoConfirmacion: true } }),
  });

  if (!pedido) {
    const error = new Error("Pedido no encontrado");
    error.status = 404;
    throw error;
  }
  validarAccesoCanal(solicitante, pedido, "pedidos:ver");
  return pedido;
}

async function agregarItemsAPedido(pedidoId, items, solicitante) {
  const pedidoActualizado = await prisma.$transaction(async (tx) => {
    const pedido = await tx.pedido.findUnique({
      where: { id: pedidoId },
      include: { pago: true },
    });

    if (!pedido) {
      const error = new Error("Pedido no encontrado");
      error.status = 404;
      throw error;
    }

    validarAccesoCanal(solicitante, pedido, "pedidos:crear");

    if (["ENTREGADO", "CANCELADO"].includes(pedido.estado)) {
      const error = new Error("No se pueden agregar productos a un pedido ya finalizado o cancelado");
      error.status = 409;
      throw error;
    }

    let subtotalAdicional = 0;
    const itemsParaCrear = [];

    for (const item of items) {
      const filas = await tx.$queryRaw`
        SELECT pv.id, pv.precio, pv.tamano, pv.disponible AS variante_disponible, p.disponible AS producto_disponible
        FROM producto_variantes pv
        JOIN productos p ON p.id = pv."productoId"
        WHERE pv.id = ${item.productoVarianteId}
        FOR UPDATE
      `;
      const variante = filas[0];

      if (!variante) {
        const error = new Error(`La variante ${item.productoVarianteId} no existe`);
        error.status = 404;
        throw error;
      }

      if (!variante.variante_disponible || !variante.producto_disponible) {
        const error = new Error("Uno de los productos elegidos ya no está disponible");
        error.status = 409;
        throw error;
      }

      let precioUnitario = Number(variante.precio);
      const agregadosParaCrear = [];

      if (item.agregados && item.agregados.length > 0) {
        for (const ag of item.agregados) {
          const agregado = await tx.agregado.findUnique({
            where: { id: ag.agregadoId },
            include: { precios: { where: { tamano: variante.tamano } } },
          });

          if (!agregado || !agregado.disponible) {
            const error = new Error("Uno de los agregados elegidos ya no está disponible");
            error.status = 409;
            throw error;
          }

          const precioAgregado = agregado.precios[0];
          if (!precioAgregado) {
            const error = new Error(`El agregado "${agregado.nombre}" no tiene precio para el tamaño "${variante.tamano}"`);
            error.status = 400;
            throw error;
          }

          const precioAg = Number(precioAgregado.precio);
          precioUnitario += precioAg;
          agregadosParaCrear.push({ agregadoId: agregado.id, precioUnitario: precioAg });
        }
      }

      subtotalAdicional += precioUnitario * item.cantidad;

      itemsParaCrear.push({
        pedidoId,
        productoVarianteId: item.productoVarianteId,
        cantidad: item.cantidad,
        precioUnitario,
        notas: item.notas,
        agregados: agregadosParaCrear.length > 0 ? { create: agregadosParaCrear } : undefined,
      });
    }

    for (const itemCrear of itemsParaCrear) {
      await tx.pedidoItem.create({ data: itemCrear });
    }

    const nuevoSubtotal = Number(pedido.subtotal) + subtotalAdicional;
    const nuevoTotal = Number(pedido.total) + subtotalAdicional;

    if (pedido.pago) {
      await tx.pago.update({
        where: { pedidoId },
        data: { monto: nuevoTotal },
      });
    }

    const actualizacion = {
      subtotal: nuevoSubtotal,
      total: nuevoTotal,
    };
    if (["ADMIN", "MOZO", "PERSONALIZADO"].includes(solicitante?.rol)) {
      const usuarioAtencion = await tx.usuario.findUnique({
        where: { id: solicitante.id },
        select: { nombre: true, rol: true },
      });
      if (!usuarioAtencion) {
        const error = new Error("El usuario que continúa el pedido ya no existe");
        error.status = 401;
        throw error;
      }

      actualizacion.atendidoPorId = solicitante.id;
      await tx.pedidoAtencion.create({
        data: {
          pedidoId,
          usuarioId: solicitante.id,
          usuarioNombre: usuarioAtencion.nombre,
          usuarioRol: usuarioAtencion.rol,
          accion: "CONTINUACION",
        },
      });
    }

    return tx.pedido.update({
      where: { id: pedidoId },
      data: actualizacion,
      include: {
        items: { include: INCLUDE_ITEMS_PEDIDO },
        pago: true,
        mesa: true,
        atendidoPor: { select: { id: true, nombre: true, rol: true } },
        cliente: { select: { nombre: true, telefono: true } },
        historialAtencion: { orderBy: { createdAt: "asc" } },
      },
    });
  });

  emitPedidoActualizado(pedidoActualizado);
  return pedidoActualizado;
}

module.exports = {
  crearPedido,
  confirmarPago,
  actualizarEstado,
  subirComprobante,
  obtenerComprobante,
  rechazarComprobante,
  asignarRepartidor,
  sugerirRepartidores,
  autoAsignarPedido,
  autoAsignarPendientes, // 👈 llamarla desde repartidores cuando alguien se pone disponible
  listarSinRepartidor,
  liberarRepartidor,
  entregarPedidoConCodigo,
  resetearCodigoEntrega,
  misEntregas,
  listarPedidosCliente,
  listarTodos,
  listarHistorial,
  auditarPedidos,
  obtenerResumenPedidos,
  obtenerRendimiento,
  cancelarPedido,
  obtenerPorId,
  agregarItemsAPedido,
};