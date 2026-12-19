import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "../src/client";
import { CONFIRM_TEXT, newSession, registerTools, TOOL_DEFS, type Session } from "../src/tools";

const TOKEN = "spk_" + "a".repeat(48);
const calls: Array<{ method: string; url: string; body?: unknown; auth?: string }> = [];
let reply: { status: number; body: unknown } = { status: 200, body: { ok: true, items: [] } };
/** answers by path first (for multi-step flows), then the default reply */
let byPath: Array<[RegExp, unknown]> = [];
const fake = async (url: string, init?: RequestInit) => {
  calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: (init?.headers as Record<string, string> | undefined)?.authorization });
  const hit = byPath.find(([re]) => re.test(url));
  return new Response(JSON.stringify(hit ? hit[1] : reply.body), { status: hit ? 200 : reply.status, headers: { "content-type": "application/json" } });
};
const WS = "00000000-0000-4000-8000-0000000000aa";
const client = createClient({ url: "https://sp.test/", token: TOKEN, workspace: WS, fetch: fake as typeof fetch });
const B = `https://sp.test/w/${WS}`;
let s: Session = newSession();
const tool = (name: string) => { const t = TOOL_DEFS.find((x) => x.name === name); if (!t) throw new Error(`нет инструмента ${name}`); return t; };
const OFFER = "00000000-0000-0000-0000-000000000001";
const PRODUCT = "00000000-0000-0000-0000-000000000002";
const PLAN = "00000000-0000-0000-0000-000000000003";
const PLAN_TOOLS = ["check_matches", "apply_match_plan", "ask_operator", "set_matching_rules"];

beforeEach(() => { calls.length = 0; reply = { status: 200, body: { ok: true, items: [] } }; byPath = []; s = newSession(); });

describe("client", () => {
  it("sends the bearer token to /w/:wid and the query without empty values", async () => {
    await client.get("/ai/queue", { limit: 10, after: undefined });
    expect(calls[0]).toMatchObject({ method: "GET", url: `${B}/ai/queue?limit=10`, auth: `Bearer ${TOKEN}` });
  });
  it("throws the server's Russian error", async () => {
    reply = { status: 403, body: { error: "Токену не хватает прав" } };
    await expect(client.get("/suppliers")).rejects.toThrow("Токену не хватает прав");
  });
  it("a non-JSON error says the status and never the token", async () => {
    const c = createClient({ url: "https://sp.test", token: TOKEN, workspace: WS, fetch: (async () => new Response("<html>bad gateway</html>", { status: 502 })) as typeof fetch });
    const e = await c.get("/suppliers").catch((x: Error) => x);
    expect(String(e)).toMatch(/502/);
    expect(String(e)).not.toContain(TOKEN);
  });
});

