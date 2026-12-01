import {
  initializeFirestore, persistentLocalCache, collection, setDoc, doc, getDocs, getDocFromServer, query, where, orderBy, limit,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { fb } from "./fb.js";
import { horaDeFoto } from "./exif.js";
import { CHECKLIST, GRUPOS, RESPUESTAS, CHECKLIST_AVISO, contarChecklist, itemsConNo } from "./checklist.js";
import {
  auth, primerEstado, entrar, registrar, asegurarPerfil, validar, mensajeError, salir,
  CLAVE_INICIAL, CUENTAS_INICIALES, usuarioDe, usuarioDeCorreo, ultimoUsuario, marcarCambioClave, debeCambiarClave, validarClaveNueva, cambiarClave,
} from "./cuenta.js";
import { CONDUCTORES } from "./conductores.js";

const db = initializeFirestore(fb, { localCache: persistentLocalCache() });

const TURNOS = ["Turno A", "Turno B", "Turno C", "Turno D"];
const PANOS = [["frente", "Frente"], ["atras", "Atrás"], ["izq", "Lado izquierdo"], ["der", "Lado derecho"]];
const MINUTOS_MAX_FOTO_INICIO = 14 * 60; // antigüedad máxima de la foto del odómetro inicial (un turno dura 12 horas; sirve la de la galería)
// La foto del odómetro final puede venir de la galería: sirve si se tomó después de comenzar el turno (y no en el futuro).
const fotoFinalValida = (isoHora) => {
  const t = Date.parse(isoHora);
  return Number.isFinite(t) && t >= Date.parse(activo.fecha) - 60000 && t <= Date.now() + 5 * 60000;
};
const LADO_MAX_FOTO = 800;          // lado mayor de cada foto, en pixeles
const PESO_MAX_FOTO = 400000;      // tamaño máximo de cada foto ya comprimida (caracteres base64)
const MAX_RECORRIDO_KM = 500;       // sobre este recorrido se pide confirmar el km final
// Versión visible en pantalla, para saber qué versión tiene cada teléfono.
const VERSION = "46";
const KEY_ULTIMO_KM = "cam.ultimoCierre";
const KEY_ULTIMO_TURNO = "cam.ultimoTurno";
const KEY_PATENTE = "cam.patente"; // última patente usada en este teléfono, solo para ahorrar escritura

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const mismoNombre = (a, b) => String(a).trim().toLocaleLowerCase("es").replace(/\s+/g, " ") === String(b).trim().toLocaleLowerCase("es").replace(/\s+/g, " ");
// Patente chilena: 4 letras y 2 números (ABCD12) o 2 letras y 4 números (AB1234). Se aceptan espacios, puntos y guiones al escribirla.
const normalizarPatente = (s) => String(s ?? "").toUpperCase().replace(/[\s.\-·]/g, "");
const patenteValida = (p) => /^[A-Z]{4}\d{2}$|^[A-Z]{2}\d{4}$/.test(p);
const fmtKm = (n) => Number(n || 0).toLocaleString("es-CL");
const hora = (iso) => new Date(iso).toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit", hour12: false });
const fechaHora = (iso) => new Date(iso).toLocaleString("es-CL", { dateStyle: "short", timeStyle: "short", hour12: false });
const minutosDesde = (iso) => (Date.now() - new Date(iso).getTime()) / 60000;
const conLimite = (promesa, ms) => Promise.race([promesa, new Promise((_, rej) => setTimeout(() => rej(new Error("tiempo agotado")), ms))]);

// Pide al navegador que no borre los datos del turno en curso cuando le falte espacio.
try { navigator.storage?.persist?.(); } catch { /* si no se puede, no pasa nada */ }

// ---------- Almacenamiento local (IndexedDB: las fotos no caben en localStorage) ----------
const base = new Promise((res, rej) => {
  const r = indexedDB.open("camioneta", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("kv");
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function leerLocal(clave) {
  const d = await base;
  return new Promise((res, rej) => {
    const q = d.transaction("kv").objectStore("kv").get(clave);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
// Guarda varias claves en una sola transacción (todo o nada).
async function guardarLocal(valores) {
  const d = await base;
  return new Promise((res, rej) => {
    const tx = d.transaction("kv", "readwrite");
    for (const [k, v] of Object.entries(valores)) tx.objectStore("kv").put(v, k);
    tx.oncomplete = () => res();
    tx.onerror = tx.onabort = () => rej(tx.error);
  });
}
function avisarFalloLocal(err) {
  console.warn("No se pudo guardar en el celular:", err);
  $("#aviso").hidden = false;
}

let activo = null;      // turno en curso
let pendientes = [];    // turnos cerrados que aún no suben
let ultimo = JSON.parse(localStorage.getItem(KEY_ULTIMO_TURNO) ?? "null"); // último turno cerrado (sin fotos), para compartir de nuevo
let perfil = null;      // cuenta que está usando la app: { uid, nombre, rol }
// El turno en curso se guarda por cuenta: si otro chofer entra en el mismo teléfono, no ve ni pisa el turno ajeno.
// Se identifica por el nombre de usuario (no por el uid): si un administrador reinicia la clave, la cuenta cambia de uid
// pero el turno en curso y los pendientes de esa persona siguen siendo suyos.
const claveActivo = () => `activo:${perfil.usuario}`;
const mios = () => pendientes.filter((p) => (p.usuario ? p.usuario === perfil?.usuario : p.uid === perfil?.uid));

const guardarActivo = () => guardarLocal({ [claveActivo()]: activo }).catch(avisarFalloLocal);
const guardarPendientes = () => guardarLocal({ pendientes }).catch(avisarFalloLocal);

// ---------- Sesión y sincronización ----------
// "sesion" se cumple cuando hay una cuenta dentro; todo lo que usa la nube espera eso.
let sesionLista;
const sesion = new Promise((res) => { sesionLista = res; });

// Enlace público de un turno: turno.html?id=<uuid>
const enlaceTurno = (id) => new URL(`turno.html?id=${id}`, location.href).href;

// Sube fotos y registro de cada turno pendiente. Se llama al cerrar, al recuperar señal y cada minuto.
let sincronizando = false;
async function sincronizarTurnos() {
  if (!navigator.onLine || sincronizando || !mios().length) return;
  sincronizando = true;
  try {
    await sesion;
    for (const p of mios()) { // los de otra cuenta suben cuando esa persona vuelva a entrar
      try {
        p.urls ??= {};
        for (const f of p.fotos) {
          if (p.urls[f.nombre]) continue; // ya subida en un intento anterior
          // Cada foto es un documento propio en Firestore (plan gratuito, sin Storage).
          const r = doc(db, "fotos", `${p.id}_${f.nombre}`);
          try {
            await conLimite(setDoc(r, { turnoId: p.id, nombre: f.nombre, uid: auth.currentUser.uid, dataUrl: f.dataUrl, creadoEn: p.creadoEn }), 60000);
          } catch (err) {
            // Las reglas no permiten reescribir: si la foto ya quedó de un intento anterior, está lista.
            const ya = await getDocFromServer(r).catch(() => null);
            if (!ya?.exists()) throw err;
          }
          p.urls[f.nombre] = true;
          await guardarPendientes();
        }
        try {
          await conLimite(setDoc(doc(db, "turnos", p.id), { ...p.turno, uid: auth.currentUser.uid, fotos: p.fotos.map((f) => f.nombre), creadoEn: p.creadoEn }), 30000);
        } catch (err) {
          // Si el registro ya quedó en el servidor en un intento anterior, está listo.
          const ya = await getDocFromServer(doc(db, "turnos", p.id)).catch(() => null);
          if (!ya?.exists()) throw err;
        }
        pendientes = pendientes.filter((x) => x.id !== p.id);
        await guardarPendientes();
      } catch (err) {
        console.warn("Turno pendiente, se reintentará:", err);
      }
    }
  } finally {
    sincronizando = false;
    actualizarEstadoFin();
  }
}
window.addEventListener("online", sincronizarTurnos);
setInterval(sincronizarTurnos, 60000);

function actualizarEstadoFin() {
  const falta = ultimo && pendientes.some((p) => p.id === ultimo.id);
  $("#estado-fin").textContent = falta
    ? "El enlace del turno se activará cuando haya señal para subir las fotos. No borres los datos de la app."
    : "El enlace del turno ya está activo.";
  const n = mios().length;
  $("#pendientes").hidden = !n;
  $("#pendientes").textContent = n === 1 ? "Hay 1 turno esperando señal para subir." : `Hay ${n} turnos esperando señal para subir.`;
}

// La camioneta trabaja en 2 turnos de 12 horas. El cierre solo sirve como km inicial si es el del turno
// inmediatamente anterior: si pasaron más de 14 horas, ese turno no se registró y el dato ya no corresponde.
const VIGENCIA_CIERRE_MS = 14 * 60 * 60 * 1000;
// Un cierre con fecha en el futuro (celular con la hora mal puesta) no sirve de referencia.
const TOLERANCIA_RELOJ_MS = 5 * 60 * 1000;
const enFuturo = (c) => Date.parse(c.cerradoEn) > Date.now() + TOLERANCIA_RELOJ_MS;
const cierreVigente = (c) => !!c && Number.isFinite(Date.parse(c.cerradoEn)) && !enFuturo(c) && Date.now() - Date.parse(c.cerradoEn) <= VIGENCIA_CIERRE_MS;

// Km de cierre del turno anterior (solo si está vigente): desde Firestore, o el último guardado en este celular.
async function ultimoKmCerrado() {
  let cierre = null;
  try {
    await sesion;
    const snap = await conLimite(getDocs(query(collection(db, "cierres"), orderBy("cerradoEn", "desc"), limit(10))), 10000);
    const d = snap.docs.map((x) => x.data()).find((x) => !enFuturo(x));   // salta los que traen una fecha futura
    if (d) {
      cierre = { km: d.kmFinal, cerradoEn: d.cerradoEn };
      localStorage.setItem(KEY_ULTIMO_KM, JSON.stringify(cierre));
    } else {
      localStorage.removeItem(KEY_ULTIMO_KM);
    }
  } catch {
    // Sin conexión: usa el valor guardado.
    try { cierre = JSON.parse(localStorage.getItem(KEY_ULTIMO_KM) ?? "null"); } catch { cierre = null; }
  }
  return cierreVigente(cierre) ? cierre.km : null;
}

// Registra solo el km del cierre, sin chofer ni salidas: es lo único que otro chofer necesita (y puede) leer.
function guardarCierre(id, turno) {
  localStorage.setItem(KEY_ULTIMO_KM, JSON.stringify({ km: turno.kmFinal, cerradoEn: turno.cerradoEn }));
  setDoc(doc(db, "cierres", id), {
    turno: turno.turno,
    cerradoEn: turno.cerradoEn,
    kmFinal: turno.kmFinal,
  }).catch((err) => console.warn("Cierre guardado localmente, se reintentará:", err));
}

// ---------- Vistas ----------
const VISTAS = ["vista-acceso", "vista-clave", "vista-espera", "vista-checklist", "vista-inicio", "vista-estado", "vista-cierre", "vista-salida", "vista-fin", "vista-mios"];
let vistaActual = "vista-inicio";
let origenSalida = "vista-estado";
function ir(id) {
  if (id === "vista-salida") origenSalida = vistaActual;
  for (const v of VISTAS) document.getElementById(v).hidden = v !== id;
  vistaActual = id;
  window.scrollTo(0, 0);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-ir]");
  if (b) ir(b.dataset.ir);
});

// ---------- Fotos ----------
function leerFoto(file) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve(null);
    const img = new Image();
    img.onload = () => {
      const escala = Math.min(1, LADO_MAX_FOTO / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * escala);
      c.height = Math.round(img.height * escala);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      // Fotos livianas: cada una debe caber holgada en un documento de Firestore (máximo 1 MB).
      let calidad = 0.6;
      let data = c.toDataURL("image/jpeg", calidad);
      while (data.length > PESO_MAX_FOTO && calidad > 0.2) {
        calidad -= 0.1;
        data = c.toDataURL("image/jpeg", calidad);
      }
      if (data.length > PESO_MAX_FOTO) return reject(new Error("foto demasiado pesada"));
      resolve(data);
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

// ---------- Inicio de turno ----------
$("#turno").innerHTML = `<option value="">Seleccionar</option>` + TURNOS.map((t) => `<option>${esc(t)}</option>`).join("");

function alertaKm(kmInicio, kmAnterior) {
  if (kmAnterior == null) return [];
  if (kmInicio > kmAnterior) return [`Hay ${fmtKm(kmInicio - kmAnterior)} km sin registrar desde el cierre anterior (${fmtKm(kmAnterior)}).`];
  if (kmInicio < kmAnterior) return [`El km inicial (${fmtKm(kmInicio)}) es menor que el cierre anterior (${fmtKm(kmAnterior)}).`];
  return [];
}

function renderInicio() {
  const f = $("#form-inicio");
  if (activo) {
    // Corrección de un turno ya iniciado: se conservan sus fotos.
    f.turno.value = activo.turno;
    f.kmInicio.value = activo.kmInicio;
  }
  f.chofer.value = activo?.chofer ?? CONDUCTORES[f.turno.value] ?? perfil.nombre;
  f.patente.value = activo?.patente ?? localStorage.getItem(KEY_PATENTE) ?? "";
  $("#descartar-inicio").hidden = !activo;
  $("#quien").textContent = `Sesión: ${perfil.nombre} · v${VERSION}`;
  $("#foto-inicio-ok").hidden = !activo?.fotos.inicio;
  $("#recompartir-ultimo").hidden = !ultimo || !!activo;
}

// Al elegir el turno, el nombre del conductor se llena con el de ese turno (o con la cuenta, si el turno no tiene uno fijo).
$("#turno").addEventListener("change", () => {
  const f = $("#form-inicio");
  f.chofer.value = CONDUCTORES[f.turno.value] ?? perfil.nombre;
});

// La hora de inicio es la de captura de la foto del odómetro inicial, no la del botón Continuar.
let fotoInicioTmp = null;
$("#form-inicio").addEventListener("change", async (e) => {
  if (e.target.name !== "fotoInicio") return;
  const msg = $("#msg-inicio");
  msg.textContent = "";
  fotoInicioTmp = null;
  const file = e.target.files?.[0];
  if (!file) return;
  const h = await horaDeFoto(file);
  if (minutosDesde(h.hora) > MINUTOS_MAX_FOTO_INICIO) {
    e.target.value = "";
    msg.textContent = "Esa foto tiene más de 14 horas. Elige la foto del odómetro de este turno.";
    return;
  }
  const dataUrl = await leerFoto(file).catch(() => null);
  if (!dataUrl) { e.target.value = ""; msg.textContent = "No se pudo leer la foto. Intenta de nuevo."; return; }
  fotoInicioTmp = { dataUrl, ...h };
});

$("#form-inicio").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const msg = $("#msg-inicio");
  msg.textContent = "";
  const turno = f.turno.value;
  const chofer = f.chofer.value.trim() || perfil.nombre;
  const kmInicio = Number(f.kmInicio.value);
  const patente = normalizarPatente(f.patente.value);
  if (!patenteValida(patente)) { msg.textContent = "Escribe la patente del vehículo, por ejemplo ABCD12 o AB1234."; return; }
  if (!turno || !chofer) { msg.textContent = "Selecciona el turno e indica el nombre del chofer."; return; }
  if (!Number.isInteger(kmInicio) || kmInicio <= 0) { msg.textContent = "Ingresa el kilometraje inicial."; return; }
  if (!fotoInicioTmp && !activo?.fotos.inicio) { msg.textContent = "Toma la foto del odómetro."; return; }
  const kmAnterior = await ultimoKmCerrado();

  activo = {
    ...(activo ?? { salidas: [], fotos: {}, paneles: {}, checklist: {}, checklistObs: "" }),
    conductor: `${turno} · ${chofer}`,
    turno,
    chofer,
    patente,
    registradoPor: perfil.nombre, // quién tenía la sesión abierta (puede ser un reemplazo)
    kmInicio,
    alertas: alertaKm(kmInicio, kmAnterior),
  };
  if (fotoInicioTmp) {
    activo.fotos.inicio = fotoInicioTmp.dataUrl;
    // La hora de inicio es la de la primera foto: si después se reemplaza la foto, la hora de inicio no cambia.
    if (!activo.fecha) {
      activo.fecha = fotoInicioTmp.hora;
      activo.inicioVerificado = fotoInicioTmp.verificada;
    }
  }
  fotoInicioTmp = null;
  f.fotoInicio.value = "";
  localStorage.setItem(KEY_PATENTE, patente);
  guardarActivo();
  if (volverACierre) {
    // Corrección hecha desde la pantalla de cierre: vuelve ahí sin perder lo ya ingresado.
    volverACierre = false;
    $("#km-inicio-txt").textContent = fmtKm(activo.kmInicio);
    $("#form-cierre").kmFinal.dispatchEvent(new Event("input", { bubbles: true }));
    ir("vista-cierre");
    return;
  }
  renderEstado();
  ir("vista-estado");
});

$("#recompartir-ultimo").addEventListener("click", () => { if (ultimo) compartir(ultimo); });

// ---------- Mis turnos: cada chofer ve solo los turnos cerrados desde su propio celular ----------
$("#ver-mios").addEventListener("click", async () => {
  const lista = $("#lista-mios");
  lista.innerHTML = `<p class="ayuda">Cargando…</p>`;
  ir("vista-mios");
  try {
    await sesion;
    const snap = await conLimite(getDocs(query(collection(db, "turnos"), where("uid", "==", auth.currentUser.uid))), 15000);
    const cerrados = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.creadoEn < b.creadoEn ? 1 : -1));
    const esperando = mios().length ? `<p class="ayuda">${mios().length === 1 ? "1 turno espera" : mios().length + " turnos esperan"} señal para subir.</p>` : "";
    lista.innerHTML = esperando + (cerrados.map((t) => `
      <div class="card mio">
        <a href="turno.html?id=${esc(t.id)}">
          <strong>${fechaHora(t.fecha)} · ${esc(t.conductor)}</strong>
          <span>Km ${fmtKm(t.kmInicio)} → ${fmtKm(t.kmFinal)} · Recorrido ${fmtKm(t.recorrido)} km</span>
        </a>
        <button type="button" class="secundario" data-wsp="${esc(t.id)}">Enviar por WhatsApp</button>
      </div>`).join("") || `<p class="ayuda">Aún no hay turnos cerrados desde este celular.</p>`);
    lista.onclick = (ev) => {
      const b = ev.target.closest("[data-wsp]");
      const t = b && cerrados.find((x) => x.id === b.dataset.wsp);
      if (t) compartir({ id: t.id, turno: t });
    };
  } catch {
    lista.innerHTML = `<p class="msg">No se pudieron cargar tus turnos. Revisa la señal e intenta de nuevo.</p>`;
  }
});

// ---------- Estado de la camioneta ----------
function renderEstado() {
  $("#panos").innerHTML = PANOS.map(([k, nombre]) => `
    <label class="pano ${activo.paneles[k] ? "listo" : ""}">
      ${activo.paneles[k] ? `<img src="${activo.paneles[k]}" alt="${nombre}">` : `<span class="vacio">Sin foto</span>`}
      <strong>${nombre}</strong>
      <input class="sr-only" type="file" accept="image/*" data-pano="${k}">
      <span class="btn-mini">${activo.paneles[k] ? "Repetir foto" : "Tomar foto"}</span>
    </label>`).join("");
  const al = $("#alertas-turno");
  al.hidden = !activo.alertas.length;
  al.textContent = activo.alertas.join(" ");
  renderExplicacionKm();

  // Combustible y revisión siempre reflejan el turno en curso (no lo que quedó en pantalla del turno anterior).
  const c = $("#combustible");
  const cargo = !!activo.combustible?.cargo;
  c.querySelector("[name=cargoCombustible]").checked = cargo;
  c.querySelector("[name=litros]").value = activo.combustible?.litros ?? "";
  c.querySelector("[name=fotoCombustible]").value = "";
  $("#carga-detalle").hidden = !cargo;
  if (!activo.fotosCombustible) { activo.fotosCombustible = activo.fotos.combustible ? [activo.fotos.combustible] : []; delete activo.fotos.combustible; }
  renderFotosCombustible();
  actualizarAvanceChecklist();
  $("#limpieza").querySelector("[name=limpieza]").checked = !!activo.limpieza;
  $("#msg-estado").textContent = "";
  renderSalidas();
}

$("#panos").addEventListener("change", async (e) => {
  const k = e.target.dataset.pano;
  if (!k) return;
  const data = await leerFoto(e.target.files?.[0]).catch(() => null);
  if (data) {
    activo.paneles[k] = data;
    guardarActivo();
    renderEstado();
  } else {
    $("#msg-estado").textContent = "No se pudo leer la foto. Intenta de nuevo.";
  }
});

$("#combustible").addEventListener("change", async (e) => {
  if (e.target.name === "cargoCombustible") {
    $("#carga-detalle").hidden = !e.target.checked;
    activo.combustible = { ...(activo.combustible ?? {}), cargo: e.target.checked };
  }
  if (e.target.name === "fotoCombustible") {
    let sobran = 0;
    for (const archivo of [...(e.target.files ?? [])]) {
      if (activo.fotosCombustible.length >= MAX_FOTOS_COMBUSTIBLE || totalFotos() >= MAX_FOTOS_TURNO) { sobran++; continue; }
      const foto = await leerFoto(archivo).catch(() => null);
      if (foto) activo.fotosCombustible.push(foto);
    }
    e.target.value = "";
    renderFotosCombustible();
    $("#msg-estado").textContent = sobran ? `Solo caben ${MAX_FOTOS_COMBUSTIBLE} fotos de combustible (y ${MAX_FOTOS_TURNO} fotos en todo el turno).` : "";
  }
  guardarActivo();
});
$("#fotos-combustible").addEventListener("click", (e) => {
  const q = e.target.closest("[data-comb-quitar]");
  if (!q) return;
  activo.fotosCombustible.splice(Number(q.dataset.combQuitar), 1);
  renderFotosCombustible();
  guardarActivo();
});
$("#combustible").addEventListener("input", (e) => {
  if (e.target.name !== "litros") return;
  activo.combustible = { ...(activo.combustible ?? {}), litros: e.target.value };
  guardarActivo();
});

// La limpieza es 1 o 2 veces por semana: se anota solo cuando se hace y no es requisito para cerrar.
$("#limpieza").addEventListener("change", (e) => {
  activo.limpieza = e.target.checked;
  guardarActivo();
});

// ---------- Check list de la camioneta (obligatorio en cada turno) ----------
function renderChecklist() {
  const item = (it, i) => `
    <div class="item-ck ${activo.checklist[it.id] === "no" ? "con-no" : ""}">
      <span>${i + 1}. ${esc(it.texto)}</span>
      <div class="seg" role="radiogroup" aria-label="${esc(it.corto)}">
        ${Object.entries(RESPUESTAS).map(([v, n]) => `<label><input type="radio" name="ck-${it.id}" value="${v}" ${activo.checklist[it.id] === v ? "checked" : ""}><span>${n}</span></label>`).join("")}
      </div>
    </div>`;
  // Cuatro grupos desplegables: se abre solo el primero que tenga algo pendiente.
  $("#lista-checklist").innerHTML = GRUPOS.map((g, gi) => `
    <details class="grupo-ck" data-grupo="${gi}">
      <summary><span>${esc(g)}</span><span class="chip"></span></summary>
      ${CHECKLIST.map((it, i) => (it.grupo === gi ? item(it, i) : "")).join("")}
    </details>`).join("");
  $("#checklist-obs").value = activo.checklistObs ?? "";
  actualizarAvanceChecklist();
  abrirPendiente();
}
function abrirPendiente() {
  const grupos = [...document.querySelectorAll(".grupo-ck")];
  const pendiente = grupos.find((d) => contarChecklist(activo.checklist, Number(d.dataset.grupo)).falta);
  grupos.forEach((d) => { d.open = d === pendiente; });
}
function actualizarGrupos() {
  document.querySelectorAll(".grupo-ck").forEach((d) => {
    const c = contarChecklist(activo.checklist, Number(d.dataset.grupo));
    const chip = d.querySelector(".chip");
    chip.textContent = c.falta ? (c.falta === c.si + c.no + c.na + c.falta ? "Pendiente" : `Faltan ${c.falta}`) : c.no ? `${c.no} NO` : "✓ Listo";
    chip.className = `chip ${c.falta ? "pend" : c.no ? "no" : "ok"}`;
  });
  $("#aviso-no").hidden = !contarChecklist(activo.checklist).no;
}
function actualizarAvanceChecklist() {
  const c = contarChecklist(activo.checklist);
  const hechos = CHECKLIST.length - c.falta;
  const txt = c.falta ? `${hechos} de ${CHECKLIST.length} ítems respondidos.` : `Completo: ${c.si} SI · ${c.no} NO · ${c.na} N.A.`;
  $("#avance-checklist").textContent = txt;
  $("#checklist-estado").textContent = hechos ? txt : "Sin responder. Es obligatorio para cerrar el turno.";
  $("#abrir-checklist").textContent = c.falta ? "Completar check list" : "Revisar check list";
  actualizarGrupos();
}
$("#aviso-no").textContent = CHECKLIST_AVISO;
$("#abrir-checklist").addEventListener("click", () => { renderChecklist(); ir("vista-checklist"); });
$("#cerrar-checklist").addEventListener("click", () => { renderEstado(); ir("vista-estado"); });
$("#lista-checklist").addEventListener("change", (e) => {
  if (e.target.type !== "radio") return;
  const grupo = Number(e.target.closest(".grupo-ck").dataset.grupo);
  const faltaban = contarChecklist(activo.checklist, grupo).falta;
  activo.checklist[e.target.name.slice(3)] = e.target.value;
  e.target.closest(".item-ck").classList.toggle("con-no", e.target.value === "no");
  guardarActivo();
  actualizarAvanceChecklist();
  // Al completar un grupo se pliega y se abre el siguiente pendiente.
  if (faltaban && !contarChecklist(activo.checklist, grupo).falta) abrirPendiente();
});
// No hay botón de "marcar todo": cada ítem debe revisarse y responderse uno por uno.
$("#checklist-obs").addEventListener("input", (e) => {
  activo.checklistObs = e.target.value;
  guardarActivo();
});

let volverACierre = false;
$("#volver-inicio").addEventListener("click", () => { volverACierre = false; renderInicio(); ir("vista-inicio"); });
$("#corregir-desde-cierre").addEventListener("click", () => { volverACierre = true; renderInicio(); ir("vista-inicio"); });

// Lo que falta del estado de la camioneta para poder cerrar el turno.
function faltantesEstado() {
  const f = [];
  if (!activo.fotos.inicio) f.push("Foto del odómetro inicial");
  for (const [k, n] of PANOS) if (!activo.paneles[k]) f.push(`Foto panorámica: ${n}`);
  const ck = contarChecklist(activo.checklist);
  if (ck.falta) f.push(`Check list de la camioneta: ${ck.falta === CHECKLIST.length ? "sin responder" : "faltan " + ck.falta + " ítems por responder"}`);
  else if (ck.no && !(activo.checklistObs ?? "").trim()) f.push("Check list: explica en Observaciones los ítems marcados NO");
  if (activo.combustible?.cargo) {
    if (!(Number(activo.combustible.litros) > 0)) f.push("Litros de combustible cargados");
    if (!activo.fotosCombustible?.length) f.push("Foto del medidor de combustible");
  }
  return f;
}
const listaFaltantes = (titulo, f) => `${titulo}\n${f.map((x) => "• " + x).join("\n")}`;

$("#continuar-estado").addEventListener("click", () => {
  const faltan = faltantesEstado();
  if (faltan.length) { $("#msg-estado").textContent = listaFaltantes("Para continuar falta:", faltan); return; }
  $("#msg-estado").textContent = "";
  renderCierre();
  ir("vista-cierre");
});

// ---------- Salidas de faena (en cualquier momento del turno) ----------
function renderSalidas() {
  const lista = activo?.salidas ?? [];
  document.querySelectorAll(".lista-salidas").forEach((el) => {
    el.innerHTML = lista.length
      ? lista.map((s) => `<div class="salida">${hora(s.hora)} · ${esc(s.motivo)} <span class="ayuda">(autorizó ${esc(s.autorizadaPor)})</span></div>`).join("")
      : `<p class="ayuda">Sin salidas de faena en este turno.</p>`;
  });
}

$("#form-salida").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  const msg = $("#msg-salida");
  msg.textContent = "";
  if (!activo) return;
  const autorizadaPor = f.autorizadaPor.value;
  const motivo = f.motivo.value.trim();
  if (!autorizadaPor) { msg.textContent = "Sin autorización de un jefe no se puede salir de faena."; return; }
  if (!motivo) { msg.textContent = "Indica el motivo de la salida."; return; }
  activo.salidas.push({ hora: new Date().toISOString(), autorizadaPor, motivo });
  guardarActivo();
  f.reset();
  renderSalidas();
  ir(origenSalida);
});
$("#volver-salida").addEventListener("click", () => ir(origenSalida));

