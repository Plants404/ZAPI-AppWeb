'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { crearApp } = require('../app.js');
const { INDICES } = require('../indices.js');
const { crearBaseFalsa } = require('./base-falsa.js');
const ejemplos = require('./ejemplos-tienda.json');

const CLAVE = 'clave-ficticia-de-prueba-0123456789';
const PERSONA = {
    nombre: 'Ana Reservada', telefono: '098 765 432', email: 'reservada@example.test',
    zona: 'Zona Reservada', notas: 'Nota reservada'
};
const HORA = 60 * 60 * 1000;

function producto(id, cambios = {}) {
    return { id, slug: `p-${id}`, nombre: `Producto ${id}`, precioBase: 100, stock: 10, active: true, ...cambios };
}

function pedido(id, cambios = {}) {
    const fecha = new Date(Date.now() - 5 * HORA);
    return {
        id, fecha, cambiadoEn: fecha, estado: 'pendiente', canal: 'web', cliente: PERSONA,
        lineas: [{ id: 1, slug: 'p-1', nombre: 'Producto 1', precio: 100, cantidad: 2 }],
        subtotal: 200, envio: null, total: 200,
        historial: [{ estado: 'pendiente', fecha, usuario: 'u-reservado', email: PERSONA.email, resumen: '' }],
        ...cambios
    };
}

async function iniciar(t, inicial = {}, clave = CLAVE) {
    const anterior = process.env.INTEGRACION_SIGEA_CLAVE;
    if (clave === null) delete process.env.INTEGRACION_SIGEA_CLAVE;
    else process.env.INTEGRACION_SIGEA_CLAVE = clave;
    const base = crearBaseFalsa({
        sessions: [{
            _id: 'adm', userId: 'u1', email: 'admin@example.test', rol: 'admin', nombre: 'Admin',
            expiresAt: new Date(Date.now() + HORA)
        }],
        ...inicial
    });
    const app = await crearApp({ getDatabase: () => base });
    const server = http.createServer(app);
    await new Promise(listo => server.listen(0, '127.0.0.1', listo));
    t.after(() => {
        server.close();
        if (anterior === undefined) delete process.env.INTEGRACION_SIGEA_CLAVE;
        else process.env.INTEGRACION_SIGEA_CLAVE = anterior;
    });
    const url = `http://127.0.0.1:${server.address().port}`;

    async function pedir(ruta, { cuerpo, metodo, headers } = {}) {
        const respuesta = await fetch(url + ruta, {
            method: metodo || (cuerpo === undefined ? 'GET' : 'POST'),
            headers: { 'Content-Type': 'application/json', ...headers },
            ...(cuerpo !== undefined && { body: JSON.stringify(cuerpo) })
        });
        const texto = await respuesta.text();
        return { estado: respuesta.status, texto, datos: JSON.parse(texto), headers: respuesta.headers };
    }
    return {
        base: base.colecciones,
        sigea: (ruta, cuerpo) => pedir('/api/integracion' + ruta, {
            cuerpo, headers: { Authorization: `Bearer ${CLAVE}` }
        }),
        conClave: (authorization, ruta = '/productos') => pedir('/api/integracion' + ruta, {
            headers: authorization === undefined ? {} : { Authorization: authorization }
        }),
        panel: (ruta, metodo, cuerpo) => pedir('/api/admin' + ruta, {
            metodo, cuerpo, headers: { Cookie: 'sessionId=adm' }
        })
    };
}

const ids = respuesta => respuesta.datos.pedidos.map(({ id }) => id);

/* ---------- La clave ---------- */

test('sin clave o con una equivocada responde 401 y no entrega nada', async t => {
    const { conClave } = await iniciar(t, { products: [producto(1)] });
    for (const mala of [undefined, '', 'Bearer', 'Bearer ', `Basic ${CLAVE}`, `Bearer ${CLAVE}x`, `Bearer ${'x'.repeat(CLAVE.length)}`]) {
        const respuesta = await conClave(mala);
        assert.equal(respuesta.estado, 401, String(mala));
        assert.doesNotMatch(respuesta.texto, /Producto/);
    }
});

