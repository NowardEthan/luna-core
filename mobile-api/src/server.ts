import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

import { ZodError } from "zod";

import {
  isFirebaseAdminConfigured,
  isFirebaseAuthRequired,
  verifyFirebaseBearer,
} from "./firebaseAdmin.js";
import { apagarContaDoUsuario } from "./apagarConta.js";
import { buscarNaConversa } from "./buscarConversa.js";
import { deveUsarPersistenciaFirestore } from "./persistenciaFirestore.js";
import { persistChatTurn } from "./firestoreChat.js";
import { notifyLunaReply } from "./pushNotify.js";
import { buscarTurnoCacheado } from "./idempotenciaChat.js";
import {
  executarChatMobile,
  executarChatMobileStream,
  type ChatStreamCallbacks,
  type ChatMobileResult,
  type PersonalLlmProviderInput,
} from "./loadCore.js";
import { isCoreBuilt, resolveLunaCorePath } from "./resolveCorePath.js";
import { isSttConfigured, transcribeAudio, TranscribeRequestSchema } from "./transcribeStt.js";
import {
  describeImages,
  isVisionConfigured,
  VisionRequestSchema,
} from "./describeVision.js";
import {
  extractDocuments,
  ExtractDocumentsRequestSchema,
  isDocumentExtractAvailable,
} from "./extractDocuments.js";
import {
  assertTokensAvailable,
  consumeTokens,
  getQuotaSnapshot,
  getUserPlanId,
  QuotaExceededError,
  resolveQuotaForRequest,
  type QuotaRequestMode,
} from "./billing/quotaService.js";
import {
  consumeReducedTokens,
  ReducedQuotaExceededError,
} from "./billing/reducedQuota.js";
import {
  estimarApiTokensChat,
  estimarCustoMinimoChat,
  estimarInputTokensChat,
  estimarTokensChat,
  estimarTokensDocumentos,
  estimarTokensImagensGeradas,
  estimarTokensPesquisaProfunda,
  estimarTokensTranscricao,
  estimarTokensVisao,
  reservaTokensImagemSePedido,
} from "./billing/tokenEstimate.js";
import {
  REDUCED_LLM_SELECTION,
  resolveLlmProviderSelection,
  type LlmProviderSelection,
} from "./llmProviders.js";
import { planIdForLlmRouting } from "./billing/planModelPolicy.js";
import type { PlanId } from "./billing/planMapping.js";
import {
  isAnyLlmProviderConfigured,
  isStreamSupported,
  listProviderOptionsForHealth,
  listProviderOptionsForUi,
} from "./llmProviders.js";
import { testPersonalProvider } from "./personalProvider.js";
import { handleBillingRoute, isBillingConfigured } from "./billing/billingRoutes.js";
import { generateRosaryReflection } from "./rosaryReflection.js";
import { gerarTituloConversa } from "./gerarTituloConversa.js";
import {
  AsterSupportRequestSchema,
  asterSupportKey,
  isAsterAuthorized,
  isAsterSupportConfigured,
  responderSuporteAster,
} from "./asterSupport.js";
import {
  checkRateLimit,
  clientIp,
  rateLimitedPayload,
  type RateLimitBucket,
} from "./rateLimit.js";
import {
  ChatRequestSchema,
  type ChatRequest,
  type ChatResponse,
  type ExtractDocumentsResponse,
  type HealthResponse,
  RosaryReflectionRequestSchema,
  type RosaryReflectionResponse,
  TituloConversaRequestSchema,
  type TituloConversaResponse,
  type TranscribeResponse,
  type VisionResponse,
} from "./types.js";
import { mapearErroParaEventoSse } from "../../dist/ux/mapearErroUsuario.js";
import { ehCriadorVerificado } from "./criadorVerificado.js";
import { decidirRotaChat, executarChatRapidoStream } from "./chatRapido.js";
import { conversaTemDocumentos } from "./firestoreDocumentos.js";

/**
 * Carrega o .env da luna-core no arranque, para que LUNA_API_KEY (chat + STT)
 * esteja disponível antes do primeiro /v1/chat — senão /v1/transcribe falha
 * quando um áudio é o primeiro pedido. No Railway as Variables já vêm no env.
 */
function bootstrapEnvFromCore(): void {
  const loadEnvFile = (process as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (typeof loadEnvFile !== "function") return;
  try {
    const envPath = join(resolveLunaCorePath(), ".env");
    if (existsSync(envPath)) loadEnvFile(envPath);
  } catch {
    /* .env opcional — ignora se ausente ou ilegível */
  }
}

bootstrapEnvFromCore();

if (isFirebaseAdminConfigured() && !process.env.LUNA_STORE?.trim()) {
  process.env.LUNA_STORE = "firestore";
}

const HOST = process.env.LUNA_MOBILE_API_HOST?.trim() || "0.0.0.0";
/** Railway injecta PORT; local usa LUNA_MOBILE_API_PORT ou 7742. */
const PORT = Number(process.env.PORT ?? process.env.LUNA_MOBILE_API_PORT ?? 7742);

function corsHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
    ...extra,
  };
}

function sendSseEvent(res: ServerResponse, event: string, data: unknown): void {
  // O usuário pode ter saído do app no meio do stream: escrever num socket morto
  // dispara erro. A geração continua (e a resposta é salva + notificada por push).
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
  // Sem flush, proxies/Node podem bufferizar até o fim — TTFT vira ≈ total.
  const flushable = res as ServerResponse & { flush?: () => void };
  flushable.flush?.();
}

const PSEUDO_TOOL_IMAGEM_TEXTO =
  /\[Tool:\s*(gen_images|generate_image|image_generation|gerar_imagem|edit_image|image_edit|editar_imagem)\s*\]/i;

function textoSeguroContraPseudoToolImagem(texto: string): string {
  if (!PSEUDO_TOOL_IMAGEM_TEXTO.test(texto)) return texto;
  return "Tentei desenhar, mas a imagem nao chegou a sair desta vez. Quer que eu tente de novo?";
}

/** Comentário SSE cru (linha começando com `:`) — o cliente ignora, o proxy vê byte na linha. */
function sendSseHeartbeat(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(": ka\n\n");
  const flushable = res as ServerResponse & { flush?: () => void };
  flushable.flush?.();
}

