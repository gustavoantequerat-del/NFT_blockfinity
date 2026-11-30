/*
 * Lotes solicitados: aprobación, emisión automática en el servidor y avisos.
 *
 *   Lote nuevo (panel o API)
 *     └─ institución en "Confiar" + Credits + gas suficientes ─► se aprueba solo
 *        └─ se emite solo, en segundo plano (un lote a la vez)
 *     └─ si no ─► queda pendiente y el admin recibe un aviso
 *
 * Los lotes que llegan por la API se emiten en el servidor también cuando el
 * admin los aprueba a mano (el LMS espera el resultado). Cada cambio de estado
 * de un lote de la API genera un evento de webhook, si la institución tiene uno.
 */
const fs = require('fs');
const crypto = require('crypto');
const axios = require('axios');

const Base_Datos = require('./Base_Datos');
const Configuracion_Red = require('./Configuracion_Red');
const Emision = require('./Emision_Certificados');
const Notificaciones = require('./Notificaciones');
const { Obtener_Plantilla, Ruta_Plantilla_Existente } = require('./Rutas_Plantillas');

const Precio_Por_Certificado = 0.77;
// Gas que debe alcanzar para activar "Confiar" y que el monitor vigila.
const Minimo_Certificados_Confiar = () => Number(process.env.CONFIAR_MINIMO_CERTIFICADOS) || 20;
// Si el RPC no puede estimar el gas de un minteo, se usa este valor.
const Gas_Por_Defecto = 300000;

// Estado interno → estado que ve la API (y tipo de evento de webhook).
const Estados_Api = {
  pendiente: 'pendiente',
  aprobada: 'aprobado',
  emitiendo: 'emitiendo',
  emitida: 'emitido',
  emitida_parcial: 'emitido_parcial',
  rechazada: 'rechazado',
};
const Eventos_Finales = ['lote.emitido', 'lote.emitido_parcial', 'lote.rechazado'];

function Leer_Lote(Lote_Id) {
  return Base_Datos.prepare('SELECT * FROM lotes_solicitados WHERE id = ?').get(Number(Lote_Id));
}

function Nombre_Entorno(Red) {
  return Red === 'main' ? 'real' : 'prueba';
}

function Fecha_Iso(Valor) {
  return Valor ? `${String(Valor).replace(' ', 'T')}Z` : null;
}

// ---------- Gas ----------

// Cuánto gas necesitan Cantidad certificados en ese modo, con los mismos
// márgenes que usa Mintear_Certificado (+20 % de gas, +30 % de precio).
async function Estimar_Gas(Modo, Cantidad) {
  const Red = Configuracion_Red.Obtener_Red(Modo);
  const Limite = Configuracion_Red.Con_Limite_Tiempo;
  const Metodo = Red.Contrato.methods.createCertificate(Red.Wallet_Emisora, 'ipfs://estimacion');
  const [Gas, Precio, Saldo] = await Promise.all([
    Limite(Metodo.estimateGas({ from: Red.Wallet_Emisora })).catch(() => Gas_Por_Defecto),
    Limite(Red.Web3.eth.getGasPrice()),
    Limite(Red.Web3.eth.getBalance(Red.Wallet_Emisora)),
  ]);
  const Por_Certificado = BigInt(Math.ceil(Number(Gas) * 1.2)) * ((BigInt(Precio) * 130n) / 100n);
  const Necesario = Por_Certificado * BigInt(Math.max(Cantidad, 1));
  const A_Eth = (Wei) => Red.Web3.utils.fromWei(Wei.toString(), 'ether');
  return {
    red: Red.Nombre_Red,
    suficiente: BigInt(Saldo) >= Necesario,
    saldo: A_Eth(BigInt(Saldo)),
    necesario: A_Eth(Necesario),
    alcanza_para: Por_Certificado > 0n ? Number(BigInt(Saldo) / Por_Certificado) : 0,
  };
}

// ---------- Estados y webhooks ----------

