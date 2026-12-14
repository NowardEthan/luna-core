import { describe, expect, it } from "vitest";

import { escolherProvedorTitulo, limparTituloConversa, promptTitulo } from "./gerarTituloConversa.js";

describe("limparTituloConversa", () => {
  it("aceita título limpo", () => {
    expect(limparTituloConversa("Receita de bolo")).toBe("Receita de bolo");
  });

  it("tira prefixo e aspas", () => {
    expect(limparTituloConversa('Título: "Viagem a Lisboa"')).toBe("Viagem a Lisboa");
  });

  it("corta a 6 palavras / 40 chars", () => {
    const longo =
      "Uma conversa muito longa sobre vários assuntos diferentes e mais ainda";
    const limpo = limparTituloConversa(longo);
    expect(limpo).not.toBeNull();
    expect(limpo!.split(/\s+/).length).toBeLessThanOrEqual(6);
    expect(limpo!.length).toBeLessThanOrEqual(40);
  });

  it("rejeita vazio / reticências", () => {
    expect(limparTituloConversa("   ")).toBeNull();
    expect(limparTituloConversa("…")).toBeNull();
  });
});

describe("escolherProvedorTitulo", () => {
  it("usa OpenRouter quando não há Groq (produção)", () => {
    const p = escolherProvedorTitulo({ OPENROUTER_API_KEY: "x" } as NodeJS.ProcessEnv);
    expect(p?.nome).toBe("openrouter");
    expect(p?.model).toBe("anthropic/claude-haiku-5.5");
  });

  it("respeita LUNA_TITULO_MODELO", () => {
    const p = escolherProvedorTitulo({ OPENROUTER_API_KEY: "x", LUNA_TITULO_MODELO: "m/y" } as NodeJS.ProcessEnv);
    expect(p?.model).toBe("m/y");
  });

  it("sem chave nenhuma → null", () => {
    expect(escolherProvedorTitulo({} as NodeJS.ProcessEnv)).toBeNull();
  });
});

describe("promptTitulo", () => {
  it("sem título atual não pede pra manter", () => {
    expect(promptTitulo()).not.toContain("título atual");
    expect(promptTitulo("Nova conversa")).not.toContain("título atual");
  });

  it("com título atual deixa a Luna manter ou trocar", () => {
    const p = promptTitulo("Planejar a semana");
    expect(p).toContain('"Planejar a semana"');
    expect(p).toContain("exatamente com ele");
  });
});