// ---------- Cierre ----------
let recorridoConfirmado = null;
function renderCierre() {
  // Si no hay foto final, o no cuadra con este turno, se descarta; si no, se conserva aunque el chofer vuelva a corregir algo.
  if (!activo.fotos.final || !fotoFinalValida(activo.fotos.finalHora)) {
    activo.fotos.final = null;
    activo.fotos.finalHora = null;
    guardarActivo();
    $("#form-cierre").fotoFinal.value = "";
  }
  mostrarFotoGuardada($("#foto-final-ok"), activo.fotos.final);
  // Novedades: cada una con su texto y su foto. Un turno de una versión anterior trae una sola foto de novedad.
  if (!activo.novedades) {
    activo.novedades = [{ texto: "", foto: activo.fotos.novedad ?? null }];
    delete activo.fotos.novedad;
    guardarActivo();
  }
  renderNovedades();
  $("#km-inicio-txt").textContent = fmtKm(activo.kmInicio);
  $("#recorrido-txt").textContent = "—";
  $("#msg-cierre").textContent = "";
  recorridoConfirmado = null;
  renderSalidas();
}

// Muestra (o esconde) la miniatura de una foto ya guardada, con su botón para quitarla.
// Al tocar una miniatura se abre la foto grande; se cierra tocando en cualquier parte.
document.addEventListener("click", (ev) => {
  const img = ev.target.closest(".foto-guardada img");
  if (!img || !img.src) return;
  const v = document.createElement("div");
  v.className = "visor-foto";
  v.innerHTML = `<img alt="Foto ampliada"><span>Toca para cerrar</span>`;
  v.querySelector("img").src = img.src;
  v.addEventListener("click", () => v.remove());
  document.body.append(v);
});
// ---------- Explicación de los km sin registrar ----------
// Los turnos van en parejas de relevo: A con B, y C con D.
const TURNO_DE_RELEVO = { "Turno A": "Turno B", "Turno B": "Turno A", "Turno C": "Turno D", "Turno D": "Turno C" };
const TEXTO_DETALLE_KM = { relevo: "Conductor del turno de relevo", fuera: "¿Dónde o para qué?", otro: "Describe a qué corresponden" };
function renderExplicacionKm() {
  const caja = $("#explica-km");
  caja.hidden = !activo.alertas.length;
  if (caja.hidden) return;
  const e = activo.explicacion ?? { tipo: "", detalle: "" };
  if (e.tipo === "relevo" && !e.detalle) e.detalle = CONDUCTORES[TURNO_DE_RELEVO[activo.turno]] ?? "";   // sugerencia: el conductor del otro turno
  $("#explica-tipo").value = e.tipo;
  $("#explica-detalle").value = e.detalle;
  $("#explica-detalle-lbl").hidden = !TEXTO_DETALLE_KM[e.tipo];
  $("#explica-detalle-txt").textContent = TEXTO_DETALLE_KM[e.tipo] ?? "";
}
$("#explica-tipo").addEventListener("change", (e) => {
  activo.explicacion = { tipo: e.target.value, detalle: "" };
  renderExplicacionKm();
  guardarActivo();
});
$("#explica-detalle").addEventListener("input", (e) => {
  activo.explicacion = { ...(activo.explicacion ?? {}), detalle: e.target.value };
});
$("#explica-detalle").addEventListener("change", guardarActivo);
function textoExplicacionKm(a) {
  const e = a.explicacion;
  if (!a.alertas?.length || !e?.tipo) return "";
  const d = String(e.detalle ?? "").trim();
  if (e.tipo === "relevo") return `Kilómetros recorridos en el ${TURNO_DE_RELEVO[a.turno] ?? "turno de relevo"}${d ? ` (${d})` : ""}`;
  if (e.tipo === "fuera") return `Traslado fuera de turno${d ? `: ${d}` : ""}`;
  if (e.tipo === "error") return "Error al digitar el km en el cierre anterior";
  return d || "Otro motivo";
}

