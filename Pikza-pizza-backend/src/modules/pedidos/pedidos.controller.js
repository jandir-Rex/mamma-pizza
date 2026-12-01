// src/modules/pedidos/pedidos.controller.js
const {
  crearPedidoSchema,
  agregarItemsSchema,
  confirmarPagoSchema,
  actualizarEstadoSchema,
  entregarConCodigoSchema,
  resetearCodigoSchema,
  subirComprobanteSchema,
  rechazarComprobanteSchema,
  listarPedidosQuerySchema,
  auditarPedidosQuerySchema,
} = require("./pedidos.validation");
const pedidosService = require("./pedidos.service");
const pagosService = require("../pagos/pagos.service"); // 👈 NUEVO

function manejarZodError(err, res, next) {
  if (err.name === "ZodError") {
    return res.status(400).json({ error: err.issues[0].message });
  }
  next(err);
}

async function crearPedido(req, res, next) {
  try {
    const datos = crearPedidoSchema.parse(req.body);
    const pedido = await pedidosService.crearPedido(req.usuario.id, req.usuario.rol, datos, req.usuario);
    res.status(201).json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function agregarItems(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { items } = agregarItemsSchema.parse(req.body);
    const pedido = await pedidosService.agregarItemsAPedido(id, items, req.usuario);
    res.json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function confirmarPago(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { metodo } = confirmarPagoSchema.parse(req.body);
    const pedido = await pedidosService.confirmarPago(id, metodo, req.usuario);
    res.json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function actualizarEstado(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { estado } = actualizarEstadoSchema.parse(req.body);
    const pedido = await pedidosService.actualizarEstado(id, estado, req.usuario);
    res.json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function asignarRepartidor(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { repartidorId } = req.body;
    const pedido = await pedidosService.asignarRepartidor(id, Number(repartidorId));
    res.json(pedido);
  } catch (err) {
    next(err);
  }
}

// GET /:id/sugerir-repartidores -> top 3 candidatos
async function sugerirRepartidores(req, res, next) {
  try {
    const id = Number(req.params.id);
    const sugerencia = await pedidosService.sugerirRepartidores(id);
    res.json(sugerencia);
  } catch (err) {
    next(err);
  }
}

// GET /sin-repartidor -> pedidos delivery que siguen "al aire"
async function listarSinRepartidor(req, res, next) {
  try {
    const pedidos = await pedidosService.listarSinRepartidor();
    res.json(pedidos);
  } catch (err) {
    next(err);
  }
}

// PATCH /:id/liberar-repartidor
async function liberarRepartidor(req, res, next) {
  try {
    const id = Number(req.params.id);
    const pedido = await pedidosService.liberarRepartidor(id, req.usuario);
    res.json(pedido);
  } catch (err) {
    next(err);
  }
}

// PATCH /:id/entregar  { codigo: "1234" }
async function entregarConCodigo(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { codigo } = entregarConCodigoSchema.parse(req.body);
    const pedido = await pedidosService.entregarPedidoConCodigo(id, codigo, req.usuario);
    res.json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

// PATCH /:id/resetear-codigo  { regenerar?: boolean }
async function resetearCodigoEntrega(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { regenerar } = resetearCodigoSchema.parse(req.body ?? {});
    const pedido = await pedidosService.resetearCodigoEntrega(id, { regenerar }, req.usuario);
    res.json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

// POST /:id/comprobante  (multipart: imagen + yapeNombre)
async function subirComprobante(req, res, next) {
  try {
    const id = Number(req.params.id);
    const { yapeNombre } = subirComprobanteSchema.parse(req.body ?? {});
    const pedido = await pedidosService.subirComprobante(id, { archivo: req.file, yapeNombre }, req.usuario);
    res.status(201).json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

// GET /:id/comprobante -> devuelve la imagen
async function verComprobante(req, res, next) {
  try {
    const { mime, datos } = await pedidosService.obtenerComprobante(Number(req.params.id), req.usuario);
    res.set("Content-Type", mime);
    res.set("Cache-Control", "private, max-age=300");
    res.send(Buffer.from(datos));
  } catch (err) {
    next(err);
  }
}

// PATCH /:id/rechazar-comprobante  { motivo }
async function rechazarComprobante(req, res, next) {
  try {
    const { motivo } = rechazarComprobanteSchema.parse(req.body ?? {});
    const pedido = await pedidosService.rechazarComprobante(Number(req.params.id), motivo, req.usuario);
    res.json(pedido);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

// GET /config-pago -> a dónde yapear (número, titular y URL del QR)
// 👈 CAMBIADO: antes leía solo del .env, ahora lee lo que guardas en el panel
async function configPago(req, res, next) {
  try {
    res.json(await pagosService.configPublica(req));
  } catch (err) {
    next(err);
  }
}

async function misEntregas(req, res, next) {
  try {
    const entregas = await pedidosService.misEntregas(req.usuario.id);
    res.json(entregas);
  } catch (err) {
    next(err);
  }
}

async function misPedidos(req, res, next) {
  try {
    const pedidos = await pedidosService.listarPedidosCliente(req.usuario.id);
    res.json(pedidos);
  } catch (err) {
    next(err);
  }
}

async function listarTodos(req, res, next) {
  try {
    const rango = listarPedidosQuerySchema.parse(req.query);
    const pedidos = await pedidosService.listarTodos(rango, req.usuario);
    res.json(pedidos);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function listarHistorial(req, res, next) {
  try {
    const rango = listarPedidosQuerySchema.parse(req.query);
    const pedidos = await pedidosService.listarHistorial(rango, req.usuario);
    res.json(pedidos);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function auditarPedidos(req, res, next) {
  try {
    const filtros = auditarPedidosQuerySchema.parse(req.query);
    const resultado = await pedidosService.auditarPedidos(filtros, req.usuario);
    res.json(resultado);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function obtenerResumenPedidos(req, res, next) {
  try {
    const rango = listarPedidosQuerySchema.parse(req.query);
    const resumen = await pedidosService.obtenerResumenPedidos(rango);
    res.json(resumen);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function obtenerRendimiento(req, res, next) {
  try {
    const rango = listarPedidosQuerySchema.parse(req.query);
    const rendimiento = await pedidosService.obtenerRendimiento(rango, req.usuario);
    res.json(rendimiento);
  } catch (err) {
    manejarZodError(err, res, next);
  }
}

async function cancelarPedido(req, res, next) {
  try {
    const id = Number(req.params.id);
    const pedido = await pedidosService.cancelarPedido(id, req.usuario);
    res.json(pedido);
  } catch (err) {
    next(err);
  }
}

async function cancelarPedido(req, res, next) {
  try {
    const id = Number(req.params.id);
    const pedido = await pedidosService.cancelarPedido(id, req.usuario);
    res.json(pedido);
  } catch (err) {
    next(err);
  }
}

async function obtenerPorId(req, res, next) {
  try {
    const id = Number(req.params.id);
    const pedido = await pedidosService.obtenerPorId(id, req.usuario);
    res.json(pedido);
  } catch (err) {
    next(err);
  }
}

module.exports = {
  crearPedido,
  agregarItems,
  confirmarPago,
  actualizarEstado,
  asignarRepartidor,
  sugerirRepartidores,
  listarSinRepartidor,
  liberarRepartidor,
  entregarConCodigo,
  resetearCodigoEntrega,
  subirComprobante,
  verComprobante,
  rechazarComprobante,
  configPago,
  misEntregas,
  misPedidos,
  listarTodos,
  listarHistorial,
  auditarPedidos,
  obtenerResumenPedidos,
  obtenerRendimiento,
  cancelarPedido,
  obtenerPorId,
};