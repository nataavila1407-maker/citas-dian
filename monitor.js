// Monitor de citas DIAN: abre la página, sigue los pasos hasta "Devoluciones"
// y avisa cuando aparece la lista de trámites (o sea, cuando hay citas).
// No llena datos ni agenda: eso lo hace la persona al recibir el aviso.
const { chromium } = require("playwright");
const fs = require("fs");

// ================== CONFIGURACIÓN (lo único que se edita) ==================
const URL = process.env.URL_DIAN || "https://agendamiento.dian.gov.co/";

// Textos de los botones en los que se hace clic, EN ORDEN.
const PASOS = [
  "Agendar cita",
  "Persona Natural",
  "Videoatención",
  "Devoluciones",
];

// Texto que muestra la página cuando NO hay citas.
const SIN_CITAS = "No se encontraron especialidades";

// Ciudades que sí sirven, separadas por coma. "todas" = avisa de cualquier ciudad.
const CIUDADES = (process.env.CIUDADES || "todas").split(",").map((c) => c.trim()).filter(Boolean);
const TODAS = CIUDADES.length === 0 || CIUDADES.some((c) => c.toLowerCase() === "todas");
const DONDE = TODAS ? "cualquier ciudad" : CIUDADES.join(", ");

// Cada cuántos segundos se consulta, y cuánto dura cada tanda antes de guardar el registro.
const INTERVALO_SEG = Number(process.env.INTERVALO_SEG || 15);
const TANDA_SEG = Number(process.env.TANDA_SEG || 60);
// ===========================================================================

const registro = [];
function anotar(mensaje) {
  console.log(mensaje);
  registro.push(mensaje);
}