// Fotos de combustible (medidor, boleta…): hasta 3, y entre todo el turno no pueden pasar de 12 (límite de las reglas).
const MAX_FOTOS_COMBUSTIBLE = 3;
const MAX_FOTOS_TURNO = 12;
const totalFotos = () => (activo.fotos.inicio ? 1 : 0) + Object.values(activo.paneles).filter(Boolean).length + (activo.fotos.final ? 1 : 0)
  + (activo.fotosCombustible?.length ?? 0) + (activo.novedades ?? []).filter((n) => n.foto).length;
function renderFotosCombustible() {
  $("#fotos-combustible").innerHTML = activo.fotosCombustible.map((d, i) => `
    <div class="foto-guardada"><img alt="Foto de combustible ${i + 1}" src="${d}">
      <div><p class="ayuda">Foto ${i + 1} guardada ✓</p><button type="button" class="enlace-peligro" data-comb-quitar="${i}">Quitar esta foto</button></div>
    </div>`).join("");
}
function mostrarFotoGuardada(caja, dataUrl) {
  caja.hidden = !dataUrl;
  const img = caja.querySelector("img");
  if (dataUrl) img.src = dataUrl; else img.removeAttribute("src");
}

// ---------- Novedades (varias, cada una con su foto) ----------
const MAX_NOVEDADES = 5;           // junto con las otras fotos del turno, cabe en el límite de 12 fotos
const TOPE_TEXTO_NOVEDADES = 1800; // las reglas aceptan hasta 2000 caracteres entre todas
function renderNovedades() {
  const lista = $("#novedades-lista");
  const n = activo.novedades.length;
  lista.replaceChildren();
  activo.novedades.forEach((nov, i) => {
    const div = document.createElement("div");
    div.className = "novedad-item";
    div.innerHTML = `
      <label>Novedad ${i + 1}
        <textarea name="novedad" data-nov="${i}" rows="2" maxlength="${Math.floor(TOPE_TEXTO_NOVEDADES / n)}" placeholder="Sin novedades"></textarea>
      </label>
      <label>Foto de la novedad ${i + 1} (opcional)
        <input type="file" accept="image/*" data-nov-foto="${i}">
      </label>
      <div class="foto-guardada" ${nov.foto ? "" : "hidden"}>
        <img alt="Foto de la novedad ${i + 1}" ${nov.foto ? `src="${nov.foto}"` : ""}>
        <div>
          <p class="ayuda">Foto guardada ✓ (el cuadro de arriba siempre dice «ningún archivo»). Elige otra para reemplazarla.</p>
          <button type="button" class="enlace-peligro" data-nov-quitar-foto="${i}">Quitar esta foto</button>
        </div>
      </div>
      ${n > 1 ? `<button type="button" class="enlace-peligro" data-nov-quitar="${i}">Quitar esta novedad</button>` : ""}`;
    div.querySelector("textarea").value = nov.texto;
    lista.append(div);
  });
  $("#agregar-novedad").hidden = n >= MAX_NOVEDADES;
}
$("#novedades-lista").addEventListener("input", (e) => {
  if (e.target.dataset.nov !== undefined) activo.novedades[Number(e.target.dataset.nov)].texto = e.target.value;
});
$("#novedades-lista").addEventListener("change", async (e) => {
  if (e.target.dataset.nov !== undefined) { guardarActivo(); return; }
  if (e.target.dataset.novFoto === undefined) return;
  const i = Number(e.target.dataset.novFoto);
  if (!activo.novedades[i].foto && totalFotos() >= MAX_FOTOS_TURNO) {
    e.target.value = "";
    $("#msg-cierre").textContent = `Un turno admite hasta ${MAX_FOTOS_TURNO} fotos en total. Quita alguna para agregar otra.`;
    return;
  }
  const foto = await leerFoto(e.target.files?.[0]).catch(() => null);
  activo.novedades[i].foto = foto;
  mostrarFotoGuardada(e.target.closest(".novedad-item").querySelector(".foto-guardada"), foto);
  guardarActivo();
});
$("#novedades-lista").addEventListener("click", (e) => {
  const qf = e.target.closest("[data-nov-quitar-foto]");
  if (qf) {
    const i = Number(qf.dataset.novQuitarFoto);
    activo.novedades[i].foto = null;
    const item = qf.closest(".novedad-item");
    item.querySelector("[data-nov-foto]").value = "";
    mostrarFotoGuardada(item.querySelector(".foto-guardada"), null);
    guardarActivo();
    return;
  }
  const q = e.target.closest("[data-nov-quitar]");
  if (!q) return;
  activo.novedades.splice(Number(q.dataset.novQuitar), 1);
  guardarActivo();
  renderNovedades();
});
$("#agregar-novedad").addEventListener("click", () => {
  if (activo.novedades.length >= MAX_NOVEDADES) return;
  activo.novedades.push({ texto: "", foto: null });
  guardarActivo();
  renderNovedades();
});

