# Acceso de clientes a contenido WordPress

11 de diciembre de 2026. Acceso Criu 0.2.0 desplegado y probado en Trip Solutions.

Se añade `/web-access/mcp` para conexiones de clientes por OAuth y `/admin/web-access` para revisar y decidir sus solicitudes. El cliente instala el ZIP, sincroniza WordPress, obtiene un código y completa la autenticación. Criu habilita o rechaza la conexión como último paso; mientras esté pendiente, las lecturas/escrituras no llegan a WordPress. El pago se gestiona por separado.

La clave del MCP administrativo permanece reservada a la administración. Los clientes solo reciben las herramientas de contenido de su sitio: páginas/entradas, campos informativos de Elementor, productos/variaciones existentes e imágenes. Las opciones de extensiones no adaptadas requieren desarrollo adicional.

## Código y datos

- `src/web-access/store.ts`: sitios, permisos, autorizaciones, códigos y tokens; archivo privado `web-access-state.json` junto al estado del Hub. Tokens de cliente guardados como hashes; claves de sitios privadas necesarias para firmar operaciones.
- `src/web-access/oauth.ts`: OAuth/PKCE, registro dinámico de clientes, autorización mediante código temporal de WordPress, vinculación al cliente y recurso MCP, renovación rotatoria y revocación.
- `src/web-access/network.ts`: validación de destinos públicos HTTPS, comprobación DNS y conexión fijada a una dirección validada; no sigue redirecciones.
- `src/web-access/routes.ts`: registro de webs, solicitudes firmadas del plugin, panel y herramientas MCP de contenido. Verificación de permisos en cada operación y comprobación adicional por el plugin.
- `releases/criu-web-access-0.2.0.zip`: paquete distribuible por la sección de descargas del panel; SHA-256 verificado por el servidor.
- Fuente del plugin y guía completa: `C:\Users\gioba\OneDrive\Documentos\Auto's\criu-web-access\README.md`.

## Entorno y operación

Configurar `CRIU_WEB_ACCESS_PUBLIC_URL` con el origen público HTTPS del Hub. Persistir el volumen con `web-access-state.json` y ejecutar una sola instancia del proceso; el almacenamiento JSON actual no coordina réplicas. Conservar los valores privados reales de administración del Hub. Las rutas OAuth estándar y `.well-known` deben llegar al servicio sin un login administrativo delante.

El alta verifica el control de WordPress mediante un desafío pero deja el acceso pendiente. El alta o la reinstalación no reactiva un sitio suspendido. La identidad del sitio deriva de su URL canónica; una clave distinta para una URL existente se rechaza. Cambiar permisos o suspender incrementa la generación y revoca las conexiones. Rehabilitar exige nueva autorización. La administración puede revocar también una conexión individual.

Cada token queda ligado a una web. No existe parámetro de cliente para seleccionar otro sitio o una URL de destino; no se exponen herramientas administrativas generales, Notion ni cPanel. El catálogo de herramientas de cliente se construye con sus permisos. La confirmación de cambios se rige por la aplicación y las instrucciones del usuario; WordPress limita los campos y valida capacidades/condiciones, sin depender de la conversación anterior de Telegram.

## Aprobación final de conexiones (0.2.0)

Los códigos se pueden emitir para una web pendiente, pero no para una suspendida. Cada OAuth nuevo crea una conexión `approval=pending` con `active=false`; sus tokens permiten autenticar el MCP y consultar `web_access_status`, sin acceso al contenido. El panel muestra cada solicitud con aplicación declarada, fecha y permisos. `POST /admin/web-access/review`, protegido por sesión administrativa y CSRF, habilita con permisos limitados o rechaza. Aprobar habilita el token vigente sin reconectar; rechazar invalida tokens/códigos y no permite resucitar esa solicitud. Una nueva vinculación exige nueva revisión, incluso en una web ya habilitada.

Las conexiones anteriores se migran conservando las activas como aprobadas y las revocadas como revocadas. La suspensión global también revoca las pendientes. Mantener `active=false` mientras están pendientes impide que un rollback al servidor anterior las habilite.

Despliegue funcional: `55f134f`. Respaldo previo: `/var/backups/criu-web-access/hub-before-final-approval-20261211T180018Z.tar.gz`, imagen `easypanel/criustudio/wp-criu-registry:before-final-approval-20261211`. Pasaron TypeScript, compilación, integración local y arranque con 34 herramientas administrativas, más pilotos reales de aprobación y rechazo sin tocar contenido. La conexión anterior de Codex continúa aprobada. Evidencia: `C:\Users\gioba\OneDrive\Documentos\Auto's\criu-web-access\APROBACION-FINAL.md`.

Actualización funcional desplegada `bd75238`: si Criu aprueba menos permisos de los solicitados, una renovación que repita la solicitud inicial devuelve solamente los permisos aprobados. La prueba local confirma que no se restauran permisos descartados ni se fuerza reconexión por esa reducción. Health final HTTP 200, 37 sitios WordPress y 2 conexiones Notion conservadas.

