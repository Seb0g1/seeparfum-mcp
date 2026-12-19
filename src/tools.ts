import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Client } from "./client.js";
import { CHECKLIST, MATCH_PROMPT, PRICE_UPDATES_PROMPT, PRICE_UPDATE_CHECKLIST } from "./checklist.js";
import { UUID_RE } from "./url.js";

export const VERSION = "1.4.1";

type Args = Record<string, unknown>;

/**
 * Память одного процесса коннектора (одной сессии Claude): что Claude действительно посмотрел.
 * Без неё check_matches и apply_match_plan не пропустят ни одной строки — так Claude не может «угадать» id.
 */
export type Session = {
  /** offerId → productId кандидатов, которые показал offer_context */
  inspected: Map<string, Set<string>>;
  /** productId, которые вернули search_offers и offer_context */
  found: Set<string>;
  /** planId из check_matches → offerId его warn-строк (только их можно передать в include) */
  plans: Map<string, Set<string>>;
};
export const newSession = (): Session => ({ inspected: new Map(), found: new Set(), plans: new Map() });

export type ToolDef = {
  name: string;
  description: string;
  /** поля входа: объект полей zod (registerTool в SDK 1.x принимает его как есть) */
  shape: Record<string, z.ZodType>;
  method: "GET" | "POST" | "PUT";
  /** главный путь инструмента (для проверок: ни один инструмент не ходит на /offers/:id/match) */
  path?: string;
  /** отвечает сам, без запроса к серверу */
  local?: boolean;
  /** отправка писем, деньги, удаление — только с confirm: "да" */
  dangerous?: boolean;
  /** без сессии берётся пустая: check_matches и apply_match_plan тогда откажут */
  run(client: Client, args: Args, session?: Session): Promise<unknown>;
};
type Def = Omit<ToolDef, "run"> & { run(client: Client, args: Args, session: Session): Promise<unknown> };

export const CONFIRM_TEXT = "Нужно явное подтверждение оператора: передайте confirm: \"да\" после его ответа";
export const MAX_PLAN = 100;
export const MIN_CONFIDENCE = 0.9;
const REMIND = "Перед работой сначала прочитай get_matching_rules — там правила этого кабинета.";
const WRITE_REMIND = "Порядок: сначала get_matching_rules и offer_context по каждой строке, потом этот инструмент — иначе коннектор откажет.";
const DANGER = "ОПАСНО: действие уходит наружу. Сначала опиши оператору, что именно будет сделано, дождись его «да» и только тогда вызывай с confirm: \"да\". Токену нужен доступ «отправка».";
const DANGER_WRITE = DANGER.replace(" Токену нужен доступ «отправка».", " Токену нужен доступ «изменения».");
const ASK = "отправьте строку оператору через ask_operator";

/** id в пути и в теле: только uuid (так их выдаёт сервер) — никаких «..», «/» и придуманных значений */
const uid = (v: unknown, what: string) => {
  const s = String(v ?? "").trim();
  if (!UUID_RE.test(s)) throw new Error(`Неверный ${what}: «${s.slice(0, 80)}» — нужен id вида xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx из ответа другого инструмента`);
  return s.toLowerCase();
};
/** id of a mail letter: a number from the mail log (as the server gives it) or a uuid; nothing that could leave the path */
const letterId = (v: unknown) => {
  const s = String(v ?? "").trim();
  return /^\d{1,18}$/.test(s) ? s : uid(s, "letterId");
};
const optUid =(v: unknown, what: string) => (v === undefined || v === null || v === "" ? undefined : uid(v, what));
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const pick = (a: Args, keys: string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));

const id = (what: string) => z.string().describe(`${what} (uuid)`);
const confirm = z.string().optional().describe("Подтверждение оператора: ровно «да», и только после его явного ответа в чате");

const read = (d: Omit<Def, "method" | "description"> & { description: string }): Def => ({ ...d, method: "GET", description: `${d.description} Только чтение. ${REMIND}` });

type PlanItem = { offerId?: unknown; productId?: unknown; ignore?: unknown; confidence?: unknown; reason?: unknown };
const SEARCH_MARK = /^\s*«?поиск:/i;

