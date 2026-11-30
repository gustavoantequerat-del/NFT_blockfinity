// API de integración (admin): tarjeta de la institución (API habilitada,
// "Hacer seguimiento" / "Confiar", claves y webhooks) y notificaciones, con
// el aviso grande de los críticos arriba de todas las pantallas.
import { Llamar_Api } from './Api.js';
import { Rol_Actual } from './Estado.js';
import { Registrar_Pantalla, Mostrar_Pantalla } from './Navegacion.js';
import { Por_Id, Escapar, Formatear_Fecha, Mostrar_Aviso, Etiqueta_Estado } from './Utilidades.js';

// ---------- Notificaciones ----------

let Notificaciones = [];
let Temporizador_Avisos = null;

export async function Cargar_Notificaciones() {
  if (Rol_Actual() !== 'admin') return;
  const Datos = await Llamar_Api('/api/panel/integracion/notificaciones');
  Notificaciones = Datos.notificaciones;
  const Insignia = Por_Id('menu-notificaciones');
  Insignia.hidden = !Datos.sin_leer;
  Insignia.textContent = Datos.sin_leer;
  Pintar_Alerta(Datos.criticas);
  if (!Por_Id('lista-notificaciones').closest('.pantalla').hidden) Pintar_Notificaciones();
}

// Se revisan al entrar y cada minuto mientras el admin tenga el panel abierto.
export function Iniciar_Avisos() {
  Cargar_Notificaciones().catch(() => {});
  if (!Temporizador_Avisos) Temporizador_Avisos = setInterval(() => Cargar_Notificaciones().catch(() => {}), 60000);
}

function Pintar_Alerta(Criticas) {
  const Alerta = Por_Id('alerta-critica');
  Alerta.hidden = !Criticas.length;
  if (!Criticas.length) return;
  const [Primera, ...Resto] = Criticas;
  Alerta.innerHTML = `
    <div class="alerta-critica-icono"><svg class="icono"><use href="#i-alerta"/></svg></div>
    <div class="alerta-critica-cuerpo">
      <p class="alerta-critica-antetitulo">Atención requerida · ${Criticas.length} aviso${Criticas.length === 1 ? '' : 's'} crítico${Criticas.length === 1 ? '' : 's'}</p>
      <h2>${Escapar(Primera.titulo)}</h2>
      <p>${Escapar(Primera.mensaje)}</p>
      ${Resto.length ? `<ul>${Resto.slice(0, 3).map((N) => `<li><b>${Escapar(N.titulo)}</b> · ${Escapar(N.mensaje)}</li>`).join('')}</ul>` : ''}
    </div>
    <div class="alerta-critica-acciones">
      <button class="boton boton--grande alerta-critica-boton" type="button" data-pantalla-ir="solicitudes">Ir a Solicitudes de lotes</button>
      <button class="boton boton--fantasma" type="button" data-pantalla-ir="notificaciones">Ver todas</button>
      <a class="enlace" data-accion="Marcar_Leida" data-id="${Primera.id}">Marcar como resuelta</a>
    </div>`;
}

