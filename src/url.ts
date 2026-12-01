// Проверка настроек запуска: адрес (https обязателен, http только для localhost), токен и id кабинета. Каждая функция возвращает текст ошибки или null.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkServerUrl(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return "seeparfum-mcp: SEEPARFUM_URL не похож на адрес — он должен начинаться с https:// (например https://crm.example.ru)"; }
  if (u.username || u.password) return "seeparfum-mcp: в SEEPARFUM_URL нельзя указывать логин и пароль (часть до @) — токен ушёл бы на другой сервер. Укажите чистый адрес, например https://crm.example.ru";
  if (u.protocol === "https:") return null;
  if (u.protocol === "http:") {
    if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return null;
    return "seeparfum-mcp: адрес без https запрещён — токен ушёл бы открытым текстом. Используйте https:// (http допустим только для localhost).";
  }
  return "seeparfum-mcp: SEEPARFUM_URL должен начинаться с https:// (например https://crm.example.ru)";
}

export function checkWorkspace(id: string): string | null {
  return UUID_RE.test(id) ? null
    : "seeparfum-mcp: SEEPARFUM_WORKSPACE должен быть id кабинета вида xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx — скопируйте команду заново в SeeParfum («Сотрудники» → «Доступ для Claude»)";
}

export function checkToken(token: string): string | null {
  return /^spk_[A-Za-z0-9]{16,}$/.test(token) ? null
    : "seeparfum-mcp: SEEPARFUM_TOKEN должен начинаться с spk_ — создайте токен в SeeParfum («Сотрудники» → «Доступ для Claude»)";
}

export type Config = { url: string; token: string; workspace: string };
/** Читает и проверяет переменные окружения. Ошибка — по-русски, без значения токена. */
export function readConfig(env: Record<string, string | undefined>): Config | { error: string } {
  const get = (k: string) => env[k]?.trim() ?? "";
  const url = get("SEEPARFUM_URL"), token = get("SEEPARFUM_TOKEN"), workspace = get("SEEPARFUM_WORKSPACE");
  const missing = [["SEEPARFUM_URL", url], ["SEEPARFUM_TOKEN", token], ["SEEPARFUM_WORKSPACE", workspace]].filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return { error: `seeparfum-mcp: не задана переменная ${missing.join(", ")} (нужны SEEPARFUM_URL, SEEPARFUM_TOKEN, SEEPARFUM_WORKSPACE)` };
  const bad = checkServerUrl(url) ?? checkToken(token) ?? checkWorkspace(workspace);
  return bad ? { error: bad } : { url, token, workspace };
}