## Pruebas

`npm run check` y `npm run build`: pasan.

`node scripts/test-web-access.mjs`: integración HTTP con transporte WordPress simulado; comprueba alta pendiente, habilitación, firma/repetición, CSRF del panel, PKCE, códigos de un uso, vinculación al cliente/recurso, sitios y herramientas aislados, carga de imágenes mayor de 100 KB, rotación, suspensión y almacenamiento por hash.

`node scripts/test-web-access-entry.mjs`: arranca `dist/index.js` con datos temporales, usa el smoke HTTP original, comprueba las 34 herramientas previas y su autenticación, las nuevas rutas de descubrimiento, la navegación y el ZIP descargado con checksum.

El plugin pasó `php -l` y `tests/content-and-auth.php` con PHP 8.3.37 y fixtures. Ninguna de estas pruebas sustituye instalarlo en una copia real de WordPress y verificar los cambios con WooCommerce/Elementor.

## Piloto real y pendientes

Hub desplegado (código funcional `2f6fa16`) y plugin activo en `https://tripsolutions.co/`, sitio elegido por el usuario. Pasaron OAuth/PKCE con el SDK MCP, lectura de 20 campos Elementor, guardado y renderizado de un encabezado Elementor temporal, edición de página y producto simple en borrador, carga/asignación de imagen. Se eliminaron los cuatro objetos temporales y el auxiliar de preparación de Elementor; las autorizaciones temporales se revocaron. Los contenidos publicados no se cambiaron.

Codex local quedó configurado y autenticado como `criu_trip_solutions`, con OAuth y sin la credencial administrativa. El alojamiento respondió HTTP 429 durante las primeras pruebas; se identificaron las peticiones, se mejoró el error para respuestas no JSON y los pilotos completos pasaron espaciando aproximadamente 11 segundos entre peticiones WordPress. No se desactivaron límites ni se reintentan escrituras automáticamente.

`scripts/pilot-trip-solutions.mjs` reproduce el piloto autorizado con objetos temporales y limpieza. Para el piloto Elementor acepta `CRIU_PILOT_ELEMENTOR_PAGE_ID` de una página temporal identificada por título y estado antes de modificar/eliminar. `scripts/connect-trip-codex.mjs` completa el flujo OAuth de la CLI con las credenciales administrativas ya configuradas localmente; no imprime credenciales ni códigos y respalda la configuración antes de agregar la conexión.

Se preservaron 37 sitios WordPress, 2 conexiones Notion y las 34 herramientas administrativas previas. La copia anterior está en `/var/backups/criu-web-access/hub-before-20261211T165134Z.tar.gz`, y la imagen previa tiene la etiqueta `easypanel/criustudio/wp-criu-registry:before-web-access-20261211`.

Evidencia detallada e informes sin secretos: `C:\Users\gioba\OneDrive\Documentos\Auto's\criu-web-access\PILOTO-TRIP-SOLUTIONS.md`.

Pendiente: conectar el MCP personalizado en ChatGPT con la cuenta elegida. Los tours de Trip Solutions usan WooCommerce Bookings; se habilitan sus textos e imágenes, y los precios/reglas de reserva necesitan un adaptador propio. No se publicó un complemento en ChatGPT; el camino implementado es el MCP remoto personalizado con OAuth.

## Tailorpress · 0.2.1

El usuario renombró el producto a Tailorpress el 11 de diciembre de 2026. El plugin, menú, pantalla, OAuth, nombre anunciado del MCP y descarga del panel usan el nuevo nombre. Se conservan los endpoints, identificadores y almacenamiento para actualizar sin reconectar. Repositorio privado del plugin: https://github.com/criustudio/tailorpress. Release v0.2.1: ZIP tailorpress-0.2.1.zip, SHA-256 724BC56C9DDDFB655464B535810DC366930697A1397F9AECC8DFCA2539D725B4. Se mantienen los paquetes anteriores.

Verificación local de esta revisión: PHP/fixtures, TypeScript/build, integración OAuth/aprobación/rechazo y arranque con 34 herramientas previas correctos. La prueba de arranque verifica la descarga del nuevo ZIP. Este cambio no amplía permisos ni modifica operaciones de contenido. Consultar ESTADO-PROYECTO.md local para el resultado del despliegue.

## 12 de diciembre de 2026 — Retorno OAuth bloqueado en navegador

Una vinculación podía aceptar y consumir el código de WordPress y crear su solicitud pendiente, pero no regresar a ChatGPT: la política CSP `form-action 'self'` de la página de autorización bloqueaba el destino externo del POST en Chromium. Al volver a pulsar el botón, la misma ventana y código ya usados se presentaban como código vencido. Las pruebas HTTP previas no aplicaban la política del navegador.

Corregido: únicamente la página de consentimiento permite también el origen del redirect_uri registrado y validado para ese flujo OAuth. Se conservan las restricciones de formularios del panel, PKCE, cookie, caducidad, uso único y aprobación administrativa final. Una ventana OAuth vencida/usada ahora indica reiniciar Conectar desde ChatGPT/Codex, en lugar de atribuirlo al código nuevo de WordPress.

