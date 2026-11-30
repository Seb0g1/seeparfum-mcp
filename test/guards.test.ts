import { beforeEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient, NOT_JSON } from "../src/client";
import { CHECKLIST, MATCH_PROMPT } from "../src/checklist";
import { guardPlan, newSession, registerTools, TOOL_DEFS, type Session } from "../src/tools";

const TOKEN = "spk_" + "0".repeat(48);
const WS = "11111111-2222-4333-8444-555555555555";
const OFFER = "aaaaaaaa-0000-4000-8000-000000000001";
const OFFER2 = "aaaaaaaa-0000-4000-8000-000000000002";
const CAND = "bbbbbbbb-0000-4000-8000-000000000001";
const FOUND = "bbbbbbbb-0000-4000-8000-000000000002";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000003";
const PLAN = "cccccccc-0000-4000-8000-000000000001";

const calls: Array<{ method: string; url: string; body?: unknown }> = [];
const fake = async (url: string, init?: RequestInit) => {
  calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  let body: unknown = { ok: true };
  if (url.endsWith("/context")) body = { offer: { id: OFFER }, candidates: [{ productId: CAND }] };
  else if (url.includes("/search")) body = { rows: [{ offerId: OFFER2, productId: FOUND }, { offerId: OFFER2, productId: null }] };
  else if (url.endsWith("/ai/match-plans")) body = { planId: PLAN, summary: { ok: 1, warn: 1, block: 0 }, items: [{ offerId: OFFER, verdict: "ok" }, { offerId: OFFER2, verdict: "warn" }] };
  else if (url.endsWith("/apply")) body = { applied: 1, skipped: [] };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};
const client = createClient({ url: "https://sp.test", token: TOKEN, workspace: WS, fetch: fake as typeof fetch });
const tool = (name: string) => TOOL_DEFS.find((x) => x.name === name)!;
const item = (o: Record<string, unknown> = {}) => ({ offerId: OFFER, productId: CAND, confidence: 0.95, reason: "тот же аромат, EDP 100 мл", ...o });
let s: Session;
const look = async (...ids: string[]) => { for (const id of ids) await tool("offer_context").run(client, { offerId: id }, s); };
const plan = (items: unknown[]) => tool("check_matches").run(client, { items }, s);
const posts = () => calls.filter((c) => c.method === "POST");

beforeEach(() => { calls.length = 0; s = newSession(); });

describe("check_matches: только просмотренные строки и показанные товары", () => {
  it("refuses a row not inspected with offer_context — no HTTP call", async () => {
    await expect(plan([item()])).rejects.toThrow(/offer_context/);
    expect(calls).toHaveLength(0);
  });
  it("refuses a product that is not among the context's candidates", async () => {
    await look(OFFER);
    await expect(plan([item({ productId: OTHER })])).rejects.toThrow(/не встречался/);
    expect(posts()).toHaveLength(0);
  });
  it("a product from search_offers needs a reason starting with «поиск:»", async () => {
    await look(OFFER);
    await tool("search_offers").run(client, { q: "chanel" }, s);
    await expect(plan([item({ productId: FOUND })])).rejects.toThrow(/«поиск:»/);
    expect(posts()).toHaveLength(0);
    await plan([item({ productId: FOUND, reason: "поиск: тот же аромат и объём" })]);
    expect(posts()).toHaveLength(1);
  });
  it("«поиск:» does not let through a product nobody showed", async () => {
    await look(OFFER);
    await expect(plan([item({ productId: OTHER, reason: "поиск: уверен" })])).rejects.toThrow(/id не придумывать/);
  });
  it("refuses confidence below 0.9 with the ask_operator hint", async () => {
    await look(OFFER);
    await expect(plan([item({ confidence: 0.85 })])).rejects.toThrow("отправьте строку оператору через ask_operator");
    await expect(plan([item({ ignore: true, productId: null, confidence: 0.5 })])).rejects.toThrow(/ask_operator/);
    expect(posts()).toHaveLength(0);
  });
  it("refuses more than 100 items", async () => {
    const many = Array.from({ length: 101 }, (_, n) => item({ offerId: `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}` }));
    await expect(plan(many)).rejects.toThrow(/не больше 100/i);
    expect(calls).toHaveLength(0);
  });
  it("one bad row stops the whole batch; duplicates and missing product are refused", async () => {
    await look(OFFER, OFFER2);
    await expect(plan([item(), item({ offerId: OFFER2, productId: OTHER })])).rejects.toThrow(/№2/);
    expect(guardPlan([item(), item()], s)).toMatch(/повторяется/);
    expect(guardPlan([item({ productId: undefined })], s)).toMatch(/нет productId/);
    expect(guardPlan([item({ offerId: "../x" })], s)).toMatch(/не id строки/);
    expect(posts()).toHaveLength(0);
  });
  it("an inspected row bound to its candidate (or hidden) goes to the server", async () => {
    await look(OFFER, OFFER2);
    await plan([item(), item({ offerId: OFFER2, productId: null, ignore: true, reason: "пробник 2 мл, не наш товар" })]);
    expect(posts()).toHaveLength(1);
    expect(s.plans.get(PLAN)).toEqual(new Set([OFFER2]));
  });
});

