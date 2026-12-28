/**
 * etiquetas.js — Motor de etiquetas SHEIN + TikTok para el Tablero eCommerce.
 *
 * Traducción 1:1 del EtiquetasMuuk.exe (Python: app.py, utils.py,
 * etiquetas_shein.py, etiquetas_tiktok.py, odoo_catalog.py) a JavaScript.
 * Corre 100% en el navegador: los archivos no salen de la computadora.
 *
 * Librerías (globales): PDFLib (pdf-lib), pdfjsLib (pdf.js 3.x), XLSX (SheetJS), JSZip.
 *
 * API pública (window.EtiquetasMotor):
 *   cargarCatalogo(skusRaw)                → recibe {sku: display_name} de catalogo.json
 *   detectarCanal(pdfBytes, filename)      → "tiktok" | "shein" | "desconocido"   (Walmart y Liverpool se reconocen por su machote)
 *   procesar({pdfBytes, filename, excelBytes, remision, onProgreso})
 *        → {pdfBytes, stats:{total, sin_sku, canal}, nombreArchivo}
 */
(function (root) {
  "use strict";

  // ── Constantes de layout (utils.py — iguales para los 2 canales) ──────────
  const OUT_W = 300.0, OUT_H = 542.0;
  const OFF_X = 28.7,  OFF_Y = 14.0;
  const TARGET_W = 242.7;
  const FONT_SIZE = 7.5;
  const FONT_SIZE_COUNTER = 11.0;

  // TikTok (etiquetas_tiktok.py)
  const TK = { clip: { x0: 11.14, y0: 2.93, x1: 287.13, y1: 416.92 }, sclH: 364.1 };
  TK.bannerY = OFF_Y + TK.sclH + 8;

  // SHEIN Tipo A (iMile)
  const CLIP_A = { x0: 9.94, y0: 4.23, x1: 272.21, y1: 426.0 };
  const CLIP_A_W = 262.27, CLIP_A_H = 421.77;
  const SCALE_A = TARGET_W / CLIP_A_W;
  const SCL_A_H = round2(CLIP_A_H * SCALE_A);
  const BANNER_A = OFF_Y + SCL_A_H + 8;

  // SHEIN Tipo B (IMI-M04) — clip dinámico short/tall
  const CLIP_B_W = 282.96;
  const SCALE_B = TARGET_W / CLIP_B_W;
  const CLIP_B_SHORT = { x0: 0, y0: 0, x1: CLIP_B_W, y1: 370.0 };
  const CLIP_B_TALL  = { x0: 0, y0: 0, x1: CLIP_B_W, y1: 418.5 };
  const SCL_B_SHORT = round2(370.0 * SCALE_B);
  const SCL_B_TALL  = round2(418.5 * SCALE_B);
  const BANNER_B_SHORT = OFF_Y + SCL_B_SHORT + 8;
  const BANNER_B_TALL  = OFF_Y + SCL_B_TALL + 8;

  function round2(n) { return Math.round(n * 100) / 100; }

  // ── Catálogo (odoo_catalog.py) ─────────────────────────────────────────────
  const STOP_WORDS = new Set(["de", "para", "el", "la", "los", "las", "un", "una"]);
  let _raw = {};      // sku → display_name crudo
  let _catalog = {};  // sku → descripción limpia

  function limpiarDesc(nombre) {
    let desc = nombre.replace(/\[.*?\]\s*/g, "").trim();
    const m = desc.match(/\(([^)]+)\)/);
    if (m) {
      const base = desc.slice(0, desc.indexOf("(")).trim();
      const dentro = m[1];
      const palabras = base.split(/\s+/).filter(p => p && !STOP_WORDS.has(p.toLowerCase()));
      return `${palabras.slice(-3).join(" ")} ${dentro}`.slice(0, 30);
    }
    const palabras = desc.split(/\s+/).filter(Boolean);
    while (palabras.length && STOP_WORDS.has(palabras[0].toLowerCase())) palabras.shift();
    return palabras.join(" ").slice(0, 25);
  }

  function cargarCatalogo(skusRaw) {
    _raw = {}; _catalog = {};
    for (const [sku, nombre] of Object.entries(skusRaw || {})) {
      const s = String(sku).trim();
      if (!s) continue;
      _raw[s] = String(nombre).trim();
      _catalog[s] = limpiarDesc(_raw[s]);
    }
    return Object.keys(_catalog).length;
  }

  // Sin fuzzy match: un SKU desconocido muestra el SKU tal cual (nunca la descripción de otra variante)
  function getDesc(sku) {
    if (!Object.keys(_catalog).length) return sku;
    return _catalog[sku] !== undefined ? _catalog[sku] : sku;
  }

  // 🆕 (22-sep) WALMART: descripción COMPLETA del catálogo (qué es + color), sin
  // el recorte agresivo de limpiarDesc. Solo le quita el prefijo "[SKU] " y deja
  // el resto tal cual (ej. "Funda para Asador Circular (Azul Marino)"). Si el SKU
  // no está en el catálogo, muestra el SKU. Se usa solo en las etiquetas Walmart.
  function descCompleta(sku) {
    const raw = _raw[sku];
    if (!raw) return sku;
    return raw.replace(/^\[.*?\]\s*/, "").trim() || sku;
  }

  function limpiarSkuShein(sku) { return sku.replace(/-ok+$/i, "").trim(); }

  // ── Helpers de texto / Excel ───────────────────────────────────────────────
  function normAcento(s) {
    return String(s).toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  }
  function findCol(cols, ...subs) {            // utils._find_col
    for (const sub of subs) for (const c of cols) if (c.trim().toLowerCase().includes(sub.toLowerCase())) return c;
    return null;
  }
  function findColAcento(cols, ...terms) {     // etiquetas_shein._find_col_acento
    for (const t of terms) for (const c of cols) if (normAcento(c.trim()).includes(normAcento(t))) return c;
    return null;
  }
  function esNan(v) {
    if (v === null || v === undefined) return true;
    const s = String(v).trim().toLowerCase();
    return s === "" || s === "nan" || s === "none";
  }
  function parseQty(v) {                        // int(row[col_qty]) si no es nan, si no 1
    if (esNan(v)) return 1;
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : 1;
  }
  // ── 🆕 (25-nov) FECHA LÍMITE DE ENVÍO ──────────────────────────────────────
  // Regla del negocio: desde la COMPRA del cliente hay 2 días HÁBILES para   (26-nov: Karla lo bajó de 3 a 2)
  // entregar el paquete a la paquetería (sábado y domingo NO cuentan; el día
  // de la compra es el día 0). Se imprime en cada etiqueta y el PDF sale
  // ordenado por esa fecha, para que el almacén separe los montones por día.
  const DIAS_HABILES_ENVIO = 2;
  const DIAS_TXT  = ["DOM", "LUN", "MAR", "MIÉ", "JUE", "VIE", "SÁB"];
  const MESES_TXT = ["ENE", "FEB", "MAR", "ABR", "MAY", "JUN", "JUL", "AGO", "SEP", "OCT", "NOV", "DIC"];
  const MESES_ES  = { ene: 0, feb: 1, mar: 2, abr: 3, may: 4, jun: 5, jul: 6, ago: 7, sep: 8, set: 8, oct: 9, nov: 10, dic: 11 };
  function fechaValida(y, m, d) {               // m = 0..11 → Date (sin hora) o null
    const dt = new Date(y, m, d);
    return (y > 2000 && dt.getFullYear() === y && dt.getMonth() === m && dt.getDate() === d) ? dt : null;
  }
  // Convierte lo que venga en la celda a una fecha (sin hora). Formatos reales:
  //   TikTok  "11/24/2026 9:16:32 PM"   → orden "mdy" (mes/día/año)
  //   SHEIN   "25 noviembre 2026 06:26" → día + nombre del mes
  //   Walmart "2026-11-24"              → año-mes-día
  // También acepta fechas de Excel (número de serie) por si el machote cambia.
  function parseFecha(v, orden) {
    if (esNan(v)) return null;
    if (v instanceof Date) return fechaValida(v.getFullYear(), v.getMonth(), v.getDate());
    if (typeof v === "number") {
      const p = XLSX.SSF.parse_date_code(v);
      return p ? fechaValida(p.y, p.m - 1, p.d) : null;
    }
    const s = normAcento(String(v).trim());
    let m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (m) return fechaValida(+m[1], +m[2] - 1, +m[3]);
    m = s.match(/^(\d{1,2})\s+(?:de\s+)?([a-z]{3})[a-z]*\.?,?\s+(?:de\s+)?(\d{4})/);
    if (m && (m[2] in MESES_ES)) return fechaValida(+m[3], MESES_ES[m[2]], +m[1]);
    m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2,4})/);
    if (m) {
      let a = +m[1], b = +m[2], y = +m[3]; if (y < 100) y += 2000;
      let dia, mes;
      if (a > 12) { dia = a; mes = b; }                    // 25/11 → solo puede ser día/mes
      else if (b > 12) { mes = a; dia = b; }               // 11/25 → solo puede ser mes/día
      else if (orden === "mdy") { mes = a; dia = b; }
      else { dia = a; mes = b; }
      return fechaValida(y, mes - 1, dia);
    }
    return null;
  }
  function sumarHabiles(fecha, n) {             // salta sábado (6) y domingo (0)
    const d = new Date(fecha.getFullYear(), fecha.getMonth(), fecha.getDate());
    while (n > 0) { d.setDate(d.getDate() + 1); const w = d.getDay(); if (w !== 0 && w !== 6) n--; }
    return d;
  }
  function fechaLimite(compra) { return compra ? sumarHabiles(compra, DIAS_HABILES_ENVIO) : null; }
  function claveFecha(d) {                      // "2026-11-27" (sirve para ordenar y agrupar); sin fecha → al final
    return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` : "9999-99-99";
  }
  function textoLimite(d) { return `${DIAS_TXT[d.getDay()]} ${d.getDate()}-${MESES_TXT[d.getMonth()]}`; }   // "VIE 27-NOV"
  // Después de ordenar: a cada etiqueta le anota "3 de 262" dentro de SU día.
  // 🆕 (30-nov-2026) Tableros del Scanner: qué remisiones trae el corte y su fecha límite más próxima.
  function resumenCorte(paginas, remision) {
    const fija = String(remision || "").trim().toUpperCase(), set = {}; let lim = "";
    paginas.forEach(function (p) {
      const rm = String(p.remision || fija || "").trim().toUpperCase(); if (rm) set[rm] = 1;
      if (p.limite) { const k = claveFecha(p.limite); if (!lim || k < lim) lim = k; }
    });
    // 🆕 (3-dic): SKUs del machote que NO existen en el catálogo (ej. el código interno de SHEIN "I1mt1y25pu4h3h" en vez de
    // nuestro SKU, remisión S13223): la etiqueta salía con un "segundo producto" sin nombre. Solo AVISA, no detiene nada.
    const fuera = [], visto = {};
    if (Object.keys(_raw).length) paginas.forEach(function (p) {
      (p.items || []).forEach(function (it) {
        const sku = String(it[0] || "");
        if (!sku || sku === "SIN-SKU" || _raw[sku]) return;
        const guia = String(p.tid || p.trk || p.clave || "");
        if (visto[sku + "|" + guia]) return; visto[sku + "|" + guia] = 1;
        fuera.push({ sku: sku, guia: guia });
      });
    });
    return { remisiones: Object.keys(set).sort(), limite: lim, fuera_catalogo: fuera };
  }
  function numerarPorDia(paginas) {
    const tot = {};
    paginas.forEach(function (p) { const k = claveFecha(p.limite); tot[k] = (tot[k] || 0) + 1; });
    const pos = {};
    paginas.forEach(function (p) {
      if (!p.limite) { p.lim = null; return; }
      const k = claveFecha(p.limite); pos[k] = (pos[k] || 0) + 1;
      p.lim = { texto: textoLimite(p.limite), pos: pos[k], total: tot[k] };
    });
    return paginas;
  }
  // Dibuja el bloque "ENVIAR A MÁS TARDAR · 3 de 262 / VIE 27-NOV" centrado.
  // yFecha = línea base de la fecha grande (coordenadas PDF, origen abajo).
  function dibujarLimite(ctx, page, ancho, yFecha, lim, sizeFecha) {
    const { font, fontBold } = ctx;
    const cap = textoSeguro(font, `ENVIAR A MÁS TARDAR  ·  ${lim.pos} de ${lim.total}`);
    const fec = textoSeguro(fontBold, lim.texto);
    const fw = fontBold.widthOfTextAtSize(fec, sizeFecha), cw = font.widthOfTextAtSize(cap, 8);
    page.drawText(fec, { x: (ancho - fw) / 2, y: yFecha, size: sizeFecha, font: fontBold, color: PDFLib.rgb(0, 0, 0) });
    page.drawText(cap, { x: (ancho - cw) / 2, y: yFecha + sizeFecha, size: 8, font, color: PDFLib.rgb(0, 0, 0) });
  }

  function normGuia(v) {                        // etiquetas_shein._norm_guia
    if (v === null || v === undefined) return "";
    if (typeof v === "number") return Number.isInteger(v) ? String(v) : String(v);
    const s = String(v).trim();
    if (s.toLowerCase() === "nan") return "";
    const f = Number(s);
    if (s !== "" && Number.isFinite(f) && Number.isInteger(f) && /^\d+(\.0+)?$/.test(s)) return String(f);
    return s;
  }

  function leerLibro(excelBytes) {
    const u8 = new Uint8Array(excelBytes);
    // 🆕 (3-dic) Liverpool manda su reporte de pedidos en CSV (no Excel). Un Excel empieza con "PK" (.xlsx) o D0 CF (.xls);
    // lo demás se lee como texto, SIN convertir números ni fechas (la guía y el pedido se quedan tal cual vienen).
    const esExcel = (u8[0] === 0x50 && u8[1] === 0x4b) || (u8[0] === 0xD0 && u8[1] === 0xCF);
    if (!esExcel) {
      let txt = new TextDecoder("utf-8").decode(u8);
      if (txt.charCodeAt(0) === 0xFEFF) txt = txt.slice(1);
      // Un ".xls" que por dentro es una página (HTML/XML) se sigue leyendo como siempre.
      if (!/^\s*</.test(txt.slice(0, 200))) return XLSX.read(txt, { type: "string", raw: true });
    }
    return XLSX.read(u8, { type: "array" });
  }
  function hojaARegistros(wb, nombreHoja) {     // equivalente a pd.read_excel(sheet) con header fila 0
    const ws = wb.Sheets[nombreHoja];
    const filas = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: true });
    if (!filas.length) return { cols: [], rows: [] };
    const cols = filas[0].map(c => (c === null ? "" : String(c).trim()));
    const rows = filas.slice(1).map(r => { const o = {}; cols.forEach((c, i) => { o[c] = r[i] === undefined ? null : r[i]; }); return o; });
    return { cols, rows };
  }

  // ── PDF: texto y dibujos con pdf.js ────────────────────────────────────────
  async function abrirPdfjs(bytes) {
    return pdfjsLib.getDocument({ data: new Uint8Array(bytes).slice(0) }).promise;
  }
  async function textoPagina(doc, i) {          // ~ page.get_text()
    const page = await doc.getPage(i + 1);
    const tc = await page.getTextContent();
    let out = "", lastX = null, lastY = null;
    for (const it of tc.items) {
      if (!("str" in it)) continue;
      const x = it.transform[4], y = it.transform[5];
      if (lastY !== null && Math.abs(y - lastY) > 2) out += "\n";
      else if (lastX !== null && x - lastX > 1 && out && !out.endsWith(" ") && !out.endsWith("\n")) out += " ";
      out += it.str;
      if (it.hasEOL) out += "\n";
      lastX = x + (it.width || 0); lastY = y;
    }
    return out;
  }
  // ~ max(p["rect"][3] for p in page.get_drawings()) — en coordenadas fitz (origen arriba)
  async function maxDibujoY(doc, i) {
    const page = await doc.getPage(i + 1);
    const H = page.view[3] - page.view[1];
    const ops = await page.getOperatorList();
    const O = pdfjsLib.OPS;
    let ctm = [1, 0, 0, 1, 0, 0]; const stack = []; let maxY = 0;
    const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    const mul = (a, b) => [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
    const punto = (x, y) => { const [, py] = apply(ctm, x, y); const yf = H - py; if (yf > maxY) maxY = yf; };
    for (let k = 0; k < ops.fnArray.length; k++) {
      const fn = ops.fnArray[k], a = ops.argsArray[k];
      if (fn === O.save) stack.push(ctm);
      else if (fn === O.restore) ctm = stack.pop() || ctm;
      else if (fn === O.transform) ctm = mul(ctm, a);
      else if (fn === O.constructPath) {
        const [pops, pargs] = a; let j = 0;
        for (const p of pops) {
          if (p === O.moveTo || p === O.lineTo) { punto(pargs[j], pargs[j + 1]); j += 2; }
          else if (p === O.curveTo) { punto(pargs[j], pargs[j + 1]); punto(pargs[j + 2], pargs[j + 3]); punto(pargs[j + 4], pargs[j + 5]); j += 6; }
          else if (p === O.curveTo2 || p === O.curveTo3) { punto(pargs[j], pargs[j + 1]); punto(pargs[j + 2], pargs[j + 3]); j += 4; }
          else if (p === O.rectangle) { punto(pargs[j], pargs[j + 1]); punto(pargs[j] + pargs[j + 2], pargs[j + 1] + pargs[j + 3]); j += 4; }
        }
      }
    }
    return maxY;
  }

  // ── Render de una página (utils._render_page) ──────────────────────────────
  function textoSeguro(font, s) {
    try { font.encodeText(s); return s; }
    catch (e) {
      let out = "";
      for (const ch of s) { try { font.encodeText(ch); out += ch; } catch (e2) { out += "?"; } }
      return out;
    }
  }
  async function renderPagina(ctx, srcIdx, clip, sclH, items, counter, bannerY, remision, lim) {
    const { outDoc, srcDoc, font } = ctx;
    const page = outDoc.addPage([OUT_W, OUT_H]);
    const srcPage = srcDoc.getPage(srcIdx);
    const H = srcPage.getHeight();
    // Rect fitz (origen arriba) → bounding box PDF (origen abajo)
    const emb = await outDoc.embedPage(srcPage, { left: clip.x0, bottom: H - clip.y1, right: clip.x1, top: H - clip.y0 });
    page.drawPage(emb, { x: OFF_X, y: OUT_H - (OFF_Y + sclH), width: TARGET_W, height: sclH });

    // Banners de SKU
    items.forEach(([sku, qty], li) => {
      const desc = sku !== "SIN-SKU" ? getDesc(sku) : "Sin descripción";
      const banner = textoSeguro(font, `${sku}  //  ${desc}  //  ${qty} pz`);
      const bw = font.widthOfTextAtSize(banner, FONT_SIZE);
      const yPos = bannerY + FONT_SIZE + li * (FONT_SIZE + 3);
      page.drawText(banner, { x: (OUT_W - bw) / 2, y: OUT_H - yPos, size: FONT_SIZE, font, color: PDFLib.rgb(0, 0, 0) });
    });

    // Contador + remisión centrados en el espacio blanco inferior
    const counterFull = textoSeguro(font, remision ? `${counter}  ·  ${remision}` : counter);
    const lastBannerY = bannerY + FONT_SIZE + (items.length - 1) * (FONT_SIZE + 3);
    // 🆕 (25-nov) Con fecha límite, el pie se reparte: contador arriba y la fecha
    // hasta abajo (franja 492–542). Sin fecha, queda exactamente como antes.
    const yCounter = lim ? Math.max(lastBannerY + 16, (lastBannerY + 492) / 2) : (lastBannerY + OUT_H) / 2;
    const cw = font.widthOfTextAtSize(counterFull, FONT_SIZE_COUNTER);
    page.drawText(counterFull, { x: (OUT_W - cw) / 2, y: OUT_H - yCounter, size: FONT_SIZE_COUNTER, font, color: PDFLib.rgb(0, 0, 0) });
    if (lim) dibujarLimite(ctx, page, OUT_W, 16, lim, 24);
  }

  // ── TikTok (etiquetas_tiktok.py) ───────────────────────────────────────────
  function leerMachoteTiktok(excelBytes) {
    const wb = leerLibro(excelBytes);
    let hojas = wb.SheetNames.filter(s => s.toLowerCase().replace(/[ ()]/g, "").includes("orderskulist"));
    if (!hojas.length) hojas = [wb.SheetNames[0]];
    let cols = [], rows = [];
    for (const h of hojas) {
      try { const r = hojaARegistros(wb, h); if (!cols.length) cols = r.cols; rows = rows.concat(r.rows); } catch (e) { /* igual que Python: se ignora la hoja */ }
    }
    const colTracking = findCol(cols, "tracking");
    const colSku = findCol(cols, "seller sku", "seller_sku") || findCol(cols, "sku");
    const colQty = findCol(cols, "quantity", "cantidad", "qty");
    const colRem = findCol(cols, "remisi", "remission");
    const colPaid = findCol(cols, "paid time", "paid");          // 🆕 (25-nov) fecha de compra
    if (!colTracking || !colSku || !colQty) throw new Error(`Columnas no encontradas. Disponibles: ${JSON.stringify(cols)}`);

    const lookup = {}, remisiones = {}, limites = {};
    for (const row of rows) {
      const tid = esNan(row[colTracking]) ? "" : String(row[colTracking]).trim();
      const sku = esNan(row[colSku]) ? "nan" : String(row[colSku]).trim();
      const qty = parseQty(row[colQty]);
      if (!tid) continue;
      if (colPaid && !(tid in limites)) { const lf = fechaLimite(parseFecha(row[colPaid], "mdy")); if (lf) limites[tid] = lf; }
      if (colRem && !(tid in remisiones)) {
        const rv = esNan(row[colRem]) ? "" : String(row[colRem]).trim();
        if (rv) remisiones[tid] = rv.toUpperCase();
      }
      if (!lookup[tid]) lookup[tid] = [];
      const ex = lookup[tid].find(e => e[0] === sku);
      if (ex) ex[1] += qty; else lookup[tid].push([sku, qty]);
    }
    return { lookup, remisiones, limites };
  }

  async function procesarTiktok(ctx, excelBytes, remision) {
    const { lookup, remisiones, limites } = leerMachoteTiktok(excelBytes);
    const n = ctx.pdfjs.numPages, paginas = [];
    for (let i = 0; i < n; i++) {
      ctx.progreso(`Leyendo etiqueta ${i + 1}/${n}…`);
      const txt = await textoPagina(ctx.pdfjs, i);
      const m = txt.match(/(IM\d{14})/);
      const tid = m ? m[1] : "";
      const items = lookup[tid] || [["SIN-SKU", 1]];
      const rem = remisiones[tid] || remision.trim().toUpperCase();
      paginas.push({ idx: i, items, skuSort: items[0][0], tid, remision: rem, limite: limites[tid] || null });
    }
    ordenarPaginas(paginas);   // individuales por SKU · múltiples al final (19-oct)
    const total = paginas.length;
    const sinSku = paginas.filter(p => p.items[0][0] === "SIN-SKU").map(p => p.tid);
    for (let o = 0; o < total; o++) {
      ctx.progreso(`Generando ${o + 1}/${total}…`);
      const p = paginas[o];
      await renderPagina(ctx, p.idx, TK.clip, TK.sclH, p.items, `${o + 1}/${total}`, TK.bannerY, p.remision || null, p.lim);
    }
    return Object.assign({ total, sin_sku: sinSku, canal: "TIKTOK" }, resumenCorte(paginas, remision));
  }

  // ── SHEIN (etiquetas_shein.py) ─────────────────────────────────────────────
  function buscarSkuCatalogo(skuBase, color) {
    const colorLower = color.toLowerCase();
    const candidates = Object.entries(_raw).filter(([k]) => k.startsWith(skuBase));
    if (!candidates.length) return skuBase;
    if (candidates.length === 1) return candidates[0][0];
    const colorWords = colorLower.split(/\s+/).filter(w => w.length > 1);
    let best = candidates[0][0], bestScore = 0;
    for (const [sku, desc] of candidates) {
      const dl = desc.toLowerCase();
      let score = colorWords.filter(w => new RegExp(`\\b${escapeRe(w)}\\b`).test(dl)).length;
      if (sku.toLowerCase().includes("-1pz") && !skuBase.toLowerCase().includes("-1pz")) score -= 0.5;
      if (score > bestScore) { bestScore = score; best = sku; }
    }
    return best;
  }
  function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

  function extraerSkusDesdeDeclaracion(declTxt) {
    let text = declTxt.replace(/\n/g, " ").split(/\s+/).join(" ");
    const idx = text.toUpperCase().indexOf("IDENTIFICACI");
    if (idx === -1) return [];
    text = text.slice(idx);
    const re = /\/((?:MUK|VIN|CER|IPE)-[^\s/]+)\/([^(]+)\([^)]+\)[^0-9]*(\d+)/g;
    const out = []; let m;
    while ((m = re.exec(text)) !== null) {
      const skuBase = limpiarSkuShein(m[1].trim());
      out.push([buscarSkuCatalogo(skuBase, m[2].trim()), parseInt(m[3], 10)]);
    }
    return out;
  }

  function leerMachoteShein(excelBytes) {
    const wb = leerLibro(excelBytes);
    const { cols, rows } = hojaARegistros(wb, wb.SheetNames[0]);
    const colGuia = findColAcento(cols, "numero de guia", "guia", "tracking");
    const colPed  = findColAcento(cols, "numero de pedido", "pedido");
    const colSku  = findColAcento(cols, "sku del vendedor", "sku vendedor", "sku");
    const colQty  = findColAcento(cols, "cantidad", "canntidad", "catidad", "qty", "tidad");
    if (!colSku)  throw new Error(`No se encontro columna SKU. Disponibles: ${JSON.stringify(cols)}`);
    if (!colGuia) throw new Error(`No se encontro columna de guia. Disponibles: ${JSON.stringify(cols)}`);

    const lookup = {};
    const add = (key, sku, qty) => {
      if (!key || key.toLowerCase() === "nan") return;
      if (!lookup[key]) lookup[key] = [];
      const ex = lookup[key].find(e => e[0] === sku);
      if (ex) ex[1] += qty; else lookup[key].push([sku, qty]);
    };
    for (const row of rows) {
      let guia = normGuia(row[colGuia]);
      if (!guia && colPed) {
        const ped = esNan(row[colPed]) ? "nan" : String(row[colPed]).trim();
        if (/^GSH\w+$/.test(ped) || /^\d{14}$/.test(ped)) guia = ped;
      }
      if (!guia) continue;
      const sku = limpiarSkuShein(esNan(row[colSku]) ? "nan" : String(row[colSku]).trim());
      const qty = colQty ? parseQty(row[colQty]) : 1;
      add(guia, sku, qty);
      if (colPed) {
        const ped = esNan(row[colPed]) ? "nan" : String(row[colPed]).trim();
        if (ped.startsWith("GSH") && ped.toLowerCase() !== "nan" && ped !== guia) add(ped, sku, qty);
      }
    }
    return lookup;
  }

  // 🆕 (25-nov) Fecha límite por guía/pedido, leída de "FECHA DE VENTA" del machote.
  function leerLimitesShein(excelBytes) {
    const wb = leerLibro(excelBytes);
    const { cols, rows } = hojaARegistros(wb, wb.SheetNames[0]);
    const colGuia  = findColAcento(cols, "numero de guia", "guia", "tracking");
    const colPed   = findColAcento(cols, "numero de pedido", "pedido");
    const colFecha = findColAcento(cols, "fecha de venta", "fecha de compra", "fecha de pedido", "fecha");
    const limites = {};
    if (!colFecha) return limites;
    for (const row of rows) {
      const lf = fechaLimite(parseFecha(row[colFecha], "dmy"));
      if (!lf) continue;
      const guia = colGuia ? normGuia(row[colGuia]) : "";
      const ped  = (colPed && !esNan(row[colPed])) ? String(row[colPed]).trim() : "";
      if (guia && !(guia in limites)) limites[guia] = lf;
      if (ped  && !(ped  in limites)) limites[ped]  = lf;
    }
    return limites;
  }

  function esPaginaFrontal(txt) {
    if (!txt.trim()) return false;
    const t = txt.toUpperCase();
    if ((t.includes("DECLARACI") && t.includes("CONTENIDO")) || t.includes("SEGUIMIENTO")) return false;
    return true;
  }

  async function procesarShein(ctx, excelBytes, remision) {
    const lookup = leerMachoteShein(excelBytes);
    const limites = leerLimitesShein(excelBytes);
    const n = ctx.pdfjs.numPages;
    const textos = [];
    for (let i = 0; i < n; i++) { ctx.progreso(`Leyendo página ${i + 1}/${n}…`); textos.push(await textoPagina(ctx.pdfjs, i)); }

    const paginas = [];
    let i = 0;
    while (i < n) {
      const txt = textos[i];
      if (!esPaginaFrontal(txt)) { i += 1; continue; }
      const tu = txt.toUpperCase();
      // Familia M04: IMI-M04 cl\u00e1sico + variante J&T ("PUDO-IMI" / "SHEIN M04 FF" /
      // gu\u00eda tipo JMX\u2026). La J&T NO dice "IMI-M04", por eso antes ca\u00eda a la rama iMile
      // (que solo acepta 14 d\u00edgitos) y como su gu\u00eda es JMX+12d\u00edg se saltaba en silencio.
      const esJT = tu.includes("PUDO-IMI") || tu.includes("SHEIN M04") || /\bJMX\d{10,}\b/.test(tu);
      const tipoB = tu.includes("IMI-M04") || esJT;
      let clave = "";
      if (tipoB) {
        let m = txt.match(/(GSH\w+)/); clave = m ? m[1] : "";
        if (!clave) { m = txt.match(/\b(\d{14})\b/); if (m) clave = m[1]; }
        if (!clave) { m = txt.match(/\b([A-Z]{2,4}\d{10,})\b/); if (m) clave = m[1]; }
        if (!clave && i + 1 < n) { m = textos[i + 1].match(/SEGUIMIENTO[\uff1a:\s]+(\S+)/); if (m) clave = m[1]; }
      } else {
        let m = txt.match(/\b(\d{14})\b/); clave = m ? m[1] : "";
        // Defensivo: si un formato nuevo cae aqu\u00ed, intentar la orden GSH o una gu\u00eda
        // tipo JMX en vez de saltar la p\u00e1gina en silencio (como pasaba con J&T).
        if (!clave) { m = txt.match(/(GSH\w+)/); if (m) clave = m[1]; }
        if (!clave) { m = txt.match(/\b([A-Z]{2,4}\d{10,})\b/); if (m) clave = m[1]; }
      }
      if (!clave) { i += 1; continue; }
      let items = lookup[clave] || [["SIN-SKU", 1]];
      if (items.length && items[0][0].toUpperCase() === "MULTIPLE" && i + 1 < n) {
        const ex = extraerSkusDesdeDeclaracion(textos[i + 1]);
        if (ex.length) items = ex;
      }
      let clipB = null, sclB = null, bannerB = null;
      if (tipoB) {
        // J&T: su código de barras es una IMAGEN y maxDibujoY solo mide vectores →
        // mediría de menos y cortaría la etiqueta. Por eso la J&T va SIEMPRE en TALL.
        const tall = esJT ? true : (await maxDibujoY(ctx.pdfjs, i)) > 380;
        if (tall) { clipB = CLIP_B_TALL; sclB = SCL_B_TALL; bannerB = BANNER_B_TALL; }
        else { clipB = CLIP_B_SHORT; sclB = SCL_B_SHORT; bannerB = BANNER_B_SHORT; }
      }
      paginas.push({ idx: i, tipoB, clave, items, skuSort: items[0][0], clipB, sclB, bannerB, limite: limites[clave] || null });
      // Saltar 2 solo si la siguiente página es declaración; si no, saltar 1
      if (i + 1 < n && !esPaginaFrontal(textos[i + 1])) i += 2; else i += 1;
    }
    ordenarPaginas(paginas);   // individuales por SKU · múltiples al final (19-oct)
    const total = paginas.length;
    const sinSku = paginas.filter(p => p.items[0][0] === "SIN-SKU").map(p => p.clave);
    const rem = remision.trim().toUpperCase() || null;
    for (let o = 0; o < total; o++) {
      ctx.progreso(`Generando ${o + 1}/${total}…`);
      const p = paginas[o];
      if (p.tipoB) await renderPagina(ctx, p.idx, p.clipB, p.sclB, p.items, `${o + 1}/${total}`, p.bannerB, rem, p.lim);
      else         await renderPagina(ctx, p.idx, CLIP_A, SCL_A_H, p.items, `${o + 1}/${total}`, BANNER_A, rem, p.lim);
    }
    return Object.assign({ total, sin_sku: sinSku, canal: "SHEIN" }, resumenCorte(paginas, remision));
  }

  // Orden "alfabético" igual que Python (comparación de strings por código de carácter)
  function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

  // 🆕 (19-oct) Pedido por dirección en la reunión mensual de octubre:
  //  · Las etiquetas de pedidos INDIVIDUALES (1 pieza) se siguen ordenando por
  //    SKU — y como el color va dentro del SKU (…-NEG, …-MOR), quedan agrupadas
  //    por color solas.
  //  · Las etiquetas de pedidos MÚLTIPLES (más de un SKU, o más de 1 pieza del
  //    mismo SKU) se separan y van TODAS AL FINAL del listado, también por SKU.
  //  Se usa en los 3 canales (TikTok, SHEIN, Walmart).
  function esMultiple(items) {
    // Múltiple = el pedido trae 2 o más SKUs DISTINTOS (regla del almacén, 19-oct).
    // Un solo SKU con varias piezas cuenta como individual.
    if (!items || !items.length) return false;
    const skus = {};
    items.forEach(function (it) { skus[String(it[0] || '').trim().toUpperCase()] = 1; });
    return Object.keys(skus).length > 1;
  }
  function ordenarPaginas(paginas) {
    paginas.sort(function (a, b) {
      // 🆕 (25-nov) PRIMERO el día límite de envío (lo más urgente arriba; sin fecha al final).
      const la = claveFecha(a.limite), lb = claveFecha(b.limite);
      if (la !== lb) return cmp(la, lb);
      const ma = esMultiple(a.items) ? 1 : 0, mb = esMultiple(b.items) ? 1 : 0;
      if (ma !== mb) return ma - mb;                         // individuales primero, múltiples al final
      return cmp(a.skuSort, b.skuSort);                      // dentro de cada grupo: por SKU
    });
    numerarPorDia(paginas);
    return paginas;
  }

  // ════════════════════════════════════════════════════════════════════════════
  // 🆕 (22-sep) WALMART — etiquetas FedEx.
  // A diferencia de SHEIN/TikTok, la etiqueta de Walmart es una IMAGEN (sin
  // texto): no se puede leer el tracking del texto. Por eso se renderiza cada
  // página a un <canvas> y se LEE su código de barras (Code128/PDF417) con ZXing;
  // los últimos 12 dígitos son el "Número De Rastreo" del machote. NO se recorta
  // la etiqueta: se deja completa y se le agrega abajo una franja con
  // SKU + descripción (catálogo) + cantidad + conteo + remisión, ordenado por SKU.
  // ════════════════════════════════════════════════════════════════════════════
  function ultimos12(v) { const d = String(v == null ? "" : v).replace(/\D/g, ""); return d.length >= 12 ? d.slice(-12) : d; }

  // ¿El Excel es un machote de Walmart? (tiene columna "...rastreo..." + "sku").
  // A propósito pide "rastreo" (no "tracking") para no confundirlo con TikTok.
  function esMachoteWalmart(excelBytes) {
    try {
      const wb = leerLibro(excelBytes);
      for (const name of wb.SheetNames) {
        const { cols } = hojaARegistros(wb, name);
        if (findCol(cols, "rastreo") && findCol(cols, "sku")) return true;
      }
    } catch (e) { /* no es Walmart */ }
    return false;
  }

  function hojaMachoteWalmart_(wb) {
    for (const name of wb.SheetNames) {
      const { cols } = hojaARegistros(wb, name);
      if (findCol(cols, "rastreo", "tracking", "guia") && findCol(cols, "sku")) return name;
    }
    return wb.SheetNames[0];
  }

  // lookup: tracking(12) → [[sku, qty], …] · remisiones: tracking(12) → remisión
  function leerMachoteWalmart(excelBytes) {
    const wb = leerLibro(excelBytes);
    const { cols, rows } = hojaARegistros(wb, hojaMachoteWalmart_(wb));
    const colTrk = findCol(cols, "numero de rastreo", "rastreo", "tracking", "guia");
    const colSku = findCol(cols, "sku");
    const colQty = findCol(cols, "cantidad", "quantity", "qty");
    const colRem = findCol(cols, "remisi", "remission");
    // 🆕 (25-nov) Walmart YA trae su fecha límite ("Fecha de envío"): se usa tal cual.
    // Si viniera vacía, se calcula con "Fecha de orden" + 3 días hábiles.
    const colEnvio = findColAcento(cols, "fecha de envio");
    const colOrden = findColAcento(cols, "fecha de orden");
    if (!colTrk || !colSku) throw new Error(`Machote de Walmart: no encontré columnas de rastreo/SKU. Disponibles: ${JSON.stringify(cols)}`);
    const lookup = {}, remisiones = {}, limites = {};
    for (const row of rows) {
      const trk = ultimos12(row[colTrk]);
      if (trk.length < 12) continue;
      if (!(trk in limites)) {
        const lf = (colEnvio ? parseFecha(row[colEnvio], "dmy") : null) || (colOrden ? fechaLimite(parseFecha(row[colOrden], "dmy")) : null);
        if (lf) limites[trk] = lf;
      }
      const sku = esNan(row[colSku]) ? "nan" : String(row[colSku]).trim();
      const qty = colQty ? parseQty(row[colQty]) : 1;
      if (colRem && !(trk in remisiones)) { const rv = esNan(row[colRem]) ? "" : String(row[colRem]).trim(); if (rv) remisiones[trk] = rv.toUpperCase(); }
      if (!lookup[trk]) lookup[trk] = [];
      const ex = lookup[trk].find(e => e[0] === sku);
      if (ex) ex[1] += qty; else lookup[trk].push([sku, qty]);
    }
    return { lookup, remisiones, limites, validos: new Set(Object.keys(lookup)) };
  }

  // Render de una página del PDF a un <canvas> (para leer el código de barras).
  async function paginaACanvas(doc, i, scale) {
    const page = await doc.getPage(i + 1);
    const vp = page.getViewport({ scale: scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    const c2d = canvas.getContext("2d", { willReadFrequently: true });
    await page.render({ canvasContext: c2d, viewport: vp }).promise;
    return canvas;
  }

  // Lee los códigos de barras del canvas y devuelve el tracking (12 díg) que EXISTA
  // en el machote. Si ninguno casa, devuelve el primer 12-díg encontrado (para
  // reportar) o "".
  // Decodifica UN código de barras de un canvas (o null si no hay). Usa
  // MultiFormatReader (Code128 + PDF417). No depende de clases de "multi".
  function _decodeUno(canvas, hints, reader) {
    let src;
    if (ZXing.HTMLCanvasElementLuminanceSource) {
      src = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
    } else {
      const img = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      const lum = new Uint8ClampedArray(canvas.width * canvas.height);
      for (let i = 0, j = 0; i < img.data.length; i += 4, j++) lum[j] = (img.data[i] * 0.299 + img.data[i + 1] * 0.587 + img.data[i + 2] * 0.114) | 0;
      src = new ZXing.RGBLuminanceSource(lum, canvas.width, canvas.height);
    }
    const bitmap = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(src));
    try { const r = reader.decode(bitmap, hints); return r ? String(r.getText()) : ""; }
    catch (e) { return ""; }
    finally { try { reader.reset(); } catch (e) {} }
  }

  // Devuelve el tracking (12 díg del machote) leído de la etiqueta. La etiqueta
  // trae VARIOS códigos; como ZXing.decode lee solo uno, se decodifica la imagen
  // completa Y en bandas horizontales, y se busca el tracking como SUBCADENA de
  // los dígitos leídos (funciona con el Code128 de 34 díg y con el PDF417, que
  // llevan el tracking adentro). Si nada casa, devuelve "" (→ SIN-SKU).
  function leerTrackingBarcode(canvas, validos) {
    if (typeof ZXing === "undefined" || !ZXing.MultiFormatReader) {
      throw new Error("No cargó el lector de código de barras. Recarga la página e intenta de nuevo.");
    }
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.CODE_128, ZXing.BarcodeFormat.PDF_417]);
    const reader = new ZXing.MultiFormatReader();
    reader.setHints(hints);
    const trks = Array.from(validos);
    const casa = (txt) => { const d = String(txt).replace(/\D/g, ""); for (const trk of trks) if (d.indexOf(trk) !== -1) return trk; return ""; };

    // 1) imagen completa
    let m = casa(_decodeUno(canvas, hints, reader));
    if (m) return m;

    // 2) bandas horizontales solapadas (cada Code128 por separado)
    const W = canvas.width, H = canvas.height, N = 10;
    const step = Math.max(1, Math.floor(H / N)), bandH = Math.min(H, step * 2);
    let fallback = "";
    for (let b = 0; b < N; b++) {
      const y = Math.min(b * step, H - 1), hh = Math.min(bandH, H - y);
      if (hh < 24) continue;
      const c = document.createElement("canvas"); c.width = W; c.height = hh;
      c.getContext("2d", { willReadFrequently: true }).drawImage(canvas, 0, y, W, hh, 0, 0, W, hh);
      const txt = _decodeUno(c, hints, reader);
      if (!txt) continue;
      m = casa(txt); if (m) return m;
      const d = txt.replace(/\D/g, ""); if (!fallback && d.length >= 12) fallback = d.slice(-12);
    }
    return fallback && validos.has(fallback) ? fallback : "";
  }

  // Render de una etiqueta Walmart: NO se recorta. Etiqueta completa arriba +
  // franja blanca abajo con el banner (una línea por SKU) + contador y remisión.
  // La letra se ajusta sola para que quepa.
  async function renderPaginaWalmart(ctx, srcIdx, items, counter, remision, lim) {
    const { outDoc, srcDoc, font } = ctx;
    const srcPage = srcDoc.getPage(srcIdx);
    const w = srcPage.getWidth(), h = srcPage.getHeight();
    const lineas = items.map(function (it) {
      const sku = it[0];
      const desc = sku === "SIN-SKU" ? "Sin descripción" : descCompleta(sku);
      return `${sku}  //  ${desc}  //  ${it[1]} pz`;
    });
    const contLinea = remision ? `${counter}   ·   ${remision}` : counter;
    const todas = lineas.concat([contLinea]);
    const usable = w - 16;
    let size = 9;
    while (size > 6 && todas.some(function (t) { return font.widthOfTextAtSize(textoSeguro(font, t), size) > usable; })) size -= 0.5;
    const gap = 4;
    const EXTRA = lim ? 40 : 0;                 // 🆕 (25-nov) espacio para la fecha límite
    const STRIP = 12 + todas.length * (size + gap) + EXTRA;
    const page = outDoc.addPage([w, h + STRIP]);
    const emb = await outDoc.embedPage(srcPage);
    page.drawPage(emb, { x: 0, y: STRIP, width: w, height: h });
    page.drawLine({ start: { x: 0, y: STRIP }, end: { x: w, y: STRIP }, thickness: 1, color: PDFLib.rgb(0, 0, 0) });
    let y = STRIP - 6 - size;
    for (const t of todas) {
      const s = textoSeguro(font, t);
      const tw = font.widthOfTextAtSize(s, size);
      page.drawText(s, { x: (w - tw) / 2, y: y, size: size, font: font, color: PDFLib.rgb(0, 0, 0) });
      y -= (size + gap);
    }
    if (lim) dibujarLimite(ctx, page, w, 10, lim, 20);
  }

  async function procesarWalmart(ctx, excelBytes, remision) {
    const { lookup, remisiones, limites, validos } = leerMachoteWalmart(excelBytes);
    const n = ctx.pdfjs.numPages, paginas = [];
    for (let i = 0; i < n; i++) {
      ctx.progreso(`Leyendo etiqueta ${i + 1}/${n}…`);
      const canvas = await paginaACanvas(ctx.pdfjs, i, 4);
      const trk = leerTrackingBarcode(canvas, validos);
      const items = (trk && lookup[trk]) ? lookup[trk] : [["SIN-SKU", 1]];
      const rem = (trk && remisiones[trk]) || (remision || "").trim().toUpperCase();
      paginas.push({ idx: i, items: items, skuSort: items[0][0], trk: trk, remision: rem, limite: (trk && limites[trk]) || null });
    }
    ordenarPaginas(paginas);   // individuales por SKU · múltiples al final (19-oct)
    const total = paginas.length;
    const sinSku = paginas.filter(function (p) { return p.items[0][0] === "SIN-SKU"; }).map(function (p) { return p.trk || ("pág " + (p.idx + 1)); });
    for (let o = 0; o < total; o++) {
      ctx.progreso(`Generando ${o + 1}/${total}…`);
      const p = paginas[o];
      await renderPaginaWalmart(ctx, p.idx, p.items, `${o + 1}/${total}`, p.remision || null, p.lim);
    }
    return Object.assign({ total: total, sin_sku: sinSku, canal: "WALMART" }, resumenCorte(paginas, remision));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // 🆕 (3-dic-2026) LIVERPOOL — canal nuevo (primera venta 2-dic; pedido de Karla).
  //  · Liverpool entrega un ZIP con una carpeta por pedido y DOS PDF adentro: la guía de Estafeta
  //    (10×15 cm, con texto) y "Delivery-<pedido>.pdf" (hoja carta con el detalle del pedido).
  //    Aquí solo se etiquetan las GUÍAS; las hojas "Delivery" se saltan (no son etiqueta).
  //  · El machote es su "reporte de pedidos" en CSV: "No de guía de entrega", "Id del pedido",
  //    "SKU de la oferta" (nuestro SKU), "Cantidad", "Fecha de creación", "Fecha límite de envío".
  //  · Cada guía se casa con su pedido por el número de guía que viene escrito en la etiqueta
  //    ("CONFIRMACION 1058717979-90E70I01ZH4I"); si no, por el número de pedido.
  //  · Igual que Walmart: la etiqueta NO se recorta; se agrega la franja de abajo.
  //  · Fecha límite: la regla de la casa (2 días hábiles desde la compra), sin pasarse de la de Liverpool.
  function normAlnum(v) { return String(v == null ? "" : v).toUpperCase().replace(/[^A-Z0-9]/g, ""); }
  function esMachoteLiverpool(excelBytes) {
    try {
      const wb = leerLibro(excelBytes);
      for (const name of wb.SheetNames) {
        const { cols } = hojaARegistros(wb, name);
        if (findColAcento(cols, "no de guia de entrega") && findColAcento(cols, "sku de la oferta")) return true;
      }
    } catch (e) { /* no es Liverpool */ }
    return false;
  }
  // lookup: clave → [[sku, qty], …]. La clave es la guía (solo letras y números); si el pedido aún no tiene guía, el pedido.
  function leerMachoteLiverpool(excelBytes) {
    const wb = leerLibro(excelBytes);
    let hoja = wb.SheetNames[0];
    for (const name of wb.SheetNames) { const c = hojaARegistros(wb, name).cols; if (findColAcento(c, "no de guia de entrega")) { hoja = name; break; } }
    const { cols, rows } = hojaARegistros(wb, hoja);
    const colGuia = findColAcento(cols, "no de guia de entrega");
    const colPed  = findColAcento(cols, "id del pedido");
    const colSku  = findColAcento(cols, "sku de la oferta");
    const colQty  = cols.find(c => normAcento(c.trim()) === "cantidad") || findColAcento(cols, "cantidad");
    const colCrea = findColAcento(cols, "fecha de creacion");
    const colLim  = findColAcento(cols, "fecha limite de envio");
    const colRem  = cols.find(c => normAcento(c.trim()) === "remision");   // solo si alguien agrega la columna; "Remision Dummy/Original" son de Liverpool
    if (!colSku || (!colGuia && !colPed)) throw new Error(`Reporte de Liverpool: no encontré las columnas de guía/pedido y SKU. Disponibles: ${JSON.stringify(cols)}`);
    const lookup = {}, remisiones = {}, limites = {}, pedidoDe = {}, guias = [], pedidos = {};
    for (const row of rows) {
      const guia = colGuia ? normAlnum(esNan(row[colGuia]) ? "" : row[colGuia]) : "";
      const ped  = colPed ? normAlnum(esNan(row[colPed]) ? "" : row[colPed]) : "";
      const clave = guia || ped;
      if (!clave) continue;
      if (guia && guias.indexOf(guia) < 0) guias.push(guia);
      if (ped) { pedidoDe[clave] = ped; if (!pedidos[ped]) pedidos[ped] = clave; }
      if (!(clave in limites)) {
        const casa = colCrea ? fechaLimite(parseFecha(row[colCrea], "dmy")) : null;
        const liv  = colLim ? parseFecha(row[colLim], "dmy") : null;
        const lf = (casa && liv) ? (casa <= liv ? casa : liv) : (casa || liv);
        if (lf) limites[clave] = lf;
      }
      if (colRem && !(clave in remisiones)) { const rv = esNan(row[colRem]) ? "" : String(row[colRem]).trim(); if (rv) remisiones[clave] = rv.toUpperCase(); }
      const sku = esNan(row[colSku]) ? "SIN-SKU" : String(row[colSku]).trim();
      const qty = colQty ? parseQty(row[colQty]) : 1;
      if (!lookup[clave]) lookup[clave] = [];
      const ex = lookup[clave].find(e => e[0] === sku);
      if (ex) ex[1] += qty; else lookup[clave].push([sku, qty]);
    }
    guias.sort((a, b) => b.length - a.length);   // la guía más larga primero (por si una es parte de otra)
    return { lookup, remisiones, limites, guias, pedidos, pedidoDe };
  }
  function esHojaDeliveryLiverpool(T) {         // T = texto de la página, solo letras y números, en mayúsculas
    return T.includes("NUMERODEPEDIDOLOGISTICO") || T.includes("ESTEDOCUMENTONOESUNCOMPROBANTEDECOMPRA") || T.includes("REFERENCIADELATIENDA");
  }
  // La guía de Estafeta que entrega Liverpool viene PROTEGIDA (cifrada): pdf-lib no la puede copiar ni incrustar
  // (sale basura), y por lo mismo tampoco sirve combinar el ZIP en un solo PDF. Por eso Liverpool va por su propio
  // camino: cada PDF del ZIP se abre con pdf.js (que sí la lee), se saca el texto para casarla con su pedido y la
  // guía se convierte a IMAGEN (4x, nítida para el código de barras), igual que las de Walmart, que ya son imagen.
  // 🆕 (28-dic-2026) Pedidos «Click & Collect»: la guía (UPS) llega como IMAGEN (.gif) y no como PDF, y además viene una
  // tarjeta "Click and Collect - <pedido>.pdf". Antes la imagen se ignoraba (solo se abrían los PDF) y la tarjeta salía
  // como si fuera la guía. Ahora la imagen se toma como guía y la tarjeta se imprime pegada a ella, sin contarla como guía.
  function tipoImagen(u8) {
    if (u8 && u8.length > 3) {
      if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46) return "image/gif";
      if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) return "image/png";
      if (u8[0] === 0xFF && u8[1] === 0xD8) return "image/jpeg";
    }
    return "";
  }
  async function pdfsDeEntradaLiverpool(pdfBytes, esZip, filename) {
    if (!esZip) { const u8 = new Uint8Array(pdfBytes); return [{ nombre: filename || "guia.pdf", bytes: u8, mime: tipoImagen(u8) }]; }
    const zip = await JSZip.loadAsync(pdfBytes);
    const nombres = Object.keys(zip.files).filter(function (n) {
      if (zip.files[n].dir || /(^|\/)__MACOSX\//.test(n) || /(^|\/)\._/.test(n)) return false;   // basura que agrega la Mac al comprimir
      return /\.(pdf|gif|png|jpe?g)$/i.test(n);
    }).sort();
    if (!nombres.length) throw new Error("El ZIP no contiene ningún PDF ni imagen de guía.");
    const out = [];
    for (const nm of nombres) { const b = await zip.files[nm].async("uint8array"); out.push({ nombre: nm, bytes: b, mime: tipoImagen(b) }); }
    return out;
  }
  // Imagen (gif/png/jpg) → <canvas> con fondo blanco.
  async function imagenACanvas(bytes, mime) {
    const blob = new Blob([bytes], { type: mime });
    let img, w, h, liberar = function () {};
    if (typeof createImageBitmap === "function") {
      img = await createImageBitmap(blob); w = img.width; h = img.height;
      liberar = function () { if (img.close) img.close(); };
    } else {
      const url = URL.createObjectURL(blob);
      img = await new Promise(function (ok, mal) { const im = new Image(); im.onload = function () { ok(im); }; im.onerror = function () { mal(new Error("imagen ilegible")); }; im.src = url; });
      w = img.naturalWidth; h = img.naturalHeight; liberar = function () { URL.revokeObjectURL(url); };
    }
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true });
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0); liberar();
    return c;
  }
  // Quita el margen en blanco y, si la etiqueta quedó ACOSTADA, la endereza (giro de 90° a la derecha, que es como viene la
  // de UPS): así sale parada, en formato de etiqueta 10×15, igual que las demás.
  function recortarYEnderezar(canvas) {
    const w = canvas.width, h = canvas.height;
    const d = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (d[i + 3] > 40 && (d[i] + d[i + 1] + d[i + 2]) < 600) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) return canvas;                                        // imagen en blanco: se deja como está
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1, acostada = cw > ch;
    const out = document.createElement("canvas"); out.width = acostada ? ch : cw; out.height = acostada ? cw : ch;
    const g = out.getContext("2d");
    g.fillStyle = "#ffffff"; g.fillRect(0, 0, out.width, out.height);
    if (acostada) { g.translate(ch, 0); g.rotate(Math.PI / 2); }
    g.drawImage(canvas, x0, y0, cw, ch, 0, 0, cw, ch);
    return out;
  }
  function esTarjetaClickCollect(T, nombre) {    // T = texto de la página (solo letras y números); la tarjeta casi no trae texto
    if (normAlnum(nombre).includes("CLICKANDCOLLECT")) return true;
    return T.length < 160 && T.includes("FECHADECOMPRA") && T.includes("NUMERODEPEDIDO");
  }
  async function renderPaginaImagen(ctx, png, w, h, items, counter, remision, lim) {   // misma franja que Walmart
    const { outDoc, font } = ctx;
    const lineas = items.map(function (it) {
      const sku = it[0];
      const desc = sku === "SIN-SKU" ? "Sin descripción" : descCompleta(sku);
      return `${sku}  //  ${desc}  //  ${it[1]} pz`;
    });
    const contLinea = remision ? `${counter}   ·   ${remision}` : counter;
    const todas = lineas.concat([contLinea]);
    const usable = w - 16;
    let size = 9;
    while (size > 6 && todas.some(function (t) { return font.widthOfTextAtSize(textoSeguro(font, t), size) > usable; })) size -= 0.5;
    const gap = 4, EXTRA = lim ? 40 : 0;
    const STRIP = 12 + todas.length * (size + gap) + EXTRA;
    const page = outDoc.addPage([w, h + STRIP]);
    const img = await outDoc.embedPng(png);
    page.drawImage(img, { x: 0, y: STRIP, width: w, height: h });
    page.drawLine({ start: { x: 0, y: STRIP }, end: { x: w, y: STRIP }, thickness: 1, color: PDFLib.rgb(0, 0, 0) });
    let y = STRIP - 6 - size;
    for (const t of todas) {
      const s = textoSeguro(font, t);
      const tw = font.widthOfTextAtSize(s, size);
      page.drawText(s, { x: (w - tw) / 2, y: y, size: size, font: font, color: PDFLib.rgb(0, 0, 0) });
      y -= (size + gap);
    }
    if (lim) dibujarLimite(ctx, page, w, 10, lim, 20);
  }
  async function procesarLiverpool(ctx, pdfBytes, esZip, filename, excelBytes, remision) {
    const { lookup, remisiones, limites, guias, pedidos, pedidoDe } = leerMachoteLiverpool(excelBytes);
    const listaPed = Object.keys(pedidos).sort((a, b) => b.length - a.length);
    const entrada = await pdfsDeEntradaLiverpool(pdfBytes, esZip, filename);
    const ANCHO = 288;                                                // 4 pulgadas (10 cm) en puntos: ancho de la etiqueta
    function clavePorTexto(T) {                                       // primero por guía; si no, por número de pedido
      let c = guias.find(g => T.includes(g)) || "";
      if (!c) { const ped = listaPed.find(p => p.length >= 6 && T.includes(p)); if (ped) c = pedidos[ped]; }
      return c;
    }
    function clavePorArchivo(nombre) {                                // el nombre trae la guía o el pedido; si no, los archivos de SU carpeta
      let c = clavePorTexto(normAlnum(nombre));
      const corte = nombre.lastIndexOf("/");
      if (!c && corte >= 0) {
        const carpeta = nombre.slice(0, corte + 1);
        c = clavePorTexto(normAlnum(entrada.filter(e => e.nombre.startsWith(carpeta)).map(e => e.nombre).join(" ")));
      }
      return c;
    }
    function pagina(canvas, w, h, clave, origen, acomp) {
      const items = (clave && lookup[clave]) ? lookup[clave] : [["SIN-SKU", 1]];
      const rem = (clave && remisiones[clave]) || (remision || "").trim().toUpperCase();
      return { png: canvas.toDataURL("image/png"), w: w, h: h, items: items, skuSort: items[0][0], trk: clave,
               remision: rem, limite: (clave && limites[clave]) || null, origen: origen, acomp: !!acomp };
    }
    const paginas = []; let hojas = 0; const ilegibles = [];
    for (let f = 0; f < entrada.length; f++) {
      ctx.progreso(`Leyendo guía ${f + 1}/${entrada.length}…`);
      const ent = entrada[f];
      if (ent.mime) {                                                 // 🆕 (28-dic) guía en IMAGEN (Click & Collect por UPS)
        try {
          const c = recortarYEnderezar(await imagenACanvas(ent.bytes, ent.mime));
          paginas.push(pagina(c, ANCHO, ANCHO * c.height / c.width, clavePorArchivo(ent.nombre), ent.nombre, false));
        } catch (e) { ilegibles.push(ent.nombre); }
        continue;
      }
      let doc;
      try { doc = await abrirPdfjs(ent.bytes); } catch (e) { ilegibles.push(ent.nombre); continue; }
      try {
        for (let i = 0; i < doc.numPages; i++) {
          const T = normAlnum(await textoPagina(doc, i));
          if (esHojaDeliveryLiverpool(T)) { hojas++; continue; }      // hoja "Delivery": no es etiqueta
          const clave = clavePorTexto(T) || clavePorArchivo(ent.nombre);
          if (esTarjetaClickCollect(T, ent.nombre)) {                 // 🆕 (28-dic) tarjeta «Click & Collect»: acompaña a su guía
            const c = recortarYEnderezar(await paginaACanvas(doc, i, 3));
            paginas.push(pagina(c, ANCHO, ANCHO * c.height / c.width, clave, ent.nombre, true));
            continue;
          }
          const page = await doc.getPage(i + 1), vp = page.getViewport({ scale: 1 });
          paginas.push(pagina(await paginaACanvas(doc, i, 4), vp.width, vp.height, clave, ent.nombre, false));
        }
      } finally { await doc.destroy(); }
    }
    const etiquetas = paginas.filter(function (p) { return !p.acomp; }), tarjetas = paginas.filter(function (p) { return p.acomp; });
    if (!etiquetas.length) throw new Error("Liverpool: el archivo no trae ninguna guía (solo hojas de pedido). Sube el ZIP completo que descarga Liverpool" + (tarjetas.length ? "; en los pedidos «Click & Collect» la guía es la imagen (.gif) que viene en la carpeta." : "."));
    ordenarPaginas(etiquetas);
    const total = etiquetas.length;
    const sinSku = etiquetas.filter(function (p) { return p.items[0][0] === "SIN-SKU"; }).map(function (p) { return p.trk || p.origen; });
    for (let o = 0; o < total; o++) {
      ctx.progreso(`Generando ${o + 1}/${total}…`);
      const p = etiquetas[o];
      await renderPaginaImagen(ctx, p.png, p.w, p.h, p.items, `${o + 1}/${total}`, p.remision || null, p.lim);
      for (const t of tarjetas) {                                     // su tarjeta «Click & Collect» va inmediatamente después
        if (t.puesta || !t.trk || t.trk !== p.trk) continue;
        t.puesta = true;
        await renderPaginaImagen(ctx, t.png, t.w, t.h, t.items, `${o + 1}/${total}  ·  CLICK & COLLECT`, t.remision || null, null);
      }
    }
    for (const t of tarjetas) {                                       // tarjeta que no se pudo casar con una guía: al final, para que no se pierda
      if (t.puesta) continue;
      await renderPaginaImagen(ctx, t.png, t.w, t.h, t.items, "CLICK & COLLECT  ·  sin guía", t.remision || null, null);
    }
    // guias: para que el Scanner sepa qué guías trae el corte · hojas_delivery: cuántas hojas de pedido se saltaron
    // click_collect: cuántas tarjetas «Click & Collect» se imprimieron junto a su guía (no cuentan como etiqueta)
    return Object.assign({ total: total, sin_sku: sinSku, canal: "LIVERPOOL", hojas_delivery: hojas, ilegibles: ilegibles, click_collect: tarjetas.length,
                           guias: etiquetas.map(function (p) { return { guia: p.trk || "", pedido: pedidoDe[p.trk] || "", items: p.items }; }) }, resumenCorte(etiquetas, remision));
  }

  // ── Detección de canal (app.py) ────────────────────────────────────────────
  async function detectarCanal(pdfBytes, filename = "") {
    try {
      const doc = await abrirPdfjs(pdfBytes);
      let texto = "";
      for (let i = 0; i < Math.min(3, doc.numPages); i++) texto += await textoPagina(doc, i);
      await doc.destroy();
      const t = texto.toUpperCase();
      if (t.includes("TIKTOK") || t.includes("SITIOWEB")) return "tiktok";
      if (t.includes("SHEIN") || t.includes("IMILE") || t.includes("IMI-M04") || t.includes("PUDO-IMI")) return "shein";   // 23-dic: en IMI-M04 los logos son imagen
    } catch (e) { /* cae al nombre de archivo */ }
    const fn = filename.toUpperCase();
    if (fn.includes("TIKTOK") || fn.includes("TIKT")) return "tiktok";
    if (fn.includes("SHEIN")) return "shein";
    return "desconocido";
  }

  // ── ZIP con varios PDFs → un solo PDF combinado (app.extraer_y_combinar_zip) ─
  async function combinarZip(zipBytes) {
    const zip = await JSZip.loadAsync(zipBytes);
    const nombres = Object.keys(zip.files).filter(n => n.toLowerCase().endsWith(".pdf") && !zip.files[n].dir).sort();
    if (!nombres.length) throw new Error("El ZIP no contiene ningún PDF.");
    const base = await PDFLib.PDFDocument.create();
    for (const nm of nombres) {
      const bytes = await zip.files[nm].async("uint8array");
      const d = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
      const pages = await base.copyPages(d, d.getPageIndices());
      pages.forEach(p => base.addPage(p));
    }
    return base.save();
  }

  // ── Punto de entrada (app.procesar) ────────────────────────────────────────
  async function procesar({ pdfBytes, filename = "", excelBytes, remision = "", onProgreso }) {
    const progreso = typeof onProgreso === "function" ? onProgreso : () => {};
    if (!pdfBytes || !excelBytes) throw new Error("Debes subir el PDF de etiquetas y el Excel.");

    const u8 = new Uint8Array(pdfBytes);
    const esZip = filename.toLowerCase().endsWith(".zip") || (u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04);
    // 🆕 (3-dic) Liverpool se reconoce por su reporte de pedidos (CSV) y va por su propio camino (sus guías vienen protegidas).
    if (esMachoteLiverpool(excelBytes)) {
      const outL = await PDFLib.PDFDocument.create();
      const ctxL = { outDoc: outL, font: await outL.embedFont(PDFLib.StandardFonts.Helvetica), fontBold: await outL.embedFont(PDFLib.StandardFonts.HelveticaBold), progreso };
      const statsL = await procesarLiverpool(ctxL, pdfBytes, esZip, filename, excelBytes, remision);
      progreso("Guardando PDF…");
      const hoyL = new Date();
      return { pdfBytes: await outL.save(), stats: statsL,
               nombreArchivo: `LIVERPOOL_${hoyL.getFullYear()}-${String(hoyL.getMonth() + 1).padStart(2, "0")}-${String(hoyL.getDate()).padStart(2, "0")}.pdf` };
    }
    let bytes = pdfBytes;
    if (esZip) {
      progreso("Combinando PDFs del ZIP…");
      bytes = await combinarZip(pdfBytes);
    }

    progreso("Detectando canal…");
    let canal = await detectarCanal(bytes, filename);
    // 🆕 (22-sep): la etiqueta de Walmart es una IMAGEN (sin texto), así que
    // detectarCanal no la reconoce por texto. Si el machote es de Walmart
    // (columna "…rastreo…"), entonces es Walmart.
    if (canal === "desconocido" && esMachoteWalmart(excelBytes)) canal = "walmart";
    if (canal === "desconocido") throw new Error("No se pudo detectar el canal. Verifica que el PDF/machote sea de SHEIN, TikTok, Walmart o Liverpool.");

    const pdfjs = await abrirPdfjs(bytes);
    const srcDoc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    const outDoc = await PDFLib.PDFDocument.create();
    const font = await outDoc.embedFont(PDFLib.StandardFonts.Helvetica);
    const fontBold = await outDoc.embedFont(PDFLib.StandardFonts.HelveticaBold);   // 🆕 (25-nov) fecha límite
    const ctx = { pdfjs, srcDoc, outDoc, font, fontBold, progreso };

    let stats;
    try {
      stats = canal === "shein"   ? await procesarShein(ctx, excelBytes, remision)
            : canal === "walmart" ? await procesarWalmart(ctx, excelBytes, remision)
            :                       await procesarTiktok(ctx, excelBytes, remision);
    } finally {
      await pdfjs.destroy();
    }
    progreso("Guardando PDF…");
    const out = await outDoc.save();
    const hoy = new Date();
    const fecha = `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, "0")}-${String(hoy.getDate()).padStart(2, "0")}`;
    return { pdfBytes: out, stats, nombreArchivo: `${stats.canal}_${fecha}.pdf` };
  }

  root.EtiquetasMotor = { cargarCatalogo, getDesc, limpiarDesc, limpiarSkuShein, detectarCanal, procesar,
                          _interno: { leerMachoteTiktok, leerMachoteShein, leerLimitesShein, leerMachoteWalmart, leerMachoteLiverpool, esMachoteLiverpool, parseFecha, sumarHabiles, fechaLimite, textoLimite, textoPagina, maxDibujoY, abrirPdfjs } };
})(typeof window !== "undefined" ? window : globalThis);
