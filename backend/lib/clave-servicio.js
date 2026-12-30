'use strict';

/* Claves de otros sistemas: `Authorization: Bearer <clave>`, comparada en
   tiempo constante para que la demora no diga cuánto se acertó. */

const { timingSafeEqual } = require('node:crypto');

const PREFIJO = 'Bearer ';

function tieneClave(req, clave) {
    const autorizacion = req.get('Authorization') || '';
    if (!autorizacion.startsWith(PREFIJO)) return false;
    const recibida = Buffer.from(autorizacion.slice(PREFIJO.length));
    const esperada = Buffer.from(clave);
    return recibida.length === esperada.length && timingSafeEqual(recibida, esperada);
}

module.exports = { tieneClave };
