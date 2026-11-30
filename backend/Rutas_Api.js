/*
 * API pública v1 para que un LMS solicite lotes (ver la guía de integración).
 *   GET  /api/v1/plantillas
 *   POST /api/v1/lotes
 *   GET  /api/v1/lotes?id_externo=…  ·  GET /api/v1/lotes  ·  GET /api/v1/lotes/:id
 *
 * Se autentica con una clave de la institución (Authorization: Bearer bf_…).
 * La clave de prueba (bf_test_) emite en la testnet; la real (bf_live_), en main.
 * Los errores responden { exito: false, codigo, mensaje, detalles? }.
 */
const express = require('express');
const crypto = require('crypto');

const Base_Datos = require('./Base_Datos');
const Blockchain = require('./Blockchain');
const Emision_Lotes = require('./Emision_Lotes');
const Notificaciones = require('./Notificaciones');
const { Ruta_Plantilla_Existente } = require('./Rutas_Plantillas');

const Rutas = express.Router();

const Limites = { Peticiones_Por_Minuto: 60, Lotes_Por_Dia: 20, Estudiantes_Por_Lote: 500, Lotes_Por_Pagina: 50 };

function Fallar(Respuesta, Http, Codigo, Mensaje, Detalles) {
  const Cuerpo = { exito: false, codigo: Codigo, mensaje: Mensaje };
  if (Detalles) Cuerpo.detalles = Detalles;
  return Respuesta.status(Http).json(Cuerpo);
}

function Hash_Clave(Clave) {
  return crypto.createHash('sha256').update(Clave).digest('hex');
}

function Fecha_Iso(Valor) {
  return Valor ? `${String(Valor).replace(' ', 'T')}Z` : null;
}

// Un error inesperado responde 500 con el formato de la API (Express 4 no
// atrapa las promesas rechazadas).
function Asincrona(Manejador) {
  return (Peticion, Respuesta, Siguiente) => Manejador(Peticion, Respuesta, Siguiente).catch((Error_Ruta) => {
    console.error('❌ API v1:', Error_Ruta.message);
    if (!Respuesta.headersSent) Fallar(Respuesta, 500, 'error_interno', 'Error interno. Reintenta en unos segundos.');
  });
}

// ---------- Autenticación y límite por minuto ----------

const Peticiones_Recientes = new Map(); // clave_id -> marcas de tiempo del último minuto

function Autenticar(Peticion, Respuesta, Siguiente) {
  const Texto = String(Peticion.headers.authorization || '').match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!Texto) return Fallar(Respuesta, 401, 'clave_invalida', 'Falta la clave de API en la cabecera Authorization: Bearer <clave>.');
  const Clave = Base_Datos.prepare(`
    SELECT c.*, i.api_habilitada FROM api_claves c JOIN instituciones i ON i.id = c.institucion_id WHERE c.hash = ?
  `).get(Hash_Clave(Texto));
  if (!Clave) return Fallar(Respuesta, 401, 'clave_invalida', 'La clave de API no es válida.');
  if (Clave.revocada_en) return Fallar(Respuesta, 403, 'clave_revocada', 'Esta clave fue revocada. Pide una nueva a Blockfinity.');
  if (!Clave.api_habilitada) return Fallar(Respuesta, 403, 'api_no_habilitada', 'La API no está habilitada para esta institución. Contacta a Blockfinity.');

  const Ahora = Date.now();
  const Recientes = (Peticiones_Recientes.get(Clave.id) || []).filter((Marca) => Marca > Ahora - 60000);
  if (Recientes.length >= Limites.Peticiones_Por_Minuto) {
    Respuesta.set('Retry-After', String(Math.max(1, Math.ceil((Recientes[0] + 60000 - Ahora) / 1000))));
    return Fallar(Respuesta, 429, 'limite_excedido', `Se superó el límite de ${Limites.Peticiones_Por_Minuto} peticiones por minuto.`);
  }
  Recientes.push(Ahora);
  Peticiones_Recientes.set(Clave.id, Recientes);

  Base_Datos.prepare("UPDATE api_claves SET ultimo_uso = datetime('now') WHERE id = ?").run(Clave.id);
  Peticion.Api = { Clave_Id: Clave.id, Institucion_Id: Clave.institucion_id, Red: Clave.entorno };
  Siguiente();
}