test('sin configurar, la entrada no existe', async t => {
    const { sigea, conClave } = await iniciar(t, {}, null);
    assert.equal((await sigea('/productos')).estado, 404);
    assert.equal((await conClave('Bearer undefined')).estado, 404);
});

test('una clave configurada demasiado corta deja la entrada cerrada', async t => {
    const { conClave } = await iniciar(t, {}, 'corta');
    assert.equal((await conClave('Bearer corta')).estado, 404);
});

test('la sesión del panel no sirve como clave, y nada se guarda en cachés', async t => {
    const { panel, sigea } = await iniciar(t);
    assert.equal((await panel('/../integracion/productos', 'GET')).estado, 401);
    assert.equal((await sigea('/productos')).headers.get('cache-control'), 'no-store');
});

test('tiene su propio límite de uso, que alcanza para una carga completa', async t => {
    const { conClave, sigea } = await iniciar(t);
    /* Quien prueba claves al azar no le gasta el límite a SIGEA. */
    for (let i = 0; i < 20; i++) assert.equal((await conClave('Bearer mala')).estado, 401);
    const estados = new Set();
    for (let i = 0; i < 600; i++) estados.add((await sigea('/productos')).estado);
    assert.deepEqual([...estados], [200]);
    const cortada = await sigea('/productos');
    assert.equal(cortada.estado, 429);
    assert.ok(Number(cortada.headers.get('retry-after')) > 0);
});

/* ---------- Pedidos ---------- */

test('los pedidos tienen exactamente la forma acordada', async t => {
    const guardados = ejemplos.pedidos.pedidos.map(({ id, fecha, canal, estado, estadoDesde, lineas, envio }) => pedido(id, {
        fecha: new Date(fecha), canal, estado, cambiadoEn: new Date(estadoDesde), envio,
        lineas: lineas.map(({ producto: codigo, nombre, cantidad, precio }) => ({ id: codigo, slug: 'x', nombre, cantidad, precio }))
    }));
    const { sigea } = await iniciar(t, { orders: guardados });
    const { estado, datos } = await sigea('/pedidos?abiertos=1');
    assert.equal(estado, 200);
    const porId = (a, b) => (a.id < b.id ? -1 : 1);
    assert.deepEqual(datos.pedidos.sort(porId), [...ejemplos.pedidos.pedidos].sort(porId));
    assert.equal(datos.siguiente, null);
    assert.deepEqual(Object.keys(datos).sort(), Object.keys(ejemplos.pedidos).sort());
    assert.ok(Math.abs(new Date(datos.ahora) - Date.now()) < 5000);
});

test('ninguna respuesta incluye datos de clientes', async t => {
    const { sigea } = await iniciar(t, { products: [producto(1)], orders: [pedido('A'), pedido('B', { estado: 'entregado' })] });
    const respuestas = [
        await sigea('/pedidos?abiertos=1'),
        await sigea('/pedidos?desde=2020-01-01T00:00:00.000Z'),
        await sigea('/productos'),
        await sigea('/variaciones', { producto: 1, numero: 1, id: 'v1', cantidad: 1 }),
        await sigea('/estado', { encendida: true })
    ];
    for (const { estado, texto } of respuestas) {
        assert.equal(estado, 200);
        for (const dato of [...Object.values(PERSONA), 'u-reservado', 'cliente']) {
            assert.ok(!texto.includes(dato), dato);
        }
    }
});