function Certificados_Del_Lote(Lote) {
  const Estudiantes = JSON.parse(Lote.estudiantes_json || '[]');
  const Por_Wallet = new Map();
  for (const Emision_Guardada of Base_Datos.prepare('SELECT * FROM emisiones WHERE lote_solicitud_id = ? ORDER BY id').all(Lote.id)) {
    Por_Wallet.set(Emision_Guardada.wallet_alumno.toLowerCase(), Emision_Guardada);
  }
  const Actual = En_Proceso.get(Lote.id);
  return Estudiantes.map((Estudiante) => {
    const Base = { correo: Estudiante.correo || null, nombre: Estudiante.nombre, wallet: Estudiante.wallet };
    const Guardada = Por_Wallet.get(String(Estudiante.wallet).toLowerCase());
    if (!Guardada) return { ...Base, estado: Actual === String(Estudiante.wallet).toLowerCase() ? 'emitiendo' : 'pendiente' };
    if (Guardada.estado === 'nft_transferido') {
      return {
        ...Base,
        estado: 'emitido',
        token_id: Guardada.token_id,
        tx_hash: Guardada.tx_hash,
        explorador_url: Guardada.explorer_url,
        verificacion_url: Guardada.qr_payload,
        pdf_url: Guardada.final_pdf_url,
      };
    }
    // Un reintento en curso tapa el error anterior.
    if (Actual === String(Estudiante.wallet).toLowerCase()) return { ...Base, estado: 'emitiendo' };
    // El detalle técnico (RPC, gas…) queda en el panel del admin; al LMS solo
    // le llega un mensaje genérico.
    return { ...Base, estado: 'error', error: 'No se pudo emitir. El equipo de Blockfinity lo revisará y lo reintentará.' };
  });
}

// Lo que la API devuelve de un lote (y lo que viaja en los webhooks).
function Describir_Lote_Api(Lote, Con_Certificados = true) {
  const Certificados = Certificados_Del_Lote(Lote);
  const Descripcion = {
    id: Lote.id,
    id_externo: Lote.id_externo,
    nombre: Lote.nombre,
    estado: Estados_Api[Lote.estado] || Lote.estado,
    entorno: Nombre_Entorno(Lote.red),
    cantidad: Lote.cantidad,
    emitidos: Certificados.filter((C) => C.estado === 'emitido').length,
    con_error: Certificados.filter((C) => C.estado === 'error').length,
    creado_en: Fecha_Iso(Lote.creado_en),
    actualizado_en: Fecha_Iso(Lote.actualizado_en || Lote.creado_en),
  };
  if (Lote.estado === 'rechazada') Descripcion.motivo = Lote.motivo || 'Rechazado por Blockfinity.';
  if (Con_Certificados) Descripcion.certificados = Certificados;
  return Descripcion;
}

function Encolar_Webhook(Lote, Tipo) {
  if (Lote.origen !== 'api') return;
  const Webhook = Base_Datos.prepare('SELECT * FROM api_webhooks WHERE institucion_id = ? AND entorno = ?').get(Lote.institucion_id, Lote.red);
  if (!Webhook) return;
  const Id_Evento = `evt_${crypto.randomBytes(8).toString('hex')}`;
  const Cuerpo = JSON.stringify({
    id_evento: Id_Evento,
    tipo: Tipo,
    creado_en: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    entorno: Nombre_Entorno(Lote.red),
    lote: Describir_Lote_Api(Lote, Eventos_Finales.includes(Tipo)),
  });
  Base_Datos.prepare('INSERT INTO webhook_eventos (id_evento, institucion_id, entorno, tipo, cuerpo) VALUES (?, ?, ?, ?, ?)')
    .run(Id_Evento, Lote.institucion_id, Lote.red, Tipo, Cuerpo);
}

// Cambia el estado de un lote y avisa al LMS por webhook.
function Cambiar_Estado_Lote(Lote_Id, Estado, Motivo = null) {
  Base_Datos.prepare("UPDATE lotes_solicitados SET estado = ?, motivo = ?, actualizado_en = datetime('now') WHERE id = ?").run(Estado, Motivo, Lote_Id);
  const Lote = Leer_Lote(Lote_Id);
  if (Estados_Api[Estado]) Encolar_Webhook(Lote, `lote.${Estados_Api[Estado]}`);
  return Lote;
}

// Reintentos: 1 min, 5 min, 30 min, 2 h, 6 h y 12 h tras cada fallo.
const Esperas_Reintento = [60, 300, 1800, 7200, 21600, 43200];

function Firmar_Webhook(Secreto, Marca_Tiempo, Cuerpo) {
  return crypto.createHmac('sha256', Secreto).update(`${Marca_Tiempo}.${Cuerpo}`).digest('hex');
}