Rutas.use(Autenticar);

// ---------- Plantillas ----------

Rutas.get('/plantillas', (Peticion, Respuesta) => {
  const Plantillas = Base_Datos.prepare('SELECT id, nombre, creado_en FROM plantillas WHERE institucion_id = ? ORDER BY creado_en DESC, id DESC')
    .all(Peticion.Api.Institucion_Id)
    .map((Plantilla) => ({ ...Plantilla, creado_en: Fecha_Iso(Plantilla.creado_en) }));
  Respuesta.json({ exito: true, plantillas: Plantillas });
});

// ---------- Crear lote ----------

const Patron_Id_Externo = /^[A-Za-z0-9._-]{1,100}$/;
const Patron_Correo = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function Texto(Valor) {
  return typeof Valor === 'string' ? Valor.trim() : '';
}

// Valida todo el cuerpo y devuelve { Lote, Detalles }. Un solo error rechaza el lote.
function Validar_Lote(Cuerpo) {
  const Detalles = [];
  const Id_Externo = Texto(Cuerpo.id_externo);
  const Nombre = Texto(Cuerpo.nombre);
  const Plantilla_Id = Number(Cuerpo.plantilla_id);
  if (!Patron_Id_Externo.test(Id_Externo)) Detalles.push({ campo: 'id_externo', error: 'Debe tener de 1 a 100 caracteres: letras, números, "-", "_" o ".".' });
  if (Nombre.length < 3 || Nombre.length > 120) Detalles.push({ campo: 'nombre', error: 'Debe tener de 3 a 120 caracteres.' });
  if (!Number.isInteger(Plantilla_Id) || Plantilla_Id <= 0) Detalles.push({ campo: 'plantilla_id', error: 'Debe ser el id numérico de una plantilla.' });
  if (!Array.isArray(Cuerpo.estudiantes) || !Cuerpo.estudiantes.length) {
    Detalles.push({ campo: 'estudiantes', error: 'Debe ser una lista con al menos un estudiante.' });
    return { Detalles };
  }

  const Correos = new Map();
  const Wallets = new Map();
  const Estudiantes = Cuerpo.estudiantes.map((Estudiante, Indice) => {
    const Fila = Indice + 1;
    const Error_Fila = (Campo, Error_Texto) => Detalles.push({ fila: Fila, campo: Campo, error: Error_Texto });
    if (!Estudiante || typeof Estudiante !== 'object') {
      Error_Fila('estudiante', 'Debe ser un objeto con nombre, correo y wallet.');
      return null;
    }
    const Datos = { nombre: Texto(Estudiante.nombre), correo: Texto(Estudiante.correo).toLowerCase(), wallet: Texto(Estudiante.wallet) };
    if (Datos.nombre.length < 2 || Datos.nombre.length > 120) Error_Fila('nombre', 'Debe tener de 2 a 120 caracteres.');
    if (!Patron_Correo.test(Datos.correo)) Error_Fila('correo', 'No es un correo válido.');
    else if (Correos.has(Datos.correo)) Error_Fila('correo', `Repetido: es el mismo de la fila ${Correos.get(Datos.correo)}.`);
    else Correos.set(Datos.correo, Fila);
    const Wallet = Datos.wallet.toLowerCase();
    if (!Blockchain.Es_Wallet_Valida(Datos.wallet)) Error_Fila('wallet', 'No es una dirección válida (0x + 40 caracteres hexadecimales).');
    else if (Wallets.has(Wallet)) Error_Fila('wallet', `Repetida: es la misma de la fila ${Wallets.get(Wallet)}.`);
    else Wallets.set(Wallet, Fila);
    return Datos;
  });
  return { Lote: { Id_Externo, Nombre, Plantilla_Id, Estudiantes }, Detalles };
}