describe("mcp tools", () => {
  it("bind goes through a plan, never straight to /match", async () => {
    byPath = [[/\/context$/, { offer: { id: OFFER }, candidates: [{ productId: PRODUCT }] }]];
    await tool("offer_context").run(client, { offerId: OFFER }, s);
    await tool("check_matches").run(client, { items: [{ offerId: OFFER, productId: PRODUCT, confidence: 0.95, reason: "тот же" }] }, s);
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${B}/ai/match-plans`, body: { items: [{ offerId: OFFER, productId: PRODUCT, confidence: 0.95, reason: "тот же" }] } });
    expect(TOOL_DEFS.some((t) => /\/match$/.test(t.path ?? ""))).toBe(false);
  });
  it("apply_match_plan posts include (warn rows of a plan from this session) to the plan", async () => {
    s.plans.set(PLAN, new Set([OFFER]));
    await tool("apply_match_plan").run(client, { planId: PLAN, include: [OFFER] }, s);
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${B}/ai/match-plans/${PLAN}/apply`, body: { include: [OFFER] } });
    expect(s.plans.has(PLAN)).toBe(false);
  });
  it("send tools are marked dangerous and need confirm: \"да\"", async () => {
    const send = tool("send_supplier_order");
    expect(send.dangerous).toBe(true);
    const r = await send.run(client, { orderId: "x", method: "file" });
    expect(String(r)).toMatch(/подтверж/i);
    expect(String(r)).toBe(CONFIRM_TEXT);
  });
  it("every non-GET tool except plan/review/rules is dangerous", () => {
    for (const t of TOOL_DEFS) {
      if (t.method !== "GET" && !PLAN_TOOLS.includes(t.name)) expect(t.dangerous, t.name).toBe(true);
      if (t.dangerous) expect(t.shape.confirm, t.name).toBeDefined();
    }
    expect(TOOL_DEFS.filter((t) => t.dangerous).map((t) => t.name).sort()).toEqual(["decide_held_letter", "send_price_list", "send_supplier_order"]);
  });
  it("a dangerous tool without confirm (or with a wrong one) makes no HTTP call", async () => {
    for (const t of TOOL_DEFS.filter((x) => x.dangerous)) {
      await t.run(client, { orderId: OFFER, templateId: OFFER, letterId: OFFER, action: "skip", method: "file" });
      await t.run(client, { orderId: OFFER, templateId: OFFER, letterId: OFFER, action: "skip", method: "file", confirm: "yes" });
    }
    expect(calls).toHaveLength(0);
  });
  it("with confirm: \"да\" the order is sent with the chosen method", async () => {
    await tool("send_supplier_order").run(client, { orderId: OFFER, method: "xlsx", confirm: "да" });
    expect(calls).toEqual([{ method: "POST", url: `${B}/supplier-orders/${OFFER}/send`, body: { method: "xlsx" }, auth: `Bearer ${TOKEN}` }]);
    await tool("send_price_list").run(client, { templateId: OFFER, subject: "Прайс", confirm: "да" });
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${B}/price-templates/${OFFER}/refresh-send`, body: { subject: "Прайс" } });
  });
  it("ids cannot walk out of their path", async () => {
    await expect(tool("offer_context").run(client, { offerId: "../offers/x/match" })).rejects.toThrow();
    await expect(tool("supplier_details").run(client, { supplierId: ".." })).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
  it("every description is Russian; reads remind the rules, plan/review/rules tools say «сначала get_matching_rules и offer_context»", () => {
    for (const t of TOOL_DEFS) {
      expect(t.description, t.name).toMatch(/[а-яё]/i);
      if (PLAN_TOOLS.includes(t.name)) expect(t.description, t.name).toContain("сначала get_matching_rules и offer_context");
      else if (t.name !== "get_matching_rules" && !t.local) expect(t.description, t.name).toContain("сначала прочитай get_matching_rules");
    }
  });
  it("read tools hit the verified routes", async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["get_matching_rules", {}, "/ai/rules"],
      ["list_unmatched", { limit: 5 }, "/ai/queue?limit=5"],
      ["offer_context", { offerId: OFFER }, `/ai/offers/${OFFER}/context`],
      ["search_offers", { q: "chanel 100" }, "/search?q=chanel+100&limit=100"],
      ["search_offers", { q: "dior", limit: 500 }, "/search?q=dior&limit=200"],
      ["list_suppliers", {}, "/suppliers"],
      ["supplier_details", { supplierId: OFFER }, `/suppliers/${OFFER}`],
      ["list_price_lists", {}, "/price-lists"],
      ["price_list_rows", { priceListId: OFFER, view: "unmatched" }, `/price-lists/${OFFER}/rows?view=unmatched`],
      ["autocart_draft", { q: "dior" }, "/autocart/products?q=dior"],
      ["autocart_draft", { lineId: OFFER }, `/autocart/draft/lines/${OFFER}/alternatives`],
      ["supplier_orders", { status: "open" }, "/supplier-orders?status=open"],
      ["supplier_orders", { orderId: OFFER }, `/supplier-orders/${OFFER}`],
      ["supplier_balances", {}, "/supplier-balances"],
      ["mail_log", {}, "/mail/updates"],
      ["price_updates", {}, "/mail/updates"],
      ["supplier_letters", { supplierId: OFFER }, `/mail/letters?supplierId=${OFFER}`],
      ["letter_preview", { letterId: OFFER }, `/mail/letters/${OFFER}/preview`],
      ["mail_job", {}, "/mail/job"],
      ["review_queue", {}, "/ai/review?status=open"],
      // owner 18.12: read access to everything else
      ["purchase_history", { from: "2026-12-01", to: "2026-12-18" }, "/stock-docs?kind=purchase&from=2026-12-01&to=2026-12-18"],
      ["stock_docs", { kind: "sale", limit: 50 }, "/stock-docs?kind=sale&limit=50"],
      ["stock_doc", { docId: OFFER }, `/stock-docs/${OFFER}`],
      ["mp_items", { accountId: OFFER, offset: 200 }, `/mp/items?accountId=${OFFER}&offset=200`],
      ["mp_accounts", {}, "/mp/accounts"],
      ["mp_overview", {}, "/mp/overview"],
      ["products", { q: "dior", testerOver: true }, "/products?q=dior&testerOver=1"],
      ["product_auto_price", { productId: OFFER }, `/products/${OFFER}/auto-price`],
      ["product_moves", { productId: OFFER }, `/products/${OFFER}/moves`],
      ["stock", { q: "dior" }, "/stock?q=dior"],
      ["sales_report", { from: "2026-12-01" }, "/reports/product-sales?from=2026-12-01"],
      ["wholesale_report", { from: "2026-12-01" }, "/reports/wholesale?from=2026-12-01"],
      ["turnover_report", { to: "2026-12-18" }, "/reports/turnover?to=2026-12-18"],
      ["finance", { from: "2026-12-01" }, "/finance?from=2026-12-01"],
      ["payments", { role: "supplier" }, "/payments?role=supplier"],
      ["expenses", {}, "/expenses"],
      ["contragents", { q: "сорин" }, "/contragents?q=%D1%81%D0%BE%D1%80%D0%B8%D0%BD"],
      ["contragent_ledger", { contragentId: OFFER }, `/contragents/${OFFER}/ledger`],
      ["clients", {}, "/clients"],
      ["client_orders", { tab: "new" }, "/client-orders?tab=new"],
      ["wholesale_orders", {}, "/wholesale-orders"],
      ["order_history", { limit: 10 }, "/order-history?limit=10"],
      ["market_signals", {}, "/market-signals"],
      ["tester_over", {}, "/products/tester-over"],
      ["price_templates", {}, "/price-templates"],
      ["returns", {}, "/returns"],
    ];
    for (const [name, args, path] of cases) {
      await tool(name).run(client, args);
      expect(calls.at(-1), name).toMatchObject({ method: "GET", url: `${B}${path}` });
    }
    for (const t of TOOL_DEFS.filter((x) => x.method === "GET" && !x.local)) expect(cases.some(([n]) => n === t.name), t.name).toBe(true);
  });
  it("price update tools: read ones call the right routes; the decision needs «да»", async () => {
    const L = "11111111-1111-4111-8111-111111111111", S = "22222222-2222-4222-8222-222222222222";
    await tool("supplier_letters").run(client, { supplierId: S, since: "2026-11-21" });
    expect(calls.at(-1)).toMatchObject({ method: "GET", url: `${B}/mail/letters?supplierId=${S}&since=2026-11-21` });
    await tool("letter_preview").run(client, { letterId: L });
    expect(calls.at(-1)).toMatchObject({ method: "GET", url: `${B}/mail/letters/${L}/preview` });
    // real letter ids are numeric, and the file part rides along
    await tool("letter_preview").run(client, { letterId: "4821", part: "2" });
    expect(calls.at(-1)).toMatchObject({ method: "GET", url: `${B}/mail/letters/4821/preview?part=2` });
    await tool("price_updates").run(client, { since: "2026-11-21" });
    expect(calls.at(-1)).toMatchObject({ method: "GET", url: `${B}/mail/updates?since=2026-11-21` });
    await tool("mail_job").run(client, {});
    expect(calls.at(-1)).toMatchObject({ method: "GET", url: `${B}/mail/job` });
    const n = calls.length;
    expect(await tool("decide_held_letter").run(client, { letterId: L, action: "accept" })).toBe(CONFIRM_TEXT);
    expect(calls).toHaveLength(n);
    await tool("decide_held_letter").run(client, { letterId: "4821", action: "skip", confirm: "да" });
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${B}/mail/updates/held/4821/skip`, body: {} });
    await expect(tool("letter_preview").run(client, { letterId: "../x" })).rejects.toThrow();
    await expect(tool("decide_held_letter").run(client, { letterId: "../x", action: "skip", confirm: "да" })).rejects.toThrow();
    await expect(tool("decide_held_letter").run(client, { letterId: L, action: "delete", confirm: "да" })).rejects.toThrow();
    expect(tool("decide_held_letter").dangerous).toBe(true);
    expect(tool("price_update_checklist").local).toBe(true);
    expect(JSON.stringify(await tool("price_update_checklist").run(client, {}))).toContain("usedSheets");
    // final review I-5: the preview now carries the order verdict; the checklist tells Claude to read it
    expect(JSON.stringify(await tool("price_update_checklist").run(client, {}))).toContain("orderFile");
  });
  it("set_matching_rules and ask_operator", async () => {
    await tool("set_matching_rules").run(client, { rules: "тестер ≠ флакон" });
    expect(calls.at(-1)).toMatchObject({ method: "PUT", url: `${B}/ai/rules`, body: { rules: "тестер ≠ флакон" } });
    await tool("ask_operator").run(client, { offerId: OFFER, reason: "не понятен объём", suggestions: [{ productId: PRODUCT, note: "50 мл?" }] });
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: `${B}/ai/review`, body: { offerId: OFFER, reason: "не понятен объём", suggestions: [{ productId: PRODUCT, note: "50 мл?" }] } });
  });
});