$("#form-cierre").addEventListener("input", (e) => {
  if (e.target.name !== "kmFinal") return;
  const d = Number(e.target.value) - activo.kmInicio;
  $("#recorrido-txt").textContent = e.target.value && d >= 0 ? `${fmtKm(d)} km` : "—";
});

$("#quitar-foto-final").addEventListener("click", () => {
  activo.fotos.final = null;
  activo.fotos.finalHora = null;
  $("#form-cierre").fotoFinal.value = "";
  mostrarFotoGuardada($("#foto-final-ok"), null);
  guardarActivo();
});
$("#form-cierre").addEventListener("change", async (e) => {
  const msg = $("#msg-cierre");
  if (e.target.name === "fotoFinal") {
    msg.textContent = "";
    activo.fotos.final = null;
    activo.fotos.finalHora = null;
    const file = e.target.files?.[0];
    if (file) {
      const h = await horaDeFoto(file);
      if (!fotoFinalValida(h.hora)) {
        e.target.value = "";
        msg.textContent = "Esa foto es de antes de comenzar este turno. Elige la foto del odómetro final de hoy.";
      } else {
        activo.fotos.final = await leerFoto(file).catch(() => null);
        activo.fotos.finalHora = h.hora;
        activo.finalVerificado = h.verificada;
        if (!activo.fotos.final) msg.textContent = "No se pudo leer la foto. Intenta de nuevo.";
      }
    }
    mostrarFotoGuardada($("#foto-final-ok"), activo.fotos.final);
  }
  guardarActivo();
});

