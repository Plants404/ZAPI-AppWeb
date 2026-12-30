'use strict';

const LARGO_MINIMO_CLAVE = 32;

/* La clave que comparten la tienda y SIGEA. Vacía si falta o es demasiado
   corta: en los dos casos la conexión no existe. */
function claveDeSigea() {
    const clave = (process.env.INTEGRACION_SIGEA_CLAVE || '').trim();
    return clave.length < LARGO_MINIMO_CLAVE ? '' : clave;
}

/* Con la conexión encendida, el stock se maneja en SIGEA. Sin la clave SIGEA no
   puede entrar, tampoco para desconectarse: el panel recupera el stock. */
async function stockEnSigea(db) {
    if (!claveDeSigea()) return false;
    const estado = await db.collection('integracion').findOne({ _id: 'sigea' });
    return !!(estado && estado.encendida);
}

module.exports = { LARGO_MINIMO_CLAVE, claveDeSigea, stockEnSigea };
