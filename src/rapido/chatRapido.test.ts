import { describe, expect, it } from "vitest";
import {
  MAX_CHARS_TURNO_RAPIDO,
  avaliarRotaRapida,
  montarMensagensRapido,
  recortarHistoricoRapido,
} from "./chatRapido.js";

describe("avaliarRotaRapida", () => {
  it("papo casual vai pelo caminho rápido", () => {
    for (const msg of ["oi", "oi Luna, tudo bem?", "kkk que isso", "tô cansado hoje", "bom dia!"]) {
      expect(avaliarRotaRapida(msg)).toEqual({ rapido: true, motivo: null });
    }
  });

  it("pedido com sinal de ferramenta vai pelo caminho completo", () => {
    expect(avaliarRotaRapida("olha esse link https://exemplo.com").motivo).toBe("url");
    expect(avaliarRotaRapida("gastei 50 reais no mercado").rapido).toBe(false);
    expect(avaliarRotaRapida("gera uma imagem de um gato astronauta").motivo).toBe("gerar_imagem");
    expect(avaliarRotaRapida("cria um documento com o roteiro da viagem").motivo).toBe(
      "pede_documento",
    );
  });

  it("edição de documento só conta quando a conversa já tem documento", () => {
    const msg = "deixa mais narrativo";
    expect(avaliarRotaRapida(msg).rapido).toBe(true);
    expect(avaliarRotaRapida(msg, { conversaTemDocumentos: true })).toEqual({
      rapido: false,
      motivo: "edita_documento",
    });
  });
});

describe("recortarHistoricoRapido", () => {
  it("mantém os turnos mais recentes dentro do teto", () => {
    const historico = Array.from({ length: 10 }, (_, i) => ({
      papel: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      conteudo: `msg-${i}-${"x".repeat(90)}`,
    }));
    const recorte = recortarHistoricoRapido(historico, 450);
    expect(recorte.length).toBeLessThan(historico.length);
    expect(recorte.at(-1)?.conteudo.startsWith("msg-9")).toBe(true);
    expect(recorte[0]?.papel).toBe("user");
  });

  it("corta mensagem gigante e descarta vazias", () => {
    const recorte = recortarHistoricoRapido([
      { papel: "user", conteudo: "y".repeat(MAX_CHARS_TURNO_RAPIDO * 2) },
      { papel: "assistant", conteudo: "   " },
    ]);
    expect(recorte).toHaveLength(1);
    expect(recorte[0]!.conteudo.length).toBe(MAX_CHARS_TURNO_RAPIDO + 1);
  });
});

describe("montarMensagensRapido", () => {
  it("monta system com voz, relógio e memória, seguido do histórico e da mensagem", () => {
    const msgs = montarMensagensRapido({
      mensagem: "e aí, lembra do que te falei?",
      historico: [
        { papel: "user", conteudo: "oi" },
        { papel: "assistant", conteudo: "oii kk" },
      ],
      memoriaOutrasConversas: ["Ele contou que vai viajar pra Curitiba em janeiro."],
      fatosSessao: ["Gosta de café sem açúcar."],
      resumoAnterior: "Conversaram sobre o app novo.",
      timeZone: "America/Sao_Paulo",
      agora: new Date("2026-12-14T12:00:00Z"),
    });

    expect(msgs[0]!.papel).toBe("system");
    expect(msgs[0]!.conteudo).toContain("Você é a Luna");
    expect(msgs[0]!.conteudo).toContain("Agora é");
    expect(msgs[0]!.conteudo).toContain("Curitiba");
    expect(msgs[0]!.conteudo).toContain("café sem açúcar");
    expect(msgs[0]!.conteudo).toContain("app novo");
    expect(msgs[0]!.conteudo).toContain("sem ferramentas");
    expect(msgs.slice(1).map((m) => m.papel)).toEqual(["user", "assistant", "user"]);
    expect(msgs.at(-1)!.conteudo).toBe("e aí, lembra do que te falei?");
  });
});
