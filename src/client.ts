/** HTTP-клиент к API SeeParfum: все пути — внутри /w/:wid, токен уходит только в заголовке Authorization. */
export type Query = Record<string, string | number | boolean | undefined>;

export const NOT_JSON = "Сервер SeeParfum ответил не JSON — проверьте SEEPARFUM_URL (нужен адрес программы, а не сайта) или защиту от ботов перед сервером";

/** session: this connector's session id (X-AI-Session) — the server keeps what Claude looked at and its plans per session (03.12). */
export function createClient(o: { url: string; token: string; workspace: string; fetch?: typeof fetch; session?: string }) {
  const f = o.fetch ?? fetch;
  const base = `${new URL(o.url).origin}/w/${encodeURIComponent(o.workspace)}`;
  const call = async (method: string, path: string, body?: unknown, query?: Query) => {
    const params = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)])).toString() : "";
    let r: Response;
    try {
      r = await f(`${base}${path}${params ? `?${params}` : ""}`, {
        method,
        headers: { authorization: `Bearer ${o.token}`, accept: "application/json", ...(o.session ? { "x-ai-session": o.session } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new Error(`Нет связи с сервером SeeParfum: ${(e as Error).message}`);
    }
    const text = await r.text().catch(() => "");
    let data: unknown;
    let parsed = true;
    try { data = text ? JSON.parse(text) : undefined; } catch { parsed = false; }
    if (!r.ok) {
      const error = parsed && data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
      throw new Error(typeof error === "string" && error ? error : `Сервер SeeParfum ответил ${r.status}`);
    }
    // 204 — пустой ответ без тела; любой другой 2xx обязан быть JSON (HTML от прокси или проверки на бота — не успех)
    if (r.status === 204) return {};
    if (!parsed || data === undefined || data === null || typeof data !== "object") throw new Error(NOT_JSON);
    return data;
  };
  return {
    get: (p: string, q?: Query) => call("GET", p, undefined, q),
    post: (p: string, b?: unknown) => call("POST", p, b ?? {}),
    put: (p: string, b: unknown) => call("PUT", p, b),
  };
}
export type Client = { get(p: string, q?: Query): Promise<unknown>; post(p: string, b?: unknown): Promise<unknown>; put(p: string, b: unknown): Promise<unknown> };