function textoCombustible(c) {
  if (!c?.cargo) return "sin carga";
  return `${c.litros ? c.litros + " L" : "litros no informados"}, foto del medidor en el enlace`;
}
function textoSalidas(t) {
  return (t.salidas || []).map((s) => `${hora(s.hora)} · ${s.motivo} (autorizó ${s.autorizadaPor})`).join(" | ");
}
function lineasChecklist(t) {
  const c = contarChecklist(t.checklist);
  const no = itemsConNo(t.checklist);
  return [
    `Check list (${CHECKLIST.length} ítems): ${c.si} SI · ${c.no} NO · ${c.na} N.A.`,
    ...(no.length ? [`❌ Con NO: ${no.join(", ")}`] : []),
    ...(t.checklistObs ? [`Obs. check list: ${t.checklistObs}`] : []),
  ];
}
// El mensaje de WhatsApp no lleva la marca "hora no verificada" (en iPhone saldría siempre);
// queda en la página del turno y en el CSV, para quien quiera auditar.

function resumen(t) {
  return [
    "🚚 OHLA Chile · Camioneta de Servicios Túnel",
    `Conductor: ${t.conductor}`,
    ...(t.patente ? [`Patente: ${t.patente}`] : []),
    ...(t.registradoPor ? [`Registrado por: ${t.registradoPor}`] : []),
    `Inicio de turno (foto odómetro): ${fechaHora(t.fecha)}`,
    `Km inicio: ${fmtKm(t.kmInicio)} · Km final: ${fmtKm(t.kmFinal)} · Recorrido: ${fmtKm(t.recorrido)} km`,
    `Término de turno (foto odómetro final): ${t.odometroFinal ? fechaHora(t.odometroFinal) : "sin foto"}`,
    ...lineasChecklist(t),
    ...(t.limpieza ? ["🧽 Limpieza: realizada en este turno"] : []),
    `Combustible: ${textoCombustible(t.combustible)}`,
    `Salidas de faena: ${textoSalidas(t) || "ninguna"}`,
    ...(String(t.novedad || "").includes("\n") ? ["Novedades:", t.novedad] : [`Novedades: ${t.novedad || "sin novedades"}`]),
    ...(t.alertas?.length ? [`⚠️ ${t.alertas.join(" ")}`] : []),
    ...(t.alertas?.length && t.explicacionKm ? [`Explicación: ${t.explicacionKm}`] : []),
  ].join("\n");
}

