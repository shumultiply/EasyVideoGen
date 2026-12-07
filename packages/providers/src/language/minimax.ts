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
  id: "minimax" as const,
  label: "MiniMax",
  apiUrl: "https://api.minimax.cn/v1",
  protocol: "openai-completions",
  rules,
  models: [
    { id: "MiniMax-M3.1-Flash", label: "MiniMax M3.1 Flash", type: "text" },
    { id: "MiniMax-M3", label: "MiniMax M3", type: "text" },
  ],
} satisfies ProviderDefinition<typeof rules>;
