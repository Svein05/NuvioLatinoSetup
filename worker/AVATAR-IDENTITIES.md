# Identidades permanentes y usos de avatares

Esta función pertenece al contador de NuvioSetup. No cambia los nombres visibles,
los enlaces de las imágenes ni las estadísticas de Avatar Hub.

## Registro

`assets/avatar-identities.json` conserva un UUID interno por avatar, la ruta actual,
su SHA de contenido en Git, rutas anteriores y estado activo o retirado. Está fuera
de `assets/profile_icons/`: la copia a Avatar Hub no incluye este archivo.

Al publicar desde cualquiera de los dos paneles mediante el Worker compartido:

- Añadir crea un ID nuevo.
- Renombrar o mover conserva el ID y registra la ruta anterior.
- Reemplazar cambia el SHA de contenido, conservando el ID y sus usos.
- Eliminar retira la identidad del catálogo visible y conserva el historial.
- Crear otra imagen en una ruta eliminada crea otra identidad, sin heredar usos.

Las imágenes y su registro se confirman en el mismo árbol y commit del repositorio
principal, con una sola actualización de rama sin forzar. Un fallo no deja una
identidad publicada por separado. El outbox de Avatar Hub recibe solo las imágenes.
El registro se mantiene siempre que existe en el origen, incluso durante el modo
de compatibilidad `AVATAR_IDENTITIES_MODE=legacy`.

Los cambios externos a GitHub no pueden interpretarse de forma inequívoca como
renombrados o sustituciones. Si el SHA de una imagen modificada fuera del panel no
coincide con el registro, el publicador bloquea su edición hasta reconciliarla.
Un archivo externo sin identidad no puede registrar usos en modo estable.

`node scripts/generate-avatar-identities.js origin/main [archivo-de-aliases.json]`
prepara o reconcilia el registro local desde una revisión Git. Conserva IDs y
retirados; ante un posible movimiento externo por SHA exige una regla explícita.
El archivo opcional contiene objetos `{ from, to, prefix }` relativos a
`assets/profile_icons/`. Revisar el resultado antes de publicarlo; no ejecutar sobre
un registro local antiguo ignorando una versión más reciente del origen.

## Contadores y compatibilidad

Los usos nuevos se guardan como miembros ID en `avatar_ranks:v2`. Testing utiliza
`avatar_ranks:testing:v2`. Se conservan sin modificar ambos conjuntos anteriores.
La respuesta de ranking sigue entregando `key` con la ruta actual y `score`; añade
`id`, `retiredUsage` y `unresolvedUsage`. `totalUsage` incluye el historial retirado
y pendiente de identificar. Retirados o no reconocidos no aparecen en el top.

La migración conserva un respaldo inmutable en `<clave-v2>:backup`, los valores
importados en `:imported`, la propiedad histórica de cada ruta en `:owners` y una
marca de activación en `:ready`. El respaldo no expira ni se sobrescribe. Los
miembros sin asociación conocida quedan separados por un identificador histórico;
no se descartan ni se asignan por semejanza de nombres.

Repetir la operación no suma los usos otra vez. Las lecturas en modo estable
incorporan únicamente diferencias positivas del contador anterior, para recuperar
peticiones en vuelo de la versión previa del Worker. Si una identidad histórica
pendiente se resuelve después, se mueve su parte importada sin incrementar el total.
Un borrado o reducción externa del conjunto anterior requiere revisión; no borra
usos del conjunto nuevo. Esto no recorre repositorios ni ejecuta el Sync del espejo.

La deduplicación utiliza cuenta e ID durante 24 horas. Se conservan los bloqueos
anteriores por ruta durante su TTL y el límite diario existente. El navegador ya
no trata una ruta guardada en sessionStorage como prueba permanente de duplicado.
Las rutas admiten `:`; los separadores codificados, traversal y controles se rechazan.

## Migración y activación separadas

El código se entrega inicialmente con `AVATAR_IDENTITIES_MODE=legacy`. Desplegarlo
no migra ni cambia cifras por sí solo. La integración, publicación del registro,
despliegue y activación requieren las autorizaciones aplicables.

1. Obtener la revisión actual de `main` y reconciliar el registro con sus imágenes,
   preservando cambios de colaboradores. Prepararlo para revisión sin publicarlo
   todavía. No copiar assets antiguos de `develop` sobre los nuevos de `main`.
2. Desplegar el Worker conservando secretos, bindings y datos; mantener `legacy`.
   Este backend debe estar activo antes de introducir el registro, para mantener
   las identidades de cualquier publicación que llegue durante la activación.
3. Publicar el registro mediante un merge autorizado. Revalidar la revisión del
   origen antes de confirmar: si otro colaborador publicó imágenes, reconciliar
   otra vez en lugar de sobrescribir sus cambios.
4. Solicitar `POST /api/avatars/admin` con credenciales existentes de administración,
   `action: "ranking-migration-preview"` y `environment: "testing"` o `"production"`.
   El servidor comprueba el árbol completo contra el registro y devuelve el total,
   asociaciones pendientes, respaldo de todos los miembros anteriores y `fingerprint`.
   Esta vista previa no escribe Redis. Conservar una copia del respaldo fuera de Redis.
5. Revisar asociaciones y total. Con el mismo entorno y credenciales, enviar
   `action: "ranking-migration-apply"`, `confirm: true` y el `fingerprint` revisado.
   Si cambian registro o usos durante la revisión, se exige otra vista previa.
   La operación valida antes de escribir y crea el respaldo antes de importar.
6. Repetir para el otro entorno y confirmar totales e identidades; no fabricar votos.
7. Activar `AVATAR_IDENTITIES_MODE=stable` conservando el resto de configuración.
   Verificar el ranking de ambos entornos y que sus totales coincidan con la base
   migrada más usos nuevos confirmados. Publicar el frontend corregido con su propio
   flujo de aprobación; clientes anteriores siguen enviando `{ key }`.

Después de aceptar usos por ID, no volver a desplegar un Worker antiguo ni cambiar
a `legacy`: ocultaría los usos nuevos aunque los datos sigan guardados. Una
recuperación debe conservar la lectura/escritura v2 y sus registros de importación.
Nunca borrar los conjuntos, respaldos o marcas para intentar repetir la migración.

La reparación de las URLs guardadas en perfiles sigue siendo el flujo existente
de Cuenta: consulta aliases y confirma el archivo y la sesión antes de guardar.
La migración de contadores es del servidor; no requiere que cada usuario inicie sesión.