function Pintar_Notificaciones() {
  Por_Id('lista-notificaciones').innerHTML = Notificaciones.map((N) => {
    const Detalles = N.datos?.detalles?.length
      ? `<details class="notificacion-detalles"><summary>Ver ${N.datos.detalles.length} error${N.datos.detalles.length === 1 ? '' : 'es'}</summary><ul>${N.datos.detalles.map((D) => `<li>${D.fila ? `Fila ${D.fila} · ` : ''}<span class="mono">${Escapar(D.campo)}</span>: ${Escapar(D.error)}</li>`).join('')}</ul></details>`
      : '';
    return `
      <article class="notificacion notificacion--${N.nivel}${N.leida_en ? ' notificacion--leida' : ''}">
        <div class="notificacion-cabecera">
          <span class="etiqueta etiqueta--${N.nivel === 'critico' ? 'error' : 'aviso'}">${N.nivel === 'critico' ? 'crítico' : 'aviso'}</span>
          <b>${Escapar(N.titulo)}</b>
          <time>${Formatear_Fecha(N.creado_en)}</time>
        </div>
        <p>${Escapar(N.mensaje)}</p>
        ${Detalles}
        <div class="notificacion-acciones">
          ${N.institucion_id ? `<a class="enlace" data-accion="Abrir_Institucion" data-id="${N.institucion_id}">${Escapar(N.institucion_nombre || 'Ver institución')}</a>` : ''}
          ${N.lote_id ? '<a class="enlace" data-pantalla-ir="solicitudes">Ver en Solicitudes</a>' : ''}
          ${N.leida_en ? `<small>Leída ${Formatear_Fecha(N.leida_en)}</small>` : `<button class="boton boton--chico" type="button" data-accion="Marcar_Leida" data-id="${N.id}">Marcar como leída</button>`}
        </div>
      </article>`;
  }).join('') || '<div class="vacio"><p>No hay notificaciones.</p></div>';
}

Registrar_Pantalla('notificaciones', { Titulo: 'Notificaciones', Roles: ['admin'], Al_Mostrar: Cargar_Notificaciones });

async function Marcar_Leida(Nodo) {
  await Llamar_Api(`/api/panel/integracion/notificaciones/${Nodo.dataset.id}/leida`, { json: {} });
  await Cargar_Notificaciones();
}

async function Marcar_Todas_Leidas() {
  await Llamar_Api('/api/panel/integracion/notificaciones/leidas', { json: {} });
  await Cargar_Notificaciones();
}

// ---------- Tarjeta de integración de una institución ----------

const Entornos = [
  { Clave: 'test', Nombre: 'Prueba', Detalle: 'Testnet, sin costo. Para que el LMS pruebe la integración.' },
  { Clave: 'main', Nombre: 'Real', Detalle: 'Red principal. Emite certificados oficiales y descuenta Credits.' },
];
let Institucion_Id = null;
let Secreto_Visible = '';

export async function Pintar_Integracion(Id) {
  Institucion_Id = Id;
  const { integracion: Integracion } = await Llamar_Api(`/api/panel/integracion/instituciones/${Id}`);
  Pintar_Tarjeta(Integracion);
}

