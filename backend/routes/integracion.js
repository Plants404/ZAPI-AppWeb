'use strict';

/* Entrada para SIGEA, el sistema interno de ZAPI. SIGEA siempre llama; la
   tienda nunca lo llama. Lee pedidos y productos, y envía variaciones de stock.
   Las respuestas están acordadas en test/ejemplos-tienda.json, que SIGEA
   también prueba: si cambian acá, tienen que cambiar allá.
   Los datos de los clientes no salen por esta entrada. */

const express = require('express');
const { HttpError } = require('../lib/http-error.js');
const { registrarAuditoria } = require('../lib/auditoria.js');
const { tieneClave } = require('../lib/clave-servicio.js');
const { verificarLimite } = require('../lib/limiter.js');

const LARGO_MINIMO_CLAVE = 32;
const POR_PAGINA = 200;
const ABIERTOS = ['pendiente', 'confirmado'];
const AUTOR = { id: 'sigea', email: '', rol: 'sistema' };

const CAMPOS_PEDIDO = {
    _id: 0, id: 1, fecha: 1, cambiadoEn: 1, canal: 1, estado: 1, historial: 1, lineas: 1, envio: 1
};
const CAMPOS_PRODUCTO = {
    _id: 0, id: 1, nombre: 1, active: 1, stock: 1, sigeaNumero: 1, sigeaUltimaId: 1
};

function claveConfigurada() {
    const clave = (process.env.INTEGRACION_SIGEA_CLAVE || '').trim();
    if (clave && clave.length < LARGO_MINIMO_CLAVE) {
        console.error(`INTEGRACION_SIGEA_CLAVE necesita ${LARGO_MINIMO_CLAVE} caracteres o más: la entrada queda cerrada.`);
        return '';
    }
    return clave;
}

/* Una fecha dañada sale como null: SIGEA muestra ese pedido aparte y sigue con los demás. */
function momento(valor) {
    const fecha = new Date(valor || NaN);
    return Number.isNaN(fecha.getTime()) ? null : fecha.toISOString();
}

const conDosDecimales = valor => (typeof valor === 'number' ? Number(valor.toFixed(2)) : valor);

function pedidoParaSigea(pedido) {
    const historial = Array.isArray(pedido.historial) ? pedido.historial : [];
    const ultimo = historial[historial.length - 1];
    return {
        id: pedido.id,
        fecha: momento(pedido.fecha),
        canal: pedido.canal || 'web',
        estado: pedido.estado,
        /* Los pedidos anteriores a esta entrada no tienen `cambiadoEn`. */
        estadoDesde: momento(pedido.cambiadoEn || (ultimo && ultimo.fecha) || pedido.fecha),
        lineas: (Array.isArray(pedido.lineas) ? pedido.lineas : []).map(linea => ({
            producto: linea.id,
            nombre: linea.nombre,
            cantidad: linea.cantidad,
            precio: conDosDecimales(linea.precio)
        })),
        envio: pedido.envio === undefined ? null : conDosDecimales(pedido.envio)
    };
}

function productoParaSigea(producto) {
    return {
        id: producto.id,
        nombre: producto.nombre,
        activo: !!producto.active,
        stock: producto.stock || 0,
        numero: producto.sigeaNumero || 0,
        ultimaId: producto.sigeaUltimaId || null
    };
}

function leerFecha(texto) {
    const fecha = typeof texto === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(texto) ? new Date(texto) : null;
    if (!fecha || Number.isNaN(fecha.getTime())) throw new HttpError(400, 'La fecha no es válida.');
    return fecha;
}

/* Cada página sigue después del último pedido de la anterior. Contar cuántos
   saltear perdería pedidos si alguno cambia mientras se leen las páginas. */
function armarConsulta({ abiertos, desde, siguiente }) {
    if (siguiente !== undefined && (typeof siguiente !== 'string' || !siguiente)) {
        throw new HttpError(400, 'La página no es válida.');
    }
    if (abiertos === '1' && desde === undefined) {
        return {
            filtro: { estado: { $in: ABIERTOS }, ...(siguiente && { id: { $gt: siguiente } }) },
            orden: { id: 1 },
            marca: ({ id }) => id
        };
    }
    if (abiertos !== undefined || desde === undefined) throw new HttpError(400, 'La consulta no es válida.');

    let filtro = { cambiadoEn: { $gte: leerFecha(desde) } };
    if (siguiente) {
        const corte = siguiente.indexOf('_');
        const fecha = leerFecha(siguiente.slice(0, Math.max(0, corte)));
        filtro = { $or: [{ cambiadoEn: { $gt: fecha } }, { cambiadoEn: fecha, id: { $gt: siguiente.slice(corte + 1) } }] };
    }
    return {
        filtro,
        orden: { cambiadoEn: 1, id: 1 },
        marca: ({ cambiadoEn, id }) => `${cambiadoEn.toISOString()}_${id}`
    };
}

