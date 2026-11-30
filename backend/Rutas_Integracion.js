// Panel del administrador para la API de integración: activarla por
// institución, sus claves, sus webhooks y el modo de confianza
// ("Hacer seguimiento" / "Confiar"). También las notificaciones y la
// emisión de lotes en el servidor ("Emitir ahora" / "Reintentar fallidos").
const express = require('express');
const crypto = require('crypto');

const Base_Datos = require('./Base_Datos');
const Emision_Lotes = require('./Emision_Lotes');
const Notificaciones = require('./Notificaciones');
const { Hash_Clave } = require('./Rutas_Api');
const { Requerir_Sesion, Requerir_Rol } = require('./Autenticacion');

const Rutas = express.Router();
Rutas.use(Requerir_Sesion, Requerir_Rol('admin'));

const Prefijos_Clave = { test: 'bf_test_', main: 'bf_live_' };

function Leer_Institucion(Peticion, Respuesta) {
  const Institucion = Base_Datos.prepare('SELECT * FROM instituciones WHERE id = ?').get(Number(Peticion.params.id));
  if (!Institucion) Respuesta.status(404).json({ exito: false, mensaje: 'Institución no encontrada.' });
  return Institucion;
}

function Leer_Entorno(Peticion, Respuesta) {
  const Entorno = Peticion.body?.entorno || Peticion.params.entorno;
  if (!Prefijos_Clave[Entorno]) Respuesta.status(400).json({ exito: false, mensaje: 'Entorno inválido: usa "test" o "main".' });
  return Prefijos_Clave[Entorno] ? Entorno : null;
}

function Describir_Integracion(Institucion) {
  return {
    api_habilitada: Boolean(Institucion.api_habilitada),
    confianza: Institucion.confianza,
    minimo_certificados_confiar: Emision_Lotes.Minimo_Certificados_Confiar(),
    claves: Base_Datos.prepare(`
      SELECT id, entorno, prefijo, creado_en, ultimo_uso, revocada_en FROM api_claves
      WHERE institucion_id = ? ORDER BY revocada_en IS NOT NULL, creado_en DESC, id DESC
    `).all(Institucion.id),
    webhooks: Base_Datos.prepare('SELECT entorno, url, creado_en FROM api_webhooks WHERE institucion_id = ?').all(Institucion.id),
    eventos_fallidos: Base_Datos.prepare(`
      SELECT COUNT(*) AS n FROM webhook_eventos WHERE institucion_id = ? AND entregado_en IS NULL AND intentos > 0
    `).get(Institucion.id).n,
  };
}

Rutas.get('/instituciones/:id', (Peticion, Respuesta) => {
  const Institucion = Leer_Institucion(Peticion, Respuesta);
  if (Institucion) Respuesta.json({ exito: true, integracion: Describir_Integracion(Institucion) });
});

// Activa o desactiva la API y cambia el modo de confianza. "Confiar" solo se
// activa si el gas de MAIN alcanza para el mínimo de certificados.
Rutas.put('/instituciones/:id', async (Peticion, Respuesta) => {
  const Institucion = Leer_Institucion(Peticion, Respuesta);
  if (!Institucion) return;
  const { api_habilitada: Api_Habilitada, confianza: Confianza } = Peticion.body || {};
  if (Confianza !== undefined && !['seguimiento', 'confiar'].includes(Confianza)) {
    return Respuesta.status(400).json({ exito: false, mensaje: 'Modo inválido: usa "seguimiento" o "confiar".' });
  }
  if (Confianza === 'confiar' && Institucion.confianza !== 'confiar') {
    const Minimo = Emision_Lotes.Minimo_Certificados_Confiar();
    let Gas;
    try {
      Gas = await Emision_Lotes.Estimar_Gas('main', Minimo);
    } catch (Error_Red) {
      return Respuesta.status(409).json({ exito: false, mensaje: `No se puede activar "Confiar": la red MAIN no responde (${Error_Red.message}).` });
    }
    if (!Gas.suficiente) {
      return Respuesta.status(409).json({
        exito: false,
        mensaje: `No se puede activar "Confiar": la wallet emisora tiene ${Gas.saldo} ETH en ${Gas.red} y alcanza para unos ${Gas.alcanza_para} certificados. Necesita gas para al menos ${Minimo} (unos ${Gas.necesario} ETH).`,
      });
    }
  }
  if (Api_Habilitada !== undefined) Base_Datos.prepare('UPDATE instituciones SET api_habilitada = ? WHERE id = ?').run(Api_Habilitada ? 1 : 0, Institucion.id);
  if (Confianza !== undefined) Base_Datos.prepare('UPDATE instituciones SET confianza = ? WHERE id = ?').run(Confianza, Institucion.id);
  if (Confianza === 'confiar') Emision_Lotes.Revisar_Gas_Confiar().catch(() => {});
  const Actualizada = Base_Datos.prepare('SELECT * FROM instituciones WHERE id = ?').get(Institucion.id);
  Respuesta.json({ exito: true, integracion: Describir_Integracion(Actualizada) });
});