function Pintar_Tarjeta(I) {
  const Webhook = (Entorno) => I.webhooks.find((W) => W.entorno === Entorno);
  Por_Id('det-integracion').innerHTML = `
    <div class="integracion-cabecera">
      <div>
        <h2>API e integración</h2>
        <p class="ayuda">El LMS de la institución crea lotes con <span class="mono">POST ${Escapar(window.location.origin)}/api/v1/lotes</span> y su clave.</p>
      </div>
      <label class="interruptor">
        <input type="checkbox" data-accion-cambio="Cambiar_Api_Habilitada" ${I.api_habilitada ? 'checked' : ''} />
        <span class="interruptor-pista"></span><span>API ${I.api_habilitada ? 'habilitada' : 'deshabilitada'}</span>
      </label>
    </div>

    <h3>Aprobación de lotes</h3>
    <div class="opciones-confianza">
      <button class="opcion-confianza${I.confianza === 'seguimiento' ? ' activa' : ''}" type="button" data-accion="Cambiar_Confianza" data-confianza="seguimiento">
        <b>Hacer seguimiento</b><small>Cada lote espera tu autorización en Solicitudes de lotes.</small>
      </button>
      <button class="opcion-confianza${I.confianza === 'confiar' ? ' activa' : ''}" type="button" data-accion="Cambiar_Confianza" data-confianza="confiar">
        <b>Confiar</b><small>Si alcanzan sus Credits y el gas, cada lote se aprueba y se emite solo. Se activa solo si el gas de MAIN alcanza para ${I.minimo_certificados_confiar} certificados.</small>
      </button>
    </div>

    <h3>Claves de API</h3>
    <div class="claves-api">
      ${Entornos.map((E) => {
        const Activa = I.claves.find((C) => C.entorno === E.Clave && !C.revocada_en);
        return `
          <div class="clave-api">
            <div><b>Clave ${E.Nombre.toLowerCase()}</b><small>${E.Detalle}</small></div>
            <div>${Activa
              ? `<span class="mono">${Escapar(Activa.prefijo)}</span><small>Creada ${Formatear_Fecha(Activa.creado_en)} · ${Activa.ultimo_uso ? `último uso ${Formatear_Fecha(Activa.ultimo_uso)}` : 'sin uso todavía'}</small>`
              : '<span class="texto-tenue">Sin clave</span>'}</div>
            <div class="acciones-derecha">
              <button class="boton boton--chico${Activa ? '' : ' boton--primario'}" type="button" data-accion="Generar_Clave" data-entorno="${E.Clave}" data-reemplaza="${Activa ? 1 : 0}">${Activa ? 'Regenerar' : 'Generar'}</button>
              ${Activa ? `<button class="boton boton--chico boton--peligro" type="button" data-accion="Revocar_Clave" data-id="${Activa.id}">Revocar</button>` : ''}
            </div>
          </div>`;
      }).join('')}
    </div>
    <div class="secreto-nuevo" id="secreto-nuevo" hidden></div>

    <h3>Webhooks <small class="texto-tenue">(opcional)</small></h3>
    ${Entornos.map((E) => {
      const Actual = Webhook(E.Clave);
      return `
        <form class="fila-formulario webhook-fila" data-formulario="Guardar_Webhook" data-entorno="${E.Clave}">
          <label class="campo"><span>Webhook ${E.Nombre.toLowerCase()}</span><input class="entrada mono" name="url" type="url" placeholder="https://lms.ejemplo.com/webhooks/blockfinity" value="${Escapar(Actual?.url || '')}" required /></label>
          <button class="boton" type="submit">Guardar</button>
          ${Actual ? `<button class="boton" type="button" data-accion="Regenerar_Secreto" data-entorno="${E.Clave}">Nuevo secreto</button>
          <button class="boton boton--peligro" type="button" data-accion="Quitar_Webhook" data-entorno="${E.Clave}">Quitar</button>` : ''}
        </form>`;
    }).join('')}
    ${I.eventos_fallidos ? `<p class="texto-error">${I.eventos_fallidos} evento(s) de webhook sin entregar: se reintentan solos.</p>` : ''}`;
}

// Las claves y los secretos solo se ven una vez, al crearlos.
function Mostrar_Secreto(Titulo, Valor) {
  Secreto_Visible = Valor;
  const Caja = Por_Id('secreto-nuevo');
  Caja.hidden = false;
  Caja.innerHTML = `
    <b>${Escapar(Titulo)}</b>
    <p class="ayuda">Cópiala ahora y entrégala por un canal seguro: no se vuelve a mostrar.</p>
    <div class="secreto-valor"><code class="mono">${Escapar(Valor)}</code><button class="boton boton--primario boton--chico" type="button" data-accion="Copiar_Secreto">Copiar</button></div>`;
}

async function Copiar_Secreto() {
  await navigator.clipboard?.writeText(Secreto_Visible).catch(() => {});
  Mostrar_Aviso('Copiado al portapapeles.');
}

async function Actualizar(Datos_Envio, Metodo = 'PUT', Ruta = '') {
  const Datos = await Llamar_Api(`/api/panel/integracion/instituciones/${Institucion_Id}${Ruta}`, { metodo: Metodo, json: Datos_Envio });
  Pintar_Tarjeta(Datos.integracion);
  return Datos;
}