// Debe llamarse directamente desde el clic (gesto del usuario) para que el navegador permita compartir.
function compartir(p) {
  const texto = `${resumen(p.turno)}\n🔗 Ver turno y fotos: ${enlaceTurno(p.id)}`;
  // Abre WhatsApp directo con el mensaje escrito: el chofer solo elige el grupo y toca enviar.
  const url = `https://wa.me/?text=${encodeURIComponent(texto)}`;
  const ventana = window.open(url, "_blank");
  if (!ventana) location.href = url; // si el navegador bloquea la ventana nueva, abre WhatsApp en esta misma
}

$("#form-cierre").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  const msg = $("#msg-cierre");
  msg.textContent = "";
  const kmFinal = Number(f.kmFinal.value);
  // Las novedades con texto o con foto; si hay más de una se numeran (la foto n.º 2 se llama «novedad2», etc.).
  const novedades = activo.novedades.map((n) => ({ texto: String(n.texto ?? "").trim(), foto: n.foto })).filter((n) => n.texto || n.foto);
  const novedad = novedades.length === 1 ? (novedades[0].texto || "(solo foto)") : novedades.map((n, i) => `${i + 1}) ${n.texto || "(solo foto)"}`).join("\n");

  // No se cierra ni se genera el enlace si falta algún dato: se avisa todo lo que falta, de una vez.
  const faltan = faltantesEstado();
  if (!activo.fotos.final) faltan.push("Foto del odómetro final");
  if (f.kmFinal.value === "" || !Number.isInteger(kmFinal) || kmFinal < activo.kmInicio) faltan.push(`Kilometraje final (igual o mayor al inicial, ${fmtKm(activo.kmInicio)})`);
  if (faltan.length) { msg.textContent = listaFaltantes("No se puede cerrar el turno. Falta:", faltan); return; }

  const recorrido = kmFinal - activo.kmInicio;
  if (recorrido > MAX_RECORRIDO_KM && recorridoConfirmado !== kmFinal) {
    recorridoConfirmado = kmFinal;
    msg.textContent = `El recorrido sería de ${fmtKm(recorrido)} km. Revisa el km final; si es correcto, presiona de nuevo para cerrar.`;
    return;
  }
  if (!fotoFinalValida(activo.fotos.finalHora)) {
    activo.fotos.final = null;
    activo.fotos.finalHora = null;
    guardarActivo();
    f.fotoFinal.value = "";
    msg.textContent = "La foto del odómetro final es de antes de comenzar este turno. Elige la de hoy.";
    return;
  }

  const cerradoEn = new Date().toISOString();
  const turno = {
    turno: activo.turno,
    chofer: activo.chofer,
    patente: activo.patente ?? "",
    // Solo se guarda si la sesión es de otra persona que el conductor del turno (un reemplazo).
    ...(activo.registradoPor && !mismoNombre(activo.registradoPor, activo.chofer) ? { registradoPor: activo.registradoPor } : {}),
    conductor: activo.conductor,
    fecha: activo.fecha,
    inicioVerificado: activo.inicioVerificado ?? false,
    kmInicio: activo.kmInicio,
    kmFinal,
    recorrido,
    salidas: activo.salidas,
    odometroFinal: activo.fotos.finalHora,
    finalVerificado: activo.finalVerificado ?? false,
    checklist: activo.checklist,
    checklistObs: (activo.checklistObs ?? "").trim(),
    limpieza: !!activo.limpieza,
    combustible: activo.combustible ?? null,
    novedad,
    alertas: activo.alertas,
    ...(textoExplicacionKm(activo) ? { explicacionKm: textoExplicacionKm(activo) } : {}),
    cerradoEn,
  };
  const fotos = [
    ["inicio", activo.fotos.inicio],
    ...PANOS.map(([k]) => [k, activo.paneles[k]]),
    ["final", activo.fotos.final],
    ...novedades.map((n, i) => [i === 0 ? "novedad" : `novedad${i + 1}`, n.foto]),
    ...(turno.combustible?.cargo ? activo.fotosCombustible.map((d, i) => [i === 0 ? "combustible" : `combustible${i + 1}`, d]) : []),
  ].filter(([, d]) => d).map(([nombre, dataUrl]) => ({ nombre, dataUrl }));

  const id = crypto.randomUUID();
  guardarCierre(id, turno);
  const pendiente = { id, uid: perfil.uid, usuario: perfil.usuario, turno, fotos, urls: {}, creadoEn: cerradoEn };
  ultimo = { id, uid: perfil.uid, usuario: perfil.usuario, turno };
  localStorage.setItem(KEY_ULTIMO_TURNO, JSON.stringify(ultimo));
  pendientes = [...pendientes, pendiente];
  activo = null;
  // Una sola transacción: el turno pasa de "en curso" a "pendiente de subir" sin duplicar las fotos.
  const guardado = guardarLocal({ pendientes, [claveActivo()]: null }).catch(avisarFalloLocal);

  compartir(ultimo);                    // primero, dentro del clic
  guardado.then(sincronizarTurnos);     // luego sube fotos y registro (si hay señal)
  actualizarEstadoFin();
  ir("vista-fin");
});