describe("apply_match_plan: только план этой сессии", () => {
  it("refuses a made-up planId — no HTTP call", async () => {
    await expect(tool("apply_match_plan").run(client, { planId: PLAN }, s)).rejects.toThrow(/не получен от check_matches/);
    expect(calls).toHaveLength(0);
  });
  it("include only from the plan's warn rows, and a plan is applied once", async () => {
    await look(OFFER, OFFER2);
    await plan([item(), item({ offerId: OFFER2 })]);
    await expect(tool("apply_match_plan").run(client, { planId: PLAN, include: [OFFER] }, s)).rejects.toThrow(/только offerId warn-строк/);
    await tool("apply_match_plan").run(client, { planId: PLAN, include: [OFFER2] }, s);
    expect(calls.at(-1)).toMatchObject({ method: "POST", url: `https://sp.test/w/${WS}/ai/match-plans/${PLAN}/apply`, body: { include: [OFFER2] } });
    await expect(tool("apply_match_plan").run(client, { planId: PLAN }, s)).rejects.toThrow(/уже применён/);
  });
});

describe("ids are uuids where the API expects them", () => {
  it("rejects non-uuid ids before any HTTP call", async () => {
    await expect(tool("offer_context").run(client, { offerId: "123" }, s)).rejects.toThrow(/uuid|xxxxxxxx/);
    await expect(tool("supplier_orders").run(client, { supplierId: "abc" }, s)).rejects.toThrow(/supplierId/);
    await expect(tool("ask_operator").run(client, { offerId: OFFER, reason: "?", suggestions: [{ productId: "x" }] }, s)).rejects.toThrow(/productId/);
    await expect(tool("send_supplier_order").run(client, { orderId: OFFER, method: "file", accountId: "box", confirm: "да" }, s)).rejects.toThrow(/accountId/);
    expect(calls).toHaveLength(0);
  });
});

describe("client: 2xx that is not JSON", () => {
  it("is an error, not success", async () => {
    const c = createClient({ url: "https://sp.test", token: TOKEN, workspace: WS, fetch: (async () => new Response("<html>checking your browser</html>", { status: 200 })) as typeof fetch });
    await expect(c.get("/suppliers")).rejects.toThrow(NOT_JSON);
  });
  it("204 without a body is fine", async () => {
    const c = createClient({ url: "https://sp.test", token: TOKEN, workspace: WS, fetch: (async () => new Response(null, { status: 204 })) as typeof fetch });
    await expect(c.post("/x")).resolves.toEqual({});
  });
});

describe("checklist and prompt", () => {
  it("matching_checklist answers locally with every point", async () => {
    const text = String(await tool("matching_checklist").run(client, {}, s));
    for (const w of ["Бренд", "Линейка", "Концентрация", "Объём", "тестер", "пробник", "отливант", "набор", "миниатюра", "Пол", "медиан"]) expect(text).toContain(w);
    expect(calls).toHaveLength(0);
  });
  it("the prompt is the strict algorithm with the «никогда» list", () => {
    const p = MATCH_PROMPT("тестер отдельно");
    for (const w of ["get_matching_rules", "list_unmatched", "offer_context", "check_matches", "ask_operator", "apply_match_plan", "«да»", "отчёт", "тестер отдельно", "не больше 100"]) expect(p).toContain(w);
    expect(p).toContain(CHECKLIST);
    expect(CHECKLIST).toMatch(/не угадывай объём/);
    expect(CHECKLIST).toMatch(/набор к флакону/);
    expect(CHECKLIST).toMatch(/шифр/);
  });
  it("checklist and prompt say the same about warn rows (fix round 1, m1)", () => {
    const rule = "warn — только после явного «да» оператора на эту строку (через include); иначе ask_operator";
    expect(CHECKLIST).toContain(rule);
    expect(MATCH_PROMPT("").split(rule).length - 1).toBe(2); // the step 8 line plus the embedded checklist
    expect(CHECKLIST).not.toMatch(/warn или block — не привязывай сам/);
  });
});

describe("over MCP the session is shared between calls", () => {
  it("offer_context then check_matches works; a guard refusal is isError in Russian", async () => {
    const server = new McpServer({ name: "seeparfum", version: "test" });
    registerTools(server, client);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new McpClient({ name: "t", version: "1" });
    await Promise.all([server.connect(a), c.connect(b)]);
    const refused = await c.callTool({ name: "check_matches", arguments: { items: [item()] } });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("offer_context");
    await c.callTool({ name: "offer_context", arguments: { offerId: OFFER } });
    const ok = await c.callTool({ name: "check_matches", arguments: { items: [item()] } });
    expect(ok.isError).toBeFalsy();
    expect(JSON.stringify(ok.content)).toContain(PLAN);
    const big = await c.callTool({ name: "check_matches", arguments: { items: Array.from({ length: 101 }, () => item()) } });
    expect(big.isError).toBe(true);
  });
});