// Deja anotado el resultado de esta consulta para el registro histórico.
function registrar(estado, detalle, conCaptura) {
  ultimoRegistro = Date.now();
  const ahora = new Date();
  const colombia = ahora.toLocaleString("sv-SE", { timeZone: "America/Bogota" });
  const utc = ahora.toISOString().replace(/\.\d+Z$/, "Z");
  const limpio = String(detalle || "").replace(/[;\r\n"]+/g, " ").replace(/\s+/g, " ").trim().slice(-400);
  const captura = conCaptura ? colombia.replace(" ", "_").replace(/:/g, "") + ".png" : "";
  fs.appendFileSync("linea.csv", [colombia, estado, limpio, utc, captura].join(";") + "\n");
  return captura;
}
let ultimoRegistro = 0;

// Recuerda entre tandas si ya se avisó (para no repetir el aviso cada 15 segundos).
function leerEstado() {
  try { return JSON.parse(fs.readFileSync("estado.json", "utf8")); } catch (e) { return { avisadas: [] }; }
}
function guardarEstado(e) { fs.writeFileSync("estado.json", JSON.stringify(e)); }
function sirve(opcion) {
  if (TODAS) return true;
  const n = (x) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  return CIUDADES.some((c) => n(opcion).includes(n(c)));
}

// Envía el aviso por los canales que estén configurados (WhatsApp y/o ntfy).
// Envía el aviso por los canales configurados (ntfy, Telegram y/o WhatsApp).
// Reintenta si el servicio falla y devuelve un resumen para dejarlo en el registro.
async function enviarConReintentos(nombre, hacer) {
  const esperas = [0, 5000, 15000, 30000];
  let ultimo = "";
  for (let i = 0; i < esperas.length; i++) {
    if (esperas[i]) await new Promise((r) => setTimeout(r, esperas[i]));
    try {
      const r = await hacer();
      ultimo = String(r.status);
      if (r.ok) {
        anotar(nombre + " enviado (respuesta " + r.status + ", intento " + (i + 1) + ").");
        return nombre + " ok";
      }
      const cuerpo = (await r.text().catch(() => "")).slice(0, 200);
      anotar(nombre + " rechazado (respuesta " + r.status + "): " + cuerpo);
    } catch (e) {
      ultimo = e.message;
      anotar(nombre + " falló: " + e.message);
    }
  }
  return nombre + " FALLÓ (" + ultimo + ")";
}

async function avisar(texto) {
  const resultados = [];
  const tel = process.env.WHATSAPP_PHONE;
  const key = process.env.WHATSAPP_APIKEY;
  const tema = process.env.NTFY_TOPIC;
  const fichaNtfy = process.env.NTFY_TOKEN;
  const tgToken = process.env.TELEGRAM_TOKEN;
  const tgChat = process.env.TELEGRAM_CHAT_ID;

  if (tema) {
    const cabeceras = { Title: "Citas DIAN", Priority: "urgent", Tags: "rotating_light", Click: URL };
    if (fichaNtfy) cabeceras.Authorization = "Bearer " + fichaNtfy;
    resultados.push(await enviarConReintentos("ntfy", () =>
      fetch("https://ntfy.sh/" + encodeURIComponent(tema), {
        method: "POST", body: texto, headers: cabeceras, signal: AbortSignal.timeout(15000),
      })));
  }
  if (tgToken && tgChat) {
    // Se pueden poner varios números de chat separados por coma.
    const chats = tgChat.split(/[,;\s]+/).map((c) => c.trim()).filter(Boolean);
    for (let n = 0; n < chats.length; n++) {
      const nombre = chats.length > 1 ? "Telegram " + (n + 1) : "Telegram";
      resultados.push(await enviarConReintentos(nombre, () =>
        fetch("https://api.telegram.org/bot" + tgToken + "/sendMessage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chats[n], text: texto }),
          signal: AbortSignal.timeout(15000),
        })));
    }
  }
  if (tel && key) {
    resultados.push(await enviarConReintentos("WhatsApp", () =>
      fetch(
        "https://api.callmebot.com/whatsapp.php?phone=" + encodeURIComponent(tel) +
        "&text=" + encodeURIComponent(texto) + "&apikey=" + encodeURIComponent(key),
        { signal: AbortSignal.timeout(20000) }
      )));
  }
  if (!resultados.length) {
    anotar("No hay ningún canal de aviso configurado; no se envió el mensaje.");
    return "sin canal de aviso";
  }
  return resultados.join(", ");
}

// Se ejecuta dentro de la página: busca el botón visible cuyo texto coincide,
// ignorando tildes, mayúsculas, espacios y saltos de línea.
function buscarBoton(texto) {
  const norm = (s) =>
    (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "").toLowerCase();
  const visible = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const st = getComputedStyle(e);
    return st.visibility !== "hidden" && st.display !== "none";
  };
  const objetivo = norm(texto);
  let exacto = null;
  let parcial = null;
  let largo = Infinity;
  for (const e of document.querySelectorAll("body *")) {
    const etiqueta = e.tagName;
    if (etiqueta === "SCRIPT" || etiqueta === "STYLE" || etiqueta === "OPTION" || etiqueta === "SELECT") continue;
    if (!norm(e.textContent).includes(objetivo)) continue;
    if (!visible(e)) continue;
    const txt = norm(e.innerText);
    if (!txt.includes(objetivo)) continue;
    if (txt === objetivo) {
      if (!exacto || exacto.contains(e)) exacto = e;
    } else if (txt.length < largo && txt.length < 300) {
      parcial = e;
      largo = txt.length;
    }
  }
  const el = exacto || parcial;
  return el ? el.closest(".boton, button, a, [role=button]") || el : null;
}

async function clicEnTexto(page, texto) {
  const limite = Date.now() + 40000;
  while (Date.now() < limite) {
    for (const frame of page.frames()) {
      const dir = frame.url();
      if (dir.includes("recaptcha") || dir === "about:blank") continue;
      const manija = await frame.evaluateHandle(buscarBoton, texto).catch(() => null);
      const el = manija ? manija.asElement() : null;
      if (el) {
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await el.click({ timeout: 15000 });
        return;
      }
    }
    await page.waitForTimeout(200);
  }
  throw new Error('No encontré en pantalla el botón "' + texto + '"');
}

