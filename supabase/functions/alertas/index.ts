// Inspecta PESV · función de alertas por correo.
// Cada empresa envía desde su propia cuenta (SMTP con contraseña de aplicación guardada en Vault).
// Llamadas:
//  { tipo:'inspeccion', id }   desde el disparador de la base de datos (inspección con novedad)
//  { tipo:'periodico' }        desde pg_cron cada 30 min (sin inspección, vencimientos, resumen semanal)
//  { tipo:'prueba', emp }      desde la app, con el usuario conectado, para probar la cuenta de correo
import { createClient } from "npm:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer@6.9.16";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const APP_URL = Deno.env.get("APP_URL") || "https://equiposst02-stack.github.io/inspecta-pesv/";
const sb = createClient(URL_, SRK, { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------- fechas en hora de Colombia (UTC-5, sin horario de verano) ----------
const nowCO = () => new Date(Date.now() - 5 * 3600 * 1000);
const dkey = (d: Date) => d.toISOString().slice(0, 10);
const hhmm = (d: Date) => d.toISOString().slice(11, 16);
const diff = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const addDays = (k: string, n: number) => dkey(new Date(Date.parse(k) + n * 86400000));
const MES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const fmtD = (k: string) => { const [y, m, d] = String(k).split("-"); return `${+d} ${MES[+m - 1]} ${y}`; };
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const money = (n: number) => "$ " + Math.round(+n || 0).toLocaleString("es-CO");

const VDOCS: [string, string][] = [["soat", "SOAT"], ["rtm", "Revisión técnico-mecánica"], ["polRC", "Pólizas RC"], ["top", "Tarjeta de operación"]];
const OPEN = new Set(["Pendiente", "En impugnación", "Acuerdo de pago"]);
const ALERT0 = { emails: [] as string[], critico: true, cualquier: false, sinInsp: true, hora: "08:00", semanal: true, docs: true, diasDoc: 30, multas: true, tipos: {} as Record<string, Record<string, boolean>> };

type Emp = { id: string; data: any };

// destinatarios de un tipo de aviso: insp | docs | sinInsp | semanal
function dest(e: Emp, kind: string): string[] {
  const a = { ...ALERT0, ...(e.data.alertas || {}) };
  return (a.emails || []).filter((m: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(m) && (a.tipos?.[m]?.[kind] ?? true));
}

function layout(e: Emp, titulo: string, cuerpo: string, color = "") {
  const c = /^#[0-9a-f]{6}$/i.test(e.data.color || "") ? e.data.color : "#0b5d63";
  return `<!doctype html><html><body style="margin:0;background:#f5f7fb;font-family:Arial,Helvetica,sans-serif;color:#1a1d24">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f7fb;padding:24px 0"><tr><td align="center">
  <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e3e7ef">
   <tr><td style="background:${c};color:#fff;padding:18px 24px"><div style="font-size:13px;opacity:.85">Plan Estratégico de Seguridad Vial</div><div style="font-size:20px;font-weight:bold">${esc(e.data.nombre)}</div></td></tr>
   <tr><td style="padding:22px 24px"><h2 style="margin:0 0 12px;font-size:19px;${color ? "color:" + color : ""}">${esc(titulo)}</h2>${cuerpo}
   ${APP_URL ? `<p style="margin-top:22px"><a href="${APP_URL}" style="background:${c};color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;display:inline-block">Abrir Inspecta PESV</a></p>` : ""}</td></tr>
   <tr><td style="padding:14px 24px;border-top:1px solid #eef1f6;color:#7a8191;font-size:12px">Aviso automático de Inspecta PESV · ${esc(e.data.responsable || "Responsable del PESV")}${e.data.cargo ? " · " + esc(e.data.cargo) : ""}</td></tr>
  </table></td></tr></table></body></html>`;
}
const tabla = (head: string[], rows: (string | number)[][]) =>
  `<table width="100%" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-size:13px;margin:8px 0 14px">
   <tr>${head.map((h) => `<th align="left" style="background:#f0f3f8;border-bottom:1px solid #dfe4ec">${esc(h)}</th>`).join("")}</tr>
   ${rows.map((r) => `<tr>${r.map((x) => `<td style="border-bottom:1px solid #eef1f6">${esc(x)}</td>`).join("")}</tr>`).join("")}</table>`;

async function enviar(e: Emp, tipo: string, to: string[], asunto: string, html: string) {
  if (!to.length) return { ok: false, error: "sin destinatarios" };
  const { data: cfg } = await sb.rpc("smtp_completo", { p_emp: e.id });
  if (!cfg || !cfg.usuario || !cfg.clave) {
    await sb.from("envios").insert({ emp: e.id, tipo, destinatarios: to, asunto, estado: "sin cuenta", error: "La empresa no tiene cuenta de correo configurada" });
    return { ok: false, error: "La empresa no tiene cuenta de correo configurada" };
  }
  try {
    const tr = nodemailer.createTransport({ host: cfg.host, port: cfg.port, secure: +cfg.port === 465, auth: { user: cfg.usuario, pass: String(cfg.clave).replace(/\s+/g, "") } });
    await tr.sendMail({ from: { name: cfg.remitente || `SST ${e.data.nombre}`, address: cfg.usuario }, to: cfg.usuario, bcc: to, subject: asunto, html });
    await sb.from("envios").insert({ emp: e.id, tipo, destinatarios: to, asunto, estado: "enviado" });
    return { ok: true };
  } catch (x) {
    const error = String((x as Error)?.message || x).slice(0, 400);
    await sb.from("envios").insert({ emp: e.id, tipo, destinatarios: to, asunto, estado: "error", error });
    return { ok: false, error };
  }
}

// evita repetir un aviso el mismo día
async function yaEnviado(emp: string, clave: string) {
  const { error } = await sb.from("avisos_enviados").insert({ emp, clave });
  return !!error; // choque de llave primaria = ya se envió
}

// ---------- aviso de inspección con novedad ----------
async function avisoInspeccion(id: string) {
  const { data: r } = await sb.from("inspecciones").select("id,emp,data").eq("id", id).maybeSingle();
  if (!r) return { ok: false, error: "no existe" };
  const { data: e } = await sb.from("empresas").select("id,data").eq("id", r.emp).maybeSingle();
  if (!e) return { ok: false };
  const a = { ...ALERT0, ...(e.data.alertas || {}) }, d = r.data, bad = d.est === "Desfavorable";
  if (!((bad && a.critico) || ((bad || d.est === "Con novedad") && a.cualquier))) return { ok: true, omitido: true };
  const nc = (d.nc || []) as { t: string; crit?: boolean; nota?: string }[];
  const html = layout(e, bad ? `Inspección DESFAVORABLE · ${d.placa}` : `Inspección con novedad · ${d.placa}`,
    `<p style="margin:0 0 10px">${bad ? "<b>El vehículo no debe operar hasta corregir los ítems críticos.</b>" : "El vehículo puede operar; programe la corrección de las novedades."}</p>
     ${tabla(["Dato", "Detalle"], [["Vehículo", d.placa], ["Conductor", `${d.cond || ""}${d.ced ? " · CC " + d.ced : ""}`], ["Fecha y hora", `${fmtD(d.dia)} ${d.hora || ""}`], ["Kilometraje", Number(d.km || 0).toLocaleString("es-CO")], ["Origen", d.origen === "papel" ? "Formato en papel" : "App del conductor"]])}
     ${nc.length ? `<h3 style="font-size:15px;margin:14px 0 4px">Ítems que no cumplen</h3>${tabla(["Ítem", "Crítico", "Observación"], nc.map((i) => [i.t, i.crit ? "Sí" : "No", i.nota || ""]))}` : ""}
     ${d.obs ? `<p><b>Observaciones:</b> ${esc(d.obs)}</p>` : ""}`, bad ? "#c8283c" : "#c98414");
  return await enviar(e, "inspeccion", dest(e, "insp"), `${bad ? "🚨 Desfavorable" : "⚠️ Novedad"} · ${d.placa} · ${e.data.nombre}`, html);
}

// ---------- revisión periódica ----------
function docsPorVencer(e: Emp, hoy: string) {
  const a = { ...ALERT0, ...(e.data.alertas || {}) }, lim = +a.diasDoc || 30, out: { que: string; quien: string; fecha: string; k: number }[] = [];
  (e.data.vehiculos || []).filter((v: any) => v.activo !== false).forEach((v: any) =>
    VDOCS.forEach(([k, n]) => { const f = v.docs?.[k]; if (f) { const x = diff(hoy, f); if (x <= lim) out.push({ que: n, quien: v.placa, fecha: f, k: x }); } }));
  (e.data.conductores || []).filter((c: any) => c.activo !== false).forEach((c: any) => {
    if (c.lic) { const x = diff(hoy, c.lic); if (x <= lim) out.push({ que: "Licencia de conducción", quien: c.nombre, fecha: c.lic, k: x }); }
  });
  return out.sort((x, y) => x.k - y.k);
}

async function periodico() {
  const n = nowCO(), hoy = dkey(n), hora = hhmm(n), lunes = n.getUTCDay() === 1, res: any[] = [];
  const { data: emps } = await sb.from("empresas").select("id,data");
  for (const e of (emps || []) as Emp[]) {
    const a = { ...ALERT0, ...(e.data.alertas || {}) };
    const act = (e.data.vehiculos || []).filter((v: any) => v.activo !== false);
    // 1) vehículos sin inspección después de la hora límite
    if (a.sinInsp && act.length && hora >= (a.hora || "08:00")) {
      const { data: hoyIns } = await sb.from("inspecciones").select("data->>veh").eq("emp", e.id).eq("data->>dia", hoy);
      const hechos = new Set((hoyIns || []).map((x: any) => x.veh));
      const sin = act.filter((v: any) => !hechos.has(v.id));
      if (sin.length && !(await yaEnviado(e.id, "sin:" + hoy))) {
        res.push(await enviar(e, "sin_inspeccion", dest(e, "sinInsp"), `Vehículos sin inspección hoy · ${e.data.nombre}`,
          layout(e, `${sin.length} vehículo(s) sin inspección preoperacional hoy`, `<p>Pasada la hora límite (${esc(a.hora)}) no hay inspección registrada para:</p>${tabla(["Placa", "Vehículo"], sin.map((v: any) => [v.placa, v.desc || ""]))}<p>Si el vehículo no opera hoy, ignore este aviso.</p>`, "#c98414")));
      }
    }
    // 2) documentos por vencer: aviso diario a las 6:00 solo si algo cruza un umbral hoy (o vencidos, los lunes)
    if (a.docs && hora >= "06:00") {
      const L = docsPorVencer(e, hoy), lim = +a.diasDoc || 30;
      const umbral = L.some((x) => [lim, 15, 7, 3, 1, 0].includes(x.k)) || (lunes && L.some((x) => x.k < 0));
      if (L.length && umbral && !(await yaEnviado(e.id, "docs:" + hoy))) {
        res.push(await enviar(e, "documentos", dest(e, "docs"), `Documentos por vencer · ${e.data.nombre}`,
          layout(e, "Documentos vencidos o por vencer", tabla(["Documento", "Vehículo o conductor", "Vence", "Estado"], L.map((x) => [x.que, x.quien, fmtD(x.fecha), x.k < 0 ? `Vencido hace ${-x.k} días` : x.k === 0 ? "Vence hoy" : `Vence en ${x.k} días`])) + "<p>Gestione la renovación a tiempo. Un vehículo o conductor con documentos vencidos no debe operar.</p>")));
      }
    }
    // 3) resumen semanal, lunes 7:00
    if (a.semanal && lunes && hora >= "07:00" && !(await yaEnviado(e.id, "sem:" + hoy))) {
      const desde = addDays(hoy, -7), hasta = addDays(hoy, -1);
      const { data: ins } = await sb.from("inspecciones").select("data").eq("emp", e.id).gte("data->>dia", desde).lte("data->>dia", hasta);
      const L = (ins || []).map((x: any) => x.data), nI = L.length;
      const ct = (k: string) => L.filter((r: any) => r.est === k).length, fav = ct("Favorable"), des = ct("Desfavorable"), nov = ct("Con novedad");
      const tot = act.length * 7, hechas = new Set(L.map((r: any) => r.veh + "|" + r.dia)).size;
      const { data: cs } = await sb.from("comparendos").select("data").eq("emp", e.id);
      const open = (cs || []).map((x: any) => x.data).filter((c: any) => !c.deleted && OPEN.has(c.estado));
      const fails: Record<string, number> = {};
      L.forEach((r: any) => (r.nc || []).forEach((i: any) => (fails[i.t] = (fails[i.t] || 0) + 1)));
      const top = Object.entries(fails).sort((x, y) => y[1] - x[1]).slice(0, 5);
      const docs = docsPorVencer(e, hoy);
      const pc = (x: number, y: number) => (y ? Math.round((x * 1000) / y) / 10 : 0);
      res.push(await enviar(e, "semanal", dest(e, "semanal"), `Resumen semanal PESV · ${e.data.nombre}`,
        layout(e, `Resumen semanal · ${fmtD(desde)} a ${fmtD(hasta)}`,
          tabla(["Indicador", "Valor"], [["Inspecciones", nI], ["Cumplimiento diario", tot ? `${pc(hechas, tot)}% (${hechas} de ${tot})` : "-"], ["Favorables", `${fav} (${pc(fav, nI)}%)`], ["Con novedad", nov], ["Desfavorables", des], ["Comparendos sin resolver", `${open.length} · ${money(open.reduce((s: number, c: any) => s + (+c.valor || 0), 0))}`], ["Documentos vencidos o por vencer", docs.length]]) +
          (top.length ? `<h3 style="font-size:15px;margin:14px 0 4px">Fallas más frecuentes</h3>${tabla(["Ítem", "Veces"], top)}` : "") +
          (docs.length ? `<h3 style="font-size:15px;margin:14px 0 4px">Documentos</h3>${tabla(["Documento", "Vehículo o conductor", "Vence"], docs.slice(0, 15).map((x) => [x.que, x.quien, fmtD(x.fecha)]))}` : ""))));
    }
  }
  // limpieza del control de avisos
  await sb.from("avisos_enviados").delete().lt("dia", addDays(hoy, -30));
  return { ok: true, enviados: res.length, res };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: any = {};
  try { body = await req.json(); } catch { /* vacío */ }
  try {
    if (body.tipo === "prueba") {
      // usuario conectado de la app: verificar que tenga permiso sobre la empresa
      const user = createClient(URL_, ANON, { global: { headers: { Authorization: req.headers.get("Authorization") || "" } }, auth: { persistSession: false } });
      const { data: ok } = await user.rpc("puede", { p_emp: body.emp });
      if (!ok) return json({ ok: false, error: "Sin permiso" }, 403);
      const { data: e } = await sb.from("empresas").select("id,data").eq("id", body.emp).maybeSingle();
      if (!e) return json({ ok: false, error: "Empresa no encontrada" }, 404);
      const to = (Array.isArray(body.to) && body.to.length ? body.to : dest(e, "insp")).slice(0, 20);
      return json(await enviar(e, "prueba", to, `Correo de prueba · ${e.data.nombre}`, layout(e, "Correo de prueba", "<p>Si está leyendo esto, la cuenta de correo de la empresa quedó bien configurada y las alertas de Inspecta PESV le van a llegar.</p>")));
    }
    // llamadas internas: deben traer la llave guardada en Vault
    const { data: key } = await sb.rpc("alertas_key");
    if (!key || req.headers.get("x-alertas-key") !== key) return json({ ok: false, error: "No autorizado" }, 401);
    if (body.tipo === "inspeccion") return json(await avisoInspeccion(String(body.id)));
    if (body.tipo === "periodico") return json(await periodico());
    return json({ ok: false, error: "tipo desconocido" }, 400);
  } catch (x) {
    return json({ ok: false, error: String((x as Error)?.message || x) }, 500);
  }
});