$("#recompartir").addEventListener("click", () => { if (ultimo) compartir(ultimo); });
// Descartar el turno en curso: se borra del teléfono sin subir nada a la nube. Pide confirmación.
document.querySelectorAll("[data-descartar]").forEach((b) => b.addEventListener("click", async () => {
  if (!activo) return;
  if (!confirm("¿Descartar este turno?\n\nSe borran los datos y las fotos de este turno, y no se envía nada. No se puede deshacer.")) return;
  activo = null;
  fotoInicioTmp = null;
  volverACierre = false;
  recorridoConfirmado = null;
  await guardarLocal({ [claveActivo()]: null }).catch(avisarFalloLocal);
  $("#form-inicio").reset();
  $("#form-cierre").reset();
  renderInicio();
  sugerirKmInicial();
  ir("vista-inicio");
}));

$("#nuevo-turno").addEventListener("click", () => {
  $("#form-inicio").reset();
  $("#form-cierre").reset();
  renderInicio();
  sugerirKmInicial();
  ir("vista-inicio");
});

// ---------- Cuenta: entrar, crear cuenta, salir ----------
$("#form-acceso").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const msg = $("#msg-acceso");
  const crear = e.submitter?.value === "crear";
  const falta = validar(f.nombre.value, f.clave.value, crear);
  if (falta) { msg.textContent = falta; return; }
  // Los usuarios fijos (administradores y jefes) los crea un administrador: nadie puede quedarse con el nombre de otro.
  if (crear && CUENTAS_INICIALES[usuarioDe(f.nombre.value)]) { msg.textContent = "Esa cuenta la crea un administrador. Pídele que la cree y entra con «Entrar» y la clave provisoria."; return; }
  const conClaveInicial = f.clave.value === CLAVE_INICIAL;
  msg.textContent = crear ? "Creando cuenta…" : "Entrando…";
  try {
    let user;
    if (crear) {
      user = await registrar(db, f.nombre.value, f.clave.value);
    } else {
      user = await entrar(db, f.nombre.value, f.clave.value);
    }
    f.reset();
    msg.textContent = "";
    if (conClaveInicial) marcarCambioClave(user.uid);
    await arrancar(user);
  } catch (err) {
    msg.textContent = mensajeError(err);
  }
});

