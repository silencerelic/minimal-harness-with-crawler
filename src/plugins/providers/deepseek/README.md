# DeepSeek provider

`llm-deepseek` registers a DeepSeek adapter on `ctx.llm`. It uses DeepSeek's
OpenAI-compatible `POST /chat/completions` endpoint, so it shares wire
translation and SSE parsing with the other OpenAI-compatible providers.

```yaml
- id: llm-deepseek
  name: './lib/plugins/providers/deepseek/index.js'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY
    baseURL: https://api.deepseek.com
    model: deepseek-flash
```

Keep exactly one LLM adapter mounted per profile; `ctx.llm` rejects ambiguous
registrations instead of silently choosing one.