function sendMappedSseError(res: ServerResponse, erro: unknown): void {
  const detalhe = erro instanceof Error ? erro.stack ?? erro.message : String(erro);
  console.error("[server] SSE error mapped:", detalhe);
  sendSseEvent(res, "error", mapearErroParaEventoSse(erro));
}

/** Nunca deixa vazar o JSON cru de validação (Zod) pro cliente — vira texto de chat se não tratado. */
function friendlyErrorMessage(err: unknown): string {
  if (err instanceof ZodError) {
    const issue = err.issues[0];
    if (issue?.code === "too_big" && issue.type === "array") {
      return `Envie no máximo ${issue.maximum} de cada vez.`;
    }
    if (issue?.code === "too_small" && issue.type === "array") {
      return "Envie pelo menos um item.";
    }
    // Dizer QUAL campo falhou. O «Pedido inválido» genérico escondia a causa: o Ethan
    // via a mensagem no chat e nós dois ficávamos a adivinhar qual anexo tinha problema.
    // Só o caminho do campo — nunca o valor (que pode conter conteúdo dele).
    const campo = issue?.path?.join(".");
    return campo
      ? `Pedido inválido em «${campo}» — ${issue.message}`
      : "Pedido inválido — confira o que foi enviado.";
  }
  return err instanceof Error ? err.message : String(err);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...corsHeaders(extraHeaders),
  });
  res.end(JSON.stringify(payload));
}

/**
 * Anti-rajada (uid + IP). Devolve true se já respondeu 429 `rate_limited`.
 * Não confundir com `quota_exceeded` (carteira do plano).
 */
function denyIfRateLimited(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { uid?: string | null; bucket: RateLimitBucket },
): boolean {
  const decision = checkRateLimit({
    uid: opts.uid,
    ip: clientIp(req),
    bucket: opts.bucket,
  });
  if (decision.ok) return false;
  sendJson(
    res,
    429,
    rateLimitedPayload(decision) satisfies ChatResponse,
    { "retry-after": String(decision.retryAfterSec) },
  );
  return true;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw) as unknown;
}

function readAuthHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers.authorization;
  return typeof raw === "string" ? raw : undefined;
}

function quotaDeniedPayload(err: QuotaExceededError | ReducedQuotaExceededError): {
  ok: false;
  error: string;
  code: "quota_exceeded";
  quotaKind: string;
  resetsAtMs?: number;
  cycle?: "window" | "weekly";
} {
  const kind = err instanceof ReducedQuotaExceededError ? "reduced" : err.kind;
  // Só o QuotaExceededError do plano sabe quando renova — o cliente usa pra "renova em X".
  const detalhes =
    err instanceof QuotaExceededError
      ? { resetsAtMs: err.resetsAtMs, cycle: err.cycle }
      : {};
  return {
    ok: false,
    error: err.message,
    code: "quota_exceeded",
    quotaKind: kind,
    ...detalhes,
  };
}

function chatTimeoutMs(): number {
  const raw = process.env.LUNA_CHAT_TIMEOUT_MS?.trim();
  const n = raw ? Number.parseInt(raw, 10) : 150_000;
  return Number.isFinite(n) && n > 0 ? n : 150_000;
}

// Timeout do streaming SSE — a escada mais folgada (LLM 120s < servidor 150s < streaming).
// Configurável por env; default 180s (360s na pesquisa profunda — várias buscas + cruzar fontes).
function streamTimeoutMs(pesquisaProfunda = false): number {
  const raw = process.env.LUNA_STREAM_TIMEOUT_MS?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return pesquisaProfunda ? 360_000 : 180_000;
}

async function comTimeoutChat<T>(promise: Promise<T>, ms = chatTimeoutMs()): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Demorei mais do que devia pra pensar nessa. Manda de novo? Tô aqui.",
              ),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function denyIfInsufficientTokens(
  auth: Awaited<ReturnType<typeof verifyFirebaseBearer>>,
  tokens: number,
): Promise<QuotaExceededError | null> {
  if (!auth || tokens < 1) return null;
  try {
    await assertTokensAvailable(auth.uid, tokens);
    return null;
  } catch (err) {
    if (err instanceof QuotaExceededError) return err;
    throw err;
  }
}

async function chargeTokens(
  auth: Awaited<ReturnType<typeof verifyFirebaseBearer>>,
  tokens: number,
  opts?: { allowOverdraft?: boolean },
): Promise<void> {
  if (!auth || tokens < 1) return;
  await consumeTokens(auth.uid, tokens, opts);
}

function personalProviderDoTurno(
  auth: Awaited<ReturnType<typeof verifyFirebaseBearer>>,
  parsed: ChatRequest,
): PersonalLlmProviderInput | undefined {
  const personal = parsed.personalProvider;
  if (!personal || personal.enabled === false) return undefined;
  if (!auth?.uid || !ehCriadorVerificado(auth.uid)) {
    throw new Error("Provedor pessoal disponível só para a conta do criador.");
  }
  return personal;
}

function resolverFallbackPadrao(
  parsed: ChatRequest,
  planId: PlanId,
  quotaMode: QuotaRequestMode,
): LlmProviderSelection | null {
  if (quotaMode === "reduced") return REDUCED_LLM_SELECTION;
  return resolveLlmProviderSelection(
    {
      providerId: parsed.providerId,
      modelKey: parsed.modelKey,
    } as Partial<LlmProviderSelection>,
    parsed.message,
    planId,
  )?.selection ?? null;
}

/**
 * Custo das duas "lagostas" que o turno de fato consumiu — imagens geradas + pesquisa profunda.
 * A imagem é cobrada aqui (pós-turno) porque a Luna decide gerar no meio do caminho; aceita um
 * pequeno saque-a-descoberto de uma vez (`allowOverdraft`). A pesquisa também entra no
 * pré-cheque (a flag é sabida antes). Fonte da verdade da imagem: `result.imagens` (URLs
 * reais); cai no contador de billing se a lista não veio.
 */
function custoExtrasLagostas(result: ChatMobileResult): number {
  const qtdImagens = Math.max(
    result.imagens?.length ?? 0,
    result.custosExtras?.imagensGeradas ?? 0,
  );
  const pesquisa = result.custosExtras?.pesquisaProfundaRodou === true;
  return estimarTokensImagensGeradas(qtdImagens) + estimarTokensPesquisaProfunda(pesquisa);
}

