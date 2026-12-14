import { groqApiKey, groqMenorModelId } from "./llmProviders.js";

export type MensagemTitulo = {
  papel: "user" | "luna";
  texto: string;
};

/**
 * Limpa a saída do modelo — espelho do `LunaTitler` no OrbitLab.
 * No máximo 6 palavras / 40 caracteres (cabe no header e na lista).
 */
export function limparTituloConversa(bruto: string): string | null {
  const linha = bruto
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
    ?.replace(/^T[ií]tulo:\s*/i, "")
    .trim()
    .replace(/^["'“”]+|["'“”.—\-\s]+$/g, "")
    .trim();

  if (!linha || linha === "…" || linha === "...") return null;
  const palavras = linha.split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
  const final = palavras.slice(0, 40).trim();
  return final.length > 0 ? final : null;
}

function montarCorpo(mensagens: MensagemTitulo[]): string {
  return mensagens
    .slice(-10)
    .map((m) => {
      const quem = m.papel === "luna" ? "Luna" : "Usuário";
      const t = m.texto.trim().slice(0, 280) || "(sem texto)";
      return `${quem}: ${t}`;
    })
    .join("\n")
    .trim();
}

/** Modelo do título no OpenRouter: o mesmo rápido do chat simples (barato e ágil). */
export const MODELO_TITULO_PADRAO = "anthropic/claude-haiku-5.5";

type ProvedorTitulo = { baseUrl: string; apiKey: string; model: string; nome: "groq" | "openrouter" };

/**
 * Groq só se a chave existir (legado); senão OpenRouter, que é o provedor de produção.
 * Exportado pra teste.
 */
export function escolherProvedorTitulo(env: NodeJS.ProcessEnv = process.env): ProvedorTitulo | null {
  const groq = env.GROQ_API_KEY?.trim() ? groqApiKey() : undefined;
  if (groq) {
    return {
      nome: "groq",
      apiKey: groq,
      baseUrl: env.LUNA_API_BASE?.trim() || "https://api.groq.com/openai/v1",
      model: groqMenorModelId(),
    };
  }
  const or = env.OPENROUTER_API_KEY?.trim();
  if (or) {
    return {
      nome: "openrouter",
      apiKey: or,
      baseUrl: "https://openrouter.ai/api/v1",
      model: env.LUNA_TITULO_MODELO?.trim() || MODELO_TITULO_PADRAO,
    };
  }
  return null;
}

/** Instrução do título; com [tituloAtual], a Luna decide se mantém ou troca. */
export function promptTitulo(tituloAtual?: string | null): string {
  const base =
    "Você é a Luna e está dando nome a uma conversa sua com o usuário. Responda APENAS com um " +
    "título curto em português do Brasil, de 2 a 4 palavras, sem aspas e sem ponto final, " +
    "capitalizado como uma frase. Capture o assunto principal da conversa como ela está agora.";
  const atual = tituloAtual?.trim();
  if (!atual || /^nova conversa$/i.test(atual)) return base;
  return (
    base +
    ` O título atual é "${atual.slice(0, 60)}". Se ele ainda descreve bem o assunto, responda ` +
    "exatamente com ele, sem mudar nada. Só troque se o assunto mudou ou ficou mais claro."
  );
}

/**
 * Gera (ou revisa) o título curto pro assunto ATUAL da conversa. A Luna chama de tempos em
 * tempos; com [tituloAtual] ela pode manter o nome se ainda servir.
 */
export async function gerarTituloConversa(
  mensagens: MensagemTitulo[],
  tituloAtual?: string | null,
): Promise<string> {
  const provedor = escolherProvedorTitulo();
  if (!provedor) {
    throw new Error("Provedor de título indisponível.");
  }

  const corpo = montarCorpo(mensagens);
  if (!corpo) {
    throw new Error("Sem mensagens pra batizar a conversa.");
  }

  const res = await fetch(`${provedor.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${provedor.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: provedor.model,
      temperature: 0.4,
      max_tokens: 40,
      messages: [
        { role: "system", content: promptTitulo(tituloAtual) },
        { role: "user", content: `Conversa:\n${corpo}\n\nTítulo:` },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(errText || `Título falhou (${res.status}).`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const bruto = data.choices?.[0]?.message?.content?.trim() ?? "";
  const limpo = limparTituloConversa(bruto);
  if (!limpo) throw new Error("Resposta vazia no título.");
  return limpo;
}