// Mismo id_externo + mismo contenido = el mismo lote (reintento seguro).
function Huella_Lote(Lote) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([Lote.Nombre, Lote.Plantilla_Id, Lote.Estudiantes.map((E) => [E.nombre, E.correo, E.wallet.toLowerCase()])]))
    .digest('hex');
}

// Cada intento rechazado se avisa al admin, para que hable con la institución.
function Avisar_Rechazo(Peticion, Mensaje, Detalles) {
  const Institucion = Base_Datos.prepare('SELECT nombre FROM instituciones WHERE id = ?').get(Peticion.Api.Institucion_Id);
  const Id_Externo = Texto(Peticion.body?.id_externo) || 'sin id_externo';
  Notificaciones.Crear_Notificacion({
    Tipo: 'api_lote_rechazado', Nivel: 'aviso', Unica: false, Institucion_Id: Peticion.Api.Institucion_Id,
    Titulo: `Lote rechazado por la API: ${Institucion?.nombre || 'institución'}`,
    Mensaje: `Intento "${Id_Externo}" (${Peticion.Api.Red === 'main' ? 'clave real' : 'clave de prueba'}): ${Mensaje} Conviene hablar con la institución.`,
    Datos: { id_externo: Id_Externo, detalles: (Detalles || []).slice(0, 50) },
  });
}

// Con la clave real, los estudiantes del lote se suman a la lista de la
// institución (y a su cuenta, si ya se registraron con ese correo).
function Registrar_Estudiantes(Institucion_Id, Estudiantes) {
  for (const Estudiante of Estudiantes) {
    const Existente = Base_Datos.prepare('SELECT id, wallet FROM estudiantes_institucionales WHERE institucion_id = ? AND lower(correo) = ?').get(Institucion_Id, Estudiante.correo);
    if (Existente) {
      if (!Existente.wallet) Base_Datos.prepare('UPDATE estudiantes_institucionales SET wallet = ? WHERE id = ?').run(Estudiante.wallet, Existente.id);
      continue;
    }
    const Cuenta = Base_Datos.prepare("SELECT id FROM usuarios WHERE correo = ? AND rol = 'student'").get(Estudiante.correo);
    Base_Datos.prepare('INSERT INTO estudiantes_institucionales (institucion_id, nombre, correo, wallet, usuario_id) VALUES (?, ?, ?, ?, ?)')
      .run(Institucion_Id, Estudiante.nombre, Estudiante.correo, Estudiante.wallet, Cuenta?.id || null);
  }
}

function Buscar_Por_Id_Externo(Peticion, Id_Externo) {
  return Base_Datos.prepare("SELECT * FROM lotes_solicitados WHERE institucion_id = ? AND red = ? AND id_externo = ? AND origen = 'api'")
    .get(Peticion.Api.Institucion_Id, Peticion.Api.Red, Id_Externo);
}

