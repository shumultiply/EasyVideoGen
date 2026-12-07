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
  id: "aliyun" as const,
  label: "阿里云百炼",
  apiUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  protocol: "openai-completions",
  rules,
  models: [
    { id: "qwen3.7-plus", label: "Qwen3.7 Plus", type: "text" },
    { id: "qwen3.8-max", label: "Qwen3.8 Max", type: "text" },
    { id: "qwen3.8-flash", label: "Qwen3.8 Flash", type: "text" },
  ],
} satisfies ProviderDefinition<typeof rules>;