test('abiertos trae los pendientes y confirmados, también los de antes de este cambio', async t => {
    const fecha = new Date('2026-05-01T10:00:00.000Z');
    const confirmado = new Date('2026-05-02T10:00:00.000Z');
    const viejo = pedido('VIEJO', {
        fecha, estado: 'confirmado', canal: undefined,
        historial: [{ estado: 'pendiente', fecha }, { estado: 'confirmado', fecha: confirmado }]
    });
    delete viejo.cambiadoEn;
    const { sigea } = await iniciar(t, {
        orders: [viejo, pedido('NUEVO'), pedido('E', { estado: 'entregado' }), pedido('C', { estado: 'cancelado' })]
    });
    const respuesta = await sigea('/pedidos?abiertos=1');
    assert.deepEqual(ids(respuesta), ['NUEVO', 'VIEJO']);
    assert.equal(respuesta.datos.pedidos[1].estadoDesde, confirmado.toISOString());
    assert.equal(respuesta.datos.pedidos[1].canal, 'web');
});

test('los pedidos de demostración no son ventas y no se envían', async t => {
    const { sigea } = await iniciar(t, { orders: [pedido('REAL'), pedido('DEMO', { ejemplo: true })] });
    assert.deepEqual(ids(await sigea('/pedidos?abiertos=1')), ['REAL']);
    assert.deepEqual(ids(await sigea('/pedidos?desde=2020-01-01T00:00:00.000Z')), ['REAL']);
});

test('desde trae lo que cambió en ese momento o después, en cualquier estado', async t => {
    const en = minutos => new Date(Date.UTC(2026, 11, 1, 10, minutos));
    const { sigea } = await iniciar(t, {
        orders: [
            pedido('ANTES', { cambiadoEn: en(0) }),
            pedido('JUSTO', { cambiadoEn: en(1), estado: 'cancelado' }),
            pedido('DESPUES', { cambiadoEn: en(2), estado: 'entregado' })
        ]
    });
    assert.deepEqual(ids(await sigea(`/pedidos?desde=${en(1).toISOString()}`)), ['JUSTO', 'DESPUES']);
});

test('las páginas traen todos los pedidos una sola vez, aunque cambien en el mismo instante', async t => {
    const orders = Array.from({ length: 450 }, (_, i) => pedido(`P-${String(i).padStart(3, '0')}`, {
        cambiadoEn: new Date(Date.UTC(2026, 11, 1, 10, 0, Math.floor(i / 300)))
    }));
    const { sigea } = await iniciar(t, { orders });
    for (const filtro of ['abiertos=1', 'desde=2026-12-01T00:00:00.000Z']) {
        const vistos = [];
        const paginas = [];
        let siguiente = null;
        do {
            const respuesta = await sigea(`/pedidos?${filtro}${siguiente ? '&siguiente=' + encodeURIComponent(siguiente) : ''}`);
            assert.equal(respuesta.estado, 200);
            vistos.push(...ids(respuesta));
            paginas.push(respuesta.datos.pedidos.length);
            siguiente = respuesta.datos.siguiente;
        } while (siguiente);
        assert.deepEqual(paginas, [200, 200, 50]);
        assert.equal(new Set(vistos).size, 450);
    }
});

test('un pedido con datos dañados no frena a los demás', async t => {
    const { sigea } = await iniciar(t, {
        orders: [pedido('BIEN'), pedido('MAL', { fecha: 'ayer', cambiadoEn: undefined, historial: undefined, lineas: undefined })]
    });
    const respuesta = await sigea('/pedidos?abiertos=1');
    assert.equal(respuesta.estado, 200);
    assert.deepEqual(ids(respuesta), ['BIEN', 'MAL']);
    assert.equal(respuesta.datos.pedidos[1].fecha, null);
    assert.deepEqual(respuesta.datos.pedidos[1].lineas, []);
});

test('los precios salen con dos decimales', async t => {
    const linea = { id: 1, nombre: 'X', cantidad: 1, precio: 33.333 };
    const { sigea } = await iniciar(t, { orders: [pedido('A', { lineas: [linea] })] });
    assert.equal((await sigea('/pedidos?abiertos=1')).datos.pedidos[0].lineas[0].precio, 33.33);
});