let Entregando = false;
async function Entregar_Webhooks() {
  if (Entregando) return;
  Entregando = true;
  try {
    const Pendientes = Base_Datos.prepare(`
      SELECT e.*, h.url, h.secreto FROM webhook_eventos e
      JOIN api_webhooks h ON h.institucion_id = e.institucion_id AND h.entorno = e.entorno
      WHERE e.entregado_en IS NULL AND e.intentos <= ? AND e.proximo_intento <= datetime('now')
      ORDER BY e.id LIMIT 20
    `).all(Esperas_Reintento.length);
    for (const Evento of Pendientes) {
      const Marca_Tiempo = Math.floor(Date.now() / 1000);
      try {
        await axios.post(Evento.url, Evento.cuerpo, {
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Blockfinity-Webhooks/1',
            'Blockfinity-Firma': `t=${Marca_Tiempo},v1=${Firmar_Webhook(Evento.secreto, Marca_Tiempo, Evento.cuerpo)}`,
          },
          timeout: 10000,
          maxRedirects: 0,
          transformRequest: [(Datos) => Datos],
          validateStatus: (Estado) => Estado >= 200 && Estado < 300,
        });
        Base_Datos.prepare("UPDATE webhook_eventos SET entregado_en = datetime('now'), intentos = intentos + 1 WHERE id = ?").run(Evento.id);
      } catch (Error_Envio) {
        const Espera = Esperas_Reintento[Evento.intentos];
        const Motivo = Error_Envio.response ? `HTTP ${Error_Envio.response.status}` : Error_Envio.message;
        Base_Datos.prepare(`UPDATE webhook_eventos SET intentos = intentos + 1, ultimo_error = ?, proximo_intento = datetime('now', ?) WHERE id = ?`)
          .run(Motivo, `+${Espera ?? 0} seconds`, Evento.id);
        if (Espera === undefined) {
          Notificaciones.Crear_Notificacion({
            Tipo: 'webhook_fallido',
            Institucion_Id: Evento.institucion_id,
            Titulo: 'Un webhook no se pudo entregar',
            Mensaje: `El evento ${Evento.tipo} (${Evento.id_evento}) no llegó a ${Evento.url} tras ${Evento.intentos + 1} intentos: ${Motivo}. El LMS puede consultar el lote por la API.`,
          });
        }
      }
    }
  } finally {
    Entregando = false;
  }
}

// ---------- Aprobación ----------

function Saldo_Creditos(Institucion_Id) {
  return Number(Base_Datos.prepare('SELECT credito_usd FROM instituciones WHERE id = ?').get(Institucion_Id)?.credito_usd || 0);
}

// Aprueba un lote pendiente. En main descuenta los Credits; en test no.
function Aprobar_Lote(Lote, Usuario_Id = null) {
  const Modo = Lote.red || Configuracion_Red.Obtener_Modo_Activo();
  const Cobrar = Modo === 'main';
  if (Cobrar && Saldo_Creditos(Lote.institucion_id) < Number(Lote.costo_usd)) {
    return { exito: false, mensaje: 'La institución no tiene Credits suficientes.' };
  }
  Base_Datos.exec('BEGIN');
  try {
    if (Cobrar) Base_Datos.prepare('UPDATE instituciones SET credito_usd = credito_usd - ? WHERE id = ?').run(Lote.costo_usd, Lote.institucion_id);
    Base_Datos.prepare("UPDATE lotes_solicitados SET red = ?, resuelto_por = ?, resuelto_en = datetime('now') WHERE id = ?").run(Modo, Usuario_Id, Lote.id);
    Base_Datos.exec('COMMIT');
  } catch (Error_Lote) {
    Base_Datos.exec('ROLLBACK');
    return { exito: false, mensaje: Error_Lote.message };
  }
  Cambiar_Estado_Lote(Lote.id, 'aprobada');
  // Los lotes de la API se emiten en el servidor: el LMS espera el resultado.
  if (Lote.origen === 'api' || Lote.emision_auto) Programar_Emision(Lote.id);
  return { exito: true, cobrado: Cobrar };
}

