import { afterEach, describe, expect, it } from "vitest";
import { decidirRotaChat } from "./chatRapido.js";

const semDocs = () => Promise.resolve(false);

describe("decidirRotaChat", () => {
  afterEach(() => {
    delete process.env.LUNA_CHAT_RAPIDO;
  });

  it("só vai pelo rápido quando o app pede", async () => {
    expect(await decidirRotaChat({ message: "oi" }, semDocs)).toEqual({
      rapido: false,
      motivo: "nao_pedido",
    });
    expect(await decidirRotaChat({ message: "oi", modoRapido: true }, semDocs)).toEqual({
      rapido: true,
      motivo: "conversa",
    });
  });

  it("o servidor pode desligar o caminho rápido", async () => {
    process.env.LUNA_CHAT_RAPIDO = "0";
    expect((await decidirRotaChat({ message: "oi", modoRapido: true }, semDocs)).motivo).toBe(
      "desligado_servidor",
    );
  });

  it("anexo, módulo e pesquisa profunda ficam no caminho completo", async () => {
    const base = { message: "olha isso", modoRapido: true };
    expect((await decidirRotaChat({ ...base, attachments: [{}] }, semDocs)).motivo).toBe("anexo");
    expect((await decidirRotaChat({ ...base, documents: [{}] }, semDocs)).motivo).toBe(
      "documento_anexo",
    );
    expect((await decidirRotaChat({ ...base, moduloFinancas: true }, semDocs)).motivo).toBe(
      "modulo_financas",
    );
    expect((await decidirRotaChat({ ...base, pesquisaProfunda: true }, semDocs)).motivo).toBe(
      "pesquisa_profunda",
    );
  });

  it("pedido de ferramenta no texto cai no caminho completo", async () => {
    const r = await decidirRotaChat(
      { message: "gera uma imagem de um gato astronauta", modoRapido: true },
      semDocs,
    );
    expect(r).toEqual({ rapido: false, motivo: "gerar_imagem" });
  });

  it("edição de documento só pesa quando a conversa tem documento", async () => {
    const pedido = { message: "deixa mais narrativo", modoRapido: true, documentosAtivo: true };
    expect((await decidirRotaChat(pedido, semDocs)).rapido).toBe(true);
    expect(await decidirRotaChat(pedido, () => Promise.resolve(true))).toEqual({
      rapido: false,
      motivo: "edita_documento",
    });
  });
});
