# UNED Study — documentación

## Estado

UNED Study se distribuye como aplicación estable de Home Assistant. Una asignatura es siempre de un único tipo: **tarjetas** o **test**.

## Uso normal

1. Abre **UNED Study** desde la barra lateral.
2. Elige una asignatura. **Estudiar** genera una sesión inteligente de hasta 20 preguntas o tarjetas.
3. **Por temas** permite elegir la cantidad de preguntas y reanudar sesiones anteriores del tema.
4. **Últimos fallos** (solo asignaturas test) crea una sesión con todas las preguntas cuyo último intento corregido fue incorrecto, también si se fallaron en un simulacro. Al acertarlas dejan de formar parte de los futuros repasos de fallos.
5. **Simulacro** reproduce la estructura definida en el contenido y corrige al entregar.

En los tests de estudio, la pregunta y las respuestas permanecen visibles tras contestar. Se muestra la explicación y el progreso; **Pausar** o la flecha atrás conservan la sesión. Puedes recuperarla desde el panel principal o el tema correspondiente. **Terminar** muestra el resumen y permite volver al contexto de origen. El reloj de un simulacro sigue avanzando fuera de su pantalla.

### Organizar asignaturas

Usa **Archivar** para retirar una asignatura de la lista activa sin borrar su progreso. La pestaña **Archivadas** permite restaurarla. El selector de orden ofrece favoritas, nombre, último estudio, progreso y orden manual; en este último aparecen flechas para subir o bajar asignaturas.

## Contenido

Por defecto se sincroniza:

`https://github.com/antoniorani/uned-study-content`

La fuente y la rama se cambian desde la pestaña **Configuración** del complemento.

## Datos

El progreso vive en el volumen persistente `/data` del complemento y forma parte del ciclo de backup de Home Assistant.

## Usuarios

Ingress proporciona a la aplicación el identificador del usuario autenticado de Home Assistant. Cada usuario mantiene progreso, favoritos, archivo, orden y sesiones independientes. La actualización 0.3.0 migra automáticamente la base de datos de la versión anterior; es recomendable conservar una copia de seguridad antes de actualizar.

## Actualizaciones de contenido

La aplicación muestra la copia local inmediatamente y comprueba GitHub en segundo plano al abrir el panel, al iniciar y después según `sync_interval_hours`. Un snapshot nuevo solo se activa si todos los `subject.json` son válidos.