function Rechazar_Lote(Lote, Usuario_Id = null, Motivo = null) {
  Base_Datos.prepare("UPDATE lotes_solicitados SET resuelto_por = ?, resuelto_en = datetime('now') WHERE id = ?").run(Usuario_Id, Lote.id);
  Cambiar_Estado_Lote(Lote.id, 'rechazada', Motivo);
}

// Lote recién creado: si la institución está en "Confiar" y alcanzan los
// Credits y el gas, se aprueba y se emite solo. Si no, queda pendiente y el
// admin recibe un aviso con el motivo.
async function Procesar_Lote_Nuevo(Lote_Id) {
  const Lote = Leer_Lote(Lote_Id);
  const Institucion = Base_Datos.prepare('SELECT nombre, confianza FROM instituciones WHERE id = ?').get(Lote?.institucion_id);
  if (!Lote || Lote.estado !== 'pendiente' || Institucion?.confianza !== 'confiar') return Lote;

  const Modo = Lote.red || Configuracion_Red.Obtener_Modo_Activo();
  const Aviso = (Tipo, Nivel, Mensaje) => Notificaciones.Crear_Notificacion({
    Tipo, Nivel, Institucion_Id: Lote.institucion_id, Lote_Id: Lote.id,
    Titulo: `Lote de ${Institucion.nombre} sin aprobar`,
    Mensaje: `"${Lote.nombre}" (${Lote.cantidad} certificados) quedó pendiente: ${Mensaje} Revísalo en Solicitudes de lotes.`,
  });

  if (Modo === 'main' && Saldo_Creditos(Lote.institucion_id) < Number(Lote.costo_usd)) {
    Aviso('creditos_insuficientes', 'aviso', `la institución tiene ${Saldo_Creditos(Lote.institucion_id)} Credits y el lote cuesta ${Lote.costo_usd}.`);
    return Leer_Lote(Lote_Id);
  }
  let Gas;
  try {
    Gas = await Estimar_Gas(Modo, Lote.cantidad);
  } catch (Error_Gas) {
    Aviso('emision_bloqueada', 'critico', `no se pudo consultar la red ${Modo.toUpperCase()} (${Error_Gas.message}).`);
    return Leer_Lote(Lote_Id);
  }
  if (!Gas.suficiente) {
    Aviso('gas_insuficiente', 'critico', `la wallet emisora tiene ${Gas.saldo} ETH en ${Gas.red} y el lote necesita unos ${Gas.necesario} ETH de gas.`);
    return Leer_Lote(Lote_Id);
  }

  Base_Datos.prepare('UPDATE lotes_solicitados SET emision_auto = 1, red = ? WHERE id = ?').run(Modo, Lote.id);
  const Resultado = Aprobar_Lote({ ...Lote, red: Modo, emision_auto: 1 });
  if (!Resultado.exito) Aviso('emision_bloqueada', 'critico', Resultado.mensaje);
  return Leer_Lote(Lote_Id);
}

// ---------- Emisión en el servidor ----------

// Lotes de a uno; dentro de un lote, un certificado a la vez.
let Cola_Lotes = Promise.resolve();
const Programados = new Set();
const En_Proceso = new Map(); // lote_id -> wallet que se está emitiendo

function Programar_Emision(Lote_Id) {
  Lote_Id = Number(Lote_Id);
  if (Programados.has(Lote_Id)) return Cola_Lotes;
  Programados.add(Lote_Id);
  Cola_Lotes = Cola_Lotes
    .then(() => Emitir_Lote(Lote_Id))
    .catch((Error_Lote) => console.error(`❌ Lote ${Lote_Id}:`, Error_Lote.message))
    .finally(() => Programados.delete(Lote_Id));
  return Cola_Lotes;
}

function Emision_Pendiente(Lote_Id) {
  return Programados.has(Number(Lote_Id));
}

// La emisión no pudo empezar: el lote queda como estaba, con el motivo, y el
// admin recibe un aviso crítico (aviso grande en el panel y correo).
function Detener_Emision(Lote, Tipo, Mensaje) {
  const Estado = Lote.estado === 'emitiendo' ? 'aprobada' : Lote.estado;
  Base_Datos.prepare("UPDATE lotes_solicitados SET estado = ?, motivo = ?, actualizado_en = datetime('now') WHERE id = ?").run(Estado, Mensaje, Lote.id);
  const Institucion = Base_Datos.prepare('SELECT nombre FROM instituciones WHERE id = ?').get(Lote.institucion_id);
  Notificaciones.Crear_Notificacion({
    Tipo, Nivel: 'critico', Institucion_Id: Lote.institucion_id, Lote_Id: Lote.id,
    Titulo: Tipo === 'gas_insuficiente' ? 'Gas insuficiente: un lote no se puede emitir' : 'Emisión de un lote detenida',
    Mensaje: `"${Lote.nombre}" de ${Institucion?.nombre || 'una institución'}: ${Mensaje} Cuando lo resuelvas, pulsa "Emitir ahora" en Solicitudes de lotes.`,
  });
}

