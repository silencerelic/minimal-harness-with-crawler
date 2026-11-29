# Seed (Doubao) provider

`llm-seed` registers a Seed (Doubao) adapter on `ctx.llm`. It uses Volcengine
Ark's OpenAI-compatible `POST /chat/completions` endpoint, so it shares wire
translation and SSE parsing with the other OpenAI-compatible providers.

```yaml
- id: llm-seed
  name: './lib/plugins/providers/seed/index.js'
  config:
    apiKeyEnv: ARK_API_KEY
    baseURL: https://ark.cn-beijing.volces.com/api/v3
    model: doubao-seed-1-6-250615
```

`model` is required and has no default: use the Ark model id or endpoint id
enabled for your account. Keep exactly one LLM adapter mounted per profile;
`ctx.llm` rejects ambiguous registrations instead of silently choosing one.