test('una consulta mal hecha responde 400', async t => {
    const { sigea } = await iniciar(t);
    for (const consulta of [
        '', '?desde=ayer', '?desde=', '?abiertos=0', '?abiertos=1&desde=2026-01-01T00:00:00.000Z',
        '?desde[$gt]=2026-01-01', '?desde=2026-01-01T00:00:00.000Z&siguiente=cualquiera',
        '?abiertos=1&siguiente=a&siguiente=b'
    ]) {
        assert.equal((await sigea('/pedidos' + consulta)).estado, 400, consulta);
    }
});

test('crear un pedido y cambiar su estado anotan cuándo pasó', async t => {
    const { base, panel, sigea } = await iniciar(t, { products: [producto(1)] });
    const cuerpo = { cliente: { nombre: 'Ana', telefono: '098 123 456' }, lineas: [{ id: 1, cantidad: 3 }] };
    const creado = await panel('/pedidos/presencial', 'POST', cuerpo);
    assert.equal(creado.estado, 201);
    const [guardado] = base.orders;
    assert.deepEqual(guardado.cambiadoEn, guardado.fecha);

    guardado.cambiadoEn = new Date('2026-01-01T00:00:00.000Z');
    const desde = new Date(Date.now() - 1000).toISOString();
    assert.deepEqual(ids(await sigea(`/pedidos?desde=${desde}`)), []);
    assert.equal((await panel(`/pedidos/${guardado.id}/estado`, 'PATCH', { estado: 'cancelado' })).estado, 200);
    const respuesta = await sigea(`/pedidos?desde=${desde}`);
    assert.deepEqual(ids(respuesta), [guardado.id]);
    assert.equal(respuesta.datos.pedidos[0].estado, 'cancelado');
    assert.equal(respuesta.datos.pedidos[0].estadoDesde, base.orders[0].historial[1].fecha.toISOString());
});

test('hay un índice para buscar los pedidos que cambiaron', () => {
    assert.ok(INDICES.some(({ coleccion, clave }) => coleccion === 'orders'
        && JSON.stringify(clave) === JSON.stringify({ cambiadoEn: 1, id: 1 })));
});

/* ---------- Productos y variaciones ---------- */

test('los productos tienen exactamente la forma acordada, también los inactivos', async t => {
    const products = ejemplos.productos.productos.map(({ id, nombre, activo, stock, numero, ultimaId }) => producto(id, {
        nombre, active: activo, stock, ...(numero > 0 && { sigeaNumero: numero, sigeaUltimaId: ultimaId })
    }));
    const { sigea } = await iniciar(t, { products });
    assert.deepEqual((await sigea('/productos')).datos, ejemplos.productos);
});

test('la misma variación dos veces suma una sola, y queda en la auditoría una vez', async t => {
    const { base, sigea } = await iniciar(t, { products: [producto(12, { stock: 7 })] });
    const { pedido: variacion, respuesta, repetida } = ejemplos.variacion;
    assert.deepEqual((await sigea('/variaciones', variacion)).datos, respuesta);
    const segunda = await sigea('/variaciones', variacion);
    assert.equal(segunda.estado, 200);
    assert.deepEqual(segunda.datos, repetida);
    assert.equal(base.products[0].stock, 5);
    assert.equal(base.auditoria.length, 1);
    assert.equal(base.auditoria[0].accion, 'sigea.stock');
    assert.deepEqual([base.auditoria[0].antes, base.auditoria[0].despues], [{ stock: 7 }, { stock: 5 }]);
});

test('un número salteado, o usado con otra identificación, se rechaza sin tocar el stock', async t => {
    const { base, sigea } = await iniciar(t, { products: [producto(12, { sigeaNumero: 3, sigeaUltimaId: 'tres' })] });
    for (const [numero, id] of [[5, 'cinco'], [3, 'otra'], [1, 'uno'], [2, 'tres']]) {
        const respuesta = await sigea('/variaciones', { producto: 12, numero, id, cantidad: 4 });
        assert.equal(respuesta.estado, 409);
        assert.deepEqual(respuesta.datos, ejemplos.variacion.numeroInesperado);
    }
    assert.equal(base.products[0].stock, 10);
    assert.equal((await sigea('/variaciones', { producto: 12, numero: 4, id: 'cuatro', cantidad: 4 })).datos.stock, 14);
});

