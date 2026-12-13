const PROVIDERS = {
  openai: {
    keyEnv: "OPENAI_API_KEY",
    modelEnv: "OPENAI_MODEL",
    defaultModel: "",
    kind: "responses",
    url: "https://api.openai.com/v1/responses"
  },
  groq: {
    keyEnv: "GROQ_API_KEY",
    modelEnv: "GROQ_MODEL",
    defaultModel: "",
    kind: "chat",
    url: "https://api.groq.com/openai/v1/chat/completions"
  },
  openrouter: {
    keyEnv: "OPENROUTER_API_KEY",
    modelEnv: "OPENROUTER_MODEL",
    defaultModel: "",
    kind: "chat",
    url: "https://openrouter.ai/api/v1/chat/completions"
  },
  gemini: {
    keyEnv: "GEMINI_API_KEY",
    modelEnv: "GEMINI_MODEL",
    defaultModel: "",
    kind: "gemini",
    url: "https://generativelanguage.googleapis.com/v1beta/models"
  },
  mistral: {
    keyEnv: "MISTRAL_API_KEY",
    modelEnv: "MISTRAL_MODEL",
    defaultModel: "",
    kind: "chat",
    url: "https://api.mistral.ai/v1/chat/completions"
  },
  cerebras: {
    keyEnv: "CEREBRAS_API_KEY",
    modelEnv: "CEREBRAS_MODEL",
    defaultModel: "",
    kind: "chat",
    url: "https://api.cerebras.ai/v1/chat/completions"
  },
  sambanova: {
    keyEnv: "SAMBANOVA_API_KEY",
    modelEnv: "SAMBANOVA_MODEL",
    defaultModel: "",
    kind: "chat",
    url: "https://api.sambanova.ai/v1/chat/completions"
  },
  cloudflare: {
    keyEnv: "CLOUDFLARE_API_TOKEN",
    modelEnv: "CLOUDFLARE_MODEL",
    defaultModel: "",
    kind: "cloudflare",
    url: ""
  }
};

function configuredProviders(env = process.env) {
  const requested = String(env.AI_PROVIDER_ORDER || "gemini,groq,openrouter,openai,mistral,cerebras,sambanova,cloudflare")
    .split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  return [...new Set(requested)].filter((name) => {
    const config = PROVIDERS[name];
    if (!config || !env[config.keyEnv]) return false;
    if (name === "cloudflare" && !env.CLOUDFLARE_ACCOUNT_ID) return false;
    return true;
  }).map((name) => {
    const config = PROVIDERS[name];
    const model = String(env[config.modelEnv] || config.defaultModel || "").trim();
    return { name, ...config, model, apiKey: env[config.keyEnv] };
  }).filter((provider) => provider.model);
}

function responseText(body, providerName) {
  if (providerName === "openai") {
    if (typeof body.output_text === "string") return body.output_text.trim();
    return (body.output || []).flatMap((item) => item.content || [])
      .filter((part) => part.type === "output_text").map((part) => part.text || "").join("\n").trim();
  }
  if (providerName === "gemini") {
    return (body.candidates || []).flatMap((candidate) => candidate.content?.parts || [])
      .map((part) => part.text || "").join("\n").trim();
  }
  if (providerName === "cloudflare") {
    return body.result?.response || body.result?.text || "";
  }
  return body.choices?.[0]?.message?.content || "";
}

async function requestProvider(provider, { instructions, input, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 15000 }) {
  let url = provider.url;
  let headers = { "content-type": "application/json" };
  let payload;

  if (provider.kind === "responses") {
    headers.authorization = "Bearer " + provider.apiKey;
    payload = { model: provider.model, store: false, instructions, input };
  } else if (provider.kind === "gemini") {
    url += "/" + encodeURIComponent(provider.model) + ":generateContent";
    headers["x-goog-api-key"] = provider.apiKey;
    payload = {
      systemInstruction: { parts: [{ text: instructions }] },
      contents: [{ role: "user", parts: [{ text: input }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.2 }
    };
  } else if (provider.kind === "cloudflare") {
    url = "https://api.cloudflare.com/client/v4/accounts/" +
      encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID) + "/ai/run/" + encodeURIComponent(provider.model);
    headers.authorization = "Bearer " + provider.apiKey;
    payload = { messages: [{ role: "system", content: instructions }, { role: "user", content: input }] };
  } else {
    headers.authorization = "Bearer " + provider.apiKey;
    payload = {
      model: provider.model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [{ role: "system", content: instructions }, { role: "user", content: input }]
    };
    if (provider.name === "openrouter") {
      headers["HTTP-Referer"] = env.APP_PUBLIC_URL || "https://t.me/";
      headers["X-Title"] = env.APP_NAME || "Private Automation Assistant";
    }
  }

  const response = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = body.error?.message || body.message || "Provider request failed.";
    const error = new Error(provider.name + " returned HTTP " + response.status + ": " + String(detail).slice(0, 240));
    error.status = response.status;
    error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw error;
  }
  const output = responseText(body, provider.name);
  if (!output) throw new Error(provider.name + " returned an empty response.");
  return output;
}

module.exports = { PROVIDERS, configuredProviders, requestProvider, responseText };
