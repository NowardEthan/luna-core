/**
 * Chat rápido — a Luna conversando com UMA chamada ao modelo.
 *
 * O pipeline completo (análise, neurônios, gate, verificadores, agente) roda várias chamadas
 * por turno. Isso é ótimo quando a pessoa pede uma ação (finanças, documento, web, imagem),
 * mas é pedágio puro num «oi, tudo bem?». Aqui fica o caminho curto: mesma voz (instrução de
 * sistema + identidade compilada), mesmo grounding (relógio, lugar, interlocutor), mesma
 * memória (histórico da conversa + trechos de outras conversas) — e uma única chamada.
 *
 * Quem decide se o turno pode ir por aqui é `avaliarRotaRapida`: na dúvida, caminho completo.
 */
import { carregarInstrucaoSistema } from "../constitution/carregador.js";
import { gerarBlocoPersonalidade } from "../personalidade/gerarBlocoPersonalidade.js";
import { gerarBlocoTempo } from "../contexto/gerarBlocoTempo.js";
import { gerarBlocoLocalClima, type LocalClima } from "../contexto/gerarBlocoLocalClima.js";
import type { InterlocutorPipeline } from "../interlocutor/esquemaInterlocutor.js";
import type { MensagemChat } from "../providers/tipos.js";
import {
  mensagemContemUrl,
  mensagemPareceLancamentoRapido,
  mensagemPedeFinancas,
  mensagemSugerePesquisaWeb,
} from "../pipeline/detectoresIntencao.js";
import {
  mensagemPareceEdicaoDocumento,
  mensagemPedeDocumento,
  mensagemPedeGerarImagem,
} from "../pipeline/executarPipelineCompleto.js";

export type MotivoCaminhoCompleto =
  | "url"
  | "web"
  | "financas"
  | "lancamento"
  | "gerar_imagem"
  | "pede_documento"
  | "edita_documento";

/**
 * O turno cabe no caminho rápido? Espelha o gate agêntico do pipeline
 * (`decidirGateAgentico`), só que do lado conservador: qualquer sinal de ferramenta
 * manda pro caminho completo. Anexos, pesquisa profunda e módulos são checados por quem
 * chama (eles chegam como flags do request, não no texto).
 */
export function avaliarRotaRapida(
  mensagem: string,
  opcoes: { conversaTemDocumentos?: boolean } = {},
): { rapido: boolean; motivo: MotivoCaminhoCompleto | null } {
  if (mensagemContemUrl(mensagem)) return { rapido: false, motivo: "url" };
  if (mensagemSugerePesquisaWeb(mensagem)) return { rapido: false, motivo: "web" };
  if (mensagemPedeFinancas(mensagem)) return { rapido: false, motivo: "financas" };
  if (mensagemPareceLancamentoRapido(mensagem)) return { rapido: false, motivo: "lancamento" };
  if (mensagemPedeGerarImagem(mensagem)) return { rapido: false, motivo: "gerar_imagem" };
  if (mensagemPedeDocumento(mensagem)) return { rapido: false, motivo: "pede_documento" };
  if (opcoes.conversaTemDocumentos && mensagemPareceEdicaoDocumento(mensagem)) {
    return { rapido: false, motivo: "edita_documento" };
  }
  return { rapido: true, motivo: null };
}

export type TurnoHistoricoRapido = { papel: "user" | "assistant"; conteudo: string };

export type OpcoesMensagensRapido = {
  mensagem: string;
  historico?: TurnoHistoricoRapido[];
  interlocutor?: InterlocutorPipeline;
  /** Quem é o interlocutor / onde a conversa acontece (montado pelo mobile-api). */
  detalheAmbiente?: string;
  timeZone?: string;
  local?: LocalClima;
  /** Trechos de outras conversas do mesmo usuário (recall entre conversas). */
  memoriaOutrasConversas?: string[];
  /** Fatos que o pipeline já anotou nesta conversa (`MemoriaSessao.fatos`). */
  fatosSessao?: string[];
  /** Resumo dos turnos antigos que saíram do buffer (`MemoriaSessao.resumo_rolante`). */
  resumoAnterior?: string;
  agora?: Date;
};