/** Проверка пачки до сервера. Возвращает текст отказа или null — тогда пачку можно слать. */
export function guardPlan(items: unknown, s: Session): string | null {
  if (!Array.isArray(items) || !items.length) return "Передайте items — от 1 до 100 решений.";
  if (items.length > MAX_PLAN) return `Слишком много строк: ${items.length}. Не больше ${MAX_PLAN} за раз — разбейте на пачки.`;
  const bad: string[] = [];
  const seen = new Set<string>();
  items.forEach((raw, n) => {
    const i = (raw ?? {}) as PlanItem;
    const at = `№${n + 1}`;
    const offerId = String(i.offerId ?? "").trim().toLowerCase();
    if (!UUID_RE.test(offerId)) { bad.push(`${at}: offerId «${offerId.slice(0, 40)}» — не id строки прайса`); return; }
    const where = `${at} (${offerId})`;
    if (seen.has(offerId)) { bad.push(`${where}: строка повторяется в пачке`); return; }
    seen.add(offerId);
    const cands = s.inspected.get(offerId);
    if (!cands) { bad.push(`${where}: строку не смотрели через offer_context в этой сессии — сначала offer_context, потом решение`); return; }
    const conf = typeof i.confidence === "number" ? i.confidence : NaN;
    if (!(conf >= MIN_CONFIDENCE)) { bad.push(`${where}: уверенность ${Number.isFinite(conf) ? conf : "не указана"} ниже ${MIN_CONFIDENCE} — ${ASK}`); return; }
    const reason = typeof i.reason === "string" ? i.reason : "";
    if (!reason.trim()) { bad.push(`${where}: нет reason — почему это тот же товар`); return; }
    const pid = i.productId === undefined || i.productId === null || i.productId === "" ? null : String(i.productId).trim().toLowerCase();
    if (i.ignore === true) { if (pid) bad.push(`${where}: либо productId, либо ignore: true — не то и другое сразу`); return; }
    if (!pid) { bad.push(`${where}: нет productId (или ignore: true, если это не наш товар)`); return; }
    if (!UUID_RE.test(pid)) { bad.push(`${where}: productId «${pid.slice(0, 40)}» — не id товара`); return; }
    if (cands.has(pid)) return;
    if (SEARCH_MARK.test(reason) && s.found.has(pid)) return;
    bad.push(s.found.has(pid)
      ? `${where}: товара ${pid} нет среди кандидатов offer_context. Если он найден через search_offers и точно тот же — начните reason с «поиск:», иначе ${ASK}`
      : `${where}: товар ${pid} не встречался ни в offer_context, ни в search_offers этой сессии — id не придумывать; ${ASK}`);
  });
  if (!bad.length) return null;
  const head = bad.length > 30 ? [...bad.slice(0, 30), `…и ещё ${bad.length - 30}`] : bad;
  return `check_matches не отправлен — исправьте пачку (ни одна строка не проверена):\n${head.join("\n")}`;
}

/** apply_match_plan: только план, полученный в этой сессии, include — только его warn-строки. */
export function guardApply(args: Args, s: Session): string | null {
  const planId = String(args.planId ?? "").trim().toLowerCase();
  const warn = s.plans.get(planId);
  if (!warn) return `План «${planId.slice(0, 40)}» не получен от check_matches в этой сессии (или уже применён). Сначала check_matches, покажите сводку оператору и примените после его «да».`;
  if (args.include !== undefined && !Array.isArray(args.include)) return "include — список offerId warn-строк этого плана";
  const include = Array.isArray(args.include) ? args.include.map((x) => String(x).trim().toLowerCase()) : [];
  const extra = include.filter((x) => !warn.has(x));
  if (extra.length) return `В include можно только offerId warn-строк этого плана. Не из warn: ${extra.slice(0, 10).join(", ")}${extra.length > 10 ? "…" : ""}`;
  return null;
}