Validación: reproducción en navegador real con dos orígenes locales usando las rutas reales del servidor. Antes: primer envío no volvía al cliente; segundo envío mostraba código usado/vencido. Después: llega al callback, intercambia código por token y mantiene la conexión pendiente de aprobación. Integración HTTP comprueba el origen exacto permitido, panel self-only y que una ventana vencida no consume un código fresco. TypeScript, build, integración completa y smoke con 34 herramientas previas y ZIP verificado correctos. Fixture repetible: node scripts/preview-web-access-oauth.mjs (solo localhost, sin credenciales ni peticiones WordPress de producción).

En producción se observaron tres solicitudes pendientes declaradas ChatGPT antes del cambio, evidencia de que los códigos habían llegado a aceptarse. No se aprobaron ni rechazaron automáticamente. El cliente debe cerrar la ventana antigua, volver a Conectar desde ChatGPT y usar un código nuevo; su revisión final sigue correspondiendo a Criu.

## Protocolo de operaciones y protección ante límites del alojamiento

El Hub valida antes del envío el base64, peso, formato declarado, cabecera y dimensiones de imágenes (JPG/PNG/WebP, hasta 1 MiB y 40 megapíxeles); WordPress conserva la validación final mediante su decodificador. Rechaza cambios vacíos. Los esquemas de herramientas y las reglas de campos/versiones del plugin siguen vigentes. Esta validación no comprueba el origen de una imagen ni sustituye la autorización del usuario: el asistente debe usar el archivo real, nunca fabricar base64.

`src/web-access/protocol.ts` coordina las operaciones de Tailorpress por host: una en ejecución y como máximo una esperando, con 12 segundos mínimos entre el final de un envío y el siguiente. La espera de cola/espaciado se limita a 20 segundos; una solicitud que excede ese límite se descarta antes de enviarla, con un mensaje explícito. Una espera cancelada no abre paso mientras el envío anterior siga activo. Los permisos se vuelven a comprobar después de esperar.

Una respuesta HTTP 429, sea JSON o HTML, activa una pausa persistente que respeta `Retry-After` en segundos o fecha HTTP; sin cabecera se usa 15 minutos, con mínimo de un minuto. También se respeta un 503 con `Retry-After`. Durante la pausa no se envían más operaciones del host. `web_access_status` sigue disponible sin consultar WordPress y añade `processing.state`, `retry_at`, `retry_after_seconds` y el intervalo mínimo. La autenticación y aprobación no cambian; una pausa no requiere revincular.

Las escrituras tienen comprobantes persistentes por sitio/generación/operación y hash del contenido, sin guardar los argumentos ni bytes de imágenes. En subidas se reconoce el mismo archivo incluso con otro nombre. Repetir una escritura completada devuelve los identificadores de su comprobante, marcado `_tailorpress.reused`, sin volver a aplicarla; se debe consultar el objeto para conocer su estado actual. Los comprobantes completados se conservan siete días y hasta 2.000 entradas. Un resultado incierto, o una escritura en curso al reiniciar, no se reenvía: requiere comprobar el objeto/biblioteca. No existe reintento automático de escrituras. Los datos se guardan en `web-access-operations.json` en el mismo volumen privado, y la instalación debe continuar con un único proceso/instancia.

Límites: no hay trabajo de escritura programado después de devolver un error de cola; el asistente debe retomar según el estado. Las operaciones del Bridge administrativo y otros accesos al alojamiento no usan esta cola. El protocolo reduce ráfagas y reintentos, pero no garantiza disponibilidad frente a reglas externas. No desactiva WAF ni modifica permisos. Los archivos que ya se hubieran subido antes de desplegar este protocolo no tienen comprobantes nuevos: consultar primero la biblioteca.

Verificación: `npm run check`, `npm run build`, `node scripts/test-web-access-protocol.mjs`, `node scripts/test-web-access.mjs` y `node scripts/test-web-access-entry.mjs`. Las pruebas ejercitan 429 JSON/HTML con pausa de una hora, pausa y comprobantes tras reinicio, aislamiento, concurrencia, cola agotada/cancelada, revocación durante la espera, rechazo local de imágenes inválidas, deduplicación y escrituras inciertas. El piloto anterior de contenido sigue siendo independiente; estas pruebas no envían contenido de producción.

Incidente Trip Solutions, 12 de diciembre: la nueva conexión ChatGPT está aprobada con los cuatro permisos y tokens vigentes. El registro mostraba ocho subidas correctas en 26 segundos, seguidas de errores. Una sonda desde el servidor del Hub recibió HTTP 429 con `Retry-After: 3600`; desde Windows el desafío respondió 200. Esto acredita un límite según el origen de las solicitudes, sin identificar por sí solo el componente que lo aplica. La zona Cloudflare es accesible; su inventario no mostró un ruleset personalizado de rate limiting. No se cambió ninguna regla del alojamiento ni de Cloudflare.
