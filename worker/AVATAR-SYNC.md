# Sincronización de avatares

NuvioSetup es la fuente principal. Avatar Hub recibe cambios en segundo plano.

| | Origen | Destino |
| --- | --- | --- |
| Repositorio | Svein05/NuvioLatinoSetup | holymolybaby/avatar-hub |
| Rama | main | main |
| Carpeta | assets/profile_icons/ | assets/ |

Las subcarpetas y los nombres se conservan. La web de testing también publica
avatares en estos repositorios reales; su entorno no es una cuenta de prueba.

## Publicaciones normales

Ambos paneles usan el mismo Worker y contrato de publicación. Antes de actualizar
la rama principal se registra una operación durable con las rutas afectadas y
referencias Git inmutables. No se guardan imágenes base64 ni secretos en SQLite.
Si no se puede registrar la operación, el lote no se publica.

Una publicación confirmada conserva `{ success, commit, count }` y añade el
estado pendiente de la copia. El borrador se descarta por el éxito del origen;
un fallo del destino nunca exige volver a publicar ese lote.

Solo se revisan las rutas afectadas. Los renombrados de colección copian su
subárbol, sin recorrer el catálogo completo. Se comprueba el contenido anterior
antes de reemplazar o eliminar; cambios externos incompatibles detienen la cola.
Las actualizaciones de rama no usan force. Las respuestas inciertas se verifican
antes de repetir una escritura. Los fallos temporales se reintentan desde 30
segundos hasta una hora, respetando límites de GitHub.

El cron de cinco minutos únicamente recupera operaciones pendientes. No busca
cambios externos ni hace una copia inicial. El usuario prepara la base común.
El cron semanal de pósters se conserva por separado.

## Sync manual

Solo administración puede usar Sync. La comparación completa se inicia mediante
`POST /api/avatars/mirror` con `action: "preview"`. Lee las carpetas de avatares,
no los archivos ajenos a ellas, y presenta altas, reemplazos y eliminaciones.
La comparación vence a los 15 minutos y no modifica ramas.

Para aplicar se requiere `action: "apply"`, el identificador de esa comparación
y `confirm: true`. Se comprueban de nuevo ambas revisiones. Si cambiaron, hay que
comparar otra vez. La aplicación reemplaza solamente el árbol `assets/` del
destino y verifica que su contenido coincida con el origen aprobado.
**Se eliminan todos los sobrantes de esa carpeta**, incluidos archivos ajenos.
El origen y los archivos del destino fuera de `assets/` se conservan.

No hay sincronización inversa ni acciones destructivas al iniciar sesión,
consultar estados, subir un icono o recibir el cron. Un espejo detenido antes de
preparar un commit de destino puede descartarse al pedir una comparación nueva.
Los resultados inciertos con commit preparado requieren verificar primero.

## Rutas y permisos

La autenticación conserva los roles actuales del panel. Las credenciales de
GitHub solo existen como secretos del Worker: GITHUB_TOKEN para el origen y
AVATAR_SYNC_TOKEN para el destino, con permiso de contenido correspondiente.
Nunca se envían al navegador ni de un repositorio al otro.

- `/api/avatars/sync`: estado para colaboradores; reintento para administración.
- `/api/avatars/admin`: revisiones, cola, actividad y refresco autenticado del catálogo de origen; no compara ambos repositorios.
- `/api/avatars/collections`: endpoint anterior bloqueado; las colecciones se editan mediante el lote revisado.
- `/api/avatars/resolve`: resuelve rutas propias mediante renombrados registrados.

Las rutas de avatares reconocibles se reparan al entrar a Cuenta, si existe un
registro explícito del cambio y el archivo nuevo existe. No se adivinan nombres,
no se actualizan URLs externas ni se reemplaza una elección que ya cambió al
leer el perfil. La aceptación en cuentas reales es independiente de los fixtures.

## Despliegue

Conservar clase AvatarSyncCoordinator, namespace, binding y migración existentes.
Un trabajo del motor anterior debe terminar antes del cambio; el coordinador
nuevo bloquea su activación si encuentra una copia antigua pendiente. No se
borran sus tablas ni se repite la base inicial. El manifiesto histórico de la
raíz del destino queda fuera del espejo nuevo y no es un consumidor activo.

Conservar todos los secretos, allowlists, KV, métricas y el cron de pósters.
AVATAR_SYNC_ENABLED=false detiene la cola sin borrar archivos ni historial.
La compilación local por sí sola no despliega el Worker.

Las ediciones de colección del portal se expanden en operaciones de archivos dentro
del lote. No se ejecutan al guardar el formulario. Los nombres de destino se revisan
y todos los cambios se guardan en un único commit. El endpoint inmediato anterior
rechaza clientes antiguos para evitar escrituras accidentales. Los renombrados usan
los hashes de la revisión validada, sin volver a leer cada archivo desde una rama
que puede cambiar. El destino reutiliza blobs existentes al mover las imágenes.

El estado y reintento admiten una revisión de publicación concreta en el campo
revision. La consulta no confunde un lote con trabajos posteriores y no lee
GitHub ni compara catálogos: consulta la operación durable. El reintento requiere
administración y solo actúa sobre esa revisión si es la primera bloqueada.
La UI puede seguir ambos commits en la misma pantalla y cerrar el seguimiento
sin cancelar la copia. Un origen confirmado nunca se publica de nuevo para
recuperar el destino.
