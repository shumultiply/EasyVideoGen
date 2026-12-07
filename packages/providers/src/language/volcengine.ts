const rules = [
  {
    type: "input",
    field: "apiKey" as const,
    title: "API Key",
    value: "",
    props: { type: "password", showPassword: true, autocomplete: "off" },
  },
];

export default {
  id: "volcengine" as const,
  label: "火山引擎",
  apiUrl: "https://ark.cn-beijing.volces.com/api/v3",
  protocol: "openai-completions",
  rules,
  models: [
    { id: "doubao-seed-2-1-pro-260915", label: "Doubao Seed 2.1 Pro", type: "text" },
    { id: "doubao-seed-2-1-lite-260915", label: "Doubao Seed 2.1 Lite", type: "text" },
    { id: "doubao-seed-evolving", label: "Doubao Seed Evolving", type: "text" },
  ],
} satisfies ProviderDefinition<typeof rules>;
