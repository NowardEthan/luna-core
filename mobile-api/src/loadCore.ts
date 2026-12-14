import { pathToFileURL } from "node:url";

import { prepararMemoriaGlobalMobile } from "./crossSessionContext.js";
import { resolveLunaCoreEntry, resolveLunaCorePath } from "./resolveCorePath.js";
import {
  isStreamSupported,
  listConfiguredProviderOptions,
  resolveLlmConfig,
  resolveLlmProviderSelection,
  type ConfigLuna,
  type LlmProviderSelection,
} from "./llmProviders.js";
import type { PlanId } from "./billing/planMapping.js";
import { compactarSessaoPersistida } from "./sessaoMobile.js";
import { MAX_ATTACHMENT_TEXT_IN_CHAT_DEEP, truncateMobileChatMessage } from "./truncateForGroq.js";
import { sanitizarInterlocutorPipeline } from "../../dist/interlocutor/validadorInterlocutor.js";
import {
  deveUsarPersistenciaFirestore,
  executarComPersistenciaFirestore,
} from "./persistenciaFirestore.js";
import { carregarAnexosVisuaisRecentes } from "./firestoreChat.js";
import { getAdminFirestore } from "./firebaseAdmin.js";
import { conversaTemDocumentos } from "./firestoreDocumentos.js";
import { lerRotina, lerRegistosRotina, lerRotinaSets, maosDaRotina } from "./rotinaFirestore.js";
import { montarBlocoFinancasPrevia } from "./firestoreFinancas.js";
import { blocosDaRotinaVigente, hojeISOnoFuso } from "../../dist/estado/neuronioRotina.js";
import { mensagemPedeFinancas } from "../../dist/pipeline/detectoresIntencao.js";
import { carregarDocumentos } from "./carregarDocumentos.js";
import { normalizePersonalProviderBaseUrl } from "./personalProvider.js";