// Se ejecuta dentro de la página: mira si salió el mensaje de "sin citas"
// o si apareció la lista desplegable de trámites.
function leerResultado(textoSinCitas) {
  const norm = (s) =>
    (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, "").toLowerCase();
  const visible = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const st = getComputedStyle(e);
    return st.visibility !== "hidden" && st.display !== "none";
  };
  const objetivo = norm(textoSinCitas);
  let mensaje = "";
  for (const e of document.querySelectorAll("body span, body p, body div, body label, body td")) {
    if (e.children.length > 0) continue;
    if (!norm(e.textContent).includes(objetivo)) continue;
    if (visible(e)) {
      mensaje = (e.innerText || "").trim();
      break;
    }
  }
  let listaVisible = false;
  let opciones = [];
  const zona = document.querySelector('[nombre="Servicios"]');
  const listas = zona ? Array.from(zona.querySelectorAll("select")) : [];
  for (const s of document.querySelectorAll("select")) {
    if (visible(s) && !listas.includes(s)) listas.push(s);
  }
  for (const s of listas) {
    const zonaVisible = visible(s) || (zona && zona.contains(s) && visible(zona));
    if (!zonaVisible) continue;
    listaVisible = true;
    opciones = opciones.concat(
      Array.from(s.options).map((o) => (o.text || "").trim()).filter((t) => t && !/^seleccion/i.test(t))
    );
  }
  return { mensaje, listaVisible, opciones };
}

// Guarda cómo está construida la página, para poder ajustar el bot.
async function guardarDiagnostico(page, motivo) {
  const lineas = ["Motivo: " + motivo, "Dirección: " + page.url(), ""];
  const frames = page.frames();
  for (let i = 0; i < frames.length; i++) {
    const dir = frames[i].url();
    if (dir.includes("recaptcha") || dir === "about:blank") continue;
    lineas.push("--- Marco " + i + ": " + dir);
    try {
      const info = await frames[i].evaluate(() => {
        const volcar = (raiz) => {
          let salida = "";
          for (const n of raiz.childNodes) {
            if (n.nodeType === 3) salida += n.textContent;
            else if (n.nodeType === 1) {
              const nombre = n.tagName.toLowerCase();
              if (nombre === "script" || nombre === "style") continue;
              const attrs = Array.from(n.attributes)
                .map((a) => " " + a.name + '="' + String(a.value).slice(0, 300) + '"')
                .join("");
              salida += "<" + nombre + attrs + ">";
              if (n.shadowRoot) salida += "<!--sombra-->" + volcar(n.shadowRoot) + "<!--/sombra-->";
              salida += volcar(n) + "</" + nombre + ">";
            }
          }
          return salida;
        };
        return {
          texto: (document.body ? document.body.innerText : "").slice(0, 6000),
          html: volcar(document.documentElement).slice(0, 1500000),
        };
      });
      lineas.push("Texto visible:", info.texto, "");
      fs.writeFileSync("marco-" + i + ".html", info.html);
    } catch (e) {
      lineas.push("No se pudo leer este marco: " + e.message, "");
    }
  }
  lineas.push("--- Registro", ...registro);
  fs.writeFileSync("diagnostico.txt", lineas.join("\n"));
}

