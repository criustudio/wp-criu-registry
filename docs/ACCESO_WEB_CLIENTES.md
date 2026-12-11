# Acceso de clientes a contenido WordPress

11 de diciembre de 2026. Implementación local de Acceso Criu 0.1.0.

Se añade `/web-access/mcp` para conexiones de clientes por OAuth y `/admin/web-access` para habilitar, suspender y revocar accesos. El usuario instala el nuevo ZIP, sincroniza WordPress, espera la habilitación de Criu y genera un código de un uso para autorizar su aplicación. El pago se gestiona por separado.

La clave del MCP administrativo permanece reservada a la administración. Los clientes solo reciben las herramientas de contenido de su sitio: páginas/entradas, campos informativos de Elementor, productos/variaciones existentes e imágenes. Las opciones de extensiones no adaptadas requieren desarrollo adicional.

## Código y datos

- `src/web-access/store.ts`: sitios, permisos, autorizaciones, códigos y tokens; archivo privado `web-access-state.json` junto al estado del Hub. Tokens de cliente guardados como hashes; claves de sitios privadas necesarias para firmar operaciones.
- `src/web-access/oauth.ts`: OAuth/PKCE, registro dinámico de clientes, autorización mediante código temporal de WordPress, vinculación al cliente y recurso MCP, renovación rotatoria y revocación.
- `src/web-access/network.ts`: validación de destinos públicos HTTPS, comprobación DNS y conexión fijada a una dirección validada; no sigue redirecciones.
- `src/web-access/routes.ts`: registro de webs, solicitudes firmadas del plugin, panel y herramientas MCP de contenido. Verificación de permisos en cada operación y comprobación adicional por el plugin.
- `releases/criu-web-access-0.1.0.zip`: paquete distribuible por la sección de descargas del panel; SHA-256 verificado por el servidor.
- Fuente del plugin y guía completa: `C:\Users\gioba\OneDrive\Documentos\Auto's\criu-web-access\README.md`.

## Entorno y operación

Configurar `CRIU_WEB_ACCESS_PUBLIC_URL` con el origen público HTTPS del Hub. Persistir el volumen con `web-access-state.json` y ejecutar una sola instancia del proceso; el almacenamiento JSON actual no coordina réplicas. Conservar los valores privados reales de administración del Hub. Las rutas OAuth estándar y `.well-known` deben llegar al servicio sin un login administrativo delante.

El alta verifica el control de WordPress mediante un desafío pero deja el acceso pendiente. El alta o la reinstalación no reactiva un sitio suspendido. La identidad del sitio deriva de su URL canónica; una clave distinta para una URL existente se rechaza. Cambiar permisos o suspender incrementa la generación y revoca las conexiones. Rehabilitar exige nueva autorización. La administración puede revocar también una conexión individual.

Cada token queda ligado a una web. No existe parámetro de cliente para seleccionar otro sitio o una URL de destino; no se exponen herramientas administrativas generales, Notion ni cPanel. El catálogo de herramientas de cliente se construye con sus permisos. La confirmación de cambios se rige por la aplicación y las instrucciones del usuario; WordPress limita los campos y valida capacidades/condiciones, sin depender de la conversación anterior de Telegram.

## Pruebas

`npm run check` y `npm run build`: pasan.

`node scripts/test-web-access.mjs`: integración HTTP con transporte WordPress simulado; comprueba alta pendiente, habilitación, firma/repetición, CSRF del panel, PKCE, códigos de un uso, vinculación al cliente/recurso, sitios y herramientas aislados, carga de imágenes mayor de 100 KB, rotación, suspensión y almacenamiento por hash.

`node scripts/test-web-access-entry.mjs`: arranca `dist/index.js` con datos temporales, usa el smoke HTTP original, comprueba las 34 herramientas previas y su autenticación, las nuevas rutas de descubrimiento, la navegación y el ZIP descargado con checksum.

El plugin pasó `php -l` y `tests/content-and-auth.php` con PHP 8.3.37 y fixtures. Ninguna de estas pruebas sustituye instalarlo en una copia real de WordPress y verificar los cambios con WooCommerce/Elementor.

## Pendiente

Despliegue del Hub, piloto real con HTTPS y conexión desde Codex/ChatGPT reales. Comprobar páginas, imágenes, precios/inventario/variaciones y resultado visual con el tema y extensiones del piloto. No se modificaron ni migraron conexiones existentes. No se publicó un complemento en ChatGPT; el primer camino implementado es el MCP remoto personalizado con OAuth.
