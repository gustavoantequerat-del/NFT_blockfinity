const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const Configuracion_Red = require('./Configuracion_Red');
const { Secreto_Jwt, Requerir_Sesion, Requerir_Rol } = require('./Autenticacion');
const Rutas_Sesion = require('./Rutas_Sesion');
const Rutas_Panel = require('./Rutas_Panel');
const Rutas_Publicas = require('./Rutas_Publicas');
const Rutas_Certificados = require('./Rutas_Certificados');
const Marca = require('./Marca_Institucion');

if (!Secreto_Jwt) {
  console.error('ERROR: JWT_SECRET no está definido en backend/.env');
  process.exit(1);
}

// Un error async no capturado (ej. un timeout de Web3) no debe tumbar el servidor.
process.on('unhandledRejection', (Error_Async) => console.error('⚠️ unhandledRejection:', Error_Async));

const Aplicacion = express();
// Detrás de Caddy/nginx en la misma máquina: así req.protocol es https y los
// enlaces de recuperación de contraseña salen con la URL correcta.
Aplicacion.set('trust proxy', 'loopback');
const Puerto = Number(process.env.PORT) || 3000;
const Carpeta_Frontend = path.join(__dirname, '..', 'frontend');

// /masivo/emitir recibe todos los certificados preparados en un solo JSON.
Aplicacion.use(express.json({ limit: '15mb' }));
Aplicacion.use(express.static(Carpeta_Frontend, { index: false }));
Aplicacion.use(Marca.Url_Logos, express.static(Marca.Carpeta_Logos));

// Rutas de la app (todas sirven el mismo index.html; el frontend decide la vista):
//   /login             estudiantes y administradores institucionales
//   /admin             administrador de la plataforma
//   /registro          registro de estudiantes de la institución principal
//   /registro_<slug>   registro de estudiantes de una institución
//   /invitado          landing pública con "Comprobar" (verificación)
//   /verificar         verificación pública
// La raíz va a /login, salvo que venga del QR de un certificado (?token=…).
const Enviar_App = (_Peticion, Respuesta) => Respuesta.sendFile(path.join(Carpeta_Frontend, 'index.html'));
Aplicacion.get('/', (Peticion, Respuesta, Siguiente) => (Peticion.query.token || Peticion.query.cid ? Siguiente() : Respuesta.redirect('/login')), Enviar_App);
Aplicacion.get(['/login', '/admin', '/verificar', '/invitado', '/registro', /^\/registro_[a-z0-9_]+\/?$/i], Enviar_App);

// API pública para LMS (clave de institución) y su administración.
Aplicacion.use('/api/v1', require('./Rutas_Api').Rutas);
Aplicacion.use('/api/panel/integracion', require('./Rutas_Integracion'));
Aplicacion.use('/api', Rutas_Sesion);
Aplicacion.use('/api/publico', Rutas_Publicas);
Aplicacion.use('/api/panel/plantillas', require('./Rutas_Plantillas').Rutas);
Aplicacion.use('/api/panel', Rutas_Panel);
Aplicacion.use('/api/certificados', Requerir_Sesion, Requerir_Rol('admin'), Rutas_Certificados);

Aplicacion.use('/api', (_Peticion, Respuesta) => Respuesta.status(404).json({ exito: false, mensaje: 'Ruta no encontrada.' }));

// Errores de Express (JSON mal formado, archivo inválido de multer, etc.).
Aplicacion.use((Error_Express, Peticion, Respuesta, _Siguiente) => {
  console.error('❌', Error_Express.message);
  // La API v1 responde siempre con { exito, codigo, mensaje }.
  if (Peticion.originalUrl.startsWith('/api/v1')) {
    const Muy_Grande = Error_Express.type === 'entity.too.large';
    return Respuesta.status(Muy_Grande ? 413 : 400).json({
      exito: false,
      codigo: Muy_Grande ? 'lote_muy_grande' : 'json_invalido',
      mensaje: Muy_Grande ? 'El cuerpo de la petición es demasiado grande.' : 'El cuerpo no es JSON válido.',
    });
  }
  const Es_Subida = Error_Express.name === 'MulterError' || Error_Express.status === 400;
  const Mensaje = Error_Express.code === 'LIMIT_FILE_SIZE' ? 'El archivo supera el tamaño permitido (logo: 1 MB, plantilla: 15 MB).' : Error_Express.message;
  Respuesta.status(Es_Subida ? 400 : Error_Express.status || 500).json({ exito: false, mensaje: Mensaje || 'Error inesperado.' });
});

Aplicacion.listen(Puerto, async () => {
  console.log(`\nServidor corriendo en http://localhost:${Puerto}`);
  console.log('Login: /login  ·  Admin: /admin  ·  Registro: /registro y /registro_<institución>  ·  Invitados: /invitado');

  // Se informa el estado de ambas redes, pero el servidor arranca igual: el
  // admin puede corregir el .env o cambiar de modo sin perder el panel.
  for (const Modo of Configuracion_Red.Modos_Validos) {
    const Red = await Configuracion_Red.Describir_Red(Modo);
    const Marca = Red.activo ? '▶' : ' ';
    if (Red.operativa) console.log(`${Marca} ${Modo.toUpperCase()}: ${Red.nombre_red} · emisora ${Red.wallet_emisora} · saldo ${Red.saldo}`);
    else console.log(`${Marca} ${Modo.toUpperCase()}: no disponible → ${Red.error}`);
  }
  console.log(`Modo activo: ${Configuracion_Red.Obtener_Modo_Activo().toUpperCase()} (se cambia desde Configuración en el panel)\n`);
  // Lotes que quedaron emitiendo, webhooks pendientes y vigilancia del gas.
  require('./Emision_Lotes').Iniciar_Tareas();
});
