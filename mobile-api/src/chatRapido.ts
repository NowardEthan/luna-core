/**
 * Chat rápido no mobile — uma chamada ao modelo por turno.
 *
 * Mesmo contrato do `executarChatMobileStream` (callbacks SSE e `ChatMobileResult`), então o
 * `/v1/chat/stream` só escolhe qual dos dois chamar. A memória vem do mesmo lugar que o
 * pipeline usa: o buffer da sessão (hidratado do Firestore quando o servidor acorda) e o
 * recall de outras conversas. No fim, o turno é anexado ao buffer — assim, se a próxima
 * mensagem cair no caminho completo, a Luna lembra do que foi dito aqui.
 */
import { prepararMemoriaGlobalMobile } from "./crossSessionContext.js";
import {
  loadLunaCoreModule,
  montarDetalheAmbienteMobile,
  type ChatMobileResult,
  type ChatStreamCallbacks,
  type LocalClimaMobile,
  type PersonalLlmProviderInput,
  type ReenvioSessaoMobile,
} from "./loadCore.js";
import { resolveLlmConfig, type LlmProviderSelection } from "./llmProviders.js";
import type { PlanId } from "./billing/planMapping.js";
import { normalizePersonalProviderBaseUrl } from "./personalProvider.js";
import { resolveLunaCorePath } from "./resolveCorePath.js";
import { truncateMobileChatMessage } from "./truncateForGroq.js";
import { sanitizarInterlocutorPipeline } from "../../dist/interlocutor/validadorInterlocutor.js";

/**
 * Modelo do caminho rápido: Claude Haiku via OpenRouter — rápido pra 1ª palavra e com voz
 * boa em pt-BR. `LUNA_RAPIDO_MODELO` troca sem deploy (slug do OpenRouter). O provider
 * pessoal (BYOK) continua usando o modelo dele.
 */
export const MODELO_RAPIDO_PADRAO = "anthropic/claude-haiku-5.5";

