<p align="center">
  <img src="app/public/cyberpulse-logo.png" alt="CyberPulse" height="160" />
</p>

<h1 align="center">Hacker-Do CyberPulse</h1>

<p align="center">Inteligencia de amenazas y gestión de vulnerabilidades a la medida del stack tecnológico y los activos de cada cliente, priorizada por explotación real y entregada en Slack, Rocket.Chat, Telegram, Discord, email o LinkedIn.</p>

<p align="center"><sub>By <a href="https://hacker-do.es"><img src="app/public/hackerdo-logo.png" alt="Hacker-Do" height="22" align="absmiddle" /></a></sub></p>

<p align="center">
  <img src="docs/screenshots/news-feed.png" alt="Feed de noticias de Hacker-Do CyberPulse" width="900" />
</p>

---

## Qué hace

CyberPulse lee más de 100 fuentes de ciberseguridad (CISA, CERTs nacionales, fabricantes, medios especializados y bases de exploits) y cruza cada noticia con las tecnologías que usa cada cliente y con los activos que las corren. Cuando una noticia trae CVEs, los **verifica contra la versión instalada en cada activo** (CVE.org, NVD y OSV), así que solo avisa de lo que realmente afecta. A cada cliente le llega a sus canales un resumen periódico agrupado por la criticidad de los activos afectados, con un resumen ejecutivo escrito por IA (Claude u OpenAI).

Cada vulnerabilidad confirmada en un activo se convierte en un **hallazgo** con una prioridad que combina la gravedad (CVSS), la probabilidad de explotación (**CISA KEV** y **EPSS**) y la criticidad del activo, con estados de remediación, responsables, **plazos de SLA** y un **informe mensual en PDF**.

El inventario se mantiene solo: un **agente de inventario** para Linux y Windows reporta cada día el sistema operativo, los paquetes y programas instalados y los contenedores Docker en ejecución; la **integración con GitHub** lee las dependencias de cada repositorio y las alertas de Dependabot; y la **superficie externa** revisa desde internet los dominios de la empresa.

Es una plataforma **multiempresa**: cada cliente es una empresa con su propio stack, sus activos, su API key de IA, sus canales y sus horarios, completamente aislados del resto. Las empresas se crean de dos maneras: Hacker-Do las da de alta, o el propio cliente **se registra gratis** desde la página de login (plan Free) y después pasa al plan Full.

### Flujo de trabajo

1. **Se crea la empresa** y su primer administrador: la da de alta Hacker-Do, o el cliente se registra desde el login y confirma su email.
2. **El cliente carga sus tecnologías y sus activos**: instalando el agente en sus servidores y PCs, conectando GitHub, a mano o importando CSV (por ejemplo, el resultado de un escaneo de superficie de ataque).
3. **Configura uno o más canales** (Slack, Rocket.Chat, Telegram, Discord, email o LinkedIn) con su horario, severidad mínima y, opcionalmente, criticidad mínima de los activos.
4. **CyberPulse envía el digest** en cada horario, solo con las vulnerabilidades nuevas confirmadas para las versiones instaladas (o con todas las noticias del stack, si el canal lo prefiere), y un **aviso urgente** cuando aparece una vulnerabilidad explotada activamente (KEV). Si no hay nada nuevo, no envía nada.
5. **El equipo gestiona los hallazgos** en **Gestión de riesgos**: prioriza, asigna, marca en curso, acepta el riesgo o lo descarta, y sigue los plazos de SLA.

> Las capturas de este README son de la misma versión desplegada en `cyberpulse.hacker-do.es`, ejecutada en local con una empresa ficticia ("Acme Industrial") y datos reales de feeds, CVE, KEV y EPSS; no contienen datos de clientes.

## Planes

| | **Free** | **Full** |
|---|---|---|
| Noticias, Mi stack y verificación de CVE por versión | ✓ | ✓ |
| Hallazgos priorizados con KEV y EPSS, estados y responsables | ✓ | ✓ |
| Inventario a mano o por CSV, SBOM, fin de vida | hasta 25 activos y 50 tecnologías | sin límite |
| Canales de entrega | 1 | sin límite |
| Usuarios | 1 admin, 1 operador y 1 lector | sin límite |
| Agentes de inventario (Linux y Windows) | | ✓ |
| Integración con GitHub (dependencias y Dependabot) | | ✓ |
| Superficie externa | | ✓ |
| Plazos de SLA de remediación | | ✓ |
| LinkedIn | | ✓ |
| Proveedor de IA propio | | ✓ |

Las empresas que se registran solas empiezan en **Free**; las que crea Hacker-Do, en **Full**. El superadmin cambia el plan desde **Empresas**. Lo que no incluye el plan se ve con un candado y un aviso para pasar a Full, y el servidor lo rechaza igual (403 con código `PLAN_REQUIRED` o `PLAN_LIMIT`): no depende de ocultar botones. Los procesos automáticos (sincronización con GitHub, superficie externa, canales de LinkedIn) se saltean las empresas Free. Una empresa que baja de Full a Free conserva lo que tiene: puede editar y borrar, pero no crecer por encima de los límites. Todo está definido en un único archivo (`app/server/shared/plans.ts`) que usan el servidor y la interfaz.

## Recorrido por la aplicación

La interfaz está en **español e inglés** (selector de idioma arriba a la derecha). Un menú lateral agrupa todo en seis secciones, y las secciones con más de una pantalla muestran sus solapas en la barra superior:

