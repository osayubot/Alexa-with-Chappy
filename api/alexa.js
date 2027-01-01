// アレクサでチャッピー（ChatGPT）・Claude・Geminiと会話するスキル（Vercel Functions / Node.js用）
//
// Vercelの環境変数:
//   ALEXA_SKILL_ID     必須。amzn1.ask.skill. で始まるスキルID
//   AI_PROVIDER        任意。chatgpt（省略時）、claude、gemini のどれか
//   OPENAI_API_KEY     チャッピーを使うとき必須
//   ANTHROPIC_API_KEY  Claudeを使うとき必須
//   GEMINI_API_KEY     Geminiを使うとき必須（無料枠では個人情報を話さないこと）
//   AI_MODEL           任意。モデルを変えたいとき

import { createVerify, X509Certificate } from "node:crypto";
import * as tls from "node:tls";

// ここを書き換えると、話し方や性格を変えられます
const PERSONALITY = `あなたはスマートスピーカーから声で答えるAIです。
親しみやすく、自然な話し言葉の日本語で話してください。

- 回答はそのまま読み上げられます。普段は2〜3文、長くても200文字以内にします。
- 記号、箇条書き、見出し、絵文字、URLは使いません。
- 相手の言葉は音声認識の結果なので、誤変換は文脈から推測します。意味が取れないときは短く聞き返します。
- インターネット検索はできません。最新の天気やニュースなどは、分からないと正直に伝えます。`;

const WELCOME = "はい、何を話しましょうか？";
const WELCOME_BACK = "はい、続きをどうぞ。";
const REPROMPT = "まだ聞いていますよ。続けてどうぞ。";
const HELP = "聞きたいことを、そのまま話しかけてください。終わるときは、ストップと言ってください。";
const GOODBYE = "またいつでも話しかけてください。";
const NOT_HEARD = "うまく聞き取れませんでした。もう一度お願いします。";

const TIME_LIMIT_MS = 6500; // アレクサは約8秒で待つのをやめるので、その前に切り上げる
const MAX_TOKENS = 800;
const MAX_HISTORY = 10; // 覚えておく会話の量（5往復）
const RESUME_MS = 10 * 60 * 1000; // 途切れても、この時間内に開き直せば続きから話せる（0で無効）

const PROVIDERS = {
  chatgpt: { keyName: "OPENAI_API_KEY", model: "gpt-6-luna", build: openaiRequest },
  claude: { keyName: "ANTHROPIC_API_KEY", model: "claude-haiku-5-5", build: claudeRequest },
  gemini: { keyName: "GEMINI_API_KEY", model: "gemini-3.5-flash-lite", build: geminiRequest },
};
const PROVIDER_NAME = (process.env.AI_PROVIDER || "chatgpt").trim().toLowerCase();
const PROVIDER = Object.hasOwn(PROVIDERS, PROVIDER_NAME) ? PROVIDERS[PROVIDER_NAME] : null;

/** 利用者に読み上げるメッセージを持つエラー */
class SpokenError extends Error {}

// ブラウザで開いたときの設定チェック（キーの中身は表示しない）
export function GET() {
  const mark = (name) => `${name}: ${process.env[name]?.trim() ? "設定済み" : "未設定"}`;
  return new Response(
    [
      "動いています",
      PROVIDER ? `AI: ${PROVIDER_NAME}` : "AI_PROVIDER: chatgpt、claude、gemini のどれかにしてください",
      ...(PROVIDER ? [mark(PROVIDER.keyName)] : []),
      mark("ALEXA_SKILL_ID"),
    ].join("\n"),
    { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } },
  );
}

export async function POST(request) {
  const startedAt = Date.now();
  const rawBody = Buffer.from(await request.arrayBuffer());

  let event;
  try {
    await verifySignature(request.headers, rawBody);
    event = JSON.parse(rawBody.toString("utf8"));
    verifyTimestamp(event.request?.timestamp);
  } catch (error) {
    console.warn("Rejected request:", error.message);
    return new Response("Bad Request", { status: 400 });
  }

  const skillId = process.env.ALEXA_SKILL_ID?.trim();
  if (!skillId) {
    return Response.json(speak("スキルIDが設定されていません。バーセルの環境変数を確認してください。", [], true));
  }
  const caller = event.context?.System?.application?.applicationId ?? event.session?.application?.applicationId;
  if (caller !== skillId) {
    console.warn("Skill ID mismatch:", caller);
    return new Response("Bad Request", { status: 400 });
  }

  return Response.json(await handle(event, startedAt + TIME_LIMIT_MS));
}

