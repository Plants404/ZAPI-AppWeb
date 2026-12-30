'use strict';

/* Con la conexión encendida, el stock se maneja en SIGEA. */
async function stockEnSigea(db) {
    const estado = await db.collection('integracion').findOne({ _id: 'sigea' });
    return !!(estado && estado.encendida);
}

module.exports = { stockEnSigea };