/** Teto de caracteres do histórico mandado ao modelo (o resto cai fora, do mais antigo). */
export const MAX_CHARS_HISTORICO_RAPIDO = 24_000;
/** Teto por mensagem do histórico — um documento colado lá atrás não pode engolir a janela. */
export const MAX_CHARS_TURNO_RAPIDO = 4_000;
/**
 * Teto da identidade: o mesmo do compilador do pipeline (seção «Identidade», 320 tokens ≈
 * 1.280 chars, ver `contexto/compiladorContexto.ts`). Mesma voz nos dois caminhos — e sem
 * mandar os ~10k chars do bloco inteiro a cada mensagem.
 */
export const MAX_CHARS_IDENTIDADE_RAPIDO = 320 * 4;

const NOTA_SEM_FERRAMENTAS =
  "## Nesta conversa\n\n" +
  "Você está no papo direto: sem ferramentas neste turno. Se a pessoa pedir uma ação " +
  "(registrar gasto, criar documento, pesquisar na web, gerar imagem), não finja que fez — " +
  "diga com naturalidade que dá pra fazer e peça pra ela mandar o pedido de novo.";

/** Corta o histórico de trás pra frente até caber no teto. */
export function recortarHistoricoRapido(
  historico: TurnoHistoricoRapido[],
  maxChars = MAX_CHARS_HISTORICO_RAPIDO,
): TurnoHistoricoRapido[] {
  const saida: TurnoHistoricoRapido[] = [];
  let total = 0;
  for (let i = historico.length - 1; i >= 0; i--) {
    const turno = historico[i]!;
    const conteudo =
      turno.conteudo.length > MAX_CHARS_TURNO_RAPIDO
        ? `${turno.conteudo.slice(0, MAX_CHARS_TURNO_RAPIDO)}…`
        : turno.conteudo;
    if (!conteudo.trim()) continue;
    if (total + conteudo.length > maxChars) break;
    total += conteudo.length;
    saida.push({ papel: turno.papel, conteudo });
  }
  saida.reverse();
  // O modelo espera a conversa começando pelo usuário.
  while (saida.length > 0 && saida[0]!.papel === "assistant") saida.shift();
  return saida;
}

function truncarIdentidade(bloco: string): string {
  const texto = bloco.trim();
  if (texto.length <= MAX_CHARS_IDENTIDADE_RAPIDO) return texto;
  return `${texto.slice(0, MAX_CHARS_IDENTIDADE_RAPIDO - 1)}…`;
}

/** Monta system + histórico + mensagem atual pro caminho rápido. */
export function montarMensagensRapido(opcoes: OpcoesMensagensRapido): MensagemChat[] {
  const partes: string[] = [
    carregarInstrucaoSistema(),
    truncarIdentidade(
      gerarBlocoPersonalidade({
        interlocutor: opcoes.interlocutor,
        mensagemUsuario: opcoes.mensagem,
      }),
    ),
    gerarBlocoTempo(opcoes.agora ?? new Date(), opcoes.timeZone),
  ];

  const blocoLocal = gerarBlocoLocalClima(opcoes.local);
  if (blocoLocal) partes.push(blocoLocal);
  if (opcoes.detalheAmbiente?.trim()) {
    partes.push(`## Com quem você fala\n\n${opcoes.detalheAmbiente.trim()}`);
  }

  if (opcoes.resumoAnterior?.trim()) {
    partes.push(`## O começo desta conversa (resumo)\n\n${opcoes.resumoAnterior.trim()}`);
  }
  const fatos = (opcoes.fatosSessao ?? []).map((f) => f.trim()).filter(Boolean).slice(-20);
  if (fatos.length > 0) {
    partes.push(`## O que você já sabe dessa pessoa\n\n${fatos.map((f) => `- ${f}`).join("\n")}`);
  }

  const memoria = (opcoes.memoriaOutrasConversas ?? []).map((m) => m.trim()).filter(Boolean);
  if (memoria.length > 0) {
    partes.push(
      "## Lembranças de outras conversas com essa pessoa\n\n" +
        "Use só se vier ao caso, com naturalidade — não recite.\n\n" +
        memoria.map((m) => `- ${m}`).join("\n"),
    );
  }

  partes.push(NOTA_SEM_FERRAMENTAS);

  return [
    { papel: "system", conteudo: partes.filter((p) => p?.trim()).join("\n\n") },
    ...recortarHistoricoRapido(opcoes.historico ?? []).map((t) => ({
      papel: t.papel,
      conteudo: t.conteudo,
    })),
    { papel: "user", conteudo: opcoes.mensagem },
  ];
}
