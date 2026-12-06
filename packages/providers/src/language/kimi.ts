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
  id: "kimi" as const,
  label: "Kimi",
  apiUrl: "https://api.moonshot.cn/v1",
  protocol: "openai-completions",
  rules,
  models: [
    { id: "kimi-k3", label: "Kimi K3", type: "text" },
    { id: "kimi-k2.7-code", label: "Kimi K2.7 Code", type: "text" },
  ],
} satisfies ProviderDefinition<typeof rules>;