function Base_Url_Servidor() {
  const Base = process.env.PUBLIC_VERIFY_URL?.trim();
  if (!Base) throw new Error('falta PUBLIC_VERIFY_URL en backend/.env (es la dirección que va en el QR).');
  return Base;
}

async function Emitir_Lote(Lote_Id) {
  const Lote = Leer_Lote(Lote_Id);
  if (!Lote || !['aprobada', 'emitiendo', 'emitida_parcial'].includes(Lote.estado)) return;

  const Emitidas = new Set(Base_Datos.prepare("SELECT lower(wallet_alumno) AS wallet FROM emisiones WHERE lote_solicitud_id = ? AND estado = 'nft_transferido'")
    .all(Lote.id).map((Fila) => Fila.wallet));
  const Pendientes = JSON.parse(Lote.estudiantes_json || '[]').filter((Estudiante) => !Emitidas.has(String(Estudiante.wallet).toLowerCase()));
  if (!Pendientes.length) return Finalizar_Lote(Lote.id);

  const Modo = Lote.red || Configuracion_Red.Obtener_Modo_Activo();
  let Red, Base_Url, Bytes_Plantilla, Gas;
  try {
    Red = await Configuracion_Red.Validar_Red(Modo);
    Base_Url = Base_Url_Servidor();
    Bytes_Plantilla = fs.readFileSync(Ruta_Plantilla_Existente(Obtener_Plantilla(Lote.plantilla_id, { rol: 'admin' })));
    Gas = await Estimar_Gas(Modo, Pendientes.length);
  } catch (Error_Inicio) {
    return Detener_Emision(Lote, 'emision_bloqueada', `no se pudo iniciar la emisión: ${Error_Inicio.message}`);
  }
  if (!Gas.suficiente) {
    return Detener_Emision(Lote, 'gas_insuficiente', `la wallet emisora tiene ${Gas.saldo} ETH en ${Gas.red} y faltan ${Pendientes.length} certificados, que necesitan unos ${Gas.necesario} ETH.`);
  }
  Notificaciones.Resolver_Notificaciones('gas_insuficiente', Lote.id);
  Notificaciones.Resolver_Notificaciones('emision_bloqueada', Lote.id);

  Base_Datos.prepare('UPDATE lotes_solicitados SET red = ? WHERE id = ?').run(Modo, Lote.id);
  Cambiar_Estado_Lote(Lote.id, 'emitiendo');
  console.log(`\n⛓️ Lote ${Lote.id} ("${Lote.nombre}"): ${Pendientes.length} certificado(s) en modo ${Modo}`);

  for (const Estudiante of Pendientes) {
    En_Proceso.set(Lote.id, String(Estudiante.wallet).toLowerCase());
    const Registro = {
      lote_id: `lote-${Lote.id}`,
      lote_solicitud_id: Lote.id,
      nombre_alumno: Estudiante.nombre,
      wallet_alumno: Estudiante.wallet,
      institucion_id: Lote.institucion_id,
      red: Modo,
    };
    try {
      const Base = await Emision.Preparar_Pdf_Base(Estudiante.nombre, Bytes_Plantilla, Red);
      Registro.pdf_cid = Base.pdf_cid;
      const Resultado = await Emision.Emitir_Certificado({
        Red, Nombre_Alumno: Estudiante.nombre, Wallet_Alumno: Estudiante.wallet, Pdf_Cid: Base.pdf_cid, Base_Url,
      });
      Emision.Guardar_Emision({ ...Registro, ...Resultado });
    } catch (Error_Minteo) {
      console.error(`❌ ${Estudiante.nombre}:`, Error_Minteo.message);
      Emision.Guardar_Emision({ ...Registro, estado: 'error_minteo', error: Error_Minteo.message });
    }
  }
  En_Proceso.delete(Lote.id);
  return Finalizar_Lote(Lote.id);
}