export type ChatStreamCallbacks = {
  onStatus?: (phase: "analysing" | "memory" | "writing", label?: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onContentDelta?: (delta: string) => void;
  onAcao?: (acao: {
    tipo: "inicio_ferramenta" | "fim_ferramenta" | "plano";
    ferramenta: string;
    argumentos: Record<string, unknown>;
    rodada: number;
    maxRodadas: number;
    sucesso?: boolean;
    fontes?: Array<{ title?: string; url: string }>;
    imagem?: { url: string; prompt: string };
    pergunta?: { texto: string; opcoes: string[] };
    plano?: Array<{ texto: string; feito: boolean }>;
    papelUi?: "luna" | "neuronio";
    neuronio?: { especialidade: string };
  }) => void;
};

export type ChatMobileResult = {
  text: string;
  reasoning?: string;
  sessionId: string;
  turnCount: number;
  provider: LlmProviderSelection;
  providerReason?: string;
  autoMode?: boolean;
  humor_atual?: {
    emoji: string;
    label: string;
    tema: string;
    narrativa?: string;
    accessibilityLabel: string;
  };
  /**
   * As duas "lagostas" caras deste turno — o servidor usa isto pra cobrar na borda do turno
   * (ver billing/tokenEstimate + server.ts). Imagens geradas são contadas pelos eventos
   * `fim_ferramenta` (com `imagem.url`); pesquisa profunda segue a flag do turno.
   */
  custosExtras?: {
    imagensGeradas: number;
    pesquisaProfundaRodou: boolean;
  };
  /**
   * Arte com URL real deste turno — vai pro Firestore no `persistChatTurn`. Sem isto o
   * servidor gravava a bolha dela SEM `imagens[]` e o listener do app apagava o cartão local.
   */
  imagens?: Array<{ url: string; prompt: string }>;
};

export type ChatAttachmentInput = {
  id?: string;
  name?: string;
  mimeType?: string;
  /** URL no Storage — preferida: sem teto de tamanho e o payload fica leve. */
  url?: string;
  /** Frame JPEG do vídeo para fallback quando video_url falha no provedor. */
  thumbnailUrl?: string;
  /** Alternativa sem nuvem. */
  imageBase64?: string;
};

/** Documento do turno — só a URL: o texto é extraído aqui e lido por partes (`ler_arquivo`). */
export type ChatDocumentInput = {
  id: string;
  name?: string;
  mimeType?: string;
  url: string;
};

/** Localização + clima do dispositivo — grounding espacial (opt-in por permissão). */
export type LocalClimaMobile = {
  lat?: number;
  lon?: number;
  cidade?: string;
  uf?: string;
  pais?: string;
  clima?: {
    tempC?: number;
    sensacaoC?: number;
    umidade?: number;
    ventoKmh?: number;
    codigo?: number;
    descricao?: string;
    maxC?: number;
    minC?: number;
    chuvaProb?: number;
    chuvaMm?: number;
    previsao?: Array<{
      rotulo?: string;
      maxC?: number;
      minC?: number;
      chuvaProb?: number;
      codigo?: number;
      descricao?: string;
    }>;
  };
};

export type PersonalLlmProviderInput = {
  enabled?: boolean;
  type?: "openai_compatible";
  baseUrl: string;
  apiKey: string;
  model: string;
};

export type LunaCoreModule = {
  executarPipelineCompleto: (
    mensagem: string,
    opcoes?: {
      sessaoId?: string;
      ambiente?: string;
      detalhe_ambiente?: string;
      gerarResposta?: boolean;
      raciocinioAtivo?: boolean;
      raciocinioEffort?: "low" | "medium" | "high";
      pesquisaProfunda?: boolean;
      modoTecnico?: boolean;
      documentosAtivo?: boolean;
      forcarAgentico?: boolean;
      moduloFinancas?: boolean;
      blocoFinancasPrevia?: string;
      conversaTemDocumentos?: boolean;
      usarNeuronioMemoriaLlm?: boolean;
      contexto_cross_sessao?: string[];
      interlocutor?: { uid: string; criador_verificado: boolean; display_name?: string };
      config?: ConfigLuna;
      stream?: boolean;
      timeZone?: string;
      local?: LocalClimaMobile;
      /** A rotina dele — os blocos recorrentes. É o que a faz saber onde ele está. */
      rotina?: Array<{
        id: string;
        titulo: string;
        dias: number[];
        inicio: number;
        fim: number;
        nota?: string;
        origem?: "ethan" | "luna";
      }>;
      rotina_registos?: Array<{
        blocoId: string;
        dia: string;
        estado: "feito" | "hoje_nao" | "ignorado";
      }>;
      rotinaDeps?: {
        ler: () => Promise<
          Array<{ id: string; titulo: string; dias: number[]; inicio: number; fim: number; nota?: string; origem?: "ethan" | "luna" }>
        >;
        criar: (b: {
          titulo: string;
          dias: number[];
          inicio: number;
          fim: number;
          nota?: string;
          notificar: boolean;
        }) => Promise<string>;
        editar: (
          id: string,
          campos: Partial<{
            titulo: string;
            dias: number[];
            inicio: number;
            fim: number;
            nota?: string;
            notificar: boolean;
          }>,
        ) => Promise<void>;
        apagar: (id: string) => Promise<void>;
        adicionarExtra?: (id: string, tarefas: Array<{ id: string; texto: string; feito: boolean; hora?: number; notificar?: boolean }>) => Promise<void>;
        removerExtra?: (id: string, taskId: string) => Promise<void>;
        definirExtras?: (id: string, tarefas: Array<{ id: string; texto: string; feito: boolean; hora?: number; notificar?: boolean }>) => Promise<void>;
      };
      onStatusHint?: (hint: string) => void;
      onStreamReasoningDelta?: (delta: string) => void;
      onStreamContentDelta?: (delta: string) => void;
      anexosImagem?: Array<{
        id: string;
        nome?: string;
        mimeType?: string;
        /** URL no Storage (preferida) ou base64 (sem nuvem). */
        url?: string;
        imageBase64?: string;
        /** Anexo de um turno anterior — disponível, mas não força o modo agêntico. */
        deTurnoAnterior?: boolean;
      }>;
      /** Documentos com o texto já extraído — lidos por partes via `ler_arquivo`. */
      anexosDocumento?: Array<{
        id: string;
        nome?: string;
        mimeType?: string;
        texto: string;
        paginas?: number;
      }>;
      onAcaoAgentico?: (acao: {
        tipo: "inicio_ferramenta" | "fim_ferramenta" | "plano";
        ferramenta: string;
        argumentos: Record<string, unknown>;
        rodada: number;
        maxRodadas: number;
        sucesso?: boolean;
        fontes?: Array<{ title?: string; url: string }>;
        imagem?: { url: string; prompt: string };
        pergunta?: { texto: string; opcoes: string[] };
        plano?: Array<{ texto: string; feito: boolean }>;
    papelUi?: "luna" | "neuronio";
    neuronio?: { especialidade: string };
      }) => void;
    },
  ) => Promise<{
    resposta?: { texto?: string; raciocinio?: string };
    sessao?: { id?: string; mensagens?: unknown[] };
    humor_atual?: {
      emoji: string;
      label: string;
      tema: string;
      narrativa?: string;
      accessibilityLabel: string;
    };
    log_path: string;
  }>;
  // O retorno real é uma MemoriaSessao; tipar ao menos `mensagens` mantém este
  // tipo compatível com LunaCoreCross (crossSessionContext), senão o build quebra
  // ao passar `core` para funções que esperam LunaCoreCross (TS2322).
  prepararSessaoOrbit: (sessaoId: string) => { mensagens: unknown[] };
  buscarContextoOutrasSessoes: (
    mensagem: string,
    sessaoAtualId: string,
    maxSessoes?: number,
    opcoes?: { sempreAtivo?: boolean },
  ) => string[];
  hidratarSessaoOrbit: (
    sessaoId: string,
    mensagens: Array<{ papel: "user" | "assistant"; conteudo: string; timestamp: string }>,
  ) => unknown;
  redefinirSessaoOrbit: (
    sessaoId: string,
    mensagens: Array<{ papel: "user" | "assistant"; conteudo: string; timestamp: string }>,
  ) => unknown;
  /** Chat rápido (uma chamada ao modelo) — ver `src/rapido/chatRapido.ts`. */
  avaliarRotaRapida: (
    mensagem: string,
    opcoes?: { conversaTemDocumentos?: boolean },
  ) => { rapido: boolean; motivo: string | null };
  montarMensagensRapido: (opcoes: {
    mensagem: string;
    historico?: Array<{ papel: "user" | "assistant"; conteudo: string }>;
    interlocutor?: { uid: string; criador_verificado: boolean; display_name?: string };
    detalheAmbiente?: string;
    timeZone?: string;
    local?: LocalClimaMobile;
    memoriaOutrasConversas?: string[];
    fatosSessao?: string[];
    resumoAnterior?: string;
  }) => Array<{ papel: "system" | "user" | "assistant"; conteudo: string }>;
  completarStreamOpenAi: (
    opcoes: { apiKey: string; baseUrl: string; maxTentativas?: number },
    requisicao: {
      modelo: string;
      mensagens: Array<{ papel: "system" | "user" | "assistant"; conteudo: string }>;
      temperatura: number;
      raciocinioAtivo?: boolean;
      raciocinioEffort?: "low" | "medium" | "high";
      maxTokens?: number;
    },
    onChunk?: (chunk: { tipo: "content" | "reasoning"; delta: string }) => void,
  ) => Promise<{ conteudo: string; raciocinio?: string; modelo: string; latencia_ms: number }>;
};

/**
 * Sinal de «Reenviar» que desce do app: o histórico ANTERIOR (autoritativo, já truncado)
 * que deve substituir o buffer da sessão antes deste turno rodar. Ver `redefinirSessaoOrbit`.
 */
export type ReenvioSessaoMobile = {
  historico: Array<{ papel: "user" | "assistant"; conteudo: string; timestamp?: string }>;
};

let cached: Promise<LunaCoreModule> | null = null;

export async function loadLunaCoreModule(): Promise<LunaCoreModule> {
  if (!cached) cached = importCore();
  return cached;
}

async function importCore(): Promise<LunaCoreModule> {
  const corePath = resolveLunaCorePath();
  const entry = resolveLunaCoreEntry(corePath);
  const mod = (await import(pathToFileURL(entry).href)) as LunaCoreModule;

  if (typeof mod.executarPipelineCompleto !== "function") {
    throw new Error("entry-desktop.js não exporta executarPipelineCompleto");
  }

  return mod;
}

function nomeInterlocutorMobile(userDisplayName?: string): string | undefined {
  const nome = userDisplayName?.trim();
  if (!nome) return undefined;
  const lower = nome
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  const reservados = new Set([
    "luna",
    "luninha",
    "lu",
    "luquinha",
    "lunona",
    "voce",
    "você",
  ]);
  if (reservados.has(lower)) return undefined;
  return nome;
}

export function montarDetalheAmbienteMobile(
  userDisplayName?: string,
  criadorVerificado?: boolean,
): string | undefined {
  const nome = nomeInterlocutorMobile(userDisplayName);
  const blocoApelidos =
    "Se o usuário te chamar de «luninha», «Lu» ou outro apelido SEU, isso é vocativo para você — NÃO é o nome dele(a). " +
    "Nunca chame o usuário pelo apelido que ele usou para você, salvo pedido explícito («me chame de…»).";

  const blocoEthan = criadorVerificado
    ? "Interlocutor: Ethan, criador verificado. Trate-o com proximidade canónica de vínculo — sem tom de assistente corporativa. "
    : "";

  if (!nome) {
    return `${blocoEthan}${blocoApelidos}`.trim() || undefined;
  }

  return (
    blocoEthan +
    `O interlocutor chama-se «${nome}». ` +
    `Trate-o(a) pelo nome «${nome}» quando fizer sentido (ou use tratamento neutro). ` +
    `Você é a Luna; «${nome}» é quem conversa consigo — não inverta os nomes. ` +
    blocoApelidos
  );
}

function mapStatusHint(hint: string): "analysing" | "memory" | "writing" | null {
  const h = hint.toLowerCase();
  if (h.includes("analisar") || h.includes("inten")) return "analysing";
  if (h.includes("memória") || h.includes("memoria")) return "memory";
  if (h.includes("redigir") || h.includes("resposta")) return "writing";
  // Execução de ferramenta cai em "writing" — fase que o app já conhece (mostra "Escrevendo…"),
  // então nenhum valor novo de fase vaza pro app público; o rótulo rico (abaixo) é que enriquece.
  if (h.includes("execut")) return "writing";
  return null;
}

/** Nomes internos de ferramenta (snake_case) → o que a Luna está fazendo, em pt-BR. */
const ROTULO_FERRAMENTA: Record<string, string> = {
  criar_artefato: "Escrevendo o artefato…",
  editar_artefato: "Revisando o artefato…",
  ler_artefato: "Relendo o artefato…",
  listar_artefatos: "Procurando na estante…",
  organizar_tarefas: "Organizando as tarefas…",
  criar_rotina: "Montando a rotina…",
  gerir_rotina: "Ajustando a rotina…",
  ver_rotina: "Olhando a rotina…",
  registrar_lancamento: "Registrando lançamento…",
  listar_lancamentos: "Lendo o extrato…",
  resumo_financeiro: "Lendo as finanças…",
  gerir_recorrente: "Ajustando recorrente…",
  gerir_carteira: "Ajustando carteira…",
  gerir_meta: "Ajustando meta…",
  transferir: "Transferindo…",
  gerar_imagem: "Desenhando…",
  editar_imagem: "Ajustando…",
  perguntar: "Perguntando…",
};

/**
 * O rótulo premium que chega à tela — o passo real, não a gaveta grosseira. O core já conta a
 * história em detalhe (a fase apenas agrupa pra compatibilidade); aqui a vestimos em pt-BR calmo.
 * "Redigindo resposta…" vira "Aguardando o provedor…": é HONESTO — dispara antes do 1º token, e
 * o app troca pra "Escrevendo…" no instante em que o texto começa a sair.
 */
function rotuloAmigavel(hint: string): string {
  const exec = /^Executando\s+(\w+)/.exec(hint);
  if (exec) return ROTULO_FERRAMENTA[exec[1]] ?? "Trabalhando nisso…";
  const h = hint.toLowerCase();
  if (h.includes("inten") || h.includes("analis")) return "Entendendo o pedido…";
  if (h.includes("memória") || h.includes("memoria")) return "Consultando a memória…";
  if (h.includes("redigir") || h.includes("resposta")) return "Aguardando o provedor…";
  return hint;
}

function isCerebrasConfig(config: ConfigLuna): boolean {
  return config.baseUrl.toLowerCase().includes("cerebras.ai");
}

function isOpenrouterConfig(config: ConfigLuna): boolean {
  return config.baseUrl.toLowerCase().includes("openrouter.ai");
}

async function prepararChatMobile(
  message: string,
  sessionId: string | undefined,
  attachments: ChatAttachmentInput[] | undefined,
  llm: Partial<LlmProviderSelection> | undefined,
  userDisplayName: string | undefined,
  uid: string | null | undefined,
  planId: PlanId,
  timeZone?: string,
  reasoningEnabled?: boolean,
  reasoningEffort?: "low" | "medium" | "high",
  documents?: ChatDocumentInput[],
  pesquisaProfunda?: boolean,
  local?: LocalClimaMobile,
  modoTecnico?: boolean,
  documentosAtivo?: boolean,
  modoAgentico?: boolean,
  moduloFinancas?: boolean,
  reenvio?: ReenvioSessaoMobile,
  personalProvider?: PersonalLlmProviderInput,
) {
  const personalAtivo =
    personalProvider?.enabled !== false &&
    personalProvider?.baseUrl.trim() &&
    personalProvider?.apiKey.trim() &&
    personalProvider?.model.trim();

  const resolved = personalAtivo ? null : resolveLlmProviderSelection(llm, message, planId);
  const selection = personalAtivo
    ? ({ providerId: "personal", modelKey: "default" } as LlmProviderSelection)
    : resolved?.selection ?? null;
  // A0: o plano decide o MODELO dentro do OpenRouter (free = leve, pago = Pro).
  const config = personalAtivo
    ? {
        apiKey: personalProvider!.apiKey.trim(),
        baseUrl: normalizePersonalProviderBaseUrl(personalProvider!.baseUrl),
        modeloMenor: personalProvider!.model.trim(),
        modeloMaior: personalProvider!.model.trim(),
        temperaturaMenor: 0,
        // Provider pessoal (Claude/Fable): temperatura padrão 0.9 — mais expressiva que o
        // 1.0 default do Claude, ajuda a sair do tom "helpful assistant" certinho. Quem quiser
        // outro valor pode setar LUNA_PERSONAL_TEMPERATURA no Railway.
        temperaturaMaior: Number(
          process.env.LUNA_PERSONAL_TEMPERATURA ?? 0.9,
        ),
      }
    : selection
      ? resolveLlmConfig(selection, planId)
      : null;

  if (!selection || !config) {
    // A0: um provedor só — se falta a chave, o erro diz exatamente qual.
    throw new Error(
      "Chat indisponível: OPENROUTER_API_KEY ausente no servidor (Railway). O OpenRouter é o único provedor de chat.",
    );
  }

  const isCerebras = selection.providerId === "cerebras" || isCerebrasConfig(config);
  const isOpenrouter = isOpenrouterConfig(config);
  const isDeepProvider = isCerebras || isOpenrouter;
  // Cerebras/OpenRouter (DeepSeek) têm janela de contexto grande — deixa ler documentos quase inteiros.
  const mensagemLimit = isDeepProvider ? 120_000 : undefined;
  const anexoLimit = isDeepProvider ? MAX_ATTACHMENT_TEXT_IN_CHAT_DEEP : undefined;

  const corePath = resolveLunaCorePath();
  const core = await loadLunaCoreModule();
  const prevCwd = process.cwd();

  process.chdir(corePath);

  const mensagem = truncateMobileChatMessage(message, {
    maxChars: mensagemLimit,
    maxAttachmentChars: anexoLimit,
  });

  if (sessionId) {
    try {
      await compactarSessaoPersistida(sessionId);
    } catch {
      /* sessão opcional */
    }
  }

  const interlocutor = sanitizarInterlocutorPipeline(
    uid != null
      ? {
          uid,
          display_name: userDisplayName,
        }
      : undefined,
  );
  const sidPipeline = sessionId ?? crypto.randomUUID();
  let detalheAmbiente = montarDetalheAmbienteMobile(
    userDisplayName,
    interlocutor?.criador_verificado,
  );
  if (moduloFinancas === true) {
    const onde =
      "módulo Finanças do app — conversa dedicada a extrato, carteiras e orçamento dele";
    detalheAmbiente = detalheAmbiente ? `${detalheAmbiente} · ${onde}` : onde;
  }
  const memoria = await prepararMemoriaGlobalMobile({
    core,
    uid: uid ?? null,
    sessionId: sidPipeline,
    mensagem: message,
    maxSessoes: 3,
    reenvio,
  });

  const usarNeuronioMemoriaLlm =
    selection.providerId === "groq" && mensagem.length < 4_000;

  const raciocinioSuportado = isCerebras || isOpenrouter;
  const raciocinioAtivo = reasoningEnabled !== false && raciocinioSuportado;
  const anexosDoTurno = (attachments ?? []).map((att, index) => ({
    id: att.id?.trim() || `img-${index + 1}`,
    nome: att.name?.trim() || undefined,
    mimeType: att.mimeType?.trim() || "image/jpeg",
    url: att.url?.trim() || undefined,
    thumbnailUrl: att.thumbnailUrl?.trim() || undefined,
    imageBase64: att.imageBase64?.trim() || undefined,
  }));

  // Anexos de turnos anteriores: ela pode voltar numa foto antiga da conversa
  // ("aquela foto que te mandei"). Só entram os que já estão no Storage — e só os
  // metadados vão no prompt; o arquivo só é buscado se ela decidir olhar.
  const idsDoTurno = new Set(anexosDoTurno.map((a) => a.id));
  const anteriores = uid
    ? (await carregarAnexosVisuaisRecentes(uid, sidPipeline))
        .filter((a) => !idsDoTurno.has(a.id))
        .map((a) => ({
          id: a.id,
          nome: a.name,
          mimeType: a.mimeType,
          url: a.url,
          deTurnoAnterior: true,
        }))
    : [];

  const anexosImagem = [...anexosDoTurno, ...anteriores];

  // Documentos: o app manda só a URL; aqui buscamos e extraímos o texto (com cache). Ele
  // NÃO entra no prompt — fica à disposição do `ler_arquivo`, para ela ler por partes.
  const anexosDocumento = await carregarDocumentos(documents);

  return {
    core,
    prevCwd,
    mensagem,
    sidPipeline,
    selection,
    config,
    resolved,
    memoria,
    usarNeuronioMemoriaLlm,
    raciocinioAtivo,
    raciocinioEffort: reasoningEffort,
    pesquisaProfunda: pesquisaProfunda === true,
    modoTecnico: modoTecnico === true,
    // "Mãos à obra" força o agêntico; ele também precisa das ferramentas de documento/planejamento
    // à disposição, então liga o documentosAtivo junto (o OrbitLab já manda os dois, mas garantimos).
    // Conversa Finanças também força: as mãos de grana vivem no agêntico.
    documentosAtivo: documentosAtivo === true || modoAgentico === true || moduloFinancas === true,
    forcarAgentico: modoAgentico === true || moduloFinancas === true,
    moduloFinancas: moduloFinancas === true,
    // Grounding fora do módulo: se o turno cheira a grana, monta a pré-carga das
    // carteiras também — senão ela fica sem chão e gasta rodadas em reconhecimento.
    financasNoTurno: moduloFinancas === true || mensagemPedeFinancas(message),
    detalheAmbiente,
    interlocutor,
    anexosImagem,
    anexosDocumento,
    timeZone,
    local,
  };
}

function resultadoFromPipeline(
  resultado: Awaited<ReturnType<LunaCoreModule["executarPipelineCompleto"]>>,
  sessionId: string | undefined,
  selection: LlmProviderSelection,
  resolved: ReturnType<typeof resolveLlmProviderSelection> | null,
  custosExtras?: { imagensGeradas: number; pesquisaProfundaRodou: boolean },
  imagens?: Array<{ url: string; prompt: string }>,
): ChatMobileResult {
  const text = resultado.resposta?.texto?.trim();
  if (!text) {
    throw new Error(
      `A Luna não gerou texto. Verifica as chaves do provedor ${selection.providerId}.`,
    );
  }

  return {
    text,
    reasoning: resultado.resposta?.raciocinio?.trim() || undefined,
    sessionId: resultado.sessao?.id ?? sessionId ?? "unknown",
    turnCount: resultado.sessao?.mensagens?.length ?? 0,
    provider: selection,
    providerReason: resolved?.autoReasonLabel,
    autoMode: Boolean(resolved?.autoReason),
    humor_atual: resultado.humor_atual,
    custosExtras,
    imagens,
  };
}

/**
 * Conta e guarda, ao vivo, as imagens que a Luna gerou no turno — cada evento
 * `fim_ferramenta` com `imagem.url` é uma arte pronta. É o sinal mais fiel (o cartão
 * só nasce com imagem real). Devolve o contador + a lista + um callback pra encaixar
 * no `onAcaoAgentico` do pipeline.
 */
function criarContadorImagens(encadear?: ChatStreamCallbacks["onAcao"]) {
  const estado = {
    imagensGeradas: 0,
    imagens: [] as Array<{ url: string; prompt: string }>,
  };
  const onAcao: NonNullable<ChatStreamCallbacks["onAcao"]> = (acao) => {
    if (
      acao.tipo === "fim_ferramenta" &&
      (acao.ferramenta === "gerar_imagem" || acao.ferramenta === "editar_imagem") &&
      typeof acao.imagem?.url === "string" &&
      acao.imagem.url.trim().length > 0
    ) {
      estado.imagensGeradas += 1;
      estado.imagens.push({
        url: acao.imagem.url.trim(),
        prompt: typeof acao.imagem.prompt === "string" ? acao.imagem.prompt : "",
      });
    }
    encadear?.(acao);
  };
  return { estado, onAcao };
}

function erroDeProvedorRecuperavel(erro: unknown): boolean {
  const mensagem = erro instanceof Error ? erro.message : String(erro);
  const texto = mensagem.toLowerCase();
  return (
    texto.includes("402") ||
    texto.includes("429") ||
    texto.includes("500") ||
    texto.includes("503") ||
    texto.includes("rate limit") ||
    texto.includes("limit exceeded") ||
    texto.includes("payment") ||
    texto.includes("credits") ||
    texto.includes("limite de pedidos") ||
    texto.includes("indisponível") ||
    texto.includes("indisponivel") ||
    texto.includes("timeout")
  );
}

function listarFallbackSelections(
  atual: LlmProviderSelection,
  planId: PlanId,
): LlmProviderSelection[] {
  const todos = listConfiguredProviderOptions();
  // Ordem preferida de fallback: OpenRouter -> Cerebras (GLM) -> Cerebras (GPT-OSS) -> Groq
  const ordem: LlmProviderSelection[] = [
    { providerId: "openrouter", modelKey: "default" },
    { providerId: "cerebras", modelKey: "glm-47" },
    { providerId: "cerebras", modelKey: "gpt-oss-120b" },
    { providerId: "groq", modelKey: "default" },
  ];
  return ordem
    .filter(
      (sel) =>
        sel.providerId !== atual.providerId || sel.modelKey !== atual.modelKey,
    )
    .filter((sel) => todos.some((o) => o.providerId === sel.providerId && o.modelKey === sel.modelKey));
}

export async function executarChatMobile(
  message: string,
  sessionId?: string,
  attachments?: ChatAttachmentInput[],
  llm?: Partial<LlmProviderSelection>,
  userDisplayName?: string,
  uid?: string | null,
  planId: PlanId = "free",
  timeZone?: string,
  reasoningEnabled?: boolean,
  reasoningEffort?: "low" | "medium" | "high",
  documents?: ChatDocumentInput[],
  pesquisaProfunda?: boolean,
  local?: LocalClimaMobile,
  modoTecnico?: boolean,
  documentosAtivo?: boolean,
  modoAgentico?: boolean,
  moduloFinancas?: boolean,
  reenvio?: ReenvioSessaoMobile,
  personalProvider?: PersonalLlmProviderInput,
  /** Arte dela referenciada neste turno (swipe) — base do `editar_imagem`. */
  imagemBaseEdicao?: string,
): Promise<ChatMobileResult> {
  const prep = await prepararChatMobile(
    message,
    sessionId,
    attachments,
    llm,
    userDisplayName,
    uid,
    planId,
    timeZone,
    reasoningEnabled,
    reasoningEffort,
    documents,
    pesquisaProfunda,
    local,
    modoTecnico,
    documentosAtivo,
    modoAgentico,
    moduloFinancas,
    reenvio,
    personalProvider,
  );

  const rodarPipeline = async () => {
    // A rotina dele — é o que a faz saber que ele está no ônibus, e não só que são 8h40.
    // Falhar aqui não pode derrubar a conversa: sem rotina, ela continua a saber as horas.
    const db = getAdminFirestore();
    // Só a rotina que VIGORA hoje: de férias, a Luna vê a rotina de férias — não o trabalho.
    // Sem isto, ela via todos os blocos misturados e cobrava o que estava «desligado».
    const rotinaCrua = uid && db ? await lerRotina(db, uid) : [];
    const rotinaSets = uid && db ? await lerRotinaSets(db, uid) : [];
    const rotina = blocosDaRotinaVigente(rotinaCrua, rotinaSets, hojeISOnoFuso(timeZone));
    const rotinaRegistos = uid && db && rotina.length ? await lerRegistosRotina(db, uid) : [];
    // Esta conversa já pariu algum documento? Se sim, o pipeline baixa a régua do agêntico:
    // um «escreve mais narrativo» vira edição do documento, mesmo sem citar a palavra.
    const temDocumentos =
      prep.documentosAtivo && uid && db && sessionId
        ? await conversaTemDocumentos(uid, sessionId)
        : false;
    const blocoFinancasPrevia =
      prep.financasNoTurno && uid
        ? await montarBlocoFinancasPrevia(uid, prep.timeZone)
        : undefined;

    const contador = criarContadorImagens();

    const resultado = await prep.core.executarPipelineCompleto(prep.mensagem, {
      sessaoId: prep.sidPipeline,
      config: prep.config,
      ambiente: "orbit_mobile",
      detalhe_ambiente: prep.detalheAmbiente,
      interlocutor: prep.interlocutor,
      gerarResposta: true,
      raciocinioAtivo: prep.raciocinioAtivo,
      raciocinioEffort: prep.raciocinioEffort,
      pesquisaProfunda: prep.pesquisaProfunda,
      modoTecnico: prep.modoTecnico,
      documentosAtivo: prep.documentosAtivo,
      forcarAgentico: prep.forcarAgentico,
      moduloFinancas: prep.moduloFinancas,
      blocoFinancasPrevia,
      conversaTemDocumentos: temDocumentos,
      usarNeuronioMemoriaLlm: prep.usarNeuronioMemoriaLlm,
      contexto_cross_sessao: prep.memoria.contextoCrossSessao,
      anexosImagem: prep.anexosImagem,
      anexosDocumento: prep.anexosDocumento,
      rotina,
      rotina_registos: rotinaRegistos,
      // As mãos dela: sem isto, «monta-me a semana» só podia ser encenado.
      rotinaDeps:
        uid && db
          ? maosDaRotina(db, uid, prep.timeZone, sessionId ?? null, imagemBaseEdicao)
          : undefined,
      stream: false,
      timeZone: prep.timeZone,
      local: prep.local,
      onAcaoAgentico: contador.onAcao,
    });
    return resultadoFromPipeline(
      resultado,
      sessionId,
      prep.selection,
      prep.resolved,
      {
        imagensGeradas: contador.estado.imagensGeradas,
        pesquisaProfundaRodou: prep.pesquisaProfunda,
      },
      contador.estado.imagens,
    );
  };

  try {
    if (deveUsarPersistenciaFirestore() && uid) {
      return await executarComPersistenciaFirestore(uid, rodarPipeline);
    }
    return await rodarPipeline();
  } finally {
    process.chdir(prep.prevCwd);
  }
}

/**
 * A mesma Luna do OrbitLab (pipeline completo, Constituição, humor, relação por pessoa),
 * atendendo no suporte do Aster. O Aster é a fonte da verdade do histórico (vai como
 * «reenvio»), e cada membro tem o próprio uid `aster_<id>` — nunca o criador verificado.
 */
export async function executarChatAster(input: {
  message: string;
  historico: Array<{ papel: "user" | "assistant"; conteudo: string }>;
  memberId: string;
  memberName?: string;
  /** Orientações do Aster para este atendimento (conhecimento do produto + contexto do membro). */
  orientacoes: string;
}): Promise<ChatMobileResult> {
  const uid = `aster_${input.memberId}`;
  const sessionId = `aster-suporte-${input.memberId}`;
  const prep = await prepararChatMobile(
    input.message,
    sessionId,
    undefined,
    undefined,
    input.memberName,
    uid,
    "free",
    "America/Sao_Paulo",
    true,
    "low",
    undefined,
    false,
    undefined,
    false,
    false,
    false,
    false,
    { historico: input.historico },
  );

  const detalhe = [prep.detalheAmbiente, input.orientacoes.trim()].filter(Boolean).join(" · ");

  const rodarPipeline = async () => {
    const resultado = await prep.core.executarPipelineCompleto(prep.mensagem, {
      sessaoId: prep.sidPipeline,
      config: prep.config,
      ambiente: "aster",
      detalhe_ambiente: detalhe,
      interlocutor: prep.interlocutor,
      gerarResposta: true,
      raciocinioAtivo: prep.raciocinioAtivo,
      raciocinioEffort: prep.raciocinioEffort,
      usarNeuronioMemoriaLlm: prep.usarNeuronioMemoriaLlm,
      contexto_cross_sessao: prep.memoria.contextoCrossSessao,
      stream: false,
      timeZone: prep.timeZone,
    });
    return resultadoFromPipeline(resultado, sessionId, prep.selection, prep.resolved);
  };

  try {
    if (deveUsarPersistenciaFirestore()) {
      return await executarComPersistenciaFirestore(uid, rodarPipeline);
    }
    return await rodarPipeline();
  } finally {
    process.chdir(prep.prevCwd);
  }
}

export async function executarChatMobileStream(
  message: string,
  callbacks: ChatStreamCallbacks,
  sessionId?: string,
  attachments?: ChatAttachmentInput[],
  llm?: Partial<LlmProviderSelection>,
  userDisplayName?: string,
  uid?: string | null,
  planId: PlanId = "free",
  timeZone?: string,
  reasoningEnabled?: boolean,
  reasoningEffort?: "low" | "medium" | "high",
  documents?: ChatDocumentInput[],
  pesquisaProfunda?: boolean,
  local?: LocalClimaMobile,
  modoTecnico?: boolean,
  documentosAtivo?: boolean,
  modoAgentico?: boolean,
  moduloFinancas?: boolean,
  reenvio?: ReenvioSessaoMobile,
  personalProvider?: PersonalLlmProviderInput,
  imagemBaseEdicao?: string,
): Promise<ChatMobileResult> {
  if (!isStreamSupported() && !personalProvider) {
    return executarChatMobile(
      message,
      sessionId,
      attachments,
      llm,
      userDisplayName,
      uid,
      planId,
      timeZone,
      reasoningEnabled,
      reasoningEffort,
      documents,
      pesquisaProfunda,
      local,
      modoTecnico,
      documentosAtivo,
      modoAgentico,
      moduloFinancas,
      reenvio,
      personalProvider,
      imagemBaseEdicao,
    );
  }

  const prep = await prepararChatMobile(
    message,
    sessionId,
    attachments,
    llm,
    userDisplayName,
    uid,
    planId,
    timeZone,
    reasoningEnabled,
    reasoningEffort,
    documents,
    pesquisaProfunda,
    local,
    modoTecnico,
    documentosAtivo,
    modoAgentico,
    moduloFinancas,
    reenvio,
    personalProvider,
  );

  const rodarPipeline = async () => {
    // ── A rotina TAMBÉM aqui ────────────────────────────────────────────────────
    //
    // Há DOIS caminhos de resposta: este (streaming, o que o app usa de facto) e o normal.
    // Liguei a rotina só no outro, e o resultado apareceu em campo na primeira tentativa do
    // Ethan: ela respondeu-lhe «o módulo de rotina não tá disponível aqui nesse ambiente» —
    // que é, à letra, a minha própria mensagem de erro para quando as mãos não chegam.
    //
    // Ela TENTOU. Não tinha mão. E eu tinha-lhe dito que estava tudo no ar.
    //
    // A lição não é «esqueci uma linha»: é que testei o pipeline pelo caminho que EU chamo
    // nas sondas, e não pelo caminho que o APP chama. Uma sonda que não passa por onde o
    // utilizador passa mede outra coisa.
    const db = getAdminFirestore();
    // Só a rotina que VIGORA hoje: de férias, a Luna vê a rotina de férias — não o trabalho.
    // Sem isto, ela via todos os blocos misturados e cobrava o que estava «desligado».
    const rotinaCrua = uid && db ? await lerRotina(db, uid) : [];
    const rotinaSets = uid && db ? await lerRotinaSets(db, uid) : [];
    const rotina = blocosDaRotinaVigente(rotinaCrua, rotinaSets, hojeISOnoFuso(timeZone));
    const rotinaRegistos = uid && db && rotina.length ? await lerRegistosRotina(db, uid) : [];
    // Esta conversa já pariu algum documento? Se sim, o pipeline baixa a régua do agêntico:
    // um «escreve mais narrativo» vira edição do documento, mesmo sem citar a palavra.
    const temDocumentos =
      prep.documentosAtivo && uid && db && sessionId
        ? await conversaTemDocumentos(uid, sessionId)
        : false;
    const blocoFinancasPrevia =
      prep.financasNoTurno && uid
        ? await montarBlocoFinancasPrevia(uid, prep.timeZone)
        : undefined;

    // Conta as imagens geradas espiando os mesmos eventos que já sobem pro app.
    const contador = criarContadorImagens(callbacks.onAcao);

    const resultado = await prep.core.executarPipelineCompleto(prep.mensagem, {
      sessaoId: prep.sidPipeline,
      config: prep.config,
      ambiente: "orbit_mobile",
      detalhe_ambiente: prep.detalheAmbiente,
      interlocutor: prep.interlocutor,
      gerarResposta: true,
      raciocinioAtivo: prep.raciocinioAtivo,
      raciocinioEffort: prep.raciocinioEffort,
      pesquisaProfunda: prep.pesquisaProfunda,
      modoTecnico: prep.modoTecnico,
      documentosAtivo: prep.documentosAtivo,
      forcarAgentico: prep.forcarAgentico,
      moduloFinancas: prep.moduloFinancas,
      blocoFinancasPrevia,
      conversaTemDocumentos: temDocumentos,
      usarNeuronioMemoriaLlm: prep.usarNeuronioMemoriaLlm,
      contexto_cross_sessao: prep.memoria.contextoCrossSessao,
      anexosImagem: prep.anexosImagem,
      anexosDocumento: prep.anexosDocumento,
      rotina,
      rotina_registos: rotinaRegistos,
      rotinaDeps:
        uid && db
          ? maosDaRotina(db, uid, prep.timeZone, sessionId ?? null, imagemBaseEdicao)
          : undefined,
      stream: true,
      timeZone: prep.timeZone,
      local: prep.local,
      onStatusHint: (hint) => {
        const phase = mapStatusHint(hint);
        if (phase) callbacks.onStatus?.(phase, rotuloAmigavel(hint));
      },
      onStreamReasoningDelta: callbacks.onReasoningDelta,
      onStreamContentDelta: callbacks.onContentDelta,
      onAcaoAgentico: contador.onAcao,
    });
    return resultadoFromPipeline(
      resultado,
      sessionId,
      prep.selection,
      prep.resolved,
      {
        imagensGeradas: contador.estado.imagensGeradas,
        pesquisaProfundaRodou: prep.pesquisaProfunda,
      },
      contador.estado.imagens,
    );
  };

  try {
    if (deveUsarPersistenciaFirestore() && uid) {
      return await executarComPersistenciaFirestore(uid, rodarPipeline);
    }
    return await rodarPipeline();
  } finally {
    process.chdir(prep.prevCwd);
  }
}