function validarVariacion(cuerpo) {
    const { producto, numero, id, cantidad } = cuerpo || {};
    if (!Number.isSafeInteger(producto) || !Number.isSafeInteger(numero) || numero < 1
        || typeof id !== 'string' || !id || id.length > 100
        || !Number.isSafeInteger(cantidad) || cantidad === 0) {
        throw new HttpError(400, 'La variación no es válida.');
    }
    return { producto, numero, id, cantidad };
}

function crearRouter(getDatabase) {
    const router = express.Router();
    const clave = claveConfigurada();

    router.use(async (req, res, next) => {
        if (!clave) throw new HttpError(404, 'Ruta de API no encontrada.');
        const { permitido, retryAfter } = await verificarLimite(getDatabase(), 'integracion', req.ip);
        if (!permitido) {
            res.set('Retry-After', String(retryAfter));
            throw new HttpError(429, 'Demasiadas solicitudes. Intentá de nuevo más tarde.');
        }
        if (!tieneClave(req, clave)) throw new HttpError(401, 'No autorizado.');
        next();
    });

    router.get('/pedidos', async (req, res) => {
        /* Antes de leer: lo que cambie durante la lectura entra en la próxima consulta. */
        const ahora = new Date();
        const { filtro, orden, marca } = armarConsulta(req.query);
        const leidos = await getDatabase().collection('orders')
            .find({ ...filtro, ejemplo: { $ne: true } }, { projection: CAMPOS_PEDIDO })
            .sort(orden)
            .limit(POR_PAGINA + 1)
            .toArray();
        const pagina = leidos.slice(0, POR_PAGINA);

        res.json({
            ahora: ahora.toISOString(),
            pedidos: pagina.map(pedidoParaSigea),
            siguiente: leidos.length > POR_PAGINA ? marca(pagina[POR_PAGINA - 1]) : null
        });
    });

    router.get('/productos', async (req, res) => {
        const productos = await getDatabase().collection('products')
            .find({}, { projection: CAMPOS_PRODUCTO })
            .sort({ id: 1 })
            .toArray();
        res.json({ productos: productos.map(productoParaSigea) });
    });

    /* Van numeradas por producto. Se aplica solo la que sigue, en una única
       operación, así una repetida o dos a la vez nunca suman dos veces. */
    router.post('/variaciones', async (req, res) => {
        const db = getDatabase();
        const { producto, numero, id, cantidad } = validarVariacion(req.body);
        const productos = db.collection('products');

        const cambiado = await productos.findOneAndUpdate(
            { id: producto, sigeaNumero: numero === 1 ? { $in: [0, null] } : numero - 1 },
            { $inc: { stock: cantidad }, $set: { sigeaNumero: numero, sigeaUltimaId: id } },
            { returnDocument: 'after' }
        );
        if (cambiado) {
            await registrarAuditoria(db, AUTOR, 'sigea.stock',
                { stock: cambiado.stock - cantidad }, { stock: cambiado.stock },
                `SIGEA cambió el stock de ${cambiado.nombre}: ${cantidad > 0 ? '+' : ''}${cantidad}`);
            res.json({ aplicada: true, stock: cambiado.stock });
            return;
        }

        const actual = await productos.findOne({ id: producto }, { projection: CAMPOS_PRODUCTO });
        if (!actual) {
            res.status(404).json({ codigo: 'NO_EXISTE' });
            return;
        }
        const { stock, numero: ultimo, ultimaId } = productoParaSigea(actual);
        if (ultimo === numero && ultimaId === id) {
            res.json({ aplicada: false, stock });
            return;
        }
        res.status(409).json({ codigo: 'NUMERO_INESPERADO', numero: ultimo });
    });

    /* Encendida, el stock se maneja en SIGEA y el panel no lo puede cambiar. */
    router.post('/estado', async (req, res) => {
        const db = getDatabase();
        const { encendida } = req.body || {};
        if (typeof encendida !== 'boolean') throw new HttpError(400, 'El estado no es válido.');

        const antes = await db.collection('integracion').findOneAndUpdate(
            { _id: 'sigea' },
            { $set: { encendida, actualizadoEn: new Date() } },
            { upsert: true, returnDocument: 'before' }
        );
        if (!!(antes && antes.encendida) !== encendida) {
            await registrarAuditoria(db, AUTOR, encendida ? 'sigea.encender' : 'sigea.apagar', null, { encendida },
                encendida ? 'El stock pasa a manejarse en SIGEA' : 'El stock vuelve a manejarse en este panel');
        }
        res.json({ encendida });
    });

    return router;
}

module.exports = { crearRouter };