| Sección | Pantallas |
|---|---|
| **Noticias** | Todas · Mi stack |
| **Riesgos** | Gestión de riesgos |
| **Inventario** | Tecnologías · Activos · Superficie externa · Agentes · GitHub |
| **Contenido** | Generar post · Historial |
| **Canales** | Canales de entrega y cola de LinkedIn |
| **Configuración** | Empresa · Fuentes de noticias |

**Empresas** y **Logs** (superadmin y soporte) están en el menú del usuario, arriba a la derecha, junto con **Mi cuenta**. Cada usuario ve solo las secciones, solapas y botones que su rol le permite; el menú recuerda la última solapa abierta de cada sección. En pantallas chicas el menú lateral se abre con el botón ☰.

### Acceso seguro

<p align="center"><img src="docs/screenshots/login.png" alt="Pantalla de login" width="820" /></p>

Cada usuario entra con su usuario o su email confirmado y su contraseña, con 2FA opcional (Google o Microsoft Authenticator, 1Password…). Tras 5 intentos fallidos (contraseña o código 2FA) la cuenta se bloquea 15 minutos, también si los intentos llegan en paralelo.

<p align="center"><img src="docs/screenshots/signup.png" alt="Registro gratis" width="620" /></p>

Si la instalación tiene configurado el correo de cuentas (ver [Registro y recuperación](#registro-y-recuperación-opcional)), la página de login suma:

- **Crear una cuenta gratis:** nombre de la empresa, nombre, email y contraseña. Se crea una empresa en plan Free con esa persona como admin, y le llega un email para confirmar la dirección (el enlace vale 24 horas). Hasta confirmarla no puede entrar; las cuentas sin confirmar se borran a los 7 días, con su empresa.
- **¿Olvidaste tu contraseña?:** un enlace de un solo uso, válido 1 hora, a la dirección confirmada de la cuenta. Al cambiarla se cierran todas las sesiones y se levanta un bloqueo.
- **Email de recuperación:** cualquier usuario puede agregar o cambiar su email desde **My account** (pide la contraseña actual y confirmar la dirección nueva).

Las respuestas nunca revelan si un email tiene cuenta: registrarse con una dirección que ya existe responde lo mismo y manda a esa dirección un aviso con el enlace para recuperar la contraseña. Los enlaces se guardan solo como hash SHA-256, sirven una vez y vencen. El formulario tiene un campo trampa para bots y un límite de pedidos por IP.

Hay cinco roles:

| Rol | Puede |
|---|---|
| `superadmin` (Hacker-Do) | Todo: crear, renombrar, desactivar y borrar empresas, gestionar las fuentes, crear usuarios de soporte, entrar a cualquier empresa como su admin y ver el log del servidor. |
| `support` (Hacker-Do) | Elegir cualquier empresa y trabajar en ella como **operador**, y leer el log. No gestiona empresas, fuentes, usuarios ni integraciones. |
| `admin` (del cliente) | Todo dentro de su empresa. Es el único que gestiona **usuarios** e **integraciones**: canales (crear, editar, pausar, borrar), proveedor de IA y ajustes, y conexión con LinkedIn (incluida la aprobación de posts). |
| `operator` (del cliente) | El trabajo diario: cualquier operación sobre tecnologías y activos (alta, edición, borrado, importación CSV, fusión), tokens de agentes, ver los canales (con los secretos ocultos) y usar **Test** y **Send now**, generar posts con IA y ver su historial. |
| `member` (del cliente, "Lector") | Solo lectura: noticias, Mi stack, tecnologías, activos y agentes. |

Los permisos de cada rol están definidos en un único archivo (`app/server/shared/permissions.ts`) que usan tanto las guardas de cada endpoint como la interfaz.

### Feed de noticias

**Noticias → Todas** (imagen de arriba) muestra todas las noticias recolectadas en una lista de lectura rápida: severidad, título, fuente, antigüedad, categoría, una línea de resumen y el botón **Crear post**. Una sola barra reúne la búsqueda, la ventana de tiempo (24 h, 7 días, 30 días o todo), las categorías (vulnerabilidad, exploit, malware, data breach, phishing, compliance…) y el orden (más relevantes, tendencia, más nuevas, por severidad o por fuente).

El selector **Fuentes: X de Y** de la barra superior oculta o muestra fuentes solo para esa vista (se recuerda en el navegador). Las fuentes de la instalación se gestionan en **Configuración → Fuentes de noticias**, donde también se agregan fuentes RSS propias.

### Mi stack

<p align="center"><img src="docs/screenshots/my-stack.png" alt="Mi stack con activos afectados" width="820" /></p>

**Noticias → Mi stack** muestra solo las noticias que afectan a las tecnologías de la empresa. Arriba, un botón por veredicto con su cantidad (Todas, Te afecta, No afecta, Sin verificar, Sin CVE). Cada noticia indica qué tecnologías coinciden, **qué activos afecta** (coloreados por criticidad) y su **veredicto**:

- **Afectado:** la versión instalada en al menos un activo está dentro del rango vulnerable del CVE; se muestra la versión que lo corrige.
- **No afectado:** todas las versiones instaladas están fuera del rango (por ejemplo, ya actualizadas).
- **Sin verificar:** no hay versión cargada, la noticia no trae CVE o los datos del CVE no permiten decidirlo.
- **Pendiente:** el CVE todavía se está descargando.

Además del veredicto, se puede filtrar por tecnología, por activo (ordenados por criticidad) y por categoría desde menús desplegables de selección múltiple; la búsqueda también encuentra por nombre de activo. Para el superadmin y soporte sin una empresa elegida, Mi stack suma las noticias de todas las empresas.

El cruce exige coincidencia de palabra completa: "Go" no coincide con "governments", y los nombres ambiguos (Chrome, Windows, Office…) necesitan contexto. El fabricante suma relevancia, pero por sí solo no alcanza para una coincidencia.

### Gestión de riesgos

<p align="center"><img src="docs/screenshots/risk.png" alt="Gestión de riesgos" width="820" /></p>

**Riesgos** (Gestión de riesgos) reúne todos los **hallazgos** de la empresa: cada vulnerabilidad confirmada en un activo, venga de una noticia verificada, de un paquete revisado con OSV, de una alerta de Dependabot, de un producto en **fin de vida** o de la superficie externa. Arriba muestra cuántos hay abiertos por prioridad, cuántos están en el catálogo **KEV** de CISA (explotados activamente) y cuántos están fuera de SLA.

Cada hallazgo tiene una **puntuación de riesgo** de 0 a 100:

```
riesgo = 100 × impacto (CVSS / 10) × probabilidad × peso del activo
```

- **Probabilidad:** 1,0 si está en KEV; si no, según [EPSS](https://www.first.org/epss/) (≥ 50 %: 0,9; ≥ 10 %: 0,7; ≥ 1 %: 0,45; menos: 0,25; sin dato: 0,35).
- **Peso del activo:** criticidad alta 1,0, media 0,7, baja 0,4.
- **Prioridad:** crítica desde 70, alta desde 40, media desde 20. Un KEV nunca baja de alta, y en un activo crítico es siempre crítica. Un CVE de paquete de distribución que el fabricante considera menor y que todavía no tiene parche baja a prioridad baja (si no es KEV), y se puede filtrar por "con arreglo disponible" o "sin arreglo".

El catálogo KEV y las puntuaciones EPSS se descargan cada día; los hallazgos se recalculan cada hora y enseguida después de cada reporte de agente, sincronización con GitHub o cambio en el inventario.

**Remediación:**

- **Estados:** abierto, en curso, riesgo aceptado (solo el admin, con vencimiento opcional: al vencer vuelve a abrirse) y falso positivo. Cada cambio admite una nota y un **responsable**, y queda en el historial del hallazgo. Se pueden cambiar muchos a la vez.
- **SLA (plan Full):** plazo por prioridad, configurable (por defecto KEV 7 días, crítica 15, alta 30, media 90, baja sin plazo), con los vencidos marcados y una sección "Fuera de SLA de remediación" en los digests.
- **Activos retirados:** un activo dado de baja (a mano, con motivo, o por el agente cuando un contenedor deja de existir) cierra sus hallazgos con ese motivo; si vuelve a reportar, se reactiva.
- **Informe mensual en PDF:** se descarga desde la solapa eligiendo el mes (hallazgos nuevos y resueltos, abiertos por prioridad, KEV, cumplimiento de SLA y tendencia), y los canales de email pueden recibirlo solos el día 1 de cada mes.

### Tecnologías

<p align="center"><img src="docs/screenshots/technologies.png" alt="Gestión de tecnologías" width="820" /></p>

En **Inventario → Tecnologías** el admin o un operador carga el software y los servicios que usa la empresa (tecnología, versión, fabricante, categoría) y los activos que corren cada uno:

- **Alta individual** con **Agregar tecnología**.
- **Edición en línea:** el lápiz convierte la fila en campos editables, incluido el selector de activos; Enter guarda y Esc cancela.
- **Importación CSV** (menú **CSV**) con vista previa antes de confirmar, en modo *añadir* o *reemplazar*. La columna opcional `assets` vincula activos (y crea los que no existan), también en filas que ya estaban.
- **Exportación CSV** protegida contra inyección de fórmulas.
- **Versión por activo:** cada activo puede correr una versión distinta de la misma tecnología (la que reporta el agente o la que se carga a mano); si no tiene, se usa la de la fila. El veredicto de los CVE se calcula con la versión de cada activo.
- **CPE opcional** (`fabricante:producto`) para cuando el nombre de la tecnología no coincide con el que usan CVE.org y NVD.

### Activos

<p align="center"><img src="docs/screenshots/assets.png" alt="Gestión de activos" width="820" /></p>

En **Inventario → Activos** se registran los servidores, equipos, aplicaciones y servicios del cliente: nombre, tipo, **criticidad** (alta, media, baja), entorno, hostname, IPs, marca, modelo, responsable, notas y las tecnologías que corre cada uno, con la versión instalada en ese activo. La vinculación funciona en los dos sentidos (desde el activo o desde la fila de tecnología). La tabla se ajusta al ancho de la pantalla: marca y modelo van debajo del nombre, cada activo muestra sus primeras tecnologías (con "+N más") y las acciones de cada fila (editar, descargar SBOM, retirar o reactivar, eliminar) están en el menú **⋯**.

- **Origen:** cada activo indica si lo inventarió un agente (con su sistema operativo, versión del agente y último reporte) o si se cargó a mano, y la lista se puede filtrar por origen.
- **Contenedores:** cada contenedor Docker en ejecución que reporta un agente es un activo propio, de tipo `container`, colgado del host que lo corre.
- **Fusionar duplicados:** cuando el agente da de alta un activo que ya estaba cargado a mano, CyberPulse sugiere la fusión (mismo hostname, nombre igual al hostname, nombre parecido o notas que mencionan el contenedor). También se pueden marcar varios activos y fusionarlos: un diálogo deja elegir campo por campo qué valor conservar, se unen las tecnologías y versiones, y el activo resultante sigue recibiendo los reportes del agente.
- **Importación CSV** (menú **Importar / exportar**) con vista previa: modo *agregar y actualizar* (cruza por nombre) o *reemplazar todos* (lista antes de confirmar los que se van a borrar). Avisa de filas inválidas y de tecnologías que no están en el stack.
- **Exportación CSV** en el mismo formato, para editar en Excel y volver a importar.
- **SBOM:** cada activo (o la empresa entera) se descarga como SBOM CycloneDX 1.5, con purl y CPE de cada componente.
- **Fin de vida:** CyberPulse consulta cada día [endoflife.date](https://endoflife.date) para unos 50 productos (sistemas operativos, lenguajes, bases de datos, servidores web…) y marca como hallazgo cada versión instalada que ya no recibe parches.
- **Retirar y reactivar:** un activo fuera de servicio se retira con un motivo (también sus contenedores) en lugar de borrarlo, y conserva su historial.

Los nombres de los activos describen la superficie de ataque del cliente, así que se tratan como dato sensible: nunca se envían al proveedor de IA ni a LinkedIn, y los digests solo los incluyen en los canales donde se active.

### Agentes de inventario

En **Inventario → Agentes** se instalan y siguen los agentes que mantienen el inventario al día:

1. **Crear un token** de inventario (con vencimiento opcional; hasta 20 tokens activos por empresa). Se muestra una sola vez; se guarda solo su hash.
2. **Instalar el agente** con el comando que muestra la propia solapa, para Linux o Windows:

```bash
# Linux (como root)
curl -fsSLo cyberpulse-agent.sh https://cyberpulse.hacker-do.es/api/inventory/agent/linux
sudo bash cyberpulse-agent.sh install --url https://cyberpulse.hacker-do.es --token cpi_...
```

```powershell
# Windows (PowerShell como administrador)
Invoke-WebRequest https://cyberpulse.hacker-do.es/api/inventory/agent/windows -OutFile cyberpulse-agent.ps1
.\cyberpulse-agent.ps1 -Install -Url https://cyberpulse.hacker-do.es -Token cpi_...
```

El agente es de solo lectura: no cambia nada en el equipo salvo su propia configuración y su tarea programada (un timer de systemd en Linux, una tarea programada en Windows). Una vez por día envía por HTTPS el hostname, las IPs (sin interfaces virtuales), el sistema operativo y su versión, los paquetes o programas instalados y, en Linux, los contenedores Docker en ejecución con la imagen y los paquetes de cada uno (leídos con un `docker exec` de solo lectura; `--no-container-packages` lo desactiva). `print` / `-Print` muestra el reporte sin enviarlo.

Con cada reporte CyberPulse:

- Crea el activo, o reconoce uno existente por hostname, y lo marca como inventariado por agente.
- Traduce los paquetes a tecnologías del stack con un catálogo propio (servidores web, bases de datos, lenguajes, Docker, navegadores, Windows…) y actualiza la versión instalada en ese activo.
- Da de baja una tecnología cuando falta en **2 reportes seguidos**. Nunca borra lo que se cargó a mano.
- Marca el host como **desactualizado** si pasan 7 días sin reportes.

Los paquetes de Debian, Ubuntu y Alpine se verifican además con [OSV](https://osv.dev) usando la versión exacta de la distribución, que incluye los parches retroportados.

### GitHub (plan Full)

En **Inventario → GitHub** el admin conecta la organización con un token fine-grained de solo lectura (o una GitHub App). Cada día, o con **Sincronizar ahora**, CyberPulse recorre los repositorios y:

- Crea un activo de tipo `repository` por repositorio.
- Lee las **dependencias directas** de los manifiestos (npm, PyPI, Go, Composer, Cargo, RubyGems, Maven, NuGet, Dockerfile y compose, versiones de Node y Python, workflows) y las agrega al stack con su versión; las de desarrollo se ignoran. Las verifica con OSV.
- Importa las **alertas abiertas de Dependabot** como hallazgos.

Los forks y los repositorios archivados se pueden incluir o no, y una dependencia que desaparece de dos sincronizaciones seguidas se da de baja.

### Superficie externa (plan Full)

**Inventario → Superficie externa** muestra lo que cualquiera ve desde internet de los dominios de la empresa, sin escanear puertos. Para agregar un dominio hay que probar que es propio con un registro TXT. Una vez por día, o con **Revisar ahora**:

- Descubre los hosts en los registros públicos de certificados ([crt.sh](https://crt.sh)), en los hostnames de los activos y en el dominio y `www`.
- Revisa solo los hosts con IP pública: certificado (vencido, por vencer en menos de 21 días, no confiable), HTTPS y redirección, HSTS y cabeceras de seguridad, versiones expuestas en los banners (y su fin de vida), entornos de desarrollo publicados y subdominios que se podrían tomar (*takeover*).
- Por dominio: SPF, DMARC y CAA.

Cada problema se convierte en un hallazgo en Gestión de riesgos. Si el registro TXT desaparece, el dominio deja de revisarse.

### Verificación de CVE

Cada 20 minutos CyberPulse descarga los CVE que mencionan las noticias del stack desde [CVE.org](https://www.cve.org) y [NVD](https://nvd.nist.gov) (más rápido con `NVD_API_KEY`), los guarda y calcula el veredicto de cada activo comparando su versión con los rangos afectados de cada producto. Los paquetes de distribución se revisan con OSV una vez por día y después de cada reporte de agente. El veredicto se ve en Mi stack y decide qué llega a los canales.

### Canales de entrega

<p align="center"><img src="docs/screenshots/channel.png" alt="Configuración de un canal" width="820" /></p>

En **Canales** cada empresa define uno o más destinos, cada uno con la guía paso a paso dentro del propio diálogo:

| Tipo | Cómo se conecta |
|---|---|
| **Slack**, **Rocket.Chat**, **Discord** | Webhook entrante. |
| **Telegram** | Token de un bot propio y el chat de destino (los mensajes largos se dividen solos). |
| **Email** | El servidor SMTP propio de cada canal (hasta 20 destinatarios), con cabecera y pie en HTML saneado y vista previa. |
| **LinkedIn** | Publica posts redactados a partir de las noticias, como la persona o como una Company Page (ver abajo). |

Para todos:

- **Horario:** diario, días hábiles, semanal, días a elección a una hora fija, o cada N horas, siempre en la zona horaria de la empresa (con cambio de horario incluido).
- **Severidad mínima** y **máximo de artículos** por envío.
- **Solo vulnerabilidades confirmadas** (activado por defecto): el canal recibe únicamente los CVE verificados como afectados para las versiones instaladas, con la versión que los corrige. Las noticias que no se pueden verificar no se envían. Desactivado, el canal recibe todas las noticias del stack. No aplica a LinkedIn.
- **Hallazgos y avisos urgentes:** opción para incluir los hallazgos nuevos del período y para mandar un aviso inmediato, fuera de horario, cuando aparece una vulnerabilidad explotada activamente (KEV) en un activo.
- **Informe mensual** (canales de email): el PDF del mes anterior como adjunto, el día 1 a las 08:00 de la zona horaria de la empresa.
- **Activos afectados:** opción para listar debajo de cada noticia los activos que afecta, con hostname e IP (por ejemplo `WEB01 · web01.example.com · 10.0.2.11 (alta)`), **apagada por defecto**, y opción para enviar solo las noticias que afecten activos de una criticidad mínima. Nunca disponible en LinkedIn.
- **Cabecera y pie personalizados** (con `{company}` y `{count}`), para que el mensaje lleve la identidad del cliente.
- Botones **Probar** (mensaje de prueba) y **Enviar ahora**, más el **historial de envíos** de cada canal.

Cada canal se ve como una tarjeta con su nombre y tipo, una línea con lo que incluye (por ejemplo "Solo CVEs confirmados · Vulnerabilidades de activos · Alertas urgentes KEV"), su horario y el próximo y último envío. Solo se destacan con etiqueta los estados que piden atención (pausado, requiere aprobación).

El digest es de lectura rápida: agrupa las noticias por la criticidad de los activos afectados (críticos primero), con un resumen de severidades al principio, y cada noticia es una tarjeta con su severidad, CVSS, CVE, tecnología y versión instalada, versión que lo corrige y activos afectados. Nunca repite un artículo en el mismo canal y, si no hay novedades, no se envía.

Los operadores pueden ver los canales y usar **Probar** y **Enviar ahora**; crearlos, editarlos, pausarlos o borrarlos es solo para el admin.

### LinkedIn

LinkedIn es una integración, así que la gestionan los admins: cada admin conecta su propia cuenta desde **Mi cuenta** (perfil personal) y, si la instalación tiene habilitada la app de Community Management, también las **Company Pages** que administra.

- **Canales de LinkedIn:** formato, tono, extensión e idioma de los posts, posts por ejecución y límite diario. Por defecto, los posts como Company Page pasan por una **cola de aprobación** (en Canales) donde un admin los aprueba, edita o rechaza; los del perfil personal se publican directo (configurable por canal). Un operador puede ejecutar el canal para proponer posts, pero no aprobarlos.
- **Contenido → Generar post** permite a los admins publicar al momento o **programar** el post: queda en la misma cola y lo publica el servidor a la hora indicada.
- Los tokens se guardan cifrados y nunca vuelven al navegador; si una conexión vence, el canal se pausa.

### Contenido

**Contenido → Generar post** (admins y operadores) redacta, a partir de una o varias noticias (con buscador y filtros de período, fuente y categoría para elegirlas), un post listo para publicar, eligiendo formato, tono, extensión (corto, medio o largo, con la cantidad de palabras de cada uno) e idioma; con IA si la empresa tiene API key, o con plantillas si no. El botón **Crear post** de cada noticia abre esta pantalla con la noticia ya elegida. **Contenido → Historial** guarda los posts generados para copiarlos o reutilizarlos.

### Configuración

**Configuración → Empresa**, para los admins: **idioma del digest** (español o inglés), **zona horaria** de la empresa, **plazos de SLA**, **proveedor de IA** con su API key (se guarda cifrada y nunca vuelve al navegador; también acepta APIs compatibles con OpenAI) y los **usuarios** de la empresa con su rol (admin, operador o lector).

**Configuración → Fuentes de noticias** lista las fuentes con su cantidad de artículos y su estado; el superadmin las activa, desactiva, agrega (RSS propios) o borra para toda la instalación.

### Empresas (superadmin)

Desde el menú del usuario: alta, renombrado, desactivación y borrado de empresas (el borrado pide escribir el nombre), **plan** de cada una (Free o Full), entrada a cualquiera de ellas, y el panel **Usuarios de soporte** para crear, desactivar o borrar las cuentas de soporte de Hacker-Do y resetear su contraseña o 2FA.

### Logs (superadmin y soporte)

**Logs**, en el menú del usuario, muestra el log del servidor y la **auditoría** de cada cambio (logins, altas y bajas, cambios de stack, activos, canales, usuarios, envíos), con usuario, empresa e IP real. Tiene filtros por nivel y origen, búsqueda, rango de fechas, modo en vivo y descarga en `.txt`. Los secretos se enmascaran antes de guardarse, y se conservan 14 días (máximo 50 000 líneas).

## Puesta en marcha (Docker)

```bash
cd app
cp .env.example .env
# Editar .env: CYBERPULSE_SECRET=$(openssl rand -hex 32) y el primer superadmin
docker compose up -d --build
```

Abrir `http://localhost:3001`, entrar con el superadmin, y en **Empresas → Nueva empresa** (menú del usuario) crear la primera empresa con su admin. Después borrar `CYBERPULSE_ADMIN_PASSWORD` del `.env`.

> **Importante:** guardá una copia de `CYBERPULSE_SECRET`. Sin él no se pueden descifrar las API keys, los webhooks, los tokens de LinkedIn y Telegram, las contraseñas SMTP ni los secretos 2FA guardados.

Por defecto el puerto solo escucha en `127.0.0.1`; publicalo detrás de un reverse proxy con HTTPS (Traefik, Cloudflare Tunnel) y poné `TRUST_PROXY=1`. Para probar en una LAN por `http://IP:3001`: `CYBERPULSE_BIND=0.0.0.0` y `CYBERPULSE_PLAIN_HTTP=true`.

Para la verificación de CVE conviene pedir una API key gratuita de [NVD](https://nvd.nist.gov/developers/request-an-api-key) y ponerla en `NVD_API_KEY`: sin ella NVD admite una consulta cada 6,5 segundos; con ella, una cada 0,7.

La base de datos se migra sola al arrancar, dejando antes una copia `cyberpulse.pre-migration-<fecha>.db`. Una base creada por versiones anteriores (esquema v10) se convierte automáticamente la primera vez, dejando una copia `cyberpulse.pre-drizzle-<fecha>.db`.

### Registro y recuperación (opcional)

Para que los clientes puedan crear su cuenta gratis y recuperar la contraseña, CyberPulse necesita una cuenta SMTP propia desde la que mandar los emails (por ejemplo, una cuenta de Gmail con contraseña de aplicación que envía como el alias de la empresa):

| Variable | Uso |
|---|---|
| `CYBERPULSE_MAIL_HOST` / `_PORT` / `_SECURITY` | Servidor SMTP, puerto (587 por defecto) y `starttls` o `tls`. |
| `CYBERPULSE_MAIL_USER` / `_PASSWORD` | Credenciales de la cuenta. |
| `CYBERPULSE_MAIL_FROM` / `_FROM_NAME` | Remitente (por defecto, el usuario) y nombre visible. |
| `CYBERPULSE_PUBLIC_URL` | Dirección pública de la instalación: los enlaces de los emails apuntan ahí, y el logo de los emails se sirve desde ahí. |
| `CYBERPULSE_SIGNUP=open` | Muestra **Crear una cuenta gratis** en el login. Sin esta variable solo funciona la recuperación de contraseña. |
| `CYBERPULSE_RATE_ACCOUNT` | Pedidos de registro, reenvío, recuperación y cambio de email por IP y por hora (10 por defecto). |

Los emails (confirmación, recuperación, nuevo email y "ya tenés una cuenta") salen en el idioma de la empresa, con el logo y los colores de la aplicación.

### LinkedIn (opcional)

Se necesita una app en [LinkedIn Developers](https://www.linkedin.com/developers/apps) con la URL de redirección `https://<tu-dominio>/api/linkedin/callback`:

| Variable | Uso |
|---|---|
| `LINKEDIN_REDIRECT_URI` | La URL de redirección configurada en la app. |
| `LINKEDIN_CLIENT_ID` / `LINKEDIN_CLIENT_SECRET` | App con *Sign In with LinkedIn using OpenID Connect* + *Share on LinkedIn*: publicar como la persona. |
| `LINKEDIN_PAGES_CLIENT_ID` / `LINKEDIN_PAGES_CLIENT_SECRET` | (Opcional) segunda app con *Community Management API*: publicar como Company Page. LinkedIn no deja combinar ese producto con los anteriores en la misma app. |
| `LINKEDIN_ORG_POSTING=1` | Si una sola app tiene todos los productos, pide también los permisos de Company Pages. |
| `LINKEDIN_SCOPES`, `LINKEDIN_PAGES_SCOPES`, `LINKEDIN_API_VERSION` | Ajustes avanzados (permisos y versión de la API). |

### CLI de operador

```bash
docker exec -it cyberpulse npx tsx server/cli.ts create-superadmin <usuario>
docker exec -it cyberpulse npx tsx server/cli.ts create-support <usuario>
docker exec -it cyberpulse npx tsx server/cli.ts set-password <usuario>
docker exec -it cyberpulse npx tsx server/cli.ts reset-totp <usuario>
docker exec -it cyberpulse npx tsx server/cli.ts list-users
```

## Configurar un canal

El diálogo **Canales → Nuevo canal** trae la guía paso a paso de cada plataforma. En resumen:

**Slack**
1. En [api.slack.com/apps](https://api.slack.com/apps): **Create New App → From scratch → Pick features**.
2. En **Bot scopes** agregar solo `incoming-webhook`; **User scopes** vacío.
3. Ponerle nombre (p. ej. "Security Alerts"), elegir el workspace y crearla.
4. **Incoming Webhooks → On → Add New Webhook**, elegir el canal y **Allow**.
5. Copiar la URL `https://hooks.slack.com/services/…` y pegarla en CyberPulse.

Si el workspace exige aprobación de apps, un admin de Slack tiene que aprobarla. Los canales privados solo aparecen si sos miembro.

**Rocket.Chat**
1. Con un usuario que pueda gestionar integraciones: **Administration → Integrations → New → Incoming**.
2. **Enabled** activado, un nombre, **Post to Channel** (`#security-alerts`) y **Post as** un usuario existente que sea miembro del canal (un bot o `rocket.cat`). **Script** desactivado.
3. **Save** y copiar la *Webhook URL* (`https://chat.ejemplo.com/hooks/…`).

**Discord**
1. En el canal: **Edit Channel → Integrations → Webhooks → New Webhook**.
2. Ponerle nombre, **Copy Webhook URL** (`https://discord.com/api/webhooks/…`) y pegarla en CyberPulse.

**Telegram**
1. Crear un bot con [@BotFather](https://t.me/BotFather) (`/newbot`) y copiar el token.
2. Agregar el bot al grupo o canal (en un canal, como administrador) y obtener el *chat id*: `@nombredelcanal` en canales públicos, o el número (empieza con `-100` en grupos y canales) que muestra `getUpdates` después de enviar un mensaje.
3. Pegar token y chat id en CyberPulse.

**Email**
Servidor SMTP (host, puerto 25, 465, 587 o 2525, seguridad, usuario y contraseña, remitente) y hasta 20 destinatarios. La cabecera y el pie admiten HTML, que se sanea antes de guardarse.

Los servidores en redes privadas (Rocket.Chat o SMTP internos) necesitan `CYBERPULSE_ALLOW_PRIVATE_WEBHOOKS=true`. Después de crear el canal, **Test** envía un mensaje de prueba con la cabecera y el pie configurados.

## Formatos CSV

Los dos importadores aceptan coma, punto y coma (Excel en español) o tabulador, BOM UTF-8, comillas RFC 4180 y cabeceras en inglés o español en cualquier orden. Si un CSV con comas se abrió y se volvió a guardar con un Excel configurado con punto y coma (que corta las celdas que tenían `;` y agrega `;;;` al final de cada fila), el importador lo detecta y reconstruye las filas originales. Máximo 1 MB.

### Tecnologías

```csv
technology,version,vendor,category,assets
WordPress,6.4,Automattic,CMS,WEB01
Apache HTTP Server,2.4,Apache,Web Server,WEB01|WEB02
FortiOS,7.2,Fortinet,Firewall,FW-PERIMETRO
```

Solo `technology` es obligatoria. También se aceptan `tecnología`, `versión`, `fabricante`/`proveedor`/`marca`, `categoría`/`tipo` y `activos`, o un archivo sin cabecera en ese orden. En `assets` se separan varios activos con `|`. Máximo 2000 filas.

### Activos

```csv
name,type,criticality,environment,hostname,ip,brand,model,owner,notes,technologies
WEB01,server,high,prod,web01.example.com,10.0.2.11,Dell,PowerEdge R650,IT,Sitio público,Apache HTTP Server 2.4|PHP 8.2
FW-PERIMETRO,firewall,high,prod,fw01.example.local,10.0.0.1|203.0.113.10,Fortinet,FortiGate 100F,Seguridad,,FortiOS
```

- Solo `name` es obligatoria y la fila de cabecera es necesaria. Cabeceras en español: `nombre`, `tipo`, `criticidad`, `entorno`, `marca`, `modelo`, `responsable`, `notas`, `tecnologías`.
- `type`: `server`, `workstation`, `laptop`, `network`, `firewall`, `cloud`, `saas`, `application`, `database`, `mobile`, `iot`, `identity`, `monitoring`, `cicd`, `automation`, `siem`, `vpn`, `dns`, `proxy`, `security`, `other` (los agentes agregan `container`). También se aceptan nombres en español (`servidor`, `portátil`…) y los habituales de otros inventarios y escáneres de superficie de ataque (`web_application`, `api`, `cdn`, `dns_record`, `vm`, `load_balancer`, `sso`, `idp`, `ci/cd`, `waf`…).
- `criticality`: `high`/`alta`/`critical`, `medium`/`media`, `low`/`baja`.
- Varias IPs o tecnologías en una celda se separan con `|`. Las tecnologías se buscan en el stack por nombre (`PHP`) o por nombre y versión (`PHP 8.2`).
- Una columna que no está en el archivo conserva el valor actual del activo; una celda vacía lo borra.
- Máximo 5000 filas. La plantilla se descarga desde el diálogo de importación.

## Seguridad

- Secretos de empresa (API keys de IA, URLs de webhook, tokens de Telegram y LinkedIn, contraseñas SMTP, semillas TOTP) cifrados con AES-256-GCM; en producción el servidor no arranca sin `CYBERPULSE_SECRET`.
- Aislamiento por empresa aplicado en cada consulta del backend (`tenant_id`), incluidos los vínculos entre activos y tecnologías, cubierto por tests end-to-end.
- Permisos por rol definidos en un único mapa y aplicados en cada endpoint (no solo ocultando botones), con tests de rol × endpoint.
- Planes aplicados en el servidor (guardas por funcionalidad y límites en cada alta, importación y cambio de rol), no solo en la interfaz.
- Registro y recuperación sin enumeración de cuentas: las respuestas son iguales exista o no el email; los enlaces se guardan como hash SHA-256, son de un solo uso, vencen y se reclaman de forma atómica.
- Tokens de los agentes guardados como hash SHA-256, con prefijo visible, vencimiento opcional, revocación y registro del último uso e IP. El endpoint de reportes solo acepta texto plano con un tamaño máximo y no ejecuta nada de lo que recibe.
- Webhooks y SMTP con protección SSRF: solo `https` para webhooks, sin redirecciones, y resolución DNS propia que solo acepta direcciones unicast públicas (clasificadas con [ipaddr.js](https://github.com/whitequark/ipaddr.js) según los registros de IANA: se rechazan privadas, loopback, link-local y metadata de la nube, CGNAT, y formas IPv6 que esconden una IPv4 como NAT64 y 6to4). La conexión va a la IP ya validada.
- El bloqueo de login y el anti-replay del 2FA se aplican con actualizaciones atómicas en la base, así que no se pueden esquivar con requests en paralelo.
- El contenido de los feeds se trata como no confiable: se escapa en cada plataforma (no puede inyectar `@channel` ni enlaces), y del resumen de IA se eliminan URLs, así que los enlaces del digest salen siempre de la base de datos.
- Los nombres de activos no salen nunca hacia el proveedor de IA ni hacia LinkedIn (bloqueado en el backend, no solo en la interfaz), y los digests solo los incluyen en los canales que lo activan.
- Se rechazan los cuerpos de request comprimidos (mitigación de Node2Shell, CVE-2026-111497), y CORS solo admite el mismo origen y los orígenes configurados explícitamente en `CYBERPULSE_CORS_ORIGINS`.
- Rate limiting en login, lecturas, escrituras y envíos manuales; CSP estricta con helmet; auditoría de cada cambio en el log del servidor.

## Desarrollo

```bash
cd app
npm install
npm run dev              # API en :3001 + Vite en :3000
npm test                 # tests unitarios + end-to-end multiempresa (planes, cuentas, roles)
npm run typecheck:server
npm run build
```

Variables de entorno: ver [`app/.env.example`](app/.env.example).

### Arquitectura del backend

El servidor (`app/server/`) está organizado en capas; cada una depende solo de las de abajo:

| Capa | Carpeta | Responsabilidad |
|---|---|---|
| API | `api/` | Todos los endpoints y sus guardas (`routes.ts`); middlewares de autenticación, CSRF, CORS, rate limits, auditoría y errores |
| Controllers | `controllers/` | Leen y validan el request, llaman a un caso de uso o servicio y arman la respuesta |
| Casos de uso | `useCases/` | Flujos que cruzan varios servicios: login, alta de empresa, importación CSV de tecnologías y activos, reportes de agentes, fusión de activos, envío del digest de un canal, canal de LinkedIn |
| Servicios | `services/` | Lógica de negocio: autenticación, matcher de stack, verificación de CVE (`vuln/`: versiones, CVE.org/NVD, OSV, veredicto), inventario (`inventory/`: catálogo de paquetes y reportes), digest, scraper, proveedores de IA, webhooks, email, LinkedIn, CSV, logs, horarios |
| Repositorios | `repositories/` | Todo el acceso a la base, un módulo por entidad, con el query builder de Drizzle |
| Base de datos | `db/` | Esquema (`schema.ts`), conexión y migraciones |
| Jobs | `jobs/` | Scrape programado, scheduler de canales, publicación de la cola de LinkedIn, descarga de CVE (cada 20 min), chequeo OSV (diario), hallazgos (cada hora), KEV/EPSS y fin de vida (diarios), sincronización con GitHub, superficie externa, informe mensual, limpieza de cuentas sin confirmar y retención |
| Planes | `shared/plans.ts` | Funcionalidades y límites de los planes Free y Full, usados por el servidor y por la interfaz |
| Permisos | `shared/permissions.ts` | Roles y permisos, usados por las guardas de la API y por la interfaz |
| Agentes | `agents/` | Scripts del agente de inventario (Linux y Windows), servidos por la API |

### Base de datos y migraciones

SQLite con [Drizzle ORM](https://orm.drizzle.team). El esquema se define en `server/db/schema.ts`; los cambios se convierten en migraciones SQL con [drizzle-kit](https://orm.drizzle.team/docs/kit-overview) y se aplican solas al arrancar (con las claves foráneas desactivadas durante la migración y verificadas al final):

```bash
# después de editar server/db/schema.ts
npm run db:generate -- --name agregar_algo   # escribe server/db/migrations/NNNN_agregar_algo.sql
npm run db:check                             # valida el historial de migraciones
```

### Event loop

Node ejecuta todo el JavaScript en un solo hilo, así que el servidor evita trabajo sincrónico largo en el camino de los requests: el hash de contraseñas corre en el thread pool de libuv (scrypt asíncrono), los feeds RSS se descargan y parsean en worker threads, los recorridos sobre muchos artículos ceden el event loop entre tandas, y los resultados de My Stack se cachean por empresa hasta que cambian las noticias o el stack (los activos afectados se agregan en cada request, sin invalidar la caché). `GET /api/health` informa el retraso del event loop (`eventLoopDelay`: p50, p99 y máximo en ms) para poder monitorearlo en producción.

## Créditos y licencia

Basado en [CyberPulse](https://github.com/safernandez666/CyberPulse) de **Santiago Fernández**, publicado bajo licencia MIT. Esta versión agrega la plataforma multiempresa con planes Free y Full y registro público, autenticación con 2FA y roles, activos con agentes de inventario, integración con GitHub, superficie externa, verificación de CVE por versión, gestión de riesgos con KEV, EPSS, SLA e informe mensual, SBOM y fin de vida, canales (Slack, Rocket.Chat, Telegram, Discord, email y LinkedIn con cola de aprobación), programación, importación CSV, auditoría, interfaz en español e inglés, integración con Claude y la identidad de Hacker-Do, y rehace la integración con LinkedIn con conexión por usuario. Ver [`LICENSE`](LICENSE) y [`NOTICE`](NOTICE). La documentación original está en [`docs/upstream/`](docs/upstream/).