// Crea una clave nueva del entorno y revoca la anterior. El texto completo
// solo se devuelve aquí: se guarda el hash.
Rutas.post('/instituciones/:id/claves', (Peticion, Respuesta) => {
  const Institucion = Leer_Institucion(Peticion, Respuesta);
  const Entorno = Institucion && Leer_Entorno(Peticion, Respuesta);
  if (!Entorno) return;
  const Clave = `${Prefijos_Clave[Entorno]}${crypto.randomBytes(24).toString('base64url')}`;
  Base_Datos.prepare("UPDATE api_claves SET revocada_en = datetime('now') WHERE institucion_id = ? AND entorno = ? AND revocada_en IS NULL").run(Institucion.id, Entorno);
  Base_Datos.prepare('INSERT INTO api_claves (institucion_id, entorno, prefijo, hash, creado_por) VALUES (?, ?, ?, ?, ?)')
    .run(Institucion.id, Entorno, `${Clave.slice(0, 12)}…${Clave.slice(-4)}`, Hash_Clave(Clave), Peticion.Usuario.id);
  console.log(`🔑 Clave ${Entorno} creada para "${Institucion.nombre}" por ${Peticion.Usuario.correo}`);
  Respuesta.status(201).json({ exito: true, clave: Clave, integracion: Describir_Integracion(Institucion) });
});

Rutas.delete('/claves/:id', (Peticion, Respuesta) => {
  const Resultado = Base_Datos.prepare("UPDATE api_claves SET revocada_en = datetime('now') WHERE id = ? AND revocada_en IS NULL").run(Number(Peticion.params.id));
  if (!Resultado.changes) return Respuesta.status(404).json({ exito: false, mensaje: 'Clave activa no encontrada.' });
  Respuesta.json({ exito: true });
});

// Guarda la URL del webhook del entorno. El secreto de firma se crea la
// primera vez (o al pedir regenerarlo) y solo se devuelve en ese momento.
Rutas.put('/instituciones/:id/webhook', (Peticion, Respuesta) => {
  const Institucion = Leer_Institucion(Peticion, Respuesta);
  const Entorno = Institucion && Leer_Entorno(Peticion, Respuesta);
  if (!Entorno) return;
  const Url = String(Peticion.body?.url || '').trim();
  let Url_Valida = null;
  try {
    Url_Valida = new URL(Url);
  } catch (_) { /* inválida */ }
  if (!Url_Valida || Url_Valida.protocol !== 'https:') return Respuesta.status(400).json({ exito: false, mensaje: 'La URL del webhook debe empezar con https://.' });

  const Existente = Base_Datos.prepare('SELECT * FROM api_webhooks WHERE institucion_id = ? AND entorno = ?').get(Institucion.id, Entorno);
  const Secreto = !Existente || Peticion.body?.regenerar_secreto ? `whsec_${crypto.randomBytes(24).toString('base64url')}` : null;
  if (Existente) {
    Base_Datos.prepare('UPDATE api_webhooks SET url = ?, secreto = COALESCE(?, secreto) WHERE institucion_id = ? AND entorno = ?').run(Url, Secreto, Institucion.id, Entorno);
  } else {
    Base_Datos.prepare('INSERT INTO api_webhooks (institucion_id, entorno, url, secreto) VALUES (?, ?, ?, ?)').run(Institucion.id, Entorno, Url, Secreto);
  }
  Respuesta.json({ exito: true, secreto: Secreto, integracion: Describir_Integracion(Institucion) });
});

Rutas.delete('/instituciones/:id/webhook/:entorno', (Peticion, Respuesta) => {
  const Institucion = Leer_Institucion(Peticion, Respuesta);
  const Entorno = Institucion && Leer_Entorno(Peticion, Respuesta);
  if (!Entorno) return;
  Base_Datos.prepare('DELETE FROM api_webhooks WHERE institucion_id = ? AND entorno = ?').run(Institucion.id, Entorno);
  Base_Datos.prepare('DELETE FROM webhook_eventos WHERE institucion_id = ? AND entorno = ? AND entregado_en IS NULL').run(Institucion.id, Entorno);
  Respuesta.json({ exito: true, integracion: Describir_Integracion(Institucion) });
});

// ---------- Emisión en el servidor ----------

// "Emitir ahora" (lote aprobado) o "Reintentar fallidos" (emisión parcial):
// emite en el servidor los certificados que falten, en la red del lote.
Rutas.post('/lotes/:id/emitir', (Peticion, Respuesta) => {
  const Lote = Base_Datos.prepare("SELECT * FROM lotes_solicitados WHERE id = ? AND estado IN ('aprobada', 'emitida_parcial')").get(Number(Peticion.params.id));
  if (!Lote) return Respuesta.status(404).json({ exito: false, mensaje: 'El lote no está aprobado ni tiene certificados por reintentar.' });
  if (Emision_Lotes.Emision_Pendiente(Lote.id)) return Respuesta.json({ exito: true, mensaje: 'La emisión de este lote ya está en curso.' });
  Base_Datos.prepare('UPDATE lotes_solicitados SET emision_auto = 1, motivo = NULL WHERE id = ?').run(Lote.id);
  Emision_Lotes.Programar_Emision(Lote.id);
  Respuesta.status(202).json({ exito: true, mensaje: 'Emisión iniciada en el servidor. El estado se actualiza solo.' });
});

// ---------- Notificaciones ----------

Rutas.get('/notificaciones', (_Peticion, Respuesta) => {
  const Lista = Notificaciones.Listar_Notificaciones();
  Respuesta.json({
    exito: true,
    notificaciones: Lista,
    sin_leer: Lista.filter((Notificacion) => !Notificacion.leida_en).length,
    criticas: Lista.filter((Notificacion) => !Notificacion.leida_en && Notificacion.nivel === 'critico'),
  });
});

Rutas.post('/notificaciones/leidas', (_Peticion, Respuesta) => {
  Notificaciones.Marcar_Todas_Leidas();
  Respuesta.json({ exito: true });
});

Rutas.post('/notificaciones/:id/leida', (Peticion, Respuesta) => {
  Notificaciones.Marcar_Leida(Peticion.params.id);
  Respuesta.json({ exito: true });
});

module.exports = Rutas;