async function handle(event, deadline) {
  const { request } = event;
  const userId = event.session?.user?.userId ?? event.context?.System?.user?.userId;
  const history = event.session?.attributes?.history ?? recall(userId);

  if (request.type === "LaunchRequest") return speak(history.length ? WELCOME_BACK : WELCOME, history);

  if (request.type === "IntentRequest") {
    const { name, slots } = request.intent;
    if (["AMAZON.StopIntent", "AMAZON.CancelIntent", "AMAZON.NavigateHomeIntent"].includes(name)) {
      recentChats.delete(userId); // 「ストップ」と言われたら忘れる
      return speak(GOODBYE, [], true);
    }
    if (name === "AMAZON.HelpIntent") return speak(HELP, history);

    const question = name === "ChatIntent" ? slots?.query?.value?.trim() : "";
    if (!question) return speak(NOT_HEARD, history);

    const messages = [...history, { role: "user", text: question }];
    try {
      const answer = await askAI(messages, deadline);
      const updated = [...messages, { role: "assistant", text: answer }].slice(-MAX_HISTORY);
      if (userId) recentChats.set(userId, { history: updated, at: Date.now() });
      return speak(answer, updated);
    } catch (error) {
      if (!(error instanceof SpokenError)) console.error(error);
      const message = error instanceof SpokenError ? error.message : "エラーが起きました。もう一度お願いします。";
      return speak(message, history);
    }
  }

  // 途切れた理由の記録（会話の中身は残さない）
  // USER_INITIATED=終了の言葉 / EXCEEDED_MAX_REPROMPTS=無言 / ERROR=エラー
  if (request.type === "SessionEndedRequest") console.log("Session ended:", request.reason);
  if (request.error) console.error("Alexa session error:", JSON.stringify(request.error));
  return { version: "1.0", response: {} };
}

// 直前の会話をサーバーのメモリにだけ一時的に置く。保存先はなく、サーバーが休むと消える
const recentChats = new Map();

function recall(userId) {
  for (const [id, chat] of recentChats) {
    if (Date.now() - chat.at >= RESUME_MS) recentChats.delete(id);
  }
  return recentChats.get(userId)?.history ?? [];
}

function speak(text, history, end = false) {
  const response = { outputSpeech: { type: "PlainText", text }, shouldEndSession: end };
  if (!end) response.reprompt = { outputSpeech: { type: "PlainText", text: REPROMPT } };
  return { version: "1.0", sessionAttributes: { history }, response };
}

// ---- AIへの問い合わせ ----

async function askAI(messages, deadline) {
  const now = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", dateStyle: "full", timeStyle: "short",
  }).format(new Date());
  const system = `${PERSONALITY}\n\n現在の日本時間は${now}です。`;

  if (!PROVIDER) throw new SpokenError("使うAIの設定が正しくありません。バーセルの環境変数を確認してください。");
  const key = process.env[PROVIDER.keyName]?.trim();
  if (!key) throw new SpokenError("APIキーが設定されていません。バーセルの環境変数を確認してください。");
  const model = process.env.AI_MODEL?.trim() || PROVIDER.model;
  const { url, headers, body, readText } = PROVIDER.build({ key, model, system, messages });

  let response, raw;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(deadline - Date.now(), 1)),
    });
    raw = await response.text();
  } catch (error) {
    console.error("AI connection error:", error.name, error.message);
    throw new SpokenError("考えるのに時間がかかってしまいました。もう一度聞いてください。");
  }

  if (!response.ok) {
    console.error(`AI error ${response.status}: ${raw}`);
    if ([401, 403].includes(response.status) || raw.includes("API key not valid")) {
      throw new SpokenError("APIキーが正しくないようです。設定を確認してください。");
    }
    if (raw.includes("credit balance") || raw.includes("insufficient_quota")) throw new SpokenError("APIの残高が足りないようです。");
    if (response.status === 429) {
      throw new SpokenError("使える回数の上限に達したようです。時間をおいて、もう一度お願いします。");
    }
    if ([503, 529].includes(response.status)) {
      throw new SpokenError("いま混み合っているようです。少し待ってから、もう一度お願いします。");
    }
    throw new SpokenError("AIとの通信でエラーが起きました。");
  }

  const data = JSON.parse(raw);
  const text = cleanForSpeech(readText(data));
  if (!text) {
    // 会話の中身はログに残さず、理由だけ記録する
    const reason = data.incomplete_details ?? data.stop_reason ?? data.promptFeedback ?? data.candidates?.[0]?.finishReason;
    console.error("AI returned no text:", JSON.stringify(reason));
    throw new SpokenError("うまく答えられませんでした。別の聞き方をしてみてください。");
  }
  return text;
}