Rutas.post('/lotes', Asincrona(async (Peticion, Respuesta) => {
  const Cuerpo = Peticion.body;
  if (!Cuerpo || typeof Cuerpo !== 'object' || Array.isArray(Cuerpo) || !Object.keys(Cuerpo).length) {
    return Fallar(Respuesta, 400, 'json_invalido', 'El cuerpo debe ser un objeto JSON y la petición debe llevar Content-Type: application/json.');
  }
  if (Array.isArray(Cuerpo.estudiantes) && Cuerpo.estudiantes.length > Limites.Estudiantes_Por_Lote) {
    const Mensaje = `El lote tiene ${Cuerpo.estudiantes.length} estudiantes; el máximo es ${Limites.Estudiantes_Por_Lote}. Divídelo en varios lotes.`;
    Avisar_Rechazo(Peticion, Mensaje);
    return Fallar(Respuesta, 413, 'lote_muy_grande', Mensaje);
  }

  const { Lote, Detalles } = Validar_Lote(Cuerpo);
  if (Detalles.length) {
    const Filas = new Set(Detalles.map((Detalle) => Detalle.fila).filter(Boolean)).size;
    const Mensaje = Filas
      ? `Hay ${Filas} estudiante${Filas === 1 ? '' : 's'} con datos inválidos${Detalles.some((Detalle) => !Detalle.fila) ? ' y campos del lote con errores' : ''}. El lote no se creó.`
      : 'Hay campos del lote con errores. El lote no se creó.';
    Avisar_Rechazo(Peticion, Mensaje, Detalles);
    return Fallar(Respuesta, 422, 'datos_invalidos', Mensaje, Detalles);
  }

  const Plantilla = Base_Datos.prepare('SELECT * FROM plantillas WHERE id = ? AND institucion_id = ?').get(Lote.Plantilla_Id, Peticion.Api.Institucion_Id);
  let Error_Plantilla = Plantilla ? null : 'La plantilla no existe o no es de esta institución.';
  if (Plantilla) {
    try {
      Ruta_Plantilla_Existente(Plantilla);
    } catch (Error_Archivo) {
      Error_Plantilla = Error_Archivo.message;
    }
  }
  if (Error_Plantilla) {
    Avisar_Rechazo(Peticion, `plantilla_id ${Lote.Plantilla_Id}: ${Error_Plantilla}`);
    return Fallar(Respuesta, 422, 'plantilla_invalida', `${Error_Plantilla} Revisa GET /v1/plantillas.`);
  }

  const Huella = Huella_Lote(Lote);
  const Responder_Existente = (Existente) => (Existente.huella === Huella
    ? Respuesta.status(200).json({ exito: true, lote: Emision_Lotes.Describir_Lote_Api(Existente, false) })
    : Fallar(Respuesta, 409, 'id_externo_en_uso', `El id_externo "${Lote.Id_Externo}" ya se usó con otro contenido. Un lote nuevo necesita un id_externo nuevo.`));
  const Existente = Buscar_Por_Id_Externo(Peticion, Lote.Id_Externo);
  if (Existente) return Responder_Existente(Existente);

  const Hoy = Base_Datos.prepare(`
    SELECT COUNT(*) AS n FROM lotes_solicitados
    WHERE institucion_id = ? AND red = ? AND origen = 'api' AND date(creado_en) = date('now')
  `).get(Peticion.Api.Institucion_Id, Peticion.Api.Red).n;
  if (Hoy >= Limites.Lotes_Por_Dia) {
    const Manana = new Date();
    Manana.setUTCHours(24, 0, 0, 0);
    Respuesta.set('Retry-After', String(Math.ceil((Manana - Date.now()) / 1000)));
    return Fallar(Respuesta, 429, 'limite_excedido', `Se superó el límite de ${Limites.Lotes_Por_Dia} lotes por día.`);
  }

  let Lote_Id;
  try {
    const Resultado = Base_Datos.prepare(`
      INSERT INTO lotes_solicitados
        (institucion_id, nombre, plantilla_id, plantilla_nombre, estudiantes_json, cantidad, costo_usd, red,
         origen, id_externo, huella, api_clave_id, emision_auto, actualizado_en)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'api', ?, ?, ?, 1, datetime('now'))
    `).run(
      Peticion.Api.Institucion_Id, Lote.Nombre, Plantilla.id, Plantilla.nombre, JSON.stringify(Lote.Estudiantes),
      Lote.Estudiantes.length, Number((Lote.Estudiantes.length * Emision_Lotes.Precio_Por_Certificado).toFixed(2)),
      Peticion.Api.Red, Lote.Id_Externo, Huella, Peticion.Api.Clave_Id
    );
    Lote_Id = Number(Resultado.lastInsertRowid);
  } catch (Error_Insertar) {
    // Dos envíos simultáneos del mismo id_externo: gana el primero.
    const Ganador = /UNIQUE/i.test(Error_Insertar.message) && Buscar_Por_Id_Externo(Peticion, Lote.Id_Externo);
    if (Ganador) return Responder_Existente(Ganador);
    throw Error_Insertar;
  }
  if (Peticion.Api.Red === 'main') Registrar_Estudiantes(Peticion.Api.Institucion_Id, Lote.Estudiantes);

  try {
    await Emision_Lotes.Procesar_Lote_Nuevo(Lote_Id);
  } catch (Error_Proceso) {
    console.error(`❌ Lote ${Lote_Id}:`, Error_Proceso.message);
  }
  const Creado = Base_Datos.prepare('SELECT * FROM lotes_solicitados WHERE id = ?').get(Lote_Id);
  Respuesta.status(201).json({ exito: true, lote: Emision_Lotes.Describir_Lote_Api(Creado, false) });
}));