test('un producto que no existe responde 404 con su código', async t => {
    const { sigea } = await iniciar(t);
    const respuesta = await sigea('/variaciones', { producto: 9, numero: 1, id: 'a', cantidad: 1 });
    assert.equal(respuesta.estado, 404);
    assert.deepEqual(respuesta.datos, ejemplos.variacion.sinProducto);
});

test('el stock puede quedar bajo cero, también en un producto inactivo', async t => {
    const { sigea } = await iniciar(t, { products: [producto(1, { stock: 2, active: false })] });
    const respuesta = await sigea('/variaciones', { producto: 1, numero: 1, id: 'a', cantidad: -5 });
    assert.deepEqual(respuesta.datos, { aplicada: true, stock: -3 });
});

test('una venta y una variación a la vez no se pisan', async t => {
    const { base, panel, sigea } = await iniciar(t, { products: [producto(1, { stock: 10 })] });
    const cuerpo = { cliente: { nombre: 'Ana', telefono: '098 123 456' }, lineas: [{ id: 1, cantidad: 3 }] };
    const variacion = { producto: 1, numero: 1, id: 'a', cantidad: 20 };
    const [venta, una, otra] = await Promise.all([
        panel('/pedidos/presencial', 'POST', cuerpo), sigea('/variaciones', variacion), sigea('/variaciones', variacion)
    ]);
    assert.equal(venta.estado, 201);
    assert.deepEqual([una.datos.aplicada, otra.datos.aplicada].sort(), [false, true]);
    assert.equal(base.products[0].stock, 27);
});

test('una variación mal hecha responde 400 y no cambia nada', async t => {
    const { base, sigea } = await iniciar(t, { products: [producto(1)] });
    const bien = { producto: 1, numero: 1, id: 'a', cantidad: 1 };
    for (const mal of [
        { producto: '1' }, { producto: { $gt: 0 } }, { numero: 0 }, { numero: 1.5 }, { id: '' }, { id: { $ne: 1 } },
        { id: 'x'.repeat(101) }, { cantidad: 0 }, { cantidad: 1.5 }, { cantidad: '3' }, { cantidad: null }
    ]) {
        assert.equal((await sigea('/variaciones', { ...bien, ...mal })).estado, 400, JSON.stringify(mal));
    }
    assert.equal(base.products[0].stock, 10);
});

/* ---------- Estado ---------- */

test('el estado se guarda, y solo un cambio queda en la auditoría', async t => {
    const { base, sigea } = await iniciar(t);
    const { pedido: encender, respuesta } = ejemplos.estado;
    assert.deepEqual((await sigea('/estado', encender)).datos, respuesta);
    assert.deepEqual((await sigea('/estado', encender)).datos, respuesta);
    assert.deepEqual((await sigea('/estado', { encendida: false })).datos, { encendida: false });
    assert.deepEqual(base.auditoria.map(({ accion }) => accion), ['sigea.encender', 'sigea.apagar']);
    for (const encendida of ['true', 1, null, undefined]) {
        assert.equal((await sigea('/estado', { encendida })).estado, 400);
    }
});

/* ---------- El panel, con el stock en SIGEA ---------- */

const NUEVO = { slug: 'menta', nombre: 'Menta', precioBase: 100 };

test('encendida, el panel no puede cambiar el stock pero sí lo demás', async t => {
    const { base, panel, sigea } = await iniciar(t, { products: [producto(1)] });
    await sigea('/estado', { encendida: true });

    const rechazo = await panel('/productos/1', 'PATCH', { nombre: 'Otro', stock: 50 });
    assert.equal(rechazo.estado, 409);
    assert.match(rechazo.datos.error, /El stock se maneja en SIGEA/);
    assert.equal(base.products[0].nombre, 'Producto 1');
    assert.equal(base.products[0].stock, 10);

    assert.equal((await panel('/productos/1', 'PATCH', { nombre: 'Otro' })).estado, 200);
    assert.deepEqual([base.products[0].nombre, base.products[0].stock], ['Otro', 10]);
});