// Cambio de clave. Dos casos: obligatorio (entró con la clave inicial) o voluntario (botón "Cambiar mi clave").
function mostrarCambioClave(obligatorio) {
  const f = $("#form-clave");
  f.reset();
  f.dataset.obligatorio = obligatorio ? "1" : "";
  $("#clave-intro").textContent = obligatorio
    ? "Entraste con la clave inicial. Antes de seguir, crea una clave propia de 6 números que solo tú conozcas."
    : "Escribe tu clave actual y luego la nueva, de 6 números.";
  $("#clave-actual-campo").hidden = obligatorio;   // la clave inicial ya se conoce
  $("#cancelar-clave").hidden = obligatorio;
  $("#msg-clave").textContent = "";
  ir("vista-clave");
}
$("#abrir-clave").addEventListener("click", () => mostrarCambioClave(false));
$("#cancelar-clave").addEventListener("click", () => ir("vista-inicio"));

$("#form-clave").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const msg = $("#msg-clave");
  const obligatorio = f.dataset.obligatorio === "1";
  const actual = obligatorio ? CLAVE_INICIAL : f.actual.value;
  if (!actual) { msg.textContent = "Escribe tu clave actual."; return; }
  const falta = validarClaveNueva(f.nueva.value, f.repetida.value) || (f.nueva.value === actual ? "La clave nueva debe ser distinta de la actual." : "");
  if (falta) { msg.textContent = falta; return; }
  msg.textContent = "Guardando…";
  try {
    await cambiarClave(actual, f.nueva.value);
    f.reset();
    msg.textContent = "";
    if (obligatorio) { await arrancar(auth.currentUser); return; }
    $("#msg-inicio").textContent = "Clave cambiada. Úsala la próxima vez que entres.";
    ir("vista-inicio");
  } catch (err) {
    const c = err?.code ?? "";
    msg.textContent = c.includes("invalid-credential") || c.includes("wrong-password") ? "La clave actual no es correcta." : mensajeError(err);
  }
});

$("#revisar").addEventListener("click", async () => {
  $("#msg-espera").textContent = "Revisando…";
  await arrancar(auth.currentUser);
});

$("#salir").addEventListener("click", async () => {
  await salir();
  location.reload(); // vuelve a la pantalla de entrada con todo limpio
});

// ---------- Arranque ----------
async function arrancar(user) {
  $("#salir").hidden = false;
  if (debeCambiarClave(user.uid)) { mostrarCambioClave(true); return; } // la clave inicial no sirve para usar la app
  try {
    perfil = await asegurarPerfil(db, user);
    perfil.usuario ??= usuarioDeCorreo(user.email);
  } catch {
    $("#msg-acceso").textContent = "No se pudo cargar tu cuenta. Revisa la señal e intenta de nuevo.";
    ir("vista-acceso");
    return;
  }
  $("#salir").hidden = false;
  if (perfil.rol === "pendiente") {
    // Cuenta recién creada: no entra a la app hasta que un administrador la autorice.
    $("#msg-espera").textContent = `${perfil.nombre}: tu cuenta está creada, pero todavía no está autorizada.`;
    ir("vista-espera");
    return;
  }
  try {
    const guardado = await leerLocal(claveActivo());
    if (guardado !== undefined) {
      activo = guardado;
    } else {
      // Turno en curso guardado por una versión anterior (con el uid): se pasa a la clave nueva una sola vez.
      const viejo = await leerLocal(`activo:${perfil.uid}`);
      activo = viejo ?? null;
      if (viejo) await guardarLocal({ [claveActivo()]: viejo, [`activo:${perfil.uid}`]: null });
    }
    pendientes = (await leerLocal("pendientes")) ?? [];
  } catch (err) { avisarFalloLocal(err); }
  if (ultimo && (ultimo.usuario ? ultimo.usuario !== perfil.usuario : ultimo.uid !== perfil.uid)) ultimo = null; // "compartir de nuevo" es solo para quien cerró ese turno
  sesionLista();
  $("#salir").hidden = false;
  $("#link-jefes").hidden = !["jefe", "admin"].includes(perfil.rol);

  renderInicio();
  actualizarEstadoFin();
  if (activo) { renderEstado(); ir("vista-estado"); } else { ir("vista-inicio"); }

  sincronizarTurnos();
  sugerirKmInicial();
}

// El km inicial nunca se llena solo: el chofer escribe siempre lo que marca el odómetro.
// El cierre del turno anterior se muestra solo como referencia (y sirve para la alerta de km sin registrar).
async function sugerirKmInicial() {
  const km = await ultimoKmCerrado();
  $("#km-anterior").textContent = km == null
    ? "Escribe el km que marca el odómetro."
    : `Referencia: el turno anterior cerró con ${fmtKm(km)} km. Escribe el km que marca el odómetro.`;
}

const usuarioInicial = await primerEstado();
if (usuarioInicial) {
  await arrancar(usuarioInicial);
} else {
  // Siempre se pide la clave al abrir la app; el nombre queda puesto para no escribirlo cada vez.
  $("#form-acceso").nombre.value = ultimoUsuario();
  ir("vista-acceso");
  if (ultimoUsuario()) $("#form-acceso").clave.focus();
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