async function Cambiar_Api_Habilitada(Casilla) {
  try {
    await Actualizar({ api_habilitada: Casilla.checked });
    Mostrar_Aviso(Casilla.checked ? 'API habilitada.' : 'API deshabilitada: sus claves dejan de funcionar hasta volver a habilitarla.');
  } catch (Error_Api) {
    Casilla.checked = !Casilla.checked;
    throw Error_Api;
  }
}

async function Cambiar_Confianza(Nodo) {
  await Actualizar({ confianza: Nodo.dataset.confianza });
  Mostrar_Aviso(Nodo.dataset.confianza === 'confiar' ? 'Modo Confiar activo: sus lotes se aprobarán y emitirán solos.' : 'Modo Hacer seguimiento: cada lote espera tu autorización.');
}

async function Generar_Clave(Nodo) {
  const Entorno = Entornos.find((E) => E.Clave === Nodo.dataset.entorno);
  if (Nodo.dataset.reemplaza === '1' && !confirm(`La clave ${Entorno.Nombre.toLowerCase()} actual dejará de funcionar al instante. ¿Generar una nueva?`)) return;
  const Datos = await Actualizar({ entorno: Entorno.Clave }, 'POST', '/claves');
  Mostrar_Secreto(`Clave ${Entorno.Nombre.toLowerCase()}`, Datos.clave);
}

async function Revocar_Clave(Nodo) {
  if (!confirm('La clave dejará de funcionar al instante. ¿Revocarla?')) return;
  await Llamar_Api(`/api/panel/integracion/claves/${Nodo.dataset.id}`, { metodo: 'DELETE' });
  Mostrar_Aviso('Clave revocada.');
  await Pintar_Integracion(Institucion_Id);
}

async function Guardar_Webhook(Formulario, Regenerar = false) {
  const Datos = await Actualizar({ entorno: Formulario.dataset.entorno, url: Formulario.url.value, regenerar_secreto: Regenerar }, 'PUT', '/webhook');
  if (Datos.secreto) Mostrar_Secreto(`Secreto de firma del webhook ${Formulario.dataset.entorno === 'main' ? 'real' : 'de prueba'}`, Datos.secreto);
  else Mostrar_Aviso('Webhook guardado.');
}

async function Regenerar_Secreto(Nodo) {
  if (!confirm('El secreto actual dejará de servir para verificar las firmas. ¿Generar uno nuevo?')) return;
  await Guardar_Webhook(Nodo.closest('form'), true);
}

async function Quitar_Webhook(Nodo) {
  if (!confirm('Se dejarán de enviar eventos a esta URL. ¿Quitar el webhook?')) return;
  await Actualizar(undefined, 'DELETE', `/webhook/${Nodo.dataset.entorno}`);
  Mostrar_Aviso('Webhook quitado.');
}

// ---------- Emisión en el servidor (Solicitudes de lotes) ----------

async function Emitir_En_Servidor(Nodo) {
  const { mensaje: Mensaje } = await Llamar_Api(`/api/panel/integracion/lotes/${Nodo.dataset.id}/emitir`, { json: {} });
  Mostrar_Aviso(Mensaje);
  Mostrar_Pantalla('solicitudes');
}

// Celda "Estado" de un lote, con el motivo si la emisión se detuvo.
export function Estado_Lote(L) {
  const Estado = L.emitiendo_ahora && L.estado !== 'emitiendo' ? 'emitiendo' : L.estado;
  return `${Etiqueta_Estado(Estado)}${L.red ? ` <small class="sub-celda">${Escapar(L.red)}</small>` : ''}${L.motivo ? `<small class="sub-celda texto-error">${Escapar(L.motivo)}</small>` : ''}`;
}

export const Acciones = {
  Marcar_Leida, Marcar_Todas_Leidas, Cambiar_Api_Habilitada, Cambiar_Confianza, Generar_Clave, Revocar_Clave,
  Copiar_Secreto, Regenerar_Secreto, Quitar_Webhook, Emitir_En_Servidor,
};
export const Formularios = { Guardar_Webhook: (Formulario) => Guardar_Webhook(Formulario) };
