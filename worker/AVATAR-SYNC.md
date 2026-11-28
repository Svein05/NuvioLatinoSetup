# Copia de avatares a Avatar Hub

Nuvio es el origen y Avatar Hub recibe una copia en segundo plano:

| Configuración | Origen | Destino |
| --- | --- | --- |
| Repositorio | `Svein05/NuvioLatinoSetup` | `holymolybaby/avatar-hub` |
| Rama | `main` | `main` |
| Carpeta | `assets/profile_icons/` | `assets/` |

Por ejemplo, `assets/profile_icons/NetflixStyle/Serie/Personaje.webp` se copia a
`assets/NetflixStyle/Serie/Personaje.webp`. Se incluyen WebP, PNG, JPEG y SVG
existentes. No se modifican los requisitos de seguridad de las subidas del panel.
No hay sincronización inversa.

## Activación separada del código

La configuración de este Worker tiene `AVATAR_SYNC_ENABLED` en `"true"` para la
activación autorizada de esta copia. Cada despliegue debe conservar el secreto
`AVATAR_SYNC_TOKEN`. Para instalarlo en otro entorno, desactivar primero esta
opción y aislar los recursos: los repositorios de esta integración son reales.
El origen de la copia es siempre `main`, aunque se use el panel de la web de testing.

Con autorización para desplegar y efectuar la copia inicial:

1. Configurar `AVATAR_SYNC_TOKEN` en los secretos del Worker. Necesita acceso a
   `holymolybaby/avatar-hub` y permisos de contenido de lectura y escritura.
   `GITHUB_TOKEN` sigue siendo la credencial independiente del repositorio origen.
   Usar la entrada interactiva o el panel de Cloudflare; nunca poner el valor del
   secreto en comandos, archivos del proyecto, respuestas o registros.
2. Confirmar que la rama `main` del destino ya existe y permite los commits de esa
   credencial. Verificar que no hay archivos distintos en las rutas que ocupará
   la copia. Los conflictos se detienen sin sobrescribirlos.
3. Confirmar `AVATAR_SYNC_ENABLED` en `"true"` en la configuración efectiva y desplegar
   con `worker/wrangler.jsonc`. Wrangler crea el binding SQLite `AVATAR_SYNC`
   mediante la migración `avatar-sync-v1`; no borrar ni renombrar esa migración
   después de aplicarla. El entrypoint es `src/entry.js`.
4. La comprobación programada inicia la copia dentro de cinco minutos. También se
   puede iniciar con una sesión de administración mediante la acción `retry` del
   endpoint descrito abajo. No se requiere publicar un avatar ficticio.
5. Esperar el estado `completed` y comprobar la revisión, los archivos y el commit
   enlazado en Avatar Hub. Una compilación local no verifica esta aceptación real.

El secreto puede configurarse, desde una terminal interactiva, con el Wrangler
local del proyecto. Este comando modifica la configuración desplegada y requiere
autorización de despliegue:

```powershell
npx wrangler secret put AVATAR_SYNC_TOKEN --config worker/wrangler.jsonc
```

Para detener la sincronización, desplegar con `AVATAR_SYNC_ENABLED` en `"false"`.
Los archivos y el historial de ambos repositorios se conservan. No se deben
eliminar el Durable Object ni su binding para detenerla.

## Publicación y recuperación

La publicación principal conserva `{ success, commit, count }`. Cuando la copia
está habilitada, añade `sync: { status: "pending" }`. El panel descarta el borrador
solo por el éxito principal y muestra el estado de la copia por separado; nunca
vuelve a publicar el lote para corregir un fallo del destino.

Un Durable Object por pareja de repositorios prepara una revisión inmutable,
transfiere hasta tres blobs por alarma y guarda el progreso en SQLite. No mantiene
imágenes base64 en almacenamiento persistente. Antes de publicar comprueba si el
origen o el destino cambiaron; si cambiaron, recalcula desde sus revisiones nuevas.
Las actualizaciones de rama nunca usan `force`.
Los lotes de transferencia se separan por al menos tres segundos para moderar
las solicitudes de escritura durante la copia inicial.

Cada commit de copia incluye `.nuvio-avatar-sync.json` en la raíz del destino.
Ese registro identifica el origen, su revisión y los hashes de los archivos
administrados. Permite recuperar la propiedad de archivos incluso si se pierde
el estado del coordinador. No editarlo ni eliminarlo manualmente.

Solo se eliminan archivos registrados que hayan desaparecido del origen. Los
archivos ajenos se conservan. Archivos idénticos encontrados durante la copia
inicial se adoptan; archivos distintos y modificaciones manuales incompatibles
en avatares administrados detienen la copia. Resolver el conflicto manualmente
antes de reintentar: no existe una opción de sobrescritura forzada.

Una alarma de recuperación se programa antes del trabajo externo. Los fallos
temporales se reintentan desde 30 segundos, duplicando la espera hasta una hora;
se respeta una espera mayor indicada por GitHub. Los errores de permisos,
credenciales y conflictos pasan a `attention` y necesitan intervención. Si no
se confirmó una actualización de rama, primero se lee el destino y se verifica
el contenido, sin repetir a ciegas la escritura incierta.

El cron `*/5 * * * *` recupera notificaciones perdidas y detecta cambios hechos
directamente en GitHub, incluso commits con `[skip ci]`. No reemplaza el cron
semanal de pósters. Las revisiones sin cambios no generan nuevos commits.

## Estado y reintento autenticados

`POST /api/avatars/sync`, cuerpo JSON de hasta 4 KiB:

```json
{ "password": "CONTRASEÑA_DE_COLABORADOR", "email": "", "action": "status" }
```

La autenticación es la misma del panel; este campo no contiene un token de
GitHub. `action: "retry"` requiere el rol de administración, inicia la copia o
reanuda el trabajo detenido. El destino y las rutas no son parámetros del cliente.

Respuesta: `{ success: true, sync, canRetry }`. `sync.status` puede ser
`disabled`, `pending`, `syncing`, `completed` o `attention`. Incluye un mensaje,
`total` y `copied` para el lote actual, fechas en milisegundos, la última
`sourceRevision` completada y su enlace `commit` en el destino cuando existen.
El panel consulta cada 15 segundos mientras hay trabajo y permite actualizar
manualmente; no comunica que ambas publicaciones terminaron por el mero éxito
del repositorio principal.

Los registros del Worker solo indican la fase, el número de fallos y si el error
requiere atención. No contienen cabeceras de autorización, imágenes ni secretos.

## Comprobación antes de integrar

La cobertura de integración incluye copia inicial,
adopción de archivos idénticos, conflictos, preservación de archivos ajenos,
altas/reemplazos/renombrados/eliminaciones, ramas concurrentes, reinicio entre
pasos y actualización de rama incierta. Comprobar también autenticación,
desactivación, reintentos, cron independiente, confirmación principal y estados
del panel. Las pruebas del coordinador usan SQLite y RPC en un runtime workerd
local con GitHub completamente simulado; no escriben en repositorios reales.
`npm run build:worker` valida el bundle y la configuración sin desplegarlos.