/** Liga/desliga o caminho rápido no servidor inteiro (`LUNA_CHAT_RAPIDO=0` desliga). */
export function isChatRapidoHabilitado(): boolean {
  const raw = process.env.LUNA_CHAT_RAPIDO?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

/**
 * Raciocínio visível no caminho rápido. Desligado por padrão: pensar em voz alta é o que
 * mais atrasa a 1ª palavra. `LUNA_RAPIDO_RACIOCINIO=1` religa (respeitando o app).
 */
function raciocinioRapidoPermitido(): boolean {
  const raw = process.env.LUNA_RAPIDO_RACIOCINIO?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

type SessaoBuffer = {
  mensagens?: Array<{ papel?: string; conteudo?: string; timestamp?: string }>;
  fatos?: string[];
  resumo_rolante?: string;
};

export type EntradaChatRapido = {
  message: string;
  /** Texto limpo pra memória (sem enriquecimento). Ausente → `message`. */
  displayMessage?: string;
  callbacks: ChatStreamCallbacks;
  sessionId: string;
  uid: string | null;
  planId: PlanId;
  selection: LlmProviderSelection;
  userDisplayName?: string;
  timeZone?: string;
  local?: LocalClimaMobile;
  reasoningEnabled?: boolean;
  reasoningEffort?: "low" | "medium" | "high";
  reenvio?: ReenvioSessaoMobile;
  personalProvider?: PersonalLlmProviderInput;
};

function configDoTurno(entrada: EntradaChatRapido) {
  const pessoal = entrada.personalProvider;
  if (pessoal) {
    return {
      apiKey: pessoal.apiKey.trim(),
      baseUrl: normalizePersonalProviderBaseUrl(pessoal.baseUrl),
      modelo: pessoal.model.trim(),
      temperatura: Number(process.env.LUNA_PERSONAL_TEMPERATURA ?? 0.9),
    };
  }
  const config = resolveLlmConfig(entrada.selection, entrada.planId);
  if (!config) {
    throw new Error(
      "Chat indisponível: OPENROUTER_API_KEY ausente no servidor. O OpenRouter é o único provedor de chat.",
    );
  }
  return {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    modelo: process.env.LUNA_RAPIDO_MODELO?.trim() || MODELO_RAPIDO_PADRAO,
    // Claude aceita temperatura até 1; o default do OpenRouter da Luna já é 1.
    temperatura: Math.min(config.temperaturaMaior, 1),
  };
}

function turnosDoBuffer(sessao: SessaoBuffer) {
  return (sessao.mensagens ?? [])
    .filter(
      (m): m is { papel: "user" | "assistant"; conteudo: string; timestamp?: string } =>
        (m.papel === "user" || m.papel === "assistant") && typeof m.conteudo === "string",
    )
    .map((m) => ({
      papel: m.papel,
      conteudo: m.conteudo,
      timestamp: m.timestamp ?? new Date().toISOString(),
    }));
}

export async function executarChatRapidoStream(
  entrada: EntradaChatRapido,
): Promise<ChatMobileResult> {
  const core = await loadLunaCoreModule();
  const cfg = configDoTurno(entrada);
  const prevCwd = process.cwd();
  // O buffer da sessão vive em disco relativo ao core (mesmo chdir do pipeline).
  process.chdir(resolveLunaCorePath());
  try {
    const { sessionId, uid } = entrada;

    // Hidrata o buffer (Firestore quando vazio, ou o histórico do «Reenviar») e traz o recall.
    const memoria = await prepararMemoriaGlobalMobile({
      core,
      uid,
      sessionId,
      mensagem: entrada.message,
      maxSessoes: 3,
      reenvio: entrada.reenvio,
    });
    const sessao = core.prepararSessaoOrbit(sessionId) as SessaoBuffer;
    const historico = turnosDoBuffer(sessao);

    const interlocutor = sanitizarInterlocutorPipeline(
      uid != null ? { uid, display_name: entrada.userDisplayName } : undefined,
    );
    const mensagem = truncateMobileChatMessage(entrada.message, { maxChars: 120_000 });

    const mensagens = core.montarMensagensRapido({
      mensagem,
      historico,
      interlocutor,
      detalheAmbiente: montarDetalheAmbienteMobile(
        entrada.userDisplayName,
        interlocutor?.criador_verificado,
      ),
      timeZone: entrada.timeZone,
      local: entrada.local,
      memoriaOutrasConversas: memoria.contextoCrossSessao,
      fatosSessao: sessao.fatos,
      resumoAnterior: sessao.resumo_rolante,
    });

    const raciocinioAtivo = raciocinioRapidoPermitido() && entrada.reasoningEnabled !== false;
    entrada.callbacks.onStatus?.("writing");

    const resposta = await core.completarStreamOpenAi(
      { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, maxTentativas: 2 },
      {
        modelo: cfg.modelo,
        mensagens,
        temperatura: cfg.temperatura,
        raciocinioAtivo,
        raciocinioEffort: entrada.reasoningEffort ?? "low",
      },
      (chunk) => {
        if (chunk.tipo === "reasoning") entrada.callbacks.onReasoningDelta?.(chunk.delta);
        else entrada.callbacks.onContentDelta?.(chunk.delta);
      },
    );

    const texto = resposta.conteudo.trim();
    if (!texto) throw new Error("Resposta vazia do modelo no caminho rápido.");

    // Anexa o turno ao buffer — o caminho completo da próxima mensagem enxerga este papo.
    const agora = new Date().toISOString();
    core.redefinirSessaoOrbit(sessionId, [
      ...historico,
      { papel: "user", conteudo: (entrada.displayMessage ?? entrada.message).trim(), timestamp: agora },
      { papel: "assistant", conteudo: texto, timestamp: agora },
    ]);

    return {
      text: texto,
      reasoning: resposta.raciocinio,
      sessionId,
      turnCount: Math.floor(historico.length / 2) + 1,
      provider: entrada.selection,
      providerReason: "rapido",
    };
  } finally {
    process.chdir(prevCwd);
  }
}

/** O que o roteador precisa saber do request (subconjunto do `ChatRequest`). */
export type PedidoRotaChat = {
  message: string;
  modoRapido?: boolean;
  attachments?: unknown[];
  documents?: unknown[];
  pesquisaProfunda?: boolean;
  moduloFinancas?: boolean;
  modoAgentico?: boolean;
  modoTecnico?: boolean;
  documentosAtivo?: boolean;
  imagemBaseEdicao?: string;
};

/**
 * O turno vai pelo caminho rápido? Só se o app pediu (`modoRapido`), o servidor permite e
 * nada no turno precisa de ferramenta. Na dúvida, caminho completo.
 */
export async function decidirRotaChat(
  pedido: PedidoRotaChat,
  conversaTemDocumentos: () => Promise<boolean>,
): Promise<{ rapido: boolean; motivo: string }> {
  if (!isChatRapidoHabilitado()) return { rapido: false, motivo: "desligado_servidor" };
  if (pedido.modoRapido !== true) return { rapido: false, motivo: "nao_pedido" };
  if (pedido.attachments?.length) return { rapido: false, motivo: "anexo" };
  if (pedido.documents?.length) return { rapido: false, motivo: "documento_anexo" };
  if (pedido.imagemBaseEdicao) return { rapido: false, motivo: "edicao_imagem" };
  if (pedido.pesquisaProfunda) return { rapido: false, motivo: "pesquisa_profunda" };
  if (pedido.moduloFinancas) return { rapido: false, motivo: "modulo_financas" };
  if (pedido.modoAgentico) return { rapido: false, motivo: "modo_agentico" };
  if (pedido.modoTecnico) return { rapido: false, motivo: "modo_tecnico" };

  const core = await loadLunaCoreModule();
  const temDocs = pedido.documentosAtivo ? await conversaTemDocumentos().catch(() => false) : false;
  const rota = core.avaliarRotaRapida(pedido.message, { conversaTemDocumentos: temDocs });
  return rota.rapido ? { rapido: true, motivo: "conversa" } : { rapido: false, motivo: rota.motivo ?? "ferramenta" };
}