// Una consulta: entra a la página, sigue los pasos y mira el resultado.
async function consultar(page, manual, vuelta) {
  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60000 });
  if (manual) await page.screenshot({ path: "paso-0-inicio.png", fullPage: true });
  for (let i = 0; i < PASOS.length; i++) {
    await clicEnTexto(page, PASOS[i]);
    if (manual) {
      await page.waitForTimeout(1500);
      await page.screenshot({ path: "paso-" + (i + 1) + ".png", fullPage: true });
    }
  }

  // Espera a que la página responda: mensaje de sin citas o lista de trámites.
  let resultado = { mensaje: "", listaVisible: false, opciones: [] };
  const limite = Date.now() + 25000;
  while (Date.now() < limite) {
    resultado = await page.evaluate(leerResultado, SIN_CITAS);
    if (resultado.mensaje || resultado.listaVisible) break;
    await page.waitForTimeout(200);
  }
  anotar("Consulta " + (vuelta + 1) + ": " + JSON.stringify(resultado));

  const estado = leerEstado();
  const minutoSinRegistro = Date.now() - ultimoRegistro > 55000;

  if (resultado.mensaje) {
    estado.avisadas = [];
    guardarEstado(estado);
    if (minutoSinRegistro || manual) registrar("sin_citas", resultado.mensaje, false);
    if (manual) await avisar("Prueba del bot DIAN: funciona. Por ahora NO hay citas en " + DONDE + ".");
  } else if (resultado.listaVisible) {
    const todas = resultado.opciones;
    const utiles = todas.filter(sirve);
    const nuevas = utiles.filter((o) => !estado.avisadas.includes(o));
    let aviso = "sin aviso (no es de " + DONDE + ")";
    let conCaptura = false;
    if (nuevas.length) {
      aviso = await avisar("🚨 DIAN: HAY CITAS — " + nuevas.join(" / ") + ". Entra YA: " + URL);
      conCaptura = true;
    } else if (utiles.length) {
      aviso = "ya avisado";
    }
    estado.avisadas = utiles;
    guardarEstado(estado);
    if (utiles.length || minutoSinRegistro) {
      const captura = registrar("hay_citas", "Trámites ofrecidos: " + todas.join(", ") + " | Aviso: " + aviso, conCaptura);
      if (captura) await page.screenshot({ path: "capturas_tanda/" + captura, fullPage: true }).catch(() => {});
    }
  } else if (minutoSinRegistro || manual) {
    const captura = registrar("no_reconocido", "No salió el mensaje de sin citas ni la lista de trámites", true);
    await page.screenshot({ path: "capturas_tanda/" + captura, fullPage: true }).catch(() => {});
  }
}

(async () => {
  const manual = process.env.MANUAL === "true";
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const context = await browser.newContext({
    locale: "es-CO",
    timezoneId: "America/Bogota",
    viewport: { width: 1366, height: 900 },
  });
  const page = await context.newPage();
  fs.mkdirSync("capturas_tanda", { recursive: true });
  let codigo = 0;

  try {
    const fin = Date.now() + TANDA_SEG * 1000;
    let vuelta = 0;
    let fallas = 0;
    while (true) {
      const inicioVuelta = Date.now();
      try {
        await consultar(page, manual, vuelta++);
      } catch (e) {
        // Si una consulta falla, se anota y se sigue con la próxima (no se cae la tanda).
        fallas++;
        anotar("Error: " + e.message);
        if (manual || Date.now() - ultimoRegistro > 55000) {
          // Se guarda una captura de lo que vio el bot, para poder revisar por qué falló.
          const capturaError = registrar("error", e.message, true);
          await page.screenshot({ path: "capturas_tanda/" + capturaError, fullPage: true }).catch(() => {});
        }
        if (manual) throw e;
        if (fallas >= 3) throw e;
      }
      if (manual) break;
      const siguiente = inicioVuelta + INTERVALO_SEG * 1000;
      if (siguiente >= fin) break;
      if (siguiente > Date.now()) await page.waitForTimeout(siguiente - Date.now());
    }
    if (manual) await guardarDiagnostico(page, "Prueba manual terminada");
  } catch (e) {
    anotar("Error: " + e.message);
    if (manual) registrar("error", e.message, false);
    await page.screenshot({ path: "error.png", fullPage: true }).catch(() => {});
    await guardarDiagnostico(page, e.message).catch(() => {});
    if (manual) await avisar("Prueba del bot DIAN: falló. " + e.message);
    codigo = 1;
  } finally {
    await browser.close();
  }
  process.exit(codigo);
})();
