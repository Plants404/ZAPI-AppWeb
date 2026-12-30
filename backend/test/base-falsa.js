'use strict';

/* Base en memoria para las pruebas de la conexión con SIGEA. Reproduce de MongoDB
   lo que esas rutas usan. Un operador que no conoce da error, para que una prueba no
   pase por casualidad. Devuelve copias: cambiar lo leído no cambia lo guardado. */

const { limitesDe } = require('./limites-falsos.js');

const copiar = valor => structuredClone(valor);
const comparable = valor => (valor instanceof Date ? valor.getTime() : valor);
const falta = valor => valor === undefined || valor === null;
/* Como MongoDB: null también coincide con un campo que no está. */
const igual = (a, b) => (falta(b) ? falta(a) : comparable(a) === comparable(b));

const OPERADORES = {
    $in: (actual, lista) => lista.some(valor => igual(actual, valor)),
    $ne: (actual, valor) => !igual(actual, valor),
    $gt: (actual, valor) => !falta(actual) && comparable(actual) > comparable(valor),
    $gte: (actual, valor) => !falta(actual) && comparable(actual) >= comparable(valor)
};

function esCondicion(valor) {
    return valor && typeof valor === 'object' && !(valor instanceof Date)
        && Object.keys(valor).some(clave => clave.startsWith('$'));
}

function coincide(documento, filtro) {
    return Object.entries(filtro).every(([campo, valor]) => {
        if (campo === '$or') return valor.some(opcion => coincide(documento, opcion));
        if (campo.startsWith('$')) throw new Error('Filtro no reproducido: ' + campo);
        if (!esCondicion(valor)) return igual(documento[campo], valor);
        return Object.entries(valor).every(([operador, dato]) => {
            if (!OPERADORES[operador]) throw new Error('Filtro no reproducido: ' + operador);
            return OPERADORES[operador](documento[campo], dato);
        });
    });
}

function actualizar(documento, cambios) {
    for (const [operador, campos] of Object.entries(cambios)) {
        for (const [campo, valor] of Object.entries(campos)) {
            if (operador === '$set') documento[campo] = copiar(valor);
            else if (operador === '$inc') {
                /* Como MongoDB: si falta, empieza en 0; si no es un número, falla. */
                if (campo in documento && typeof documento[campo] !== 'number') {
                    throw new Error('No se puede sumar a un valor que no es un número: ' + campo);
                }
                documento[campo] = (documento[campo] || 0) + valor;
            }
            else if (operador === '$push') documento[campo] = [...(documento[campo] || []), copiar(valor)];
            else throw new Error('Cambio no reproducido: ' + operador);
        }
    }
}

function proyectar(documento, projection) {
    if (!projection) return copiar(documento);
    const campos = Object.keys(projection).filter(campo => projection[campo] === 1);
    return copiar(Object.fromEntries(campos.filter(c => c in documento).map(c => [c, documento[c]])));
}

function crearColeccion(documentos) {
    const buscar = filtro => documentos.find(documento => coincide(documento, filtro || {}));

    function cambiar(filtro, cambios, { upsert = false } = {}) {
        let documento = buscar(filtro);
        if (!documento && upsert) {
            documento = { ...filtro };
            documentos.push(documento);
        }
        if (documento) actualizar(documento, cambios);
        return documento;
    }

    return {
        async insertOne(documento) {
            documentos.push(copiar(documento));
            return { insertedId: documento._id };
        },
        async findOne(filtro, { projection } = {}) {
            const documento = buscar(filtro);
            return documento ? proyectar(documento, projection) : null;
        },
        async findOneAndUpdate(filtro, cambios, { returnDocument = 'before', ...opciones } = {}) {
            const encontrado = buscar(filtro);
            const antes = encontrado ? copiar(encontrado) : null;
            const documento = cambiar(filtro, cambios, opciones);
            if (returnDocument === 'before') return antes;
            return documento ? copiar(documento) : null;
        },
        async updateOne(filtro, cambios, opciones) {
            const documento = cambiar(filtro, cambios, opciones);
            return { matchedCount: documento ? 1 : 0 };
        },
        async countDocuments(filtro) {
            return documentos.filter(documento => coincide(documento, filtro || {})).length;
        },
        find(filtro, { projection } = {}) {
            let elegidos = documentos.filter(documento => coincide(documento, filtro || {}));
            return {
                sort(orden) {
                    elegidos = [...elegidos].sort((a, b) => {
                        for (const [campo, sentido] of Object.entries(orden)) {
                            const x = comparable(a[campo]);
                            const y = comparable(b[campo]);
                            if (x !== y) return (x > y ? 1 : -1) * sentido;
                        }
                        return 0;
                    });
                    return this;
                },
                limit(cantidad) { elegidos = elegidos.slice(0, cantidad); return this; },
                async toArray() { return elegidos.map(documento => proyectar(documento, projection)); }
            };
        }
    };
}

function crearBaseFalsa(inicial = {}) {
    const colecciones = { products: [], orders: [], sessions: [], auditoria: [], ...inicial };
    return {
        colecciones,
        async command() { return { ok: 1 }; },
        collection(nombre) {
            if (nombre === 'limites') return limitesDe(this);
            colecciones[nombre] = colecciones[nombre] || [];
            return crearColeccion(colecciones[nombre]);
        }
    };
}

module.exports = { crearBaseFalsa };
