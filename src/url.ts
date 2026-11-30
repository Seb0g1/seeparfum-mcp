// Проверка настроек запуска: адрес (https обязателен, http только для localhost), токен и id кабинета. Каждая функция возвращает текст ошибки или null.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkServerUrl(url: string): string | null {
  if (!/^https?:\/\/[^\s/]+/i.test(url)) return "seeparfum-mcp: SEEPARFUM_URL должен начинаться с https:// (например https://crm.example.ru)";
  if (/^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url))
    return "seeparfum-mcp: адрес без https запрещён — токен ушёл бы открытым текстом. Используйте https:// (http допустим только для localhost).";
  return null;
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
