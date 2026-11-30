// Avisos para el administrador: se ven en el panel (campana y, los críticos,
// un aviso grande arriba de todas las pantallas) y los críticos además
// llegan por correo a las cuentas de administrador.
const Base_Datos = require('./Base_Datos');
const Correo = require('./Correo');

// Un aviso del mismo tipo (y del mismo lote, si tiene) que siga sin leer no
// se repite: así un problema que persiste no llena la lista. Con Unica en
// false se guarda siempre (ej. cada intento rechazado de la API).
function Crear_Notificacion({ Tipo, Nivel = 'aviso', Institucion_Id = null, Lote_Id = null, Titulo, Mensaje, Datos = null, Unica = true }) {
  const Repetida = Unica && Base_Datos.prepare('SELECT id FROM notificaciones WHERE tipo = ? AND leida_en IS NULL AND lote_id IS ?').get(Tipo, Lote_Id);
  if (Repetida) return Repetida.id;

  const Resultado = Base_Datos.prepare(`
    INSERT INTO notificaciones (tipo, nivel, institucion_id, lote_id, titulo, mensaje, datos_json) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(Tipo, Nivel, Institucion_Id, Lote_Id, Titulo, Mensaje, Datos ? JSON.stringify(Datos) : null);
  console.log(`🔔 [${Nivel}] ${Titulo}: ${Mensaje}`);

  if (Nivel === 'critico') {
    for (const Admin of Base_Datos.prepare("SELECT correo FROM usuarios WHERE rol = 'admin' AND (estado IS NULL OR estado = 'activo')").all()) {
      Correo.Enviar_Correo({
        Para: Admin.correo,
        Asunto: `⚠️ ${Titulo} · Certificados NFT`,
        Html: `<p><b>${Escapar_Html(Titulo)}</b></p><p>${Escapar_Html(Mensaje)}</p><p>Revísalo en el panel de administración.</p>`,
      }).catch(() => {});
    }
  }
  return Number(Resultado.lastInsertRowid);
}

function Escapar_Html(Texto) {
  return String(Texto ?? '').replace(/[<>&"]/g, (Caracter) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[Caracter]);
}

// Marca como resueltos los avisos de un tipo (ej. el gas ya alcanza).
function Resolver_Notificaciones(Tipo, Lote_Id) {
  Base_Datos.prepare(`
    UPDATE notificaciones SET leida_en = datetime('now') WHERE tipo = ? AND leida_en IS NULL AND (? IS NULL OR lote_id = ?)
  `).run(Tipo, Lote_Id ?? null, Lote_Id ?? null);
}

function Listar_Notificaciones() {
  return Base_Datos.prepare(`
    SELECT n.id, n.tipo, n.nivel, n.institucion_id, n.lote_id, n.titulo, n.mensaje, n.datos_json, n.creado_en, n.leida_en,
           i.nombre AS institucion_nombre
    FROM notificaciones n LEFT JOIN instituciones i ON i.id = n.institucion_id
    ORDER BY (n.leida_en IS NULL) DESC, n.creado_en DESC, n.id DESC
    LIMIT 100
  `).all().map(({ datos_json: Datos_Json, ...Notificacion }) => ({ ...Notificacion, datos: Datos_Json ? JSON.parse(Datos_Json) : null }));
}

function Marcar_Leida(Id) {
  return Base_Datos.prepare("UPDATE notificaciones SET leida_en = datetime('now') WHERE id = ? AND leida_en IS NULL").run(Number(Id)).changes;
}

function Marcar_Todas_Leidas() {
  Base_Datos.exec("UPDATE notificaciones SET leida_en = datetime('now') WHERE leida_en IS NULL");
}

module.exports = { Crear_Notificacion, Resolver_Notificaciones, Listar_Notificaciones, Marcar_Leida, Marcar_Todas_Leidas };