test('encendida, un producto nuevo nace en 0 y no acepta otro stock', async t => {
    const { base, panel, sigea } = await iniciar(t);
    await sigea('/estado', { encendida: true });
    assert.equal((await panel('/productos', 'POST', { ...NUEVO, stock: 8 })).estado, 409);
    assert.equal(base.products.length, 0);
    const creado = await panel('/productos', 'POST', NUEVO);
    assert.equal(creado.estado, 201);
    assert.equal(creado.datos.product.stock, 0);
});

test('encendida, la tienda sigue vendiendo y cancelando', async t => {
    const { base, panel, sigea } = await iniciar(t, { products: [producto(1)] });
    await sigea('/estado', { encendida: true });
    const venta = await panel('/pedidos/presencial', 'POST', {
        cliente: { nombre: 'Ana', telefono: '098 123 456' }, lineas: [{ id: 1, cantidad: 4 }]
    });
    assert.equal(venta.estado, 201);
    assert.equal(base.products[0].stock, 6);
    await panel(`/pedidos/${venta.datos.order.id}/estado`, 'PATCH', { estado: 'cancelado' });
    assert.equal(base.products[0].stock, 10);
});

test('apagada, el panel maneja el stock como siempre', async t => {
    const { base, panel, sigea } = await iniciar(t, { products: [producto(1)] });
    await sigea('/estado', { encendida: true });
    await sigea('/estado', { encendida: false });
    assert.equal((await panel('/productos/1', 'PATCH', { stock: 50 })).estado, 200);
    assert.equal(base.products[0].stock, 50);
    assert.equal((await panel('/productos', 'POST', { ...NUEVO, stock: 8 })).datos.product.stock, 8);
    assert.equal((await panel('/productos', 'POST', { ...NUEVO, slug: 'otra' })).estado, 400);
});

test('el panel sabe dónde se maneja el stock', async t => {
    const { panel, sigea } = await iniciar(t, { products: [producto(1)] });
    assert.equal((await panel('/productos', 'GET')).datos.stockEnSigea, false);
    await sigea('/estado', { encendida: true });
    assert.equal((await panel('/productos', 'GET')).datos.stockEnSigea, true);
});

test('sin la clave la conexión no existe: el panel recupera el stock', async t => {
    const encendida = { integracion: [{ _id: 'sigea', encendida: true }] };
    for (const clave of [null, 'corta']) {
        const { base, panel } = await iniciar(t, { products: [producto(1)], ...structuredClone(encendida) }, clave);
        assert.equal((await panel('/productos', 'GET')).datos.stockEnSigea, false);
        assert.equal((await panel('/productos/1', 'PATCH', { stock: 50 })).estado, 200);
        assert.equal(base.products[0].stock, 50);
    }
});

test('cancelar un pedido de demostración no suma stock, porque nunca lo descontó', async t => {
    const { base, panel } = await iniciar(t, { products: [producto(1)], orders: [pedido('DEMO', { ejemplo: true })] });
    assert.equal((await panel('/pedidos/DEMO/estado', 'PATCH', { estado: 'cancelado' })).estado, 200);
    assert.equal(base.orders[0].estado, 'cancelado');
    assert.equal(base.products[0].stock, 10);
});

test('las variaciones no tapan lo que hicieron las personas en el registro de actividad', async t => {
    const { base, panel, sigea } = await iniciar(t, { products: [producto(1)] });
    await panel('/productos/1', 'PATCH', { nombre: 'Otro' });
    for (let numero = 1; numero <= 25; numero++) {
        await sigea('/variaciones', { producto: 1, numero, id: 'v' + numero, cantidad: 1 });
    }
    assert.equal(base.auditoria.length, 26);
    const { datos } = await panel('/auditoria', 'GET');
    assert.deepEqual(datos.auditoria.map(({ accion }) => accion), ['producto.editar']);
});
