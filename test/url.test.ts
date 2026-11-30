import { describe, expect, it } from "vitest";
import { checkServerUrl, checkWorkspace, readConfig } from "../src/url";

describe("checkServerUrl", () => {
  it("https проходит", () => expect(checkServerUrl("https://crm.example.ru")).toBeNull());
  it("http на localhost проходит", () => {
    for (const u of ["http://localhost:3000", "http://127.0.0.1:8080/x", "http://[::1]:3000"]) expect(checkServerUrl(u)).toBeNull();
  });
  it("http на чужом хосте отклоняется", () => {
    expect(checkServerUrl("http://crm.example.ru")).toMatch(/https/);
    expect(checkServerUrl("http://localhost.evil.com")).not.toBeNull();
  });
  it("не http(s) отклоняется", () => expect(checkServerUrl("ftp://x")).not.toBeNull());
});

describe("SEEPARFUM_WORKSPACE и запуск", () => {
  const ok = { SEEPARFUM_URL: "https://crm.example.ru", SEEPARFUM_TOKEN: "spk_" + "0".repeat(48), SEEPARFUM_WORKSPACE: "11111111-2222-4333-8444-555555555555" };
  it("id кабинета — только uuid, ошибка по-русски", () => {
    expect(checkWorkspace(ok.SEEPARFUM_WORKSPACE)).toBeNull();
    for (const w of ["w1", "..", "11111111-2222-4333-8444-55555555555", "<id кабинета>"]) expect(checkWorkspace(w)).toMatch(/id кабинета/);
  });
  it("readConfig: всё верно — настройки; иначе русская ошибка без токена", () => {
    expect(readConfig(ok)).toEqual({ url: ok.SEEPARFUM_URL, token: ok.SEEPARFUM_TOKEN, workspace: ok.SEEPARFUM_WORKSPACE });
    const bad = readConfig({ ...ok, SEEPARFUM_WORKSPACE: "w1" });
    expect("error" in bad && bad.error).toMatch(/SEEPARFUM_WORKSPACE/);
    expect(JSON.stringify(bad)).not.toContain(ok.SEEPARFUM_TOKEN);
    expect(readConfig({ ...ok, SEEPARFUM_TOKEN: "" })).toEqual({ error: expect.stringMatching(/не задана переменная SEEPARFUM_TOKEN/) });
    expect(readConfig({ ...ok, SEEPARFUM_TOKEN: "abc" })).toEqual({ error: expect.stringMatching(/spk_/) });
    expect(readConfig({ ...ok, SEEPARFUM_URL: "http://crm.example.ru" })).toEqual({ error: expect.stringMatching(/https/) });
  });
});
