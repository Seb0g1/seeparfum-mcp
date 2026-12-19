export const NOT_JSON = "Сервер SeeParfum ответил не JSON — проверьте SEEPARFUM_URL (нужен адрес программы, а не сайта) или защиту от ботов перед сервером";
/** session: this connector's session id (X-AI-Session) — the server keeps what Claude looked at and its plans per session (03.12). */
export function createClient(o) {
    const f = o.fetch ?? fetch;
    const base = `${new URL(o.url).origin}/w/${encodeURIComponent(o.workspace)}`;
    const call = async (method, path, body, query) => {
        const params = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => [k, String(v)])).toString() : "";
        let r;
        try {
            r = await f(`${base}${path}${params ? `?${params}` : ""}`, {
                method,
                headers: { authorization: `Bearer ${o.token}`, accept: "application/json", ...(o.session ? { "x-ai-session": o.session } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
        }
        catch (e) {
            throw new Error(`Нет связи с сервером SeeParfum: ${e.message}`);
        }
        const text = await r.text().catch(() => "");
        let data;
        let parsed = true;
        try {
            data = text ? JSON.parse(text) : undefined;
        }
        catch {
            parsed = false;
        }
        if (!r.ok) {
            const error = parsed && data && typeof data === "object" ? data.error : undefined;
            throw new Error(typeof error === "string" && error ? error : `Сервер SeeParfum ответил ${r.status}`);
        }
        // 204 — пустой ответ без тела; любой другой 2xx обязан быть JSON (HTML от прокси или проверки на бота — не успех)
        if (r.status === 204)
            return {};
        if (!parsed || data === undefined || data === null || typeof data !== "object")
            throw new Error(NOT_JSON);
        return data;
    };
    return {
        get: (p, q) => call("GET", p, undefined, q),
        post: (p, b) => call("POST", p, b ?? {}),
        put: (p, b) => call("PUT", p, b),
    };
}