describe("over MCP", () => {
  const connect = async () => {
    const server = new McpServer({ name: "seeparfum", version: "test" });
    registerTools(server, client);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new McpClient({ name: "t", version: "1" });
    await Promise.all([server.connect(a), c.connect(b)]);
    return c;
  };
  it("lists every tool and the match_prices prompt", async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOL_DEFS.map((t) => t.name).sort());
    const { prompts } = await c.listPrompts();
    expect(prompts.map((p) => p.name)).toContain("match_prices");
    expect(prompts.map((p) => p.name)).toContain("price-updates");
  });
  it("a server 403 becomes isError with the server's text", async () => {
    const c = await connect();
    reply = { status: 403, body: { error: "Для отправки нужен доступ «отправка»" } };
    const r = await c.callTool({ name: "send_supplier_order", arguments: { orderId: OFFER, method: "file", confirm: "да" } });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.content)).toContain("Для отправки нужен доступ «отправка»");
  });
  it("without confirm the MCP call answers the confirmation text and calls nothing", async () => {
    const c = await connect();
    const r = await c.callTool({ name: "send_price_list", arguments: { templateId: OFFER } });
    expect(JSON.stringify(r.content)).toContain("Нужно явное подтверждение оператора");
    expect(calls).toHaveLength(0);
  });
  it("the prompt carries the cabinet's rules", async () => {
    const c = await connect();
    reply = { status: 200, body: { rules: "тестер — отдельный товар" } };
    const p = await c.getPrompt({ name: "match_prices" });
    expect(JSON.stringify(p.messages)).toContain("тестер — отдельный товар");
  });
});

describe("tool texts match the server (final review M4)", () => {
  // descriptions of arguments live in zod metadata; the source text is what Claude is shown
  const src = readFileSync(new URL("../src/tools.ts", import.meta.url), "utf8");
  it("never promises unbinding through the plan (the server blocks a row without a product)", () => {
    expect(src).not.toMatch(/null — снять привязку/);
    expect(src).toMatch(/снять привязку через план нельзя/);
  });
  it("ask_operator speaks of up to 10 suggestions, as the server allows", () => {
    expect(tool("ask_operator").description).toMatch(/до 10 вариантов/);
    expect(src).not.toMatch(/[Дд]о 3 вариант/);
    expect(src).toMatch(/\.max\(10\)\.optional\(\)\.describe\("До 10 вариантов товара"\)/);
  });
});