function openaiRequest({ key, model, system, messages }) {
  return {
    url: "https://api.openai.com/v1/responses",
    headers: { authorization: `Bearer ${key}` },
    body: {
      model,
      instructions: system,
      input: messages.map(({ role, text }) => ({ role, content: text })),
      max_output_tokens: MAX_TOKENS,
      reasoning: { effort: "none" }, // 声の会話では速さを優先
      store: false, // 会話をOpenAI側の履歴として保存しない
    },
    readText: (data) =>
      (data.output ?? [])
        .filter((item) => item.type === "message")
        .flatMap((item) => item.content ?? [])
        .filter((part) => part.type === "output_text")
        .map((part) => part.text)
        .join(""),
  };
}

function geminiRequest({ key, model, system, messages }) {
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    headers: { "x-goog-api-key": key },
    body: {
      systemInstruction: { parts: [{ text: system }] },
      contents: messages.map(({ role, text }) => ({
        role: role === "assistant" ? "model" : "user",
        parts: [{ text }],
      })),
      generationConfig: { maxOutputTokens: MAX_TOKENS },
    },
    readText: (data) =>
      (data.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join(""),
  };
}

function claudeRequest({ key, model, system, messages }) {
  return {
    url: "https://api.anthropic.com/v1/messages",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: {
      model,
      max_tokens: MAX_TOKENS,
      thinking: { type: "disabled" }, // 声の会話では速さを優先
      system,
      messages: messages.map(({ role, text }) => ({ role, content: text })),
    },
    readText: (data) => (data.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join(""),
  };
}

/** 読み上げると不自然になる記号を取り除く */
function cleanForSpeech(text) {
  return text
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*(?:[-*・]|#+)\s+/gm, "")
    .replace(/[*`#_]/g, "")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}

// ---- 本当にAlexaから届いたリクエストかの確認（Amazonの指定する手順） ----

const certificateCache = new Map();

async function verifySignature(headers, rawBody) {
  const signature = headers.get("signature-256");
  const certUrl = headers.get("signaturecertchainurl");
  if (!signature || !certUrl) throw new Error("signature headers missing");

  const certificate = await getSigningCertificate(certUrl);
  const valid = createVerify("RSA-SHA256").update(rawBody).verify(certificate.publicKey, signature, "base64");
  if (!valid) throw new Error("signature mismatch");
}

function verifyTimestamp(timestamp) {
  const age = Math.abs(Date.now() - Date.parse(timestamp));
  if (!(age <= 150_000)) throw new Error("timestamp out of range");
}

async function getSigningCertificate(certUrl) {
  const url = new URL(certUrl);
  if (
    url.protocol !== "https:" || url.hostname !== "s3.amazonaws.com" || url.port !== "" ||
    url.username || url.password || !url.pathname.startsWith("/echo.api/")
  ) {
    throw new Error("untrusted certificate URL");
  }
  url.hash = "";

  const cached = certificateCache.get(url.href);
  if (cached && isCurrent(cached)) return cached;

  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw new Error(`certificate download failed: ${response.status}`);
  const pems = (await response.text()).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const chain = pems.map((pem) => new X509Certificate(pem));

  verifyChain(chain);
  certificateCache.clear();
  certificateCache.set(url.href, chain[0]);
  return chain[0];
}

function verifyChain(chain) {
  const [leaf, ...intermediates] = chain;
  if (!leaf) throw new Error("certificate missing");
  if (!leaf.checkHost("echo-api.amazon.com")) throw new Error("certificate is not for echo-api.amazon.com");

  const roots = trustedRoots();
  let current = leaf;
  const unused = new Set(intermediates);
  for (;;) {
    if (!isCurrent(current)) throw new Error("certificate expired");
    if (roots.some((root) => isCurrent(root) && issued(root, current))) return;
    const next = [...unused].find((candidate) => candidate.ca && issued(candidate, current));
    if (!next) throw new Error("certificate chain is not trusted");
    unused.delete(next);
    current = next;
  }
}

const issued = (issuer, cert) => cert.checkIssued(issuer) && cert.verify(issuer.publicKey);

function isCurrent(cert) {
  const now = Date.now();
  return Date.parse(cert.validFrom) <= now && now <= Date.parse(cert.validTo);
}

let rootCache;
function trustedRoots() {
  const pems = tls.getCACertificates?.("default") ?? tls.rootCertificates;
  return (rootCache ??= pems.map((pem) => new X509Certificate(pem)));
}