const DEFS: Def[] = [
  // ---------- чтение ----------
  {
    name: "get_matching_rules", method: "GET", path: "/ai/rules", shape: {},
    description: "Правила сопоставления этого кабинета (текст, который написал владелец: что считать тем же товаром, тестеры, наборы, объёмы). Читай первым делом, до любого другого инструмента, и следуй им. Только чтение.",
    run: (c) => c.get("/ai/rules"),
  },
  {
    name: "matching_checklist", method: "GET", local: true, shape: {},
    description: "Проверочный список перед каждой привязкой: бренд, линейка/аромат, концентрация, объём, тестер/пробник/отливант/набор/миниатюра, пол, цена против медианы, и что нельзя никогда. Сверяй каждую строку по нему. Только чтение, без запроса к серверу.",
    run: async () => CHECKLIST,
  },
  read({
    name: "list_unmatched", path: "/ai/queue",
    description: "Очередь строк прайсов без привязки к товару (по 50, до 200) с лучшими кандидатами из номенклатуры. Для следующей страницы передай after = next из прошлого ответа. Строки, ждущие оператора, сюда не попадают. Перед решением по строке всё равно вызови offer_context.",
    shape: { limit: z.number().int().min(1).max(200).optional().describe("Сколько строк (1–200, по умолчанию 50)"), after: z.string().optional().describe("next из прошлого ответа") },
    run: (c, a) => c.get("/ai/queue", { limit: num(a.limit), after: optUid(a.after, "after") }),
  }),
  read({
    name: "offer_context", path: "/ai/offers/:offerId/context",
    description: "Всё о строке прайса перед решением: разбор названия (бренд, объём, тестер, набор), до 10 кандидатов и проверка каждой пары сервером (verdict ok/warn/block, причины, медиана цен). Обязателен перед check_matches: привязать можно только к товару из этих кандидатов.",
    shape: { offerId: id("id строки прайса (offerId из list_unmatched)") },
    run: async (c, a, s) => {
      const offerId = uid(a.offerId, "offerId");
      const out = await c.get(`/ai/offers/${offerId}/context`) as { candidates?: Array<{ productId?: unknown }> };
      const cands = new Set((Array.isArray(out.candidates) ? out.candidates : []).map((x) => String(x?.productId ?? "").toLowerCase()).filter((x) => UUID_RE.test(x)));
      s.inspected.set(offerId, cands);
      for (const p of cands) s.found.add(p);
      return out;
    },
  }),
  read({
    name: "search_offers", path: "/search",
    description: "Поиск по строкам прайсов всех поставщиков, как строка поиска в SeeParfum (слова, «-слово» исключает). По умолчанию 100 строк, не больше 200; дальше — offset. У привязанных строк есть productId и productName.",
    shape: { q: z.string().min(2).describe("Что искать"), limit: z.number().int().min(1).max(200).optional().describe("Сколько строк (1–200, по умолчанию 100)"), offset: z.number().int().min(0).optional() },
    run: async (c, a, s) => {
      const out = await c.get("/search", { q: String(a.q ?? ""), limit: Math.min(200, num(a.limit) ?? 100), offset: num(a.offset) }) as { rows?: Array<{ productId?: unknown }> };
      for (const r of Array.isArray(out.rows) ? out.rows : []) { const p = String(r?.productId ?? "").toLowerCase(); if (UUID_RE.test(p)) s.found.add(p); }
      return out;
    },
  }),
  read({
    name: "list_suppliers", path: "/suppliers",
    description: "Список поставщиков: валюта, курс, почта, дата последнего прайса, строк в активном прайсе.",
    shape: { idleDays: z.number().int().min(1).max(3650).optional().describe("Только те, от кого не было прайса столько дней") },
    run: (c, a) => c.get("/suppliers", { idleDays: num(a.idleDays) }),
  }),
  read({
    name: "supplier_details", path: "/suppliers/:id",
    description: "Карточка поставщика: настройки, разметка прайса, правила почты.",
    shape: { supplierId: id("id поставщика") },
    run: (c, a) => c.get(`/suppliers/${uid(a.supplierId, "supplierId")}`),
  }),
  read({
    name: "list_price_lists", path: "/price-lists",
    description: "Прайсы поставщиков: активные и последние старые, сколько строк, сколько привязано и сколько ждёт проверки.",
    shape: {},
    run: (c) => c.get("/price-lists"),
  }),
  read({
    name: "price_list_rows", path: "/price-lists/:id/rows",
    description: "Строки одного прайса как прислал поставщик. view: new — новые, unmatched — без привязки, matched — привязанные, ignored — скрытые, missing — пропавшие с прошлого прайса.",
    shape: {
      priceListId: id("id прайса (из list_price_lists)"),
      view: z.enum(["new", "unmatched", "matched", "ignored", "missing"]).optional(),
      q: z.string().optional().describe("Поиск внутри прайса"),
      offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional().describe("По умолчанию 200"),
    },
    run: (c, a) => c.get(`/price-lists/${uid(a.priceListId, "priceListId")}/rows`, { view: str(a.view), q: str(a.q), offset: num(a.offset), limit: num(a.limit) }),
  }),
  read({
    name: "autocart_draft", path: "/autocart/products",
    description: "Автокорзина: q — поиск товара номенклатуры (название или код, от 2 знаков); lineId — у каких поставщиков ещё есть товар строки черновика (альтернативы с ценами). Передай одно из двух.",
    shape: { q: z.string().optional().describe("Название или код товара"), lineId: z.string().optional().describe("id строки черновика автокорзины (uuid)") },
    run: async (c, a) => {
      if (a.lineId !== undefined && a.lineId !== "") return c.get(`/autocart/draft/lines/${uid(a.lineId, "lineId")}/alternatives`);
      if (str(a.q)) return c.get("/autocart/products", { q: str(a.q) });
      throw new Error("Передайте q (поиск товара) или lineId (строка черновика)");
    },
  }),
  read({
    name: "supplier_orders", path: "/supplier-orders",
    description: "Заказы поставщикам. Без orderId — список (status: open — не закрытые, unsent — не отправленные, waiting — отправлены и ждут поступления); с orderId — заказ со строками.",
    shape: {
      orderId: z.string().optional().describe("id заказа (uuid) — тогда вернётся один заказ со строками"),
      status: z.enum(["open", "unsent", "waiting"]).optional(), supplierId: z.string().optional().describe("id поставщика (uuid)"), limit: z.number().int().min(1).max(2000).optional(),
    },
    run: (c, a) => (a.orderId !== undefined && a.orderId !== ""
      ? c.get(`/supplier-orders/${uid(a.orderId, "orderId")}`)
      : c.get("/supplier-orders", { status: str(a.status), supplierId: optUid(a.supplierId, "supplierId"), limit: num(a.limit) })),
  }),
  read({
    name: "supplier_balances", path: "/supplier-balances",
    description: "Взаиморасчёты с поставщиками за период (по умолчанию с начала месяца): долги, оплаты, движения.",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД"), all: z.boolean().optional().describe("Вся история с первой записи") },
    run: (c, a) => c.get("/supplier-balances", { from: str(a.from), to: str(a.to), all: a.all === true ? "1" : undefined }),
  }),
  read({
    name: "mail_log", path: "/mail/updates",
    description: "Обновление прайсов по почте: какие письма с прайсами пришли от каждого поставщика, что ждёт загрузки, кто давно молчит.",
    shape: { since: z.string().optional().describe("ГГГГ-ММ-ДД, по умолчанию 10 дней назад") },
    run: (c, a) => c.get("/mail/updates", { since: str(a.since) }),
  }),
  read({
    name: "price_updates", path: "/mail/updates",
    description: "Обновление прайсов по почте (то же, что mail_log): по каждому поставщику — последний прайс, письма, что загрузилось само, что ждёт решения и почему. Начинай с него.",
    shape: { since: z.string().optional().describe("ГГГГ-ММ-ДД, по умолчанию 10 дней назад") },
    run: (c, a) => c.get("/mail/updates", { since: str(a.since) }),
  }),
  read({
    name: "supplier_letters", path: "/mail/letters",
    description: "Письма одного поставщика с вложениями (у каждого есть part) и статусом: загружено, пропущено (с причиной), ждёт решения, заказ.",
    shape: { supplierId: id("id поставщика"), since: z.string().optional().describe("ГГГГ-ММ-ДД") },
    run: async (c, a) => c.get("/mail/letters", { supplierId: uid(a.supplierId, "supplierId"), since: str(a.since) }),
  }),
  read({
    name: "letter_preview", path: "/mail/letters/:id/preview",
    description: "Что в файле письма: колонки, листы (sheets, usedSheets, primary), сколько строк с ценой, сколько в текущем прайсе, вердикт сервера, заказ ли это (orderFile). Передай part — номер вложения из supplier_letters. Смотри ПЕРЕД decide_held_letter.",
    shape: { letterId: z.string().describe("id письма (из supplier_letters или price_updates)"), part: z.string().optional().describe("part вложения из supplier_letters, например «2»") },
    run: async (c, a) => c.get(`/mail/letters/${letterId(a.letterId)}/preview`, { part: str(a.part) }),
  }),
  read({
    name: "mail_job", path: "/mail/job",
    description: "Идёт ли сейчас проверка почты или загрузка прайсов и на каком шаге.",
    shape: {},
    run: (c) => c.get("/mail/job"),
  }),
  {
    name: "price_update_checklist", method: "GET", local: true, shape: {},
    description: "Порядок действий по обновлению прайсов. Прочитай перед decide_held_letter. Только чтение, без запроса к серверу.",
    run: async () => ({ checklist: PRICE_UPDATE_CHECKLIST }),
  },
  // ---------- чтение всего остального (владелец 18.12: «доступ ко всему остальному на просмотр») ----------
  read({
    name: "purchase_history", path: "/stock-docs",
    description: "История закупок: приходные накладные за период (дата, номер, поставщик, сумма, валюта, проведена ли). Строки накладной — stock_doc.",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД"), contragentId: z.string().optional().describe("id поставщика-контрагента (uuid)"), limit: z.number().int().min(1).max(2000).optional() },
    run: (c, a) => c.get("/stock-docs", { kind: "purchase", from: str(a.from), to: str(a.to), contragentId: optUid(a.contragentId, "contragentId"), limit: num(a.limit) }),
  }),
  read({
    name: "stock_docs", path: "/stock-docs",
    description: "Документы склада за период: kind — purchase (приход), sale (расход/продажа), return, writeoff и т.п.",
    shape: { kind: z.string().optional().describe("Вид документа"), from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД"), contragentId: z.string().optional().describe("uuid контрагента"), limit: z.number().int().min(1).max(2000).optional() },
    run: (c, a) => c.get("/stock-docs", { kind: str(a.kind), from: str(a.from), to: str(a.to), contragentId: optUid(a.contragentId, "contragentId"), limit: num(a.limit) }),
  }),
  read({
    name: "stock_doc", path: "/stock-docs/:id",
    description: "Одна накладная со строками: товар, количество, цена, сумма.",
    shape: { docId: id("id документа") },
    run: (c, a) => c.get(`/stock-docs/${uid(a.docId, "docId")}`),
  }),
  read({
    name: "mp_items", path: "/mp/items",
    description: "Товары маркетплейсов одного кабинета (Ozon / Маркет / WB): артикул, привязка к номенклатуре, цена, остаток, статус. Постранично: offset — с какой строки.",
    shape: { accountId: z.string().describe("id кабинета (uuid, из mp_accounts)"), offset: z.number().int().min(0).optional(), q: z.string().optional().describe("Поиск"), filter: z.string().optional().describe("Фильтр, как на странице «Товары маркетплейсов»") },
    run: (c, a) => c.get("/mp/items", { accountId: uid(a.accountId, "accountId"), offset: num(a.offset), q: str(a.q), filter: str(a.filter) }),
  }),
  read({
    name: "mp_accounts", path: "/mp/accounts",
    description: "Кабинеты маркетплейсов: какие подключены, их id для mp_items.",
    shape: {},
    run: (c) => c.get("/mp/accounts"),
  }),
  read({
    name: "mp_overview", path: "/mp/overview",
    description: "Сводка по маркетплейсам: сколько товаров, ошибки, что ждёт отправки.",
    shape: {},
    run: (c) => c.get("/mp/overview"),
  }),
  read({
    name: "products", path: "/products",
    description: "Номенклатура: поиск товаров (q — слова или код), цена продажи, остаток, автоцена. testerOver: true — тестеры дороже флакона. offset — постранично.",
    shape: { q: z.string().optional(), offset: z.number().int().min(0).optional(), inStock: z.boolean().optional(), noPrice: z.boolean().optional(), testerOver: z.boolean().optional() },
    run: (c, a) => c.get("/products", { q: str(a.q), offset: num(a.offset), inStock: a.inStock === true ? "1" : undefined, noPrice: a.noPrice === true ? "1" : undefined, testerOver: a.testerOver === true ? "1" : undefined }),
  }),
  read({
    name: "product_auto_price", path: "/products/:id/auto-price",
    description: "Автоцена товара: рынок, порог, последняя закупка, потолок тестера по флакону и почему цена такая.",
    shape: { productId: id("id товара") },
    run: (c, a) => c.get(`/products/${uid(a.productId, "productId")}/auto-price`),
  }),
  read({
    name: "product_moves", path: "/products/:id/moves",
    description: "Движения товара: приходы, продажи, возвраты — с датами и ценами.",
    shape: { productId: id("id товара") },
    run: (c, a) => c.get(`/products/${uid(a.productId, "productId")}/moves`),
  }),
  read({
    name: "stock", path: "/stock",
    description: "Остатки склада (q — поиск, brand, pack — фильтры).",
    shape: { q: z.string().optional(), brand: z.string().optional(), pack: z.string().optional() },
    run: (c, a) => c.get("/stock", { q: str(a.q), brand: str(a.brand), pack: str(a.pack) }),
  }),
  read({
    name: "sales_report", path: "/reports/product-sales",
    description: "Продажи по товарам за период: количество, выручка, прибыль.",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД") },
    run: (c, a) => c.get("/reports/product-sales", { from: str(a.from), to: str(a.to) }),
  }),
  read({
    name: "wholesale_report", path: "/reports/wholesale",
    description: "Оптовые продажи за период (по покупателям; contragentId — один покупатель).",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД"), contragentId: z.string().optional().describe("uuid") },
    run: (c, a) => c.get("/reports/wholesale", { from: str(a.from), to: str(a.to), contragentId: optUid(a.contragentId, "contragentId") }),
  }),
  read({
    name: "turnover_report", path: "/reports/turnover",
    description: "Оборотная ведомость за период: начальный остаток, приход, расход, конечный остаток.",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД") },
    run: (c, a) => c.get("/reports/turnover", { from: str(a.from), to: str(a.to) }),
  }),
  read({
    name: "finance", path: "/finance",
    description: "Финансы за период: выручка, себестоимость, прибыль, расходы.",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД") },
    run: (c, a) => c.get("/finance", { from: str(a.from), to: str(a.to) }),
  }),
  read({
    name: "payments", path: "/payments",
    description: "Платежи за период (role: buyer — покупатели, supplier — поставщики).",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД"), contragentId: z.string().optional().describe("uuid"), role: z.string().optional() },
    run: (c, a) => c.get("/payments", { from: str(a.from), to: str(a.to), contragentId: optUid(a.contragentId, "contragentId"), role: str(a.role) }),
  }),
  read({
    name: "expenses", path: "/expenses",
    description: "Расходы за период.",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД") },
    run: (c, a) => c.get("/expenses", { from: str(a.from), to: str(a.to) }),
  }),
  read({
    name: "contragents", path: "/contragents",
    description: "Контрагенты (покупатели и поставщики) с балансами; q — поиск.",
    shape: { q: z.string().optional(), all: z.boolean().optional() },
    run: (c, a) => c.get("/contragents", { q: str(a.q), all: a.all === true ? "1" : undefined }),
  }),
  read({
    name: "contragent_ledger", path: "/contragents/:id/ledger",
    description: "Взаиморасчёты одного контрагента: документы, оплаты, баланс.",
    shape: { contragentId: id("id контрагента") },
    run: (c, a) => c.get(`/contragents/${uid(a.contragentId, "contragentId")}/ledger`),
  }),
  read({
    name: "clients", path: "/clients",
    description: "Клиенты рассылок и заказов: почта, список рассылки, контрагент.",
    shape: {},
    run: (c) => c.get("/clients"),
  }),
  read({
    name: "client_orders", path: "/client-orders",
    description: "Заказы клиентов (по ссылке, почте, маркетплейсам) за период.",
    shape: { tab: z.string().optional(), source: z.string().optional(), client: z.string().optional(), q: z.string().optional(), from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД") },
    run: (c, a) => c.get("/client-orders", { tab: str(a.tab), source: str(a.source), client: str(a.client), q: str(a.q), from: str(a.from), to: str(a.to) }),
  }),
  read({
    name: "wholesale_orders", path: "/wholesale-orders",
    description: "Оптовые заказы из почты (status — фильтр).",
    shape: { status: z.string().optional() },
    run: (c, a) => c.get("/wholesale-orders", { status: str(a.status) }),
  }),
  read({
    name: "order_history", path: "/order-history",
    description: "История заказов поставщикам за период.",
    shape: { from: z.string().optional().describe("ГГГГ-ММ-ДД"), to: z.string().optional().describe("ГГГГ-ММ-ДД"), supplierId: z.string().optional().describe("uuid"), q: z.string().optional(), limit: z.number().int().min(1).max(2000).optional() },
    run: (c, a) => c.get("/order-history", { from: str(a.from), to: str(a.to), supplierId: optUid(a.supplierId, "supplierId"), q: str(a.q), limit: num(a.limit) }),
  }),
  read({
    name: "market_signals", path: "/market-signals",
    description: "Сигналы рынка: закончился у всех, заканчивается, не продаётся давно.",
    shape: {},
    run: (c) => c.get("/market-signals"),
  }),
  read({
    name: "tester_over", path: "/products/tester-over",
    description: "Тестеры дороже флакона: цена тестера, флакон, потолок и что сделала автоцена.",
    shape: {},
    run: (c) => c.get("/products/tester-over"),
  }),
  read({
    name: "price_templates", path: "/price-templates",
    description: "Свои прайсы для клиентов: настройки, рассылка, автоотправка, последняя отправка.",
    shape: {},
    run: (c) => c.get("/price-templates"),
  }),
  read({
    name: "returns", path: "/returns",
    description: "Возвраты.",
    shape: {},
    run: (c) => c.get("/returns"),
  }),
  read({
    name: "review_queue", path: "/ai/review",
    description: "Строки, по которым ты спросил оператора (ask_operator): причина, твои варианты с проверкой сервера, статус. status: open — ждут, resolved — решены.",
    shape: { status: z.enum(["open", "resolved"]).optional() },
    run: (c, a) => c.get("/ai/review", { status: a.status === "resolved" ? "resolved" : "open" }),
  }),

  // ---------- изменения (только через проверку) ----------
  {
    name: "check_matches", method: "POST", path: "/ai/match-plans",
    description: "Проверка на сухую, ничего не меняет. Отдай пачку решений (не больше 100): строка → товар (productId), или ignore: true — скрыть строку (не наш товар). "
      + "Коннектор откажет, если строку не смотрели через offer_context, если товар не из её кандидатов (кроме найденного через search_offers с reason, начинающимся с «поиск:»), если уверенность ниже 0,9 — такие строки отдай через ask_operator. "
      + "Сервер проверит каждую пару (ok/warn/block) и сохранит план. Покажи оператору сводку ok/warn/block с примерами и причинами, применять — только apply_match_plan после его «да». Привязать строку можно только так. "
      + WRITE_REMIND,
    shape: {
      items: z.array(z.object({
        offerId: z.string().describe("id строки прайса — та, что смотрели через offer_context"),
        productId: z.string().nullable().optional().describe("id товара номенклатуры из кандидатов offer_context. Без товара нужен ignore: true; снять привязку через план нельзя — это делает оператор в интерфейсе"),
        ignore: z.boolean().optional().describe("true — скрыть строку (не наш товар)"),
        confidence: z.number().min(0).max(1).describe("Твоя уверенность 0..1; ниже 0,9 — не сюда, а в ask_operator"),
        reason: z.string().min(1).max(500).describe("Почему это тот же товар: бренд, аромат, концентрация, объём, вид. Товар из search_offers — начни с «поиск:»"),
      })).min(1).max(MAX_PLAN),
    },
    run: async (c, a, s) => {
      const bad = guardPlan(a.items, s);
      if (bad) throw new Error(bad);
      const out = await c.post("/ai/match-plans", { items: a.items }) as { planId?: unknown; items?: Array<{ offerId?: unknown; verdict?: unknown }> };
      const planId = String(out.planId ?? "").toLowerCase();
      if (UUID_RE.test(planId)) {
        s.plans.set(planId, new Set((Array.isArray(out.items) ? out.items : []).filter((x) => x?.verdict === "warn").map((x) => String(x.offerId ?? "").toLowerCase())));
      }
      return out;
    },
  },
  {
    name: "apply_match_plan", method: "POST", path: "/ai/match-plans/:id/apply",
    description: "Применить план из check_matches — только после того, как оператор ответил «да» на показанную ему сводку. planId — только из ответа check_matches в этой сессии. "
      + "Строки ok применяются всегда, block — никогда, warn — только перечисленные в include (offerId warn-строк этого плана, которые оператор отдельно одобрил). План применяется один раз. "
      + WRITE_REMIND,
    shape: { planId: z.string().describe("planId из ответа check_matches"), include: z.array(z.string()).max(MAX_PLAN).optional().describe("offerId warn-строк этого плана, которые оператор разрешил") },
    run: async (c, a, s) => {
      const bad = guardApply(a, s);
      if (bad) throw new Error(bad);
      const planId = uid(a.planId, "planId");
      const include = Array.isArray(a.include) ? a.include.map((x) => String(x).trim().toLowerCase()) : undefined;
      const out = await c.post(`/ai/match-plans/${planId}/apply`, include ? { include } : {});
      s.plans.delete(planId);
      return out;
    },
  },
  {
    name: "ask_operator", method: "POST", path: "/ai/review",
    description: "Не уверен, что это за товар (объём, тестер, набор, концентрация, бренд, цена)? Не угадывай — отдай строку оператору: причина (какой пункт проверочного списка не сошёлся) и до 10 вариантов товара с пояснением. Строка уйдёт из твоей очереди и будет ждать человека во вкладке «Claude не уверен». "
      + WRITE_REMIND,
    shape: {
      offerId: z.string().describe("id строки прайса"), reason: z.string().min(1).max(1000).describe("Что непонятно"),
      suggestions: z.array(z.object({ productId: z.string(), note: z.string().max(300).optional() })).max(10).optional().describe("До 10 вариантов товара"),
    },
    run: async (c, a) => {
      const offerId = uid(a.offerId, "offerId");
      const suggestions = Array.isArray(a.suggestions)
        ? (a.suggestions as Array<{ productId?: unknown; note?: unknown }>).map((x) => ({ productId: uid(x?.productId, "productId"), ...(x?.note !== undefined ? { note: x.note } : {}) }))
        : undefined;
      return c.post("/ai/review", { offerId, reason: a.reason, ...(suggestions ? { suggestions } : {}) });
    },
  },
  {
    name: "set_matching_rules", method: "PUT", path: "/ai/rules",
    description: "Записать правила сопоставления кабинета (весь текст целиком, до 20 000 знаков) — только когда оператор прямо попросил их поменять. Прочитай текущие, покажи ему новый текст и запиши после «да». "
      + WRITE_REMIND,
    shape: { rules: z.string().max(20000).describe("Новый текст правил целиком") },
    run: (c, a) => c.put("/ai/rules", { rules: String(a.rules ?? "") }),
  },

  // ---------- опасные: только с confirm: "да" ----------
  {
    name: "send_supplier_order", method: "POST", path: "/supplier-orders/:id/send", dangerous: true,
    description: `Отправить заказ поставщику письмом. method: file — в файле поставщика, xlsx — «Заказ.xlsx», body — в теле письма. ${DANGER} ${REMIND}`,
    shape: {
      orderId: id("id заказа (из supplier_orders)"),
      method: z.enum(["file", "xlsx", "body"]).describe("Как отправить"),
      accountId: z.string().optional().describe("id почтового ящика (uuid); без него — ящик отправки кабинета"),
      to: z.string().optional().describe("Кому; без него — e-mail поставщика"),
      confirm,
    },
    run: async (c, a) => {
      const orderId = uid(a.orderId, "orderId");
      const accountId = optUid(a.accountId, "accountId");
      return c.post(`/supplier-orders/${orderId}/send`, { ...pick(a, ["method", "to"]), ...(accountId ? { accountId } : {}) });
    },
  },
  {
    name: "send_price_list", method: "POST", path: "/price-templates/:id/refresh-send", dangerous: true,
    description: `Обновить прайс для клиентов и разослать его по списку рассылки. Без ящика, списка и темы берутся прошлые настройки этого прайса. ${DANGER} ${REMIND}`,
    shape: {
      templateId: id("id прайса для клиентов (шаблона)"),
      accountId: z.string().optional().describe("id почтового ящика (uuid)"), sendListId: z.string().optional().describe("id списка рассылки (uuid)"),
      subject: z.string().max(300).optional().describe("Тема письма"), text: z.string().max(5000).optional().describe("Текст письма"),
      confirm,
    },
    run: async (c, a) => {
      const templateId = uid(a.templateId, "templateId");
      const accountId = optUid(a.accountId, "accountId");
      const sendListId = optUid(a.sendListId, "sendListId");
      return c.post(`/price-templates/${templateId}/refresh-send`, { ...pick(a, ["subject", "text"]), ...(accountId ? { accountId } : {}), ...(sendListId ? { sendListId } : {}) });
    },
  },
  {
    name: "decide_held_letter", method: "POST", path: "/mail/updates/held/:id/:action", dangerous: true,
    description: `Решить письмо, которое ждёт решения: accept — загрузить как прайс (заменит текущий прайс поставщика), skip — пропустить. Сначала price_update_checklist и letter_preview. ${DANGER_WRITE} ${REMIND}`,
    shape: { letterId: z.string().describe("id письма со статусом «ждёт решения»"), action: z.enum(["accept", "skip"]), confirm },
    run: async (c, a) => {
      if (a.action !== "accept" && a.action !== "skip") throw new Error("action: accept или skip");
      return c.post(`/mail/updates/held/${letterId(a.letterId)}/${a.action}`, {});
    },
  },
];

/**
 * Опасные инструменты без confirm: "да" не ходят на сервер вовсе. run всегда async (неверный id — отклонённый промис).
 * Без переданной сессии берётся пустая — тогда check_matches и apply_match_plan откажут (безопасно по умолчанию).
 */
export const TOOL_DEFS: ToolDef[] = DEFS.map((t) => ({
  ...t,
  run: async (c: Client, a: Args, s: Session = newSession()) => (t.dangerous && a.confirm !== "да" ? CONFIRM_TEXT : t.run(c, a, s)),
}));

/** Регистрирует все инструменты и подсказку match_prices; ошибки (сервера и проверок коннектора) уходят как isError с русским текстом. */
/** onCall: the remote connector writes every call to its journal (tool, result, time) — never the arguments' secrets. */
export type ToolHooks = { onCall?(tool: string, ok: boolean, ms: number, error?: string): void };
export function registerTools(server: McpServer, client: Client, session: Session = newSession(), hooks: ToolHooks = {}) {
  for (const t of TOOL_DEFS) {
    server.registerTool(t.name, {
      description: t.description,
      inputSchema: t.shape,
      annotations: { readOnlyHint: t.method === "GET", destructiveHint: !!t.dangerous, openWorldHint: !!t.dangerous },
    }, async (args: Args) => {
      const started = Date.now();
      try {
        const out = await t.run(client, args ?? {}, session);
        hooks.onCall?.(t.name, true, Date.now() - started);
        return { content: [{ type: "text" as const, text: typeof out === "string" ? out : JSON.stringify(out, null, 1) }] };
      } catch (e) {
        hooks.onCall?.(t.name, false, Date.now() - started, (e as Error).message);
        return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true };
      }
    });
  }
  server.registerPrompt("match_prices", { description: "Сопоставить новые строки прайсов по правилам кабинета — строгий порядок с проверкой и подтверждением оператора" }, async () => {
    let rules = "";
    try { rules = ((await client.get("/ai/rules")) as { rules?: string }).rules ?? ""; } catch (e) { rules = `(не удалось прочитать: ${(e as Error).message} — вызови get_matching_rules)`; }
    return { messages: [{ role: "user" as const, content: { type: "text" as const, text: MATCH_PROMPT(rules) } }] };
  });
  server.registerPrompt("price-updates", { description: "Проверить обновление прайсов по почте: что загрузилось, что ждёт решения (с рекомендацией), ошибки" }, async () => ({
    messages: [{ role: "user" as const, content: { type: "text" as const, text: PRICE_UPDATES_PROMPT } }],
  }));
  return session;
}