// ---------- Consultar lotes ----------

const Estados_Internos = Object.fromEntries(Object.entries(Emision_Lotes.Estados_Api).map(([Interno, Api]) => [Api, Interno]));

Rutas.get('/lotes', (Peticion, Respuesta) => {
  if (Peticion.query.id_externo !== undefined) {
    const Lote = Buscar_Por_Id_Externo(Peticion, String(Peticion.query.id_externo));
    if (!Lote) return Fallar(Respuesta, 404, 'no_encontrado', 'No hay un lote con ese id_externo.');
    return Respuesta.json({ exito: true, lote: Emision_Lotes.Describir_Lote_Api(Lote) });
  }

  const Pagina = Math.max(1, Number.parseInt(Peticion.query.pagina, 10) || 1);
  const Estado = Estados_Internos[Peticion.query.estado] || null;
  const Desde_Ms = Date.parse(Peticion.query.desde);
  const Desde = Number.isNaN(Desde_Ms) ? null : new Date(Desde_Ms).toISOString().slice(0, 19).replace('T', ' ');
  const Lotes = Base_Datos.prepare(`
    SELECT * FROM lotes_solicitados
    WHERE institucion_id = ? AND red = ? AND origen = 'api'
      AND (? IS NULL OR estado = ?) AND (? IS NULL OR creado_en >= ?)
    ORDER BY creado_en DESC, id DESC LIMIT ? OFFSET ?
  `).all(Peticion.Api.Institucion_Id, Peticion.Api.Red, Estado, Estado, Desde, Desde, Limites.Lotes_Por_Pagina + 1, (Pagina - 1) * Limites.Lotes_Por_Pagina);

  Respuesta.json({
    exito: true,
    lotes: Lotes.slice(0, Limites.Lotes_Por_Pagina).map((Lote) => Emision_Lotes.Describir_Lote_Api(Lote, false)),
    pagina: Pagina,
    pagina_siguiente: Lotes.length > Limites.Lotes_Por_Pagina ? Pagina + 1 : null,
  });
});

Rutas.get('/lotes/:id', (Peticion, Respuesta) => {
  const Lote = Base_Datos.prepare("SELECT * FROM lotes_solicitados WHERE id = ? AND institucion_id = ? AND red = ? AND origen = 'api'")
    .get(Number(Peticion.params.id), Peticion.Api.Institucion_Id, Peticion.Api.Red);
  if (!Lote) return Fallar(Respuesta, 404, 'no_encontrado', 'El lote no existe o no es de esta institución.');
  Respuesta.json({ exito: true, lote: Emision_Lotes.Describir_Lote_Api(Lote) });
});

Rutas.use((_Peticion, Respuesta) => Fallar(Respuesta, 404, 'no_encontrado', 'Ruta no encontrada. Revisa la guía de integración.'));

module.exports = { Rutas, Hash_Clave };