type TurnoResolvido = {
  result: ChatMobileResult;
  idempotent: boolean;
  quotaMode?: QuotaRequestMode;
};

async function resolverTurnoChat(params: {
  auth: Awaited<ReturnType<typeof verifyFirebaseBearer>>;
  sessionId: string;
  parsed: ChatRequest;
  llmSelection: LlmProviderSelection;
  planId: PlanId;
  personalProvider?: PersonalLlmProviderInput;
}): Promise<TurnoResolvido> {
  const { auth, sessionId, parsed, llmSelection, planId, personalProvider } = params;

  if (auth && parsed.lunaMessageId) {
    const cached = await buscarTurnoCacheado(auth.uid, sessionId, parsed.lunaMessageId);
    if (cached) {
      return {
        idempotent: true,
        result: {
          text: cached.text,
          sessionId,
          turnCount: 0,
          provider: llmSelection,
          humor_atual: cached.humor_atual,
        },
      };
    }
  }

  const attCount = parsed.attachments?.length ?? 0;
  let quotaMode: QuotaRequestMode = "plan";
  let effectiveSelection = llmSelection;

  if (auth) {
    const quota = await resolveQuotaForRequest(
      auth.uid,
      // Pesquisa profunda e pedido de desenho são sabidos ANTES → reserva no pré-cheque.
      // Se ela decidir desenhar sem o pedido cheirar a isso, a cobrança pós-turno
      // usa allowOverdraft (a lagosta ainda pesa).
      estimarCustoMinimoChat(parsed.message, attCount) +
        estimarTokensPesquisaProfunda(parsed.pesquisaProfunda === true) +
        reservaTokensImagemSePedido(parsed.message),
      estimarInputTokensChat(parsed.message, attCount),
    );
    quotaMode = quota.mode;
    if (quotaMode === "reduced" && !personalProvider) {
      effectiveSelection = REDUCED_LLM_SELECTION;
    }
  }

  const imagemBaseEdicaoEfetiva =
    parsed.imagemBaseEdicao ||
    parsed.attachments?.find((a) => a.mimeType?.startsWith("image/") && a.url)?.url;

  let result: ChatMobileResult;
  try {
    result = await comTimeoutChat(
      executarChatMobile(
        parsed.message,
        sessionId,
        parsed.attachments,
        effectiveSelection,
        parsed.userDisplayName,
        auth?.uid ?? null,
        planId,
        parsed.timeZone,
        parsed.reasoningEnabled,
        parsed.reasoningEffort,
        parsed.documents,
        parsed.pesquisaProfunda,
        parsed.local,
        parsed.modoTecnico,
        parsed.documentosAtivo,
        parsed.modoAgentico,
        parsed.moduloFinancas,
        parsed.reenvio,
        personalProvider,
        imagemBaseEdicaoEfetiva,
      ),
    );
  } catch (err) {
    if (!personalProvider) throw err;
    const fallback = resolverFallbackPadrao(parsed, planId, quotaMode);
    if (!fallback) throw err;
    console.warn(
      `[server] provider pessoal falhou; usando fallback ${fallback.providerId}/${fallback.modelKey}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    effectiveSelection = fallback;
    result = await comTimeoutChat(
      executarChatMobile(
        parsed.message,
        sessionId,
        parsed.attachments,
        fallback,
        parsed.userDisplayName,
        auth?.uid ?? null,
        planId,
        parsed.timeZone,
        parsed.reasoningEnabled,
        parsed.reasoningEffort,
        parsed.documents,
        parsed.pesquisaProfunda,
        parsed.local,
        parsed.modoTecnico,
        parsed.documentosAtivo,
        parsed.modoAgentico,
        parsed.moduloFinancas,
        parsed.reenvio,
        undefined,
        imagemBaseEdicaoEfetiva,
      ),
    );
  }

  if (auth) {
    await persistChatTurn({
      uid: auth.uid,
      sessionId: result.sessionId,
      userMessage: parsed.message,
      userDisplayText: parsed.displayMessage,
      lunaReply: result.text,
      userMessageId: parsed.userMessageId,
      lunaMessageId: parsed.lunaMessageId,
      humor_atual: result.humor_atual,
      imagens: result.imagens,
    });
    if (quotaMode === "plan") {
      const lagostas = custoExtrasLagostas(result);
      await chargeTokens(
        auth,
        estimarTokensChat(parsed.message, result.text, attCount) + lagostas,
        // Lagosta de imagem pode estourar o teto residual — conta mesmo assim.
        { allowOverdraft: lagostas > 0 },
      );
    } else {
      await consumeReducedTokens(
        auth.uid,
        estimarApiTokensChat(parsed.message, result.text, attCount),
        estimarInputTokensChat(parsed.message, attCount),
      );
    }
  }

  return { idempotent: false, result, quotaMode };
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const method = req.method ?? "GET";

  if (method === "OPTIONS") {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  const billingHandled = await handleBillingRoute(
    req,
    res,
    url.pathname,
    sendJson,
    readAuthHeader,
  );
  if (billingHandled) return;

  if (method === "GET" && url.pathname === "/v1/billing/usage") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      console.log(`[server] GET /v1/billing/usage uid=${auth?.uid ?? "none"} isAnonymous=${auth?.isAnonymous ?? "n/a"}`);
      if (isFirebaseAuthRequired() && !auth) {
        return sendJson(res, 401, { ok: false, error: "Autenticação Firebase obrigatória." });
      }
      if (!auth) {
        return sendJson(res, 401, { ok: false, error: "Autenticação Firebase obrigatória." });
      }
      const usage = await getQuotaSnapshot(auth.uid);
      console.log(`[server] GET /v1/billing/usage response uid=${auth.uid} usedTokens=${usage.usedTokens} remaining=${usage.remainingTokens} planId=${usage.planId}`);
      return sendJson(res, 200, { ok: true, usage });
    } catch (err) {
      const message = friendlyErrorMessage(err);
      return sendJson(res, 500, { ok: false, error: message });
    }
  }

  if (method === "POST" && url.pathname === "/v1/account/delete") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      // Apagar é irreversível: exige um token válido SEMPRE, mesmo onde a auth é opcional.
      if (!auth) {
        return sendJson(res, 401, { ok: false, error: "Autenticação Firebase obrigatória." });
      }
      await apagarContaDoUsuario(auth.uid);
      console.log(`[server] POST /v1/account/delete uid=${auth.uid} CONTA APAGADA`);
      return sendJson(res, 200, { ok: true, deleted: true });
    } catch (err) {
      const message = friendlyErrorMessage(err);
      return sendJson(res, 500, { ok: false, error: message });
    }
  }

  if (method === "POST" && url.pathname === "/v1/conversa/buscar") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      if (isFirebaseAuthRequired() && !auth) {
        return sendJson(res, 401, { ok: false, error: "Autenticação Firebase obrigatória." });
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "buscar" })) return;
      const body = (await readJson(req)) as {
        query?: unknown;
        mensagens?: unknown;
      };
      const query = typeof body.query === "string" ? body.query : "";
      const mensagens = Array.isArray(body.mensagens) ? (body.mensagens as never[]) : [];
      const resultado = await buscarNaConversa(query, mensagens);
      return sendJson(res, resultado.ok ? 200 : 400, resultado);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: friendlyErrorMessage(err) });
    }
  }

  if (method === "POST" && url.pathname === "/v1/conversa/titulo") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      if (isFirebaseAuthRequired() && !auth) {
        return sendJson(res, 401, {
          ok: false,
          error: "Autenticação Firebase obrigatória.",
        } satisfies TituloConversaResponse);
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "titulo" })) return;
      const body = await readJson(req);
      const parsed = TituloConversaRequestSchema.parse(body);
      const title = await gerarTituloConversa(parsed.mensagens, parsed.tituloAtual);
      return sendJson(res, 200, { ok: true, title } satisfies TituloConversaResponse);
    } catch (err) {
      const message = friendlyErrorMessage(err);
      return sendJson(res, 400, { ok: false, error: message } satisfies TituloConversaResponse);
    }
  }

  if (method === "POST" && url.pathname === "/v1/aster/support") {
    if (!asterSupportKey()) {
      return sendJson(res, 503, { ok: false, error: "Suporte do Aster não configurado." });
    }
    const keyHeader = req.headers["x-aster-key"];
    if (!isAsterAuthorized(typeof keyHeader === "string" ? keyHeader : readAuthHeader(req))) {
      return sendJson(res, 401, { ok: false, error: "Chave do Aster inválida." });
    }
    try {
      const parsed = AsterSupportRequestSchema.parse(await readJson(req));
      if (denyIfRateLimited(req, res, { uid: `aster_${parsed.memberId}`, bucket: "aster" })) return;
      const result = await responderSuporteAster(parsed);
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      const status = err instanceof ZodError || err instanceof SyntaxError ? 400 : 502;
      return sendJson(res, status, { ok: false, error: friendlyErrorMessage(err) });
    }
  }

  if (method === "POST" && url.pathname === "/v1/rosary/reflection") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      if (isFirebaseAuthRequired() && !auth) {
        return sendJson(res, 401, { ok: false, error: "Autenticação Firebase obrigatória." } satisfies RosaryReflectionResponse);
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "rosary" })) return;
      const body = await readJson(req);
      const parsed = RosaryReflectionRequestSchema.parse(body);
      const text = await generateRosaryReflection(parsed);
      return sendJson(res, 200, { ok: true, text } satisfies RosaryReflectionResponse);
    } catch (err) {
      const message = friendlyErrorMessage(err);
      return sendJson(res, 400, { ok: false, error: message } satisfies RosaryReflectionResponse);
    }
  }

  if (method === "POST" && url.pathname === "/v1/personal-provider/test") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      if (isFirebaseAuthRequired() && !auth) {
        return sendJson(res, 401, { ok: false, error: "Autenticacao Firebase obrigatoria." });
      }
      const body = await readJson(req);
      const parsed = ChatRequestSchema.shape.personalProvider.unwrap().parse(body);
      const personalProvider = personalProviderDoTurno(auth, {
        message: "teste",
        personalProvider: parsed,
      } as ChatRequest);
      if (!personalProvider) {
        return sendJson(res, 400, { ok: false, error: "Provedor pessoal nao informado." });
      }
      const result = await testPersonalProvider(personalProvider);
      return sendJson(res, result.ok ? 200 : 400, result);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: friendlyErrorMessage(err) });
    }
  }

  if (method === "GET" && url.pathname === "/health") {
    const corePath = resolveLunaCorePath();
    const firebaseConfigured = isFirebaseAdminConfigured();
    const llmProviders = listProviderOptionsForHealth().map((o) => ({
      providerId: o.providerId,
      modelKey: o.modelKey,
      label: o.label,
      description: o.description,
      modelId: o.modelId,
    }));
    const payload: HealthResponse = {
      ok: true,
      service: "luna-mobile-api",
      corePath,
      coreReady: isCoreBuilt(corePath),
      llmConfigured: isAnyLlmProviderConfigured(),
      sttConfigured: isSttConfigured(),
      visionConfigured: isVisionConfigured(),
      // O app precisa saber se ESTE servidor já aceita anexo por URL do Storage —
      // um deploy antigo rejeitaria o pedido (o schema exigia imageBase64).
      attachmentUrlSupported: true,
      // O marcador existe porque `ok: true` só prova que ALGUM deploy está de pé — e eu já
      // disse ao Ethan que uma coisa estava no ar quando quatro deploys seguidos tinham
      // falhado. Cada linha aqui é uma afirmação verificável sobre ESTE binário.
      features: {
        recallEntreConversas: true,
        diarioSono: true,
        leitorDeArquivos: true,
        linhaDeRevisao: true,
        neuronioObjecao: true,
        verificadorPremissa: true,
        neuronioRotina: true,
        maosDaRotina: true,
        rotinasProgramaveis: true,
        apagarConta: true,
        buscaSemantica: true,
        dietaWritingLeve: true,
        gatePrevozLeve: true,
        /** Carteira 2026-08: chat barato; cobra imagem gerada + pesquisa profunda. */
        carteiraLagostas: true,
        /** Resposta de cota inclui resetsAtMs/cycle pro cliente mostrar "renova em X". */
        quotaResetsAtMs: true,
        /** Persiste imagens[] no Firestore + guarda anti-mentira sem URL. */
        imagemPersistidaComGuarda: true,
        /** Imagem gerada debita de verdade (overdraft pós-turno) + rota Seedream/Riverflow. */
        imagemCotaERoteamento: true,
        /** Cota estourada = 429 duro (sem bypass «modo reduzido» no OpenRouter). */
        cotaHardStop: true,
        /** Swipe/ref + estilo → i2i na base (não gerar_imagem do zero). */
        imagemRefContinuidade: true,
        /** Anti-rajada uid+IP; 429 `rate_limited` ≠ `quota_exceeded`. */
        rateLimit: true,
        /** Batiza conversa no servidor (sem OpenRouter no APK). */
        tituloConversa: true,
        asterSupport: isAsterSupportConfigured(),
        /** Orientação + autoauditoria de artefatos (coleiras pré/pós + índice no retorno). */
        auditoriaArtefato: true,
        /** Qwen 3.6 Plus — desligado; default pago voltou pro DeepSeek V4 Pro. */
        qwenPlusAgentico: false,
        /** DeepSeek V4 Pro no modelo pago (prosa/livro) + coleiras de artefato. */
        deepseekV4ProAgentico: true,
        /** Raciocínio interno (thinking) pedido em pt-BR. */
        thinkingPtBr: true,
        /** Stream de thinking com porteiro anti-vazamento + done sanitizado. */
        thinkingSanitizado: true,
        /** Artefato na conversa + pedido ambíguo → cartão continuar vs criar outro. */
        escolhaArtefato: true,
        /** Cânone com CRUD pontual (adicionar/editar/apagar/ler/limpar). */
        canoneCrud: true,
        /** Anti-loop: bloqueia ping-pong de ler_secao no mesmo turno agentico. */
        antiLoopSecaoArtefato: true,
        /** Plano: marca todos os ☐ + exige fala de fecho com o usuário. */
        planoFechoComFala: true,
        /** A6.1 — stream de content/reasoning no loop com tools. */
        streamAgenticoFino: true,
        /** A6.2 — tool consultar_neuronio (orientação/auditoria). */
        neuronioSubagente: true,
        /** A6.3 — canone + pesquisa no consultar_neuronio. */
        neuronioEspecialistas: true,
        /** Diretriz: fato do mundo → web_search antes de afirmar (treino não é fonte atual). */
        pesquisaPreferencialWeb: true,
        /** Stream: `ready` antes do persist; `done` depois (Lab novo ouve ready). */
        streamReadyAntesPersistir: true,
        /** Pesquisa profunda não corta no meio (rodadas/timeout/cruzar fontes). */
        pesquisaProfundaCompleta: true,
        /** Não vaza «já terminei» antes da coleira; marca último ☐ se teimar. */
        planoFechoSemVazarStream: true,
        visaoFalhaHonesta: true,
        /** Se video_url falhar no provedor, o core tenta reenviar o vídeo como data URL. */
        videoUrlBase64Retry: true,
        /** Se o vídeo inteiro falhar, a Luna analisa o frame JPEG enviado pelo app. */
        videoFrameFallback: true,
        personalClaudeByok: true,
        chatRapido: true,
        pseudoToolImagemExecutada: true,
        pseudoToolImagemGateStream: true,
        imagemSemReasoningToolCall: true,
        imagemToolChoiceForcado: true,
        imagemAceitePromptVisual: true,
      },
      // Railway injeta o SHA. Sem isto, nenhum marcador booleano distingue o deploy novo do
      // velho depois da primeira vez.
      commit: (process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.GIT_COMMIT ?? "").slice(0, 7) || undefined,
      documentExtractAvailable: isDocumentExtractAvailable(),
      firebaseConfigured,
      firebaseAuthRequired: isFirebaseAuthRequired(),
      billingConfigured: isBillingConfigured(),
      llmProviders,
      streamSupported: isStreamSupported(),
      lunaStore: process.env.LUNA_STORE ?? "sqlite",
      webSearchConfigured: Boolean(
        process.env.TAVILY_API_KEY?.trim() || process.env.WEB_SEARCH_API_KEY?.trim(),
      ),
    };
    return sendJson(res, payload.coreReady && payload.llmConfigured ? 200 : 503, payload);
  }

  if (method === "POST" && url.pathname === "/v1/chat") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      if (isFirebaseAuthRequired() && !auth) {
        const payload: ChatResponse = {
          ok: false,
          error: "Autenticação Firebase obrigatória. Envia Authorization: Bearer <idToken>.",
        };
        return sendJson(res, 401, payload);
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "chat" })) return;

      const body = await readJson(req);
      const parsed = ChatRequestSchema.parse(body);
      const sessionId = parsed.sessionId ?? crypto.randomUUID();

      let planId: PlanId = "free";
      if (auth && !auth.isAnonymous) {
        planId = planIdForLlmRouting(auth.uid, await getUserPlanId(auth.uid));
      }

      const personalProvider = personalProviderDoTurno(auth, parsed);
      const resolvedLlm = personalProvider
        ? null
        : resolveLlmProviderSelection(
            {
              providerId: parsed.providerId,
              modelKey: parsed.modelKey,
            } as Partial<LlmProviderSelection>,
            parsed.message,
            planId,
          );
      if (!personalProvider && !resolvedLlm) {
        const payload: ChatResponse = {
          ok: false,
          error: "Nenhum provedor de LLM configurado para este plano.",
        };
        return sendJson(res, 503, payload);
      }
      const llmSelection = personalProvider
        ? ({ providerId: "personal", modelKey: "default" } as LlmProviderSelection)
        : resolvedLlm!.selection;

      let turno: TurnoResolvido;
      try {
        turno = await resolverTurnoChat({
          auth,
          sessionId,
          parsed,
          llmSelection,
          planId,
          personalProvider,
        });
      } catch (err) {
        if (err instanceof QuotaExceededError || err instanceof ReducedQuotaExceededError) {
          return sendJson(res, 429, quotaDeniedPayload(err) satisfies ChatResponse);
        }
        throw err;
      }

      const { result, idempotent, quotaMode } = turno;

      const payload: ChatResponse = {
        ok: true,
        text: result.text,
        sessionId: result.sessionId,
        turnCount: result.turnCount,
        providerId: result.provider.providerId,
        modelKey: result.provider.modelKey,
        providerReason: result.providerReason,
        autoMode: result.autoMode,
        humor_atual: result.humor_atual,
        idempotent,
        quotaMode,
      };
      return sendJson(res, 200, payload);
    } catch (err) {
      const message = err instanceof Error ? err.stack ?? err.message : String(err);
      console.error("[server] /v1/chat error:", message);
      const payload: ChatResponse = { ok: false, error: friendlyErrorMessage(err) };
      return sendJson(res, 400, payload);
    }
  }

  if (method === "POST" && url.pathname === "/v1/chat/stream") {
    let sseStarted = false;
    // Heartbeat: um comentário SSE inócuo a cada ~10s. Durante a geração de um argumento
    // grande de tool-call (ex.: o `conteudo` de criar_documento), NENHUM byte visível flui —
    // o `onContentDelta` só dispara pra conteúdo, não pros argumentos da ferramenta. Sem isso,
    // o proxy da Railway acha a conexão ociosa e manda RST_STREAM (o "stream was reset: cancel").
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    // O usuário pode sair do app no meio da resposta. Não abortamos a geração —
    // ela termina, é salva, e avisamos por push (ver notifyLunaReply abaixo).
    let clientGone = false;
    req.on("close", () => {
      clientGone = true;
    });
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      if (isFirebaseAuthRequired() && !auth) {
        const payload: ChatResponse = {
          ok: false,
          error: "Autenticação Firebase obrigatória. Envia Authorization: Bearer <idToken>.",
        };
        return sendJson(res, 401, payload);
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "chat" })) return;

      const body = await readJson(req);
      const parsed = ChatRequestSchema.parse(body);
      const sessionId = parsed.sessionId ?? crypto.randomUUID();

      let planId: PlanId = "free";
      if (auth && !auth.isAnonymous) {
        planId = planIdForLlmRouting(auth.uid, await getUserPlanId(auth.uid));
      }

      const personalProvider = personalProviderDoTurno(auth, parsed);
      const resolvedLlm = personalProvider
        ? null
        : resolveLlmProviderSelection(
            {
              providerId: parsed.providerId,
              modelKey: parsed.modelKey,
            } as Partial<LlmProviderSelection>,
            parsed.message,
            planId,
          );
      if (!personalProvider && !resolvedLlm) {
        const payload: ChatResponse = {
          ok: false,
          error: "Nenhum provedor de LLM configurado para este plano.",
        };
        return sendJson(res, 503, payload);
      }
      const llmSelection = personalProvider
        ? ({ providerId: "personal", modelKey: "default" } as LlmProviderSelection)
        : resolvedLlm!.selection;

      if (auth && parsed.lunaMessageId) {
        const cached = await buscarTurnoCacheado(auth.uid, sessionId, parsed.lunaMessageId);
        if (cached) {
          const cachedText = textoSeguroContraPseudoToolImagem(cached.text);
          res.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
            ...corsHeaders(),
          });
          sendSseEvent(res, "content", { delta: cachedText });
          sendSseEvent(res, "done", {
            text: cachedText,
            sessionId,
            providerId: llmSelection.providerId,
            modelKey: llmSelection.modelKey,
            turnCount: 0,
            humor_atual: cached.humor_atual,
            idempotent: true,
          });
          res.end();
          return;
        }
      }

      const streamAttCount = parsed.attachments?.length ?? 0;
      let streamQuotaMode: QuotaRequestMode = "plan";
      let streamSelection = llmSelection;

      if (auth) {
        const quota = await resolveQuotaForRequest(
          auth.uid,
          estimarCustoMinimoChat(parsed.message, streamAttCount) +
            estimarTokensPesquisaProfunda(parsed.pesquisaProfunda === true) +
            reservaTokensImagemSePedido(parsed.message),
          estimarInputTokensChat(parsed.message, streamAttCount),
        );
        streamQuotaMode = quota.mode;
        if (streamQuotaMode === "reduced" && !personalProvider) {
          streamSelection = REDUCED_LLM_SELECTION;
        }
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...corsHeaders(),
      });
      sseStarted = true;
      let contentEnviado = false;

      // A5 (presença percebida): sinal IMEDIATO de que a Luna está aqui. O cliente mostra
      // o "pensando" em milissegundos, sem esperar a 1ª fase do pipeline — TTFT sentido ~0,
      // mesmo no turno fundo. Também força o flush dos headers do SSE por proxies que bufferizam.
      sendSseEvent(res, "status", { phase: "analysing" });

      const streamMs = streamTimeoutMs(parsed.pesquisaProfunda === true);
      const streamTimeout = setTimeout(() => {
        clearInterval(heartbeat);
        sendMappedSseError(res, new Error(`Timeout de streaming (${Math.round(streamMs / 1000)}s).`));
        res.end();
      }, streamMs);

      // Mantém a linha viva mesmo nos silêncios (geração de argumento de tool grande).
      heartbeat = setInterval(() => sendSseHeartbeat(res), 10_000);

      let contentBufferSeguro = "";
      let contentSuprimidoPorPseudoTool = false;
      const enviarContentSeguro = (delta = "", force = false) => {
        if (contentSuprimidoPorPseudoTool) return;
        contentBufferSeguro += delta;
        if (PSEUDO_TOOL_IMAGEM_TEXTO.test(contentBufferSeguro)) {
          contentBufferSeguro = "";
          contentSuprimidoPorPseudoTool = true;
          return;
        }
        if (!contentBufferSeguro) return;
        if (force || contentBufferSeguro.length > 512) {
          const emitir = force
            ? contentBufferSeguro
            : contentBufferSeguro.slice(0, contentBufferSeguro.length - 512);
          contentBufferSeguro = force ? "" : contentBufferSeguro.slice(-512);
          if (emitir) {
            contentEnviado = true;
            sendSseEvent(res, "content", { delta: emitir });
          }
        }
      };

      const streamCallbacks: ChatStreamCallbacks = {
        onStatus: (phase, label) => sendSseEvent(res, "status", { phase, label }),
        onReasoningDelta: (delta) => sendSseEvent(res, "reasoning", { delta }),
        onContentDelta: (delta) => {
          enviarContentSeguro(delta);
        },
        onAcao: (acao) => sendSseEvent(res, "acao", acao),
      };
      const imagemBaseEdicaoEfetiva =
        parsed.imagemBaseEdicao ||
        parsed.attachments?.find((a) => a.mimeType?.startsWith("image/") && a.url)?.url;

      // Chat rápido: conversa simples vai com UMA chamada ao modelo (ver chatRapido.ts).
      const rota = await decidirRotaChat(parsed, () =>
        auth ? conversaTemDocumentos(auth.uid, sessionId) : Promise.resolve(false),
      );
      if (parsed.modoRapido) {
        console.log(`[chat_rota] rapido=${rota.rapido ? "sim" : "nao"} motivo=${rota.motivo}`);
      }

      let result: ChatMobileResult | undefined;
      if (rota.rapido) {
        try {
          result = await executarChatRapidoStream({
            message: parsed.message,
            displayMessage: parsed.displayMessage,
            callbacks: streamCallbacks,
            sessionId,
            uid: auth?.uid ?? null,
            planId,
            selection: streamSelection,
            userDisplayName: parsed.userDisplayName,
            timeZone: parsed.timeZone,
            local: parsed.local,
            reasoningEnabled: parsed.reasoningEnabled,
            reasoningEffort: parsed.reasoningEffort,
            reenvio: parsed.reenvio,
            personalProvider,
          });
        } catch (err) {
          // Já saiu texto pro app? Não dá pra recomeçar sem duplicar — propaga o erro.
          if (contentEnviado) throw err;
          console.warn(
            `[chat_rota] caminho rápido falhou; seguindo pelo completo: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          contentBufferSeguro = "";
        }
      }

      if (!result) {
        try {
          result = await executarChatMobileStream(
            parsed.message,
            streamCallbacks,
            sessionId,
            parsed.attachments,
            streamSelection,
            parsed.userDisplayName,
            auth?.uid ?? null,
            planId,
            parsed.timeZone,
            parsed.reasoningEnabled,
            parsed.reasoningEffort,
            parsed.documents,
            parsed.pesquisaProfunda,
            parsed.local,
            parsed.modoTecnico,
            parsed.documentosAtivo,
            parsed.modoAgentico,
            parsed.moduloFinancas,
            parsed.reenvio,
            personalProvider,
            imagemBaseEdicaoEfetiva,
          );
        } catch (err) {
          if (!personalProvider) throw err;
          const fallback = resolverFallbackPadrao(parsed, planId, streamQuotaMode);
          if (!fallback) throw err;
          console.warn(
            `[server] provider pessoal stream falhou; usando fallback ${fallback.providerId}/${fallback.modelKey}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          sendSseEvent(res, "status", {
            phase: "writing",
            label: "Provider pessoal falhou; usando Orbit padrao...",
          });
          streamSelection = fallback;
          result = await executarChatMobileStream(
            parsed.message,
            streamCallbacks,
            sessionId,
            parsed.attachments,
            fallback,
            parsed.userDisplayName,
            auth?.uid ?? null,
            planId,
            parsed.timeZone,
            parsed.reasoningEnabled,
            parsed.reasoningEffort,
            parsed.documents,
            parsed.pesquisaProfunda,
            parsed.local,
            parsed.modoTecnico,
            parsed.documentosAtivo,
            parsed.modoAgentico,
            parsed.moduloFinancas,
            parsed.reenvio,
            undefined,
            imagemBaseEdicaoEfetiva,
          );
        }
      }

      clearTimeout(streamTimeout);
      clearInterval(heartbeat);

      const textoSeguro = textoSeguroContraPseudoToolImagem(result.text);
      if (textoSeguro !== result.text) {
        contentBufferSeguro = "";
        contentSuprimidoPorPseudoTool = true;
        result = { ...result, text: textoSeguro };
      } else {
        enviarContentSeguro("", true);
      }

      // Rede de segurança: se o provedor não streamou (ex.: flag antiga), ainda
      // emite um content antes do fecho — o cliente/harness mede TTFT pelo content.
      if (!contentEnviado && result.text.trim()) {
        sendSseEvent(res, "content", { delta: result.text });
      }

      const payloadFecho = {
        text: result.text,
        reasoning: result.reasoning,
        sessionId: result.sessionId,
        providerId: result.provider.providerId,
        modelKey: result.provider.modelKey,
        turnCount: result.turnCount,
        providerReason: result.providerReason,
        autoMode: result.autoMode,
        humor_atual: result.humor_atual,
        quotaMode: streamQuotaMode,
        idempotent: false,
      };

      // `ready` = geração acabou (texto/tools). Clientes novos liberam o composer aqui,
      // sem esperar Firestore/billing. APK antigo ignora e só reage ao `done`.
      sendSseEvent(res, "ready", payloadFecho);

      // Quem saiu ANTES do ready ainda não viu a fala — aí sim push depois de persistir.
      const desconectouAntesDoReady = clientGone;

      if (auth) {
        await persistChatTurn({
          uid: auth.uid,
          sessionId: result.sessionId,
          userMessage: parsed.message,
          userDisplayText: parsed.displayMessage,
          lunaReply: result.text,
          userMessageId: parsed.userMessageId,
          lunaMessageId: parsed.lunaMessageId,
          humor_atual: result.humor_atual,
          imagens: result.imagens,
        });

        if (desconectouAntesDoReady) {
          void notifyLunaReply(auth.uid, result.sessionId, result.text);
        }

        if (streamQuotaMode === "plan") {
          const lagostas = custoExtrasLagostas(result);
          await chargeTokens(
            auth,
            estimarTokensChat(parsed.message, result.text, streamAttCount) + lagostas,
            { allowOverdraft: lagostas > 0 },
          );
        } else {
          await consumeReducedTokens(
            auth.uid,
            estimarApiTokensChat(parsed.message, result.text, streamAttCount),
            estimarInputTokensChat(parsed.message, streamAttCount),
          );
        }
      }

      // `done` depois do persist — compatível com Lab que ainda não ouve `ready`.
      sendSseEvent(res, "done", payloadFecho);
      res.end();
    } catch (err) {
      clearInterval(heartbeat);
      const message = err instanceof Error ? err.stack ?? err.message : String(err);
      console.error("[server] /v1/chat/stream error:", message);
      if (sseStarted) {
        sendMappedSseError(res, err);
        res.end();
      } else if (err instanceof QuotaExceededError || err instanceof ReducedQuotaExceededError) {
        return sendJson(res, 429, quotaDeniedPayload(err) satisfies ChatResponse);
      } else {
        const message = friendlyErrorMessage(err);
        const payload: ChatResponse = { ok: false, error: message };
        return sendJson(res, 400, payload);
      }
    }
    return;
  }

  if (method === "POST" && url.pathname === "/v1/transcribe") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      if (isFirebaseAuthRequired() && !auth) {
        const payload: TranscribeResponse = {
          ok: false,
          error: "Autenticação Firebase obrigatória.",
        };
        return sendJson(res, 401, payload);
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "stt" })) return;

      const body = await readJson(req);
      const parsed = TranscribeRequestSchema.parse(body);

      const denied = await denyIfInsufficientTokens(auth, estimarTokensTranscricao(""));
      if (denied) {
        return sendJson(res, 429, quotaDeniedPayload(denied) satisfies TranscribeResponse);
      }

      const text = await transcribeAudio(parsed);
      await chargeTokens(auth, estimarTokensTranscricao(text));
      const payload: TranscribeResponse = { ok: true, text };
      return sendJson(res, 200, payload);
    } catch (err) {
      const message = friendlyErrorMessage(err);
      const payload: TranscribeResponse = { ok: false, error: message };
      return sendJson(res, 400, payload);
    }
  }

  if (method === "POST" && url.pathname === "/v1/vision") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      console.log(`[server] /v1/vision auth uid=${auth?.uid ?? "none"} isAnonymous=${auth?.isAnonymous ?? "n/a"}`);
      if (isFirebaseAuthRequired() && !auth) {
        const payload: VisionResponse = {
          ok: false,
          error: "Autenticação Firebase obrigatória.",
        };
        return sendJson(res, 401, payload);
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "vision" })) return;

      const body = await readJson(req);
      const parsed = VisionRequestSchema.parse(body);
      console.log(`[server] /v1/vision images=${parsed.images.length}`);

      const denied = await denyIfInsufficientTokens(
        auth,
        estimarTokensVisao(parsed.images.length),
      );
      if (denied) {
        console.log(`[server] /v1/vision quota denied`);
        return sendJson(res, 429, quotaDeniedPayload(denied) satisfies VisionResponse);
      }

      const descriptions = await describeImages(parsed);
      await chargeTokens(auth, estimarTokensVisao(parsed.images.length));
      console.log(`[server] /v1/vision ok descriptions=${descriptions.length}`);
      const payload: VisionResponse = { ok: true, descriptions };
      return sendJson(res, 200, payload);
    } catch (err) {
      const message = friendlyErrorMessage(err);
      console.log(`[server] /v1/vision error`, message);
      const payload: VisionResponse = { ok: false, error: message };
      return sendJson(res, 400, payload);
    }
  }

  if (method === "POST" && url.pathname === "/v1/extract-documents") {
    try {
      const auth = await verifyFirebaseBearer(readAuthHeader(req));
      console.log(`[server] /v1/extract-documents auth uid=${auth?.uid ?? "none"} isAnonymous=${auth?.isAnonymous ?? "n/a"}`);
      if (isFirebaseAuthRequired() && !auth) {
        const payload: ExtractDocumentsResponse = {
          ok: false,
          error: "Autenticação Firebase obrigatória.",
        };
        return sendJson(res, 401, payload);
      }
      if (denyIfRateLimited(req, res, { uid: auth?.uid, bucket: "extract" })) return;

      const body = await readJson(req);
      console.log(`[server] /v1/extract-documents body`, { files: (body as { files?: unknown[] })?.files?.length ?? 0 });
      const parsed = ExtractDocumentsRequestSchema.parse(body);

      const denied = await denyIfInsufficientTokens(
        auth,
        estimarTokensDocumentos(parsed.files.length),
      );
      if (denied) {
        console.log(`[server] /v1/extract-documents quota denied`);
        return sendJson(res, 429, quotaDeniedPayload(denied) satisfies ExtractDocumentsResponse);
      }

      const documents = await extractDocuments(parsed);
      await chargeTokens(auth, estimarTokensDocumentos(parsed.files.length));
      console.log(`[server] /v1/extract-documents ok documents=${documents.length}`);
      const payload: ExtractDocumentsResponse = { ok: true, documents };
      return sendJson(res, 200, payload);
    } catch (err) {
      const message = friendlyErrorMessage(err);
      console.log(`[server] /v1/extract-documents error`, message);
      const payload: ExtractDocumentsResponse = { ok: false, error: message };
      return sendJson(res, 400, payload);
    }
  }

  sendJson(res, 404, { ok: false, error: "Rota não encontrada." });
}

const server = createServer((req, res) => {
  void handleRequest(req, res).catch((err) => {
    sendJson(res, 500, {
      ok: false,
      error: friendlyErrorMessage(err),
    });
  });
});

server.listen(PORT, HOST, () => {
  const corePath = resolveLunaCorePath();
  const ready = isCoreBuilt(corePath);
  const fb = isFirebaseAdminConfigured();
  console.log("");
  console.log("  Luna Mobile API");
  console.log(`  http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
  console.log(`  Core: ${corePath}`);
  console.log(`  Core compilada: ${ready ? "sim" : "NÃO — npm run build na raiz"}`);
  console.log(`  Firebase Admin: ${fb ? "sim" : "não (sem persistência cloud)"}`);
  console.log(`  LUNA_STORE: ${deveUsarPersistenciaFirestore() ? "firestore" : "sqlite"}`);
  console.log("");
  console.log("  POST /v1/chat        { message, sessionId?, userMessageId?, lunaMessageId? }");
  console.log("  POST /v1/chat/stream SSE — status | reasoning | content | done | error");
  console.log("  POST /v1/billing/checkout | sync | trial/sync | credit-pack");
  console.log("  POST /v1/billing/webhook/asaas");
  console.log("  POST /v1/conversa/titulo   { mensagens[] } → title");
  console.log("  POST /v1/aster/support     { instructions, messages[] } → text (x-aster-key)");
  console.log("  POST /v1/transcribe { audioBase64, mimeType?, language? }");
  console.log("  POST /v1/vision            { images[], userPrompt? }");
  console.log("  POST /v1/extract-documents { files[] }");
  console.log("  GET  /health");
  console.log("");
});