// Cierra un lote: "emitida" si todos sus certificados llegaron, si no
// "emitida_parcial" y un aviso para el admin.
function Finalizar_Lote(Lote_Id) {
  const Lote = Leer_Lote(Lote_Id);
  const Certificados = Certificados_Del_Lote(Lote);
  const Con_Error = Certificados.filter((C) => C.estado !== 'emitido').length;
  if (!Con_Error) {
    Notificaciones.Resolver_Notificaciones('lote_parcial', Lote.id);
    return Cambiar_Estado_Lote(Lote.id, 'emitida');
  }
  const Institucion = Base_Datos.prepare('SELECT nombre FROM instituciones WHERE id = ?').get(Lote.institucion_id);
  Notificaciones.Crear_Notificacion({
    Tipo: 'lote_parcial', Nivel: 'aviso', Institucion_Id: Lote.institucion_id, Lote_Id: Lote.id,
    Titulo: `Lote con certificados fallidos`,
    Mensaje: `"${Lote.nombre}" de ${Institucion?.nombre || 'una institución'}: ${Con_Error} de ${Certificados.length} certificados no se emitieron. Revisa el detalle y pulsa "Reintentar fallidos".`,
  });
  return Cambiar_Estado_Lote(Lote.id, 'emitida_parcial');
}

// ---------- Vigilancia del gas ----------

// Con instituciones en "Confiar", el gas de MAIN debe alcanzar al menos
// para CONFIAR_MINIMO_CERTIFICADOS certificados.
async function Revisar_Gas_Confiar() {
  const Hay_Confiar = Base_Datos.prepare("SELECT COUNT(*) AS n FROM instituciones WHERE confianza = 'confiar'").get().n;
  if (!Hay_Confiar) return Notificaciones.Resolver_Notificaciones('gas_bajo');
  const Minimo = Minimo_Certificados_Confiar();
  try {
    const Gas = await Estimar_Gas('main', Minimo);
    if (Gas.suficiente) return Notificaciones.Resolver_Notificaciones('gas_bajo');
    Notificaciones.Crear_Notificacion({
      Tipo: 'gas_bajo', Nivel: 'critico',
      Titulo: 'Gas bajo en la wallet emisora',
      Mensaje: `Hay ${Hay_Confiar} institución(es) en modo Confiar y la wallet emisora de ${Gas.red} tiene ${Gas.saldo} ETH: alcanza para unos ${Gas.alcanza_para} certificados (mínimo ${Minimo}). Sus lotes no se emitirán solos hasta que recargues gas.`,
    });
  } catch (Error_Red) {
    Notificaciones.Crear_Notificacion({
      Tipo: 'gas_bajo', Nivel: 'critico',
      Titulo: 'No se puede revisar el gas de MAIN',
      Mensaje: `Hay instituciones en modo Confiar y la red MAIN no responde: ${Error_Red.message}`,
    });
  }
}

// Al arrancar: retoma los lotes que quedaron emitiendo y arranca las tareas
// periódicas (webhooks cada 15 s, gas cada 30 min).
function Iniciar_Tareas() {
  for (const Lote of Base_Datos.prepare("SELECT id FROM lotes_solicitados WHERE estado = 'emitiendo'").all()) Programar_Emision(Lote.id);
  setInterval(() => Entregar_Webhooks().catch((Error_Webhook) => console.error('❌ Webhooks:', Error_Webhook.message)), 15000).unref();
  setTimeout(() => Revisar_Gas_Confiar().catch(() => {}), 10000).unref();
  setInterval(() => Revisar_Gas_Confiar().catch(() => {}), 30 * 60 * 1000).unref();
}

module.exports = {
  Precio_Por_Certificado,
  Minimo_Certificados_Confiar,
  Estados_Api,
  Estimar_Gas,
  Describir_Lote_Api,
  Cambiar_Estado_Lote,
  Aprobar_Lote,
  Rechazar_Lote,
  Procesar_Lote_Nuevo,
  Programar_Emision,
  Emision_Pendiente,
  Finalizar_Lote,
  Entregar_Webhooks,
  Firmar_Webhook,
  Revisar_Gas_Confiar,
  Iniciar_Tareas,
};
